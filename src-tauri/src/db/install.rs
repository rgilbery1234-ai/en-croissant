use super::convert_pgn;
use crate::{error::Error, progress::update_progress, AppState};
use futures_util::StreamExt;
use rusqlite::{Connection, OpenFlags};
use std::{
    fs::{self, File},
    io::{self, Read},
    path::{Path, PathBuf},
};
use tokio::io::AsyncWriteExt;

const LIMIT: u64 = 4 * 1024 * 1024 * 1024;

pub(super) fn invalid(message: &str) -> Error {
    io::Error::new(io::ErrorKind::InvalidData, message).into()
}

#[derive(PartialEq)]
enum DatabaseFormat {
    Sqlite,
    DuckDb,
}

fn database_format(path: &Path) -> Result<DatabaseFormat, Error> {
    let mut header = [0; 16];
    File::open(path)?
        .read_exact(&mut header)
        .map_err(|_| invalid("Incomplete database header."))?;
    if &header == b"SQLite format 3\0" {
        Ok(DatabaseFormat::Sqlite)
    } else if &header[8..12] == b"DUCK" {
        Ok(DatabaseFormat::DuckDb)
    } else {
        Err(invalid("The file is not a Chessora SQLite database."))
    }
}

pub(super) fn check_header(path: &Path) -> Result<(), Error> {
    if database_format(path)? == DatabaseFormat::DuckDb {
        return Err(invalid(
            "Use Databases → Add to import this DuckDB database.",
        ));
    }
    Ok(())
}

fn validate_database(path: &Path) -> Result<i64, Error> {
    check_header(path)?;
    let conn = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY)
        .map_err(|_| invalid("The SQLite file could not be opened."))?;
    let status: String = conn
        .query_row("PRAGMA quick_check(1)", [], |row| row.get(0))
        .map_err(|_| invalid("SQLite integrity check failed."))?;
    if status != "ok" {
        return Err(invalid("The SQLite database is corrupt or incomplete."));
    }
    for query in ["SELECT ID, EventID, SiteID, Date, UTCTime, Round, WhiteID, WhiteElo, BlackID, BlackElo, WhiteMaterial, BlackMaterial, Result, TimeControl, ECO, PlyCount, FEN, Moves, PawnHome FROM Games LIMIT 1", "SELECT ID, Name, Elo FROM Players LIMIT 1",
        "SELECT ID, Name FROM Events LIMIT 1", "SELECT ID, Name FROM Sites LIMIT 1",
        "SELECT Name, Value FROM Info LIMIT 1"] {
        conn.prepare(query).map_err(|_| invalid("SQLite file uses an incompatible database schema."))?;
    }
    let count: i64 = conn
        .query_row("SELECT COUNT(*) FROM Games", [], |row| row.get(0))
        .map_err(|_| invalid("Unable to read database games."))?;
    if count == 0 {
        return Err(invalid("No games were found in this database."));
    }
    Ok(count)
}

fn unzip_payload(archive: &Path, dir: &Path) -> Result<PathBuf, Error> {
    let mut zip = zip::ZipArchive::new(File::open(archive)?)?;
    let mut match_index = None;
    for index in 0..zip.len() {
        let entry = zip.by_index(index)?;
        let lower = entry.name().to_ascii_lowercase();
        let Some(ext) = [
            "db3", "sqlite", "sqlite3", "duckdb", "pgn", "pgn.zst", "pgn.bz2",
        ]
        .into_iter()
        .find(|ext| lower.ends_with(&format!(".{ext}"))) else {
            continue;
        };
        if entry.is_file() && match_index.replace((index, ext)).is_some() {
            return Err(invalid("The ZIP contains more than one database or PGN."));
        }
    }
    let (index, ext) = match_index
        .ok_or_else(|| invalid("The ZIP does not contain a supported database or PGN."))?;
    let output = dir.join(format!("archive.{ext}"));
    let mut entry = zip.by_index(index)?;
    if entry.size() > LIMIT
        || io::copy(
            &mut entry.by_ref().take(LIMIT + 1),
            &mut File::create(&output)?,
        )? > LIMIT
    {
        return Err(invalid("The extracted file exceeds the 4 GiB limit."));
    }
    Ok(output)
}

fn is_pgn_path(path: &Path) -> bool {
    path.file_name()
        .and_then(|name| name.to_str())
        .is_some_and(|name| {
            let name = name.to_ascii_lowercase();
            [".pgn", ".pgn.zst", ".pgn.bz2"]
                .iter()
                .any(|suffix| name.ends_with(suffix))
        })
}

#[tauri::command]
#[specta::specta]
pub async fn install_reference_database(
    id: String,
    source: String,
    extra_sources: Option<Vec<String>>,
    description: Option<String>,
    remote: bool,
    destination: PathBuf,
    title: String,
    app: tauri::AppHandle,
    state: tauri::State<'_, AppState>,
) -> Result<(), Error> {
    let result = async {
        if destination.exists() {
            return Err(invalid(
                "A file with that name already exists. Choose a different name.",
            ));
        }
        let extra_sources = extra_sources.unwrap_or_default();
        if !extra_sources.is_empty()
            && (remote
                || !is_pgn_path(Path::new(&source))
                || extra_sources
                    .iter()
                    .any(|source| !is_pgn_path(Path::new(source))))
        {
            return Err(invalid(
                "Select only PGN files when importing more than one file.",
            ));
        }
        let parent = destination
            .parent()
            .ok_or_else(|| invalid("Invalid database destination."))?;
        let temp = tempfile::Builder::new()
            .prefix(".chessora-import-")
            .tempdir_in(parent)?;
        let input_name = if remote {
            let url = reqwest::Url::parse(&source).map_err(|_| invalid("Invalid database URL."))?;
            if url.scheme() != "https" {
                return Err(invalid("Database downloads require HTTPS."));
            }
            url.path_segments()
                .and_then(Iterator::last)
                .unwrap_or_default()
                .to_owned()
        } else {
            Path::new(&source)
                .file_name()
                .and_then(|name| name.to_str())
                .unwrap_or_default()
                .to_owned()
        }
        .to_ascii_lowercase();
        let extension = [
            "pgn.zst", "pgn.bz2", "pgn", "zip", "db3", "sqlite", "sqlite3", "duckdb",
        ]
        .into_iter()
        .find(|ext| input_name.ends_with(&format!(".{ext}")))
        .ok_or_else(|| invalid("Unsupported database or archive format."))?;
        let mut input = temp.path().join(format!("download.{extension}"));
        if remote {
            let response = reqwest::Client::builder()
                .https_only(true)
                .build()?
                .get(&source)
                .send()
                .await?
                .error_for_status()?;
            if response.url().scheme() != "https" {
                return Err(invalid("Database download redirected away from HTTPS."));
            }
            let expected = response.content_length();
            if expected.is_some_and(|size| size > LIMIT) {
                return Err(invalid("The download exceeds the 4 GiB limit."));
            }
            let mut output = tokio::fs::File::create(&input).await?;
            let mut stream = response.bytes_stream();
            let mut written = 0;
            let mut last_percent = 0;
            while let Some(chunk) = stream.next().await {
                let chunk = chunk?;
                written += chunk.len() as u64;
                if written > LIMIT {
                    return Err(invalid("The download exceeds the 4 GiB limit."));
                }
                output.write_all(&chunk).await?;
                if let Some(total) = expected.filter(|&n| n > 0) {
                    let percent = (written * 95 / total) as u32;
                    if percent > last_percent {
                        update_progress(
                            &state.progress_state,
                            &app,
                            id.clone(),
                            percent.min(95) as f32,
                            false,
                        )?;
                        last_percent = percent;
                    }
                }
            }
            output.sync_all().await?;
            if written == 0 || expected.is_some_and(|size| written != size) {
                return Err(invalid("The database download was incomplete."));
            }
        } else {
            let original = Path::new(&source);
            if original.metadata()?.len() > LIMIT {
                return Err(invalid("The file exceeds the 4 GiB limit."));
            }
            if matches!(extension, "db3" | "sqlite" | "sqlite3" | "duckdb") {
                let wal = std::ffi::OsString::from(format!("{source}-wal"));
                if fs::metadata(wal).is_ok_and(|metadata| metadata.len() > 0) {
                    return Err(invalid(
                        "Close the source database and retry to include its latest changes.",
                    ));
                }
            }
            tokio::fs::copy(&source, &input).await?;
        }
        if extension == "zip" {
            input = unzip_payload(&input, temp.path())?;
        }
        let mut expected_games = None;
        if !is_pgn_path(&input) && database_format(&input)? == DatabaseFormat::DuckDb {
            update_progress(&state.progress_state, &app, id.clone(), 100.0, false)?;
            let exported = temp.path().join("duckdb.pgn.zst");
            let pgn = exported.clone();
            let handle = app.clone();
            let count = tauri::async_runtime::spawn_blocking(move || {
                super::duckdb_import::export_pgn(&input, &pgn, &handle)
            })
            .await
            .map_err(io::Error::other)??;
            expected_games = Some(count as i64);
            input = exported;
        }
        if is_pgn_path(&input) {
            let output = temp.path().join("converted.db3");
            let mut paths = vec![input];
            paths.extend(extra_sources.into_iter().map(PathBuf::from));
            let converted = convert_pgn(
                paths,
                output.clone(),
                None,
                app.clone(),
                title,
                description,
                state.clone(),
            )
            .await;
            // Release SQLite handles before publishing the file on Windows.
            state
                .connection_pool
                .remove(output.to_string_lossy().as_ref());
            converted?;
            input = output;
        }
        let count = validate_database(&input)?;
        if let Some(expected) = expected_games {
            if count != expected {
                return Err(invalid(&format!(
                    "Imported {count} of {expected} DuckDB games. The database was not registered."
                )));
            }
        }
        // Publish only validated bytes. Hard linking on the same volume atomically refuses to overwrite an existing file.
        fs::hard_link(input, destination)?;
        Ok(())
    }
    .await;
    if result.is_ok() {
        let _ = update_progress(&state.progress_state, &app, id, 100.0, true);
    }
    result
}
