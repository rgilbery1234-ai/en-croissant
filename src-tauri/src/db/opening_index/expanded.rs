use std::{
    cmp::Reverse,
    collections::{BinaryHeap, HashMap},
    fs::{self, File},
    io::{self, BufReader, BufWriter, Read, Write},
    path::{Path, PathBuf},
};

use rusqlite::Connection;

use super::{read_discovery_games, store, Game, PositionKey, Sample};

const SHARDS: usize = 256;
const BUFFER_KEYS: usize = 131_072;
const RECORD_BYTES: usize = 46;
const MAX_SHARD_RECORDS: usize = 6_000_000;
const DISCOVERY_MARKER: &str = "Chessora opening discovery v1\n";

fn allocation(error: impl std::fmt::Display) -> io::Error {
    io::Error::other(format!(
        "Opening index could not allocate its bounded workspace: {error}"
    ))
}

// The hash only routes and accelerates lookup. Candidates always compare their full key.
fn key_hash(key: &PositionKey) -> u64 {
    let mut hash = 0x9e37_79b9_7f4a_7c15;
    for word in key.chunks_exact(8) {
        hash ^= u64::from_le_bytes(word.try_into().unwrap());
        hash = hash.rotate_left(25).wrapping_mul(0x9ddf_ea08_eb38_2d69);
    }
    super::mix(hash ^ u64::from(key[40]))
}

pub(super) struct KeySlots<'a> {
    keys: &'a [PositionKey],
    slots: Vec<u64>,
}

impl<'a> KeySlots<'a> {
    pub(super) fn new(
        keys: &'a [PositionKey],
        mut check: impl FnMut() -> io::Result<()>,
    ) -> io::Result<Self> {
        // At most 2^25 slots (256 MiB) at the 20-million-position tier.
        let size = (keys.len() + keys.len() / 3 + 1).next_power_of_two();
        let mut slots = Vec::new();
        slots.try_reserve_exact(size).map_err(allocation)?;
        slots.resize(size, 0);
        let mut table = Self { keys, slots };
        for (id, key) in keys.iter().enumerate() {
            if id.is_multiple_of(BUFFER_KEYS) {
                check()?;
            }
            let hash = key_hash(key);
            let (_, slot) = table.probe(key, hash);
            table.slots[slot] = (hash & 0xffff_ffff_0000_0000) | (id as u64 + 1);
        }
        Ok(table)
    }

    fn probe(&self, key: &PositionKey, hash: u64) -> (Option<u32>, usize) {
        let mask = self.slots.len() - 1;
        let mut slot = hash as usize & mask;
        loop {
            let entry = self.slots[slot];
            if entry == 0 {
                return (None, slot);
            }
            let id = (entry as u32) - 1;
            if (entry ^ hash) >> 32 == 0 && self.keys[id as usize] == *key {
                return (Some(id), slot);
            }
            slot = (slot + 1) & mask;
        }
    }

    pub(super) fn get(&self, key: &PositionKey) -> Option<u32> {
        self.probe(key, key_hash(key)).0
    }
}

#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
struct Rank {
    games: Reverse<u32>,
    ply: u8,
    key: PositionKey,
}

impl Rank {
    fn write(self, out: &mut impl Write) -> io::Result<()> {
        let mut packed = [0; RECORD_BYTES];
        packed[..41].copy_from_slice(&self.key);
        packed[41..45].copy_from_slice(&self.games.0.to_le_bytes());
        packed[45] = self.ply;
        out.write_all(&packed)
    }

    fn read(input: &mut impl Read) -> io::Result<Option<Self>> {
        let mut packed = [0; RECORD_BYTES];
        if input.read(&mut packed[..1])? == 0 {
            return Ok(None);
        }
        input.read_exact(&mut packed[1..])?;
        Ok(Some(Self {
            games: Reverse(u32::from_le_bytes(packed[41..45].try_into().unwrap())),
            ply: packed[45],
            key: packed[..41].try_into().unwrap(),
        }))
    }
}

// The bounded buffer aggregates frequent positions before they are written. Each
// game enters exactly one buffer so no key from a game is counted twice.
fn flush(
    writers: &mut [BufWriter<File>],
    buffer: &mut HashMap<PositionKey, Sample>,
) -> io::Result<()> {
    for (key, sample) in buffer.drain() {
        let shard = key_hash(&key) as usize % SHARDS;
        Rank {
            games: Reverse(sample.games),
            ply: sample.ply as u8,
            key,
        }
        .write(&mut writers[shard])?;
    }
    Ok(())
}

pub(super) fn discovery_space(total: u32, depth: u8) -> u64 {
    u64::from(total) * (u64::from(depth) + 1) * RECORD_BYTES as u64
}

pub(super) fn discard(file: &Path) -> io::Result<()> {
    remove_workspace(&store::sibling(file, ".openings.discovery"))
}

struct Workspace(PathBuf);

impl Workspace {
    fn create(source: &Path) -> io::Result<Self> {
        let path = store::sibling(source, ".openings.discovery");
        discard(source)?;
        fs::create_dir(&path)?;
        if let Err(error) = fs::write(path.join("owner"), DISCOVERY_MARKER) {
            let _ = fs::remove_dir(&path);
            return Err(error);
        }
        Ok(Self(path))
    }
}

impl Drop for Workspace {
    fn drop(&mut self) {
        if let Err(error) = remove_workspace(&self.0) {
            log::warn!("Could not remove opening discovery scratch data: {error}");
        }
    }
}

fn remove_workspace(path: &Path) -> io::Result<()> {
    let metadata = match fs::symlink_metadata(path) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(error),
    };
    let invalid = || io::Error::other("The opening discovery folder contains unrecognized files.");
    if !metadata.file_type().is_dir() {
        return Err(invalid());
    }
    let owner = path.join("owner");
    let marker = fs::symlink_metadata(&owner)?;
    if !marker.file_type().is_file()
        || marker.len() != DISCOVERY_MARKER.len() as u64
        || fs::read_to_string(&owner)? != DISCOVERY_MARKER
    {
        return Err(invalid());
    }
    let mut shards = Vec::new();
    for entry in fs::read_dir(path)? {
        let entry = entry?;
        if entry.file_name() == "owner" {
            continue;
        }
        let valid_shard = entry
            .file_name()
            .to_str()
            .and_then(|name| name.parse::<usize>().ok())
            .is_some_and(|shard| shard < SHARDS);
        if !valid_shard || !entry.file_type()?.is_file() || shards.len() == SHARDS {
            return Err(invalid());
        }
        shards.push(entry.path());
    }
    for shard in shards {
        fs::remove_file(shard)?;
    }
    fs::remove_file(owner)?;
    fs::remove_dir(path)
}

pub(super) fn discover(
    db: &Connection,
    file: &Path,
    depth: u8,
    total: u32,
    capacity: u32,
    mut progress: impl FnMut(u32, u32, u64) -> io::Result<()>,
) -> io::Result<Vec<PositionKey>> {
    let workspace = Workspace::create(file)?;
    store::check_space(file, store::reserve() + discovery_space(total, depth))?;
    let shards: Vec<_> = (0..SHARDS)
        .map(|shard| workspace.0.join(shard.to_string()))
        .collect();
    let mut writers = shards
        .iter()
        .map(|path| File::create(path).map(|file| BufWriter::with_capacity(32 * 1024, file)))
        .collect::<io::Result<Vec<_>>>()?;
    let mut buffer = HashMap::new();
    buffer
        .try_reserve(BUFFER_KEYS + usize::from(depth) + 1)
        .map_err(allocation)?;
    read_discovery_games(
        db,
        total,
        1,
        |id, game: Game<'_>| {
            super::observe_game(&mut buffer, id, game, depth);
            if buffer.len() >= BUFFER_KEYS {
                flush(&mut writers, &mut buffer)?;
            }
            Ok(())
        },
        |processed| {
            if processed.is_multiple_of(super::CHECKPOINT_GAMES) {
                store::check_space(file, store::reserve())?;
            }
            progress(processed, 0, 0)
        },
    )?;
    flush(&mut writers, &mut buffer)?;
    for writer in &mut writers {
        writer.flush()?;
    }
    drop(writers);
    drop(buffer);

    // Sort and reduce one shard at a time, then consume their exact global rank
    // using a heap with one entry per shard. The full candidate set lives on disk.
    let mut records = Vec::new();
    let mut unique = 0_usize;
    for path in &shards {
        progress(total, unique as u32, 0)?;
        let bytes = File::open(path)?.metadata()?.len();
        let len = usize::try_from(bytes / RECORD_BYTES as u64).map_err(allocation)?;
        if len > MAX_SHARD_RECORDS {
            return Err(io::Error::other(
                "An opening discovery shard exceeded its memory budget. Choose the 1-million tier for this database.",
            ));
        }
        records.try_reserve_exact(len).map_err(allocation)?;
        let mut read = BufReader::with_capacity(64 * 1024, File::open(path)?);
        while let Some(record) = Rank::read(&mut read)? {
            records.push(record);
            if records.len().is_multiple_of(BUFFER_KEYS) {
                progress(total, unique as u32, 0)?;
            }
        }
        drop(read);
        records.sort_unstable_by_key(|record| record.key);
        records.dedup_by(|next, previous| {
            if previous.key != next.key {
                return false;
            }
            previous.games.0 += next.games.0;
            previous.ply = previous.ply.min(next.ply);
            true
        });
        unique += records.len();
        records.sort_unstable();
        progress(total, unique as u32, 0)?;
        let mut out = BufWriter::with_capacity(64 * 1024, File::create(path)?);
        for &record in &records {
            record.write(&mut out)?;
        }
        out.flush()?;
        records.clear();
    }
    drop(records);

    let mut readers = shards
        .iter()
        .map(|path| File::open(path).map(|file| BufReader::with_capacity(32 * 1024, file)))
        .collect::<io::Result<Vec<_>>>()?;
    let mut queue = BinaryHeap::new();
    for (i, shard) in readers.iter_mut().enumerate() {
        if let Some(key) = Rank::read(shard)? {
            queue.push(Reverse((key, i)));
        }
    }

    let mut selected = Vec::new();
    let limit = unique.min(capacity as usize);
    selected.try_reserve_exact(limit).map_err(allocation)?;
    while selected.len() < limit {
        let Reverse((record, shard)) = queue.pop().ok_or_else(|| {
            io::Error::new(
                io::ErrorKind::UnexpectedEof,
                "Opening discovery lost a run.",
            )
        })?;
        selected.push(record.key);
        if let Some(next) = Rank::read(&mut readers[shard])? {
            queue.push(Reverse((next, shard)));
        }
        if selected.len().is_multiple_of(BUFFER_KEYS) {
            progress(total, selected.len() as u32, 0)?;
        }
    }
    drop(readers);
    selected.sort_unstable();
    progress(total, selected.len() as u32, 0)?;
    Ok(selected)
}
