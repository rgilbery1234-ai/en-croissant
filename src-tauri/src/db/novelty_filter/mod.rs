mod bloom;
mod store;
pub(crate) mod tasks;

use std::{
    fs::File,
    io::{self, Read, Seek, SeekFrom},
    path::Path,
    time::UNIX_EPOCH,
};

use rusqlite::{params, Connection, OpenFlags, Statement};
use shakmaty::{fen::Fen, CastlingMode, Chess, FromSetup, Position};

use super::{
    encoding::{decode_move, iter_mainline_move_bytes},
    opening_index::position::{key, key_hash},
    search_index::DatabaseStamp,
};
use bloom::{BLOCKED, PAGE_BYTES};
use store::Manifest;

const MAX_GAME_BYTES: usize = 8 * 1024 * 1024;
const CHUNK_POSITIONS: usize = 32_000_000;

#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
struct SourceStamp {
    database: DatabaseStamp,
    sqlite_header: u32,
    created_ns: Option<u64>,
}

impl SourceStamp {
    fn read(path: &Path, database: DatabaseStamp) -> io::Result<Self> {
        let mut file = File::open(path)?;
        let mut header = [0; 100];
        file.read_exact(&mut header)?;
        if &header[..16] != b"SQLite format 3\0" {
            return Err(io::Error::other(
                "The reference database must be a local SQLite database.",
            ));
        }
        let created_ns = file
            .metadata()?
            .created()
            .ok()
            .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
            .and_then(|time| u64::try_from(time.as_nanos()).ok());
        Ok(Self {
            database,
            sqlite_header: crc32fast::hash(&header),
            created_ns,
        })
    }

    fn verify(&self, path: &Path) -> io::Result<()> {
        if &Self::read(path, DatabaseStamp::read(path)?)? != self {
            return Err(io::Error::other(
                "The reference database changed. Generate the novelty filter again.",
            ));
        }
        Ok(())
    }
}

// A negative is authoritative only for the exact position and database revision.
// A missing, changed, or damaged sidecar always leaves the search undecided.
pub(super) fn absent(path: &Path, stamp: DatabaseStamp, position: &Chess) -> io::Result<bool> {
    let Some((mut file, info)) = store::ready(path)? else {
        return Ok(false);
    };
    if info.source.database != stamp {
        return Ok(false);
    }
    let hash = key_hash(&key(position));
    let mut offset = store::DATA_START;
    for &segment in &info.segments {
        if segment.lookup_blocked(hash, |page, bytes| {
            file.seek(SeekFrom::Start(
                offset + u64::from(page) * PAGE_BYTES as u64,
            ))?;
            file.read_exact(bytes)
        })? {
            return Ok(false);
        }
        offset += segment.bytes();
    }
    info.source.verify(path)?;
    store::sealed(&file, &info)
}

fn sqlite(e: rusqlite::Error) -> io::Error {
    io::Error::other(e)
}

fn source(path: &Path) -> io::Result<Connection> {
    let db = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY).map_err(sqlite)?;
    db.set_limit(
        rusqlite::limits::Limit::SQLITE_LIMIT_LENGTH,
        MAX_GAME_BYTES as i32,
    );
    db.busy_timeout(std::time::Duration::from_millis(500))
        .map_err(sqlite)?;
    db.execute_batch("PRAGMA cache_size=-8192; PRAGMA mmap_size=0;")
        .map_err(sqlite)?;
    Ok(db)
}

fn counts(db: &Connection) -> io::Result<(u32, u64)> {
    db.query_row(
        "SELECT COUNT(*), COALESCE(SUM(COALESCE(MAX(PlyCount, 0), 0) + 1), 0) FROM Games",
        [],
        |row| Ok((row.get(0)?, row.get(1)?)),
    )
    .map_err(sqlite)
}

#[derive(Clone, Copy, Default)]
struct Cursor {
    last_id: Option<i64>,
    processed: u32,
    positions: u64,
}

struct Replay<'db> {
    games: Statement<'db>,
    cursor: Cursor,
    hashes: Vec<u64>,
    limit: usize,
}

fn visit_game(fen: Option<&str>, moves: &[u8], mut visit: impl FnMut(u64)) -> io::Result<()> {
    let mut chess = match fen {
        Some(fen) => {
            let setup = Fen::from_ascii(fen.as_bytes())
                .map_err(io::Error::other)?
                .into_setup();
            let mode = CastlingMode::detect(&setup);
            Chess::from_setup(setup, mode).map_err(io::Error::other)?
        }
        None => Chess::default(),
    };
    // Visit the root and each position after a move, including the saved leaf.
    // Search uses the same mainline decoder. Avoid pruning by opening depth,
    // material summaries or the results of earlier matches in the same game.
    visit(key_hash(&key(&chess)));
    for byte in iter_mainline_move_bytes(moves) {
        let next =
            decode_move(byte, &chess).ok_or_else(|| io::Error::other("Invalid saved move."))?;
        chess.play_unchecked(&next);
        visit(key_hash(&key(&chess)));
    }
    Ok(())
}

impl<'db> Replay<'db> {
    fn new(db: &'db Connection, cursor: Cursor, limit: usize, estimate: u64) -> io::Result<Self> {
        let games = db
            .prepare("SELECT ID, Moves, FEN FROM Games WHERE ID > ? ORDER BY ID LIMIT 512")
            .map_err(sqlite)?;
        let mut hashes = Vec::new();
        hashes
            .try_reserve_exact(estimate.min(limit as u64) as usize)
            .map_err(io::Error::other)?;
        Ok(Self {
            games,
            cursor,
            hashes,
            limit,
        })
    }

    fn next(
        &mut self,
        mut check: impl FnMut(Cursor) -> io::Result<()>,
    ) -> io::Result<Option<(Cursor, &[u64])>> {
        self.hashes.clear();
        while self.hashes.len() < self.limit {
            check(self.cursor)?;
            let mut rows = self
                .games
                .query(params![self.cursor.last_id.unwrap_or(i64::MIN)])
                .map_err(sqlite)?;
            let before = self.cursor.processed;
            while let Some(row) = rows.next().map_err(sqlite)? {
                let id = row.get(0).map_err(sqlite)?;
                let moves = row
                    .get_ref(1)
                    .map_err(sqlite)?
                    .as_blob()
                    .map_err(io::Error::other)?;
                let fen = row
                    .get_ref(2)
                    .map_err(sqlite)?
                    .as_str_or_null()
                    .map_err(io::Error::other)?;
                // One saved game can straddle the chunk boundary. Bound its extra
                // memory by the SQLite row limit and commit only at a game boundary.
                if self.hashes.capacity() - self.hashes.len() <= moves.len() {
                    self.hashes
                        .try_reserve_exact(
                            (moves.len() + 1).max(self.limit.saturating_sub(self.hashes.len())),
                        )
                        .map_err(io::Error::other)?;
                }
                let start = self.hashes.len();
                visit_game(fen, moves, |hash| self.hashes.push(hash)).map_err(|error| {
                    io::Error::other(format!("Could not replay reference game {id}: {error}"))
                })?;
                self.cursor = Cursor {
                    last_id: Some(id),
                    processed: self.cursor.processed + 1,
                    positions: self.cursor.positions + (self.hashes.len() - start) as u64,
                };
                if self.hashes.len() >= self.limit {
                    break;
                }
            }
            if before == self.cursor.processed {
                break;
            }
        }
        if self.hashes.is_empty() {
            return Ok(None);
        }
        check(self.cursor)?;
        self.hashes.sort_unstable();
        self.hashes.dedup();
        Ok(Some((self.cursor, &self.hashes)))
    }
}

#[derive(Clone, Copy, Debug, Default)]
struct Progress {
    processed: u32,
    total: u32,
    positions: u64,
    bytes: u64,
    validating: bool,
}

impl From<&Manifest> for Progress {
    fn from(info: &Manifest) -> Self {
        Self {
            processed: info.processed,
            total: info.total,
            positions: info.positions,
            bytes: info.len(),
            validating: false,
        }
    }
}

fn build(
    path: &Path,
    limit: usize,
    mut report: impl FnMut(Progress) -> io::Result<()>,
) -> io::Result<Progress> {
    let _lock = store::lock(path)?;
    let stamp = SourceStamp::read(path, DatabaseStamp::read(path)?)?;
    if let Ok(Some((_, info))) = store::ready(path) {
        if info.source == stamp {
            return Ok(Progress::from(&info));
        }
    }
    let db = source(path)?;
    let (total, observations) = counts(&db)?;
    stamp.verify(path)?;
    let (mut work, mut info) = store::start(
        path,
        Manifest {
            source: stamp.clone(),
            total,
            processed: 0,
            positions: 0,
            last_id: None,
            segments: Vec::new(),
            sealed: None,
        },
    )?;
    info.sealed = None;
    // Validate every earlier chunk before deriving a completed filter from it.
    store::validate_pages(&mut work, &info, || {
        report(Progress {
            validating: true,
            ..Progress::from(&info)
        })
    })?;
    let mut replay = Replay::new(
        &db,
        Cursor {
            last_id: info.last_id,
            processed: info.processed,
            positions: info.positions,
        },
        limit,
        observations,
    )?;
    let chunks = observations
        .div_ceil(limit as u64)
        .clamp(1, store::MAX_SEGMENTS as u64) as u32;
    while let Some((cursor, hashes)) = replay.next(|current| {
        report(Progress {
            processed: current.processed,
            positions: current.positions,
            ..Progress::from(&info)
        })
    })? {
        if cursor.processed > total || info.segments.len() == store::MAX_SEGMENTS {
            return Err(io::Error::other(
                "The novelty filter exceeds its supported size or the database changed.",
            ));
        }
        let segment = BLOCKED.segment(hashes.len(), chunks, info.segments.len());
        store::check_space(path, segment.bytes())?;
        stamp.verify(path)?;
        let progress = Progress {
            processed: cursor.processed,
            positions: cursor.positions,
            ..Progress::from(&info)
        };
        let data = segment.fill(BLOCKED, hashes, || report(progress))?;
        info.last_id = cursor.last_id;
        info.processed = cursor.processed;
        info.positions = cursor.positions;
        info.segments.push(segment);
        store::append(&mut work, &info, &data, || report(progress))?;
    }
    if info.processed != total {
        return Err(io::Error::other(
            "The reference database changed while building the novelty filter.",
        ));
    }
    drop(replay);
    drop(db);
    let progress = Progress {
        validating: true,
        ..Progress::from(&info)
    };
    report(progress)?;
    store::validate_pages(&mut work, &info, || report(progress))?;
    store::publish(path, work, &mut info, || stamp.verify(path))?;
    Ok(Progress::from(&info))
}

#[cfg(test)]
mod tests;
