use std::{fs, io::Write, time::Instant};

use shakmaty::san::San;

use super::{
    bloom::{mix, Design},
    *,
};
use crate::db::encoding::encode_move;

fn position(fen: &str) -> Chess {
    let setup = Fen::from_ascii(fen.as_bytes()).unwrap().into_setup();
    let mode = CastlingMode::detect(&setup);
    Chess::from_setup(setup, mode).unwrap()
}

fn add(db: &Connection, fen: Option<&str>, line: &str) -> Vec<Chess> {
    let mut board = fen.map_or_else(Chess::default, position);
    let mut boards = vec![board.clone()];
    let mut bytes = Vec::new();
    for san in line.split_whitespace() {
        let next = san.parse::<San>().unwrap().to_move(&board).unwrap();
        bytes.push(encode_move(&next, &board).unwrap());
        board.play_unchecked(&next);
        boards.push(board.clone());
    }
    db.execute(
        "INSERT INTO Games (Moves, FEN, PlyCount) VALUES (?,?,?)",
        params![bytes, fen, boards.len() - 1],
    )
    .unwrap();
    boards
}

fn fixture(file: &Path) -> Connection {
    let db = Connection::open(file).unwrap();
    db.execute_batch("CREATE TABLE Games (ID INTEGER PRIMARY KEY, Moves BLOB NOT NULL, FEN TEXT, PlyCount INTEGER NOT NULL);").unwrap();
    db
}

fn proof(file: &Path, chess: &Chess) -> io::Result<bool> {
    absent(file, DatabaseStamp::read(file)?, chess)
}

#[test]
fn novelty_uses_all_mainline_positions_with_normalized_identity() {
    let temporary = tempfile::tempdir().unwrap();
    let file = temporary.path().join("repertoire.db3");
    let db = fixture(&file);
    let first = add(&db, None, "Nf3 d5 g3 Nf6");
    let second = add(&db, None, "g3 Nf6 Nf3 d5");
    assert_eq!(key(first.last().unwrap()), key(second.last().unwrap()));
    let deep = add(&db, None, &("Nf3 Nf6 Ng1 Ng8 ".repeat(20) + "e4 d5 e5 f5"));
    let custom = add(&db, Some("4k3/8/8/8/8/8/4P3/4K3 w - - 0 1"), "e4 Kf7 e5");
    let hash = |board: &Chess| key_hash(&key(board));
    let terminal = deep.last().unwrap();
    assert!(terminal.legal_ep_square().is_some());
    let mut altered = terminal.clone().into_setup(shakmaty::EnPassantMode::Legal);
    altered.halfmoves += 73;
    altered.fullmoves = std::num::NonZeroU32::new(122).unwrap();
    let later = Chess::from_setup(altered.clone(), CastlingMode::Standard).unwrap();
    assert_eq!(hash(terminal), hash(&later));
    altered.ep_square = None;
    let without_ep = Chess::from_setup(altered, CastlingMode::Standard).unwrap();
    assert_ne!(hash(terminal), hash(&without_ep));
    let result = build(&file, 6, |_| Ok(())).unwrap();
    assert_eq!(result.processed, 4);
    assert_eq!(
        result.positions,
        (first.len() + second.len() + deep.len() + custom.len()) as u64
    );
    assert!(proof(&file, &without_ep).unwrap());
    assert!(!proof(&file, &later).unwrap());
    for chess in first.iter().chain(&second).chain(&deep).chain(&custom) {
        assert!(
            !proof(&file, chess).unwrap(),
            "inserted position was reported absent"
        );
    }
    assert_ne!(
        hash(&Chess::default()),
        hash(&position(
            "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w - - 0 1"
        ))
    );
    let novel = position("4k3/8/8/8/8/8/3P4/4K3 w - - 0 1");
    assert!(proof(&file, &novel).unwrap());

    add(&db, Some("4k3/8/8/8/8/8/3P4/4K3 w - - 0 1"), "d4");
    assert!(!proof(&file, &novel).unwrap());
    assert_eq!(build(&file, 6, |_| Ok(())).unwrap().processed, 5);
    assert!(!proof(&file, &novel).unwrap());
}

#[test]
fn novelty_resumes_only_durable_chunks_and_rejects_corruption() {
    let temporary = tempfile::tempdir().unwrap();
    let file = temporary.path().join("reference.db3");
    let db = fixture(&file);
    add(&db, None, "d4 d5 c4");
    add(&db, None, "e4 c5 Nf3");
    add(&db, None, "g3 g6 Bg2");
    let novel = position("4k3/8/8/8/8/8/3P4/4K3 w - - 0 1");
    let paused = build(&file, 4, |progress| {
        if progress.bytes > store::DATA_START {
            return Err(io::ErrorKind::Interrupted.into());
        }
        Ok(())
    });
    assert_eq!(paused.unwrap_err().kind(), io::ErrorKind::Interrupted);
    assert!(!proof(&file, &novel).unwrap());
    let stamp = SourceStamp::read(&file, DatabaseStamp::read(&file).unwrap()).unwrap();
    assert_eq!(store::partial(&file, &stamp).unwrap().unwrap().processed, 1);
    assert_eq!(build(&file, 4, |_| Ok(())).unwrap().processed, 3);
    assert!(proof(&file, &novel).unwrap());
    assert!(store::partial(&file, &stamp).unwrap().is_none());

    let ready = store::ready_path(&file);
    let stamp = fs::metadata(&ready).unwrap().modified().unwrap();
    let mut damaged = fs::OpenOptions::new().write(true).open(&ready).unwrap();
    damaged
        .seek(SeekFrom::Start(store::DATA_START + PAGE_BYTES as u64 - 4))
        .unwrap();
    damaged.write_all(&[0; 4]).unwrap();
    assert!(proof(&file, &novel).is_err());
    damaged.set_modified(stamp).unwrap();
    drop(damaged);
    // Even a damaged page with the original modification time cannot prove absence.
    assert!(proof(&file, &novel).is_err());
    fs::OpenOptions::new()
        .write(true)
        .open(&ready)
        .unwrap()
        .set_len(store::DATA_START)
        .unwrap();
    assert!(proof(&file, &novel).is_err());
}

#[test]
fn malformed_game_cannot_produce_a_complete_filter() {
    let temporary = tempfile::tempdir().unwrap();
    let file = temporary.path().join("damaged.db3");
    let db = fixture(&file);
    db.execute(
        "INSERT INTO Games (Moves, PlyCount) VALUES (?,1)",
        [&[240u8][..]],
    )
    .unwrap();
    assert!(build(&file, 4, |_| Ok(())).is_err());
    assert!(!store::ready_path(&file).exists());
    store::discard(&file).unwrap();
    assert!(!file.with_file_name("damaged.db3.novelty.partial").exists());
}

#[test]
#[ignore = "Replay a specified reference database to compare Bloom layouts"]
fn measure_novelty_designs() {
    let path = std::env::var("CHESSORA_NOVELTY_BENCH_DB").unwrap();
    let out = std::env::var("CHESSORA_NOVELTY_BENCH_REPORT").unwrap();
    let db = source(Path::new(&path)).unwrap();
    let (total, observations) = counts(&db).unwrap();
    let chunks = observations.div_ceil(CHUNK_POSITIONS as u64).max(1) as u32;
    let mut replay = Replay::new(&db, Cursor::default(), CHUNK_POSITIONS, observations).unwrap();
    let mut probes: Vec<_> = (0..1_000_000)
        .map(|i| mix(0x3a41_72a8_0000_0000 + i))
        .collect();
    probes.sort_unstable();
    let probe_count = probes.len();
    let mut present = vec![false; probe_count];
    let mut variants: Vec<_> = [false, true]
        .into_iter()
        .flat_map(|blocked| {
            [10_000, 1_000, 100].map(move |false_positive_ppm| {
                (
                    Design {
                        blocked,
                        false_positive_ppm,
                    },
                    vec![false; probe_count],
                    store::DATA_START,
                    0.0,
                    0.0,
                )
            })
        })
        .collect();
    let (mut chunk, mut processed, mut count, mut unique) = (0, 0, 0, 0);
    let mut replay_ms = 0.0;
    let mut started = Instant::now();
    while let Some((cursor, keys)) = replay.next(|_| Ok(())).unwrap() {
        replay_ms += started.elapsed().as_secs_f64() * 1000.0;
        processed = cursor.processed;
        count = cursor.positions;
        unique += keys.len();
        // Keep these probes provably absent, even if a sampled 64-bit value is
        // actually present. Both sorted sequences are streamed once per chunk.
        let mut i = 0;
        for &key in keys {
            while i < probes.len() && probes[i] < key {
                i += 1;
            }
            if i == probes.len() {
                break;
            }
            if probes[i] == key {
                present[i] = true;
            }
        }
        for (design, hits, bytes, build_ms, probe_ms) in &mut variants {
            let segment = design.segment(keys.len(), chunks, chunk);
            let begin = Instant::now();
            let data = segment.fill(*design, keys, || Ok(())).unwrap();
            *build_ms += begin.elapsed().as_secs_f64() * 1000.0;
            *bytes += segment.bytes();
            let begin = Instant::now();
            assert!(keys
                .iter()
                .step_by(101)
                .all(|&hash| segment.lookup_memory(*design, hash, &data)));
            for (hit, &probe) in hits.iter_mut().zip(&probes) {
                *hit |= segment.lookup_memory(*design, probe, &data);
            }
            *probe_ms += begin.elapsed().as_secs_f64() * 1000.0;
        }
        chunk += 1;
        println!("Bloom calibration processed {processed}/{total} games in {chunk} chunks");
        started = Instant::now();
    }
    assert_eq!(processed, total);
    let negatives = present.iter().filter(|&&value| !value).count();
    let results: Vec<_> = variants.into_iter().map(|(design, hits, bytes, build_ms, probe_ms)| {
        let false_positives = hits.iter().zip(&present).filter(|(&hit, &real)| hit && !real).count();
        serde_json::json!({ "blocked": design.blocked, "target_ppm": design.false_positive_ppm,
            "bytes": bytes, "encoding_ms": build_ms, "probe_ms": probe_ms, "false_positives": false_positives,
            "measured_ppm": false_positives as f64 * 1_000_000.0 / negatives as f64 })
    }).collect();
    let report = serde_json::json!({ "games": total, "positions": count, "chunks": chunk, "segment_unique_sum": unique,
        "negative_probes": negatives, "replay_sort_ms": replay_ms, "variants": results });
    fs::write(out, serde_json::to_vec_pretty(&report).unwrap()).unwrap();
    println!("{report}");
}
