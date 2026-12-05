import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { connect, evaluate, invoke, until } from "./windows-webview.mjs";

assert.equal(process.platform, "win32");
assert.equal(process.env.GITHUB_ACTIONS, "true");
const [stable, candidate, output, recovery] = process.argv.slice(2);
const fromVersion = process.env.CHESSORA_PRESERVE_FROM ?? "0.15.8";
const toVersion = process.env.CHESSORA_PRESERVE_TO ?? "0.15.9";
const verifySearch = process.env.CHESSORA_VERIFY_STABLE_SEARCH === "true";
const profile = join(process.env.APPDATA, "io.github.rgilbery1234.chessora");
const source = join(profile, "Preview acceptance");
const executable = join(process.env.LOCALAPPDATA, "Chessora", "chessora.exe");
const pgn = join(source, "Preserve repertoire.pgn");
const sidecar = join(source, "Preserve repertoire.info");
const file = join(source, "reference.db3");
const index = join(source, "reference.ecsi");
const fen = "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1";
const engineDir = join(profile, "engines");
const engineFile = join(engineDir, "engines.json");
const stored = {
  "piece-set": '"merida"',
  "board-image": '"wood.jpg"',
  "mantine-color-scheme": "dark",
  "reference-database": JSON.stringify(file),
  ...(verifySearch && { "coverage-min-games": "1" }),
  "chessora-update-preferences": JSON.stringify({
    automatic: false,
    notify: true,
    download: false,
    skipped: "",
  }),
  [`deck-${pgn}-0`]: JSON.stringify({
    positions: [
      {
        // The original trainer skips the root. Seed the real card for 2.Nf3
        // so opening the repertoire does not reconcile away a synthetic card.
        fen: verifySearch ? "rnbqkbnr/pppp1ppp/8/4p3/4P3/8/PPPP1PPP/RNBQKBNR w KQkq - 0 2" : fen,
        answer: verifySearch ? "Nf3" : "e4",
        card: {
          due: "2025-01-05T00:00:00.000Z",
          stability: 4,
          difficulty: 5,
          elapsed_days: 0,
          scheduled_days: 4,
          reps: 1,
          lapses: 0,
          state: 2,
          last_review: "2025-01-01T00:00:00.000Z",
        },
      },
    ],
    logs: [],
  }),
};
const tracked = [file, index, pgn, sidecar, engineFile];
const search = (socket) =>
  invoke(socket, "search_position", {
    file,
    query: { position: { type_: "exact", fen } },
    includeGames: false,
    tabId: "preview-acceptance",
  });
const readSettings = (socket) =>
  evaluate(
    socket,
    `Object.fromEntries(${JSON.stringify(Object.keys(stored))}.map(key => [key, localStorage.getItem(key)]))`,
  );

async function withInstallation(installer, version, port, test) {
  execFileSync(resolve(installer), ["/S"], { timeout: 120000 });
  const app = spawn(executable, [], {
    env: {
      ...process.env,
      ...(verifySearch && { CHESSORA_PROFILE_SEARCH: "1" }),
      WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${port} --remote-debugging-address=127.0.0.1`,
    },
    stdio: "ignore",
  });
  const closed = once(app, "close");
  let socket;
  try {
    const target = await until(async () => {
      const tabs = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
      return tabs.find((tab) => tab.type === "page" && tab.webSocketDebuggerUrl);
    }, `Chessora ${version} WebView`);
    socket = await connect(target.webSocketDebuggerUrl);
    await until(() => evaluate(socket, "Boolean(window.__TAURI_INTERNALS__?.invoke)"), "Tauri IPC");
    assert.equal(await invoke(socket, "plugin:app|version", {}), version);
    await test(socket);
  } finally {
    socket?.close();
    if (app.exitCode === null) {
      execFileSync(
        "pwsh",
        [
          "-NoProfile",
          "-Command",
          `$app = Get-Process -Id ${app.pid} -ErrorAction SilentlyContinue; if ($app) { [void]$app.CloseMainWindow(); if (!$app.WaitForExit(10000)) { $app.Kill() } }`,
        ],
        { timeout: 15000 },
      );
    }
    await closed;
  }
}

mkdirSync(source, { recursive: true });
writeFileSync(
  pgn,
  '[Event "Preserve repertoire"]\n[Result "*"]\n\n1. e4 e5' +
    (verifySearch ? " 2. Nf3" : "") +
    " *\n",
);
writeFileSync(sidecar, JSON.stringify({ type: "repertoire", tags: ["Preview acceptance"] }));
let before;
let stats;
let modified;
await withInstallation(stable, fromVersion, 41786, async (socket) => {
  mkdirSync(engineDir, { recursive: true });
  writeFileSync(
    engineFile,
    JSON.stringify([
      {
        type: "local",
        id: "acceptance-engine",
        name: "Acceptance Engine",
        version: "1",
        path: join(engineDir, "acceptance-engine.exe"),
        enabled: false,
      },
    ]),
  );
  await invoke(socket, "install_reference_database", {
    id: "preview-acceptance",
    source: pgn,
    destination: file,
    title: "Reference",
    description: null,
    extraSources: null,
    remote: false,
  });
  stats = await search(socket);
  assert.ok(stats[0].some(({ move }) => move === "e4"));
  before = tracked.map((path) => readFileSync(path));
  modified = statSync(index).mtimeMs;
  await evaluate(
    socket,
    `(${JSON.stringify(Object.entries(stored))}).forEach(([key,value]) => localStorage.setItem(key,value)); true`,
  );
  assert.deepEqual(await readSettings(socket), stored);
});
async function confirmPreservation(socket, expectedSource = "disk") {
  assert.deepEqual(await readSettings(socket), stored);
  if (verifySearch) {
    await evaluate(
      socket,
      "(async()=>{" +
        "const tauri=window.__TAURI_INTERNALS__; window.preservedSearchSource=null;" +
        "const handler=tauri.transformCallback(({payload})=>{" +
        "if (payload[0]==='preview-acceptance') window.preservedSearchSource=payload[1].source; });" +
        "await tauri.invoke('plugin:event|listen',{event:'search_profile',handler,target:{kind:'Any'}});" +
        "return true; })()",
    );
  }
  assert.deepEqual(await search(socket), stats);
  if (verifySearch) {
    const searchSource = await until(
      () => evaluate(socket, "window.preservedSearchSource"),
      "the database search cache source",
    );
    assert.equal(searchSource, expectedSource);
  }
  assert.equal(statSync(index).mtimeMs, modified);
  assert.deepEqual(
    tracked.map((path) => readFileSync(path)),
    before,
  );
}
async function checkCoverage(socket) {
  await evaluate(
    socket,
    "sessionStorage.clear(); localStorage.setItem('document-dir', " +
      JSON.stringify(JSON.stringify(source)) +
      "); location.reload(); true",
  );
  const click = (selector, name = null) =>
    until(
      () =>
        evaluate(
          socket,
          "(() => {" +
            "const items = Array.from(document.querySelectorAll(" +
            JSON.stringify(selector) +
            "));" +
            "const label = " +
            JSON.stringify(name) +
            ";" +
            "const control = items.find(el => el.getClientRects().length && (label === null || el.textContent.trim() === label));" +
            "if (!control) return false; control.click(); return true; })()",
        ),
      name ?? selector,
      25000,
    );
  await click('a[href="/files"]');
  await click("span, p", "Preserve repertoire");
  await until(
    () =>
      evaluate(
        socket,
        '[...document.querySelectorAll("button")].some(el => el.getClientRects().length && el.textContent.trim() === "e4")',
      ),
    "the imported repertoire preview",
  );
  await click("button:has(.tabler-icon-zoom-check)");
  await click('[role="tab"]', "Practice");
  await click('[role="tab"]', "Build");
  await until(
    () =>
      evaluate(
        socket,
        "(() => {" +
          "const panel = document.querySelector('#topRight'); if (!panel || panel.innerText.includes('Loading position data...')) return false;" +
          "const row = [...panel.querySelectorAll('button:has(.mantine-Progress-root)')].find(el=>el.textContent.includes('e4'));" +
          "const coverage = row?.querySelectorAll('.mantine-Progress-root')[1];" +
          "return Boolean(coverage?.querySelector('[role=progressbar][aria-valuenow=\"100\"]')); })()",
      ),
    "the known 100% repertoire coverage",
    25000,
  );
}
const openingIndex = `${file}.openings.sqlite3`;
const openingStatus = (socket) => invoke(socket, "opening_index_status", { file });
let indexed;
let openingModified;
await withInstallation(candidate, toVersion, 41787, async (socket) => {
  await confirmPreservation(socket);
  if (verifySearch) {
    await checkCoverage(socket);
    assert.deepEqual(await readSettings(socket), stored);
  }
  assert.equal((await openingStatus(socket)).phase, "missing");
  await invoke(socket, "start_opening_index", { file, depth: 60 });
  indexed = await until(async () => {
    const status = await openingStatus(socket);
    return ["ready", "failed"].includes(status.phase) && status;
  }, "opening index generation from the preserved database");
  assert.equal(indexed.phase, "ready", indexed.error);
  assert.equal(indexed.processed, 1);
  assert.equal(indexed.positions, 4);
  openingModified = statSync(openingIndex).mtimeMs;
});
await withInstallation(candidate, toVersion, 41789, async (socket) => {
  assert.deepEqual(await openingStatus(socket), indexed);
  await confirmPreservation(socket, "opening-index");
  assert.equal(statSync(openingIndex).mtimeMs, openingModified);
});
if (recovery === "--recovery") {
  await withInstallation(stable, fromVersion, 41788, confirmPreservation);
}
mkdirSync(output, { recursive: true });
writeFileSync(
  join(output, "stable-profile-preserved.json"),
  JSON.stringify(
    {
      from: fromVersion,
      to: toVersion,
      database: true,
      indexReused: true,
      repertoire: true,
      training: true,
      boardPreferences: true,
      updatePreferences: true,
      engineConfiguration: true,
      openingIndex: indexed,
      openingIndexReused: true,
      ...(verifySearch && { persistentSearchCacheReused: true, coverage: true }),
      ...(recovery === "--recovery" && { recoveryVersion: fromVersion }),
    },
    null,
    2,
  ),
);
console.log("Verified the preserved Windows profile, opening index generation and recovery.");
