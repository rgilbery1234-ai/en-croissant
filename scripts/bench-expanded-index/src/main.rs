// GPL-3.0-only. See the repository LICENSE.
mod error {
    pub type Error = std::io::Error;
}

mod db {
    use shakmaty::{Board, ByColor, Chess, Color, Piece, Role};

    #[allow(dead_code)]
    mod encoding {
        include!(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../src-tauri/src/db/encoding.rs"
        ));
    }

    #[allow(dead_code)]
    mod position {
        include!(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../src-tauri/src/db/opening_index/position.rs"
        ));
    }

    pub(super) type PositionKey = [u8; 41];

    pub(super) fn key(chess: &Chess) -> PositionKey {
        position::key(chess)
    }

    type MaterialCount = ByColor<u8>;

    fn get_material_count(board: &Board) -> MaterialCount {
        board
            .material()
            .map(|m| m.pawn + m.knight * 3 + m.bishop * 3 + m.rook * 5 + m.queen * 9)
    }

    fn get_pawn_home(board: &Board) -> u16 {
        let pawns = |color| {
            board
                .by_piece(Piece {
                    color,
                    role: Role::Pawn,
                })
                .0
        };
        u16::from((pawns(Color::White) >> 8) as u8)
            | (u16::from((pawns(Color::Black) >> 48) as u8) << 8)
    }
}

use ahash::RandomState;
use db::{key, PositionKey};
use pgn_reader::{BufferedReader, RawHeader, Skip, Visitor};
use serde_json::{json, Value};
use shakmaty::{fen::Fen, san::SanPlus, uci::UciMove, CastlingMode, Chess, FromSetup, Position};
use std::{
    cmp::Reverse,
    collections::HashMap,
    fs, io,
    io::{BufRead, Read},
    path::Path,
    process::{Command, Stdio},
    time::Instant,
};

const SAMPLE_TARGETS: [u32; 4] = [64_000, 256_000, 1_000_000, u32::MAX];
const CAPACITIES: [usize; 5] = [1_000_000, 5_000_000, 10_000_000, 20_000_000, 50_000_000];
const SHARDS: usize = 128;
const OBSERVED_SHARDS: usize = 2;
const DISCOVERY_DEPTH: usize = 60;
const CORPUS_DEPTH: usize = 80;
const TRACKED_KEY_LIMIT: usize = 6_000_000;
const BLOOM_BITS: usize = 1 << 23;

type Map<V> = HashMap<PositionKey, V, RandomState>;

struct Corpus {
    positions: Map<usize>,
    games_read: usize,
    games_used: usize,
}

struct CorpusReader<'a> {
    corpus: &'a mut Corpus,
    every: usize,
    board: Chess,
    line: Vec<PositionKey>,
    eligible: bool,
}

impl Visitor for CorpusReader<'_> {
    type Result = ();

    fn begin_game(&mut self) {
        self.board = Chess::default();
        self.line.clear();
        self.eligible = self.corpus.games_read % self.every == 0;
        self.corpus.games_read += 1;
    }

    fn header(&mut self, tag: &[u8], value: RawHeader<'_>) {
        // The corpus measures ordinary, standard-start repertoire positions.
        if tag == b"FEN" || (tag == b"Variant" && value.as_bytes() != b"Standard") {
            self.eligible = false;
        }
    }

    fn end_headers(&mut self) -> Skip {
        Skip(!self.eligible)
    }

    fn begin_variation(&mut self) -> Skip {
        Skip(true)
    }

    fn san(&mut self, san: SanPlus) {
        if self.eligible && self.line.len() < CORPUS_DEPTH {
            if let Ok(next) = san.san.to_move(&self.board) {
                self.board.play_unchecked(&next);
                self.line.push(key(&self.board));
            } else {
                self.eligible = false;
            }
        }
    }

    fn end_game(&mut self) {
        if self.eligible && !self.line.is_empty() {
            self.corpus.games_used += 1;
            for (i, position) in self.line.iter().enumerate() {
                let ply = i + 1;
                let earliest = self.corpus.positions.entry(*position).or_insert(ply);
                *earliest = (*earliest).min(ply);
            }
        }
    }
}

impl Corpus {
    fn new(hasher: RandomState) -> Self {
        Self {
            positions: Map::with_hasher(hasher),
            games_read: 0,
            games_used: 0,
        }
    }

    fn read(&mut self, pgn: impl Read, every: usize) -> io::Result<()> {
        BufferedReader::new(pgn).read_all(&mut CorpusReader {
            corpus: self,
            every,
            board: Chess::default(),
            line: Vec::new(),
            eligible: false,
        })
    }
}

#[derive(Default)]
struct Frequency {
    last_game: u32,
    games: [u32; SAMPLE_TARGETS.len()],
    min_ply: [u8; SAMPLE_TARGETS.len()],
}

impl Frequency {
    fn observe(&mut self, game: u32, ply: usize, samples: &[bool]) {
        if self.last_game == game {
            return;
        }
        self.last_game = game;
        for (i, &sampled) in samples.iter().enumerate() {
            if sampled {
                let earliest = &mut self.min_ply[i];
                let ply = ply as u8;
                *earliest = if self.games[i] == 0 {
                    ply
                } else {
                    (*earliest).min(ply)
                };
                self.games[i] += 1;
            }
        }
    }

    fn rank(&self, position: PositionKey, sample: usize) -> Option<Rank> {
        (self.games[sample] > 0).then(|| Rank {
            games: Reverse(self.games[sample]),
            ply: self.min_ply[sample],
            position,
        })
    }
}

#[derive(Default)]
struct Probe {
    frequency: Frequency,
    last_game: u32,
    outcomes: [u32; 4],
}

fn bloom_slots(hash: u64) -> [usize; 2] {
    [
        hash as usize & (BLOOM_BITS - 1),
        (hash >> 32) as usize & (BLOOM_BITS - 1),
    ]
}

// Reproduce 0.16.0's per-stratum sample rule for each discovery budget.
fn mix(mut value: u64) -> u64 {
    value = value.wrapping_add(0x9e3779b97f4a7c15);
    value = (value ^ (value >> 30)).wrapping_mul(0xbf58476d1ce4e5b9);
    value = (value ^ (value >> 27)).wrapping_mul(0x94d049bb133111eb);
    value ^ (value >> 31)
}

fn sampled(game: u32, stride: u32) -> bool {
    u64::from(game % stride) == mix(u64::from(game / stride)) % u64::from(stride)
}

fn replay(
    fen: &str,
    moves: &str,
    hasher: &RandomState,
    positions: &mut Vec<(PositionKey, u64)>,
) -> Result<(), ()> {
    positions.clear();
    let mut board = if fen.is_empty() {
        Chess::default()
    } else {
        let setup = fen.parse::<Fen>().map_err(|_| ())?.into_setup();
        let mode = CastlingMode::detect(&setup);
        Chess::from_setup(setup, mode).map_err(|_| ())?
    };
    let start = key(&board);
    positions.push((start, hasher.hash_one(start)));
    let mut variation = 0_usize;
    for part in moves.split_inclusive(|c: char| c.is_ascii_whitespace() || c == '(' || c == ')') {
        let token = part.trim().trim_end_matches(['(', ')']);
        if variation == 0 && !token.is_empty() {
            let next = UciMove::from_ascii(token.as_bytes())
                .map_err(|_| ())?
                .to_move(&board)
                .map_err(|_| ())?;
            board.play_unchecked(&next);
            let position = key(&board);
            positions.push((position, hasher.hash_one(position)));
        }
        match part.as_bytes().last() {
            Some(b'(') => variation += 1,
            Some(b')') => variation = variation.checked_sub(1).ok_or(())?,
            _ => {}
        }
    }
    if variation != 0 {
        return Err(());
    }
    Ok(())
}

#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
struct Rank {
    games: Reverse<u32>,
    ply: u8,
    position: PositionKey,
}

fn calibrate(
    candidates: &Map<Frequency>,
) -> [[(usize, [Rank; CAPACITIES.len()]); OBSERVED_SHARDS]; SAMPLE_TARGETS.len()] {
    std::array::from_fn(|sample| {
        std::array::from_fn(|shard| {
            let mut ranks = candidates
                .iter()
                .filter(|(position, _)| {
                    candidates.hasher().hash_one(**position) as usize % SHARDS == shard
                })
                .filter_map(|(&position, frequency)| frequency.rank(position, sample))
                .collect::<Vec<_>>();
            ranks.sort_unstable();
            let thresholds = CAPACITIES.map(|capacity| {
                let quota = capacity.div_ceil(SHARDS);
                ranks.get(quota.saturating_sub(1)).copied().unwrap_or(Rank {
                    games: Reverse(0),
                    ply: u8::MAX,
                    position: [u8::MAX; 41],
                })
            });
            (ranks.len(), thresholds)
        })
    })
}

fn count_hits(
    corpus: &Corpus,
    probes: &Map<Probe>,
    sample: usize,
    thresholds: [Rank; OBSERVED_SHARDS],
) -> Vec<Value> {
    let mut counts = [[0_u32; 6]; 9];
    for (&position, &ply) in &corpus.positions {
        let probe = &probes[&position];
        let rank = probe.frequency.rank(position, sample);
        for group in [0, ply.div_ceil(10)] {
            let bins = &mut counts[group];
            bins[0] += 1;
            bins[1] += u32::from(probe.outcomes.iter().any(|&n| n > 0));
            bins[2] += u32::from(probe.frequency.games[3] > 0);
            bins[3] += u32::from(rank.is_some());
            for (i, cutoff) in thresholds.iter().enumerate() {
                bins[4 + i] += u32::from(rank.is_some_and(|rank| rank <= *cutoff));
            }
        }
    }
    counts
        .into_iter()
        .enumerate()
        .map(|(band, values)| {
            json!({
                "ply": if band == 0 { "all".into() } else { format!("{}–{}", band * 10 - 9, band * 10) },
                "positions": values[0], "found_at_any_ply": values[1],
                "found_by_ply_60": values[2], "seen_in_sample": values[3],
                "estimated_hits": &values[4..]
            })
        })
        .collect()
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let mut args = std::env::args().skip(1);
    let total: u32 = args
        .next()
        .ok_or("expected the number of source games")?
        .parse()?;
    let named_path = args
        .next()
        .ok_or("expected the named openings folder with a.tsv through e.tsv")?;
    let broadcast_files: Vec<_> = args.collect();
    if broadcast_files.is_empty() {
        return Err("expected at least one compressed Lichess broadcast PGN".into());
    }

    let hasher = RandomState::with_seeds(254, 10293, 45398, 982728);
    let mut named = Corpus::new(hasher.clone());
    for family in ['a', 'b', 'c', 'd', 'e'] {
        let tsv = fs::read_to_string(Path::new(&named_path).join(format!("{family}.tsv")))?;
        for row in tsv.lines().skip(1) {
            let pgn = row
                .splitn(3, '\t')
                .nth(2)
                .ok_or("invalid named opening TSV")?;
            named.read(pgn.as_bytes(), 1)?;
        }
    }
    let mut deep = Corpus::new(hasher.clone());
    let mut zstd = Command::new("zstd")
        .args(["-dc", "--"])
        .args(broadcast_files)
        .stdout(Stdio::piped())
        .spawn()?;
    deep.read(zstd.stdout.take().ok_or("no PGN stream")?, 8)?;
    if !zstd.wait()?.success() {
        return Err("could not decompress the broadcast PGNs".into());
    }
    let mut probes = Map::with_hasher(hasher.clone());
    let mut bloom = vec![false; BLOOM_BITS];
    for &position in named.positions.keys().chain(deep.positions.keys()) {
        probes.insert(position, Probe::default());
        for slot in bloom_slots(hasher.hash_one(position)) {
            bloom[slot] = true;
        }
    }
    eprintln!(
        "Named: {} positions. Broadcast: {} positions across {} of {} games.",
        named.positions.len(),
        deep.positions.len(),
        deep.games_used,
        deep.games_read
    );

    let mut candidates = Map::<Frequency>::with_hasher(hasher.clone());
    let strides = SAMPLE_TARGETS.map(|target| total.div_ceil(target).max(1));
    let started = Instant::now();
    let mut sample_counts = [0_u32; SAMPLE_TARGETS.len()];
    let mut positions = Vec::new();
    let mut rejected = 0_u32;
    let mut rejects = Vec::new();
    let mut processed = 0_u32;
    let mut eligible_occurrences = 0_u64;
    let mut source_plies = 0_u64;
    let stdin = io::stdin();
    let mut stdin = stdin.lock();
    let mut row = String::new();
    while stdin.read_line(&mut row)? != 0 {
        let ordinal = processed;
        processed += 1;
        let mut cols = row.trim_end_matches(['\r', '\n']).splitn(3, '\t');
        let fen = cols.next().ok_or("missing FEN field")?;
        let result = match cols.next().ok_or("missing result field")? {
            "1-0" => 0,
            "0-1" => 1,
            "1/2-1/2" => 2,
            _ => 3,
        };
        let moves = cols.next().ok_or("missing UCI field")?;
        if replay(fen, moves, &hasher, &mut positions).is_err() {
            rejected += 1;
            if rejects.len() < 5 {
                rejects.push(ordinal);
            }
        } else {
            let samples = strides.map(|stride| sampled(ordinal, stride));
            for (i, &in_sample) in samples.iter().enumerate() {
                sample_counts[i] += u32::from(in_sample);
            }
            eligible_occurrences += positions.len().min(DISCOVERY_DEPTH + 1) as u64;
            source_plies += positions.len().saturating_sub(1) as u64;
            for (ply, &(position, hash)) in positions.iter().enumerate() {
                let within_depth = ply <= DISCOVERY_DEPTH;
                if within_depth && (hash as usize % SHARDS) < OBSERVED_SHARDS {
                    candidates
                        .entry(position)
                        .or_default()
                        .observe(processed, ply, &samples);
                }
                if bloom_slots(hash).into_iter().all(|slot| bloom[slot]) {
                    if let Some(probe) = probes.get_mut(&position) {
                        if probe.last_game != processed {
                            probe.last_game = processed;
                            probe.outcomes[result] += 1;
                            if within_depth {
                                probe.frequency.observe(processed, ply, &samples);
                            }
                        }
                    }
                }
            }
        }
        if candidates.len() > TRACKED_KEY_LIMIT {
            return Err("candidate memory bound reached; increase the shard divisor".into());
        }
        if processed % 500_000 == 0 {
            eprintln!(
                "{processed}/{total} games, {} retained sample keys, {rejected} rejected, {:.1}s",
                candidates.len(),
                started.elapsed().as_secs_f64()
            );
        }
        row.clear();
    }
    if processed != total {
        return Err(format!("expected {total} database rows, got {processed}").into());
    }
    let replay_seconds = started.elapsed().as_secs_f64();
    let calibration = calibrate(&candidates);
    let mut trials = Vec::new();
    for (sample, stripes) in calibration.iter().enumerate() {
        for (cap, &capacity) in CAPACITIES.iter().enumerate() {
            let thresholds = (*stripes).map(|(_, threshold)| threshold[cap]);
            trials.push(json!({
                "sample": sample_counts[sample], "capacity": capacity,
                "shard_candidates": (*stripes).map(|(count, _)| count),
                "cutoff_games": thresholds.map(|cutoff| cutoff.games.0),
                "cutoff_ply": thresholds.map(|cutoff| cutoff.ply),
                "named": count_hits(&named, &probes, sample, thresholds),
                "broadcast": count_hits(&deep, &probes, sample, thresholds),
            }));
        }
    }
    println!(
        "{}",
        serde_json::to_string_pretty(&json!({
            "source_games": processed, "source_plies": source_plies, "rejected": rejected,
            "first_rejected_row_offsets": rejects, "discovery_position_occurrences": eligible_occurrences,
            "source_replay_seconds": replay_seconds, "total_seconds": started.elapsed().as_secs_f64(),
            "named_games": named.games_used, "named_lines_read": named.games_read,
            "broadcast_games_used": deep.games_used, "broadcast_games_read": deep.games_read,
            "shards": SHARDS, "observed_shards": OBSERVED_SHARDS, "trials": trials,
        }))?
    );
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn takes_the_saved_mainline_and_preserves_legal_en_passant() {
        let mut positions = Vec::new();
        let hasher = RandomState::with_seeds(1, 2, 3, 4);
        replay(
            "",
            "e2e4 a7a6 e4e5 (g1f3 (d2d4)) d7d5",
            &hasher,
            &mut positions,
        )
        .unwrap();
        assert_eq!(positions.len(), 5);

        let setup = "rnbqkbnr/1pp1pppp/p7/3pP3/8/8/PPPP1PPP/RNBQKBNR w KQkq d6 0 3";
        replay(setup, "", &hasher, &mut positions).unwrap();
        let with_capture = positions[0].0;
        replay(&setup.replace("d6", "-"), "", &hasher, &mut positions).unwrap();
        assert_ne!(with_capture, positions[0].0);
    }

    #[test]
    fn repeated_positions_contribute_one_game_to_each_eligible_sample() {
        let mut frequency = Frequency::default();
        frequency.observe(1, 4, &[true, false, true, true]);
        frequency.observe(1, 8, &[true, false, true, true]);
        frequency.observe(2, 2, &[false, true, true, true]);
        assert_eq!(frequency.games, [1, 1, 2, 2]);
        assert_eq!(frequency.min_ply, [4, 2, 2, 2]);
    }
}
