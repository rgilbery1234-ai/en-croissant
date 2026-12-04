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
  readdirSync,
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
const [upstreamInstaller, stableInstaller, directory, mode, focus] = process.argv.slice(2);
assert.ok(["fixture", "gigabase"].includes(mode));
assert.ok(focus === undefined || (focus === "native-navigation" && mode === "gigabase"));
const output = resolve(directory);
const work = join(process.env.RUNNER_TEMP, "Database v2 benchmark");
const documents = join(work, "Repertoires");
const nativeFile = join(work, "Gigabase.duckdb");
const stableFile = join(work, "Gigabase.db3");
const indexPath = (path) => path.replace(/\.db3$/, ".ecsi");
const gigabase =
  "https://db.encroissant.org/Lumbra%27s%20GigaBase.duckdb";
const expectedGames = mode === "gigabase" ? 10_235_596 : 96;
const stable = { version: "0.15.10", name: "Chessora", installer: stableInstaller, file: stableFile };
const native = { version: "0.16.0", name: "en-croissant", installer: upstreamInstaller, file: nativeFile };
const report = { mode, expectedGames, preparations: {}, runs: {}, errors: [] };
const save = () => writeFileSync(join(output, "database-v2-results.json"), JSON.stringify(report, null, 2));
mkdirSync(documents, { recursive: true });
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
const repertoire = {
  White: "1. e4 e5 (1... c5 2. Nf3 d6 3. d4) 2. Nf3 Nc6 3. Bb5 a6 4. Ba4 Nf6 5. O-O Be7 6. Re1 b5 7. Bb3",
  Black: "1. e4 (1. d4 d5 2. c4 e6) e5 2. Nf3 (2. Bc4 Nc6) Nc6 3. Bb5 a6 4. Ba4 Nf6 5. O-O Be7 6. Re1 b5",
};
for (const [color, line] of Object.entries(repertoire)) {
  const event = "Coverage " + color;
  const pgn = '[Event "' + event + '"]\n[Orientation "' + color.toLowerCase() +
    '"]\n[Result "*"]\n\n' + line + " *\n";
  writeFileSync(join(documents, event + ".pgn"), pgn);
  writeFileSync(join(documents, event + ".info"), '{"type":"repertoire","tags":[]}');
}
for (const label of ["idle", "under-search"]) {
  const name = "Navigation " + label;
  const pgn = readFileSync(join(documents, "Coverage White.pgn"), "utf8").replace("Coverage White", name);
  writeFileSync(join(documents, name + ".pgn"), pgn);
  writeFileSync(join(documents, name + ".info"), '{"type":"repertoire","tags":[]}');
}

const digest = async (file) => {
  const hash = createHash("sha256");
  for await (const part of createReadStream(file)) hash.update(part);
  return hash.digest("hex");
};
const browser = (socket, fn, ...args) =>
  evaluate(socket, "(" + fn.toString() + ")(..." + JSON.stringify(args) + ")");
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

async function withApp(app, label, run) {
  const session = app.version + "-" + label;
  const port = ++nextPort;
  const ready = join(work, session + ".ready");
  const stop = join(work, session + ".stop");
  const samples = join(output, session + "-resources.csv");
  const exe = join(process.env.LOCALAPPDATA, app.name, app.name.toLowerCase() + ".exe");
  const wrapper = spawn("pwsh", [
    "-NoProfile", "-File", resolve("scripts/measure-windows-memory.ps1"),
    exe, ready, stop, samples, "-IncludeCpu", "-MemoryGiB", "8",
  ], {
    env: {
      ...process.env,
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
    assert.equal(hardware.cap, 8 * 1024 ** 3);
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
    ...(app === stable && { includeGames: false, requestId: id }),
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
    assert.equal(games.length, 0, "Both engines must return statistics only.");
    const sorted = rows.map((row) => ({
      move: row.move, white: row.white, black: row.black, draw: row.draw,
      total: row.total ?? row.white + row.black + row.draw,
    })).sort((a, b) => a.move.localeCompare(b.move));
    const total = sorted.reduce((n, row) => n + row.total, 0);
    if (test.label === "Ruy Lopez ply 0") assert.ok(total >= 0.99 * expectedGames);
    if (test.label === "Unmatched position") assert.equal(total, 0);
    data[pass].push({ id, label: test.label, depth: test.depth, ms, total, rows: sorted });
    console.log(app.version + " " + id + " " + test.label + ": " + ms + " ms, " + total + " games");
    save();
  }
  return [sessionStarted, Date.now()];
}
const click = (socket, selector, label = null) => until(() => browser(socket, (selector, label) => {
  const button = [...document.querySelectorAll(selector)].find((node) =>
    node.getClientRects().length && (label === null || node.textContent.trim() === label),
  );
  if (!button) return false;
  button.click();
  return true;
}, selector, label), label ?? selector, 25_000);

async function openRepertoire(socket, name, database) {
  await browser(socket, (directory, db, minimum) => {
    sessionStorage.clear();
    localStorage.setItem("document-dir", JSON.stringify(directory));
    localStorage.setItem("reference-database", JSON.stringify(db));
    localStorage.setItem("coverage-min-games", JSON.stringify(minimum));
    location.reload();
  }, documents, database, mode === "gigabase" ? 50 : 2);
  await click(socket, 'a[href="/files"]');
  await click(socket, "span, p", name);
  await until(() => evaluate(socket,
    '[...document.querySelectorAll("button")].some(b=>b.getClientRects().length && b.textContent.trim()==="e4")',
  ), "the native PGN preview", 30_000);
  await click(socket, "button:has(.tabler-icon-zoom-check)");
}
function alias(app, label) {
  const path = join(work, app.name + "-" + label + (app === stable ? ".db3" : ".duckdb"));
  linkSync(app.file, path);
  if (app === stable) linkSync(indexPath(app.file), indexPath(path));
  return path;
}

async function coverage(socket, app, samples, color, data, file) {
  const passes = {};
  data.coverage[color] = passes;
  await click(socket, '[role="tab"]', "Build");
  for (const pass of ["first", "repeat"]) {
    await browser(socket, () => {
      localStorage.removeItem("reference-database");
      window.dispatchEvent(new StorageEvent("storage", {
        key: "reference-database", newValue: null, storageArea: localStorage,
      }));
    });
    await until(() => evaluate(socket,
      'document.querySelector("#topRight")?.innerText.includes("Select a reference database")',
    ), "an empty reference database selection");
    const start = Date.now();
    const calculate = async (file) => {
      const at = performance.now();
      const selection = JSON.stringify(file);
      localStorage.setItem("reference-database", selection);
      window.dispatchEvent(new StorageEvent("storage", {
        key: "reference-database", newValue: selection, storageArea: localStorage,
      }));
      const panel = document.querySelector("#topRight");
      while (performance.now() - at < 11 * 60_000) {
        const text = panel.innerText;
        if (text.includes("Your coverage") && !text.includes("Loading position data...")) {
          const buttons = [...panel.querySelectorAll("button:has(.mantine-Progress-root)")];
          if (buttons.length) {
            const rows = buttons.map((button) => {
              const bar = button.querySelectorAll(".mantine-Progress-root")[1];
              const segment = bar?.querySelector(".mantine-Progress-section");
              return { label: button.firstElementChild?.firstElementChild?.innerText.trim(),
                coveragePct: segment ? Number(segment.getAttribute("aria-valuenow")) : null };
            });
            return { ms: performance.now() - at, text: text.slice(0, 1800), rows };
          }
        }
        await new Promise((resolve) => requestAnimationFrame(resolve));
      }
      throw new Error("The native coverage table did not become ready: " + panel.innerText.slice(0, 800));
    };
    const state = await evaluate(socket, "(" + calculate.toString() + ")(" + JSON.stringify(file) + ")", 12 * 60_000);
    const stop = Date.now();
    await sleep(300);
    passes[pass] = { ...state, resources: resourceUsage(samples, start, stop) };
    console.log(app.version + " " + color + " " + pass + " coverage: " + passes[pass].ms + " ms");
    save();
    await screenshot(socket, app.version + "-coverage-" + color + "-" + pass);
  }
  assert.deepEqual(passes.first.rows, passes.repeat.rows);
}

function boardObservation(fens) {
  const roles = { pawn: "p", knight: "n", bishop: "b", rook: "r", queen: "q", king: "k" };
  const board = [...document.querySelectorAll("#left cg-board")].find((node) => node.getClientRects().length);
  function fen() {
    const squares = new Map();
    for (const el of board.querySelectorAll("piece")) {
      if (el.cgFading || !el.cgKey) continue;
      const role = Object.keys(roles).find((kind) => el.classList.contains(kind));
      if (role) squares.set(el.cgKey, el.classList.contains("white") ? roles[role].toUpperCase() : roles[role]);
    }
    return Array.from({ length: 8 }, (_, r) =>
      [..."abcdefgh"].map((file) => squares.get(file + (8 - r)) ?? "1").join("")
        .replace(/1+/g, (empty) => empty.length),
    ).join("/");
  }
  const trace = window.benchmarkBoard = {
    targets: fens, inputs: [], frames: [], pending: null, step: 0, running: true, fen, database: null,
    viewport: [innerWidth, innerHeight], pixels: [board.clientWidth, board.clientHeight],
  };
  document.addEventListener("keydown", (event) => {
    if (!["ArrowLeft", "ArrowRight"].includes(event.key) || trace.inputs.length >= fens.length) return;
    if (trace.pending) trace.pending.superseded = true;
    const input = { at: performance.now(), direction: event.key, busy: trace.database?.active ?? false };
    trace.inputs.push(input);
    trace.pending = input;
  }, true);
  function frame(time) {
    if (!trace.running) return;
    trace.frames.push(time);
    if (trace.pending && fen() === trace.targets[trace.step]) {
      trace.pending.latency = Math.max(0, performance.now() - trace.pending.at);
      trace.pending = null;
      trace.step++;
    }
    requestAnimationFrame(frame);
  }
  requestAnimationFrame(frame);
  return trace.fen();
}

const navSteps = [1, 2, 3, 4, 5, 6, 5, 4, 5, 6, 5, 4, 3, 2, 1, 0, 1, 0];
const key = (socket, direction, type, repeat = false) => {
  const name = direction > 0 ? "ArrowRight" : "ArrowLeft";
  const code = direction > 0 ? 39 : 37;
  return webViewCommand(socket, "Input.dispatchKeyEvent", {
    type, key: name, code: name, windowsVirtualKeyCode: code, nativeVirtualKeyCode: code, autoRepeat: repeat,
  });
};
async function navigation(socket, app, path, underSearch) {
  // In the upstream compact layout the move controls are visible only on the Moves tab.
  if (app === native) {
    await click(socket, '[role="tab"]', "Moves");
    await click(socket, 'button:has(.tabler-icon-chevrons-left)');
    await browser(socket, () => document.activeElement?.blur());
  } else {
    await click(socket, '[role="tab"]', "Practice");
    await click(socket, '#bottomRight button:has(.tabler-icon-chevrons-left)');
  }
  const positions = ruyFens.map((item) => item.split(" ", 1)[0]);
  const initial = await browser(socket, boardObservation, navSteps.map((step) => positions[step]));
  assert.equal(initial, positions[0]);
  if (underSearch) {
    const input = args(app, path, { fen: sicilianFens[13] }, "navigation-search");
    await browser(socket, (input) => {
      const status = { active: true, started: performance.now() };
      window.benchmarkBoard.database = status;
      window.__TAURI_INTERNALS__.invoke("search_position", input).then(
        (rows) => { status.active = false; status.finished = performance.now(); status.openings = rows[0].length; },
        (error) => { status.active = false; status.error = String(error); },
      );
    }, input);
  }
  for (const [i, ply] of navSteps.entries()) {
    const direction = Math.sign(ply - (navSteps[i - 1] ?? 0));
    const repeat = i > 0 && direction === Math.sign(navSteps[i - 1] - (navSteps[i - 2] ?? 0));
    await key(socket, direction, "rawKeyDown", repeat);
    if (Math.sign((navSteps[i + 1] ?? ply) - ply) !== direction)
      await key(socket, direction, "keyUp");
    const target = i + 1;
    await evaluate(socket, "(async()=>{const end=performance.now()+2000;" +
      "while(window.benchmarkBoard.step<" + target + " && performance.now()<end) " +
      "await new Promise(r=>requestAnimationFrame(r)); return window.benchmarkBoard.step;})()");
    await sleep(22);
  }
  await browser(socket, () => { window.benchmarkBoard.running = false; });
  if (underSearch) await until(() => evaluate(socket, "!window.benchmarkBoard.database?.active"), "the real background search", 180_000);
  // An ongoing timeout or wrong position must be visible in the artifact.
  const data = await evaluate(socket, "({ ...window.benchmarkBoard, fen:window.benchmarkBoard.fen() })");
  data.keysReached = data.inputs.filter((input) => input.latency !== undefined).length;
  assert.equal(data.inputs.length, navSteps.length);
  assert.equal(data.keysReached, navSteps.length);
  assert.equal(data.fen, positions[navSteps.at(-1)]);
  if (underSearch) assert.ok(!data.database.error, data.database.error);
  if (underSearch && mode === "gigabase")
    assert.ok(data.inputs.some((input) => input.busy), "Gigabase work must overlap native input.");
  return data;
}

const fixtures = join(work, "fixture.pgn");
let initialHash;
if (mode === "gigabase") {
  const begun = Date.now();
  execFileSync("curl.exe", ["-fsSL", "--retry", "3", "--output", nativeFile, gigabase], { timeout: 20 * 60_000 });
  initialHash = await digest(nativeFile);
  assert.equal(initialHash, "982242d86f16e72eb6bbf5fdf4ec3dc969615fde765b18935df82b15ae8be91a");
  report.source = { bytes: statSync(nativeFile).size, sha256: initialHash, downloadAndHashMs: Date.now() - begun };
  console.log("Downloaded complete candidate Gigabase: " + JSON.stringify(report.source));
  save();
} else {
  const lines = [
    "1. e4 e5 2. Nf3 Nc6 3. Bb5 a6 4. Ba4 Nf6 5. O-O Be7 6. Re1 b5 7. Bb3 d6",
    "1. e4 c5 2. Nf3 d6 3. d4 cxd4",
    "1. d4 d5 2. c4 e6 3. Nc3",
    "1. Nf3 Nf6 2. g3 g6 3. Bg2",
  ];
  const pgn = Array.from({ length: expectedGames }, (_, i) =>
    '[Event "Benchmark ' + i + '"]\n[White "White ' + i + '"]\n[Black "Black ' + i +
    '"]\n[Date "2022.01.22"]\n[Result "1-0"]\n\n' + lines[i % lines.length] + " 1-0\n\n",
  ).join("");
  writeFileSync(fixtures, pgn);
}

install(native);
await withApp(native, "prepare", async (socket, samples, hardware) => {
  const start = Date.now();
  if (mode === "fixture") {
    await invoke(socket, "convert_pgn", { files: [fixtures], dbPath: nativeFile, title: "Fixture", description: null, timestamp: null });
  }
  const info = await invoke(socket, "get_db_info", { file: nativeFile }, 180_000);
  const stop = Date.now();
  assert.equal(info.game_count, expectedGames);
  await sleep(300);
  report.preparations[native.version] = {
    inputReadyMs: stop - start, info, hardware, resources: resourceUsage(samples, start, stop),
  };
  save();
});
initialHash ??= await digest(nativeFile);
if (focus === "native-navigation") {
  const data = report.runs[native.version] = { coverage: {}, navigation: {} };
  const file = alias(native, "navigation");
  for (const active of [false, true]) {
    const label = active ? "under-search" : "idle";
    await withApp(native, "navigation-" + label, async (socket) => {
      await openRepertoire(socket, "Navigation " + label, null);
      data.navigation[label] = await navigation(socket, native, file, active);
      save();
    });
  }
  assert.equal(await digest(nativeFile), initialHash);
  report.sourcesPreserved = true;
  save();
  process.exit(0);
}
install(stable);
await withApp(stable, "prepare", async (socket, samples, hardware) => {
  const start = Date.now();
  await invoke(socket, "install_reference_database", {
    id: "database-v2-benchmark",
    source: mode === "gigabase" ? nativeFile : fixtures,
    destination: stableFile, title: "Gigabase comparison", description: null,
    extraSources: null, remote: false,
  }, 75 * 60_000);
  const info = await invoke(socket, "get_db_info", { file: stableFile }, 180_000);
  assert.equal(info.game_count, expectedGames);
  const converted = Date.now();
  await search(socket, stable, stableFile, { fen: ruyFens[0], filters: { player1: -1 } }, "prepare-index");
  const indexed = Date.now();
  await sleep(300);
  report.preparations[stable.version] = {
    conversionMs: converted - start, indexMs: indexed - converted, info, hardware,
    conversionResources: resourceUsage(samples, start, converted),
    indexResources: resourceUsage(samples, converted, indexed),
    bytes: statSync(stableFile).size, indexBytes: statSync(indexPath(stableFile)).size,
  };
  console.log("Prepared the full " + expectedGames + " games for both installed backends.");
  save();
});
const sqliteHash = await digest(stableFile);
const indexModified = statSync(indexPath(stableFile)).mtimeMs;

async function collect(app) {
  const data = report.runs[app.version] = { coverage: {}, navigation: {}, resources: {} };
  await withApp(app, "search", async (socket, samples) => {
    if (app === stable) await profileSearches(socket);
    const cold = await measuredSearches(socket, app, cases, "first", data);
    const warm = await measuredSearches(socket, app, [...cases].reverse().concat(cases), "repeat", data);
    await sleep(300);
    data.resources.first = resourceUsage(samples, ...cold);
    data.resources.repeat = resourceUsage(samples, ...warm);
    if (app === stable) data.profile = await evaluate(socket, "window.searchProfile");
    save();
  });
  await withApp(app, "restart", async (socket, samples) => {
    if (app === stable) await profileSearches(socket);
    const first = await measuredSearches(socket, app, cases, "restart", data);
    await sleep(300);
    data.resources.restart = resourceUsage(samples, ...first);
    if (app === stable) data.restartProfile = await evaluate(socket, "window.searchProfile");
    save();
  });
  const initial = new Map(data.first.map((row) => [row.label, row.rows]));
  for (const row of [...data.repeat, ...data.restart]) assert.deepEqual(row.rows, initial.get(row.label));
  assert.deepEqual(initial.get("Transposition 1"), initial.get("Transposition 2"));
  for (const color of Object.keys(repertoire)) {
    const file = alias(app, color);
    await record(app, "coverage " + color, async () => {
      await withApp(app, "coverage-" + color, async (socket, samples) => {
        await openRepertoire(socket, "Coverage " + color, null);
        await click(socket, '[role="tab"]', "Practice");
        if (app === stable) await profileSearches(socket);
        await coverage(socket, app, samples, color, data, file);
        if (app === stable) data.coverage[color].profile = await evaluate(socket, "window.searchProfile");
        save();
      });
    });
  }
  const file = alias(app, "navigation");
  for (const active of [false, true]) {
    const label = active ? "under-search" : "idle";
    await record(app, "navigation " + label, async () => {
      await withApp(app, "navigation-" + label, async (socket) => {
        await openRepertoire(socket, "Navigation " + label, null);
        data.navigation[label] = await navigation(socket, app, file, active);
        save();
      });
    });
  }
}
async function record(app, label, run) {
  try {
    await run();
  } catch (error) {
    report.errors.push({ version: app.version, label, error: error.stack });
    console.error(app.version + " " + label + " " + error.message);
    save();
  }
}
for (const app of [stable, native]) await record(app, "search suite", () => collect(app));

const cache = [];
for (const root of [process.env.LOCALAPPDATA, process.env.APPDATA]) {
  const profile = join(root, "io.github.rgilbery1234.chessora");
  if (!existsSync(profile)) continue;
  for (const name of readdirSync(profile, { recursive: true })) {
    if (String(name).endsWith("opening-statistics-v1.sqlite"))
      cache.push({ name: String(name), bytes: statSync(join(profile, name)).size });
  }
}
report.storage = {
  duckdbBytes: statSync(nativeFile).size,
  sqliteBytes: statSync(stableFile).size,
  indexBytes: statSync(indexPath(stableFile)).size,
  cache,
};
assert.equal(await digest(nativeFile), initialHash, "The original database changed.");
assert.equal(await digest(stableFile), sqliteHash, "The converted SQLite database changed.");
assert.equal(statSync(indexPath(stableFile)).mtimeMs, indexModified, "The existing index was regenerated.");
report.sourcesPreserved = true;
save();
assert.deepEqual(report.errors, []);
