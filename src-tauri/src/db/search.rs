use diesel::{connection::DefaultLoadingMode, prelude::*};
use log::info;
use rayon::prelude::*;
use serde::{Deserialize, Serialize};
use shakmaty::{
    fen::Fen, san::SanPlus, Bitboard, ByColor, CastlingMode, Chess, EnPassantMode, FromSetup,
    Position, Setup,
};
use specta::Type;
use std::{
    cmp::Reverse,
    collections::{BinaryHeap, HashMap, VecDeque},
    io,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, AtomicUsize, Ordering},
        Arc, Mutex, OnceLock,
    },
    time::{Duration, Instant},
};
use tauri::{Emitter, Manager};
use tokio::sync::{Notify, OwnedSemaphorePermit, Semaphore};

use crate::{
    db::{
        encoding::{decode_move, iter_mainline_move_bytes},
        get_db_or_create, get_material_count, get_pawn_home,
        models::*,
        normalize_games,
        schema::*,
        search_index::{self, DatabaseStamp, GameResult, IndexReader, SearchGameEntryRef},
        ConnectionOptions, MaterialCount,
    },
    error::Error,
    AppState,
};

use super::{
    novelty_filter,
    opening_index::{self, Outcome},
    search_cache::{DiskSearchCache, LearnedSearchCache, SearchCache, SearchKey, SearchSummary},
    GameQuery,
};

#[derive(Debug, Hash, PartialEq, Eq, Clone)]
pub struct ExactData {
    pawn_home: u16,
    material: MaterialCount,
    position: Chess,
}

#[derive(Debug, Hash, PartialEq, Eq, Clone)]
pub struct PartialData {
    // piece_counts: Vec<(Piece, u8)>,
    piece_positions: Setup,
    material: MaterialCount,
}

#[derive(Debug, Hash, PartialEq, Eq, Clone)]
pub enum PositionQuery {
    Exact(ExactData),
    Partial(PartialData),
}

impl PositionQuery {
    pub fn exact_from_fen(fen: &str) -> Result<PositionQuery, Error> {
        let fen = Fen::from_ascii(fen.as_bytes())?;
        let setup = fen.into_setup();
        let castling_mode = CastlingMode::detect(&setup);
        let position: Chess = setup.position(castling_mode)?;
        let pawn_home = get_pawn_home(position.board());
        let material = get_material_count(position.board());
        Ok(PositionQuery::Exact(ExactData {
            pawn_home,
            material,
            position,
        }))
    }

    pub fn partial_from_fen(fen: &str) -> Result<PositionQuery, Error> {
        let fen = Fen::from_ascii(fen.as_bytes())?;
        let setup = fen.into_setup();
        let material = get_material_count(&setup.board);
        Ok(PositionQuery::Partial(PartialData {
            piece_positions: setup,
            material,
        }))
    }
}

#[derive(Debug, Clone, Deserialize, Type, PartialEq, Eq, Hash)]
pub struct PositionQueryJs {
    pub fen: String,
    pub type_: String,
}

fn convert_position_query(query: &PositionQueryJs) -> Result<PositionQuery, Error> {
    match query.type_.as_str() {
        "exact" => PositionQuery::exact_from_fen(&query.fen),
        "partial" => PositionQuery::partial_from_fen(&query.fen),
        _ => Err(io::Error::other("Unknown position search type").into()),
    }
}

impl PositionQuery {
    fn identity(&self) -> (&'static str, String) {
        let (kind, mut setup) = match self {
            Self::Exact(data) => (
                "exact",
                data.position.clone().into_setup(EnPassantMode::Legal),
            ),
            Self::Partial(data) => ("partial", data.piece_positions.clone()),
        };
        setup.halfmoves = 0;
        setup.fullmoves = std::num::NonZeroU32::MIN;
        (kind, Fen::from_setup(setup).to_string())
    }

    fn matches(&self, position: &Chess) -> bool {
        match self {
            PositionQuery::Exact(ref data) => &data.position == position,
            PositionQuery::Partial(ref data) => {
                let query_board = &data.piece_positions.board;
                let tested_board = position.board();

                is_contained(tested_board.white(), query_board.white())
                    && is_contained(tested_board.black(), query_board.black())
                    && is_contained(tested_board.pawns(), query_board.pawns())
                    && is_contained(tested_board.knights(), query_board.knights())
                    && is_contained(tested_board.bishops(), query_board.bishops())
                    && is_contained(tested_board.rooks(), query_board.rooks())
                    && is_contained(tested_board.queens(), query_board.queens())
                    && is_contained(tested_board.kings(), query_board.kings())
            }
        }
    }

    fn is_reachable_by(&self, material: &MaterialCount, pawn_home: u16) -> bool {
        match self {
            PositionQuery::Exact(ref data) => {
                is_end_reachable(data.pawn_home, pawn_home)
                    && is_material_reachable(&data.material, material)
            }
            PositionQuery::Partial(ref data) => is_material_reachable(&data.material, material),
        }
    }

    fn can_reach(&self, material: &MaterialCount, pawn_home: u16) -> bool {
        match self {
            PositionQuery::Exact(ref data) => {
                is_end_reachable(pawn_home, data.pawn_home)
                    && is_material_reachable(material, &data.material)
            }
            PositionQuery::Partial(_) => true,
        }
    }
}

/// Returns true if the end pawn structure is reachable
fn is_end_reachable(end: u16, pos: u16) -> bool {
    end & !pos == 0
}

/// Returns true if the end material is reachable
fn is_material_reachable(end: &MaterialCount, pos: &MaterialCount) -> bool {
    end.white <= pos.white && end.black <= pos.black
}

/// Returns true if the subset is contained in the container
fn is_contained(container: Bitboard, subset: Bitboard) -> bool {
    container & subset == subset
}

#[derive(Debug, Serialize, Deserialize, Clone, Type)]
pub struct PositionStats {
    #[serde(rename = "move")]
    pub move_: String,
    pub white: i32,
    pub draw: i32,
    pub black: i32,
}

#[derive(Clone, Debug, Hash, Eq, PartialEq)]
enum Continuation {
    Move(SanPlus),
    End,
}

fn get_move_after_match(
    move_blob: &[u8],
    fen: Option<&str>,
    query: &PositionQuery,
) -> Result<Option<Continuation>, Error> {
    let chess = if let Some(fen) = fen {
        let setup = Fen::from_ascii(fen.as_bytes())?.into_setup();
        let castling_mode = CastlingMode::detect(&setup);
        Chess::from_setup(setup, castling_mode)?
    } else {
        Chess::default()
    };

    Ok(replay_position(
        chess,
        iter_mainline_move_bytes(move_blob),
        query,
    ))
}

fn replay_position(
    mut chess: Chess,
    mut mainline: impl Iterator<Item = u8>,
    query: &PositionQuery,
) -> Option<Continuation> {
    loop {
        if query.matches(&chess) {
            return match mainline.next() {
                Some(byte) => decode_move(byte, &chess)
                    .map(|next| Continuation::Move(SanPlus::from_move(chess, &next))),
                None => Some(Continuation::End),
            };
        }

        let next = mainline.next().and_then(|byte| decode_move(byte, &chess))?;
        chess.play_unchecked(&next);
        let irreversible =
            next.is_capture() || next.role() == shakmaty::Role::Pawn || next.is_promotion();
        if irreversible
            && !query.is_reachable_by(
                &get_material_count(chess.board()),
                get_pawn_home(chess.board()),
            )
        {
            return None;
        }
    }
}

struct OpeningPrefix {
    position: Chess,
    pawn_home: u16,
    material: MaterialCount,
    children: Vec<(SanPlus, OpeningPrefix)>,
}

impl OpeningPrefix {
    fn new(position: Chess, depth: u8) -> Self {
        let children = if depth == 0 {
            vec![]
        } else {
            position
                .legal_moves()
                .into_iter()
                .map(|next| {
                    let mut child = position.clone();
                    child.play_unchecked(&next);
                    let san = SanPlus::from_move(position.clone(), &next);
                    (san, Self::new(child, depth - 1))
                })
                .collect()
        };
        Self {
            pawn_home: get_pawn_home(position.board()),
            material: get_material_count(position.board()),
            position,
            children,
        }
    }

    fn continuation(
        &self,
        mut moves: impl Iterator<Item = u8>,
        query: &PositionQuery,
    ) -> Option<Continuation> {
        let mut node = self;
        while !node.children.is_empty() {
            if query.matches(&node.position) {
                return match moves.next() {
                    Some(byte) => node
                        .children
                        .get(usize::from(byte))
                        .map(|(san, _)| Continuation::Move(san.clone())),
                    None => Some(Continuation::End),
                };
            }
            node = &node.children.get(usize::from(moves.next()?))?.1;
            if !query.is_reachable_by(&node.material, node.pawn_home) {
                return None;
            }
        }
        replay_position(node.position.clone(), moves, query)
    }
}

struct PositionFilter {
    query: PositionQuery,
}

impl PositionFilter {
    fn new(query: PositionQuery) -> Self {
        Self { query }
    }

    fn continuation(&self, entry: SearchGameEntryRef<'_>) -> Option<Continuation> {
        let end_material = ByColor {
            white: entry.white_material,
            black: entry.black_material,
        };
        if !self.query.can_reach(&end_material, entry.pawn_home) {
            return None;
        }
        if entry.fen.is_none() {
            // Move bytes index legal moves. Reuse their first two levels for standard
            // starts without changing the index or assuming a single move order.
            static PREFIX: OnceLock<OpeningPrefix> = OnceLock::new();
            return PREFIX
                .get_or_init(|| OpeningPrefix::new(Chess::default(), 2))
                .continuation(iter_mainline_move_bytes(entry.moves), &self.query);
        }
        get_move_after_match(entry.moves, entry.fen, &self.query)
            .ok()
            .flatten()
    }
}

#[derive(Clone, Copy, serde::Serialize)]
#[serde(rename_all = "lowercase")]
enum SearchPhase {
    Indexing,
    Searching,
}

#[derive(Clone, serde::Serialize)]
struct ProgressPayload<'a> {
    id: &'a str,
    file: &'a Path,
    phase: SearchPhase,
    processed: usize,
    total: usize,
    progress: f64,
    finished: bool,
}

fn emit_progress(
    app: &tauri::AppHandle,
    file: &Path,
    id: &str,
    phase: SearchPhase,
    processed: usize,
    total: usize,
) {
    let _ = app.emit(
        "search_progress",
        ProgressPayload {
            id,
            file,
            phase,
            processed,
            total,
            progress: if total == 0 {
                0.0
            } else {
                100.0 * processed as f64 / total as f64
            },
            finished: processed == total,
        },
    );
}

#[derive(Default)]
struct SearchCancellation {
    cancelled: AtomicBool,
    notify: Notify,
}

impl SearchCancellation {
    fn cancel(&self) {
        self.cancelled.store(true, Ordering::Relaxed);
        self.notify.notify_one();
    }

    fn check(&self) -> Result<(), Error> {
        if self.cancelled.load(Ordering::Relaxed) {
            Err(Error::SearchStopped)
        } else {
            Ok(())
        }
    }
}

#[derive(Default)]
struct Requests {
    active: HashMap<String, Arc<SearchCancellation>>,
    // IPC handlers can start out of order. Remember a bounded number of early cancellations.
    cancelled: VecDeque<String>,
}

pub(crate) struct SearchState {
    gate: Arc<Semaphore>,
    background_gate: Arc<Semaphore>,
    prefetch_gate: Semaphore,
    foreground: AtomicUsize,
    foreground_done: Notify,
    requests: Mutex<Requests>,
    cache: Mutex<SearchCache>,
    disk: OnceLock<Option<Mutex<DiskSearchCache>>>,
    learned: OnceLock<Option<LearnedSearchCache>>,
}

impl Default for SearchState {
    fn default() -> Self {
        Self {
            gate: Arc::new(Semaphore::new(1)),
            background_gate: Arc::new(Semaphore::new(1)),
            prefetch_gate: Semaphore::new(1),
            foreground: AtomicUsize::new(0),
            foreground_done: Notify::new(),
            requests: Mutex::default(),
            cache: Mutex::default(),
            disk: OnceLock::new(),
            learned: OnceLock::new(),
        }
    }
}

impl SearchState {
    fn register(self: &Arc<Self>, id: Option<String>) -> Result<SearchRequest, Error> {
        let cancellation = Arc::new(SearchCancellation::default());
        if let Some(id) = &id {
            let mut requests = self.requests.lock().unwrap();
            if let Some(position) = requests
                .cancelled
                .iter()
                .position(|cancelled| cancelled == id)
            {
                requests.cancelled.remove(position);
                return Err(Error::SearchStopped);
            }
            if requests.active.contains_key(id) {
                return Err(Error::SearchStopped);
            }
            requests
                .active
                .insert(id.clone(), Arc::clone(&cancellation));
        }
        Ok(SearchRequest {
            state: self.clone(),
            cancellation,
            id,
        })
    }

    pub(super) fn has_foreground_search(&self) -> bool {
        self.foreground.load(Ordering::Relaxed) != 0
    }

    pub(super) fn clear_cache(&self) {
        *self.cache.lock().unwrap() = SearchCache::default();
    }

    fn disk_cache(&self, app: &tauri::AppHandle) -> Option<&Mutex<DiskSearchCache>> {
        self.disk
            .get_or_init(|| {
                let directory = app.path().app_cache_dir().ok()?;
                std::fs::create_dir_all(&directory).ok()?;
                DiskSearchCache::open(&directory.join("opening-statistics-v1.sqlite"))
                    .ok()
                    .map(Mutex::new)
            })
            .as_ref()
    }

    fn learned_cache(&self, app: &tauri::AppHandle) -> Option<&LearnedSearchCache> {
        self.learned
            .get_or_init(|| {
                let file = app
                    .path()
                    .app_cache_dir()
                    .ok()?
                    .join("repertoire-statistics-v1.sqlite");
                LearnedSearchCache::new(file, opening_index::tasks::lower_priority).ok()
            })
            .as_ref()
    }

    fn foreground(&self) -> ForegroundSearch<'_> {
        self.foreground.fetch_add(1, Ordering::SeqCst);
        ForegroundSearch(self)
    }
}

struct ForegroundSearch<'a>(&'a SearchState);

impl Drop for ForegroundSearch<'_> {
    fn drop(&mut self) {
        if self.0.foreground.fetch_sub(1, Ordering::SeqCst) == 1 {
            self.0.foreground_done.notify_waiters();
        }
    }
}

struct SearchRequest {
    state: Arc<SearchState>,
    cancellation: Arc<SearchCancellation>,
    id: Option<String>,
}

impl SearchRequest {
    async fn wait(&self) -> Result<OwnedSemaphorePermit, Error> {
        self.acquire(&self.state.gate).await
    }

    async fn acquire(&self, gate: &Arc<Semaphore>) -> Result<OwnedSemaphorePermit, Error> {
        self.cancellation.check()?;
        tokio::select! {
            _ = self.cancellation.notify.notified() => Err(Error::SearchStopped),
            permit = gate.clone().acquire_owned() => {
                self.cancellation.check()?;
                permit.map_err(|_| Error::SearchStopped)
            }
        }
    }

    async fn wait_background(&self) -> Result<OwnedSemaphorePermit, Error> {
        loop {
            self.cancellation.check()?;
            let foreground_done = self.state.foreground_done.notified();
            if self.state.foreground.load(Ordering::SeqCst) != 0 {
                tokio::select! {
                    _ = self.cancellation.notify.notified() => return Err(Error::SearchStopped),
                    _ = foreground_done => {}
                }
                continue;
            }
            let permit = self.wait().await?;
            if self.state.foreground.load(Ordering::SeqCst) == 0 {
                return Ok(permit);
            }
        }
    }
}

impl Drop for SearchRequest {
    fn drop(&mut self) {
        if let Some(id) = &self.id {
            self.state.requests.lock().unwrap().active.remove(id);
        }
    }
}

#[tauri::command]
#[specta::specta]
pub fn cancel_position_search(request_id: String, state: tauri::State<'_, AppState>) {
    let mut requests = state.database_search.requests.lock().unwrap();
    if let Some(active) = requests.active.get(&request_id) {
        active.cancel();
        return;
    }
    if !requests.cancelled.contains(&request_id) {
        if requests.cancelled.len() == 128 {
            requests.cancelled.pop_front();
        }
        requests.cancelled.push_back(request_id);
    }
}

fn open_index(
    file: &Path,
    stamp: DatabaseStamp,
    app: &tauri::AppHandle,
    id: &str,
    rebuild: bool,
) -> Result<IndexReader, Error> {
    if !rebuild {
        match IndexReader::open(file, stamp) {
            Ok(index) => return Ok(index),
            Err(error)
                if matches!(
                    error.kind(),
                    io::ErrorKind::NotFound
                        | io::ErrorKind::InvalidData
                        | io::ErrorKind::UnexpectedEof
                ) => {}
            Err(error) => return Err(error.into()),
        }
    }
    let started = Instant::now();
    let mut last_update = None::<Instant>;
    search_index::generate(file, stamp, |processed, total| {
        if processed == total
            || last_update.is_none_or(|last| last.elapsed() >= Duration::from_millis(200))
        {
            emit_progress(app, file, id, SearchPhase::Indexing, processed, total);
            last_update = Some(Instant::now());
        }
    })
    .map_err(|error| {
        io::Error::other(format!(
            "Could not build the reference database search index: {error}"
        ))
    })?;
    info!("Built search index in {:.2?}", started.elapsed());
    Ok(IndexReader::open(file, stamp)?)
}

fn query_pool(background: bool, speculative: bool) -> Result<&'static rayon::ThreadPool, Error> {
    static FOREGROUND: OnceLock<Result<rayon::ThreadPool, rayon::ThreadPoolBuildError>> =
        OnceLock::new();
    static BACKGROUND: OnceLock<Result<rayon::ThreadPool, rayon::ThreadPoolBuildError>> =
        OnceLock::new();
    static PREFETCH: OnceLock<Result<rayon::ThreadPool, rayon::ThreadPoolBuildError>> =
        OnceLock::new();
    let (pool, limit) = if speculative {
        (&PREFETCH, 1)
    } else if background {
        (&BACKGROUND, 2)
    } else {
        (&FOREGROUND, 4)
    };
    pool.get_or_init(|| {
        let threads = std::thread::available_parallelism()
            .map_or(1, |cores| (cores.get() - 1).clamp(1, limit));
        let builder = rayon::ThreadPoolBuilder::new().num_threads(threads);
        if background || speculative {
            builder
                .start_handler(|_| opening_index::tasks::lower_priority())
                .build()
        } else {
            builder.build()
        }
    })
    .as_ref()
    .map_err(|error| io::Error::other(error.to_string()).into())
}

#[derive(Default)]
struct Matches {
    openings: HashMap<Continuation, [i32; 3]>,
    top_games: BinaryHeap<Reverse<(i16, i32)>>,
}

impl Matches {
    const MAX_SAMPLES: usize = 500;

    fn add_game(&mut self, game: (i16, i32)) {
        if self.top_games.len() < Self::MAX_SAMPLES {
            self.top_games.push(Reverse(game));
        } else if let Some(mut lowest) = self.top_games.peek_mut() {
            if game > lowest.0 {
                *lowest = Reverse(game);
            }
        }
    }

    fn record(&mut self, entry: SearchGameEntryRef<'_>, next: Continuation, samples: bool) {
        let result = match entry.result {
            GameResult::WhiteWin => 0,
            GameResult::BlackWin => 2,
            _ => 1,
        };
        self.openings.entry(next).or_default()[result] += 1;
        if samples {
            self.add_game((entry.white_elo.max(entry.black_elo), entry.id));
        }
    }

    fn merge(mut self, other: Self) -> Self {
        for (next, counts) in other.openings {
            let combined = self.openings.entry(next).or_default();
            for (count, extra) in combined.iter_mut().zip(counts) {
                *count += extra;
            }
        }
        for Reverse(game) in other.top_games {
            self.add_game(game);
        }
        self
    }

    fn finish(self, samples: bool) -> SearchSummary {
        SearchSummary {
            openings: self
                .openings
                .into_iter()
                .map(|(next, [white, draw, black])| PositionStats {
                    move_: match next {
                        Continuation::Move(san) => san.to_string(),
                        Continuation::End => "*".into(),
                    },
                    white,
                    draw,
                    black,
                })
                .collect(),
            ids: samples.then(|| {
                self.top_games
                    .into_iter()
                    .map(|Reverse((_, id))| id)
                    .collect()
            }),
            opening_indexed: false,
        }
    }
}

#[derive(Clone, Default, Serialize)]
struct SearchProfile {
    source: &'static str,
    purpose: &'static str,
    lookup_ms: f64,
    novelty_ms: f64,
    queue_ms: f64,
    index_ms: f64,
    read_ms: f64,
    match_ms: f64,
    sample_ms: f64,
    total_ms: f64,
    stats_json_ms: f64,
    stats_json_bytes: usize,
    rows: usize,
    pauses: usize,
}

fn elapsed_ms(start: Instant) -> f64 {
    start.elapsed().as_secs_f64() * 1000.0
}

fn scan_index(
    index: &mut IndexReader,
    pool: &rayon::ThreadPool,
    filter: &PositionFilter,
    query: &GameQuery,
    cancellation: &SearchCancellation,
    preempt: Option<&AtomicUsize>,
    samples: bool,
    profile: &mut SearchProfile,
    mut yield_to_foreground: impl FnMut() -> Result<Option<Arc<SearchSummary>>, Error>,
    mut progress: impl FnMut(usize, usize),
) -> Result<Arc<SearchSummary>, Error> {
    let result = query
        .wanted_result
        .as_deref()
        .and_then(|value| match value {
            "whitewon" => Some(GameResult::WhiteWin),
            "blackwon" => Some(GameResult::BlackWin),
            "draw" => Some(GameResult::Draw),
            _ => None,
        });
    let mut matches = Matches::default();
    let mut processed = 0;
    let total = index.total;
    progress(0, total);
    let mut last_update = Instant::now();
    loop {
        cancellation.check()?;
        if let Some(summary) = yield_to_foreground()? {
            profile.pauses += 1;
            return Ok(summary);
        }
        let started = Instant::now();
        let Some(batch) = index.next_batch()? else {
            break;
        };
        profile.read_ms += elapsed_ms(started);
        let started = Instant::now();
        let found = pool.install(|| {
            batch
                .par_iter()
                .try_fold(Matches::default, |mut matches, game| {
                    cancellation.check()?;
                    if preempt.is_some_and(|active| active.load(Ordering::Relaxed) != 0) {
                        return Err(Error::SearchStopped);
                    }
                    let entry = SearchGameEntryRef::from(game);
                    if query.player1.is_none_or(|id| id == entry.white_id)
                        && query.player2.is_none_or(|id| id == entry.black_id)
                        && result.is_none_or(|result| result == entry.result)
                        && entry.date.is_none_or(|date| {
                            query
                                .start_date
                                .as_deref()
                                .is_none_or(|start| date >= start)
                                && query.end_date.as_deref().is_none_or(|end| date <= end)
                        })
                    {
                        if let Some(next) = filter.continuation(entry) {
                            matches.record(entry, next, samples);
                        }
                    }
                    Ok::<_, Error>(matches)
                })
                .try_reduce(Matches::default, |left, right| Ok(left.merge(right)))
        })?;
        matches = matches.merge(found);
        profile.match_ms += elapsed_ms(started);
        processed += batch.len();
        profile.rows += batch.len();
        if processed == total || last_update.elapsed() >= Duration::from_millis(200) {
            progress(processed, total);
            last_update = Instant::now();
        }
    }
    Ok(Arc::new(matches.finish(samples)))
}

fn sample_games(
    file: &Path,
    ids: &[i32],
    state: &tauri::State<'_, AppState>,
    cancellation: &SearchCancellation,
) -> Result<Vec<NormalizedGame>, Error> {
    if ids.is_empty() {
        return Ok(Vec::new());
    }
    let path = file
        .to_str()
        .ok_or_else(|| io::Error::other("Invalid reference database path"))?;
    let db = &mut get_db_or_create(state, path, ConnectionOptions::default())?;
    let (white_players, black_players) = diesel::alias!(players as white, players as black);
    let query = games::table
        .inner_join(white_players.on(games::white_id.eq(white_players.field(players::id))))
        .inner_join(black_players.on(games::black_id.eq(black_players.field(players::id))))
        .inner_join(events::table.on(games::event_id.eq(events::id)))
        .inner_join(sites::table.on(games::site_id.eq(sites::id)))
        .filter(games::id.eq_any(ids))
        .order((games::white_elo.desc(), games::black_elo.desc()));

    // Large annotations can make a handful of games disproportionately expensive to decode.
    let mut budget = 4 * 1024 * 1024usize;
    let mut games = Vec::new();
    for row in query.load_iter::<(Game, Player, Player, Event, Site), DefaultLoadingMode>(db)? {
        cancellation.check()?;
        let row = row?;
        if row.0.moves.len() > budget.min(128 * 1024) {
            continue;
        }
        let Some(game) = normalize_games(vec![row]).pop() else {
            continue;
        };
        if game.moves.len() > budget {
            continue;
        }
        budget -= game.moves.len();
        games.push(game);
    }
    Ok(games)
}

fn indexed_outcome(query: &GameQuery) -> Option<Outcome> {
    let GameQuery {
        options: None,
        player1: None,
        player2: None,
        tournament_id: None,
        start_date: None,
        end_date: None,
        range1: None,
        range2: None,
        sides: None,
        outcome: None,
        position: _,
        wanted_result,
    } = query
    else {
        return None;
    };
    match wanted_result.as_deref() {
        None | Some("any") => Some(Outcome::All),
        Some("whitewon") => Some(Outcome::White),
        Some("draw") => Some(Outcome::Draw),
        Some("blackwon") => Some(Outcome::Black),
        _ => None,
    }
}

fn opening_summary(
    file: &Path,
    stamp: DatabaseStamp,
    query: &GameQuery,
    position: &PositionQuery,
    samples: bool,
) -> Option<SearchSummary> {
    let PositionQuery::Exact(exact) = position else {
        return None;
    };
    if samples {
        return None;
    }
    match opening_index::lookup(file, stamp, &exact.position, indexed_outcome(query)?) {
        Ok(openings) => openings.map(|openings| SearchSummary {
            openings,
            ids: None,
            opening_indexed: true,
        }),
        Err(error) => {
            log::debug!("Opening index unavailable for this search: {error}");
            None
        }
    }
}

#[derive(Clone, Copy, Deserialize, Type, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum LiveOpeningSearch {
    Learn,
    PrefetchCached,
    Prefetch,
}

#[tauri::command]
#[specta::specta]
pub async fn search_position(
    file: PathBuf,
    query: GameQuery,
    app: tauri::AppHandle,
    tab_id: String,
    request_id: Option<String>,
    include_games: Option<bool>,
    background: Option<bool>,
    opening: Option<LiveOpeningSearch>,
    state: tauri::State<'_, AppState>,
) -> Result<(Vec<PositionStats>, Vec<NormalizedGame>), Error> {
    let started = Instant::now();
    let Some(position) = query.position.as_ref() else {
        return Ok((vec![], vec![]));
    };
    let filter = PositionFilter::new(convert_position_query(position)?);
    let request = state.database_search.register(request_id)?;
    let samples = include_games.unwrap_or(true);
    let background = background.unwrap_or(false);
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let cancellation = &request.cancellation;
        cancellation.check()?;
        let speculative = matches!(
            opening,
            Some(LiveOpeningSearch::Prefetch | LiveOpeningSearch::PrefetchCached)
        );
        let exact_opening = !samples
            && matches!(filter.query, PositionQuery::Exact(_))
            && matches!(indexed_outcome(&query), Some(Outcome::All));
        let learn = opening == Some(LiveOpeningSearch::Learn) && exact_opening;
        let _prefetch = if speculative {
            if !exact_opening || state.database_search.has_foreground_search() {
                return Err(Error::SearchStopped);
            }
            Some(
                state
                    .database_search
                    .prefetch_gate
                    .try_acquire()
                    .map_err(|_| Error::SearchStopped)?,
            )
        } else {
            None
        };
        let _foreground = (!background && !speculative).then(|| state.database_search.foreground());
        let mut profile = SearchProfile {
            purpose: match opening {
                Some(LiveOpeningSearch::Learn) => "build",
                Some(LiveOpeningSearch::PrefetchCached) => "prefetch-cached",
                Some(LiveOpeningSearch::Prefetch) => "prefetch",
                None if background => "background",
                None => "foreground",
            },
            ..Default::default()
        };
        let stamp = DatabaseStamp::read(&file)?;
        let (kind, fen) = filter.query.identity();
        let key = SearchKey::new(&file, stamp, kind, fen, &query);
        let from_memory = || {
            state
                .database_search
                .cache
                .lock()
                .unwrap()
                .get(&key, samples)
        };
        let cached = from_memory();
        let summary = if let Some(summary) = cached {
            profile.source = "memory";
            Some(summary)
        } else if let Some(summary) = opening_summary(&file, stamp, &query, &filter.query, samples)
        {
            profile.source = "opening-index";
            Some(Arc::new(summary))
        } else if let Some(learned) = exact_opening
            .then(|| state.database_search.learned_cache(&app))
            .flatten()
            .and_then(|cache| cache.get(&key))
        {
            profile.source = "repertoire-index";
            Some(Arc::new(learned))
        } else {
            state.database_search.disk_cache(&app).and_then(|cache| {
                let cached = if speculative {
                    cache.try_lock().ok()?.peek(&key, samples)
                } else if learn {
                    // Promote previously cached exact results through the idle writer.
                    cache.lock().unwrap().peek(&key, samples)
                } else {
                    cache.lock().unwrap().get(&key, samples)
                };
                cached.map(|cached| {
                    profile.source = "disk";
                    Arc::new(cached)
                })
            })
        }
        .or_else(|| {
            let PositionQuery::Exact(exact) = &filter.query else {
                return None;
            };
            if speculative {
                return None;
            }
            let began = Instant::now();
            let absent =
                novelty_filter::absent(&file, stamp, &exact.position).unwrap_or_else(|error| {
                    log::debug!("Novelty filter unavailable for this search: {error}");
                    false
                });
            profile.novelty_ms = elapsed_ms(began);
            if !absent {
                return None;
            }
            profile.source = "novelty-filter";
            Some(Arc::new(SearchSummary {
                openings: Vec::new(),
                ids: samples.then(Vec::new),
                // Like an opening index hit, the proof is already on disk.
                opening_indexed: true,
            }))
        });
        profile.lookup_ms = elapsed_ms(started);
        let runtime = tokio::runtime::Handle::current();
        let mut permit = None;
        let summary = if let Some(summary) = summary {
            summary
        } else {
            if opening == Some(LiveOpeningSearch::PrefetchCached) {
                return Err(Error::SearchStopped);
            }
            profile.source = "scan";
            let queued = Instant::now();
            let deadline = queued + Duration::from_millis(2200);
            let speculation_allowed = || {
                if speculative
                    && (Instant::now() >= deadline
                        || state.database_search.has_foreground_search()
                        || state.is_analyzing()
                        || state.index_work.is_running())
                {
                    return Err(Error::SearchStopped);
                }
                Ok(())
            };
            speculation_allowed()?;
            let _background = if speculative {
                Some(
                    state
                        .database_search
                        .background_gate
                        .clone()
                        .try_acquire_owned()
                        .map_err(|_| Error::SearchStopped)?,
                )
            } else if background {
                Some(runtime.block_on(request.acquire(&state.database_search.background_gate))?)
            } else {
                None
            };
            permit = Some(if speculative {
                // Never line up behind another scan and never create or repair a
                // scan index for a guessed position.
                state
                    .database_search
                    .gate
                    .clone()
                    .try_acquire_owned()
                    .map_err(|_| Error::SearchStopped)?
            } else {
                runtime.block_on(if_background_wait(&request, background))?
            });
            profile.queue_ms = elapsed_ms(queued);
            if let Some(cached) = from_memory() {
                profile.source = "memory";
                cached
            } else {
                let mut pauses = 0;
                let mut run = |rebuild| {
                    let opened = Instant::now();
                    let mut index = if speculative {
                        speculation_allowed()?;
                        IndexReader::open(&file, stamp)?
                    } else {
                        open_index(&file, stamp, &app, &tab_id, rebuild)?
                    };
                    profile.index_ms += elapsed_ms(opened);
                    scan_index(
                        &mut index,
                        query_pool(background, speculative)?,
                        &filter,
                        &query,
                        cancellation,
                        speculative.then_some(&state.database_search.foreground),
                        samples,
                        &mut profile,
                        || {
                            speculation_allowed()?;
                            if background
                                && !speculative
                                && state.database_search.foreground.load(Ordering::SeqCst) != 0
                            {
                                pauses += 1;
                                drop(permit.take());
                                permit = Some(runtime.block_on(request.wait_background())?);
                                return Ok(from_memory());
                            }
                            Ok(None)
                        },
                        |processed, total| {
                            emit_progress(
                                &app,
                                &file,
                                &tab_id,
                                SearchPhase::Searching,
                                processed,
                                total,
                            )
                        },
                    )
                };
                let summary = match run(false) {
                    Err(Error::Io(error))
                        if !speculative
                            && matches!(
                                error.kind(),
                                io::ErrorKind::InvalidData | io::ErrorKind::UnexpectedEof
                            ) =>
                    {
                        cancellation.check()?;
                        run(true)?
                    }
                    result => result?,
                };
                profile.pauses = pauses;
                if DatabaseStamp::read(&file)? != stamp {
                    return Err(io::Error::other(
                        "Reference database changed during the search. Try again.",
                    )
                    .into());
                }
                cancellation.check()?;
                speculation_allowed()?;
                if !learn && !speculative {
                    if let Some(cache) = state.database_search.disk_cache(&app) {
                        cache.lock().unwrap().insert(&key, &summary);
                    }
                }
                summary
            }
        };
        if learn && !summary.opening_indexed {
            cancellation.check()?;
            if let Some(cache) = state.database_search.learned_cache(&app) {
                cache.remember(key.clone(), Arc::clone(&summary));
            }
        }
        state
            .database_search
            .cache
            .lock()
            .unwrap()
            .insert(key, summary.clone());

        cancellation.check()?;
        let games = if samples && summary.ids.as_ref().is_some_and(|ids| !ids.is_empty()) {
            if permit.is_none() {
                permit = Some(runtime.block_on(if_background_wait(&request, background))?);
            }
            let began = Instant::now();
            let games = sample_games(
                &file,
                summary.ids.as_deref().unwrap_or_default(),
                &state,
                cancellation,
            )?;
            profile.sample_ms = elapsed_ms(began);
            games
        } else {
            vec![]
        };
        drop(permit);
        if std::env::var_os("CHESSORA_PROFILE_SEARCH").is_some() {
            let encode = Instant::now();
            profile.stats_json_bytes =
                serde_json::to_vec(&summary.openings).map_or(0, |data| data.len());
            profile.stats_json_ms = elapsed_ms(encode);
            profile.total_ms = elapsed_ms(started);
            let _ = app.emit("search_profile", (tab_id, profile));
        }
        Ok((summary.openings.clone(), games))
    })
    .await
    .map_err(io::Error::other)?
}

async fn if_background_wait(
    request: &SearchRequest,
    background: bool,
) -> Result<OwnedSemaphorePermit, Error> {
    if background {
        request.wait_background().await
    } else {
        request.wait().await
    }
}

pub async fn is_position_in_db(
    file: PathBuf,
    query: GameQuery,
    app: tauri::AppHandle,
    cancelled: Arc<AtomicBool>,
) -> Result<bool, Error> {
    let Some(position) = query.position.as_ref() else {
        return Ok(false);
    };
    let filter = PositionFilter::new(convert_position_query(position)?);
    let (kind, fen) = filter.query.identity();
    let state = app.state::<AppState>().database_search.clone();
    let permit = state
        .gate
        .clone()
        .acquire_owned()
        .await
        .map_err(|_| Error::SearchStopped)?;
    tauri::async_runtime::spawn_blocking(move || {
        let _permit = permit;
        let stamp = DatabaseStamp::read(&file)?;
        let key = SearchKey::new(&file, stamp, kind, fen, &query);
        let cached = state.cache.lock().unwrap().get(&key, false);
        if let Some(cached) = cached {
            return Ok(!cached.openings.is_empty());
        }
        let mut index = open_index(&file, stamp, &app, "analysis-novelty", false)?;
        let pool = query_pool(true, false)?;
        while !cancelled.load(Ordering::Relaxed) {
            let Some(batch) = index.next_batch()? else {
                return Ok(false);
            };
            if pool.install(|| {
                batch.par_iter().any(|game| {
                    filter
                        .continuation(SearchGameEntryRef::from(game))
                        .is_some()
                })
            }) {
                return Ok(true);
            }
        }
        Err(Error::AnalysisCancelled)
    })
    .await
    .map_err(io::Error::other)?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn opening_prefix_reuses_the_same_san_as_replaying_moves() {
        let first = Chess::default();
        let prefix = OpeningPrefix::new(first.clone(), 2);
        let exact = |position: &Chess| {
            PositionQuery::exact_from_fen(
                &Fen::from_position(position.clone(), EnPassantMode::Legal).to_string(),
            )
            .unwrap()
        };
        let initial_query = exact(&first);
        for (first_byte, first_move) in first.legal_moves().into_iter().enumerate() {
            let first_byte = first_byte as u8;
            let mut second = first.clone();
            second.play_unchecked(&first_move);
            let second_query = exact(&second);
            assert_eq!(
                prefix.continuation([first_byte].into_iter(), &initial_query),
                replay_position(first.clone(), [first_byte].into_iter(), &initial_query),
            );
            for second_byte in 0..second.legal_moves().len() as u8 {
                let moves = [first_byte, second_byte];
                assert_eq!(
                    prefix.continuation(moves.into_iter(), &second_query),
                    replay_position(first.clone(), moves.into_iter(), &second_query),
                );
            }
        }
    }

    #[test]
    fn exact_identity_preserves_rights_and_ignores_clock_counters() {
        let initial = "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w ";
        let standard = PositionQuery::exact_from_fen(&format!("{initial}KQkq - 0 1")).unwrap();
        let transposed = PositionQuery::exact_from_fen(&format!("{initial}KQkq - 4 7")).unwrap();
        let rights_lost = PositionQuery::exact_from_fen(&format!("{initial}- - 0 1")).unwrap();
        assert_eq!(standard.identity(), transposed.identity());
        assert_ne!(standard.identity(), rights_lost.identity());
        assert!(!rights_lost.matches(&Chess::default()));

        let key = |board, en_passant| {
            PositionQuery::exact_from_fen(&format!("{board} w - {en_passant} 0 2"))
                .unwrap()
                .identity()
        };
        let capturable = "4k3/8/8/3pP3/8/8/8/4K3";
        assert_ne!(key(capturable, "d6"), key(capturable, "-"));
        let uncapturable = "4k3/8/8/3p4/8/8/8/4K3";
        assert_eq!(key(uncapturable, "d6"), key(uncapturable, "-"));
    }

    fn assert_partial_match(fen1: &str, fen2: &str) {
        let query = PositionQuery::partial_from_fen(fen1).unwrap();
        let fen = Fen::from_ascii(fen2.as_bytes()).unwrap();
        let chess = Chess::from_setup(fen.into_setup(), shakmaty::CastlingMode::Chess960).unwrap();
        assert!(query.matches(&chess));
    }

    #[test]
    fn exact_matches() {
        let query = PositionQuery::exact_from_fen(
            "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1",
        )
        .unwrap();
        let chess = Chess::default();
        assert!(query.matches(&chess));
    }

    #[test]
    fn empty_matches_anything() {
        assert_partial_match(
            "8/8/8/8/8/8/8/8 w - - 0 1",
            "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1",
        );
    }

    #[test]
    fn correct_partial_match() {
        assert_partial_match(
            "8/8/8/8/8/8/8/6N1 w - - 0 1",
            "3k4/8/8/8/8/4P3/3PKP2/6N1 w - - 0 1",
        );
    }

    #[test]
    #[should_panic]
    fn fail_partial_match() {
        assert_partial_match(
            "8/8/8/8/8/8/8/6N1 w - - 0 1",
            "3k4/8/8/8/8/4P3/3PKP2/7N w - - 0 1",
        );
        assert_partial_match(
            "8/8/8/8/8/8/8/6N1 w - - 0 1",
            "3k4/8/8/8/8/4P3/3PKP2/6n1 w - - 0 1",
        );
    }

    #[test]
    fn correct_exact_is_reachable() {
        let query =
            PositionQuery::exact_from_fen("rnbqkb1r/pppp1ppp/5n2/4p3/4P3/2N5/PPPP1PPP/R1BQKBNR")
                .unwrap();
        let chess = Chess::default();
        assert!(query.is_reachable_by(
            &get_material_count(chess.board()),
            get_pawn_home(chess.board())
        ));
    }

    #[test]
    fn correct_partial_is_reachable() {
        let query = PositionQuery::partial_from_fen("8/8/8/8/8/8/8/8").unwrap();
        let chess = Chess::default();
        assert!(query.is_reachable_by(
            &get_material_count(chess.board()),
            get_pawn_home(chess.board())
        ));
    }

    #[test]
    fn correct_partial_can_reach() {
        let query = PositionQuery::partial_from_fen("8/8/8/8/8/8/8/8").unwrap();
        let chess = Chess::default();
        assert!(query.can_reach(
            &get_material_count(chess.board()),
            get_pawn_home(chess.board())
        ));
    }

    #[test]
    fn get_move_after_exact_match_test() {
        let game = vec![12, 12]; // 1. e4 e5

        let query = PositionQuery::exact_from_fen(
            "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1",
        )
        .unwrap();
        let result = get_move_after_match(&game, None, &query).unwrap();
        assert_eq!(
            result,
            Some(Continuation::Move(SanPlus::from_ascii(b"e4").unwrap()))
        );

        let query = PositionQuery::exact_from_fen(
            "rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq e3 0 1",
        )
        .unwrap();
        let result = get_move_after_match(&game, None, &query).unwrap();
        assert_eq!(
            result,
            Some(Continuation::Move(SanPlus::from_ascii(b"e5").unwrap()))
        );

        let query = PositionQuery::exact_from_fen(
            "rnbqkbnr/pppp1ppp/8/4p3/4P3/8/PPPP1PPP/RNBQKBNR w KQkq - 0 2",
        )
        .unwrap();
        let result = get_move_after_match(&game, None, &query).unwrap();
        assert_eq!(result, Some(Continuation::End));
    }

    #[test]
    fn get_move_after_partial_match_test() {
        let game = vec![12, 12]; // 1. e4 e5

        let query = PositionQuery::partial_from_fen("8/pppppppp/8/8/8/8/PPPPPPPP/8").unwrap();
        let result = get_move_after_match(&game, None, &query).unwrap();
        assert_eq!(
            result,
            Some(Continuation::Move(SanPlus::from_ascii(b"e4").unwrap()))
        );
    }

    #[tokio::test]
    async fn queued_search_stops_on_cancellation() {
        let state = Arc::new(SearchState::default());
        let permit = state.gate.clone().acquire_owned().await.unwrap();
        let obsolete = state.register(Some("obsolete".into())).unwrap();
        let cancellation = obsolete.cancellation.clone();
        let queued = tokio::spawn(async move { obsolete.wait().await });
        cancellation.cancel();
        assert!(matches!(queued.await.unwrap(), Err(Error::SearchStopped)));
        drop(permit);
        assert!(state.requests.lock().unwrap().active.is_empty());
        assert!(state
            .register(Some("next".into()))
            .unwrap()
            .wait()
            .await
            .is_ok());
    }
}
