import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { createReadStream, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { largePgn } from "./large-pgn-fixture.mjs";
import { powershell, stageStableFeed } from "./stable-candidate-feed-windows.mjs";
import { connect, evaluate, invoke, until, webViewCommand } from "./windows-webview.mjs";

assert.equal(process.platform, "win32");
assert.equal(process.env.GITHUB_ACTIONS, "true", "Use a disposable Windows runner.");
const [mode, draft, baseline, stockfish] = process.argv.slice(2);
assert.ok(["fixture", "gigabase"].includes(mode));
const full = mode === "gigabase";
const previous = "0.16.2";
const next = "0.16.3";
const totalGames = full ? 10_235_596 : 120;
const output = resolve("stable-verification");
const work = join(process.env.RUNNER_TEMP, "Chessora Stable verification");
const profile = join(process.env.APPDATA, "io.github.rgilbery1234.chessora");
const executable = join(process.env.LOCALAPPDATA, "Chessora", "chessora.exe");
const engineConfig = join(profile, "engines", "engines.json");
const documents = join(profile, "Verified repertoires");
const title = "Large repertoire regression";
const pgn = join(documents, title + ".pgn");
const metadata = join(documents, title + ".info");
const db = join(work, "Gigabase.db3");
const v5 = join(work, "Gigabase.ecsi");
const openingIndex = db + ".openings.sqlite3";
const bloom = db + ".novelty.bloom";
const fixture = largePgn(360);
const rootFen = "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1";
const reviewFen = "rnbqkbnr/pppp1ppp/8/4p3/4P3/8/PPPP1PPP/RNBQKBNR w KQkq - 0 2";
const novelFen = "1nbqkbnr/1ppppppp/r7/p7/7P/4P2R/PPPP1PP1/RNBQKBN1 b Qk - 0 3";
const learnedFen = full
  ? "r2q1kr1/pppbbppp/2n1pn2/8/2QPP3/5BN1/PP3PPP/RNB2KR1 w - - 53 38"
  : "rnbqkbnr/pppppppp/8/8/8/7P/PPPPPPP1/RNBQKBNR b KQkq - 0 1";
const files = [db, v5, openingIndex, bloom, pgn, metadata, engineConfig];
const review = "2025-01-01T00:00:00.000Z";
const card = {
  due: "2025-01-08T00:00:00.000Z",
  stability: 7,
  difficulty: 5,
  elapsed_days: 4,
  scheduled_days: 7,
  reps: 3,
  lapses: 1,
  state: 2,
  last_review: review,
};
const deckKey = `deck-${pgn}-0`;
const log = { ...card, fen: reviewFen, rating: 3, review };
const preferences = {
  "document-dir": documents,
  "reference-database": db,
  "board-image": "wood.jpg",
  "piece-set": "merida",
  "mantine-color-scheme": "dark",
  "coverage-min-games": 20,
  "chessora-update-preferences": { automatic: true, notify: true, download: false, skipped: "" },
};
const populated = {
  ...preferences,
  [deckKey]: { positions: [{ fen: reviewFen, answer: "Nf3", card }], logs: [log] },
};
const report = { mode, totalGames, fixtureMoves: fixture.moveCount, tests: {} };
for (const directory of [output, work, documents, join(profile, "engines")])
  mkdirSync(directory, { recursive: true });
const save = () => writeFileSync(join(output, "regression.json"), JSON.stringify(report, null, 2));
const browser = (socket, fn, ...args) => evaluate(socket, `(${fn})(...${JSON.stringify(args)})`);
const manifest = JSON.parse(readFileSync(join(draft, "latest.json"), "utf8"));
const installer = join(draft, `Chessora_${next}_x64-setup.exe`);
assert.equal(manifest.version, next);
assert.match(manifest.notes, /Move navigation stays more responsive/);

async function sha256(file) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest("hex");
}
async function snapshot() {
  const data = {};
  for (const file of files) {
    const { mtimeMs, size } = statSync(file);
    data[file] = { bytes: size, mtimeMs, sha256: await sha256(file) };
  }
  return data;
}
const readSettings = (socket) =>
  browser(
    socket,
    (keys) =>
      Object.fromEntries(
        keys.map((key) => {
          const value = localStorage.getItem(key);
          return [key, key === "mantine-color-scheme" ? value : JSON.parse(value)];
        }),
      ),
    Object.keys(populated),
  );
const seedSettings = (socket) =>
  browser(
    socket,
    (settings) => {
      for (const [key, value] of Object.entries(settings)) {
        localStorage.setItem(key, key === "mantine-color-scheme" ? value : JSON.stringify(value));
      }
      return true;
    },
    populated,
  );

let port = 41820;
async function withApp(version, phase, feed, run) {
  const ready = join(work, phase + ".ready");
  const stop = join(work, phase + ".stop");
  const samples = join(output, phase + "-memory.csv");
  const debug = `http://127.0.0.1:${++port}/json/list`;
  const app = spawn(
    "pwsh",
    [
      "-NoProfile",
      "-File",
      resolve("scripts/measure-windows-memory.ps1"),
      executable,
      ready,
      stop,
      samples,
      "-IncludeCpu",
    ],
    {
      stdio: "inherit",
      env: {
        ...process.env,
        ...feed.env,
        CHESSORA_PROFILE_SEARCH: "1",
        WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${port} --remote-debugging-address=127.0.0.1`,
      },
    },
  );
  const finished = once(app, "exit");
  let socket;
  try {
    const hardware = await until(
      () => JSON.parse(readFileSync(ready, "utf8")),
      phase + " memory job",
    );
    assert.equal(hardware.cap, 8 * 2 ** 30);
    report.hardware = hardware;
    const target = await until(async () => {
      const list = await (await fetch(debug)).json();
      return list.find((tab) => tab.type === "page" && tab.webSocketDebuggerUrl);
    }, phase + " WebView");
    socket = await connect(target.webSocketDebuggerUrl);
    await until(
      () => evaluate(socket, "Boolean(window.__TAURI_INTERNALS__?.invoke)"),
      "native IPC",
    );
    assert.equal(await invoke(socket, "plugin:app|version", {}), version);
    await run(socket, hardware);
    return hardware;
  } catch (error) {
    if (socket?.readyState === WebSocket.OPEN) {
      const text = await evaluate(socket, "document.body.innerText.slice(0, 3000)").catch(() => "");
      writeFileSync(join(output, phase + "-failure.txt"), error.stack + "\n" + text);
    }
    throw error;
  } finally {
    socket?.close();
    powershell(
      "Get-Process chessora -ErrorAction SilentlyContinue | ForEach-Object { [void]$_.CloseMainWindow() }",
    );
    try {
      await until(
        () => !powershell("(Get-Process chessora -ErrorAction SilentlyContinue).Id"),
        "Chessora to close cleanly",
        12_000,
      );
    } finally {
      writeFileSync(stop, "");
      assert.equal((await finished)[0], 0);
      save();
    }
  }
}

async function listen(socket) {
  await browser(socket, async () => {
    window.releaseProfiles = [];
    const tauri = window.__TAURI_INTERNALS__;
    const handler = tauri.transformCallback(({ payload }) => window.releaseProfiles.push(payload));
    await tauri.invoke("plugin:event|listen", {
      event: "search_profile",
      handler,
      target: { kind: "Any" },
    });
    return true;
  });
}
async function search(socket, label, fen, type = "exact", opening, options = {}) {
  const rows = await invoke(
    socket,
    "search_position",
    {
      file: db,
      tabId: label,
      query: { position: { type_: type, fen }, ...options },
      opening,
      includeGames: false,
    },
    420_000,
  );
  const profile = await until(
    () => browser(socket, (id) => window.releaseProfiles.find(([tag]) => tag === id)?.[1], label),
    "search profile " + label,
  );
  return { rows, profile };
}
const status = (socket, type) => invoke(socket, type + "_status", { file: db });
async function build(socket, type, options, timeout) {
  await invoke(socket, "start_" + type, { file: db, ...options });
  let last = 0;
  const result = await until(
    async () => {
      const state = await status(socket, type);
      if (Date.now() - last > 60_000) {
        console.log(type, state.phase, state.processed, "/", state.total);
        last = Date.now();
      }
      return ["ready", "failed"].includes(state.phase) && state;
    },
    type + " ready",
    timeout,
  );
  assert.equal(result.phase, "ready", result.error);
  assert.equal(result.processed, totalGames);
  return result;
}
async function click(socket, selector, label) {
  await until(
    () =>
      browser(
        socket,
        (selector, label) => {
          const item = [...document.querySelectorAll(selector)].find(
            (element) =>
              element.getClientRects().length &&
              !element.disabled &&
              (!label || element.textContent.trim() === label),
          );
          if (!item) return false;
          item.click();
          return true;
        },
        selector,
        label ?? null,
      ),
    label ?? selector,
  );
}
const button = "#bottomRight button";
const waitText = (socket, text) =>
  until(() => browser(socket, (value) => document.body.innerText.includes(value), text), text);

function boardFen() {
  const map = new Map();
  const roles = { pawn: "p", knight: "n", bishop: "b", rook: "r", queen: "q", king: "k" };
  for (const piece of document.querySelectorAll("#left cg-board piece")) {
    if (piece.cgFading || !piece.cgKey) continue;
    const role = Object.keys(roles).find((role) => piece.classList.contains(role));
    if (!role || map.has(piece.cgKey)) return "";
    map.set(
      piece.cgKey,
      piece.classList.contains("white") ? roles[role].toUpperCase() : roles[role],
    );
  }
  return Array.from({ length: 8 }, (_, rank) =>
    Array.from("abcdefgh", (file) => map.get(file + (8 - rank)) || "1")
      .join("")
      .replace(/1+/g, (gap) => gap.length),
  ).join("/");
}

async function openRepertoire(socket) {
  await evaluate(socket, 'location.assign("/files"); true');
  await until(
    () =>
      browser(
        socket,
        (title) => {
          if (location.pathname !== "/files") return false;
          const file = [...document.querySelectorAll("span,p")].find(
            (item) => item.textContent === title,
          );
          if (!file) return false;
          file.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
          return true;
        },
        title,
      ),
    "opening the 360-variation PGN from Files",
  );
  await until(
    () =>
      evaluate(
        socket,
        `document.querySelectorAll('#bottomRight button').length >= ${fixture.moveCount} &&
       Boolean(document.querySelector('#topRight [role=tab][id$=tab-practice]'))`,
      ),
    "all variations and the Practice tab",
    120_000,
  );
  await listen(socket);
}

async function navigate(socket) {
  const fens = fixture.mainFens;
  const board = (fen) =>
    until(async () => (await browser(socket, boardFen)) === fen, "the expected board");
  await click(socket, button + ":has(.tabler-icon-chevrons-left)");
  await board(fens[0]);
  await evaluate(
    socket,
    `document.activeElement?.blur(); window.sawAnimation = false;
    clearInterval(window.animationProbe);
    window.animationProbe = setInterval(() => {
      window.sawAnimation ||= Boolean(document.querySelector("#left cg-board piece.anim"));
    }, 10); true`,
  );
  const begin = performance.now();
  for (const [key, count, expected] of [
    ["ArrowRight", 14, fens[14]],
    ["ArrowLeft", 10, fens[4]],
  ]) {
    const code = key === "ArrowRight" ? 39 : 37;
    for (let i = 0; i < count; i++) {
      await webViewCommand(socket, "Input.dispatchKeyEvent", {
        type: "rawKeyDown",
        key,
        code: key,
        autoRepeat: i > 0,
        windowsVirtualKeyCode: code,
      });
      await sleep(32);
    }
    await webViewCommand(socket, "Input.dispatchKeyEvent", {
      type: "keyUp",
      key,
      code: key,
      windowsVirtualKeyCode: code,
    });
    await board(expected);
  }
  for (let i = 0; i < 6; i++) {
    const main = i % 2 === 1;
    await until(
      () =>
        browser(
          socket,
          (san) => {
            const move = [...document.querySelectorAll("#bottomRight button")].find(
              (item) => item.textContent.trim().replace(/^[♗♝]/, "B") === san,
            );
            if (!move) return false;
            move.click();
            return true;
          },
          main ? "Bb5" : "Bc4",
        ),
      "variation selection",
    );
    await board(main ? fens[5] : fixture.italianFen);
  }
  assert.equal(
    await evaluate(socket, "clearInterval(window.animationProbe); window.sawAnimation"),
    true,
  );
  assert.equal(
    await evaluate(
      socket,
      `(() => {
    const left = document.querySelector("#left").getBoundingClientRect();
    const moves = document.querySelector("#bottomRight").getBoundingClientRect();
    return left.width > 0 && moves.width > 0 && left.right <= moves.left + 2;
  })()`,
    ),
    true,
    "the original side-by-side workspace is visible",
  );
  return {
    inputs: 30,
    wallMs: performance.now() - begin,
    finalBoard: await browser(socket, boardFen),
  };
}

async function automateRestartPrompt(socket) {
  await browser(socket, () => {
    window.releaseConfirmationCount = 0;
    const nativeFetch = window.fetch;
    window.fetch = function (input, options) {
      const url = new URL(input instanceof Request ? input.url : input, location.href);
      const ipc = url.protocol === "ipc:" || url.hostname === "ipc.localhost";
      if (ipc && decodeURIComponent(url.pathname) === "/plugin:dialog|ask") {
        const args = JSON.parse(options.body);
        if (
          args.title === "Restart Chessora" &&
          args.message === "Install the verified Chessora update and restart now?"
        ) {
          const accepted = ++window.releaseConfirmationCount === 2;
          return Promise.resolve(
            new Response(JSON.stringify(accepted), {
              headers: { "Tauri-Response": "ok", "Content-Type": "application/json" },
            }),
          );
        }
      }
      return nativeFetch.call(this, input, options);
    };
    return true;
  });
}

const source = join(work, full ? "Lumbra.duckdb" : "fixture.pgn");
if (full) {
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
    { timeout: 25 * 60_000 },
  );
  report.sourceSha256 = await sha256(source);
  assert.equal(
    report.sourceSha256,
    "982242d86f16e72eb6bbf5fdf4ec3dc969615fde765b18935df82b15ae8be91a",
  );
} else {
  writeFileSync(
    source,
    Array.from(
      { length: totalGames },
      (_, n) =>
        `[Event "Fixture ${n}"]\n[White "W${n}"]\n[Black "B${n}"]\n[Result "1-0"]\n\n1. e4 e5 2. Nf3 Nc6 3. Bb5 a6 1-0\n\n`,
    ).join(""),
  );
}

assert.equal(
  await sha256(baseline),
  "012fa29a3fc01f0dcb504ad4f7589a632e31d3fbd85095e2dc74475f0dc13f3f",
);
execFileSync(resolve(baseline), ["/S"], { timeout: 180_000 });
writeFileSync(pgn, fixture.source);
writeFileSync(metadata, '{"type":"repertoire","tags":["Stable upgrade verification"]}');
writeFileSync(
  engineConfig,
  JSON.stringify([
    {
      type: "local",
      id: "acceptance-stockfish",
      name: "Stockfish",
      version: "17.1",
      path: resolve(stockfish),
      loaded: true,
      settings: [
        { name: "Threads", value: 1 },
        { name: "Hash", value: 32 },
      ],
    },
  ]),
);

const feed = await stageStableFeed(work, manifest, installer);
try {
  let diskResult, learnedResult, seededSettings;
  await withApp(previous, "prepare", feed, async (socket) => {
    await until(
      () => feed.requests.manifest > 0,
      "v0.16.2 startup reaches the isolated Stable feed",
    );
    await listen(socket);
    console.log("Converting the reference database on installed Chessora " + previous);
    const started = Date.now();
    await invoke(
      socket,
      "install_reference_database",
      {
        id: "stable-upgrade-gigabase",
        source,
        destination: db,
        title: full ? "Lumbra’s Gigabase" : "Stable fixture",
        description: null,
        extraSources: null,
        remote: false,
      },
      85 * 60_000,
    );
    report.tests.convertMs = Date.now() - started;
    assert.equal(
      (await invoke(socket, "get_db_info", { file: db }, 180_000)).game_count,
      totalGames,
    );
    diskResult = await search(socket, "prime-disk", rootFen, "partial");
    assert.equal(diskResult.profile.source, "scan");
    assert.ok(diskResult.rows[0].length);
    learnedResult = await search(socket, "prime-learned", learnedFen, "exact", "learn");
    assert.equal(learnedResult.profile.source, "scan");
    report.tests.opening = await build(
      socket,
      "opening_index",
      { depth: 60, capacity: 20_000_000 },
      85 * 60_000,
    );
    assert.equal(report.tests.opening.capacity, 20_000_000);
    if (full) assert.equal(report.tests.opening.positions, 20_000_000);
    report.tests.bloom = await build(socket, "novelty_filter", {}, 40 * 60_000);
    const novel = await search(socket, "before-novel", novelFen);
    assert.equal(novel.profile.source, "novelty-filter");
    assert.deepEqual(novel.rows, [[], []]);
    await seedSettings(socket);
    await openRepertoire(socket);
    report.tests.beforeNavigation = await navigate(socket);
    seededSettings = await readSettings(socket);
    assert.ok(
      seededSettings[deckKey].positions.some(
        (entry) =>
          entry.fen === reviewFen &&
          entry.card.reps === 3 &&
          new Date(entry.card.last_review).toISOString() === review,
      ),
    );
    assert.equal(seededSettings[deckKey].logs.length, 1);
    assert.equal(readFileSync(pgn, "utf8"), fixture.source);
  });

  report.before = await snapshot();
  save();
  assert.equal(feed.requests.installer, 0, "The staged feed was inactive during data preparation.");
  feed.enable();
  await withApp(previous, "upgrade", feed, async (socket, hardware) => {
    await waitText(socket, "Latest available version: " + next);
    await waitText(socket, manifest.notes.trim().split(/\r?\n/)[0]);
    assert.ok(feed.requests.manifest > 1, "The release was detected at startup.");
    await click(socket, '[role="dialog"] button', "Download and install");
    await waitText(socket, "Download verified. Chessora is ready to install the update.");
    assert.equal(await invoke(socket, "plugin:app|version", {}), previous);
    // Drive only the confirmation response in this disposable WebView. Startup,
    // signature verification, file saving, installation and restart use native code.
    await automateRestartPrompt(socket);
    await click(socket, '[role="dialog"] button', "Install and restart");
    await until(
      () => evaluate(socket, "window.releaseConfirmationCount === 1"),
      "the declined restart prompt",
    );
    assert.equal(await invoke(socket, "plugin:app|version", {}), previous);
    await click(socket, '[role="dialog"] button', "Install and restart");
    await until(
      () => {
        const version = powershell(
          "(Get-Item (Join-Path $env:LOCALAPPDATA 'Chessora/chessora.exe')).VersionInfo.ProductVersion",
        );
        return version === next || version === next + ".0";
      },
      "installed executable v" + next,
      180_000,
    );
    await until(
      () =>
        powershell("(Get-Process chessora -ErrorAction SilentlyContinue).Id")
          .split(/\s+/)
          .some((pid) => Number(pid) > 0 && Number(pid) !== hardware.pid),
      "automatic restart",
      180_000,
    );
    report.tests.update = {
      from: previous,
      to: next,
      signatureVerified: true,
      confirmation: "decline and approval supplied by the test driver",
      automaticRestart: true,
    };
  });

  await withApp(next, "verify", feed, async (socket) => {
    assert.deepEqual(await readSettings(socket), seededSettings);
    assert.deepEqual(await status(socket, "opening_index"), report.tests.opening);
    assert.deepEqual(await status(socket, "novelty_filter"), report.tests.bloom);
    await listen(socket);
    const openings = await search(socket, "existing-opening", rootFen);
    assert.equal(openings.profile.source, "opening-index");
    assert.ok(openings.rows[0].some(({ move }) => move === "e4"));
    const cached = await search(socket, "existing-disk", rootFen, "partial");
    assert.equal(cached.profile.source, "disk");
    assert.deepEqual(cached.rows, diskResult.rows);
    const learned = await search(socket, "existing-learned", learnedFen);
    assert.equal(learned.profile.source, "repertoire-index");
    assert.deepEqual(learned.rows, learnedResult.rows);
    const novel = await search(socket, "existing-bloom", novelFen);
    assert.equal(novel.profile.source, "novelty-filter");
    assert.deepEqual(novel.rows, [[], []]);
    const v5Search = await search(socket, "existing-v5", reviewFen, "partial");
    assert.equal(v5Search.profile.source, "scan");
    assert.ok(v5Search.rows[0].length);
    report.tests.searchSources = [openings, cached, learned, novel, v5Search].map(
      (result) => result.profile.source,
    );
    await openRepertoire(socket);
    await click(socket, "#topRight [role=tab][id$=tab-build]");
    await until(
      () =>
        evaluate(
          socket,
          `window.releaseProfiles.some(([id, p]) =>
      id.endsWith(":build-prefetch") && p.purpose === "prefetch-cached" &&
      ["opening-index", "memory", "disk", "repertoire-index"].includes(p.source))`,
        ),
      "Build mode predictive prefetch against the existing indexes",
      90_000,
    );
    report.tests.prefetch = true;
    const engine = { engine: "release-stockfish", tab: "release-regression" };
    void invoke(
      socket,
      "get_best_moves",
      {
        id: engine.engine,
        engine: resolve(stockfish),
        tab: engine.tab,
        goMode: { t: "Infinite" },
        options: {
          fen: rootFen,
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
      async () => (await invoke(socket, "get_engine_logs", engine)).length > 5,
      "live Stockfish",
    );
    try {
      report.tests.afterNavigation = await navigate(socket);
    } finally {
      await invoke(socket, "kill_engines", { tab: engine.tab });
    }
    assert.deepEqual(await readSettings(socket), seededSettings);
  });
  report.after = await snapshot();
  assert.deepEqual(
    report.after,
    report.before,
    "Database, indexes, filter, repertoire and engine settings must remain identical.",
  );
  assert.ok(feed.requests.installer > 0);
  report.tests.requests = feed.requests;
  report.tests.preserved = true;
  console.log(
    `${previous} → ${next}: signed in-app upgrade and ${totalGames}-game regression passed.`,
  );
} finally {
  feed.close();
  save();
}
