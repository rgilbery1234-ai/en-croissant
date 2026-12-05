use std::{
    fs::{self, File},
    io::{self, BufRead, BufReader, BufWriter, Read, Write},
    path::{Path, PathBuf},
    time::UNIX_EPOCH,
};

use rkyv::{rancor, util::AlignedVec, Archive, Deserialize, Serialize};
use rusqlite::{limits::Limit, Connection, OpenFlags};
use tempfile::NamedTempFile;

#[cfg(windows)]
use {
    memmap2::{Mmap, MmapOptions},
    std::{
        io::{Seek, SeekFrom},
        mem::align_of,
        os::windows::fs::OpenOptionsExt,
    },
};

use crate::error::Error;

use super::encoding::iter_mainline_move_bytes;

const MAGIC: &[u8; 4] = b"ECSI";
const LEGACY_VERSION: u32 = 4;
const VERSION: u32 = 5;
const MAX_ARCHIVE_BYTES: usize = 8 * 1024 * 1024;
const TARGET_BATCH_BYTES: usize = 2 * 1024 * 1024;
const BATCH_ROWS: usize = 16_384;

fn invalid_data(message: &str) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, message)
}

#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq, serde::Serialize)]
pub(super) struct DatabaseStamp([u64; 4]);

impl DatabaseStamp {
    pub(super) fn read(database: &Path) -> io::Result<Self> {
        fn file_stamp(path: &Path) -> io::Result<[u64; 2]> {
            let metadata = fs::metadata(path)?;
            let modified = metadata
                .modified()?
                .duration_since(UNIX_EPOCH)
                .map_err(io::Error::other)?;
            let nanos = u64::try_from(modified.as_nanos()).map_err(io::Error::other)?;
            Ok([metadata.len(), nanos])
        }

        let [size, modified] = file_stamp(database)?;
        let mut wal = database.as_os_str().to_owned();
        wal.push("-wal");
        let [wal_size, wal_modified] = match file_stamp(Path::new(&wal)) {
            Ok([0, _]) => [0, 0],
            Ok(stamp) => stamp,
            Err(error) if error.kind() == io::ErrorKind::NotFound => [0, 0],
            Err(error) => return Err(error),
        };
        Ok(Self([size, modified, wal_size, wal_modified]))
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Archive, Serialize, Deserialize)]
#[rkyv(compare(PartialEq), derive(Debug))]
#[repr(u8)]
pub enum GameResult {
    None = 0,
    WhiteWin = 1,
    BlackWin = 2,
    Draw = 3,
    Other = 4,
}

impl GameResult {
    pub fn from_str(s: Option<&str>) -> Self {
        match s {
            Some("1-0") => GameResult::WhiteWin,
            Some("0-1") => GameResult::BlackWin,
            Some("1/2-1/2") => GameResult::Draw,
            Some(_) => GameResult::Other,
            None => GameResult::None,
        }
    }

    pub fn to_str(self) -> Option<&'static str> {
        match self {
            GameResult::None => None,
            GameResult::WhiteWin => Some("1-0"),
            GameResult::BlackWin => Some("0-1"),
            GameResult::Draw => Some("1/2-1/2"),
            GameResult::Other => Some("*"),
        }
    }
}

#[derive(Debug, Clone, Archive, Serialize, Deserialize)]
#[rkyv(compare(PartialEq), derive(Debug))]
pub struct SearchGameEntry {
    pub id: i32,
    pub white_id: i32,
    pub black_id: i32,
    pub date: Option<String>,
    pub result: GameResult,
    pub pawn_home: u16,
    pub white_material: u8,
    pub black_material: u8,
    pub white_elo: i16,
    pub black_elo: i16,
    pub fen: Option<String>,
    pub moves: Vec<u8>,
}

#[derive(Archive, Serialize, Deserialize)]
struct SearchIndex {
    entries: Vec<SearchGameEntry>,
}

#[derive(Debug, Clone, Copy)]
pub struct SearchGameEntryRef<'a> {
    pub id: i32,
    pub white_id: i32,
    pub black_id: i32,
    pub date: Option<&'a str>,
    pub result: GameResult,
    pub pawn_home: u16,
    pub white_material: u8,
    pub black_material: u8,
    pub white_elo: i16,
    pub black_elo: i16,
    pub fen: Option<&'a str>,
    pub moves: &'a [u8],
}

impl<'a> From<&'a ArchivedSearchGameEntry> for SearchGameEntryRef<'a> {
    fn from(archived: &'a ArchivedSearchGameEntry) -> Self {
        Self {
            id: archived.id.into(),
            white_id: archived.white_id.into(),
            black_id: archived.black_id.into(),
            date: archived.date.as_ref().map(|s| s.as_str()),
            result: match archived.result {
                ArchivedGameResult::None => GameResult::None,
                ArchivedGameResult::WhiteWin => GameResult::WhiteWin,
                ArchivedGameResult::BlackWin => GameResult::BlackWin,
                ArchivedGameResult::Draw => GameResult::Draw,
                ArchivedGameResult::Other => GameResult::Other,
            },
            pawn_home: archived.pawn_home.into(),
            white_material: archived.white_material,
            black_material: archived.black_material,
            white_elo: archived.white_elo.into(),
            black_elo: archived.black_elo.into(),
            fen: archived.fen.as_ref().map(|s| s.as_str()),
            moves: &archived.moves,
        }
    }
}

impl SearchGameEntry {
    pub fn from_game_data(
        id: i32,
        white_id: i32,
        black_id: i32,
        date: Option<String>,
        result: Option<String>,
        moves: Vec<u8>,
        fen: Option<String>,
        pawn_home: i32,
        white_material: i32,
        black_material: i32,
        white_elo: Option<i32>,
        black_elo: Option<i32>,
    ) -> Self {
        Self {
            id,
            white_id,
            black_id,
            date,
            result: GameResult::from_str(result.as_deref()),
            pawn_home: pawn_home as u16,
            white_material: white_material as u8,
            black_material: black_material as u8,
            white_elo: white_elo.unwrap_or(0) as i16,
            black_elo: black_elo.unwrap_or(0) as i16,
            fen,
            moves,
        }
    }
}

impl SearchGameEntry {
    fn size(&self) -> usize {
        std::mem::size_of::<Self>()
            + self.moves.len()
            + self.date.as_ref().map_or(0, String::len)
            + self.fen.as_ref().map_or(0, String::len)
    }
}

fn archive(bytes: &[u8]) -> io::Result<&ArchivedSearchIndex> {
    rkyv::access::<ArchivedSearchIndex, rancor::Error>(bytes)
        .map_err(|_| invalid_data("Invalid search index archive"))
}

fn read_u32(reader: &mut impl Read) -> io::Result<u32> {
    let mut bytes = [0; 4];
    reader.read_exact(&mut bytes)?;
    Ok(u32::from_le_bytes(bytes))
}

fn read_u64(reader: &mut impl Read) -> io::Result<u64> {
    let mut bytes = [0; 8];
    reader.read_exact(&mut bytes)?;
    Ok(u64::from_le_bytes(bytes))
}

#[cfg(windows)]
struct MappedIndex {
    position: u64,
    len: u64,
    view_start: u64,
    view: Option<Mmap>,
}

#[cfg(windows)]
impl MappedIndex {
    const WINDOW_BYTES: u64 = 32 * 1024 * 1024;

    fn take(&mut self, file: &File, count: usize) -> io::Result<Option<&[u8]>> {
        let start = self.position;
        let end = start
            .checked_add(count as u64)
            .filter(|end| *end <= self.len)
            .ok_or_else(|| io::Error::from(io::ErrorKind::UnexpectedEof))?;
        if self
            .view
            .as_ref()
            .is_none_or(|view| end > self.view_start + view.len() as u64)
        {
            self.view = None;
            self.view_start = start;
            let size = (self.len - start).min(Self::WINDOW_BYTES) as usize;
            // The Windows file handle denies shared writes, including truncation. An
            // atomic replacement can only switch the path to a different file.
            self.view = unsafe { MmapOptions::new().offset(start).len(size).map(file) }.ok();
        }
        self.position = end;
        Ok(self.view.as_ref().map(|view| {
            let offset = (start - self.view_start) as usize;
            &view[offset..offset + count]
        }))
    }
}

/// Validate one archive at a time, with a bounded view where the file can be pinned safely.
pub(super) struct IndexReader {
    reader: BufReader<File>,
    buffer: AlignedVec,
    legacy: bool,
    remaining: usize,
    pub(super) total: usize,
    #[cfg(windows)]
    mapped: Option<MappedIndex>,
}

impl IndexReader {
    pub(super) fn open(database: &Path, stamp: DatabaseStamp) -> io::Result<Self> {
        let path = get_index_path(database);
        #[cfg(windows)]
        let (file, can_map) = match File::options().read(true).share_mode(0x1 | 0x4).open(&path) {
            // FILE_SHARE_READ | FILE_SHARE_DELETE
            Ok(file) => (file, true),
            Err(_) => (File::open(&path)?, false),
        };
        #[cfg(not(windows))]
        let file = File::open(path)?;
        let metadata = file.metadata()?;
        let mut reader = BufReader::new(file);
        let mut magic = [0; 4];
        reader.read_exact(&mut magic)?;
        if &magic != MAGIC {
            return Err(invalid_data("Unrecognized search index"));
        }

        let mut buffer = AlignedVec::new();
        let (legacy, total) = match read_u32(&mut reader)? {
            VERSION => {
                for expected in stamp.0 {
                    if read_u64(&mut reader)? != expected {
                        return Err(invalid_data("Reference database changed"));
                    }
                }
                let len = usize::try_from(read_u64(&mut reader)?)
                    .map_err(|_| invalid_data("Invalid search index game count"))?;
                (false, len)
            }
            LEGACY_VERSION
                if metadata.len() <= MAX_ARCHIVE_BYTES as u64 + 8
                    && stamp.0[2] == 0
                    && metadata.modified()? >= fs::metadata(database)?.modified()? =>
            {
                // Reuse small legacy indexes. Large monolithic indexes are rebuilt incrementally.
                buffer.resize((metadata.len() - 8) as usize, 0);
                reader.read_exact(&mut buffer)?;
                (true, archive(&buffer)?.entries.len())
            }
            _ => return Err(invalid_data("Search index needs rebuilding")),
        };

        #[cfg(windows)]
        let mapped = if can_map && !legacy {
            Some(MappedIndex {
                position: reader.stream_position()?,
                len: metadata.len(),
                view_start: 0,
                view: None,
            })
        } else {
            None
        };
        Ok(Self {
            reader,
            buffer,
            legacy,
            remaining: total,
            total,
            #[cfg(windows)]
            mapped,
        })
    }

    pub(super) fn release_view(&mut self) {
        #[cfg(windows)]
        if let Some(mapped) = &mut self.mapped {
            mapped.view = None;
        }
    }

    pub(super) fn next_batch(&mut self) -> io::Result<Option<&[ArchivedSearchGameEntry]>> {
        #[cfg(windows)]
        if let Some(mapped) = &mut self.mapped {
            if self.remaining == 0 {
                if mapped.position != mapped.len {
                    return Err(invalid_data("Unexpected trailing search index data"));
                }
                return Ok(None);
            }
            let prefix = mapped.position;
            let size = match mapped.take(self.reader.get_ref(), 4)? {
                Some(bytes) => u32::from_le_bytes(bytes.try_into().unwrap()),
                None => {
                    self.reader.seek(SeekFrom::Start(prefix))?;
                    read_u32(&mut self.reader)?
                }
            } as usize;
            if size == 0 || size > MAX_ARCHIVE_BYTES {
                return Err(invalid_data("Invalid search index block size"));
            }
            let payload = mapped.position;
            let bytes = match mapped.take(self.reader.get_ref(), size)? {
                // V5 archive roots and entries generally have four-byte alignment.
                Some(bytes)
                    if bytes
                        .as_ptr()
                        .align_offset(align_of::<ArchivedSearchGameEntry>())
                        == 0 =>
                {
                    bytes
                }
                Some(bytes) => {
                    self.buffer.resize(size, 0);
                    self.buffer.copy_from_slice(bytes);
                    &self.buffer
                }
                None => {
                    self.reader.seek(SeekFrom::Start(payload))?;
                    self.buffer.resize(size, 0);
                    self.reader.read_exact(&mut self.buffer)?;
                    &self.buffer
                }
            };
            return checked_entries(bytes, &mut self.remaining).map(Some);
        }
        if self.remaining == 0 {
            if !self.reader.fill_buf()?.is_empty() {
                return Err(invalid_data("Unexpected trailing search index data"));
            }
            return Ok(None);
        }

        if !self.legacy {
            let bytes = read_u32(&mut self.reader)? as usize;
            if bytes == 0 || bytes > MAX_ARCHIVE_BYTES {
                return Err(invalid_data("Invalid search index block size"));
            }
            self.buffer.resize(bytes, 0);
            self.reader.read_exact(&mut self.buffer)?;
        }

        checked_entries(&self.buffer, &mut self.remaining).map(Some)
    }
}

fn checked_entries<'a>(
    bytes: &'a [u8],
    remaining: &mut usize,
) -> io::Result<&'a [ArchivedSearchGameEntry]> {
    let entries = archive(bytes)?.entries.as_slice();
    if entries.is_empty() || entries.len() > *remaining {
        return Err(invalid_data("Invalid search index block game count"));
    }
    *remaining -= entries.len();
    Ok(entries)
}

fn write_batch(writer: &mut impl Write, index: &mut SearchIndex) -> io::Result<()> {
    if index.entries.is_empty() {
        return Ok(());
    }
    let bytes = rkyv::to_bytes::<rancor::Error>(index).map_err(io::Error::other)?;
    if bytes.len() > MAX_ARCHIVE_BYTES {
        return Err(invalid_data(
            "A game is too large for the position search index",
        ));
    }
    writer.write_all(&(bytes.len() as u32).to_le_bytes())?;
    writer.write_all(&bytes)?;
    index.entries.clear();
    Ok(())
}

fn sqlite_error(error: impl std::error::Error + Send + Sync + 'static) -> Error {
    io::Error::other(error).into()
}

pub(super) fn generate(
    database: &Path,
    stamp: DatabaseStamp,
    mut progress: impl FnMut(usize, usize),
) -> Result<(), Error> {
    let mut db = Connection::open_with_flags(database, OpenFlags::SQLITE_OPEN_READ_ONLY)
        .map_err(sqlite_error)?;
    db.set_limit(Limit::SQLITE_LIMIT_LENGTH, MAX_ARCHIVE_BYTES as i32);
    db.execute_batch("PRAGMA cache_size = -8192; PRAGMA mmap_size = 0;")
        .map_err(sqlite_error)?;
    let transaction = db.transaction().map_err(sqlite_error)?;
    let total: usize = transaction
        .query_row("SELECT COUNT(*) FROM Games", [], |row| row.get::<_, i64>(0))
        .map_err(sqlite_error)? as usize;
    progress(0, total);

    let index_path = get_index_path(database);
    let directory = index_path
        .parent()
        .filter(|path| !path.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    // Keep the previous index intact until the complete replacement can be published.
    let mut temporary = NamedTempFile::new_in(directory)?;
    {
        let mut writer = BufWriter::new(temporary.as_file_mut());
        writer.write_all(MAGIC)?;
        writer.write_all(&VERSION.to_le_bytes())?;
        for component in stamp.0 {
            writer.write_all(&component.to_le_bytes())?;
        }
        writer.write_all(&(total as u64).to_le_bytes())?;

        let mut query = transaction
            .prepare(
                "SELECT ID, WhiteID, BlackID, Date, Result, Moves, FEN, PawnHome,
                    WhiteMaterial, BlackMaterial, WhiteElo, BlackElo FROM Games ORDER BY ID",
            )
            .map_err(sqlite_error)?;
        let mut rows = query.query([]).map_err(sqlite_error)?;
        let mut index = SearchIndex {
            entries: Vec::new(),
        };
        index
            .entries
            .try_reserve_exact(BATCH_ROWS)
            .map_err(io::Error::other)?;
        let mut bytes = 0;
        let mut count = 0;
        while let Some(row) = rows.next().map_err(sqlite_error)? {
            let blob = row.get_ref(5).map_err(sqlite_error)?;
            let blob = blob.as_blob().map_err(sqlite_error)?;
            // Position searches only use main lines. Comments, NAGs and variations remain in SQLite.
            let mut moves = Vec::new();
            moves
                .try_reserve_exact(blob.len().min(128))
                .map_err(io::Error::other)?;
            for byte in iter_mainline_move_bytes(blob) {
                if moves.len() == moves.capacity() {
                    moves.try_reserve(1).map_err(io::Error::other)?;
                }
                moves.push(byte);
            }
            let entry = SearchGameEntry::from_game_data(
                row.get(0).map_err(sqlite_error)?,
                row.get(1).map_err(sqlite_error)?,
                row.get(2).map_err(sqlite_error)?,
                row.get(3).map_err(sqlite_error)?,
                row.get(4).map_err(sqlite_error)?,
                moves,
                row.get(6).map_err(sqlite_error)?,
                row.get(7).map_err(sqlite_error)?,
                row.get(8).map_err(sqlite_error)?,
                row.get(9).map_err(sqlite_error)?,
                row.get(10).map_err(sqlite_error)?,
                row.get(11).map_err(sqlite_error)?,
            );
            if bytes + entry.size() > TARGET_BATCH_BYTES || index.entries.len() == BATCH_ROWS {
                write_batch(&mut writer, &mut index)?;
                progress(count, total);
                bytes = 0;
            }
            bytes += entry.size();
            index.entries.push(entry);
            count += 1;
        }
        write_batch(&mut writer, &mut index)?;
        writer.flush()?;
        if count != total {
            return Err(invalid_data("Reference database changed while indexing").into());
        }
    }
    temporary.as_file().sync_all()?;
    if DatabaseStamp::read(database)? != stamp {
        return Err(invalid_data("Reference database changed while indexing. Try again.").into());
    }
    temporary
        .persist(&index_path)
        .map_err(|error| error.error)?;
    progress(total, total);
    Ok(())
}

pub(super) fn get_index_path(db_path: &Path) -> PathBuf {
    db_path.with_extension("ecsi")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(windows)]
    #[test]
    fn v5_mapping_pins_the_file_and_resumes_at_the_next_block() {
        let directory = tempfile::tempdir().unwrap();
        let database = directory.path().join("mapped.db3");
        create_database(&database, BATCH_ROWS + 1);
        let stamp = DatabaseStamp::read(&database).unwrap();
        generate(&database, stamp, |_, _| {}).unwrap();
        let mut reader = IndexReader::open(&database, stamp).unwrap();
        let first = reader.next_batch().unwrap().unwrap().len();
        assert!(reader.mapped.as_ref().unwrap().view.is_some());
        assert!(File::options()
            .write(true)
            .open(get_index_path(&database))
            .is_err());
        reader.release_view();
        assert!(reader.mapped.as_ref().unwrap().view.is_none());
        let second = reader.next_batch().unwrap().unwrap().len();
        assert_eq!(first + second, BATCH_ROWS + 1);
        assert!(reader.next_batch().unwrap().is_none());
    }

    fn create_database(path: &Path, count: usize) {
        let db = Connection::open(path).unwrap();
        db.execute_batch(include_str!("create.sql")).unwrap();
        db.execute(
            "WITH RECURSIVE ids(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM ids WHERE n < ?1)
             INSERT INTO Games (ID, WhiteID, BlackID, Date, Result, Moves, PawnHome, WhiteMaterial, BlackMaterial)
             SELECT n, 0, 0, '2024.12.01', '1-0', x'0cfd0300616263ff01fe0c', 65535, 39, 39 FROM ids",
            [count],
        ).unwrap();
    }

    #[test]
    fn builds_and_reuses_an_incremental_index() {
        let directory = tempfile::tempdir().unwrap();
        let file = directory.path().join("large.db3");
        create_database(&file, BATCH_ROWS + 1);
        let stamp = DatabaseStamp::read(&file).unwrap();
        let mut progress = vec![];
        generate(&file, stamp, |count, total| progress.push((count, total))).unwrap();
        assert_eq!(progress.first(), Some(&(0, BATCH_ROWS + 1)));
        assert_eq!(progress.last(), Some(&(BATCH_ROWS + 1, BATCH_ROWS + 1)));

        let mut reader = IndexReader::open(&file, stamp).unwrap();
        assert_eq!(reader.total, BATCH_ROWS + 1);
        let mut count = 0;
        let mut batches = 0;
        while let Some(entries) = reader.next_batch().unwrap() {
            assert!(entries.len() <= BATCH_ROWS);
            batches += 1;
            for entry in entries {
                count += 1;
                let entry = SearchGameEntryRef::from(entry);
                assert_eq!(entry.id, count as i32);
                assert_eq!(entry.date, Some("2024.12.01"));
                assert_eq!(entry.moves, [12, 12]);
                assert_eq!(entry.result, GameResult::WhiteWin);
            }
        }
        assert!(batches > 1);
        assert_eq!(count, BATCH_ROWS + 1);
        assert!(IndexReader::open(&file, DatabaseStamp([0; 4])).is_err());
    }

    #[test]
    fn small_legacy_indexes_remain_readable() {
        let directory = tempfile::tempdir().unwrap();
        let file = directory.path().join("legacy.db3");
        File::create(&file).unwrap();
        let index = SearchIndex {
            entries: vec![SearchGameEntry::from_game_data(
                5,
                1,
                2,
                None,
                Some("1/2-1/2".into()),
                vec![12, 12],
                None,
                0,
                39,
                39,
                None,
                None,
            )],
        };
        let bytes = rkyv::to_bytes::<rancor::Error>(&index).unwrap();
        let mut file_out = File::create(get_index_path(&file)).unwrap();
        file_out.write_all(MAGIC).unwrap();
        file_out.write_all(&LEGACY_VERSION.to_le_bytes()).unwrap();
        file_out.write_all(&bytes).unwrap();
        drop(file_out);
        let mut reader = IndexReader::open(&file, DatabaseStamp::read(&file).unwrap()).unwrap();
        let batch = reader.next_batch().unwrap().unwrap();
        assert_eq!(SearchGameEntryRef::from(&batch[0]).id, 5);
        assert!(reader.next_batch().unwrap().is_none());
    }

    #[test]
    fn rejects_truncated_or_excessive_blocks() {
        let directory = tempfile::tempdir().unwrap();
        let file = directory.path().join("truncated.db3");
        create_database(&file, 1);
        let stamp = DatabaseStamp::read(&file).unwrap();
        generate(&file, stamp, |_, _| {}).unwrap();
        let original = fs::read(get_index_path(&file)).unwrap();
        fs::write(get_index_path(&file), &original[..original.len() - 1]).unwrap();
        assert!(IndexReader::open(&file, stamp)
            .unwrap()
            .next_batch()
            .is_err());

        let mut invalid = original;
        invalid[48..52].copy_from_slice(&u32::MAX.to_le_bytes());
        fs::write(get_index_path(&file), invalid).unwrap();
        assert!(IndexReader::open(&file, stamp)
            .unwrap()
            .next_batch()
            .is_err());
    }
}
