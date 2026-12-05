import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { connect, evaluate, invoke, until } from "./windows-webview.mjs";

assert.equal(process.platform, "win32");
assert.equal(process.env.GITHUB_ACTIONS, "true", "Use a disposable Windows runner.");
const tag = /^chessora-check-v(\d+\.\d+\.\d+)-to-v(\d+\.\d+\.\d+)$/.exec(
  process.env.GITHUB_REF_NAME ?? "",
);
assert.ok(tag, "Use a verification tag such as chessora-check-v0.15.7-to-v0.15.8.");
const [, previous, next] = tag;
const repository = "https://github.com/rgilbery1234-ai/en-croissant/releases/download";
const release = (version) => `${repository}/chessora-v${version}`;
const installer = (version) => `Chessora_${version}_x64-setup.exe`;
const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
const runPowerShell = (script) =>
  execFileSync("pwsh", ["-NoProfile", "-Command", script], {
    encoding: "utf8",
    timeout: 15000,
  }).trim();

async function fetchAsset(url) {
  const response = await fetch(url, { signal: AbortSignal.timeout(60000) });
  if (!response.ok) throw new Error(`${url} returned HTTP ${response.status}`);
  return response;
}

const manifest = await (await fetchAsset(`${repository}/chessora-stable/latest.json`)).json();
const versioned = await (await fetchAsset(`${release(next)}/latest.json`)).json();
assert.deepEqual(
  manifest,
  versioned,
  "The Stable pointer must match the tested versioned manifest.",
);
assert.equal(manifest.version, next);
const platform = manifest.platforms["windows-x86_64"];
assert.equal(platform.url, `${release(next)}/${installer(next)}`);
assert.ok(platform.signature && manifest.notes.trim());

const executable = join(process.env.LOCALAPPDATA, "Chessora", "chessora.exe");
const profile = join(process.env.APPDATA, "io.github.rgilbery1234.chessora");
const work = join(profile, "stable-update-acceptance");
mkdirSync(work, { recursive: true });
const bootstrap = join(process.env.RUNNER_TEMP, installer(previous));
const bootstrapBytes = Buffer.from(
  await (await fetchAsset(`${release(previous)}/${installer(previous)}`)).arrayBuffer(),
);
const checksums = await (await fetchAsset(`${release(previous)}/SHA256SUMS.txt`)).text();
assert.ok(
  checksums
    .toLowerCase()
    .includes(`${digest(bootstrapBytes)}  ${installer(previous).toLowerCase()}`),
);
writeFileSync(bootstrap, bootstrapBytes);
execFileSync(bootstrap, ["/S"], { timeout: 120000 });

const launch = () =>
  spawn(executable, [], {
    env: {
      ...process.env,
      CHESSORA_PROFILE_SEARCH: "1",
      WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS:
        "--remote-debugging-port=41778 --remote-debugging-address=127.0.0.1",
    },
    stdio: "ignore",
  });
const pgn = join(work, "repertoire.pgn");
const sidecar = join(work, "repertoire.info");
const database = join(work, "reference.db3");
const index = join(work, "reference.ecsi");
const files = [pgn, sidecar, database, index];
const fen = "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1";
const previousReview = "2025-01-01T00:00:00.000Z";
const due = "2025-01-05T00:00:00.000Z";
const stored = {
  "piece-set": JSON.stringify("merida"),
  "board-image": JSON.stringify("wood.jpg"),
  "mantine-color-scheme": "dark",
  "reference-database": JSON.stringify(database),
  "chessora-update-preferences": JSON.stringify({
    automatic: true,
    notify: true,
    download: false,
    skipped: "",
  }),
  [`deck-${pgn}-0`]: JSON.stringify({
    positions: [
      {
        fen,
        answer: "e4",
        card: {
          due,
          stability: 4,
          difficulty: 5,
          elapsed_days: 0,
          scheduled_days: 4,
          reps: 1,
          lapses: 0,
          state: 2,
          last_review: previousReview,
        },
      },
    ],
    logs: [
      {
        fen,
        rating: 3,
        state: 0,
        due: previousReview,
        stability: 0,
        difficulty: 0,
        elapsed_days: 0,
        last_elapsed_days: 0,
        scheduled_days: 0,
        review: previousReview,
      },
    ],
  }),
};
const keys = Object.keys(stored);
const readSettings = (webview) =>
  evaluate(
    webview,
    `Object.fromEntries(${JSON.stringify(keys)}.map(key => [key, localStorage.getItem(key)]))`,
  );
const search = (webview) =>
  invoke(webview, "search_position", {
    file: database,
    tabId: "stable-update-acceptance",
    includeGames: false,
    query: { position: { type_: "exact", fen } },
  });
async function openWebView() {
  const target = await until(async () => {
    const tabs = await (await fetch("http://127.0.0.1:41778/json/list")).json();
    return tabs.find((tab) => tab.type === "page" && tab.webSocketDebuggerUrl);
  }, "the installed Stable WebView");
  const webview = await connect(target.webSocketDebuggerUrl);
  await until(() => evaluate(webview, "Boolean(window.__TAURI_INTERNALS__?.invoke)"), "Tauri IPC");
  return webview;
}
let app = launch();
let socket;
async function restart() {
  socket.close();
  runPowerShell("Get-Process chessora | ForEach-Object { [void]$_.CloseMainWindow() }");
  await until(
    () => !runPowerShell("(Get-Process chessora -ErrorAction SilentlyContinue).Id"),
    "Chessora to close cleanly",
  );
  app = launch();
  socket = await openWebView();
}

try {
  socket = await openWebView();
  assert.equal(await invoke(socket, "plugin:app|version", {}), previous);
  const firstNote = manifest.notes.trim().split(/\r?\n/)[0];
  await until(
    () =>
      evaluate(
        socket,
        `document.body.innerText.includes(${JSON.stringify(`Latest available version: ${next}`)}) && document.body.innerText.includes(${JSON.stringify(firstNote)})`,
      ),
    "the automatic Stable notification and release notes",
  );

  writeFileSync(pgn, '[Event "Stable update data check"]\n[Result "*"]\n\n1. e4 e5 *\n');
  writeFileSync(sidecar, JSON.stringify({ type: "repertoire", tags: ["Stable acceptance"] }));
  await invoke(socket, "install_reference_database", {
    id: "stable-update-acceptance",
    source: pgn,
    destination: database,
    title: "Reference",
    description: null,
    extraSources: null,
    remote: false,
  });
  const [moves] = await search(socket);
  assert.ok(moves.some((move) => move.move === "e4"));
  const original = files.map((file) => digest(readFileSync(file)));
  const indexModified = statSync(index).mtimeMs;
  await evaluate(
    socket,
    `
    for (const [key, value] of ${JSON.stringify(Object.entries(stored))}) localStorage.setItem(key, value);
    true
  `,
  );
  assert.deepEqual(await readSettings(socket), stored);

  const update = await invoke(socket, "plugin:updater|check", { timeout: 12000 });
  assert.equal(update?.version, next);
  assert.equal(update.body, manifest.notes);
  const download = await evaluate(
    socket,
    `(async () => {
    const tauri = window.__TAURI_INTERNALS__;
    const { promise: progress, resolve } = Promise.withResolvers();
    const callback = tauri.transformCallback(({ message }) => {
      if (message?.event === "Progress") resolve(message.data.chunkLength);
    });
    try {
      const bytesRid = await tauri.invoke("plugin:updater|download", {
        rid: ${update.rid}, timeout: 180000, onEvent: "__CHANNEL__:" + callback
      });
      return { bytesRid, received: await progress };
    } finally {
      tauri.unregisterCallback(callback);
    }
  })()`,
    180000,
  );
  assert.ok(download.received > 0 && download.received <= platform.size);
  assert.equal(await invoke(socket, "plugin:app|version", {}), previous);
  // Exercise the signed Windows installer. Personal acceptance exercises the confirmation dialog.
  void evaluate(
    socket,
    `window.__TAURI_INTERNALS__.invoke("plugin:updater|install", {
    updateRid: ${update.rid}, bytesRid: ${download.bytesRid}
  })`,
  ).catch(() => {});
  await until(
    () =>
      [next, `${next}.0`].includes(
        runPowerShell(
          "(Get-Item (Join-Path $env:LOCALAPPDATA 'Chessora/chessora.exe')).VersionInfo.ProductVersion",
        ),
      ),
    `the installed ${next} executable`,
  );
  await until(
    () =>
      runPowerShell("(Get-Process chessora -ErrorAction SilentlyContinue).Id")
        .split(/\s+/)
        .some((pid) => Number(pid) > 0 && Number(pid) !== app.pid),
    "Chessora to restart",
  );
  // A fresh controlled launch checks the persisted WebView profile even if the updater
  // relaunches the executable without the test runner's local DevTools environment.
  await restart();
  assert.equal(await invoke(socket, "plugin:app|version", {}), next);
  assert.deepEqual(await readSettings(socket), stored);
  assert.deepEqual(await search(socket), [moves, []]);
  if (next === "0.16.0") {
    const status = () => invoke(socket, "opening_index_status", { file: database });
    assert.equal((await status()).phase, "missing");
    await invoke(socket, "start_opening_index", { file: database, depth: 60 });
    const built = await until(async () => {
      const current = await status();
      return ["ready", "failed"].includes(current.phase) && current;
    }, "opening index generation");
    assert.equal(built.phase, "ready", built.error);
    assert.equal(built.processed, 1);
    assert.equal(built.total, 1);
    assert.equal(built.positions, 3);
    const sidecarPath = `${database}.openings.sqlite3`;
    const indexStat = statSync(sidecarPath);
    assert.ok(indexStat.size > 0);
    await restart();
    assert.deepEqual(await status(), built);
    await evaluate(
      socket,
      `(async () => {
        const tauri = window.__TAURI_INTERNALS__;
        const handler = tauri.transformCallback(({ payload }) => {
          if (payload[0] === "stable-update-acceptance") window.stableSearchProfile = payload[1];
        });
        await tauri.invoke("plugin:event|listen", { event: "search_profile", handler, target: { kind: "Any" } });
      })()`,
    );
    assert.deepEqual(await search(socket), [moves, []]);
    const source = await until(
      () => evaluate(socket, "window.stableSearchProfile?.source"),
      "the search profile after restart",
    );
    assert.equal(source, "opening-index");
    assert.equal(statSync(sidecarPath).mtimeMs, indexStat.mtimeMs);
    assert.deepEqual(await readSettings(socket), stored);
    console.log(
      `Generated and reused the ${built.positions}-position opening index after upgrading.`,
    );
  }
  assert.equal(
    statSync(index).mtimeMs,
    indexModified,
    "The compatible database index was rebuilt.",
  );
  assert.deepEqual(
    files.map((file) => digest(readFileSync(file))),
    original,
  );
  console.log(
    `Stable ${previous} verified and installed ${next} from GitHub Releases. Repertoire, database, index, board settings and training progress survived. The existing index was reused.`,
  );
} finally {
  socket?.close();
  if (app.exitCode === null) app.kill();
}
