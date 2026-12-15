import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { powershell, stageStableFeed } from "./stable-candidate-feed-windows.mjs";
import { connect, evaluate, invoke, until, webViewCommand } from "./windows-webview.mjs";

assert.equal(process.platform, "win32");
assert.equal(process.env.GITHUB_ACTIONS, "true", "Use a disposable Windows runner.");
const [mode, baseline = "baseline.exe", signed = "signed"] = process.argv.slice(2);
assert.ok(mode === "draft" || mode === "public");
const previous = "0.16.4";
const next = "0.16.5";
const downloads = "https://github.com/rgilbery1234-ai/en-croissant/releases/download";
const name = `Chessora_${next}_x64-setup.exe`;
const profile = join(process.env.APPDATA, "io.github.rgilbery1234.chessora");
const executable = join(process.env.LOCALAPPDATA, "Chessora", "chessora.exe");
const work = join(process.env.RUNNER_TEMP, `Chessora ${next} ${mode} verification`);
const output = resolve("stable-verification");
for (const dir of [work, output]) mkdirSync(dir, { recursive: true });

const report = { from: previous, to: next, mode };
const save = () => writeFileSync(join(output, "results.json"), JSON.stringify(report, null, 2));
const digest = (file) => createHash("sha256").update(readFileSync(file)).digest("hex");
const browser = (socket, fn, ...args) => evaluate(socket, `(${fn})(...${JSON.stringify(args)})`);
const readJson = (file) => JSON.parse(readFileSync(file, "utf8"));
const readKey = (socket, key) =>
  browser(socket, (key) => JSON.parse(localStorage.getItem(key)), key);
let port = 41880;

async function withApp(version, phase, feed, test) {
  const ready = join(work, phase + ".ready");
  const stop = join(work, phase + ".stop");
  const samples = join(output, phase + "-memory.csv");
  const debug = `http://127.0.0.1:${++port}/json/list`;
  const wrapper = spawn(
    "pwsh",
    [
      "-NoProfile",
      "-File",
      resolve("scripts/measure-windows-memory.ps1"),
      executable,
      ready,
      stop,
      samples,
    ],
    {
      stdio: "inherit",
      env: {
        ...process.env,
        ...feed?.env,
        CHESSORA_PROFILE_SEARCH: "1",
        WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${port} --remote-debugging-address=127.0.0.1`,
      },
    },
  );
  const finished = once(wrapper, "exit");
  let socket;
  try {
    const hardware = await until(() => readJson(ready), phase + " memory job");
    assert.equal(hardware.cap, 8 * 1024 ** 3);
    report.hardware ??= hardware;
    const target = await until(async () => {
      const pages = await (await fetch(debug)).json();
      return pages.find((item) => item.type === "page" && item.webSocketDebuggerUrl);
    }, phase + " WebView");
    socket = await connect(target.webSocketDebuggerUrl);
    await until(
      () => evaluate(socket, "Boolean(window.__TAURI_INTERNALS__?.invoke)"),
      "native IPC",
    );
    assert.equal(await invoke(socket, "plugin:app|version", {}), version);
    await test(socket, hardware);
  } catch (error) {
    if (socket?.readyState === WebSocket.OPEN) {
      const state = await evaluate(socket, "document.body.innerText.slice(0, 2500)").catch(
        () => "",
      );
      writeFileSync(join(output, phase + "-failure.txt"), error.stack + "\n" + state);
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
        "Chessora's normal exit",
      );
      await until(
        () => Number(readFileSync(samples, "utf8").trim().split("\n").at(-1)?.split(",")[1]) === 0,
        "WebView processes to exit",
      );
    } finally {
      writeFileSync(stop, "");
      assert.equal((await finished)[0], 0);
      save();
    }
  }
}

async function click(socket, selector, label, prefix = false) {
  await until(
    () =>
      browser(
        socket,
        (selector, label, prefix) => {
          const item = [...document.querySelectorAll(selector)].find((item) => {
            const content = item.textContent.trim();
            return (
              item.getClientRects().length &&
              !item.disabled &&
              (!label || (prefix ? content.startsWith(label) : content === label))
            );
          });
          if (!item) return false;
          item.click();
          return true;
        },
        selector,
        label ?? null,
        prefix,
      ),
    label ?? selector,
  );
}
const waitText = (socket, label) =>
  until(() => browser(socket, (label) => document.body.innerText.includes(label), label), label);
const install = (file) => execFileSync(resolve(file), ["/S"], { timeout: 180_000 });
const get = async (url) => {
  const response = await fetch(url, { signal: AbortSignal.timeout(30_000) });
  if (!response.ok) throw new Error(`Public release request failed (HTTP ${response.status})`);
  return response.json();
};

async function approveRestart(socket, acceptedAction) {
  await browser(
    socket,
    (acceptedAction) => {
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
            return Promise.resolve(
              new Response(JSON.stringify(++window.releaseConfirmationCount === acceptedAction), {
                headers: { "Tauri-Response": "ok", "Content-Type": "application/json" },
              }),
            );
          }
        }
        return nativeFetch.call(this, input, options);
      };
      return true;
    },
    acceptedAction,
  );
}

async function upgrade(socket, hardware, manifest, testDecline) {
  await waitText(socket, "Latest available version: " + next);
  await waitText(socket, manifest.notes.trim().split(/\r?\n/)[0]);
  await click(socket, '[role="dialog"] button', "Download and install");
  await waitText(socket, "Download verified. Chessora is ready to install the update.");
  assert.equal(await invoke(socket, "plugin:app|version", {}), previous);
  // Drive the response to the native confirmation in this test profile.
  // The updater still checks, downloads, verifies, installs and restarts itself.
  await approveRestart(socket, testDecline ? 2 : 1);
  if (testDecline) {
    await click(socket, '[role="dialog"] button', "Install and restart");
    await until(
      () => evaluate(socket, "window.releaseConfirmationCount === 1"),
      "restart declined",
    );
    assert.equal(await invoke(socket, "plugin:app|version", {}), previous);
  }
  await click(socket, '[role="dialog"] button', "Install and restart");
  await until(
    () => {
      const version = powershell(
        "(Get-Item (Join-Path $env:LOCALAPPDATA 'Chessora/chessora.exe')).VersionInfo.ProductVersion",
      );
      return version === next || version === next + ".0";
    },
    "installed Windows executable v" + next,
    180_000,
  );
  await until(
    () =>
      powershell(
        "(Get-Process chessora -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 }).Id",
      )
        .split(/\s+/)
        .some((pid) => Number(pid) > 0 && Number(pid) !== hardware.pid),
    "a new Chessora window after automatic restart",
    180_000,
  );
  report.upgrade = {
    detectedAtStartup: true,
    verifiedDownload: true,
    automaticRestart: true,
    testedDecline: testDecline,
  };
  save();
  console.log(`Verified the ${mode} signed ${previous} → ${next} update and automatic restart.`);
}

assert.equal(digest(baseline), "d4ed516c4bf79dd851ad730109159eb5c1513b6f8bb54e10ccd3db5c88ac88a1");
install(baseline);

if (mode === "public") {
  const manifest = await get(downloads + "/chessora-stable/latest.json");
  assert.deepEqual(manifest, await get(`${downloads}/chessora-v${next}/latest.json`));
  assert.equal(manifest.version, next);
  assert.equal(manifest.platforms["windows-x86_64"].url, `${downloads}/chessora-v${next}/${name}`);
  report.publicManifest = true;
  await withApp(previous, "public-upgrade", null, (socket, hardware) =>
    upgrade(socket, hardware, manifest, false),
  );
} else {
  await verifyFixture();
}

async function verifyFixture() {
  const manifest = readJson(join(signed, "latest.json"));
  assert.equal(manifest.version, next);
  const feed = await stageStableFeed(work, manifest, join(signed, name));
  const documents = join(profile, "Verified repertoires");
  mkdirSync(documents, { recursive: true });
  mkdirSync(join(profile, "engines"), { recursive: true });
  const title = "Training preservation";
  const pgn = join(documents, title + ".pgn");
  const sidecar = join(documents, title + ".info");
  const engines = join(profile, "engines", "engines.json");
  const db = join(work, "Reference.db3");
  const files = [
    pgn,
    sidecar,
    engines,
    db,
    join(work, "Reference.ecsi"),
    db + ".openings.sqlite3",
    db + ".novelty.bloom",
  ];
  const root = "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1";
  const fork = "rnbqkbnr/pppp1ppp/8/4p3/4P3/8/PPPP1PPP/RNBQKBNR w KQkq - 0 2";
  const novel = "rnbqkbnr/pppppppp/8/8/8/7P/PPPPPPP1/RNBQKBNR b KQkq - 0 1";
  const moveKey = (uci) => fork.split(" ").slice(0, 4).join(" ") + ":" + uci;
  const previousReview = "2025-01-01T00:00:00.000Z";
  const card = {
    due: "2025-01-08T00:00:00.000Z",
    stability: 7,
    difficulty: 5,
    elapsed_days: 4,
    scheduled_days: 7,
    reps: 3,
    lapses: 1,
    state: 2,
    last_review: previousReview,
  };
  const deckKey = `deck-${pgn}-0`;
  const alternativesKey = `repertoire-move-reviews-v1:${pgn}`;
  const settings = {
    "document-dir": documents,
    "reference-database": db,
    "board-image": "wood.jpg",
    "piece-set": "merida",
    "chessora-update-preferences": { automatic: true, notify: true, download: false, skipped: "" },
    [deckKey]: {
      positions: [{ fen: fork, answer: "Nf3", card }],
      logs: [{ ...card, fen: fork, rating: 3, review: previousReview }],
    },
    [alternativesKey]: { [moveKey("f1c4")]: { card: { ...card, reps: 2 }, lastRating: 2 } },
  };
  writeFileSync(
    pgn,
    [
      '[Event "Training preservation"]',
      '[Start "[0]"]',
      '[Result "*"]',
      "",
      "1. e4 e5 2. Nf3 (2. Bc4!? $14 {Keep this note [%cal Gf1c4]} {[%chessora_training alternative]} Bc5 3. d3) Nc6 3. Bb5 a6 *",
      "",
    ].join("\n"),
  );
  writeFileSync(
    sidecar,
    JSON.stringify({ type: "repertoire", tags: ["Stable upgrade verification"] }),
  );
  writeFileSync(
    engines,
    JSON.stringify([
      {
        type: "local",
        id: "saved-engine",
        name: "Saved engine settings",
        version: "17.1",
        path: join(profile, "engines", "saved-engine.exe"),
        loaded: false,
        settings: [
          { name: "Threads", value: 2 },
          { name: "Hash", value: 64 },
        ],
      },
    ]),
  );
  const fixture = join(work, "reference.pgn");
  const count = 12;
  writeFileSync(
    fixture,
    Array.from(
      { length: count },
      (_, index) =>
        `[Event "Reference ${index}"]\n[White "White ${index}"]\n[Black "Black ${index}"]\n[Result "1-0"]\n\n${index % 2 ? "1. e4 e5 2. Nf3 Nc6" : "1. d4 d5 2. c4 e6"} 1-0\n\n`,
    ).join(""),
  );
  report.fixtureGames = count;

  const snapshot = () =>
    Object.fromEntries(
      files.map((file) => [file, { sha256: digest(file), modified: statSync(file).mtimeMs }]),
    );
  const readSettings = (socket) =>
    browser(
      socket,
      (keys) => Object.fromEntries(keys.map((key) => [key, JSON.parse(localStorage.getItem(key))])),
      Object.keys(settings),
    );
  const status = (socket, index) => invoke(socket, index + "_status", { file: db });
  async function build(socket, index, options) {
    await invoke(socket, "start_" + index, { file: db, ...options });
    const result = await until(async () => {
      const current = await status(socket, index);
      return ["ready", "failed"].includes(current.phase) && current;
    }, index + " fixture to finish");
    assert.equal(result.phase, "ready", result.error);
    assert.equal(result.processed, count);
    return result;
  }
  const listen = (socket) =>
    browser(socket, async () => {
      window.preservationSearches = {};
      const tauri = window.__TAURI_INTERNALS__;
      const handler = tauri.transformCallback(({ payload: [tag, profile] }) => {
        window.preservationSearches[tag] = profile.source;
      });
      await tauri.invoke("plugin:event|listen", {
        event: "search_profile",
        handler,
        target: { kind: "Any" },
      });
      return true;
    });
  async function search(socket, query, fen, kind = "exact") {
    const rows = await invoke(socket, "search_position", {
      file: db,
      tabId: query,
      includeGames: false,
      query: { position: { type_: kind, fen } },
    });
    const source = await until(
      () => browser(socket, (query) => window.preservationSearches[query], query),
      query + " search source",
    );
    return { rows, source };
  }
  const tab = (socket, name) => click(socket, "#topRight [role=tab]", name);
  const button = (socket, name, prefix) => click(socket, "#topRight button", name, prefix);
  async function play(socket, from, to) {
    for (const square of [from, to]) {
      const point = await browser(
        socket,
        (square) => {
          const box = document.querySelector("#left cg-board").getBoundingClientRect();
          return {
            x: box.left + (("abcdefgh".indexOf(square[0]) + 0.5) * box.width) / 8,
            y: box.top + ((8.5 - Number(square[1])) * box.height) / 8,
          };
        },
        square,
      );
      const mouse = { ...point, button: "left", clickCount: 1 };
      await webViewCommand(socket, "Input.dispatchMouseEvent", { ...mouse, type: "mousePressed" });
      await webViewCommand(socket, "Input.dispatchMouseEvent", { ...mouse, type: "mouseReleased" });
    }
  }
  async function openRepertoire(socket) {
    await evaluate(socket, 'location.assign("/files"); true');
    await until(
      () =>
        browser(
          socket,
          (name) => {
            if (location.pathname !== "/files") return false;
            const item = [...document.querySelectorAll("span, p")].find(
              (el) => el.textContent === name,
            );
            if (!item) return false;
            item.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
            return true;
          },
          title,
        ),
      "annotated repertoire in Files",
    );
    await tab(socket, "Practice");
    await tab(socket, "Train");
  }

  try {
    let disk;
    await withApp(previous, "prepare", feed, async (socket) => {
      await until(() => feed.requests.manifest > 0, "the old app reaches the isolated feed");
      await invoke(socket, "install_reference_database", {
        id: "stable-upgrade-fixture",
        source: fixture,
        destination: db,
        title: "Small Stable reference",
        description: null,
        extraSources: null,
        remote: false,
      });
      assert.equal((await invoke(socket, "get_db_info", { file: db })).game_count, count);
      await listen(socket);
      disk = await search(socket, "prime", root, "partial");
      assert.equal(disk.source, "scan");
      assert.ok(disk.rows[0].length);
      report.opening = await build(socket, "opening_index", { depth: 60, capacity: 1_000_000 });
      report.bloom = await build(socket, "novelty_filter", {});
      const absent = await search(socket, "absent-before", novel);
      assert.equal(absent.source, "novelty-filter");
      assert.deepEqual(absent.rows, [[], []]);
      await browser(
        socket,
        (settings) => {
          for (const [key, value] of Object.entries(settings))
            localStorage.setItem(key, JSON.stringify(value));
        },
        settings,
      );
      assert.deepEqual(await readSettings(socket), settings);
      await openRepertoire(socket);
      const existingDeck = await until(async () => {
        const deck = await readKey(socket, deckKey);
        return deck?.positions.length > 1 && deck;
      }, "the v0.16.4 Classic deck to synchronize with the fixture");
      assert.deepEqual(existingDeck.positions.find(({ fen }) => fen === fork)?.card, card);
      assert.deepEqual(existingDeck.logs, settings[deckKey].logs);
      settings[deckKey] = existingDeck;
      settings["repertoire-move-training-mode"] = "all";
      await evaluate(
        socket,
        'localStorage.setItem("repertoire-move-training-mode", JSON.stringify("all")); true',
      );
      assert.deepEqual(await readSettings(socket), settings);
    });
    const before = snapshot();
    assert.equal(feed.requests.installer, 0);
    feed.enable();
    await withApp(previous, "candidate-upgrade", feed, (socket, hardware) =>
      upgrade(socket, hardware, manifest, true),
    );
    assert.ok(feed.requests.installer > 0);

    let reviewedClassic;
    await withApp(next, "verify", feed, async (socket) => {
      assert.deepEqual(await readSettings(socket), settings);
      assert.deepEqual(snapshot(), before);
      assert.deepEqual(await status(socket, "opening_index"), report.opening);
      assert.deepEqual(await status(socket, "novelty_filter"), report.bloom);
      await listen(socket);
      const indexed = await search(socket, "read-opening-index", root);
      assert.equal(indexed.source, "opening-index");
      assert.ok(indexed.rows[0].some((move) => move.move === "e4"));
      const cached = await search(socket, "read-existing-cache", root, "partial");
      assert.equal(cached.source, "disk");
      assert.deepEqual(cached.rows, disk.rows);
      const absent = await search(socket, "read-filter", novel);
      assert.equal(absent.source, "novelty-filter");
      assert.deepEqual(absent.rows, [[], []]);
      const fallback = await search(socket, "read-v5", fork, "partial");
      assert.equal(fallback.source, "scan");
      assert.ok(fallback.rows[0].length);
      assert.deepEqual(snapshot(), before);
      report.preserved = true;
      report.searchSources = [indexed, cached, absent, fallback].map(({ source }) => source);
      console.log(
        "Preserved the SQLite database, compatible V5 and opening indexes, Bloom filter, repertoire, engine settings and profile.",
      );

      await openRepertoire(socket);
      assert.deepEqual(await readSettings(socket), settings);
      assert.equal(
        await evaluate(
          socket,
          `Boolean(document.querySelector('#topRight input[aria-haspopup="listbox"]'))`,
        ),
        false,
      );
      await waitText(socket, "Keep this note");
      await until(
        () =>
          browser(socket, () => {
            const move = [...document.querySelectorAll("#bottomRight button")].find((item) =>
              /^(?:B|♗|♝)c4.*⩲/.test(item.textContent.trim()),
            );
            if (!move) return false;
            move.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, button: 2 }));
            return true;
          }),
        "the annotated move in notation",
      );
      await until(
        () => evaluate(socket, 'Boolean(document.querySelector("[role=menu]"))'),
        "the move context menu",
      );
      assert.equal(
        await evaluate(socket, 'Boolean(document.querySelector("[role=menuitemradio]"))'),
        false,
      );
      await webViewCommand(socket, "Input.dispatchKeyEvent", {
        type: "rawKeyDown",
        key: "Escape",
        code: "Escape",
        windowsVirtualKeyCode: 27,
      });

      await button(socket, "Start Practice", true);
      await play(socket, "g1", "f3");
      await waitText(socket, "How difficult was this?");
      await button(socket, "Good", true);
      await button(socket, "Stop");
      reviewedClassic = await readKey(socket, deckKey);
      assert.equal(reviewedClassic.positions.find(({ fen }) => fen === fork)?.card.reps, 4);
      assert.equal(reviewedClassic.logs.length, settings[deckKey].logs.length + 1);
      assert.deepEqual(reviewedClassic.logs.slice(0, -1), settings[deckKey].logs);
      assert.deepEqual(await readKey(socket, alternativesKey), settings[alternativesKey]);
      assert.deepEqual(snapshot(), before);
    });

    await withApp(next, "restart", feed, async (socket) => {
      assert.deepEqual(await readSettings(socket), { ...settings, [deckKey]: reviewedClassic });
      assert.deepEqual(snapshot(), before);
      report.training = {
        classicReviewContinued: true,
        oldAlternativeRecordsPreserved: true,
        oldPGNTagsPreserved: true,
        persistedAfterRestart: true,
      };
      console.log(
        "Restored Classic review, retained both histories and preserved the annotated PGN with its old tags.",
      );
    });
  } finally {
    feed.close();
    save();
  }
}
