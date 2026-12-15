use std::{
    collections::VecDeque,
    path::{Path, PathBuf},
    sync::{mpsc, Arc, Mutex},
    thread,
    time::Duration,
};

use rusqlite::{limits::Limit, params, Connection, OpenFlags, OptionalExtension};
use serde::{Deserialize, Serialize};

use super::{search::PositionStats, search_index::DatabaseStamp, GameQuery};

#[derive(Clone, PartialEq, Eq, Serialize)]
pub(super) struct SearchKey {
    file: PathBuf,
    stamp: DatabaseStamp,
    kind: &'static str,
    fen: String,
    player1: Option<i32>,
    player2: Option<i32>,
    start_date: Option<String>,
    end_date: Option<String>,
    result: Option<&'static str>,
}

impl SearchKey {
    pub(super) fn new(
        file: &Path,
        stamp: DatabaseStamp,
        kind: &'static str,
        fen: String,
        query: &GameQuery,
    ) -> Self {
        Self {
            file: file.canonicalize().unwrap_or_else(|_| file.to_owned()),
            stamp,
            kind,
            fen,
            player1: query.player1,
            player2: query.player2,
            start_date: query.start_date.clone(),
            end_date: query.end_date.clone(),
            result: match query.wanted_result.as_deref() {
                Some("whitewon") => Some("whitewon"),
                Some("blackwon") => Some("blackwon"),
                Some("draw") => Some("draw"),
                _ => None,
            },
        }
    }
}

#[derive(Default, Serialize, Deserialize)]
pub(super) struct SearchSummary {
    pub(super) openings: Vec<PositionStats>,
    pub(super) ids: Option<Vec<i32>>,
    #[serde(skip)]
    pub(super) opening_indexed: bool,
}

#[derive(Default)]
pub(super) struct SearchCache {
    results: VecDeque<(SearchKey, Arc<SearchSummary>, usize)>,
    bytes: usize,
}

impl SearchCache {
    pub(super) const MAX_RESULTS: usize = 1024;
    const MAX_BYTES: usize = 4 * 1024 * 1024;

    pub(super) fn get(&mut self, key: &SearchKey, samples: bool) -> Option<Arc<SearchSummary>> {
        let i = self.results.iter().position(|(cached, summary, _)| {
            cached == key && (!samples || summary.ids.is_some())
        })?;
        let entry = self.results.remove(i)?;
        let summary = Arc::clone(&entry.1);
        self.results.push_back(entry);
        Some(summary)
    }

    pub(super) fn insert(&mut self, key: SearchKey, summary: Arc<SearchSummary>) {
        let bytes = std::mem::size_of::<SearchKey>()
            + key.file.as_os_str().len()
            + key.fen.capacity()
            + key.start_date.as_ref().map_or(0, String::capacity)
            + key.end_date.as_ref().map_or(0, String::capacity)
            + summary
                .ids
                .as_ref()
                .map_or(0, |ids| ids.capacity() * std::mem::size_of::<i32>())
            + summary.openings.capacity() * std::mem::size_of::<PositionStats>()
            + summary
                .openings
                .iter()
                .map(|row| row.move_.capacity())
                .sum::<usize>();
        if bytes > Self::MAX_BYTES {
            return;
        }
        if let Some(index) = self
            .results
            .iter()
            .position(|(cached, _, _)| cached == &key)
        {
            if let Some((_, previous, size)) = self.results.remove(index) {
                self.bytes -= size;
                if previous.ids.is_some() && summary.ids.is_none() {
                    self.insert(key, previous);
                    return;
                }
            }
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

pub(super) struct DiskSearchCache(Connection);

impl DiskSearchCache {
    const MAX_ROW: usize = 64 * 1024;
    const MAX_RESULTS: i64 = 2048;

    pub(super) fn open(path: &Path) -> rusqlite::Result<Self> {
        let db = Connection::open(path)?;
        db.busy_timeout(std::time::Duration::ZERO)?;
        db.set_limit(Limit::SQLITE_LIMIT_LENGTH, 2 * Self::MAX_ROW as i32);
        // This is derived data under the app cache directory. Use one bounded file
        // for all reference databases, including old stamps and filtered searches.
        db.execute_batch(
            "PRAGMA page_size = 4096;
             PRAGMA max_page_count = 4096;
             PRAGMA cache_size = -512;
             CREATE TABLE IF NOT EXISTS results (
                 sequence INTEGER PRIMARY KEY,
                 key TEXT NOT NULL UNIQUE,
                 summary BLOB NOT NULL
             );",
        )?;
        Ok(Self(db))
    }

    pub(super) fn get(&self, key: &SearchKey, samples: bool) -> Option<SearchSummary> {
        self.lookup(key, samples, true)
    }

    pub(super) fn peek(&self, key: &SearchKey, samples: bool) -> Option<SearchSummary> {
        self.lookup(key, samples, false)
    }

    fn lookup(&self, key: &SearchKey, samples: bool, touch: bool) -> Option<SearchSummary> {
        let key = serde_json::to_string(key).ok()?;
        let summary: Option<Vec<u8>> = self
            .0
            .query_row(
                "SELECT summary FROM results WHERE key = ? AND length(summary) <= ?",
                params![&key, Self::MAX_ROW],
                |row| row.get(0),
            )
            .optional()
            .ok()?;
        let summary: SearchSummary = serde_json::from_slice(&summary?).ok()?;
        if samples && summary.ids.is_none() {
            return None;
        }
        // Only disk hits reach here; repeat in-memory hits cause no disk writes.
        if touch {
            let _ = self.0.execute(
                "UPDATE results SET sequence = (SELECT MAX(sequence) + 1 FROM results) WHERE key = ?",
                [&key],
            );
        }
        Some(summary)
    }

    pub(super) fn insert(&mut self, key: &SearchKey, summary: &SearchSummary) {
        let (Ok(key), Ok(payload)) = (serde_json::to_string(key), serde_json::to_vec(summary))
        else {
            return;
        };
        if key.len() + payload.len() > Self::MAX_ROW {
            return;
        }
        let mut insert = || -> rusqlite::Result<()> {
            let tx = self.0.transaction()?;
            tx.execute(
                "DELETE FROM results WHERE sequence <= (
                    SELECT sequence FROM results ORDER BY sequence DESC LIMIT 1 OFFSET ?
                 )",
                [Self::MAX_RESULTS - 1],
            )?;
            tx.execute(
                "INSERT OR REPLACE INTO results (key, summary) VALUES (?, ?)",
                params![&key, &payload],
            )?;
            tx.commit()
        };
        if matches!(insert(), Err(rusqlite::Error::SqliteFailure(error, _))
            if error.code == rusqlite::ErrorCode::DiskFull)
        {
            // Free older pages if an unusually large set of summaries hit the page cap.
            let _ = self.0.execute(
                "DELETE FROM results WHERE sequence IN (SELECT sequence FROM results ORDER BY sequence LIMIT 128)",
                [],
            );
            let _ = self.0.execute(
                "INSERT OR REPLACE INTO results (key, summary) VALUES (?, ?)",
                params![&key, &payload],
            );
        }
    }
}

// Keep durable repertoire writes off the foreground search path. The cache is
// shared by repertoires, and missed queue entries can be recorded on a later visit.
pub(super) struct LearnedSearchCache {
    file: PathBuf,
    reader: Mutex<Option<Connection>>,
    pending: mpsc::SyncSender<(SearchKey, Arc<SearchSummary>)>,
}

impl LearnedSearchCache {
    const MAX_ROW: usize = 64 * 1024;
    const MAX_RESULTS: i64 = 32_768;

    pub(super) fn new(file: PathBuf, lower_priority: fn()) -> std::io::Result<Self> {
        let (pending, receiver) = mpsc::sync_channel(128);
        let database = file.clone();
        thread::Builder::new()
            .name("repertoire-statistics".into())
            .spawn(move || {
                lower_priority();
                if let Err(error) = Self::write(&database, receiver) {
                    log::debug!("Could not persist repertoire statistics: {error}");
                }
            })?;
        Ok(Self {
            file,
            reader: Mutex::new(None),
            pending,
        })
    }

    pub(super) fn get(&self, key: &SearchKey) -> Option<SearchSummary> {
        let mut reader = self.reader.try_lock().ok()?;
        if reader.is_none() {
            let db =
                Connection::open_with_flags(&self.file, OpenFlags::SQLITE_OPEN_READ_ONLY).ok()?;
            db.busy_timeout(Duration::ZERO).ok()?;
            db.set_limit(Limit::SQLITE_LIMIT_LENGTH, 2 * Self::MAX_ROW as i32);
            db.execute_batch("PRAGMA cache_size=-512; PRAGMA mmap_size=0;")
                .ok()?;
            *reader = Some(db);
        }
        let key = serde_json::to_string(key).ok()?;
        let payload: Vec<u8> = reader
            .as_ref()?
            .query_row(
                "SELECT stats FROM learned WHERE key=? AND length(stats)<=?",
                params![key, Self::MAX_ROW],
                |row| row.get(0),
            )
            .ok()?;
        Some(SearchSummary {
            openings: serde_json::from_slice(&payload).ok()?,
            ids: None,
            opening_indexed: true,
        })
    }

    pub(super) fn remember(&self, key: SearchKey, summary: Arc<SearchSummary>) {
        let _ = self.pending.try_send((key, summary));
    }

    fn write(
        file: &Path,
        pending: mpsc::Receiver<(SearchKey, Arc<SearchSummary>)>,
    ) -> Result<(), Box<dyn std::error::Error>> {
        let Ok(first) = pending.recv() else {
            return Ok(());
        };
        let mut first = Some(first);
        if let Some(parent) = file.parent() {
            std::fs::create_dir_all(parent)?;
        }
        let mut db = Connection::open(file)?;
        db.busy_timeout(Duration::from_millis(250))?;
        db.set_limit(Limit::SQLITE_LIMIT_LENGTH, 2 * Self::MAX_ROW as i32);
        db.execute_batch(
            "PRAGMA page_size=4096;
             PRAGMA journal_mode=WAL;
             PRAGMA synchronous=NORMAL;
             PRAGMA wal_autocheckpoint=128;
             PRAGMA journal_size_limit=2097152;
             PRAGMA max_page_count=16384;
             PRAGMA cache_size=-512;
             CREATE TABLE IF NOT EXISTS learned (
                 sequence INTEGER PRIMARY KEY,
                 key TEXT NOT NULL UNIQUE,
                 stats BLOB NOT NULL
             );",
        )?;
        while let Some(first) = first.take().or_else(|| pending.recv().ok()) {
            let batch: Vec<_> = std::iter::once(first)
                .chain(pending.try_iter().take(31))
                .filter_map(|(key, summary)| {
                    let key = serde_json::to_string(&key).ok()?;
                    let stats = serde_json::to_vec(&summary.openings).ok()?;
                    (key.len() + stats.len() <= Self::MAX_ROW).then_some((key, stats))
                })
                .collect();
            let mut insert = || -> rusqlite::Result<()> {
                let tx = db.transaction()?;
                {
                    let mut put = tx.prepare(
                        "INSERT INTO learned (key, stats) VALUES (?, ?) ON CONFLICT(key) DO NOTHING",
                    )?;
                    for (key, stats) in &batch {
                        put.execute(params![key, stats])?;
                    }
                }
                tx.execute(
                    "DELETE FROM learned WHERE sequence <= (
                        SELECT sequence FROM learned ORDER BY sequence DESC LIMIT 1 OFFSET ?
                    )",
                    [Self::MAX_RESULTS],
                )?;
                tx.commit()
            };
            // If unusually large summaries fill the page budget, free some pages
            // and let later searches refill the cache naturally.
            if matches!(insert(), Err(rusqlite::Error::SqliteFailure(error, _))
                if error.code == rusqlite::ErrorCode::DiskFull)
            {
                let _ = db.execute(
                    "DELETE FROM learned WHERE sequence IN (SELECT sequence FROM learned ORDER BY sequence LIMIT 512)",
                    [],
                );
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stored_summaries_survive_restart_without_crossing_filters_or_invalidating_new_stamps() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("test.db3");
        std::fs::write(&file, "original").unwrap();
        let key = |query| {
            SearchKey::new(
                &file,
                DatabaseStamp::read(&file).unwrap(),
                "exact",
                "position".into(),
                &query,
            )
        };
        let cache_path = dir.path().join("cache.db");
        {
            let mut cache = DiskSearchCache::open(&cache_path).unwrap();
            cache.insert(
                &key(GameQuery::default()),
                &SearchSummary {
                    openings: vec![PositionStats {
                        move_: "e4".into(),
                        white: 1,
                        draw: 0,
                        black: 0,
                    }],
                    ..Default::default()
                },
            );
        }
        let cache = DiskSearchCache::open(&cache_path).unwrap();
        let root = key(GameQuery::default());
        assert_eq!(cache.get(&root, false).unwrap().openings[0].white, 1);
        assert!(cache.get(&root, true).is_none());
        assert!(cache
            .get(
                &key(GameQuery {
                    player1: Some(2),
                    ..Default::default()
                }),
                false
            )
            .is_none());
        std::fs::write(&file, "modified database").unwrap();
        assert!(cache.get(&key(GameQuery::default()), false).is_none());
    }

    #[test]
    fn memory_evicts_the_least_recently_used_summary() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("test.db3");
        std::fs::write(&file, "").unwrap();
        let stamp = DatabaseStamp::read(&file).unwrap();
        let key = |id| {
            SearchKey::new(
                &file,
                stamp,
                "exact",
                "position".into(),
                &GameQuery {
                    player1: Some(id),
                    ..Default::default()
                },
            )
        };
        let mut cache = SearchCache::default();
        for id in 0..SearchCache::MAX_RESULTS as i32 {
            cache.insert(key(id), Arc::new(SearchSummary::default()));
        }
        assert!(cache.get(&key(0), false).is_some());
        cache.insert(
            key(SearchCache::MAX_RESULTS as i32),
            Arc::new(SearchSummary::default()),
        );
        assert!(cache.get(&key(0), false).is_some());
        assert!(cache.get(&key(1), false).is_none());
        assert_eq!(cache.results.len(), SearchCache::MAX_RESULTS);
    }

    #[test]
    fn verified_empty_build_positions_survive_restart_and_database_changes_invalidate_them() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("test.db3");
        let cache_path = dir.path().join("cached.sqlite");
        std::fs::write(&file, "old").unwrap();
        let key = || {
            SearchKey::new(
                &file,
                DatabaseStamp::read(&file).unwrap(),
                "exact",
                "position".into(),
                &GameQuery::default(),
            )
        };
        let before = key();
        let wait_for_result = |cache: &LearnedSearchCache| {
            let deadline = std::time::Instant::now() + Duration::from_secs(10);
            loop {
                if let Some(summary) = cache.get(&before) {
                    return summary;
                }
                assert!(
                    std::time::Instant::now() < deadline,
                    "The idle writer did not persist the result."
                );
                thread::sleep(Duration::from_millis(10));
            }
        };
        {
            let cache = LearnedSearchCache::new(cache_path.clone(), || {}).unwrap();
            cache.remember(before.clone(), Arc::new(SearchSummary::default()));
            assert!(wait_for_result(&cache).openings.is_empty());
        }
        let cache = LearnedSearchCache::new(cache_path.clone(), || {}).unwrap();
        assert!(wait_for_result(&cache).openings.is_empty());
        let writer = Connection::open(cache_path).unwrap();
        writer.execute_batch("BEGIN IMMEDIATE").unwrap();
        assert!(cache.get(&before).unwrap().openings.is_empty());
        writer.execute_batch("COMMIT").unwrap();
        std::fs::write(&file, "new database stamp").unwrap();
        assert!(cache.get(&key()).is_none());
    }
}
