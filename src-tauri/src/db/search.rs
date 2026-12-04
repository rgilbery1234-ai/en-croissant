use diesel::{connection::DefaultLoadingMode, prelude::*};
use log::info;
use rayon::prelude::*;
use serde::{Deserialize, Serialize};
use shakmaty::{
    fen::Fen, san::SanPlus, Bitboard, ByColor, CastlingMode, Chess, FromSetup, Position, Setup,
};
use specta::Type;
use std::{
    cmp::Reverse,
    collections::{BinaryHeap, HashMap, VecDeque},
    io,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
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

use super::GameQuery;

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
    fn matches(&self, position: &Chess) -> bool {
        match self {
            PositionQuery::Exact(ref data) => {
                data.position.turn() == position.turn() && data.position.board() == position.board()
            }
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
    let mut chess = if let Some(fen) = fen {
        let setup = Fen::from_ascii(fen.as_bytes())?.into_setup();
        let castling_mode = CastlingMode::detect(&setup);
        Chess::from_setup(setup, castling_mode)?
    } else {
        Chess::default()
    };

    let mut mainline = iter_mainline_move_bytes(move_blob);
    loop {
        if query.matches(&chess) {
            return Ok(match mainline.next() {
                Some(byte) => decode_move(byte, &chess)
                    .map(|next| Continuation::Move(SanPlus::from_move(chess, &next))),
                None => Some(Continuation::End),
            });
        }

        let Some(next) = mainline.next().and_then(|byte| decode_move(byte, &chess)) else {
            return Ok(None);
        };
        chess.play_unchecked(&next);
        let irreversible =
            next.is_capture() || next.role() == shakmaty::Role::Pawn || next.is_promotion();
        if irreversible
            && !query.is_reachable_by(
                &get_material_count(chess.board()),
                get_pawn_home(chess.board()),
            )
        {
            return Ok(None);
        }
    }
}

struct PositionFilter {
    query: PositionQuery,
    first_moves: Option<Vec<Continuation>>,
}

impl PositionFilter {
    fn new(query: PositionQuery) -> Self {
        let initial = Chess::default();
        // The initial-position query is common in Build and the database explorer.
        // Standard games can use the same first-move table without replaying the board.
        let first_moves = query.matches(&initial).then(|| {
            initial
                .legal_moves()
                .iter()
                .map(|next| Continuation::Move(SanPlus::from_move(initial.clone(), next)))
                .collect()
        });
        Self { query, first_moves }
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
            if let Some(first_moves) = &self.first_moves {
                return match iter_mainline_move_bytes(entry.moves).next() {
                    Some(byte) => first_moves.get(byte as usize).cloned(),
                    None => Some(Continuation::End),
                };
            }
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

#[derive(Clone, Eq, PartialEq)]
struct SearchKey {
    file: PathBuf,
    stamp: DatabaseStamp,
    query: GameQuery,
}

#[derive(Default)]
struct SearchSummary {
    openings: Vec<PositionStats>,
    ids: Vec<i32>,
}

#[derive(Default)]
struct SearchCache {
    results: VecDeque<(SearchKey, Arc<SearchSummary>, usize)>,
    bytes: usize,
}

impl SearchCache {
    const MAX_RESULTS: usize = 128;
    const MAX_BYTES: usize = 4 * 1024 * 1024;

    fn get(&mut self, key: &SearchKey) -> Option<Arc<SearchSummary>> {
        let i = self
            .results
            .iter()
            .position(|(cached, _, _)| cached == key)?;
        let entry = self.results.remove(i)?;
        let summary = Arc::clone(&entry.1);
        self.results.push_back(entry);
        Some(summary)
    }

    fn insert(&mut self, key: SearchKey, summary: Arc<SearchSummary>) {
        let bytes = summary.ids.capacity() * std::mem::size_of::<i32>()
            + summary.openings.capacity() * std::mem::size_of::<PositionStats>()
            + summary
                .openings
                .iter()
                .map(|row| row.move_.capacity())
                .sum::<usize>();
        if bytes > Self::MAX_BYTES {
            return;
        }
        while self.results.len() == Self::MAX_RESULTS || self.bytes + bytes > Self::MAX_BYTES {
            if let Some((_, _, evicted)) = self.results.pop_front() {
                self.bytes -= evicted;
            }
        }
        self.bytes += bytes;
        self.results.push_back((key, summary, bytes));
    }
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
    requests: Mutex<Requests>,
    cache: Mutex<SearchCache>,
}

impl Default for SearchState {
    fn default() -> Self {
        Self {
            gate: Arc::new(Semaphore::new(1)),
            requests: Mutex::default(),
            cache: Mutex::default(),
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

    pub(super) fn clear_cache(&self) {
        *self.cache.lock().unwrap() = SearchCache::default();
    }
}

struct SearchRequest {
    state: Arc<SearchState>,
    cancellation: Arc<SearchCancellation>,
    id: Option<String>,
}

impl SearchRequest {
    async fn wait(&self) -> Result<OwnedSemaphorePermit, Error> {
        self.cancellation.check()?;
        tokio::select! {
            _ = self.cancellation.notify.notified() => Err(Error::SearchStopped),
            permit = self.state.gate.clone().acquire_owned() => {
                self.cancellation.check()?;
                permit.map_err(|_| Error::SearchStopped)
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

fn query_pool() -> Result<&'static rayon::ThreadPool, Error> {
    static POOL: OnceLock<Result<rayon::ThreadPool, rayon::ThreadPoolBuildError>> = OnceLock::new();
    POOL.get_or_init(|| {
        let threads =
            std::thread::available_parallelism().map_or(1, |cores| (cores.get() - 1).clamp(1, 2));
        rayon::ThreadPoolBuilder::new().num_threads(threads).build()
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

    fn record(&mut self, entry: SearchGameEntryRef<'_>, next: Continuation) {
        let result = match entry.result {
            GameResult::WhiteWin => 0,
            GameResult::BlackWin => 2,
            _ => 1,
        };
        self.openings.entry(next).or_default()[result] += 1;
        self.add_game((entry.white_elo.max(entry.black_elo), entry.id));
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

    fn finish(self) -> SearchSummary {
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
            ids: self
                .top_games
                .into_iter()
                .map(|Reverse((_, id))| id)
                .collect(),
        }
    }
}

fn scan_index(
    index: &mut IndexReader,
    filter: &PositionFilter,
    query: &GameQuery,
    cancellation: &SearchCancellation,
    mut progress: impl FnMut(usize, usize),
) -> Result<SearchSummary, Error> {
    let result = query
        .wanted_result
        .as_deref()
        .and_then(|value| match value {
            "whitewon" => Some(GameResult::WhiteWin),
            "blackwon" => Some(GameResult::BlackWin),
            "draw" => Some(GameResult::Draw),
            _ => None,
        });
    let pool = query_pool()?;
    let mut matches = Matches::default();
    let mut processed = 0;
    let total = index.total;
    progress(0, total);
    let mut last_update = Instant::now();
    loop {
        cancellation.check()?;
        let Some(batch) = index.next_batch()? else {
            break;
        };
        let found = pool.install(|| {
            batch
                .par_iter()
                .try_fold(Matches::default, |mut matches, game| {
                    cancellation.check()?;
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
                            matches.record(entry, next);
                        }
                    }
                    Ok::<_, Error>(matches)
                })
                .try_reduce(Matches::default, |left, right| Ok(left.merge(right)))
        })?;
        matches = matches.merge(found);
        processed += batch.len();
        if processed == total || last_update.elapsed() >= Duration::from_millis(200) {
            progress(processed, total);
            last_update = Instant::now();
        }
    }
    Ok(matches.finish())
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

#[tauri::command]
#[specta::specta]
pub async fn search_position(
    file: PathBuf,
    query: GameQuery,
    app: tauri::AppHandle,
    tab_id: String,
    request_id: Option<String>,
    include_games: Option<bool>,
    state: tauri::State<'_, AppState>,
) -> Result<(Vec<PositionStats>, Vec<NormalizedGame>), Error> {
    let Some(position) = query.position.as_ref() else {
        return Ok((vec![], vec![]));
    };
    let filter = PositionFilter::new(convert_position_query(position)?);
    let request = state.database_search.register(request_id)?;
    let permit = request.wait().await?;
    tauri::async_runtime::spawn_blocking(move || {
        let _permit = permit;
        let state = app.state::<AppState>();
        let cancellation = &request.cancellation;
        cancellation.check()?;
        let stamp = DatabaseStamp::read(&file)?;
        let key = SearchKey {
            file: file.clone(),
            stamp,
            query,
        };
        let cached = state.database_search.cache.lock().unwrap().get(&key);
        let summary = if let Some(cached) = cached {
            cached
        } else {
            let started = Instant::now();
            let search = |rebuild| {
                let mut index = open_index(&file, stamp, &app, &tab_id, rebuild)?;
                scan_index(
                    &mut index,
                    &filter,
                    &key.query,
                    cancellation,
                    |processed, total| {
                        emit_progress(
                            &app,
                            &file,
                            &tab_id,
                            SearchPhase::Searching,
                            processed,
                            total,
                        );
                    },
                )
            };
            let summary = match search(false) {
                Err(Error::Io(error))
                    if matches!(
                        error.kind(),
                        io::ErrorKind::InvalidData | io::ErrorKind::UnexpectedEof
                    ) =>
                {
                    cancellation.check()?;
                    search(true)?
                }
                result => result?,
            };
            info!("Position search completed in {:.2?}", started.elapsed());
            if DatabaseStamp::read(&file)? != stamp {
                return Err(io::Error::other(
                    "Reference database changed during the search. Try again.",
                )
                .into());
            }
            let summary = Arc::new(summary);
            state
                .database_search
                .cache
                .lock()
                .unwrap()
                .insert(key, summary.clone());
            summary
        };

        cancellation.check()?;
        let games = if include_games.unwrap_or(true) {
            sample_games(&file, &summary.ids, &state, cancellation)?
        } else {
            vec![]
        };
        Ok((summary.openings.clone(), games))
    })
    .await
    .map_err(io::Error::other)?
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
        let key = SearchKey {
            file: file.clone(),
            stamp,
            query,
        };
        let cached = state.cache.lock().unwrap().get(&key);
        if let Some(cached) = cached {
            return Ok(!cached.openings.is_empty());
        }
        let mut index = open_index(&file, stamp, &app, "analysis-novelty", false)?;
        let pool = query_pool()?;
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

        let query =
            PositionQuery::exact_from_fen("rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR").unwrap();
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

        let query =
            PositionQuery::exact_from_fen("rnbqkbnr/pppp1ppp/8/4p3/4P3/8/PPPP1PPP/RNBQKBNR")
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

    #[test]
    fn caches_only_a_bounded_number_of_search_summaries() {
        let mut cache = SearchCache::default();
        let directory = tempfile::tempdir().unwrap();
        let file = directory.path().join("reference.db3");
        std::fs::File::create(&file).unwrap();
        let stamp = DatabaseStamp::read(&file).unwrap();
        let key = |id| SearchKey {
            file: file.clone(),
            stamp,
            query: GameQuery {
                player1: Some(id),
                ..Default::default()
            },
        };
        for id in 0..SearchCache::MAX_RESULTS as i32 {
            cache.insert(key(id), Arc::new(SearchSummary::default()));
        }
        assert!(cache.get(&key(0)).is_some());
        cache.insert(
            key(SearchCache::MAX_RESULTS as i32),
            Arc::new(SearchSummary::default()),
        );
        assert!(cache.get(&key(0)).is_some());
        assert!(cache.get(&key(1)).is_none());
        assert_eq!(cache.results.len(), SearchCache::MAX_RESULTS);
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
