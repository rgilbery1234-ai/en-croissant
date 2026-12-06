use std::{
    fs, io,
    path::PathBuf,
    sync::{
        atomic::{AtomicU8, Ordering},
        Arc, Mutex,
    },
    thread,
    time::{Duration, Instant},
};

use serde::Serialize;
use specta::Type;
use sysinfo::SystemExt;
use tauri::Manager;

use crate::AppState;

use super::{
    build, discard, status, IndexProgress, Phase, CAPACITIES, DEFAULT_CAPACITY, DEFAULT_DEPTH,
};

const RUN: u8 = 0;
const PAUSE: u8 = 1;
const CANCEL: u8 = 2;

#[derive(Default)]
pub(crate) struct OpeningIndexTasks(Mutex<Tasks>);

impl OpeningIndexTasks {
    pub(crate) fn is_running(&self) -> bool {
        self.0
            .try_lock()
            .map_or(true, |tasks| tasks.active.is_some())
    }
}

#[derive(Default)]
struct Tasks {
    active: Option<Arc<Job>>,
    failure: Option<(PathBuf, String)>,
}

struct Job {
    file: PathBuf,
    depth: u8,
    capacity: u32,
    request: AtomicU8,
    progress: Mutex<Option<RunningProgress>>,
}

struct RunningProgress {
    latest: IndexProgress,
    phase_start: Instant,
    resumed_at: u32,
}

#[derive(Serialize, Type)]
#[serde(rename_all = "lowercase")]
pub(crate) enum OpeningIndexPhase {
    Missing,
    Discovering,
    Counting,
    Saving,
    Stopping,
    Paused,
    Ready,
    Failed,
}

#[derive(Serialize, Type)]
pub(crate) struct OpeningIndexStatus {
    phase: OpeningIndexPhase,
    depth: u8,
    capacity: u32,
    processed: u32,
    total: u32,
    positions: u32,
    storage_bytes: f64,
    games_per_second: Option<f64>,
    remaining_seconds: Option<f64>,
    error: Option<String>,
}

impl OpeningIndexStatus {
    fn empty(phase: OpeningIndexPhase, depth: u8, capacity: u32) -> Self {
        Self {
            phase,
            depth,
            capacity,
            processed: 0,
            total: 0,
            positions: 0,
            storage_bytes: 0.0,
            games_per_second: None,
            remaining_seconds: None,
            error: None,
        }
    }

    fn from_progress(p: IndexProgress) -> Self {
        Self {
            phase: match p.phase {
                Phase::Discovering => OpeningIndexPhase::Discovering,
                Phase::Counting => OpeningIndexPhase::Counting,
                Phase::Saving => OpeningIndexPhase::Saving,
                Phase::Paused => OpeningIndexPhase::Paused,
                Phase::Ready => OpeningIndexPhase::Ready,
            },
            depth: p.depth,
            capacity: p.capacity,
            processed: p.processed,
            total: p.total,
            positions: p.positions,
            storage_bytes: p.bytes as f64,
            games_per_second: None,
            remaining_seconds: None,
            error: None,
        }
    }
}

impl Job {
    fn report(&self, update: IndexProgress) {
        let mut progress = self.progress.lock().unwrap();
        match progress.as_mut() {
            Some(current) if current.latest.phase == update.phase => current.latest = update,
            _ => {
                *progress = Some(RunningProgress {
                    latest: update,
                    phase_start: Instant::now(),
                    resumed_at: update.processed,
                })
            }
        }
    }

    fn snapshot(&self) -> OpeningIndexStatus {
        let progress = self.progress.lock().unwrap();
        let mut value = match progress.as_ref() {
            Some(progress) => {
                let mut value = OpeningIndexStatus::from_progress(progress.latest);
                if matches!(progress.latest.phase, Phase::Discovering | Phase::Counting) {
                    let secs = progress.phase_start.elapsed().as_secs_f64();
                    let games = value.processed.saturating_sub(progress.resumed_at);
                    if secs >= 1.0 && games > 0 {
                        let rate = f64::from(games) / secs;
                        value.games_per_second = Some(rate);
                        value.remaining_seconds =
                            Some(f64::from(value.total.saturating_sub(value.processed)) / rate);
                    }
                }
                value
            }
            None => {
                OpeningIndexStatus::empty(OpeningIndexPhase::Discovering, self.depth, self.capacity)
            }
        };
        if self.request.load(Ordering::Relaxed) != RUN {
            value.phase = OpeningIndexPhase::Stopping;
        }
        value
    }
}

#[tauri::command]
#[specta::specta]
pub(crate) async fn opening_index_status(
    file: PathBuf,
    app: tauri::AppHandle,
) -> Result<OpeningIndexStatus, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let file = fs::canonicalize(file).map_err(|e| e.to_string())?;
        let tasks = app.state::<OpeningIndexTasks>();
        {
            let tasks = tasks.0.lock().unwrap();
            if let Some(job) = tasks.active.as_ref().filter(|job| job.file == file) {
                return Ok(job.snapshot());
            }
            if let Some((_, message)) = tasks.failure.as_ref().filter(|(path, _)| *path == file) {
                let mut value = OpeningIndexStatus::empty(
                    OpeningIndexPhase::Failed,
                    DEFAULT_DEPTH,
                    DEFAULT_CAPACITY,
                );
                value.error = Some(message.clone());
                return Ok(value);
            }
        }
        match status(&file) {
            Ok(Some(progress)) => Ok(OpeningIndexStatus::from_progress(progress)),
            Ok(None) => Ok(OpeningIndexStatus::empty(
                OpeningIndexPhase::Missing,
                DEFAULT_DEPTH,
                DEFAULT_CAPACITY,
            )),
            Err(error) => {
                let mut value = OpeningIndexStatus::empty(
                    OpeningIndexPhase::Failed,
                    DEFAULT_DEPTH,
                    DEFAULT_CAPACITY,
                );
                value.error = Some(error.to_string());
                Ok(value)
            }
        }
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
#[specta::specta]
pub(crate) async fn start_opening_index(
    file: PathBuf,
    depth: Option<u8>,
    capacity: Option<u32>,
    app: tauri::AppHandle,
) -> Result<(), String> {
    let file = fs::canonicalize(file).map_err(|e| e.to_string())?;
    let depth = depth.unwrap_or(DEFAULT_DEPTH);
    let capacity = capacity.unwrap_or(DEFAULT_CAPACITY);
    if !CAPACITIES.contains(&capacity) {
        return Err("Unsupported opening index capacity.".into());
    }
    if capacity != DEFAULT_CAPACITY {
        let mut system = sysinfo::System::new();
        system.refresh_memory();
        let count = u64::from(capacity);
        let table = (count + count / 3 + 1).next_power_of_two() * 8;
        let required = count * 45 + table + 384 * 1024 * 1024;
        if system.available_memory() < required {
            return Err(format!(
                "An expanded opening index needs {} MiB of available memory. Close other applications or choose a smaller capacity.",
                required.div_ceil(1024 * 1024)
            ));
        }
    }
    let task_state = app.state::<OpeningIndexTasks>();
    let mut tasks = task_state.0.lock().unwrap();
    if tasks.active.is_some() {
        return Err("An opening index is already being generated.".into());
    }
    let job = Arc::new(Job {
        file,
        depth,
        capacity,
        request: AtomicU8::new(RUN),
        progress: Mutex::new(None),
    });
    tasks.failure = None;
    tasks.active = Some(job.clone());
    let worker_app = app.clone();
    let spawned = thread::Builder::new()
        .name("opening-index".into())
        .spawn(move || {
            lower_priority();
            let state = worker_app.state::<AppState>();
            let result = build(&job.file, depth, capacity, |progress| {
                job.report(progress);
                while (state.database_search.has_foreground_search() || state.is_analyzing())
                    && job.request.load(Ordering::Relaxed) == RUN
                {
                    thread::sleep(Duration::from_millis(16));
                }
                if job.request.load(Ordering::Relaxed) != RUN {
                    return Err(io::Error::new(
                        io::ErrorKind::Interrupted,
                        "Opening index generation was stopped.",
                    ));
                }
                thread::yield_now();
                Ok(())
            });
            let error = if job.request.load(Ordering::Relaxed) == CANCEL {
                discard(&job.file).err()
            } else {
                result
                    .err()
                    .filter(|error| error.kind() != io::ErrorKind::Interrupted)
            };
            let task_state = worker_app.state::<OpeningIndexTasks>();
            let mut tasks = task_state.0.lock().unwrap();
            tasks.active = None;
            if let Some(error) = error {
                tasks.failure = Some((job.file.clone(), error.to_string()));
            }
        });
    if let Err(error) = spawned {
        tasks.active = None;
        return Err(error.to_string());
    }
    Ok(())
}

#[tauri::command]
#[specta::specta]
pub(crate) async fn stop_opening_index(
    file: PathBuf,
    cancel: bool,
    app: tauri::AppHandle,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let file = fs::canonicalize(file).map_err(|e| e.to_string())?;
        let task_state = app.state::<OpeningIndexTasks>();
        let mut tasks = task_state.0.lock().unwrap();
        if let Some(job) = tasks.active.as_ref().filter(|job| job.file == file) {
            job.request
                .fetch_max(if cancel { CANCEL } else { PAUSE }, Ordering::Relaxed);
        } else if cancel {
            discard(&file).map_err(|error| error.to_string())?;
            if tasks
                .failure
                .as_ref()
                .is_some_and(|(path, _)| *path == file)
            {
                tasks.failure = None;
            }
        }
        Ok(())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(windows)]
pub(crate) fn lower_priority() {
    use windows_sys::Win32::System::Threading::{
        GetCurrentThread, SetThreadPriority, THREAD_PRIORITY_BELOW_NORMAL,
    };

    // This is a dedicated worker, so its priority cannot leak into an executor thread.
    unsafe {
        if SetThreadPriority(GetCurrentThread(), THREAD_PRIORITY_BELOW_NORMAL) == 0 {
            log::debug!("Could not lower the opening index worker's priority.");
        }
    }
}

#[cfg(not(windows))]
pub(crate) fn lower_priority() {}
