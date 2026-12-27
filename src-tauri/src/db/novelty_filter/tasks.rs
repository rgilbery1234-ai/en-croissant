use std::{
    fs, io,
    path::PathBuf,
    sync::{
        atomic::{AtomicBool, AtomicU8, Ordering},
        Arc, Mutex,
    },
    thread,
    time::Duration,
};

use serde::Serialize;
use specta::Type;
use sysinfo::SystemExt;
use tauri::Manager;

use crate::AppState;

use super::{build, store, DatabaseStamp, Progress, SourceStamp, CHUNK_POSITIONS};

#[derive(Default)]
pub(crate) struct IndexWork(Arc<AtomicBool>);

pub(crate) struct IndexPermit(Arc<AtomicBool>);

impl IndexWork {
    pub(crate) fn claim(&self) -> Result<IndexPermit, String> {
        self.0
            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Relaxed)
            .map_err(|_| "An opening index or novelty filter is already being built.".to_owned())?;
        Ok(IndexPermit(self.0.clone()))
    }

    pub(crate) fn is_running(&self) -> bool {
        self.0.load(Ordering::Relaxed)
    }
}

impl Drop for IndexPermit {
    fn drop(&mut self) {
        self.0.store(false, Ordering::Release);
    }
}

const RUN: u8 = 0;
const PAUSE: u8 = 1;
const CANCEL: u8 = 2;

#[derive(Default)]
pub(crate) struct NoveltyTasks(Mutex<Tasks>);

#[derive(Default)]
struct Tasks {
    current: Option<Arc<Job>>,
    failure: Option<(PathBuf, String)>,
}

struct Job {
    file: PathBuf,
    request: AtomicU8,
    progress: Mutex<Progress>,
}

#[derive(Clone, Copy, Serialize, Type)]
#[serde(rename_all = "lowercase")]
enum NoveltyPhase {
    Missing,
    Building,
    Validating,
    Stopping,
    Paused,
    Ready,
    Stale,
    Failed,
}

#[derive(Serialize, Type)]
pub(crate) struct NoveltyStatus {
    phase: NoveltyPhase,
    processed: u32,
    total: u32,
    positions: f64,
    storage_bytes: f64,
    error: Option<String>,
}

impl NoveltyStatus {
    fn new(phase: NoveltyPhase, progress: Progress) -> Self {
        Self {
            phase,
            processed: progress.processed,
            total: progress.total,
            positions: progress.positions as f64,
            storage_bytes: progress.bytes as f64,
            error: None,
        }
    }

    fn failed(message: String) -> Self {
        Self {
            error: Some(message),
            ..Self::new(NoveltyPhase::Failed, Progress::default())
        }
    }
}

fn status(file: &std::path::Path) -> io::Result<NoveltyStatus> {
    let source = SourceStamp::read(file, DatabaseStamp::read(file)?)?;
    if let Some(info) = store::partial(file, &source)? {
        return Ok(NoveltyStatus::new(
            NoveltyPhase::Paused,
            Progress::from(&info),
        ));
    }
    let phase = if let Some((_, info)) = store::ready(file)? {
        if info.source == source {
            return Ok(NoveltyStatus::new(
                NoveltyPhase::Ready,
                Progress::from(&info),
            ));
        }
        NoveltyPhase::Stale
    } else {
        NoveltyPhase::Missing
    };
    Ok(NoveltyStatus::new(phase, Progress::default()))
}

#[tauri::command]
#[specta::specta]
pub(crate) async fn novelty_filter_status(
    file: PathBuf,
    app: tauri::AppHandle,
) -> Result<NoveltyStatus, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let file = fs::canonicalize(file).map_err(|error| error.to_string())?;
        let state = app.state::<NoveltyTasks>();
        {
            let tasks = state.0.lock().unwrap();
            if let Some(job) = tasks.current.as_ref().filter(|job| job.file == file) {
                let progress = *job.progress.lock().unwrap();
                let phase = if job.request.load(Ordering::Relaxed) != RUN {
                    NoveltyPhase::Stopping
                } else if progress.validating {
                    NoveltyPhase::Validating
                } else {
                    NoveltyPhase::Building
                };
                return Ok(NoveltyStatus::new(phase, progress));
            }
            if let Some((_, error)) = tasks.failure.as_ref().filter(|(path, _)| *path == file) {
                return Ok(NoveltyStatus::failed(error.clone()));
            }
        }
        Ok(status(&file).unwrap_or_else(|error| NoveltyStatus::failed(error.to_string())))
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
#[specta::specta]
pub(crate) async fn start_novelty_filter(
    file: PathBuf,
    app: tauri::AppHandle,
) -> Result<(), String> {
    let file = fs::canonicalize(file).map_err(|error| error.to_string())?;
    let mut system = sysinfo::System::new();
    system.refresh_memory();
    if system.available_memory() < 768 * 1024 * 1024 {
        return Err(
            "Close other applications to free at least 768 MiB of memory for the novelty filter."
                .into(),
        );
    }
    let permit = app.state::<AppState>().index_work.claim()?;
    let state = app.state::<NoveltyTasks>();
    let mut tasks = state.0.lock().unwrap();
    let job = Arc::new(Job {
        file,
        request: AtomicU8::new(RUN),
        progress: Mutex::default(),
    });
    tasks.failure = None;
    tasks.current = Some(job.clone());
    let app = app.clone();
    let started = thread::Builder::new()
        .name("novelty-filter".into())
        .spawn(move || {
            let _permit = permit;
            background_priority();
            let state = app.state::<AppState>();
            let result = build(&job.file, CHUNK_POSITIONS, |progress| {
                *job.progress.lock().unwrap() = progress;
                while (state.database_search.has_foreground_search() || state.is_analyzing())
                    && job.request.load(Ordering::Relaxed) == RUN
                {
                    thread::sleep(Duration::from_millis(16));
                }
                if job.request.load(Ordering::Relaxed) != RUN {
                    return Err(io::Error::new(
                        io::ErrorKind::Interrupted,
                        "Novelty filter construction stopped.",
                    ));
                }
                Ok(())
            });
            let error = if job.request.load(Ordering::Relaxed) == CANCEL {
                store::discard(&job.file).err()
            } else {
                result
                    .err()
                    .filter(|error| error.kind() != io::ErrorKind::Interrupted)
            };
            let state = app.state::<NoveltyTasks>();
            let mut tasks = state.0.lock().unwrap();
            tasks.current = None;
            tasks.failure = error.map(|error| (job.file.clone(), error.to_string()));
        });
    if let Err(error) = started {
        tasks.current = None;
        return Err(error.to_string());
    }
    Ok(())
}

#[tauri::command]
#[specta::specta]
pub(crate) async fn stop_novelty_filter(
    file: PathBuf,
    cancel: bool,
    app: tauri::AppHandle,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let file = fs::canonicalize(file).map_err(|error| error.to_string())?;
        let state = app.state::<NoveltyTasks>();
        let mut tasks = state.0.lock().unwrap();
        if let Some(job) = &tasks.current {
            if job.file != file {
                return Err("The novelty filter is building for another database.".into());
            }
            job.request
                .store(if cancel { CANCEL } else { PAUSE }, Ordering::Relaxed);
        } else if cancel {
            store::discard(&file).map_err(|error| error.to_string())?;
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
    .map_err(|error| error.to_string())?
}

#[cfg(windows)]
fn background_priority() {
    use windows_sys::Win32::System::Threading::{
        GetCurrentThread, SetThreadPriority, THREAD_MODE_BACKGROUND_BEGIN,
    };
    // The Windows background mode applies CPU, memory and disk scheduling priorities.
    if unsafe { SetThreadPriority(GetCurrentThread(), THREAD_MODE_BACKGROUND_BEGIN as i32) } == 0 {
        crate::db::opening_index::tasks::lower_priority();
    }
}

#[cfg(not(windows))]
fn background_priority() {}
