use std::path::Path;

use rusqlite::{params, Connection};
use shakmaty::{fen::Fen, san::San, CastlingMode, Chess, Position};

use super::{
    build, lookup, position, status, store, Outcome, Phase, CHECKPOINT_GAMES, DEFAULT_CAPACITY,
    READ_GAMES,
};
use crate::db::{
    encoding::{encode_comment, encode_move, VARIATION_END_MARKER, VARIATION_START_MARKER},
    get_material_count, get_pawn_home,
    search_index::DatabaseStamp,
};

fn chess(fen: &str) -> Chess {
    fen.parse::<Fen>()
        .unwrap()
        .into_position(CastlingMode::Standard)
        .unwrap()
}

fn add_game(db: &Connection, fen: Option<&str>, line: &str, result: &str) {
    let mut board = fen.map_or_else(Chess::default, chess);
    let mut bytes = Vec::new();
    for (i, san) in line.split_whitespace().enumerate() {
        let next = san.parse::<San>().unwrap().to_move(&board).unwrap();
        bytes.push(encode_move(&next, &board).unwrap());
        if i == 0 {
            bytes.push(VARIATION_START_MARKER);
            bytes.push(0);
            encode_comment("not part of the main line", &mut bytes);
            bytes.push(VARIATION_END_MARKER);
        }
        board.play_unchecked(&next);
    }
    let material = get_material_count(board.board());
    db.execute(
        "INSERT INTO Games (Moves, FEN, Result, PawnHome, WhiteMaterial, BlackMaterial) VALUES (?, ?, ?, ?, ?, ?)",
        params![bytes, fen, result, get_pawn_home(board.board()), material.white, material.black],
    ).unwrap();
}

fn new_db(file: &Path) -> Connection {
    let db = Connection::open(file).unwrap();
    db.execute_batch(
        "CREATE TABLE Games (ID INTEGER PRIMARY KEY, Moves BLOB, FEN TEXT, Result TEXT,
          PawnHome INTEGER, WhiteMaterial INTEGER, BlackMaterial INTEGER);",
    )
    .unwrap();
    db
}

fn counts(file: &Path, board: &Chess, outcome: Outcome) -> Option<Vec<(String, i32, i32, i32)>> {
    let mut rows: Vec<_> = lookup(file, DatabaseStamp::read(file).unwrap(), board, outcome)
        .unwrap()?
        .into_iter()
        .map(|row| (row.move_, row.white, row.draw, row.black))
        .collect();
    rows.sort_unstable();
    Some(rows)
}

#[test]
fn counts_first_matches_across_depths_and_preserves_terminal_games_and_filters() {
    let directory = tempfile::tempdir().unwrap();
    let file = directory.path().join("games.db3");
    let db = new_db(&file);
    add_game(&db, None, "e4 e5", "1-0");
    add_game(
        &db,
        None,
        &format!("{}e4 c5", "Nf3 Nf6 Ng1 Ng8 ".repeat(6)),
        "0-1",
    );
    let e4 = "rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 3 7";
    add_game(&db, Some(e4), "", "1/2-1/2");
    add_game(&db, Some(e4), "", "*");
    drop(db);

    for depth in [20, 30, 40, 60] {
        build(&file, depth, DEFAULT_CAPACITY, |_| Ok(())).unwrap();
        let expected = vec![
            ("*".into(), 0, 2, 0),
            ("c5".into(), 0, 0, 1),
            ("e5".into(), 1, 0, 0),
        ];
        assert_eq!(counts(&file, &chess(e4), Outcome::All).unwrap(), expected);
        assert_eq!(
            counts(&file, &chess(e4), Outcome::Draw).unwrap(),
            vec![("*".into(), 0, 1, 0)]
        );
        assert_eq!(
            counts(&file, &chess(e4), Outcome::White).unwrap(),
            vec![("e5".into(), 1, 0, 0)]
        );
        assert_eq!(
            counts(&file, &chess(e4), Outcome::Black).unwrap(),
            vec![("c5".into(), 0, 0, 1)]
        );
        assert_eq!(
            counts(&file, &Chess::default(), Outcome::All).unwrap(),
            vec![("Nf3".into(), 0, 0, 1), ("e4".into(), 1, 0, 0)],
        );
    }
    assert!(counts(&file, &chess("4k3/8/8/8/8/8/8/4K3 w - - 0 1"), Outcome::All).is_none());
}

#[test]
fn normalized_key_and_packed_moves_respect_legal_state() {
    let with_ep = chess("rnbqkbnr/ppp1pppp/8/3pP3/8/8/PPPP1PPP/RNBQKBNR w KQkq d6 0 3");
    let without_ep = chess("rnbqkbnr/ppp1pppp/8/3pP3/8/8/PPPP1PPP/RNBQKBNR w KQkq - 5 8");
    let reversible = chess("rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq e3 0 1");
    let without_irrelevant_ep = chess("rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 8 8");
    let castle = chess("r3k2r/8/8/8/8/8/8/R3K2R w KQkq - 0 1");
    let castle_less = chess("r3k2r/8/8/8/8/8/8/R3K2R w Qkq - 0 1");
    assert_ne!(position::key(&with_ep), position::key(&without_ep));
    assert_eq!(
        position::key(&reversible),
        position::key(&without_irrelevant_ep)
    );
    assert_ne!(position::key(&castle), position::key(&castle_less));
    for board in [with_ep, castle, chess("4k3/P7/8/8/8/8/8/4K3 w - - 0 1")] {
        for next in board.legal_moves() {
            let san = shakmaty::san::SanPlus::from_move(board.clone(), &next).to_string();
            assert_eq!(
                position::san(position::pack(Some(&next)), &board),
                Some(san)
            );
        }
    }
}

#[test]
fn expanded_tiers_preserve_ready_counts_until_the_replacement_is_verified() {
    let directory = tempfile::tempdir().unwrap();
    let file = directory.path().join("games.db3");
    let db = new_db(&file);
    add_game(&db, None, "e4 e5 Nf3 Nc6", "1-0");
    add_game(&db, None, "d4 d5 c4 e6", "0-1");
    add_game(&db, None, "e4 c5 Nf3 d6", "1/2-1/2");
    drop(db);

    let initial = build(&file, 60, DEFAULT_CAPACITY, |_| Ok(())).unwrap();
    let expected = counts(&file, &Chess::default(), Outcome::All);
    let before = std::fs::read(store::ready_path(&file)).unwrap();
    let stopped = build(&file, 60, 5_000_000, |p| {
        if p.phase == Phase::Counting {
            return Err(std::io::ErrorKind::Interrupted.into());
        }
        Ok(())
    });
    assert_eq!(stopped.unwrap_err().kind(), std::io::ErrorKind::Interrupted);
    assert_eq!(status(&file).unwrap().unwrap().capacity, 5_000_000);
    assert_eq!(std::fs::read(store::ready_path(&file)).unwrap(), before);
    assert_eq!(counts(&file, &Chess::default(), Outcome::All), expected);
    for capacity in [5_000_000, 10_000_000, 20_000_000] {
        let ready = build(&file, 60, capacity, |_| Ok(())).unwrap();
        assert_eq!(ready.capacity, capacity);
        assert_eq!(ready.positions, initial.positions);
        assert_eq!(status(&file).unwrap().unwrap().capacity, capacity);
        assert_eq!(counts(&file, &Chess::default(), Outcome::All), expected);
    }
}

#[test]
fn discovery_ranks_distinct_games_across_shards_before_applying_capacity() {
    let directory = tempfile::tempdir().unwrap();
    let file = directory.path().join("games.db3");
    let db = new_db(&file);
    add_game(&db, None, "e4 e5 Nf3", "1-0");
    add_game(&db, None, "e4 c5 Nf3", "0-1");
    add_game(&db, None, "Nf3 Nf6 Ng1 Ng8 Nf3 Nf6", "1/2-1/2");
    let selected = super::expanded::discover(&db, &file, 20, 3, 2, |_, _, _| Ok(())).unwrap();
    let mut expected = [
        position::key(&Chess::default()),
        position::key(&chess(
            "rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1",
        )),
    ];
    expected.sort_unstable();
    assert_eq!(selected, expected);
}

#[test]
fn checkpoint_survives_pause_and_ignores_stale_or_corrupt_data() {
    let directory = tempfile::tempdir().unwrap();
    let file = directory.path().join("games.db3");
    let mut db = new_db(&file);
    let transaction = db.transaction().unwrap();
    for _ in 0..CHECKPOINT_GAMES + READ_GAMES + 1 {
        transaction.execute(
            "INSERT INTO Games (Moves, Result, PawnHome, WhiteMaterial, BlackMaterial) VALUES (x'', '1-0', 65535, 39, 39)",
            [],
        ).unwrap();
    }
    transaction.commit().unwrap();
    drop(db);

    let interrupted = build(&file, 20, DEFAULT_CAPACITY, |p| {
        if p.phase == Phase::Counting && p.processed > CHECKPOINT_GAMES {
            return Err(std::io::Error::new(
                std::io::ErrorKind::Interrupted,
                "test pause",
            ));
        }
        Ok(())
    })
    .unwrap_err();
    assert_eq!(interrupted.kind(), std::io::ErrorKind::Interrupted);
    let checkpoint = status(&file).unwrap().unwrap();
    assert_eq!(checkpoint.phase, Phase::Paused);
    assert_eq!(checkpoint.processed, CHECKPOINT_GAMES);
    assert!(counts(&file, &Chess::default(), Outcome::All).is_none());
    build(&file, 20, DEFAULT_CAPACITY, |_| Ok(())).unwrap();
    assert_eq!(
        counts(&file, &Chess::default(), Outcome::All).unwrap()[0].1,
        (CHECKPOINT_GAMES + READ_GAMES + 1) as i32
    );
    assert!(!store::work_path(&file).exists());

    let corrupted = Connection::open(store::ready_path(&file)).unwrap();
    corrupted
        .execute("UPDATE openings SET stats=x'00000000'", [])
        .unwrap();
    drop(corrupted);
    assert!(lookup(
        &file,
        DatabaseStamp::read(&file).unwrap(),
        &Chess::default(),
        Outcome::All
    )
    .is_err());
    assert!(status(&file).is_err());
    build(&file, 20, DEFAULT_CAPACITY, |_| Ok(())).unwrap();
    assert_eq!(status(&file).unwrap().unwrap().phase, Phase::Ready);
    let db = Connection::open(&file).unwrap();
    add_game(&db, None, "e4", "1-0");
    drop(db);
    assert!(status(&file).unwrap().is_none());
}
