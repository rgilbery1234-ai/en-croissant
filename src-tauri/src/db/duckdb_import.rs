// Reads En Croissant v0.16 databases with the pinned DuckDB and Aix tools.
// Annotation placement is adapted from En Croissant's db/annotations.rs (GPL-3.0).
use std::{
    collections::BTreeMap,
    fs::File,
    io::{self, BufRead, BufReader, Write},
    path::Path,
    process::{Command, Stdio},
};

use serde::Deserialize;
use tauri::{path::BaseDirectory, Manager};

use crate::error::Error;

#[derive(Deserialize)]
struct Game {
    tags: BTreeMap<String, Option<String>>,
    moves: String,
    annotations: Option<String>,
}

#[derive(Deserialize)]
struct Annotations {
    events: BTreeMap<usize, Vec<Annotation>>,
}

#[derive(Deserialize)]
#[serde(tag = "type", content = "value")]
enum Annotation {
    Comment(String),
    Nag(u8),
}

fn write_game<W: Write>(out: &mut W, game: Game) -> io::Result<()> {
    let result = game
        .tags
        .get("Result")
        .and_then(Option::as_deref)
        .unwrap_or("*");
    for (name, value) in &game.tags {
        if let Some(value) = value {
            let escaped = value
                .replace('\\', "\\\\")
                .replace('"', "\\\"")
                .replace(['\n', '\r'], " ");
            writeln!(out, "[{name} \"{escaped}\"]")?;
        }
    }
    writeln!(out)?;
    if let Some(hex) = game.annotations {
        let bytes = hex
            .as_bytes()
            .chunks(2)
            .map(|chunk| {
                std::str::from_utf8(chunk)
                    .ok()
                    .filter(|s| s.len() == 2)
                    .and_then(|s| u8::from_str_radix(s, 16).ok())
                    .ok_or_else(|| {
                        io::Error::new(io::ErrorKind::InvalidData, "Invalid DuckDB annotations")
                    })
            })
            .collect::<io::Result<Vec<_>>>()?;
        let data = zstd::stream::read::Decoder::new(bytes.as_slice())?;
        let annotations: Annotations = serde_json::from_reader(data)?;
        let mut anchors = annotations.events;
        let mut event = 0;
        let mut append = |out: &mut W, event| -> io::Result<()> {
            for annotation in anchors.remove(&event).into_iter().flatten() {
                match annotation {
                    Annotation::Comment(text) => write!(out, "{{{}}} ", text.replace('}', "]"))?,
                    Annotation::Nag(nag) => write!(out, "${nag} ")?,
                }
            }
            Ok(())
        };
        append(out, 0)?;
        let separated = game.moves.replace('(', " ( ").replace(')', " ) ");
        for token in separated.split_whitespace() {
            write!(out, "{token} ")?;
            if !token.ends_with('.') {
                event += 1;
                append(out, event)?;
            }
        }
        if !anchors.is_empty() {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "Invalid DuckDB annotation anchors",
            ));
        }
    } else {
        write!(out, "{} ", game.moves)?;
    }
    writeln!(out, "{result}\n")
}

const EXPORT: &str = r#"
SELECT to_json(struct_pack(
  tags := struct_pack(
    Event := coalesce(event, '?'), Site := coalesce(site, '?'),
    Date := coalesce(strftime(utc_timestamp, '%Y.%m.%d'), '????.??.??'),
    Round := coalesce("round", '?'), White := coalesce("white", '?'),
    Black := coalesce("black", '?'), Result := coalesce(result, '*'),
    UTCTime := strftime(utc_timestamp, '%H:%M:%S'),
    WhiteElo := CAST(white_rating AS VARCHAR), BlackElo := CAST(black_rating AS VARCHAR),
    WhiteTitle := white_title, BlackTitle := black_title, TimeControl := time_control,
    FEN := fen, SetUp := CASE WHEN fen IS NOT NULL THEN '1' END
  ),
  moves := CASE WHEN fen IS NULL THEN to_pgn(movedata) ELSE to_pgn(movedata, fen) END,
  annotations := hex(annotations)
)) FROM games
"#;

pub(super) fn export_pgn(
    input: &Path,
    output: &Path,
    app: &tauri::AppHandle,
) -> Result<usize, Error> {
    let tools = app
        .path()
        .resolve("database-tools", BaseDirectory::Resource)?;
    let exe = tools.join(if cfg!(windows) {
        "duckdb.exe"
    } else {
        "duckdb"
    });
    let extension = tools.join("aixchess.duckdb_extension");
    if !exe.is_file() || !extension.is_file() {
        return Err(io::Error::new(
            io::ErrorKind::NotFound,
            "This build is missing the DuckDB import tools.",
        )
        .into());
    }
    let diagnostics = output.with_extension("log");
    let init = if cfg!(windows) { "NUL" } else { "/dev/null" };
    let setup = format!(
        "SET autoinstall_known_extensions=false; SET autoload_known_extensions=false; \
        SET threads=2; SET memory_limit='256MB'; LOAD '{}'; SET enable_external_access=false;",
        extension.to_string_lossy().replace('\'', "''")
    );
    let query =
        |sql: &str, consume: &mut dyn FnMut(String) -> Result<(), Error>| -> Result<(), Error> {
            let mut command = Command::new(&exe);
            #[cfg(windows)]
            {
                use std::os::windows::process::CommandExt;
                command.creation_flags(0x08000000);
            }
            let mut child = command
                .args([
                    "-init",
                    init,
                    "-no-stdin",
                    "-no-agent",
                    "-batch",
                    "-list",
                    "-noheader",
                    "-bail",
                    "-unsigned",
                    "-readonly",
                ])
                .arg(input)
                .args(["-cmd", &setup, "-c", sql])
                .stdin(Stdio::null())
                .stdout(Stdio::piped())
                .stderr(File::create(&diagnostics)?)
                .spawn()?;
            let stdout = child.stdout.take().expect("child stdout was piped");
            let read = BufReader::new(stdout)
                .lines()
                .try_for_each(|line| consume(line?));
            if read.is_err() {
                let _ = child.kill();
            }
            if !child.wait()?.success() && read.is_ok() {
                let mut message = String::new();
                use std::io::Read;
                File::open(&diagnostics)?
                    .take(4096)
                    .read_to_string(&mut message)?;
                return Err(super::install::invalid(&format!(
                    "Could not read the En Croissant DuckDB database: {message}"
                )));
            }
            read
        };

    // Reopen between groups to release native allocations and keep the CLI result bounded.
    const BATCH: i64 = 250_000;
    let mut batches = Vec::new();
    query(
        &format!("SELECT DISTINCT floor(id::BIGINT / {BATCH})::BIGINT FROM games ORDER BY 1"),
        &mut |line| {
            let batch = line.parse::<i64>().map_err(io::Error::other)?;
            batches.push(batch);
            Ok(())
        },
    )?;

    let mut writer = zstd::stream::write::Encoder::new(File::create(output)?, 1)?;
    let mut count = 0;
    for batch in batches {
        let start = batch * BATCH;
        let end = start + BATCH;
        query(
            &format!("{EXPORT} WHERE id >= {start} AND id < {end}"),
            &mut |line| {
                let game = serde_json::from_str(&line).map_err(io::Error::from)?;
                write_game(&mut writer, game)?;
                count += 1;
                Ok(())
            },
        )?;
    }
    writer.finish()?;
    Ok(count)
}
