use std::{
    fs::{self, File, OpenOptions},
    io::{self, BufReader, Read, Seek, SeekFrom, Write},
    path::{Path, PathBuf},
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use fs2::FileExt;
use serde::{Deserialize, Serialize};

use super::{
    bloom::{Segment, PAGE_BYTES},
    SourceStamp,
};

const MAGIC: &[u8; 8] = b"CSNBv001";
const SLOT_BYTES: u64 = 16 * 1024;
pub(super) const DATA_START: u64 = 3 * SLOT_BYTES;
pub(super) const MAX_SEGMENTS: usize = 128;
const MAX_SEGMENT_BYTES: u64 = 256 * 1024 * 1024;
const RESERVE: u64 = 64 * 1024 * 1024;

#[derive(Clone, Debug, Serialize, Deserialize)]
pub(super) struct Manifest {
    pub source: SourceStamp,
    pub total: u32,
    pub processed: u32,
    pub positions: u64,
    pub last_id: Option<i64>,
    pub segments: Vec<Segment>,
    pub sealed: Option<u64>,
}

impl Manifest {
    pub fn len(&self) -> u64 {
        DATA_START + self.segments.iter().map(|s| s.bytes()).sum::<u64>()
    }

    fn valid(&self) -> bool {
        self.processed <= self.total
            && self.positions >= u64::from(self.processed)
            && (self.processed == 0) == self.last_id.is_none()
            && (self.processed == 0) == self.segments.is_empty()
            && self.segments.len() <= MAX_SEGMENTS
            && self
                .segments
                .iter()
                .enumerate()
                .all(|(i, s)| s.valid(i) && s.bytes() <= MAX_SEGMENT_BYTES)
            && (self.sealed.is_none() || self.processed == self.total)
    }
}

fn invalid(reason: &str) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, reason)
}

fn sibling(file: &Path, suffix: &str) -> PathBuf {
    let mut path = file.as_os_str().to_owned();
    path.push(suffix);
    path.into()
}

pub(super) fn ready_path(file: &Path) -> PathBuf {
    sibling(file, ".novelty.bloom")
}

fn work_path(file: &Path) -> PathBuf {
    sibling(file, ".novelty.partial")
}

fn parent(path: &Path) -> &Path {
    path.parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or(Path::new("."))
}

pub(super) fn check_space(file: &Path, bytes: u64) -> io::Result<()> {
    let free = fs2::available_space(parent(file))?;
    if free < bytes + RESERVE {
        return Err(io::Error::other(format!(
            "The novelty filter needs {} MiB available in the database folder to continue ({} MiB available).",
            (bytes + RESERVE).div_ceil(1 << 20), free >> 20
        )));
    }
    Ok(())
}

pub(super) fn lock(path: &Path) -> io::Result<File> {
    let file = OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(sibling(path, ".novelty.lock"))?;
    file.try_lock_exclusive().map_err(|error| {
        if error.kind() == io::ErrorKind::WouldBlock {
            io::Error::other("A novelty filter is already being built for this database.")
        } else {
            error
        }
    })?;
    Ok(file)
}

fn regular_metadata(path: &Path) -> io::Result<Option<fs::Metadata>> {
    match fs::symlink_metadata(path) {
        Ok(meta) if meta.is_file() => Ok(Some(meta)),
        Ok(_) => Err(invalid("The novelty filter path must be a regular file.")),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error),
    }
}

fn header(file: &mut File, slot: u64) -> io::Result<Manifest> {
    file.seek(SeekFrom::Start(slot * SLOT_BYTES))?;
    let mut prefix = [0u8; 16];
    file.read_exact(&mut prefix)?;
    let count = u32::from_le_bytes(prefix[8..12].try_into().unwrap()) as usize;
    if &prefix[..8] != MAGIC || count == 0 || count > SLOT_BYTES as usize - prefix.len() {
        return Err(invalid("Invalid novelty filter header."));
    }
    let mut encoded = vec![0; count];
    file.read_exact(&mut encoded)?;
    if crc32fast::hash(&encoded) != u32::from_le_bytes(prefix[12..].try_into().unwrap()) {
        return Err(invalid("Invalid novelty filter header checksum."));
    }
    let info: Manifest = serde_json::from_slice(&encoded).map_err(io::Error::other)?;
    if !info.valid() {
        return Err(invalid("Invalid novelty filter checkpoint."));
    }
    Ok(info)
}

fn write_header(file: &mut File, slot: u64, info: &Manifest) -> io::Result<()> {
    let data = serde_json::to_vec(info).map_err(io::Error::other)?;
    if !info.valid() || data.len() + 16 > SLOT_BYTES as usize {
        return Err(invalid("The novelty filter exceeds its supported size."));
    }
    file.seek(SeekFrom::Start(slot * SLOT_BYTES))?;
    file.write_all(MAGIC)?;
    file.write_all(&(data.len() as u32).to_le_bytes())?;
    file.write_all(&crc32fast::hash(&data).to_le_bytes())?;
    file.write_all(&data)?;
    Ok(())
}

fn owned(file: &mut File) -> io::Result<()> {
    let mut marker = [0; MAGIC.len()];
    for slot in 0..3 {
        if file.seek(SeekFrom::Start(slot * SLOT_BYTES)).is_ok()
            && file.read_exact(&mut marker).is_ok()
            && &marker == MAGIC
        {
            return Ok(());
        }
    }
    Err(invalid(
        "The novelty filter path contains an unrecognized file.",
    ))
}

fn checkpoint(file: &mut File) -> io::Result<Manifest> {
    let len = file.metadata()?.len();
    (0..3)
        .filter_map(|slot| header(file, slot).ok())
        .filter(|info| info.len() <= len)
        .max_by_key(|info| (info.processed, info.sealed.is_some()))
        .ok_or_else(|| {
            invalid(
                "No valid novelty filter checkpoint remains. Discard the partial filter and retry.",
            )
        })
}

pub(super) fn partial(path: &Path, stamp: &SourceStamp) -> io::Result<Option<Manifest>> {
    let path = work_path(path);
    if regular_metadata(&path)?.is_none() {
        return Ok(None);
    }
    let info = checkpoint(&mut File::open(path)?)?;
    Ok((&info.source == stamp).then_some(info))
}

pub(super) fn ready(path: &Path) -> io::Result<Option<(File, Manifest)>> {
    let path = ready_path(path);
    if regular_metadata(&path)?.is_none() {
        return Ok(None);
    }
    let mut file = File::open(path)?;
    let info = header(&mut file, 0)?;
    if info.sealed.is_none() || file.metadata()?.len() != info.len() || !sealed(&file, &info)? {
        return Err(invalid("The novelty filter is incomplete or has changed."));
    }
    Ok(Some((file, info)))
}

pub(super) fn sealed(file: &File, info: &Manifest) -> io::Result<bool> {
    let modified = file
        .metadata()?
        .modified()?
        .duration_since(UNIX_EPOCH)
        .map_err(io::Error::other)?;
    Ok(info.sealed == Some(modified.as_secs()))
}

pub(super) fn start(path: &Path, fresh: Manifest) -> io::Result<(File, Manifest)> {
    let partial = work_path(path);
    if regular_metadata(&partial)?.is_some() {
        let mut file = OpenOptions::new().read(true).write(true).open(&partial)?;
        let info = checkpoint(&mut file)?;
        if info.source == fresh.source && info.total == fresh.total {
            file.set_len(info.len())?;
            return Ok((file, info));
        }
        drop(file);
        fs::remove_file(&partial)?;
    }
    check_space(path, DATA_START)?;
    let mut file = tempfile::NamedTempFile::new_in(parent(path))?;
    file.as_file().set_len(DATA_START)?;
    write_header(file.as_file_mut(), 0, &fresh)?;
    file.as_file().sync_all()?;
    Ok((
        file.persist_noclobber(partial)
            .map_err(|error| error.error)?,
        fresh,
    ))
}

pub(super) fn append(
    file: &mut File,
    info: &Manifest,
    data: &[u8],
    mut check: impl FnMut() -> io::Result<()>,
) -> io::Result<()> {
    let segment = info.segments.last().expect("append adds a segment");
    file.seek(SeekFrom::Start(info.len() - segment.bytes()))?;
    for bytes in data.chunks(1 << 20) {
        check()?;
        file.write_all(bytes)?;
    }
    file.sync_data()?;
    // The previous slot survives a torn checkpoint. A work file is never queried.
    write_header(file, 1 + (info.segments.len() % 2) as u64, info)?;
    file.sync_all()
}

pub(super) fn validate_pages(
    file: &mut File,
    info: &Manifest,
    mut check: impl FnMut() -> io::Result<()>,
) -> io::Result<()> {
    file.seek(SeekFrom::Start(DATA_START))?;
    let mut reader = BufReader::with_capacity(1 << 20, file);
    let mut bytes = [0; PAGE_BYTES];
    for segment in &info.segments {
        for page in 0..segment.pages {
            if page % 256 == 0 {
                check()?;
            }
            reader.read_exact(&mut bytes)?;
            segment.check_page(page, &bytes)?;
        }
    }
    Ok(())
}

pub(super) fn publish(
    path: &Path,
    mut file: File,
    info: &mut Manifest,
    check_source: impl FnOnce() -> io::Result<()>,
) -> io::Result<()> {
    let ready = ready_path(path);
    if regular_metadata(&ready)?.is_some() {
        owned(&mut File::open(&ready)?)?;
    }
    // A normal edit anywhere in the filter invalidates it, even before a block is read.
    // Use even seconds to accommodate file systems with coarse modification times.
    let seconds = (SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(io::Error::other)?
        .as_secs()
        .saturating_sub(2))
        & !1;
    info.sealed = Some(seconds);
    write_header(&mut file, 0, info)?;
    file.set_modified(UNIX_EPOCH + Duration::from_secs(seconds))?;
    file.sync_all()?;
    drop(file);
    check_source()?;
    fs::rename(work_path(path), ready)
}

pub(super) fn discard(path: &Path) -> io::Result<()> {
    let _lock = lock(path)?;
    let file = work_path(path);
    if regular_metadata(&file)?.is_some() {
        owned(&mut File::open(&file)?)?;
        fs::remove_file(file)?;
    }
    Ok(())
}
