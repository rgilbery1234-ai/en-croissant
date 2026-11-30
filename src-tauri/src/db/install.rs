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

fn invalid(message: &str) -> Error {
    io::Error::new(io::ErrorKind::InvalidData, message).into()
}

pub(super) fn check_header(path: &Path) -> Result<(), Error> {
    let mut header = [0; 16];
    File::open(path)?.read_exact(&mut header).map_err(|_| invalid("Incomplete database header."))?;
    if &header == b"SQLite format 3\0" {
        Ok(())
    } else if &header[8..12] == b"DUCK" {
        Err(invalid("This is a DuckDB database from En Croissant v0.16. Export it as PGN there, then import the PGN in Chessora."))
    } else {
        Err(invalid("The file is not a Chessora SQLite database."))
    }
}

fn validate_database(path: &Path) -> Result<(), Error> {
    check_header(path)?;
    let conn = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY)
        .map_err(|_| invalid("The SQLite file could not be opened."))?;
    let status: String = conn.query_row("PRAGMA quick_check(1)", [], |row| row.get(0))
        .map_err(|_| invalid("SQLite integrity check failed."))?;
    if status != "ok" {
        return Err(invalid("The SQLite database is corrupt or incomplete."));
    }
    for query in ["SELECT ID, Moves FROM Games LIMIT 1", "SELECT ID, Name FROM Players LIMIT 1",
        "SELECT ID, Name FROM Events LIMIT 1", "SELECT ID, Name FROM Sites LIMIT 1",
        "SELECT Name, Value FROM Info LIMIT 1"] {
        conn.prepare(query).map_err(|_| invalid("SQLite file uses an incompatible database schema."))?;
    }
    let populated: bool = conn.query_row("SELECT EXISTS(SELECT 1 FROM Games)", [], |row| row.get(0))
        .map_err(|_| invalid("Unable to read database games."))?;
    if !populated {
        return Err(invalid("No games were found in this database."));
    }
    Ok(())
}

fn unzip_payload(archive: &Path, dir: &Path) -> Result<PathBuf, Error> {
    let mut zip = zip::ZipArchive::new(File::open(archive)?)?;
    let mut match_index = None;
    for index in 0..zip.len() {
        let entry = zip.by_index(index)?;
        let lower = entry.name().to_ascii_lowercase();
        let ext = if lower.ends_with(".db3") { "db3" } else if lower.ends_with(".pgn") { "pgn" } else { continue };
        if entry.is_file() && match_index.replace((index, ext)).is_some() {
            return Err(invalid("The ZIP contains more than one database or PGN."));
        }
    }
    let (index, ext) = match_index.ok_or_else(|| invalid("The ZIP does not contain a SQLite database or PGN."))?;
    let output = dir.join(format!("archive.{ext}"));
    let mut entry = zip.by_index(index)?;
    if entry.size() > LIMIT || io::copy(&mut entry.by_ref().take(LIMIT + 1), &mut File::create(&output)?)? > LIMIT {
        return Err(invalid("The extracted file exceeds the 4 GiB limit."));
    }
    Ok(output)
}

#[tauri::command]
#[specta::specta]
pub async fn install_reference_database(
    id: String,
    source: String,
    remote: bool,
    destination: PathBuf,
    title: String,
    app: tauri::AppHandle,
    state: tauri::State<'_, AppState>,
) -> Result<(), Error> {
    let result = async {
        if destination.exists() {
            return Err(invalid("A file with that name already exists. Choose a different name."));
        }
        let parent = destination.parent().ok_or_else(|| invalid("Invalid database destination."))?;
        let temp = tempfile::Builder::new().prefix(".chessora-import-").tempdir_in(parent)?;
        let input_name = if remote {
            let url = reqwest::Url::parse(&source).map_err(|_| invalid("Invalid database URL."))?;
            if url.scheme() != "https" { return Err(invalid("Database downloads require HTTPS.")); }
            url.path_segments().and_then(Iterator::last).unwrap_or_default().to_owned()
        } else {
            Path::new(&source).file_name().and_then(|name| name.to_str()).unwrap_or_default().to_owned()
        }.to_ascii_lowercase();
        if input_name.ends_with(".duckdb") {
            return Err(invalid("This catalog item uses DuckDB. Export its games as PGN in En Croissant v0.16 before importing them into Chessora."));
        }
        let extension = ["pgn.zst", "pgn.bz2", "pgn", "zip", "db3", "sqlite", "sqlite3"]
            .into_iter().find(|ext| input_name.ends_with(&format!(".{ext}")))
            .ok_or_else(|| invalid("Unsupported database or archive format."))?;
        let mut input = temp.path().join(format!("download.{extension}"));
        if remote {
            let response = reqwest::Client::new().get(&source).send().await?.error_for_status()?;
            if response.url().scheme() != "https" { return Err(invalid("Database download redirected away from HTTPS.")); }
            let expected = response.content_length();
            if expected.is_some_and(|size| size > LIMIT) { return Err(invalid("The download exceeds the 4 GiB limit.")); }
            let mut output = tokio::fs::File::create(&input).await?;
            let mut stream = response.bytes_stream();
            let mut written = 0;
            let mut last_percent = 0;
            while let Some(chunk) = stream.next().await {
                let chunk = chunk?;
                written += chunk.len() as u64;
                if written > LIMIT { return Err(invalid("The download exceeds the 4 GiB limit.")); }
                output.write_all(&chunk).await?;
                if let Some(total) = expected.filter(|&n| n > 0) {
                    let percent = (written * 95 / total) as u32;
                    if percent > last_percent {
                        update_progress(&state.progress_state, &app, id.clone(), percent.min(95) as f32, false)?;
                        last_percent = percent;
                    }
                }
            }
            output.sync_all().await?;
            if written == 0 || expected.is_some_and(|size| written != size) {
                return Err(invalid("The database download was incomplete."));
            }
        } else {
            tokio::fs::copy(&source, &input).await?;
        }
        if extension == "zip" {
            input = unzip_payload(&input, temp.path())?;
        }
        if input.file_name().and_then(|name| name.to_str()).is_some_and(|name| name.contains(".pgn")) {
            let output = temp.path().join("converted.db3");
            let converted = convert_pgn(vec![input], output.clone(), None, app.clone(), title, None, state.clone()).await;
            // Release SQLite handles before publishing the file on Windows.
            state.connection_pool.remove(output.to_string_lossy().as_ref());
            converted?;
            input = output;
        }
        validate_database(&input)?;
        // Publish only validated bytes. Hard linking on the same volume atomically refuses to overwrite an existing file.
        fs::hard_link(input, destination)?;
        Ok(())
    }.await;
    if result.is_ok() { let _ = update_progress(&state.progress_state, &app, id, 100.0, true); }
    result
}
