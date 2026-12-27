import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { createReadStream, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { Chess } from "chessops/chess";
import { makeFen, parseFen } from "chessops/fen";
import { parseSan } from "chessops/san";
import { connect, evaluate, invoke, until } from "./windows-webview.mjs";

assert.equal(process.platform, "win32");
assert.equal(process.env.GITHUB_ACTIONS, "true", "Run in a disposable Windows account.");
const [installer, version, artifacts = "latency-results"] = process.argv.slice(2);
const exposesCacheProfile = version !== "0.15.8";
const output = resolve(artifacts);
const suite = join(process.env.RUNNER_TEMP, "Chessora latency");
const database = join(suite, "Gigabase.db3");
const index = join(suite, "Gigabase.ecsi");
const documentDir = join(suite, "repertoires");
const pgn = join(documentDir, "Performance repertoire.pgn");
const pgnSource =
  '[Event "Performance repertoire"]\n[Result "*"]\n\n1. e4 e5 2. Nf3 Nc6 3. Bb5 a6 4. Ba4 Nf6 5. O-O Be7 6. Re1 b5 7. Bb3 d6 8. c3 O-O 9. h3 Nb8 10. d4 Nbd7 11. c4 c6 12. Nc3 Bb7 13. a3 Re8 14. Ba2 Bf8 15. Be3 Qc7 *\n';
const expectedGames = 10_235_596;
const results = { version, expectedGames, passes: {} };
const save = () => writeFileSync(join(output, "results.json"), JSON.stringify(results, null, 2));
mkdirSync(output, { recursive: true });
mkdirSync(documentDir, { recursive: true });
writeFileSync(pgn, pgnSource);
writeFileSync(join(documentDir, "Performance repertoire.info"), '{"type":"repertoire","tags":[]}');

const fens = (line) => {
  const position = Chess.default();
  return [
    makeFen(position.toSetup()),
    ...line.split(" ").map((san) => {
      const move = parseSan(position, san);
      assert.ok(move, san);
      position.play(move);
      return makeFen(position.toSetup());
    }),
  ];
};
const ruy = fens(
  "e4 e5 Nf3 Nc6 Bb5 a6 Ba4 Nf6 O-O Be7 Re1 b5 Bb3 d6 c3 O-O h3 Nb8 d4 Nbd7 c4 c6 Nc3 Bb7 a3 Re8 Ba2 Bf8 Be3 Qc7",
);
const transpositions = ["Nf3 Nf6 g3 g6", "g3 g6 Nf3 Nf6"].map((line) => fens(line).at(-1));
assert.notEqual(transpositions[0], transpositions[1]);
const cases = [
  ...[0, 1, 2, 4, 8, 12, 16, 20, 24, 30].map((ply) => ({
    label: `Ruy Lopez ply ${ply}`,
    fen: ruy[ply],
  })),
  { label: "Rare flank opening", fen: fens("h4 a5 Rh3 Ra6").at(-1) },
  { label: "Unmatched custom position", fen: "QQ6/8/1QQ5/8/8/7k/4K3/8 w - - 0 1" },
  ...transpositions.map((fen, n) => ({ label: `Transposition ${n + 1}`, fen })),
  { label: "Result filter", fen: ruy[4], filters: { wanted_result: "whitewon" } },
  {
    label: "Date filter",
    fen: ruy[4],
    filters: { start_date: "2020.01.01", end_date: "2023.12.31" },
  },
  { label: "Player filter", fen: ruy[4], filters: { player1: 1 } },
];
for (const { fen } of cases) Chess.fromSetup(parseFen(fen).unwrap()).unwrap();
const root = cases[0];
const startApp = async (name, port) => {
  const prefix = join(suite, `${version}-${name}`);
  const ready = `${prefix}.ready`;
  const stop = `${prefix}.stop`;
  const samples = join(output, `${version}-${name}.csv`);
  const wrapper = spawn(
    "pwsh",
    [
      "-NoProfile",
      "-File",
      resolve("scripts/measure-windows-memory.ps1"),
      join(process.env.LOCALAPPDATA, "Chessora", "chessora.exe"),
      ready,
      stop,
      samples,
      "-IncludeCpu",
    ],
    {
      env: {
        ...process.env,
        CHESSORA_PROFILE_SEARCH: "1",
        WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${port} --remote-debugging-address=127.0.0.1`,
      },
      stdio: "inherit",
      windowsHide: true,
    },
  );
  const exited = once(wrapper, "exit");
  let socket;
  const close = async () => {
    socket?.close();
    writeFileSync(stop, "");
    assert.equal((await exited)[0], 0);
  };
  try {
    const hardware = await until(() => JSON.parse(readFileSync(ready)), "the Windows job");
    assert.equal(hardware.cap, 8 * 1024 ** 3);
    const target = await until(async () => {
      const tabs = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
      return tabs.find((tab) => tab.type === "page" && tab.webSocketDebuggerUrl);
    }, "native WebView");
    socket = await connect(target.webSocketDebuggerUrl);
    await until(() => evaluate(socket, "Boolean(window.__TAURI_INTERNALS__?.invoke)"), "Tauri IPC");
    assert.equal(await invoke(socket, "plugin:app|version", {}), version);
    return { socket, hardware, samples, close };
  } catch (error) {
    await close();
    throw error;
  }
};
const listen = (socket) =>
  evaluate(
    socket,
    `(async () => {
  const tauri = window.__TAURI_INTERNALS__;
  window.searchTrace = [];
  for (const event of ["search_progress", "search_profile"]) {
    const handler = tauri.transformCallback(({payload}) => window.searchTrace.push(
      event === "search_profile" ? {event, id: payload[0], ...payload[1]} : {event, ...payload}));
    await tauri.invoke("plugin:event|listen", {event, handler, target: {kind: "Any"}});
  }
  return true;
})()`,
  );
function search(socket, test, id) {
  return invoke(
    socket,
    "search_position",
    {
      file: database,
      tabId: id,
      requestId: id,
      includeGames: false,
      query: { position: { type_: "exact", fen: test.fen }, ...test.filters },
    },
    120_000,
  );
}
async function runCases(socket, list, phase) {
  const rows = [];
  for (const [number, test] of list.entries()) {
    const id = `${phase}-${number}`;
    const start = performance.now();
    const [stats, samples] = await search(socket, test, id);
    assert.equal(samples.length, 0);
    rows.push({
      label: test.label,
      id,
      ms: +(performance.now() - start).toFixed(2),
      games: stats.reduce((total, move) => total + move.white + move.draw + move.black, 0),
      stats: stats.sort((a, b) => a.move.localeCompare(b.move)),
    });
    console.log(`${id} ${test.label}: ${rows.at(-1).ms} ms, ${rows.at(-1).games} games`);
  }
  return rows;
}
function usage(session, start, end) {
  const rows = readFileSync(session.samples, "utf8")
    .trim()
    .split(/\r?\n/)
    .map((row) => row.split(",").map(Number))
    .filter((row) => row.length === 7);
  const window = rows.filter(([time]) => time >= start && time <= end);
  const first = window[0];
  const last = window.at(-1);
  assert.ok(first && last, "Expected native memory samples during the benchmark.");
  return {
    peakWorkingSetMiB: Math.max(...window.map((row) => row[2])) / 1024 ** 2,
    peakPrivateMiB: Math.max(...window.map((row) => row[3])) / 1024 ** 2,
    cpuSeconds: (last[6] - first[6]) / 1e7,
    meanCores: (last[6] - first[6]) / 10000 / (last[0] - first[0]),
    samples: window.length,
  };
}
async function hashFile(path) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}
async function click(socket, selector, label) {
  return until(
    () =>
      evaluate(
        socket,
        `(() => {
    const button = Array.from(document.querySelectorAll(${JSON.stringify(selector)}))
      .find(el => el.getClientRects().length && (${JSON.stringify(label ?? null)} === null ||
        el.textContent.trim() === ${JSON.stringify(label ?? null)}));
    if (!button) return false;
    button.click();
    return true;
  })()`,
      ),
    label ?? selector,
  );
}
async function checkBuildUi(socket) {
  await evaluate(
    socket,
    `
    sessionStorage.clear();
    localStorage.setItem("document-dir", ${JSON.stringify(JSON.stringify(documentDir))});
    localStorage.setItem("reference-database", ${JSON.stringify(JSON.stringify(database))});
    location.reload(); true;
  `,
  );
  await click(socket, 'a[href="/files"]');
  await click(socket, "span, p", "Performance repertoire");
  await until(
    () =>
      evaluate(
        socket,
        'Array.from(document.querySelectorAll("button")).some(el => el.getClientRects().length && el.textContent.trim() === "e4")',
      ),
    "the parsed repertoire preview",
  );
  await click(socket, "button:has(.tabler-icon-zoom-check)");
  await click(socket, '[role="tab"]', "Practice");
  await listen(socket);
  const started = Date.now();
  await click(socket, '[role="tab"]', "Build");
  await until(
    () =>
      evaluate(socket, 'document.querySelector("#topRight").innerText.includes("Your response")'),
    "the Build opening table",
  );
  const openingMs = Date.now() - started;
  // The move heading changes with the side to move and excludes the separate coverage loader.
  const navigation = [];
  for (const [selector, heading] of [
    ["#bottomRight button:has(.tabler-icon-chevron-right)", "Opponent's moves"],
    ["#bottomRight button:has(.tabler-icon-chevron-left)", "Your response"],
    ["#bottomRight button:has(.tabler-icon-chevron-right)", "Opponent's moves"],
  ]) {
    navigation.push(
      await evaluate(
        socket,
        `(async () => {
      const started = performance.now();
      const button = document.querySelector(${JSON.stringify(selector)});
      if (!button) throw new Error("Missing move control");
      button.click();
      let spinner = false;
      let boardMs;
      const target = ${JSON.stringify(heading === "Your response" ? "e2" : "e4")};
      while (performance.now() - started < 15000) {
        const panel = document.querySelector("#topRight");
        const text = panel.innerText;
        if (!text.includes("Your response") && !text.includes("Opponent's moves") &&
            text.includes("Loading position data...")) spinner = true;
        if (boardMs === undefined && Array.from(document.querySelectorAll("#left cg-board piece.white.pawn"))
            .some(piece => !piece.cgFading && piece.cgKey === target)) boardMs = performance.now() - started;
        if (boardMs !== undefined && text.includes(${JSON.stringify(heading)})) {
          return { ms: performance.now() - started, boardMs, spinner };
        }
        await new Promise(resolve => requestAnimationFrame(resolve));
      }
      throw new Error("The Build table did not reflect the current board");
    })()`,
      ),
    );
  }
  const rapidNavigation = await evaluate(
    socket,
    `(async () => {
    const panel = document.querySelector("#topRight");
    const next = document.querySelector("#bottomRight button:has(.tabler-icon-chevron-right)");
    const previous = document.querySelector("#bottomRight button:has(.tabler-icon-chevron-left)");
    const started = performance.now();
    for (const button of [next, next, previous, next, previous, previous, previous])
      { button.click(); await new Promise(resolve => setTimeout(resolve, 20)); }
    while (performance.now() - started < 15000) {
      if (panel.innerText.includes("Your response")) return performance.now() - started;
      await new Promise(resolve => requestAnimationFrame(resolve));
    }
    throw new Error("Rapid navigation did not recover the Build table");
  })()`,
  );
  await until(
    () =>
      evaluate(
        socket,
        '!document.querySelector("#topRight").innerText.includes("Loading position data...")',
      ),
    "repertoire coverage",
    180000,
  );
  return {
    openingMs,
    navigation,
    rapidNavigation,
    coverageMs: Date.now() - started,
    events: await evaluate(socket, "window.searchTrace"),
  };
}

execFileSync(resolve(installer), ["/S"], { timeout: 120_000 });
const initial = await startApp("index", 41781);
let originalHash;
let indexStamp;
try {
  results.hardware = initial.hardware;
  save();
  const start = Date.now();
  await invoke(
    initial.socket,
    "install_reference_database",
    {
      id: "Gigabase",
      source: "https://db.encroissant.org/Lumbra%27s%20GigaBase.duckdb",
      destination: database,
      title: "Gigabase",
      description: null,
      extraSources: null,
      remote: true,
    },
    75 * 60000,
  );
  assert.equal(
    (await invoke(initial.socket, "get_db_info", { file: database })).game_count,
    expectedGames,
  );
  originalHash = await hashFile(database);
  results.importMs = Date.now() - start;
  console.log(`Imported ${expectedGames} games in ${results.importMs} ms including checksum.`);
  await search(initial.socket, { ...root, filters: { player1: -1 } }, "prepare-index");
  indexStamp = statSync(index).mtimeMs;
  results.indexBytes = statSync(index).size;
  save();
} finally {
  await initial.close();
}
const app = await startApp("search", 41782);
try {
  await listen(app.socket);
  const start = Date.now();
  results.passes.first = await runCases(app.socket, cases, "first");
  assert.equal(
    results.passes.first.find((row) => row.label === "Unmatched custom position").games,
    0,
  );
  results.passes.repeated = await runCases(
    app.socket,
    [...cases].reverse().concat(cases),
    "repeat",
  );
  results.resources = usage(app, start, Date.now());
  results.profile = await evaluate(
    app.socket,
    "window.searchTrace.filter(row => row.event === 'search_profile')",
  );
  save();
  const saved = new Map(results.passes.first.map(({ label, stats }) => [label, stats]));
  for (const row of results.passes.repeated) assert.deepEqual(row.stats, saved.get(row.label));
  assert.deepEqual(saved.get("Transposition 1"), saved.get("Transposition 2"));
  if (exposesCacheProfile) {
    assert.ok(
      results.passes.repeated.every(({ id }) =>
        results.profile.some((row) => row.id === id && row.source === "memory"),
      ),
    );
  }
  results.ui = await checkBuildUi(app.socket);
  save();
} finally {
  await app.close();
}
const reopened = await startApp("restart", 41783);
try {
  await listen(reopened.socket);
  results.passes.restart = await runCases(reopened.socket, cases, "restart");
  results.restartProfile = await evaluate(
    reopened.socket,
    "window.searchTrace.filter(row => row.event === 'search_profile')",
  );
  save();
  for (const [index, row] of results.passes.restart.entries()) {
    assert.deepEqual(row.stats, results.passes.first[index].stats);
    if (exposesCacheProfile) {
      assert.ok(
        results.restartProfile.some(
          (profile) => profile.id === row.id && ["disk", "memory"].includes(profile.source),
        ),
      );
    }
  }
  assert.equal(statSync(index).mtimeMs, indexStamp);
  assert.equal(await hashFile(database), originalHash);
  assert.equal(readFileSync(pgn, "utf8"), pgnSource);
  results.sourcesPreserved = true;
  save();
} finally {
  await reopened.close();
}
