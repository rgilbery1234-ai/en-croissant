use std::{
    fs, io,
    path::{Path, PathBuf},
    time::Duration,
};

use rusqlite::{params, Connection, OpenFlags, OptionalExtension, Transaction};
use tempfile::NamedTempFile;

use super::{
    position::{PositionKey, KEY_SIZE},
    Counts, IndexProgress, Phase, CAPACITIES, DEFAULT_CAPACITY,
};

const APPLICATION_ID: i32 = i32::from_be_bytes(*b"CHOP");
const VERSION: i32 = 1;
const SUMMARY_TABLE: &str =
    "CREATE TABLE openings (position BLOB PRIMARY KEY, stats BLOB NOT NULL) WITHOUT ROWID;";
const STORAGE_RESERVE: u64 = 64 * 1024 * 1024;
const STAT_BYTES: usize = 18; // Move code followed by four 32-bit outcome counters.
const MAX_STATS: usize = 253; // Includes the terminal continuation.

pub(super) fn sqlite(error: rusqlite::Error) -> io::Error {
    io::Error::other(error)
}

fn invalid(message: &str) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, message)
}

pub(super) fn sibling(source: &Path, suffix: &str) -> PathBuf {
    let mut path = source.as_os_str().to_owned();
    path.push(suffix);
    path.into()
}

pub(super) fn ready_path(source: &Path) -> PathBuf {
    sibling(source, ".openings.sqlite3")
}

pub(super) fn work_path(source: &Path) -> PathBuf {
    sibling(source, ".openings.partial.sqlite3")
}

pub(super) fn directory(file: &Path) -> &Path {
    file.parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or(Path::new("."))
}

pub(super) fn check_space(file: &Path, needed: u64) -> io::Result<()> {
    let free = fs2::available_space(directory(file))?;
    if free < needed {
        return Err(io::Error::other(format!(
            "Opening index needs about {} MiB of free space in this database folder ({} MiB available).",
            needed.div_ceil(1024 * 1024),
            free / (1024 * 1024),
        )));
    }
    Ok(())
}

pub(super) fn open_source(file: &Path) -> io::Result<Connection> {
    let db = Connection::open_with_flags(file, OpenFlags::SQLITE_OPEN_READ_ONLY).map_err(sqlite)?;
    db.busy_timeout(Duration::from_millis(500))
        .map_err(sqlite)?;
    db.set_limit(
        rusqlite::limits::Limit::SQLITE_LIMIT_LENGTH,
        8 * 1024 * 1024,
    );
    db.execute_batch("PRAGMA cache_size=-8192; PRAGMA mmap_size=0;")
        .map_err(sqlite)?;
    Ok(db)
}

fn open_sidecar(file: &Path, read_only: bool) -> io::Result<Connection> {
    let flags = if read_only {
        OpenFlags::SQLITE_OPEN_READ_ONLY
    } else {
        OpenFlags::SQLITE_OPEN_READ_WRITE
    };
    let db = Connection::open_with_flags(file, flags).map_err(sqlite)?;
    // Browsing never waits for a writer. The builder alone updates the sidecar.
    db.busy_timeout(Duration::ZERO).map_err(sqlite)?;
    db.set_limit(rusqlite::limits::Limit::SQLITE_LIMIT_LENGTH, 32 * 1024);
    db.execute_batch("PRAGMA cache_size=-8192; PRAGMA mmap_size=0; PRAGMA temp_store=FILE;")
        .map_err(sqlite)?;
    if !read_only {
        db.execute_batch("PRAGMA synchronous=FULL;")
            .map_err(sqlite)?;
    }
    Ok(db)
}

fn identify(db: &Connection) -> io::Result<()> {
    let application = db
        .query_row("PRAGMA application_id", [], |row| row.get::<_, i32>(0))
        .map_err(sqlite)?;
    let version = db
        .query_row("PRAGMA user_version", [], |row| row.get::<_, i32>(0))
        .map_err(sqlite)?;
    if application != APPLICATION_ID || version != VERSION {
        return Err(invalid("Unrecognized opening index format."));
    }
    Ok(())
}

fn initialize(db: &Connection) -> io::Result<()> {
    db.pragma_update(None, "application_id", APPLICATION_ID)
        .map_err(sqlite)?;
    db.pragma_update(None, "user_version", VERSION)
        .map_err(sqlite)?;
    Ok(())
}

pub(super) fn ready(source: &Path, stamp: &str) -> io::Result<Option<(Connection, IndexProgress)>> {
    let file = ready_path(source);
    let meta = match fs::metadata(&file) {
        Ok(meta) => meta,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error),
    };
    let db = open_sidecar(&file, true)?;
    identify(&db)?;
    let row = db
        .query_row(
            "SELECT depth, total, positions FROM completed WHERE stamp=?",
            [stamp],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .optional()
        .map_err(sqlite)?;
    Ok(row.map(|(depth, total, positions)| {
        (
            db,
            IndexProgress {
                phase: Phase::Ready,
                depth,
                capacity: DEFAULT_CAPACITY,
                processed: total,
                total,
                positions,
                bytes: meta.len(),
            },
        )
    }))
}

fn has_capacity(db: &Connection, table: &str) -> io::Result<bool> {
    db.query_row(
        "SELECT EXISTS(SELECT 1 FROM pragma_table_info(?) WHERE name='capacity')",
        [table],
        |row| row.get(0),
    )
    .map_err(sqlite)
}

pub(super) fn ready_capacity(db: &Connection) -> io::Result<u32> {
    if !has_capacity(db, "completed")? {
        return Ok(DEFAULT_CAPACITY);
    }
    let value = db
        .query_row("SELECT capacity FROM completed", [], |row| row.get(0))
        .map_err(sqlite)?;
    if !CAPACITIES.contains(&value) {
        return Err(invalid("Opening index capacity is invalid."));
    }
    Ok(value)
}

pub(super) fn read_counts(
    db: &Connection,
    position: &PositionKey,
) -> io::Result<Option<Vec<(u16, Counts)>>> {
    let stats: Option<Vec<u8>> = db
        .query_row(
            "SELECT stats FROM openings WHERE position=?",
            [position.as_slice()],
            |row| row.get(0),
        )
        .optional()
        .map_err(sqlite)?;
    let Some(stats) = stats else { return Ok(None) };
    let entries = validated_entries(position, &stats)?;
    let mut result = Vec::with_capacity(entries.len() / STAT_BYTES);
    for entry in entries.chunks_exact(STAT_BYTES) {
        let move_code = u16::from_le_bytes(entry[..2].try_into().unwrap());
        let counts = std::array::from_fn(|i| {
            let start = 2 + 4 * i;
            u32::from_le_bytes(entry[start..start + 4].try_into().unwrap())
        });
        if result.last().is_some_and(|(prev, _)| *prev >= move_code) {
            return Err(invalid(
                "Opening index has repeated or unsorted move statistics.",
            ));
        }
        result.push((move_code, counts));
    }
    Ok(Some(result))
}

fn validated_entries<'a>(position: &PositionKey, stats: &'a [u8]) -> io::Result<&'a [u8]> {
    let Some((stored_crc, entries)) = stats.split_first_chunk::<4>() else {
        return Err(invalid("Opening index stats are truncated."));
    };
    if entries.is_empty()
        || entries.len() % STAT_BYTES != 0
        || entries.len() > MAX_STATS * STAT_BYTES
        || checksum(position, entries) != u32::from_le_bytes(*stored_crc)
    {
        return Err(invalid("Opening index stats failed their integrity check."));
    }
    Ok(entries)
}

fn check_structure(db: &Connection, message: &str) -> io::Result<()> {
    let checked: String = db
        .query_row("PRAGMA quick_check(1)", [], |row| row.get(0))
        .map_err(sqlite)?;
    if checked != "ok" {
        return Err(invalid(message));
    }
    Ok(())
}

pub(super) fn validate_ready(db: &Connection, positions: u32) -> io::Result<()> {
    check_structure(db, "The opening index failed its SQLite integrity check.")?;
    let mut query = db
        .prepare("SELECT position, stats FROM openings")
        .map_err(sqlite)?;
    let mut rows = query.query([]).map_err(sqlite)?;
    let mut count = 0;
    while let Some(row) = rows.next().map_err(sqlite)? {
        let key = row
            .get_ref(0)
            .map_err(sqlite)?
            .as_blob()
            .map_err(io::Error::other)?;
        let stats = row
            .get_ref(1)
            .map_err(sqlite)?
            .as_blob()
            .map_err(io::Error::other)?;
        let key = key
            .try_into()
            .map_err(|_| invalid("Opening index position key is invalid."))?;
        validated_entries(key, stats)?;
        count += 1;
    }
    if count != positions {
        return Err(invalid(
            "The opening index is missing completed position rows.",
        ));
    }
    Ok(())
}

fn checksum(position: &PositionKey, entries: &[u8]) -> u32 {
    let mut crc = crc32fast::Hasher::new();
    crc.update(position);
    crc.update(entries);
    crc.finalize()
}

#[derive(Clone, Copy)]
pub(super) struct Checkpoint {
    pub processed: u32,
    pub total: u32,
    pub last_id: i64,
    pub depth: u8,
    pub capacity: u32,
}

pub(super) fn work(
    file: &Path,
    stamp: &str,
    depth: u8,
    capacity: u32,
    total: u32,
) -> io::Result<Connection> {
    if let Ok(path) = fs::symlink_metadata(file) {
        if !path.is_file() || path.file_type().is_symlink() {
            return Err(invalid("Opening index checkpoint must be a regular file."));
        }
        let db = open_sidecar(file, false)?;
        identify(&db)?;
        if check_structure(&db, "The opening index checkpoint is damaged.").is_ok() {
            if !has_capacity(&db, "checkpoint")? {
                db.execute(&format!(
                    "ALTER TABLE checkpoint ADD COLUMN capacity INTEGER NOT NULL DEFAULT {DEFAULT_CAPACITY}"
                ), []).map_err(sqlite)?;
            }
            if checkpoint(&db, stamp, depth, capacity).is_ok_and(|saved| saved.is_some()) {
                return Ok(db);
            }
        }
        drop(db);
    }

    // Replacing a stale checkpoint never touches the source or the ready index.
    let temporary = NamedTempFile::new_in(directory(file))?;
    let mut db = open_sidecar(temporary.path(), false)?;
    let tx = db.transaction().map_err(sqlite)?;
    initialize(&tx)?;
    tx.execute_batch(
        "CREATE TABLE checkpoint (
            stamp TEXT NOT NULL, depth INTEGER NOT NULL, total INTEGER NOT NULL,
            processed INTEGER NOT NULL, last_id INTEGER NOT NULL, capacity INTEGER NOT NULL
        );
        CREATE TABLE positions (id INTEGER PRIMARY KEY, position BLOB NOT NULL);
        CREATE TABLE counts (
            id INTEGER NOT NULL, move INTEGER NOT NULL, white INTEGER NOT NULL,
            draw INTEGER NOT NULL, black INTEGER NOT NULL, other INTEGER NOT NULL,
            PRIMARY KEY(id, move)
        ) WITHOUT ROWID;",
    )
    .map_err(sqlite)?;
    tx.execute(
        "INSERT INTO checkpoint VALUES(?, ?, ?, 0, ?, ?)",
        params![stamp, depth, total, i64::MIN, capacity],
    )
    .map_err(sqlite)?;
    tx.commit().map_err(sqlite)?;
    drop(db);
    temporary.persist(file).map_err(|e| e.error)?;
    open_sidecar(file, false)
}

pub(super) fn checkpoint(
    db: &Connection,
    stamp: &str,
    depth: u8,
    capacity: u32,
) -> io::Result<Option<Checkpoint>> {
    db.query_row(
        "SELECT processed, total, last_id, depth, capacity FROM checkpoint WHERE stamp=? AND depth=? AND capacity=?",
        params![stamp, depth, capacity],
        |row| {
            Ok(Checkpoint {
                processed: row.get(0)?,
                total: row.get(1)?,
                last_id: row.get(2)?,
                depth: row.get(3)?,
                capacity: row.get(4)?,
            })
        },
    )
    .optional()
    .map_err(sqlite)
}

pub(super) fn partial(source: &Path, stamp: &str) -> io::Result<Option<IndexProgress>> {
    let file = work_path(source);
    let meta = match fs::metadata(&file) {
        Ok(meta) => meta,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error),
    };
    // A terminated writer can leave a hot rollback journal. Opening this derived
    // database read-write allows SQLite to recover it before reading the checkpoint.
    let db = open_sidecar(&file, false)?;
    identify(&db)?;
    let capacity = if has_capacity(&db, "checkpoint")? {
        "capacity".into()
    } else {
        DEFAULT_CAPACITY.to_string()
    };
    db.query_row(
        &format!(
            "SELECT processed, total, depth,
            (SELECT COALESCE(MAX(id)+1,0) FROM positions), {capacity}
            FROM checkpoint WHERE stamp=?"
        ),
        [stamp],
        |row| {
            Ok(IndexProgress {
                phase: Phase::Paused,
                processed: row.get(0)?,
                total: row.get(1)?,
                depth: row.get(2)?,
                positions: row.get(3)?,
                capacity: row.get(4)?,
                bytes: meta.len(),
            })
        },
    )
    .optional()
    .map_err(sqlite)
}

pub(super) fn load_keys(db: &Connection, capacity: u32) -> io::Result<Vec<PositionKey>> {
    let count: u32 = db
        .query_row("SELECT COALESCE(MAX(id)+1,0) FROM positions", [], |row| {
            row.get(0)
        })
        .map_err(sqlite)?;
    if count > capacity {
        return Err(invalid("Opening index candidate IDs are invalid."));
    }
    let mut keys = Vec::new();
    keys.try_reserve_exact(count as usize)
        .map_err(io::Error::other)?;
    let mut stmt = db
        .prepare("SELECT id, position FROM positions ORDER BY id")
        .map_err(sqlite)?;
    let mut rows = stmt.query([]).map_err(sqlite)?;
    while let Some(row) = rows.next().map_err(sqlite)? {
        let id: usize = row.get(0).map_err(sqlite)?;
        let bytes = row
            .get_ref(1)
            .map_err(sqlite)?
            .as_blob()
            .map_err(io::Error::other)?;
        if id != keys.len() || id >= count as usize {
            return Err(invalid("Opening index candidate IDs are invalid."));
        }
        keys.push(
            bytes
                .try_into()
                .map_err(|_| invalid("Opening index position key is invalid."))?,
        );
    }
    Ok(keys)
}

pub(super) fn write_keys(
    db: &mut Connection,
    keys: &[PositionKey],
    mut progress: impl FnMut(u32) -> io::Result<()>,
) -> io::Result<()> {
    let tx = db.transaction().map_err(sqlite)?;
    {
        let mut insert = tx
            .prepare("INSERT INTO positions VALUES(?,?)")
            .map_err(sqlite)?;
        for (id, key) in keys.iter().enumerate() {
            insert
                .execute(params![id, key.as_slice()])
                .map_err(sqlite)?;
            if (id + 1).is_multiple_of(8192) {
                progress((id + 1) as u32)?;
            }
        }
    }
    tx.commit().map_err(sqlite)
}

pub(super) fn add_counts(
    tx: &Transaction<'_>,
    deltas: impl Iterator<Item = ((u32, u16), Counts)>,
) -> io::Result<()> {
    let mut insert = tx
        .prepare(
            "INSERT INTO counts VALUES(?,?,?,?,?,?)
         ON CONFLICT(id, move) DO UPDATE SET white=white+excluded.white, draw=draw+excluded.draw,
           black=black+excluded.black, other=other+excluded.other",
        )
        .map_err(sqlite)?;
    for ((id, move_code), [white, draw, black, other]) in deltas {
        insert
            .execute(params![id, move_code, white, draw, black, other])
            .map_err(sqlite)?;
    }
    Ok(())
}

pub(super) fn publish(
    work: &mut Connection,
    source: &Path,
    stamp: &str,
    saved: Checkpoint,
    keys: &[PositionKey],
    mut progress: impl FnMut(u32) -> io::Result<()>,
    verify_source: impl FnOnce() -> io::Result<()>,
) -> io::Result<IndexProgress> {
    let file = ready_path(source);
    let free_estimate = fs::metadata(work_path(source))?.len() + STORAGE_RESERVE;
    check_space(&file, free_estimate)?;
    let temporary = NamedTempFile::new_in(directory(&file))?;
    let mut db = open_sidecar(temporary.path(), false)?;
    let tx = db.transaction().map_err(sqlite)?;
    initialize(&tx)?;
    tx.execute_batch(SUMMARY_TABLE).map_err(sqlite)?;
    let mut positions = 0u32;
    {
        let mut insert = tx
            .prepare("INSERT INTO openings VALUES(?,?)")
            .map_err(sqlite)?;
        let mut query = work
            .prepare("SELECT id, move, white, draw, black, other FROM counts ORDER BY id, move")
            .map_err(sqlite)?;
        let mut rows = query.query([]).map_err(sqlite)?;
        let mut last = None;
        let mut stats = vec![0; 4];
        let mut flush = |id: usize, stats: &mut Vec<u8>| -> io::Result<()> {
            let key = keys
                .get(id)
                .ok_or_else(|| invalid("Opening index has a missing candidate."))?;
            if stats.len() > 4 + MAX_STATS * STAT_BYTES {
                return Err(invalid("Opening index contains too many continuations."));
            }
            let crc = checksum(key, &stats[4..]);
            stats[..4].copy_from_slice(&crc.to_le_bytes());
            insert
                .execute(params![key.as_slice(), stats.as_slice()])
                .map_err(sqlite)?;
            stats.truncate(4);
            positions += 1;
            if positions.is_multiple_of(1024) {
                progress(positions)?;
            }
            Ok(())
        };
        while let Some(row) = rows.next().map_err(sqlite)? {
            let id: usize = row.get(0).map_err(sqlite)?;
            if let Some(last) = last.filter(|last| *last != id) {
                flush(last, &mut stats)?;
            }
            last = Some(id);
            stats.extend(row.get::<_, u16>(1).map_err(sqlite)?.to_le_bytes());
            for column in 2..6 {
                stats.extend(row.get::<_, u32>(column).map_err(sqlite)?.to_le_bytes());
            }
        }
        if let Some(last) = last {
            flush(last, &mut stats)?;
        }
    }

    tx.execute_batch(
        "CREATE TABLE completed (
           stamp TEXT NOT NULL, depth INTEGER NOT NULL, total INTEGER NOT NULL,
           positions INTEGER NOT NULL, capacity INTEGER NOT NULL
        );",
    )
    .map_err(sqlite)?;
    tx.execute(
        "INSERT INTO completed VALUES(?, ?, ?, ?, ?)",
        params![stamp, saved.depth, saved.total, positions, saved.capacity],
    )
    .map_err(sqlite)?;
    tx.commit().map_err(sqlite)?;
    check_structure(
        &db,
        "The completed opening index failed its SQLite integrity check.",
    )?;
    progress(positions)?;
    drop(db);
    verify_source()?;
    let bytes = temporary.as_file().metadata()?.len();
    temporary.as_file().sync_all()?;
    temporary.persist(&file).map_err(|e| e.error)?;
    Ok(IndexProgress {
        phase: Phase::Ready,
        depth: saved.depth,
        capacity: saved.capacity,
        total: saved.total,
        processed: saved.total,
        positions,
        bytes,
    })
}

pub(super) fn discard_work(file: &Path) -> io::Result<()> {
    let path = work_path(file);
    if !path.exists() {
        return Ok(());
    }
    // SQLite rolls back any interrupted transaction before disposing of the checkpoint.
    // Read only the marker to avoid accidentally discarding an unrelated SQLite file.
    let db = open_sidecar(&path, false)?;
    identify(&db)?;
    drop(db);
    fs::remove_file(path)
}

pub(super) fn reserve() -> u64 {
    STORAGE_RESERVE
}

const _: () = assert!(KEY_SIZE + 4 + MAX_STATS * STAT_BYTES < 32 * 1024);
