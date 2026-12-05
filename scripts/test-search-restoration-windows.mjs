import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import {
  copyFileSync,
  createReadStream,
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

assert.equal(process.platform, "win32");
assert.equal(process.env.GITHUB_ACTIONS, "true", "Use a disposable Windows runner.");
const [upstreamInstaller, stableInstaller, candidateRun, candidateCommit, directory, mode] = process.argv.slice(2);
assert.ok(["fixture", "gigabase"].includes(mode));
const output = resolve(directory);
const work = join(process.env.RUNNER_TEMP, "Search restoration benchmark");
const nativeFile = join(work, "Gigabase.duckdb");
const stableFile = join(work, "Gigabase.db3");
const candidateFile = join(work, "Gigabase-candidate.db3");
const upstreamFile = join(work, "Gigabase-upstream.db3");
const indexPath = (path) => path.replace(/\.db3$/, ".ecsi");
const expectedGames = mode === "gigabase" ? 10_235_596 : 96;
const stable = { label: "stable", version: "0.15.10", name: "Chessora", installer: stableInstaller, file: stableFile };
const candidate = {
  label: "candidate", version: "0.15.10", name: "Chessora",
  installer: "candidate/Chessora_0.15.10_x64-setup.exe", file: candidateFile,
};
const upstream = { label: "upstream", version: "0.15.1", name: "en-croissant", installer: upstreamInstaller, file: upstreamFile };
const report = { mode, expectedGames, candidateCommit, preparations: {}, runs: {}, errors: [] };
const save = () => writeFileSync(join(output, "search-restoration.json"), JSON.stringify(report, null, 2));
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
const transposition = ["Nf3 Nf6 g3 g6", "g3 g6 Nf3 Nf6"].map((line) => positions(line).at(-1));
assert.notEqual(...transposition);
const cases = [
  ...[0, 1, 4, 8, 12, 16, 20, 24, 30].map((ply) => ({
    label: "Ruy Lopez ply " + ply, fen: ruyFens[ply], depth: ply,
  })),
  { label: "Najdorf ply 20", fen: sicilianFens[20], depth: 20 },
  { label: "Najdorf ply 30", fen: sicilianFens[30], depth: 30 },
  { label: "Rare flank opening", fen: positions("h4 a5 Rh3 Ra6").at(-1) },
  { label: "Unmatched position", fen: "QQ6/8/1QQ5/8/8/7k/4K3/8 w - - 0 1" },
  ...transposition.map((fen, i) => ({ label: "Transposition " + (i + 1), fen })),
  { label: "White wins filter", fen: ruyFens[4], filters: { wanted_result: "whitewon" } },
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
    if (test.label === "Unmatched position") assert.equal(total, 0);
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
install(upstream);
await withApp(upstream, "legacy-index", async (socket, samples, hardware) => {
  const started = Date.now();
  await invoke(socket, "preload_reference_db", { file: upstreamFile }, 5 * 60_000);
  const done = Date.now();
  await sleep(280);
  report.preparations.legacy = { hardware, ms: done - started, resources: resourceUsage(samples, started, done) };
  save();
}, 12);
const run = candidateRun === "auto" ? await until(() => {
  const rows = JSON.parse(execFileSync("gh", [
    "run", "list", "--repo", "rgilbery1234-ai/en-croissant", "--workflow", "build-latency.yml",
    "--commit", candidateCommit, "--json", "databaseId",
  ], { encoding: "utf8" }));
  return rows[0]?.databaseId?.toString();
}, "the candidate build to start", 300_000) : candidateRun;
execFileSync("gh", [
  "run", "watch", run, "--repo", "rgilbery1234-ai/en-croissant", "--interval", "15", "--exit-status",
], { timeout: 35 * 60_000, stdio: "inherit" });
execFileSync("gh", [
  "run", "download", run, "--repo", "rgilbery1234-ai/en-croissant",
  "--name", "Chessora-0.15.10-Windows-x64-preview", "--dir", "candidate",
], { timeout: 180_000, stdio: "inherit" });
assert.equal(readFileSync("candidate/SOURCE-COMMIT.txt", "utf8").trim(), candidateCommit);
const candidateHash = await digest(candidate.installer);
assert.ok(readFileSync("candidate/SHA256SUMS.txt", "utf8").toLowerCase().includes(candidateHash));
install(candidate);
await withApp(candidate, "index-v5", async (socket, samples, hardware) => {
  const started = Date.now();
  await search(socket, candidate, candidateFile, withoutGames, "make-v5-index");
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
assert.equal(await versionOf(indexPath(upstreamFile)), 4);
assert.equal(await versionOf(indexPath(candidateFile)), 5);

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
for (const app of [stable, upstream, candidate]) {
  try {
    await collect(app);
  } catch (error) {
    report.errors.push({ app: app.label, error: error.stack });
    save();
    console.error(error);
  }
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
if (report.runs.stable.first && report.runs.candidate.first) {
  for (const [i, row] of report.runs.candidate.first.entries())
    assert.deepEqual(row.rows, report.runs.stable.first[i].rows, row.label);
}
save();
assert.deepEqual(report.errors, []);
