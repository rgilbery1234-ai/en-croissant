import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import {
  createReadStream,
  existsSync,
  linkSync,
  mkdirSync,
  readFileSync,
  statfsSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { makeSquare } from "chessops";
import { Chess } from "chessops/chess";
import { makeFen, parseFen } from "chessops/fen";
import { parsePgn } from "chessops/pgn";
import { makeSan, parseSan } from "chessops/san";
import { connect, evaluate, invoke, until, webViewCommand } from "./windows-webview.mjs";

assert.equal(process.platform, "win32");
assert.equal(process.env.GITHUB_ACTIONS, "true");
const [baseline, candidate, dataset, out, mode] = process.argv.slice(2);
const novelty = mode === "novelty";
assert.ok(["fixture", "gigabase"].includes(dataset));
const output = resolve(out);
const work = join(process.env.RUNNER_TEMP, "Live repertoire test");
const appData = join(process.env.APPDATA, "io.github.rgilbery1234.chessora");
const exe = join(process.env.LOCALAPPDATA, "Chessora", "chessora.exe");
const enginePath = process.env.LIVE_BENCH_ENGINE;
const numGames = dataset === "fixture" ? 120 : 10_235_596;
const ruy = "e4 e5 Nf3 Nc6 Bb5 a6 Ba4 Nf6 d3 b5 Bb3 Be7 a4 Rb8 Nc3 d6 h3 O-O axb5 axb5";
const open = "e4 c5 Nf3 d6 d4 cxd4 Nxd4 Nf6 Nc3 a6 Be3 e5 Nb3 Be6 f3 Be7 Qd2 O-O g4 b5";
const flank = novelty
  ? "h4 a5 Rh3 Ra6 e3 h5 b3 a4 bxa4 Rhh6 g3 g6 Ba3 b5 axb5 c6"
  : "h4 a5 Rh3 Ra6 e3";
const lines = [ruy, open, flank];
const report = {
  dataset,
  numGames,
  runs: {},
  indexes: {},
  preparation: {},
  ...(novelty && { filter: {}, rare: {} }),
};
mkdirSync(output, { recursive: true });
mkdirSync(work, { recursive: true });
const save = () =>
  writeFileSync(
    join(output, novelty ? "novelty.json" : "live-repertoire.json"),
    JSON.stringify(report, null, 2),
  );
const mib = (bytes) => bytes / 2 ** 20;
save();

async function hash(file) {
  const result = createHash("sha256");
  for await (const part of createReadStream(file)) result.update(part);
  return result.digest("hex");
}
const browser = (socket, fn, ...args) => evaluate(socket, `(${fn})(...${JSON.stringify(args)})`);

const click = (socket, selector, caption) =>
  until(
    () =>
      browser(
        socket,
        (selector, caption) => {
          const button = [...document.querySelectorAll(selector)].find(
            (node) =>
              node.getClientRects().length && (!caption || node.textContent.trim() === caption),
          );
          if (!button) return false;
          button.click();
          return true;
        },
        selector,
        caption,
      ),
    caption ?? selector,
  );

function resourceUsage(path, started, ended) {
  const rows = readFileSync(path, "utf8")
    .trim()
    .split(/\r?\n/)
    .map((line) => line.split(",").map(Number));
  const begin = rows.findLast((row) => row[0] <= started) ?? rows[0];
  const end = rows.find((row) => row[0] >= ended) ?? rows.at(-1);
  const range = rows.filter((row) => row[0] >= begin[0] && row[0] <= end[0]);
  return {
    peakWorkingSetMiB: mib(Math.max(...range.map((row) => row[2]))),
    peakJobCommitMiB: mib(Math.max(...range.map((row) => row[5]))),
    cpuSeconds: (end[6] - begin[6]) / 1e7,
  };
}

let port = 42010;
async function runApp(version, session, job) {
  const samples = join(output, session + "-resources.csv");
  const ready = join(work, session + ".ready");
  const stop = join(work, session + ".stop");
  const address = `http://127.0.0.1:${++port}`;
  const wrapper = spawn(
    "pwsh",
    [
      "-NoProfile",
      "-File",
      resolve("scripts/measure-windows-memory.ps1"),
      exe,
      ready,
      stop,
      samples,
      "-IncludeCpu",
    ],
    {
      env: {
        ...process.env,
        CHESSORA_PROFILE_SEARCH: "1",
        HTTP_PROXY: "http://127.0.0.1:1",
        HTTPS_PROXY: "http://127.0.0.1:1",
        NO_PROXY: "127.0.0.1,localhost",
        WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${port} --remote-debugging-address=127.0.0.1`,
      },
      stdio: "inherit",
    },
  );
  const completed = once(wrapper, "exit");
  let socket;
  try {
    const hardware = await until(
      () => JSON.parse(readFileSync(ready, "utf8")),
      session + " hardware",
    );
    assert.equal(hardware.cap, 8 * 2 ** 30);
    const target = await until(async () => {
      const tabs = await (await fetch(address + "/json/list")).json();
      return tabs.find((tab) => tab.type === "page" && tab.webSocketDebuggerUrl);
    }, session + " WebView");
    socket = await connect(target.webSocketDebuggerUrl);
    await until(
      () => evaluate(socket, "Boolean(window.__TAURI_INTERNALS__?.invoke)"),
      "native IPC",
    );
    assert.equal(await invoke(socket, "plugin:app|version", {}), version);
    report.hardware = hardware;
    return await job(socket, samples);
  } catch (error) {
    if (socket?.readyState === WebSocket.OPEN) {
      const text = await evaluate(socket, "document.body.innerText.slice(0,5000)").catch(() => "");
      writeFileSync(join(output, session + "-failure.txt"), error.stack + "\n" + text);
      const screen = await webViewCommand(socket, "Page.captureScreenshot", {
        format: "png",
      }).catch(() => null);
      if (screen)
        writeFileSync(join(output, session + "-failure.png"), Buffer.from(screen.data, "base64"));
    }
    throw error;
  } finally {
    socket?.close();
    writeFileSync(stop, "");
    assert.equal((await completed)[0], 0);
    save();
  }
}

const install = (file) => execFileSync(resolve(file), ["/S"], { timeout: 180_000 });
const db = join(work, "baseline.db3");
const other = join(work, "candidate.db3");
const index = (file) => file.replace(/\.db3$/, ".ecsi");
const sidecar = (file) => file + ".openings.sqlite3";
const filterFile = (file) => file + ".novelty.bloom";
const fileHash = "982242d86f16e72eb6bbf5fdf4ec3dc969615fde765b18935df82b15ae8be91a";
const source = join(work, dataset === "fixture" ? "seed.pgn" : "Lumbra.duckdb");
if (dataset === "fixture") {
  writeFileSync(
    source,
    Array.from({ length: numGames }, (_, i) => {
      const line = i < 65 ? ruy : i < 108 ? open : "h4 a5 Rh3 Ra6";
      const moves = line.split(" ").map((san, ply) => (ply % 2 ? san : `${ply / 2 + 1}. ${san}`));
      const result = i % 2 ? "1-0" : "0-1";
      return `[Event "Database game ${i}"]\n[White "W${i}"]\n[Black "B${i}"]\n[Result "${result}"]\n\n${moves.join(" ")} ${result}\n\n`;
    }).join(""),
  );
} else {
  execFileSync(
    "curl.exe",
    [
      "-fsSL",
      "--retry",
      "3",
      "-o",
      source,
      "https://db.encroissant.org/Lumbra%27s%20GigaBase.duckdb",
    ],
    { timeout: 20 * 60_000 },
  );
  assert.equal(await hash(source), fileHash);
}

function stats(socket, file, fen, tag) {
  return invoke(
    socket,
    "search_position",
    {
      file,
      tabId: tag,
      query: { position: { type_: "exact", fen } },
      includeGames: false,
    },
    180_000,
  );
}

async function build(socket, file, capacity, samples) {
  const id = `${capacity}-${file === db ? "stable" : "candidate"}`;
  const started = Date.now();
  const availableBefore = statfsSync(work).bavail * statfsSync(work).bsize;
  let low = availableBefore;
  console.log(id, "free storage MiB:", Math.round(mib(availableBefore)));
  let lastReported = 0;
  let lastPhase;
  const freeSpace = setInterval(() => {
    const fs = statfsSync(work);
    low = Math.min(low, fs.bavail * fs.bsize);
  }, 500);
  try {
    await invoke(socket, "start_opening_index", { file, depth: 60, capacity });
    const result = await until(
      async () => {
        const phase = await invoke(socket, "opening_index_status", { file });
        if (phase.phase !== lastPhase || Date.now() - lastReported > 60_000) {
          console.log(
            id,
            phase.phase,
            phase.processed,
            "/",
            phase.total,
            phase.positions,
            "positions",
          );
          lastPhase = phase.phase;
          lastReported = Date.now();
        }
        return ["ready", "failed"].includes(phase.phase) && phase;
      },
      "completed " + id,
      46 * 60_000,
    );
    assert.equal(result.phase, "ready", result.error);
    assert.equal(result.processed, numGames);
    if (file !== db) assert.equal(result.capacity, capacity);
    const ended = Date.now();
    await sleep(170);
    report.indexes[id] = {
      ...result,
      durationMs: ended - started,
      peakAdditionalDiskMiB: mib(availableBefore - low),
      ...resourceUsage(samples, started, ended),
    };
    console.log("Completed index", id, result);
    save();
  } finally {
    clearInterval(freeSpace);
  }
}

async function buildNovelty(socket, file, samples) {
  const status = () => invoke(socket, "novelty_filter_status", { file });
  assert.equal((await status()).phase, "missing");
  const started = Date.now();
  const free = () => {
    const fs = statfsSync(work);
    return fs.bavail * fs.bsize;
  };
  const initialFree = free();
  let low = initialFree;
  let lastReport = 0;
  let peakWork = 0;
  const disk = setInterval(() => {
    low = Math.min(low, free());
    try {
      peakWork = Math.max(peakWork, statSync(file + ".novelty.partial").size);
    } catch {
      /* sealed */
    }
  }, 500);
  try {
    await invoke(socket, "start_novelty_filter", { file });
    const built = await until(
      async () => {
        const value = await status();
        if (Date.now() - lastReport > 60_000) {
          console.log("Novelty filter", value.phase, value.processed, "/", value.total);
          lastReport = Date.now();
        }
        return ["ready", "failed"].includes(value.phase) && value;
      },
      "full-game novelty filter",
      110 * 60_000,
    );
    const durationMs = Date.now() - started;
    assert.equal(built.phase, "ready", built.error);
    assert.equal(built.processed, numGames);
    assert.ok(built.positions >= numGames);
    assert.equal(statSync(filterFile(file)).size, built.storage_bytes);
    assert.equal(existsSync(file + ".novelty.partial"), false);
    await sleep(280);
    report.filter = {
      ...built,
      durationMs,
      peakWorkBytes: Math.max(peakWork, built.storage_bytes),
      peakAdditionalDiskMiB: mib(Math.max(initialFree - low, built.storage_bytes)),
      ...resourceUsage(samples, started, Date.now()),
    };
    console.log("Completed novelty filter", report.filter);
    save();
  } finally {
    clearInterval(disk);
  }
}

async function deepPositions(socket, file) {
  if (dataset !== "gigabase") return [];
  const query = {
    options: { skipCount: true, page: 1, pageSize: 30, sort: "ply_count", direction: "desc" },
  };
  const games = await invoke(socket, "get_games", { file, query }, 120_000);
  const positions = [];
  for (const game of games.data) {
    const board = Chess.fromSetup(parseFen(game.fen).unwrap()).unwrap();
    const pgn = parsePgn(game.moves)[0];
    let ply = 0;
    for (const { san } of pgn.moves.mainline()) {
      const move = parseSan(board, san);
      if (!move) break;
      board.play(move);
      if (++ply === 74 || ply === 105) positions.push({ fen: makeFen(board.toSetup()), ply });
    }
    if (positions.length >= 8) break;
  }
  assert.ok(positions.length >= 5, "rare positive probes from played Gigabase games");
  return positions.slice(0, 8);
}

async function rareSearches(socket, file, positions) {
  const results = [];
  for (const [i, position] of positions.entries()) {
    const tab = `rare-presence-${i}`;
    const start = performance.now();
    const result = await stats(socket, file, position.fen, tab);
    const latencyMs = performance.now() - start;
    assert.ok(result[0].length, "a replayed position must return matching games");
    const profile = await until(
      () =>
        browser(
          socket,
          (id) =>
            window.liveTrace.search_profile.find(({ payload }) => payload[0] === id)?.payload[1],
          tab,
        ),
      tab,
    );
    assert.notEqual(profile.source, "novelty-filter");
    results.push({ ...position, result, latencyMs, profile });
  }
  return results;
}

async function newRepertoire(socket, file, name) {
  const documents = join(appData, name);
  mkdirSync(documents, { recursive: true });
  await browser(
    socket,
    (documents, file) => {
      sessionStorage.clear();
      localStorage.removeItem("tabs");
      localStorage.removeItem("active-tab");
      localStorage.setItem("document-dir", JSON.stringify(documents));
      localStorage.setItem("reference-database", JSON.stringify(file));
      localStorage.setItem("coverage-min-games", "1");
      location.href = "/";
    },
    documents,
    file,
  );
  await until(
    () =>
      browser(socket, () => {
        const card = [...document.querySelectorAll(".mantine-Card-root")].find((item) =>
          item.innerText.includes("New Repertoire"),
        );
        const create = card?.querySelector("button");
        if (!create) return false;
        create.click();
        return true;
      }),
    "New Repertoire card",
  );
  await until(
    () =>
      browser(
        socket,
        (name) => {
          const input = document.querySelector('[placeholder="Enter repertoire name"]');
          if (!input) return false;
          Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(
            input,
            name,
          );
          input.dispatchEvent(new Event("input", { bubbles: true }));
          return true;
        },
        name,
      ),
    "repertoire name field",
  );
  await click(socket, '[role="dialog"] button[type="submit"]', "Create");
  await click(socket, '[role="tab"]', "Build");
  await until(
    () =>
      browser(socket, () => Boolean(document.querySelector("#topRight .mantine-ScrollArea-root"))),
    "initial visible Build statistics",
    180_000,
  );
  assert.match(readFileSync(join(documents, name + ".pgn"), "utf8"), /\[Result "\*"\]/);
  return documents;
}

async function listen(socket) {
  await browser(socket, async () => {
    const tauri = window.__TAURI_INTERNALS__;
    window.liveTrace = { search_profile: [], search_progress: [], calls: [] };
    const fetchIPC = window.fetch;
    window.fetch = function (input, options) {
      try {
        const url = new URL(input instanceof Request ? input.url : input, location.href);
        if (
          (url.protocol === "ipc:" || url.hostname === "ipc.localhost") &&
          url.pathname.endsWith("/search_position") &&
          typeof options?.body === "string"
        ) {
          const args = JSON.parse(options.body);
          window.liveTrace.calls.push({ ...args, at: performance.now() });
        }
      } catch {
        // Leave the request and its normal error handling to Tauri.
      }
      return fetchIPC.apply(this, arguments);
    };
    for (const event of ["search_profile", "search_progress"]) {
      const handler = tauri.transformCallback(({ payload }) =>
        window.liveTrace[event].push({ payload, at: performance.now() }),
      );
      await tauri.invoke("plugin:event|listen", { event, handler, target: { kind: "Any" } });
    }
  });
}

// Measure the actual rendered board and Build statistics after clicking the board.
// Test instrumentation observes DOM and native IPC only.
async function trackMove(socket, expectedFen, from, to) {
  const placement = expectedFen.split(" ")[0];
  const state = await browser(
    socket,
    (target, from, to, novelty) => {
      const widget = document.querySelector("#left cg-board");
      if (!widget) return null;
      const rect = widget.getBoundingClientRect();
      const onBoard = (square) => ({
        x: rect.left + ((square.charCodeAt(0) - 97 + 0.5) * rect.width) / 8,
        y: rect.top + ((8 - Number(square[1]) + 0.5) * rect.height) / 8,
      });
      const roles = { pawn: "p", knight: "n", bishop: "b", rook: "r", queen: "q", king: "k" };
      const probe = { boardMs: null, visibleMs: null, begin: null, rows: [], frames: [] };
      window.liveMoveProbe = probe;
      let priorPanel;
      const started = ({ clientX, clientY }) => {
        const end = onBoard(to);
        if (Math.hypot(clientX - end.x, clientY - end.y) < rect.width / 12) {
          widget.removeEventListener("mousedown", started, true);
          priorPanel = document.querySelector("#topRight .mantine-ScrollArea-root");
          probe.begin = performance.now();
        }
      };
      widget.addEventListener("mousedown", started, true);
      function boardFen() {
        const map = new Map();
        for (const piece of widget.querySelectorAll("piece")) {
          if (piece.cgFading || !piece.cgKey) continue;
          const role = Object.keys(roles).find((r) => piece.classList.contains(r));
          if (!role || map.has(piece.cgKey)) return "";
          map.set(
            piece.cgKey,
            piece.classList.contains("white") ? roles[role].toUpperCase() : roles[role],
          );
        }
        return Array.from({ length: 8 }, (_, r) =>
          Array.from("abcdefgh", (f) => map.get(f + (8 - r)) || "1")
            .join("")
            .replace(/1+/g, (gap) => gap.length),
        ).join("/");
      }
      function frame(now) {
        if (window.liveMoveProbe !== probe) return;
        if (probe.begin !== null) {
          const observedAt = performance.now();
          if (probe.previous !== undefined) probe.frames.push(now - probe.previous);
          probe.previous = now;
          if (probe.boardMs === null && boardFen() === target)
            probe.boardMs = observedAt - probe.begin;
          const latest = window.liveTrace.search_profile.findLast(
            (item) => item.at >= probe.begin && item.payload[0].endsWith(":build-position"),
          );
          const panel = document.querySelector("#topRight .mantine-ScrollArea-root");
          if (probe.boardMs !== null && latest && panel && (!novelty || panel !== priorPanel)) {
            probe.visibleMs = observedAt - probe.begin;
            probe.source = latest.payload[1].source;
            probe.searchMs = latest.payload[1].total_ms;
            probe.noGames = panel.textContent.includes(
              "No moves found in the reference database for this position.",
            );
            probe.rows = [...panel.querySelectorAll("button:has(.mantine-Progress-root)")].map(
              (row) => row.innerText.replace(/\s+/g, " "),
            );
            return;
          }
        }
        requestAnimationFrame(frame);
      }
      requestAnimationFrame(frame);
      return [onBoard(from), onBoard(to)];
    },
    placement,
    from,
    to,
    novelty,
  );
  assert.ok(state, "chessboard rectangle");
  for (const point of state) {
    await webViewCommand(socket, "Input.dispatchMouseEvent", {
      ...point,
      type: "mousePressed",
      button: "left",
      clickCount: 1,
    });
    await webViewCommand(socket, "Input.dispatchMouseEvent", {
      ...point,
      type: "mouseReleased",
      button: "left",
      clickCount: 1,
    });
  }
  return until(
    () => evaluate(socket, "window.liveMoveProbe?.visibleMs !== null && window.liveMoveProbe"),
    `board ${from}–${to} and visible statistics`,
    25_000,
  );
}

async function navigationKey(socket, key, code) {
  for (const type of ["keyDown", "keyUp"]) {
    await webViewCommand(socket, "Input.dispatchKeyEvent", {
      type,
      key,
      code: key,
      windowsVirtualKeyCode: code,
      nativeVirtualKeyCode: code,
    });
  }
}

async function manual(socket, file, label) {
  await newRepertoire(socket, file, "Manual " + label);
  await listen(socket);
  const result = { moves: [], stats: [] };
  const fen = makeFen(Chess.default().toSetup());
  const engine = "live-stockfish";
  const stockfish = { engine, tab: label + "-engine" };
  for (const [line, moves] of lines.entries()) {
    if (line > 0) {
      for (let i = 0; i < lines[line - 1].split(" ").length; i += 1) {
        await navigationKey(socket, "ArrowLeft", 37);
      }
      await sleep(500);
    }
    if (line === lines.length - 1 && enginePath) {
      invoke(
        socket,
        "get_best_moves",
        {
          id: engine,
          engine: resolve(enginePath),
          tab: stockfish.tab,
          goMode: { t: "Infinite" },
          options: {
            fen,
            moves: [],
            extraOptions: [
              { name: "Threads", value: "1" },
              { name: "Hash", value: "32" },
            ],
          },
        },
        120_000,
      ).catch(() => {});
      await until(
        async () => (await invoke(socket, "get_engine_logs", stockfish)).length > 5,
        "active Stockfish",
      );
      if (label === "candidate") {
        await assert.rejects(
          invoke(socket, "search_position", {
            file,
            tabId: "stockfish-blocked-prefetch",
            query: { position: { type_: "exact", fen: "QQ6/8/1QQ5/8/8/7k/4K3 w - - 0 1" } },
            opening: "prefetch",
            includeGames: false,
            background: true,
          }),
        );
      }
      result.stockfish = true;
    }
    const board = Chess.default();
    const sequence = moves.split(" ");
    for (const [ply, san] of sequence.entries()) {
      const move = parseSan(board, san);
      assert.ok(move, san);
      const notation = makeSan(board, move);
      const to = notation.startsWith("O-O")
        ? (notation.startsWith("O-O-O") ? "c" : "g") + (board.turn === "white" ? 1 : 8)
        : makeSquare(move.to);
      board.play(move);
      const fen = makeFen(board.toSetup());
      const measured = await trackMove(socket, fen, makeSquare(move.from), to);
      result.moves.push({ line, ply: ply + 1, san, fen, ...measured });
      console.log(label, line, ply + 1, san, measured.source, measured.visibleMs.toFixed(1) + "ms");
      if (ply % 4 === 0) {
        result.stats.push({
          fen,
          result: await stats(socket, file, fen, label + "-parity-" + line + "-" + ply),
        });
      }
      // Equal dwell gives each application the same time to finish background work
      // before the next move. Probe calls and results are recorded separately.
      await sleep(ply % 3 === 0 ? 1150 : 390);
    }
  }
  if (enginePath) {
    if (novelty) result.engineLogs = await invoke(socket, "get_engine_logs", stockfish);
    await invoke(socket, "kill_engines", { tab: stockfish.tab });
  }
  result.trace = await evaluate(socket, "window.liveTrace");
  const buildCalls = result.trace.calls.filter(({ tabId }) => tabId.includes(":build-"));
  assert.ok(buildCalls.length > lines.length);
  assert.ok(buildCalls.every(({ includeGames }) => includeGames === false));
  assert.ok(result.moves.every(({ boardMs, visibleMs }) => boardMs >= 0 && visibleMs >= boardMs));
  assert.ok(
    result.trace.search_progress.every(
      ({ payload }) => payload.id !== "stockfish-blocked-prefetch",
    ),
  );
  return result;
}

const baselineVersion = novelty ? "0.16.1" : "0.16.0";
install(baseline);
await runApp(baselineVersion, "stable", async (socket, samples) => {
  const start = Date.now();
  await invoke(
    socket,
    "install_reference_database",
    {
      id: "live-acceptance",
      source,
      destination: db,
      title: "Reference",
      description: null,
      extraSources: null,
      remote: false,
    },
    75 * 60_000,
  );
  assert.equal((await invoke(socket, "get_db_info", { file: db }, 180_000)).game_count, numGames);
  report.preparation.conversionMs = Date.now() - start;
  await stats(socket, db, makeFen(Chess.default().toSetup()), "init-v5");
  assert.ok(statSync(index(db)).size > 0);
  report.source = { dataSha256: await hash(db), v5Sha256: await hash(index(db)) };
  linkSync(db, other);
  linkSync(index(db), index(other));
  await build(socket, db, novelty ? 20_000_000 : 1_000_000, samples);
  if (novelty) {
    linkSync(sidecar(db), sidecar(other));
    report.source.openingSha256 = await hash(sidecar(db));
  }
  const begun = Date.now();
  const live = await manual(socket, db, "stable");
  await sleep(170);
  report.runs.stable = { ...live, resources: resourceUsage(samples, begun, Date.now()) };
  if (novelty) report.rare.stable = await rareSearches(socket, db, await deepPositions(socket, db));
});

const candidateVersion = novelty ? "0.16.2" : "0.16.1";
install(candidate);
await runApp(candidateVersion, "candidate", async (socket, samples) => {
  if (novelty) {
    const existing = await invoke(socket, "opening_index_status", { file: other });
    assert.equal(existing.phase, "ready");
    assert.equal(existing.capacity, 20_000_000);
    assert.equal(await hash(sidecar(other)), report.source.openingSha256);
    await buildNovelty(socket, other, samples);
  } else {
    await build(socket, other, 5_000_000, samples);
  }
  const begun = Date.now();
  const live = await manual(socket, other, "candidate");
  await sleep(170);
  report.runs.candidate = { ...live, resources: resourceUsage(samples, begun, Date.now()) };
  const normalized = (rows) =>
    rows.map(({ fen, result }) => ({
      fen,
      rows: result[0].sort((a, b) => a.move.localeCompare(b.move)),
    }));
  assert.deepEqual(normalized(report.runs.stable.stats), normalized(live.stats));
  if (novelty) {
    const zeroMoves = report.runs.stable.moves.filter(({ noGames }) => noGames);
    const candidateZeros = live.moves.filter(({ noGames }) => noGames);
    assert.ok(zeroMoves.length >= 8, "first-visit zero-game positions");
    assert.deepEqual(
      candidateZeros.map(({ fen }) => fen),
      zeroMoves.map(({ fen }) => fen),
    );
    assert.ok(candidateZeros.some(({ source }) => source === "novelty-filter"));
    assert.ok(
      candidateZeros
        .filter(({ source }) => source === "novelty-filter")
        .every(({ rows }) => rows.length === 0),
    );
    report.rare.candidate = await rareSearches(
      socket,
      other,
      report.rare.stable.map(({ fen, ply }) => ({ fen, ply })),
    );
    assert.deepEqual(normalized(report.rare.stable), normalized(report.rare.candidate));
    // The same proof also applies to filtered statistics and game samples.
    const reply = await invoke(socket, "search_position", {
      file: other,
      tabId: "filtered-novelty",
      includeGames: true,
      query: {
        position: { type_: "exact", fen: candidateZeros.at(-1).fen },
        wanted_result: "whitewon",
      },
    });
    assert.deepEqual(reply, [[], []]);
  } else {
    for (const capacity of [10_000_000, 20_000_000]) {
      await build(socket, other, capacity, samples);
    }
  }
});

await runApp(candidateVersion, "restart", async (socket) => {
  await newRepertoire(socket, other, "Manual after restart");
  await listen(socket);
  const board = Chess.default();
  const moves = [];
  for (const san of flank.split(" ")) {
    const move = parseSan(board, san);
    assert.ok(move);
    board.play(move);
    moves.push(
      await trackMove(socket, makeFen(board.toSetup()), makeSquare(move.from), makeSquare(move.to)),
    );
  }
  const rare = makeFen(board.toSetup());
  const source = moves.at(-1).source;
  if (novelty) {
    assert.equal(source, "novelty-filter");
    assert.deepEqual(await stats(socket, other, rare, "revisit-novelty"), [[], []]);
    assert.equal((await invoke(socket, "novelty_filter_status", { file: other })).phase, "ready");
  } else if (dataset === "fixture") assert.equal(source, "repertoire-index");
  else assert.ok(["repertoire-index", "opening-index"].includes(source), source);
  if (!novelty) {
    const exact = report.runs.candidate.stats.find(({ fen }) => fen === rare)?.result;
    assert.deepEqual(await stats(socket, other, rare, "revisit-rare"), exact);
    if (dataset === "fixture") assert.deepEqual(exact, [[], []]);
  }
  assert.ok(existsSync(sidecar(other)));
  report.restart = { source, moves };
});
assert.equal(await hash(db), report.source.dataSha256);
assert.equal(await hash(other), report.source.dataSha256);
assert.equal(await hash(index(db)), report.source.v5Sha256);
assert.equal(await hash(index(other)), report.source.v5Sha256);
if (novelty) {
  assert.equal(await hash(sidecar(db)), report.source.openingSha256);
  assert.equal(await hash(sidecar(other)), report.source.openingSha256);
}
save();
