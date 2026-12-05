import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Chess } from "chessops/chess";
import { makeFen, parseFen } from "chessops/fen";
import { parsePgn } from "chessops/pgn";
import { parseSan } from "chessops/san";
import { evaluate, until } from "./windows-webview.mjs";

export const OPENING_CORPUS_COMMIT = "48a8c0e733facfdc9a3723fe882e51ec28014074";
const ECO_FILES = ["a", "b", "c", "d", "e"];

function positionKey(chess) {
  const { board, castlingRights, epSquare, turn } = chess.toSetup();
  const planes = [
    board.pawn.union(board.bishop).union(board.queen),
    board.knight.union(board.bishop).union(board.king),
    board.rook.union(board.queen).union(board.king),
    board.black,
    castlingRights,
  ];
  const result = Buffer.alloc(41);
  for (const [i, plane] of planes.entries()) {
    result.writeUInt32LE(plane.lo >>> 0, i * 8);
    result.writeUInt32LE(plane.hi >>> 0, i * 8 + 4);
  }
  result[40] = (epSquare == null ? 0 : epSquare + 1) | (turn === "black" ? 128 : 0);
  return result;
}

export function openingPositions(data, earlierFens = []) {
  const earlier = new Set(earlierFens.map((fen) => positionKey(Chess.fromSetup(parseFen(fen).unwrap()).unwrap()).toString("hex")));
  earlier.add(positionKey(Chess.default()).toString("hex"));
  const unique = new Map();
  const files = {};
  let lines = 0;
  for (const letter of ECO_FILES) {
    const input = readFileSync(join(data, letter + ".tsv"));
    const rows = input.toString("utf8").trimEnd().split(/\r?\n/);
    assert.equal(rows.shift(), "eco\tname\tpgn");
    files[letter.toUpperCase()] = {
      lines: rows.length,
      sha256: createHash("sha256").update(input).digest("hex"),
    };
    for (const line of rows) {
      const [eco, name, pgn] = line.split("\t");
      assert.ok(eco.startsWith(letter.toUpperCase()) && pgn, line);
      const chess = Chess.default();
      const [game] = parsePgn(pgn);
      let ply = 0;
      for (const { san } of game.moves.mainline()) {
        const move = parseSan(chess, san);
        assert.ok(move, `${eco} ${name}: illegal ${san}`);
        chess.play(move);
        ply += 1;
        const key = positionKey(chess);
        const hex = key.toString("hex");
        const seen = unique.get(hex);
        if (seen) {
          seen.ply = Math.min(ply, seen.ply);
          seen.families.add(letter.toUpperCase());
        } else {
          unique.set(hex, {
            key, fen: makeFen(chess.toSetup()), ply, families: new Set([letter.toUpperCase()]),
          });
        }
      }
      assert.ok(ply > 0, name);
      lines += 1;
    }
  }
  const queries = [...unique.values()].filter((position) => !earlier.has(position.key.toString("hex")));
  assert.ok(queries.length >= 5000, "The workload needs at least 5,000 new positions.");
  return { lines, files, excluded: unique.size - queries.length, queries };
}

function buckets(ply) {
  return ply <= 10 ? "1–10" : ply <= 20 ? "11–20" : ply <= 30 ? "21–30" :
    ply <= 40 ? "31–40" : ply <= 60 ? "41–60" : "61+";
}

export function measureCoverageOfIndex(sidecar, test) {
  const db = new DatabaseSync(sidecar, { readOnly: true });
  try {
    const index = db.prepare(
      "SELECT count(*) positions, sum(length(stats)) packedStatsBytes, sum((length(stats)-4)/18) continuations, max(length(stats)) maxStatsBytes FROM openings",
    ).get();
    const completed = db.prepare("SELECT depth, total games, positions FROM completed").get();
    assert.equal(index.positions, completed.positions);
    index.pages = Object.values(db.prepare("PRAGMA page_count").get())[0];
    index.pageBytes = Object.values(db.prepare("PRAGMA page_size").get())[0];
    index.fileBytes = statSync(sidecar).size;
    index.exactKeyBytes = index.positions * 41;
    index.otherDiskBytes = index.fileBytes - index.exactKeyBytes - index.packedStatsBytes;
    const exists = db.prepare("SELECT 1 hit FROM openings WHERE position=?");
    assert.ok(exists.get(positionKey(Chess.default())), "The benchmark's normalized key must match the native format.");

    const byPly = {};
    const byEco = {};
    const hits = [];
    const misses = [];
    for (const query of test.queries) {
      const hit = Boolean(exists.get(query.key));
      const list = hit ? hits : misses;
      list.push(query);
      const update = (groups, label) => {
        const bucket = groups[label] ??= { positions: 0, hits: 0 };
        bucket.positions += 1;
        bucket.hits += Number(hit);
      };
      update(byPly, buckets(query.ply));
      for (const family of query.families) update(byEco, family);
    }
    for (const groups of [byPly, byEco]) {
      for (const group of Object.values(groups)) group.hitPercent = 100 * group.hits / group.positions;
    }
    return {
      facts: { index, completed, corpus: {
        commit: OPENING_CORPUS_COMMIT,
        lines: test.lines, files: test.files, excludedEarlierPositions: test.excluded,
        positions: test.queries.length, hits: hits.length, misses: misses.length,
        hitPercent: 100 * hits.length / test.queries.length, byPly, byEco,
      } },
      hits,
      misses,
    };
  } finally {
    db.close();
  }
}

function metrics(values) {
  assert.ok(values.length > 0);
  values.sort((a, b) => a - b);
  const pick = (q) => values[Math.ceil(q * values.length) - 1];
  const half = values.length >> 1;
  const median = values.length % 2 ? values[half] : (values[half - 1] + values[half]) / 2;
  return { count: values.length, medianMs: median, p95Ms: pick(.95), worstMs: values.at(-1) };
}

export async function verifyCorpusViaApp(socket, hits, misses, search, profileSearches) {
  await profileSearches(socket);
  // Keep latency measurements for every true index hit. Do not run thousands
  // of predictable fallback scans just to determine index membership.
  const hitTimes = [];
  for (const [i, position] of hits.entries()) {
    const started = performance.now();
    const [rows, games] = await search(position.fen, "corpus-hit-" + i);
    hitTimes.push(performance.now() - started);
    assert.ok(rows.length > 0, `An indexed position must have a continuation or terminal count: ${position.fen}`);
    assert.equal(games.length, 0);
    if (i % 1000 === 999) console.log(`${i + 1} novel indexed queries verified through the native app.`);
  }

  // Sample each miss depth with fixed, evenly spaced picks so runs are repeatable.
  const groups = Map.groupBy(misses, (position) => buckets(position.ply));
  const selected = [...groups.values()].flatMap((group) => {
    const size = Math.min(group.length, 5);
    return Array.from({ length: size }, (_, i) => group[Math.floor(i * group.length / size)]);
  });
  const missTimes = [];
  for (const [i, position] of selected.entries()) {
    const started = performance.now();
    const [, games] = await search(position.fen, "corpus-miss-" + i);
    missTimes.push(performance.now() - started);
    assert.equal(games.length, 0);
  }
  const profile = await until(async () => {
    const observed = await evaluate(socket, `(() => {
      const hits = window.searchProfile.filter(p => p.id.startsWith("corpus-hit-"));
      const misses = window.searchProfile.filter(p => p.id.startsWith("corpus-miss-"));
      return {hits: hits.length, misses: misses.length,
        hitSources: Object.fromEntries(Object.entries(Object.groupBy(hits, p => p.source)).map(([source, rows]) => [source, rows.length])),
        missSources: Object.fromEntries(Object.entries(Object.groupBy(misses, p => p.source)).map(([source, rows]) => [source, rows.length])),
        sampleCalls: hits.concat(misses).filter(p => p.sample_ms !== 0).length};
    })()`);
    return observed.hits >= hits.length && observed.misses >= selected.length && observed;
  }, "the Tauri profiles for the independent underlying position corpus");
  assert.deepEqual(profile.hitSources, { "opening-index": hits.length });
  if (selected.length) assert.deepEqual(profile.missSources, { scan: selected.length });
  assert.equal(profile.sampleCalls, 0);
  return {
    direct: metrics(hitTimes),
    fallbackSample: missTimes.length ? metrics(missTimes) : null,
    profile,
  };
}
