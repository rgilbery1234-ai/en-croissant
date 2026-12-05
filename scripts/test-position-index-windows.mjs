import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import {
  copyFileSync,
  createReadStream,
  existsSync,
  readdirSync,
  rmSync,
  statfsSync,
  linkSync,
  mkdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { Chess } from "chessops/chess";
import { makeFen, parseFen } from "chessops/fen";
import { parseSan } from "chessops/san";
import { connect, evaluate, invoke, until, webViewCommand } from "./windows-webview.mjs";
import { openingPositions, measureCoverageOfIndex, verifyCorpusViaApp } from "./test-position-index-repertoire.mjs";

assert.equal(process.platform, "win32");
assert.equal(process.env.GITHUB_ACTIONS, "true", "Use a disposable Windows runner.");
const [upstreamInstaller, stableInstaller, candidateCommit, directory, mode, stockfish] = process.argv.slice(2);
assert.ok(["fixture", "gigabase"].includes(mode));
const repertoireOnly = process.env.CHESSORA_REPERTOIRE_ONLY === "true";
const traceWorkspace = repertoireOnly || mode === "fixture";
const workspaceOnly = process.env.CHESSORA_WORKSPACE_ONLY === "true";
const output = resolve(directory);
const work = join(process.env.RUNNER_TEMP, "Position index benchmark");
const nativeFile = join(work, "Gigabase.duckdb");
const stableFile = join(work, "Gigabase.db3");
const candidateFile = join(work, "Gigabase-candidate.db3");
const upstreamFile = join(work, "Gigabase-upstream.db3");
const indexPath = (path) => path.replace(/\.db3$/, ".ecsi");
const expectedGames = mode === "gigabase" ? 10_235_596 : 96;
const stable = { label: "stable", version: "0.15.11", name: "Chessora", installer: stableInstaller, file: stableFile };
const candidate = {
  label: "candidate", version: "0.15.11", name: "Chessora",
  installer: "candidate/Chessora_0.15.11_x64-setup.exe", file: candidateFile,
};
const upstream = { label: "upstream", version: "0.15.1", name: "en-croissant", installer: upstreamInstaller, file: upstreamFile };
const report = { mode, expectedGames, candidateCommit, preparations: {}, runs: {}, depths: {}, errors: [] };
const save = () => writeFileSync(join(output, "opening-index.json"), JSON.stringify(report, null, 2));
mkdirSync(work, { recursive: true });
mkdirSync(output, { recursive: true });
save();

const ruy = "e4 e5 Nf3 Nc6 Bb5 a6 Ba4 Nf6 O-O Be7 Re1 b5 Bb3 d6 c3 O-O h3 Nb8 d4 Nbd7 c4 c6 Nc3 Bb7 a3 Re8 Ba2 Bf8 Be3 Qc7";
const sicilian = "e4 c5 Nf3 d6 d4 cxd4 Nxd4 Nf6 Nc3 a6 Be3 e5 Nb3 Be6 f3 Be7 Qd2 O-O O-O-O Nbd7 g4 b5 g5 b4 Ne2 Ne8 f4 a5 f5 a4";
function positions(line) {
  const chess = Chess.default();
  return ["", ...line.split(" ")].map((san) => {
    if (san) {
      const move = parseSan(chess, san);
      assert.ok(move, "Illegal benchmark move: " + san);
      chess.play(move);
    }
    return makeFen(chess.toSetup());
  });
}
const ruyFens = positions(ruy);
const sicilianFens = positions(sicilian);
const deepFens = positions(
  "e4 e5 Nf3 Nc6 Bb5 a6 Ba4 Nf6 O-O Be7 Re1 b5 Bb3 O-O c3 d5 exd5 Nxd5 Nxe5 Nxe5 Rxe5 c6 d4 Bd6 Re1 Qh4 g3 Qh3 Be3 Bg4 Qd3 Rae8 Nd2 Re6 a4 Qh5 axb5 axb5 Qf1 Bh3 Qe2 Bg4 Qf1 Bh3 Qe2 Bg4"
);
const transposition = ["Nf3 Nf6 g3 g6", "g3 g6 Nf3 Nf6"].map((line) => positions(line).at(-1));
assert.notEqual(...transposition);
const cases = [
  ...[0, 1, 4, 8, 12, 16, 20, 24, 30].map((ply) => ({
    label: "Ruy Lopez ply " + ply, fen: ruyFens[ply], depth: ply,
  })),
  { label: "Najdorf ply 20", fen: sicilianFens[20], depth: 20 },
  { label: "Najdorf ply 30", fen: sicilianFens[30], depth: 30 },
  ...[36, 40, 46].map((ply) => ({ label: "Marshall ply " + ply, fen: deepFens[ply], depth: ply })),
  { label: "Rare flank opening", fen: positions("h4 a5 Rh3 Ra6").at(-1) },
  { label: "Unmatched position", fen: "QQ6/8/1QQ5/8/8/7k/4K3/8 w - - 0 1" },
  ...transposition.map((fen, i) => ({ label: "Transposition " + (i + 1), fen })),
  { label: "White wins filter", fen: ruyFens[4], filters: { wanted_result: "whitewon" } },
  { label: "Draw filter", fen: ruyFens[4], filters: { wanted_result: "draw" } },
  { label: "Player filter (unmatched)", fen: ruyFens[4], filters: { player1: -1 } },
  { label: "Date filter", fen: ruyFens[4], filters: { start_date: "2020.01.01", end_date: "2023.12.31" } },
];
for (const { fen } of cases) Chess.fromSetup(parseFen(fen).unwrap()).unwrap();
const digest = async (file) => {
  const hash = createHash("sha256");
  for await (const part of createReadStream(file)) hash.update(part);
  return hash.digest("hex");
};
const mib = (bytes) => bytes / (1024 * 1024);
const install = (app) => execFileSync(resolve(app.installer), ["/S"], { timeout: 180_000 });
let nextPort = 42100;

function resourceUsage(sampleFile, start, end) {
  const samples = readFileSync(sampleFile, "utf8")
    .trim().split(/\r?\n/).filter(Boolean).map((row) => row.split(",").map(Number));
  // Retain one sample on either side to account for short phases and sampling intervals.
  const first = samples.findLast((row) => row[0] <= start) ?? samples[0];
  const last = samples.find((row) => row[0] >= end) ?? samples.at(-1);
  const window = samples.filter((row) => row[0] >= first?.[0] && row[0] <= last?.[0]);
  if (!window.length) return null;
  const max = (column) => Math.max(...window.map((row) => row[column]));
  const cpuSeconds = (last[6] - first[6]) / 1e7;
  const cores = window.slice(1).flatMap((row, i) => {
    const previous = window[i];
    return row[0] > previous[0] ? [(row[6] - previous[6]) / 1e4 / (row[0] - previous[0])] : [];
  });
  return {
    samples: window.length,
    durationMs: end - start,
    sampledDurationMs: last[0] - first[0],
    peakWorkingSetMiB: mib(max(2)),
    peakPrivateMiB: mib(max(3)),
    peakApplicationWorkingSetMiB: mib(max(4)),
    peakJobCommitSinceLaunchMiB: mib(max(5)),
    cpuSeconds,
    meanCores: last[0] > first[0] ? cpuSeconds * 1000 / (last[0] - first[0]) : null,
    peakSampledCores: cores.length ? Math.max(...cores) : null,
  };
}

async function withApp(app, label, run, memoryGiB = 8) {
  const session = app.label + "-" + label;
  const port = ++nextPort;
  const ready = join(work, session + ".ready");
  const stop = join(work, session + ".stop");
  const samples = join(output, session + "-resources.csv");
  const exe = join(process.env.LOCALAPPDATA, app.name, app.name.toLowerCase() + ".exe");
  const wrapper = spawn("pwsh", [
    "-NoProfile", "-File", resolve("scripts/measure-windows-memory.ps1"),
    exe, ready, stop, samples, "-IncludeCpu", "-MemoryGiB", String(memoryGiB),
  ], {
    env: {
      ...process.env,
      GH_TOKEN: "",
      CHESSORA_PROFILE_SEARCH: "1",
      // The released apps can check for updates at startup. The benchmark only needs local files.
      HTTP_PROXY: "http://127.0.0.1:1",
      HTTPS_PROXY: "http://127.0.0.1:1",
      NO_PROXY: "127.0.0.1,localhost",
      WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS:
        "--remote-debugging-port=" + port + " --remote-debugging-address=127.0.0.1",
    },
    stdio: "inherit",
    windowsHide: true,
  });
  const stopped = once(wrapper, "exit");
  let socket;
  try {
    const hardware = await until(() => JSON.parse(readFileSync(ready, "utf8")), session + " process tree");
    assert.equal(hardware.cap, memoryGiB * 1024 ** 3);
    const target = await until(async () => {
      const response = await fetch("http://127.0.0.1:" + port + "/json/list");
      return (await response.json()).find((item) => item.type === "page" && item.webSocketDebuggerUrl);
    }, session + " WebView");
    socket = await connect(target.webSocketDebuggerUrl);
    await until(() => evaluate(socket, "Boolean(window.__TAURI_INTERNALS__?.invoke)"), "Tauri IPC");
    assert.equal(await invoke(socket, "plugin:app|version", {}), app.version);
    await run(socket, samples, hardware);
  } catch (error) {
    if (socket?.readyState === WebSocket.OPEN) {
      await screenshot(socket, session + "-failure").catch(() => {});
      const text = await evaluate(socket, "document.body.innerText.slice(0,3000)").catch(() => null);
      writeFileSync(join(output, session + "-failure.txt"), text ?? error.stack);
    }
    throw error;
  } finally {
    socket?.close();
    writeFileSync(stop, "");
    assert.equal((await stopped)[0], 0);
  }
}
const screenshot = async (socket, label) => {
  const { data } = await webViewCommand(socket, "Page.captureScreenshot", { format: "png" });
  writeFileSync(join(output, label + ".png"), Buffer.from(data, "base64"));
};
async function profileSearches(socket) {
  return evaluate(socket, "(async()=>{ " +
    "window.searchProfile=[]; const t=window.__TAURI_INTERNALS__;" +
    "const h=t.transformCallback(({payload})=>window.searchProfile.push({id:payload[0],...payload[1]}));" +
    "await t.invoke('plugin:event|listen',{event:'search_profile',handler:h,target:{kind:'Any'}});" +
    "return true; })()");
}
function args(app, file, test, id) {
  return {
    file, tabId: id,
    query: { position: { type_: "exact", fen: test.fen }, ...test.filters },
    ...(app !== upstream && { includeGames: Boolean(test.includeGames), requestId: id }),
  };
}
const search = (socket, app, file, test, id) =>
  invoke(socket, "search_position", args(app, file, test, id), 180_000);

async function measuredSearches(socket, app, list, pass, data) {
  data[pass] = [];
  const sessionStarted = Date.now();
  for (const [i, test] of list.entries()) {
    const id = pass + "-" + i;
    const start = performance.now();
    const [rows, games] = await search(socket, app, app.file, test, id);
    const ms = +(performance.now() - start).toFixed(2);

    const sorted = rows.map((row) => ({
      move: row.move, white: row.white, black: row.black, draw: row.draw,
      total: row.total ?? row.white + row.black + row.draw,
    })).sort((a, b) => a.move.localeCompare(b.move));
    const total = sorted.reduce((n, row) => n + row.total, 0);
    if (test.label === "Ruy Lopez ply 0") assert.ok(total >= 0.99 * expectedGames);
    if (test.label === "Unmatched position" || test.label === "Player filter (unmatched)") assert.equal(total, 0);
    data[pass].push({ id, label: test.label, depth: test.depth, ms, total, samples: games.length, rows: sorted });
    console.log(app.label + " " + id + " " + test.label + ": " + ms + " ms, " + total + " games");
    save();
  }
  return [sessionStarted, Date.now()];
}
const fixtures = join(work, "fixture.pgn");
let inputHash;
if (mode === "gigabase") {
  const started = Date.now();
  execFileSync("curl.exe", [
    "-fsSL", "--retry", "3", "-o", nativeFile,
    "https://db.encroissant.org/Lumbra%27s%20GigaBase.duckdb",
  ], { timeout: 20 * 60_000 });
  inputHash = await digest(nativeFile);
  assert.equal(inputHash, "982242d86f16e72eb6bbf5fdf4ec3dc969615fde765b18935df82b15ae8be91a");
  report.source = { sha256: inputHash, bytes: statSync(nativeFile).size, downloadMs: Date.now() - started };
} else {
  const pgn = Array.from({ length: expectedGames }, (_, i) =>
    '[Event "Fixture ' + i + '"]\n[White "White ' + i + '"]\n[Black "Black ' + i +
    '"]\n[Date "2022.01.22"]\n[Result "1-0"]\n\n1. e4 e5 2. Nf3 Nc6 3. Bb5 a6 1-0\n\n',
  ).join("");
  writeFileSync(fixtures, pgn);
}
save();

install(stable);
await withApp(stable, "convert", async (socket, samples, hardware) => {
  const started = Date.now();
  await invoke(socket, "install_reference_database", {
    id: "search-restoration", source: mode === "gigabase" ? nativeFile : fixtures,
    destination: stableFile, title: "Search restoration", description: null,
    extraSources: null, remote: false,
  }, 75 * 60_000);
  assert.equal((await invoke(socket, "get_db_info", { file: stableFile }, 180_000)).game_count, expectedGames);
  const done = Date.now();
  await sleep(280);
  report.preparations.conversion = { hardware, ms: done - started, resources: resourceUsage(samples, started, done) };
  save();
});
// Use byte-identical SQLite files and a byte-identical V5 index for all Chessora searches.
// The original application needs its own V4 index. Its preparation is not timed as search.
copyFileSync(stableFile, upstreamFile);
linkSync(stableFile, candidateFile);
const originalHash = await digest(stableFile);
const withoutGames = { fen: ruyFens[0], filters: { player1: -1 } };
if (!repertoireOnly) {
  install(upstream);
  await withApp(upstream, "legacy-index", async (socket, samples, hardware) => {
  const started = Date.now();
  await invoke(socket, "preload_reference_db", { file: upstreamFile }, 5 * 60_000);
  const done = Date.now();
  await sleep(280);
  report.preparations.legacy = { hardware, ms: done - started, resources: resourceUsage(samples, started, done) };
  save();
  }, 12);
}
async function prepareCandidate() {
  const artifact = "opening-index-native-build";
  const artifactRun = process.env.CANDIDATE_ARTIFACT_RUN || process.env.GITHUB_RUN_ID;
  await until(() => {
    const records = JSON.parse(execFileSync("gh", [
      "api", "repos/rgilbery1234-ai/en-croissant/actions/runs/" + artifactRun + "/artifacts",
    ], { encoding: "utf8" }));
    return records.artifacts.some((item) => item.name === artifact && !item.expired);
  }, "the exact-commit Windows benchmark executable", 20 * 60_000);
  await until(() => {
    execFileSync("gh", [
      "run", "download", artifactRun, "--repo", "rgilbery1234-ai/en-croissant",
      "--name", artifact, "--dir", "candidate",
    ], { timeout: 60_000, stdio: "inherit" });
    return true;
  }, "the downloadable candidate package", 180_000);
  assert.equal(readFileSync("candidate/SOURCE-COMMIT.txt", "utf8").trim(), candidateCommit);
  const candidateHash = await digest(candidate.installer);
  assert.ok(readFileSync("candidate/SHA256SUMS.txt", "utf8").toLowerCase().includes(candidateHash));
  install(stable);
  await withApp(stable, "index-v5", async (socket, samples, hardware) => {
    const started = Date.now();
    await search(socket, stable, candidateFile, withoutGames, "make-v5-index");
    const done = Date.now();
    await sleep(280);
    report.preparations.v5 = { hardware, ms: done - started, resources: resourceUsage(samples, started, done) };
    save();
  });
  linkSync(indexPath(candidateFile), indexPath(stableFile));
  const v5Stamp = statSync(indexPath(candidateFile)).mtimeMs;

  const versionOf = async (file) => {
    const fd = await import("node:fs/promises").then((fs) => fs.open(file, "r"));
    try {
      const bytes = Buffer.alloc(8);
      await fd.read(bytes, 0, 8, 0);
      assert.equal(bytes.toString("ascii", 0, 4), "ECSI");
      return bytes.readUInt32LE(4);
    } finally {
      await fd.close();
    }
  };
  if (!repertoireOnly) assert.equal(await versionOf(indexPath(upstreamFile)), 4);
  assert.equal(await versionOf(indexPath(candidateFile)), 5);
  return v5Stamp;
}

async function collect(app) {
  install(app);
  const data = report.runs[app.label] = { resources: {} };
  await withApp(app, "search", async (socket, samples, hardware) => {
    data.hardware = hardware;
    if (app !== upstream) await profileSearches(socket);
    const first = await measuredSearches(socket, app, cases, "first", data);
    const repeated = await measuredSearches(socket, app, [...cases].reverse().concat(cases), "repeat", data);
    await sleep(280);
    data.resources.first = resourceUsage(samples, ...first);
    data.resources.repeat = resourceUsage(samples, ...repeated);
    if (app !== upstream) data.profile = await evaluate(socket, "window.searchProfile");
    save();
  });
  await withApp(app, "restart", async (socket, samples) => {
    if (app !== upstream) await profileSearches(socket);
    const restarted = await measuredSearches(socket, app, cases, "restart", data);
    await sleep(280);
    data.resources.restart = resourceUsage(samples, ...restarted);
    if (app !== upstream) data.restartProfile = await evaluate(socket, "window.searchProfile");
    save();
  });
  const first = new Map(data.first.map(({ label, rows }) => [label, rows]));
  for (const row of [...data.repeat, ...data.restart]) assert.deepEqual(row.rows, first.get(row.label));

  if (app !== upstream) {
    // Use independent query keys to measure sampling and a fresh request for cancellation.
    await withApp(app, "samples-cancel", async (socket, samples) => {
      await profileSearches(socket);
      const sampleCases = [cases[0], cases[7], cases[10]].map((test) => ({ ...test, includeGames: true }));
      await measuredSearches(socket, app, sampleCases, "games", data);
      const id = "cancel-fresh";
      const request = search(socket, app, app.file, { fen: sicilianFens[13] }, id).then(
        () => ({ canceled: false }), (error) => ({ canceled: error.message.includes("Search stopped") }),
      );
      if (mode === "gigabase") {
        await sleep(25);
        await invoke(socket, "cancel_position_search", { requestId: id });
        data.cancel = await request;
        assert.ok(data.cancel.canceled, "The fresh Gigabase search must respond to cancellation.");
      } else {
        await request;
      }
      data.sampleProfiles = await evaluate(socket, "window.searchProfile");
      save();
    });
  }
}
const browser = (socket, fn, ...args) =>
  evaluate(socket, "(" + fn.toString() + ")(..." + JSON.stringify(args) + ")");
const click = (socket, selector, text = null) => until(
  () => browser(socket, (selector, text) => {
    const element = [...document.querySelectorAll(selector)].find((element) =>
      element.getClientRects().length && (text === null || element.textContent.trim() === text));
    if (!element) return false;
    element.click();
    return true;
  }, selector, text), text ?? selector,
);

async function beginBuildTrace(socket) {
  await profileSearches(socket);
  return browser(socket, () => {
    const original = window.fetch;
    const trace = [];
    const wrapped = function (input, options) {
      try {
        const url = new URL(input instanceof Request ? input.url : input, location.href);
        if ((url.protocol === "ipc:" || url.hostname === "ipc.localhost")
            && url.pathname.endsWith("/search_position") && typeof options?.body === "string") {
          const args = JSON.parse(options.body);
          trace.push({
            tab: args.tabId,
            includeGames: args.includeGames ?? null,
            background: args.background ?? null,
          });
        }
      } catch {
        // Preserve the application's request and its normal error handling.
      }
      return original.apply(this, arguments);
    };
    window.fetch = wrapped;
    window.indexBuildTrace = trace;
    return window.fetch === wrapped;
  });
}

async function moveAndSeeStatistics(socket, reply) {
  await browser(socket, (reply) => {
    const probe = window.indexMoveStatsProbe = { reply, started: null, elapsed: null };
    const observe = () => {
      const row = [...document.querySelectorAll("#topRight button:has(.mantine-Progress-root)")].find((button) =>
        button.getClientRects().length && button.firstElementChild?.firstElementChild?.innerText.trim() === reply);
      if (row) probe.elapsed = performance.now() - probe.started;
      else requestAnimationFrame(observe);
    };
    document.addEventListener("keydown", (event) => {
      if (event.key === "ArrowRight") {
        probe.started = performance.now();
        requestAnimationFrame(observe);
      }
    }, { once: true, capture: true });
  }, reply);
  const key = { key: "ArrowRight", code: "ArrowRight", windowsVirtualKeyCode: 39, nativeVirtualKeyCode: 39 };
  await webViewCommand(socket, "Input.dispatchKeyEvent", { ...key, type: "keyDown" });
  await webViewCommand(socket, "Input.dispatchKeyEvent", { ...key, type: "keyUp" });
  const elapsed = await until(
    () => evaluate(socket, "window.indexMoveStatsProbe.elapsed"),
    "updated visible Build move statistics for " + reply,
    12000,
  );
  return { reply, elapsedMs: elapsed };
}

async function workspace(app, file) {
  const documents = join(process.env.APPDATA, app === upstream ? "org.encroissant.app" : "io.github.rgilbery1234.chessora", "Index acceptance");
  mkdirSync(documents, { recursive: true });
  const pgn = "1. e4 (1. d4 d5 2. c4) e5 2. Nf3 Nc6 3. Bb5 a6 4. Ba4 Nf6 5. O-O Be7 6. Re1 b5";
  for (const color of ["white", "black"]) {
    const name = "Index " + color;
    writeFileSync(join(documents, name + ".pgn"), '[Event "' + name + '"]\n[Orientation "' + color + '"]\n[Result "*"]\n\n' + pgn + " *\n");
    writeFileSync(join(documents, name + ".info"), '{"type":"repertoire","tags":[]}');
  }
  const value = {};
  await withApp(app, "workspace", async (socket, samples, hardware) => {
    value.hardware = hardware;
    for (const color of ["white", "black"]) {
      await browser(socket, (documents, file, minGames) => {
        sessionStorage.clear();
        localStorage.setItem("document-dir", JSON.stringify(documents));
        localStorage.setItem("reference-database", JSON.stringify(file));
        localStorage.setItem("coverage-min-games", JSON.stringify(minGames));
        location.reload();
      }, documents, file, mode === "gigabase" ? 200_000 : 1);
      await click(socket, 'a[href="/files"]');
      await click(socket, "span, p", "Index " + color);
      await until(
        () => evaluate(socket, '[...document.querySelectorAll("button")].some(el => el.getClientRects().length && el.textContent.trim() === "e4")'),
        "a repertoire preview",
      );
      await click(socket, "button:has(.tabler-icon-zoom-check)");
      await click(socket, '[role="tab"]', "Practice");
      const traced = traceWorkspace && app !== upstream && await beginBuildTrace(socket);
      const started = Date.now();
      await click(socket, '[role="tab"]', "Build");
      const result = await until(() => browser(socket, (minimum) => {
        const panel = document.querySelector("#topRight");
        const node = [...(panel?.querySelectorAll("button:has(.mantine-Progress-root)") ?? [])]
          .find((element) => element.getClientRects().length && element.textContent.includes("e4"));
        const bar = node?.querySelectorAll(".mantine-Progress-root")[1]?.querySelector("[aria-valuenow]");
        if (!bar || !node.getClientRects().length) return null;
        const coverage = Number(bar.getAttribute("aria-valuenow"));
        // A saved move has a 3% minimum-width placeholder while coverage is pending.
        return coverage > minimum ? { coverage, row: node.innerText } : null;
      }, mode === "gigabase" ? 3 : 0), color + " repertoire coverage", 120_000);
      value[color] = { ...result, ms: Date.now() - started };
      if (traceWorkspace && color === "white") {
        value.visibleStatistics = [];
        const san = ruy.split(" ");
        for (let ply = 1; ply <= (mode === "fixture" ? 4 : 8); ply += 1) {
          const reply = (Math.floor(ply / 2) + 1) + (ply % 2 ? "... " : ". ") + san[ply];
          value.visibleStatistics.push(await moveAndSeeStatistics(socket, reply));
        }
      }
      if (color === "black" && stockfish) {
        const engine = "opening-index-stockfish";
        const tab = "opening-index-navigation";
        const analysis = invoke(socket, "get_best_moves", {
          id: engine, engine: resolve(stockfish), tab, goMode: { t: "Infinite" },
          options: { fen: ruyFens[0], moves: [], extraOptions: [
            { name: "Threads", value: "1" }, { name: "Hash", value: "32" },
          ] },
        }, 120_000);
        analysis.catch(() => {});
        await until(async () => (await invoke(socket, "get_engine_logs", { engine, tab })).length > 5, "Stockfish analysis");
        try {
          const expected = ruyFens.slice(1, 13).map((fen) => fen.split(" ")[0]);
          if (app !== upstream && !traceWorkspace) await profileSearches(socket);
          await browser(socket, (expected) => {
            const roles = {pawn:"p", knight:"n", bishop:"b", rook:"r", queen:"q", king:"k"};
            window.indexNav = { expected, latencies: [], frames: [], started: null, index: -1 };
            const result = window.indexNav;
            const boardFen = () => {
              const pieces = new Map();
              for (const piece of document.querySelectorAll("#left cg-board piece")) {
                if (piece.cgFading || !piece.cgKey) continue;
                const role = Object.keys(roles).find((name) => piece.classList.contains(name));
                if (!role || pieces.has(piece.cgKey)) return "";
                pieces.set(piece.cgKey, piece.classList.contains("white") ? roles[role].toUpperCase() : roles[role]);
              }
              return Array.from({length:8}, (_,r) => Array.from("abcdefgh", f => pieces.get(f + (8-r)) || "1").join("")
                .replace(/1+/g, (gap) => gap.length)).join("/");
            };
            document.addEventListener("keydown", (event) => {
              if (event.key !== "ArrowRight") return;
              result.index += 1;
              result.started = performance.now();
            }, true);
            const frame = (now) => {
              if (result.index >= 0) {
                if (result.previous) result.frames.push(now - result.previous);
                result.previous = now;
                if (result.started !== null && boardFen() === expected[result.index]) {
                  result.latencies.push(performance.now() - result.started);
                  result.last = result.index;
                  result.started = null;
                }
              }
              if (result.last !== expected.length - 1) requestAnimationFrame(frame);
              return true;
            };
            requestAnimationFrame(frame);
          }, expected);
          for (const i of expected.keys()) {
            const key = { key: "ArrowRight", code: "ArrowRight", windowsVirtualKeyCode: 39, nativeVirtualKeyCode: 39 };
            await webViewCommand(socket, "Input.dispatchKeyEvent", { ...key, type: "keyDown", autoRepeat: i !== 0 });
            await sleep(28);
          }
          await webViewCommand(socket, "Input.dispatchKeyEvent", {
            key: "ArrowRight", code: "ArrowRight", windowsVirtualKeyCode: 39, nativeVirtualKeyCode: 39, type: "keyUp",
          });
          value.navigation = await until(
            () => evaluate(socket, "window.indexNav.last === 11 && window.indexNav"),
            "the correct board after 12 repeated arrow keys during Build and Stockfish",
            10000,
          );
          if (app !== upstream) value.navigation.searches = await evaluate(socket, "window.searchProfile");
        } finally {
          await invoke(socket, "kill_engines", { tab });
        }
      }
      if (traceWorkspace && app !== upstream) {
        const profiles = await evaluate(socket, "window.searchProfile");
        const calls = await evaluate(socket, "window.indexBuildTrace");
        value[color].buildTrace = {
          transportTraced: traced && calls.length > 0,
          calls: calls.length,
          sampleRequests: calls.filter(({ includeGames }) => includeGames !== false).length,
          nativeSamples: profiles.filter(({ sample_ms }) => sample_ms !== 0).length,
          sources: Object.fromEntries(Object.entries(Object.groupBy(profiles, p => p.source)).map(([source, rows]) => [source, rows.length])),
        };
        if (calls.length) assert.equal(value[color].buildTrace.sampleRequests, 0);
        assert.ok(profiles.length > 0 && value[color].buildTrace.nativeSamples === 0);
      }
    }
  });
  if (traceWorkspace && app !== stable && app !== upstream) {
    const direct = (value.white.buildTrace.sources["opening-index"] ?? 0)
      + (value.black.buildTrace.sources["opening-index"] ?? 0);
    assert.ok(direct > 0, "The candidate Build panel must use the opening index on uncached positions.");
  }
  return value;
}

const v5Stamp = await prepareCandidate();
if (!repertoireOnly) {
await collect(stable);
report.workspace = {};
try {
  report.workspace.stable = await workspace(stable, stableFile);
} catch (error) {
  report.errors.push({ check: "stable workspace", error: error.stack });
}
save();
await collect(upstream);
if (workspaceOnly) {
  try {
    report.workspace.upstream = await workspace(upstream, upstreamFile);
  } catch (error) {
    report.errors.push({ check: "upstream workspace", error: error.stack });
  }
  save();
}
}
install(candidate);
const readyFile = (file) => file + ".openings.sqlite3";
const partialFile = (file) => file + ".openings.partial.sqlite3";
const openingStatus = (socket, file) => invoke(socket, "opening_index_status", { file });
const startIndex = (socket, file, depth) => invoke(socket, "start_opening_index", { file, depth });
const benchmarkDepths = workspaceOnly ? [60] : mode === "fixture" ? [20, 60] : [20, 30, 40, 60];

function temporarySpace() {
  return readdirSync(work).filter((name) =>
    name.includes(".openings.") || name.startsWith(".tmp"),
  ).reduce((bytes, name) => bytes + (statSync(join(work, name), { throwIfNoEntry: false })?.size ?? 0), 0);
}

async function waitForIndex(socket, file, phase, metric) {
  const value = await until(async () => {
    const status = await openingStatus(socket, file);
    if (status.phase === "failed") return status;
    metric.peakBytes = Math.max(metric.peakBytes, temporarySpace());
    if (status.phase !== metric.phase) {
      metric.phase = status.phase;
      metric.timeline.push({ phase: status.phase, at: Date.now(), processed: status.processed });
      console.log(file + " " + status.phase + " (" + status.processed + "/" + status.total + ")");
    }
    return phase(status) && status;
  }, "opening index " + file, 35 * 60_000);
  if (value.phase === "failed") throw new Error(value.error);
  return value;
}

function assertParity(data, stableData) {
  const expected = new Map(stableData.first.map(({ label, rows }) => [label, rows]));
  for (const pass of [data.first, data.repeat, data.restart]) {
    for (const row of pass ?? []) assert.deepEqual(row.rows, expected.get(row.label), row.label);
  }
}

if (repertoireOnly) {
  const test = openingPositions(resolve("opening-corpus"), cases.map(({ fen }) => fen));
  const depth = 60;
  const file = candidateFile;
  const data = report.repertoire = { metric: { timeline: [], peakBytes: 0, peakTemporaryBytes: 0 } };
  await withApp(candidate, "independent-corpus-index", async (socket, samples, hardware) => {
    const sampleDisk = () => {
      const bytes = temporarySpace();
      const ready = statSync(readyFile(file), { throwIfNoEntry: false })?.size ?? 0;
      data.metric.peakBytes = Math.max(data.metric.peakBytes, bytes);
      data.metric.peakTemporaryBytes = Math.max(data.metric.peakTemporaryBytes, Math.max(0, bytes - ready));
    };
    const interval = setInterval(sampleDisk, 100);
    try {
      const started = Date.now();
      await startIndex(socket, file, depth);
      data.ready = await waitForIndex(socket, file, (status) => status.phase === "ready", data.metric);
      const done = Date.now();
      await sleep(280);
      data.constructionMs = done - started;
      data.hardware = hardware;
      data.resources = resourceUsage(samples, started, done);
    } finally {
      clearInterval(interval);
    }
    assert.equal(data.ready.total, expectedGames);
    assert.equal(data.ready.processed, expectedGames);
    save();
  });
  const corpus = measureCoverageOfIndex(readyFile(file), test);
  Object.assign(data, corpus.facts);
  assert.equal(data.completed.depth, depth);
  assert.equal(data.completed.games, expectedGames);
  console.log(JSON.stringify(corpus.facts));
  save();
  await withApp(candidate, "independent-repertoire", async (socket) => {
    data.native = await verifyCorpusViaApp(
      socket, corpus.hits, corpus.misses,
      (fen, id) => search(socket, candidate, file, { fen }, id),
      profileSearches,
    );
    save();
  });
  const interactive = join(work, "Previously unseen workspace.db3");
  linkSync(file, interactive);
  linkSync(indexPath(file), indexPath(interactive));
  linkSync(readyFile(file), readyFile(interactive));
  report.workspace = { candidate: await workspace(candidate, interactive) };
  assert.equal(await digest(stableFile), originalHash);
  assert.equal(await digest(file), originalHash);
  assert.equal(statSync(indexPath(file)).mtimeMs, v5Stamp);
  report.databasePreserved = true;
  save();
  process.exit(0);
}

for (const depth of benchmarkDepths) {
  const file = join(work, "Opening depth " + depth + ".db3");
  const app = { ...candidate, file, label: "depth-" + depth };
  linkSync(stableFile, file);
  linkSync(indexPath(stableFile), indexPath(file));
  const data = report.depths[depth] = { metric: { timeline: [], peakBytes: 0 }, resources: {} };
  const { metric } = data;
  if (depth === 60 && mode === "gigabase" && !workspaceOnly) {
    await withApp(app, "interrupt", async (socket, samples, hardware) => {
      data.hardware = hardware;
      const started = Date.now();
      await startIndex(socket, file, depth);
      await waitForIndex(socket, file, (status) => status.phase === "counting" && status.processed >= 80_000, metric);
      assert.equal(existsSync(readyFile(file)), false);
      assert.equal(existsSync(partialFile(file)), true);
      const began = performance.now();
      const during = { failures: [], ...report.runs.stable.first.find(({label}) => label === "Ruy Lopez ply 8") };
      const [stats] = await search(socket, app, file, { fen: ruyFens[8] }, "foreground-during-indexing");
      data.foregroundDuringBuildMs = performance.now() - began;
      data.foregroundDuringBuildMatches = stats.reduce((n, row) => n + row.white + row.draw + row.black, 0);
      assert.equal(data.foregroundDuringBuildMatches, during.total);
      data.interruptMs = Date.now() - started;
      await sleep(280);
      data.resources.interrupt = resourceUsage(samples, started, Date.now());
      save();
      // The measurement wrapper closes the Job handle and kills the whole process tree.
    });
  }
  await withApp(app, "build", async (socket, samples, hardware) => {
    data.hardware = hardware;
    if (data.interruptMs) {
      const paused = await openingStatus(socket, file);
      assert.equal(paused.phase, "paused");
      assert.ok(paused.processed >= 65_536 && paused.processed < expectedGames);
      data.recoveredGames = paused.processed;
    }
    const startFree = Number(statfsSync(work).bavail) * Number(statfsSync(work).bsize);
    const started = Date.now();
    await startIndex(socket, file, depth);
    data.ready = await waitForIndex(socket, file, (status) => status.phase === "ready", metric);
    const done = Date.now();
    assert.equal(data.ready.total, expectedGames);
    assert.equal(data.ready.depth, depth);
    assert.equal(statSync(readyFile(file)).size, data.ready.storage_bytes);
    data.buildMs = done - started;
    data.availableBytesAtStart = startFree;
    await sleep(280);
    data.resources.build = resourceUsage(samples, started, done);
    save();
  });
  await withApp(app, "search", async (socket, samples) => {
    await profileSearches(socket);
    data.resources.first = resourceUsage(samples, ...await measuredSearches(socket, app, cases, "first", data));
    data.resources.repeat = resourceUsage(samples, ...await measuredSearches(socket, app, [...cases].reverse(), "repeat", data));
    data.profile = await evaluate(socket, "window.searchProfile");
    for (const [i, row] of data.first.entries()) {
      row.source = data.profile.find(({ id }) => id === "first-" + i)?.source;
    }
    assert.equal(data.first[0].source, "opening-index");
    for (const row of data.first.filter((row) => ["Date filter", "Player filter (unmatched)", "Unmatched position"].includes(row.label))) {
      assert.equal(row.source, "scan", row.label);
    }
    assertParity(data, report.runs.stable);
    save();
  });
  await withApp(app, "restart", async (socket, samples) => {
    await profileSearches(socket);
    data.resources.restart = resourceUsage(samples, ...await measuredSearches(socket, app, cases, "restart", data));
    data.restartProfile = await evaluate(socket, "window.searchProfile");
    assert.equal(data.restartProfile[0].source, "opening-index");
    assertParity(data, report.runs.stable);
    assert.equal(statSync(indexPath(file)).mtimeMs, v5Stamp);
    save();
  });
  if (depth === 60) {
    try {
      report.workspace.candidate = await workspace(app, file);
      for (const color of ["white", "black"]) {
        assert.equal(report.workspace.candidate[color].coverage, report.workspace.stable[color].coverage);
        assert.equal(report.workspace.candidate[color].row, report.workspace.stable[color].row);
      }
    } catch (error) {
      report.errors.push({ check: "candidate workspace", error: error.stack });
    }
    report.finalIndexFile = file;
    save();
  } else {
    rmSync(readyFile(file));
  }
}

if (mode === "fixture") {
  await withApp(candidate, "controls", async (socket) => {
    const folder = join(process.env.APPDATA, "io.github.rgilbery1234.chessora", "Index controls");
    mkdirSync(folder, { recursive: true });
    const file = join(folder, "Position index controls.db3");
    await invoke(socket, "install_reference_database", {
      id: "position-index-controls", source: fixtures, destination: file, title: "Position index controls",
      description: null, extraSources: null, remote: false,
    });
    await browser(socket, (folder) => {
      localStorage.setItem("databases-dir", JSON.stringify(folder));
      sessionStorage.clear();
      location.reload();
    }, folder);
    await click(socket, 'a[href="/databases"]');
    await click(socket, "p, span", "Position index controls");
    // The control is present but disabled while its first native status request is pending.
    await click(socket, "button:enabled", "Generate index");
    const current = await until(async () => {
      const status = await openingStatus(socket, file);
      return ["ready", "failed"].includes(status.phase) && status;
    }, "the Databases Generate index control");
    assert.equal(current.phase, "ready", current.error);
    await until(() => evaluate(socket, 'document.body.innerText.includes("positions selected from the first")'), "the visible index readiness and size");
    await screenshot(socket, "database-index-controls");
    report.controlsVerified = true;
    save();
  });
}

assert.equal(await digest(stableFile), originalHash);
assert.equal(await digest(upstreamFile), originalHash);
assert.equal(statSync(indexPath(candidateFile)).mtimeMs, v5Stamp);
assert.equal(statSync(indexPath(stableFile)).mtimeMs, v5Stamp);
if (inputHash) assert.equal(await digest(nativeFile), inputHash);
report.databasePreserved = true;
report.storage = {
  sqlite: statSync(stableFile).size, v4: statSync(indexPath(upstreamFile)).size,
  v5: statSync(indexPath(stableFile)).size,
};

save();
assert.deepEqual(report.errors, []);
