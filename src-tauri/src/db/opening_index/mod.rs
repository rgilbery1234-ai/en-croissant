mod expanded;
pub(super) mod position;
mod store;
pub(crate) mod tasks;

use std::{
    collections::HashMap,
    fs::{self, OpenOptions},
    io,
    path::Path,
};

use fs2::FileExt;
use rusqlite::{params, Connection, Row, Statement};
use shakmaty::{ByColor, Chess};

use super::{
    search::PositionStats,
    search_index::{DatabaseStamp, GameResult},
};
use position::{GameEnd, PositionKey};
use store::{sqlite, Checkpoint};

pub(super) const DEFAULT_DEPTH: u8 = 60;
pub(super) const DEFAULT_CAPACITY: u32 = 1_000_000;
pub(super) const CAPACITIES: [u32; 4] = [DEFAULT_CAPACITY, 5_000_000, 10_000_000, 20_000_000];
const SAMPLE_GAMES: u32 = 64_000;
const READ_GAMES: u32 = 512;
const CHECKPOINT_GAMES: u32 = 16_384;
const MAX_DELTAS: usize = 131_072;
type Counts = [u32; 4];

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Phase {
    Discovering,
    Counting,
    Saving,
    Paused,
    Ready,
}

#[derive(Clone, Copy, Debug)]
pub(super) struct IndexProgress {
    pub phase: Phase,
    pub depth: u8,
    pub capacity: u32,
    pub processed: u32,
    pub total: u32,
    pub positions: u32,
    pub bytes: u64,
}

fn stamp_token(stamp: DatabaseStamp) -> String {
    serde_json::to_string(&stamp).expect("a database stamp is four integers")
}

pub(super) fn status(file: &Path) -> io::Result<Option<IndexProgress>> {
    let stamp = stamp_token(DatabaseStamp::read(file)?);
    if let Some(partial) = store::partial(file, &stamp)? {
        return Ok(Some(partial));
    }
    if let Some((db, mut status)) = store::ready(file, &stamp)? {
        status.capacity = store::ready_capacity(&db)?;
        // Large immutable sidecars validate on publication and on each lookup.
        if status.capacity == DEFAULT_CAPACITY {
            store::validate_ready(&db, status.positions)?;
        }
        return Ok(Some(status));
    }
    Ok(None)
}

#[derive(Clone, Copy)]
pub(super) enum Outcome {
    All,
    White,
    Draw,
    Black,
}

pub(super) fn lookup(
    file: &Path,
    stamp: DatabaseStamp,
    position: &Chess,
    outcome: Outcome,
) -> io::Result<Option<Vec<PositionStats>>> {
    let key = position::key(position);
    let Some((db, completed)) = store::ready(file, &stamp_token(stamp))? else {
        return Ok(None);
    };
    let Some(entries) = store::read_counts(&db, &key)? else {
        // A missing key can mean the position was never sampled. Only the full
        // reference search can distinguish a true zero from an omitted position.
        return Ok(None);
    };
    let mut result = Vec::with_capacity(entries.len());
    let mut total = 0u64;
    for (code, [white, draw, black, other]) in entries {
        total += u64::from(white) + u64::from(draw) + u64::from(black) + u64::from(other);
        let [white, draw, black] = match outcome {
            Outcome::All => [white, draw.saturating_add(other), black],
            Outcome::White => [white, 0, 0],
            Outcome::Draw => [0, draw, 0],
            Outcome::Black => [0, 0, black],
        };
        let (Ok(white), Ok(draw), Ok(black)) = (
            i32::try_from(white),
            i32::try_from(draw),
            i32::try_from(black),
        ) else {
            return Err(io::Error::other("Opening index count is out of range."));
        };
        if white != 0 || draw != 0 || black != 0 {
            let san = position::san(code, position).ok_or_else(|| {
                io::Error::other("Opening index contains an invalid continuation.")
            })?;
            result.push(PositionStats {
                move_: san,
                white,
                draw,
                black,
            });
        }
    }
    if total > u64::from(completed.total) || DatabaseStamp::read(file)? != stamp {
        return Ok(None);
    }
    Ok(Some(result))
}

fn query(db: &Connection) -> io::Result<Statement<'_>> {
    db.prepare(
        "SELECT ID, Moves, FEN, Result, PawnHome, WhiteMaterial, BlackMaterial FROM Games
         WHERE ID > ? ORDER BY ID LIMIT ?",
    )
    .map_err(sqlite)
}

struct Game<'a> {
    moves: &'a [u8],
    fen: Option<&'a str>,
    outcome: usize,
    end: GameEnd,
}

fn optional_text<'a>(row: &'a Row<'_>, column: usize) -> io::Result<Option<&'a str>> {
    row.get_ref(column)
        .map_err(sqlite)?
        .as_str_or_null()
        .map_err(io::Error::other)
}

impl<'a> Game<'a> {
    fn from_row(row: &'a Row<'_>) -> io::Result<Self> {
        let outcome = match GameResult::from_str(optional_text(row, 3)?) {
            GameResult::WhiteWin => 0,
            GameResult::Draw => 1,
            GameResult::BlackWin => 2,
            _ => 3,
        };
        Ok(Self {
            moves: row
                .get_ref(1)
                .map_err(sqlite)?
                .as_blob()
                .map_err(io::Error::other)?,
            fen: optional_text(row, 2)?,
            outcome,
            end: GameEnd {
                pawn_home: row.get::<_, i32>(4).map_err(sqlite)? as u16,
                material: ByColor {
                    white: row.get::<_, i32>(5).map_err(sqlite)? as u8,
                    black: row.get::<_, i32>(6).map_err(sqlite)? as u8,
                },
            },
        })
    }
}

#[derive(Clone, Copy)]
struct Sample {
    last_game: i64,
    games: u32,
    ply: usize,
}

fn mix(mut value: u64) -> u64 {
    value = value.wrapping_add(0x9e3779b97f4a7c15);
    value = (value ^ (value >> 30)).wrapping_mul(0xbf58476d1ce4e5b9);
    value = (value ^ (value >> 27)).wrapping_mul(0x94d049bb133111eb);
    value ^ (value >> 31)
}

// Pick one game in each ID-ordered stratum. A stride of one visits every game.
fn read_discovery_games(
    db: &Connection,
    total: u32,
    stride: u32,
    mut visit: impl FnMut(i64, Game<'_>) -> io::Result<()>,
    mut progress: impl FnMut(u32) -> io::Result<()>,
) -> io::Result<()> {
    let mut id = i64::MIN;
    let mut processed = 0;
    let mut games = query(db)?;
    loop {
        let mut rows = games.query(params![id, READ_GAMES]).map_err(sqlite)?;
        let start = processed;
        while let Some(row) = rows.next().map_err(sqlite)? {
            id = i64::from(row.get::<_, i32>(0).map_err(sqlite)?);
            if stride == 1
                || u64::from(processed % stride)
                    == mix(u64::from(processed / stride)) % u64::from(stride)
            {
                visit(id, Game::from_row(row)?)?;
            }
            processed += 1;
        }
        progress(processed)?;
        if processed == start {
            break;
        }
    }
    if processed != total {
        return Err(io::Error::other(
            "The reference database changed during opening index discovery.",
        ));
    }
    Ok(())
}

fn observe_game(candidates: &mut HashMap<PositionKey, Sample>, id: i64, game: Game<'_>, depth: u8) {
    position::replay(game.fen, game.moves, |ply, position, _, bounds| {
        if bounds.accepts(position, game.end) {
            let sample = candidates.entry(position::key(position)).or_insert(Sample {
                last_game: i64::MIN,
                games: 0,
                ply,
            });
            sample.ply = sample.ply.min(ply);
            if sample.last_game != id {
                sample.last_game = id;
                sample.games += 1;
            }
        }
        ply < usize::from(depth)
    });
}

fn discover_sample(
    db: &Connection,
    depth: u8,
    total: u32,
    mut progress: impl FnMut(u32, u32, u64) -> io::Result<()>,
) -> io::Result<Vec<PositionKey>> {
    let candidates = std::cell::RefCell::new(HashMap::<PositionKey, Sample>::new());
    read_discovery_games(
        db,
        total,
        total.div_ceil(SAMPLE_GAMES).max(1),
        |id, game| {
            observe_game(&mut candidates.borrow_mut(), id, game, depth);
            Ok(())
        },
        |processed| progress(processed, candidates.borrow().len() as u32, 0),
    )?;
    let candidates = candidates.into_inner();
    let capacity = DEFAULT_CAPACITY as usize;
    let mut ranked: Vec<_> = candidates.into_iter().collect();
    if ranked.len() > capacity {
        ranked.select_nth_unstable_by(capacity, |(ka, a), (kb, b)| {
            b.games
                .cmp(&a.games)
                .then_with(|| a.ply.cmp(&b.ply))
                .then_with(|| ka.cmp(kb))
        });
        ranked.truncate(capacity);
    }
    let mut keys: Vec<_> = ranked.into_iter().map(|(key, _)| key).collect();
    keys.sort_unstable();
    Ok(keys)
}

fn count(
    db: &Connection,
    work: &mut Connection,
    keys: &[PositionKey],
    saved: &mut Checkpoint,
    mut progress: impl FnMut(u32) -> io::Result<()>,
    verify_source: impl Fn() -> io::Result<()>,
) -> io::Result<()> {
    let slots = expanded::KeySlots::new(keys, || progress(saved.processed))?;
    let mut last_game = Vec::new();
    last_game
        .try_reserve_exact(keys.len())
        .map_err(io::Error::other)?;
    last_game.resize(keys.len(), 0);
    let mut deltas = HashMap::<(u32, u16), Counts>::new();
    let mut games = query(db)?;
    let mut since_checkpoint = 0;
    loop {
        let start = saved.processed;
        let mut rows = games
            .query(params![saved.last_id, READ_GAMES])
            .map_err(sqlite)?;
        while let Some(row) = rows.next().map_err(sqlite)? {
            let game_id = i64::from(row.get::<_, i32>(0).map_err(sqlite)?);
            let game = Game::from_row(row)?;
            let ordinal = saved.processed + 1;
            position::replay(game.fen, game.moves, |_, position, next, bounds| {
                if let Some(slot) = slots.get(&position::key(position)) {
                    let last = &mut last_game[slot as usize];
                    if *last != ordinal && bounds.accepts(position, game.end) {
                        *last = ordinal;
                        deltas.entry((slot, position::pack(next))).or_default()[game.outcome] += 1;
                    }
                }
                true
            });
            saved.last_id = game_id;
            saved.processed += 1;
        }
        drop(rows);
        since_checkpoint += saved.processed - start;
        if since_checkpoint >= CHECKPOINT_GAMES
            || deltas.len() >= MAX_DELTAS
            || saved.processed == saved.total
        {
            verify_source()?;
            let tx = work.transaction().map_err(sqlite)?;
            store::add_counts(&tx, deltas.drain())?;
            tx.execute(
                "UPDATE checkpoint SET processed=?, last_id=?",
                params![saved.processed, saved.last_id],
            )
            .map_err(sqlite)?;
            tx.commit().map_err(sqlite)?;
            since_checkpoint = 0;
        }
        progress(saved.processed)?;
        if saved.processed >= saved.total || saved.processed == start {
            break;
        }
    }
    if saved.processed != saved.total {
        return Err(io::Error::other(
            "The reference database changed while counting opening positions.",
        ));
    }
    Ok(())
}

fn file_lock(file: &Path) -> io::Result<fs::File> {
    let handle = OpenOptions::new()
        .create(true)
        .truncate(false)
        .read(true)
        .write(true)
        .open(store::sibling(file, ".openings.lock"))?;
    FileExt::try_lock_exclusive(&handle).map_err(|error| {
        if error.kind() == io::ErrorKind::WouldBlock {
            io::Error::new(
                error.kind(),
                "An opening index is already being generated for this database.",
            )
        } else {
            error
        }
    })?;
    Ok(handle)
}

pub(super) fn discard(file: &Path) -> io::Result<()> {
    let _lock = file_lock(file)?;
    expanded::discard(file)?;
    store::discard_work(file)
}

pub(super) fn build(
    file: &Path,
    depth: u8,
    capacity: u32,
    mut progress: impl FnMut(IndexProgress) -> io::Result<()>,
) -> io::Result<IndexProgress> {
    if ![20, 30, 40, 60].contains(&depth) || !CAPACITIES.contains(&capacity) {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "Unsupported opening index depth or capacity.",
        ));
    }
    let _lock = file_lock(file)?;
    let stamp = DatabaseStamp::read(file)?;
    let token = stamp_token(stamp);
    if let Ok(Some((db, mut status))) = store::ready(file, &token) {
        if let Ok(completed) = store::ready_capacity(&db) {
            status.capacity = completed;
            if status.depth == depth
                && status.capacity == capacity
                && (capacity != DEFAULT_CAPACITY
                    || store::validate_ready(&db, status.positions).is_ok())
            {
                return Ok(status);
            }
        }
    }
    if capacity != DEFAULT_CAPACITY {
        expanded::discard(file)?;
    }
    let source = store::open_source(file)?;
    let total: u32 = source
        .query_row("SELECT COUNT(*) FROM Games", [], |row| row.get(0))
        .map_err(sqlite)?;
    let verify_source = || {
        if DatabaseStamp::read(file)? != stamp {
            return Err(io::Error::other(
                "The reference database changed. Generate the opening index again.",
            ));
        }
        Ok(())
    };

    let work_file = store::work_path(file);
    let discovery_games = if capacity == DEFAULT_CAPACITY {
        total.min(SAMPLE_GAMES)
    } else {
        total
    };
    let candidates = (u64::from(discovery_games) * (u64::from(depth) + 1)).min(u64::from(capacity));
    let mut work = store::work(&work_file, &token, depth, capacity, total)?;
    let mut saved = store::checkpoint(&work, &token, depth, capacity)?
        .filter(|saved| saved.total == total && saved.processed <= total)
        .ok_or_else(|| io::Error::other("Invalid opening index checkpoint."))?;
    let existing = fs::metadata(&work_file).map_or(0, |meta| meta.len());
    store::check_space(
        file,
        store::reserve() + (candidates * 384).saturating_sub(existing),
    )?;
    let mut keys = store::load_keys(&work, capacity)?;
    if keys.is_empty() && saved.processed == 0 {
        let report = |processed, positions, bytes| IndexProgress {
            phase: Phase::Discovering,
            depth,
            capacity,
            processed,
            total,
            positions,
            bytes,
        };
        progress(report(0, 0, 0))?;
        let mut report_discovery =
            |processed, positions, bytes| progress(report(processed, positions, bytes));
        keys = if capacity == DEFAULT_CAPACITY {
            discover_sample(&source, depth, total, &mut report_discovery)?
        } else {
            expanded::discover(&source, file, depth, total, capacity, &mut report_discovery)?
        };
        verify_source()?;
        store::write_keys(&mut work, &keys, |written| {
            progress(report(total, written, 0))
        })?;
    }
    let positions = keys.len() as u32;
    let report = |phase, processed| IndexProgress {
        phase,
        depth,
        capacity,
        processed,
        total,
        positions,
        bytes: fs::metadata(&work_file).map_or(0, |meta| meta.len()),
    };
    if saved.processed < total {
        progress(report(Phase::Counting, saved.processed))?;
        count(
            &source,
            &mut work,
            &keys,
            &mut saved,
            |processed| {
                if processed % CHECKPOINT_GAMES == 0 {
                    store::check_space(file, store::reserve())?;
                }
                progress(report(Phase::Counting, processed))
            },
            verify_source,
        )?;
    }
    progress(report(Phase::Saving, total))?;
    let ready = store::publish(
        &mut work,
        file,
        &token,
        saved,
        &keys,
        |_| progress(report(Phase::Saving, total)),
        verify_source,
    )?;
    drop(work);
    if let Err(error) = store::discard_work(file) {
        log::warn!("Could not remove a completed opening index checkpoint: {error}");
    }
    Ok(ready)
}

#[cfg(test)]
mod tests;
