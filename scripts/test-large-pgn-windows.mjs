import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { largePgn } from "./large-pgn-fixture.mjs";
import { connect, evaluate, invoke, until, webViewCommand } from "./windows-webview.mjs";

assert.equal(process.platform, "win32");
assert.equal(process.env.GITHUB_ACTIONS, "true");

const [upstream, stable, stockfish, candidate] = process.argv.slice(2).map((path) => resolve(path));
const output = resolve("large-pgn-results");
mkdirSync(output, { recursive: true });
const report = {};
const save = () => writeFileSync(join(output, "results.json"), JSON.stringify(report, null, 2));
const counts = [100, 360, 500, 1000];
const fixtures = counts.map(largePgn);
const digest = (data) => createHash("sha256").update(data).digest("hex");

function installObservers(referenceDb) {
  localStorage.setItem("reference-database", JSON.stringify(referenceDb));
  window.dispatchEvent(
    new StorageEvent("storage", {
      key: "reference-database",
      newValue: JSON.stringify(referenceDb),
      storageArea: localStorage,
    }),
  );
  localStorage.setItem("auto-save", "true");
  const test = (window.largePgnTest = { current: null, expected: [] });
  const fetchOriginal = window.fetch;
  window.fetch = function (input, ...args) {
    if (test.current) {
      const url = new URL(input instanceof Request ? input.url : input, location.href);
      if (url.protocol === "ipc:" || url.hostname === "ipc.localhost") {
        const command = decodeURIComponent(url.pathname.slice(1));
        test.current.ipc[command] = (test.current.ipc[command] ?? 0) + 1;
      }
    }
    return fetchOriginal.call(this, input, ...args);
  };
  const stringify = JSON.stringify;
  JSON.stringify = function (value, ...args) {
    const time = performance.now();
    const result = stringify.call(this, value, ...args);
    if (test.current && result?.length >= 10000) {
      test.current.serialization.push({
        bytes: result.length,
        ms: performance.now() - time,
        kind: value?.state?.root ? "session tree" : value?.children ? "game tree" : "other",
      });
    }
    return result;
  };
  const setItem = Storage.prototype.setItem;
  Storage.prototype.setItem = function (key, value) {
    const time = performance.now();
    try {
      return setItem.call(this, key, value);
    } finally {
      if (test.current) {
        test.current.storage.push({
          key: this === sessionStorage ? "session:" + key : key,
          bytes: value.length,
          ms: performance.now() - time,
        });
      }
    }
  };
  new PerformanceObserver((entries) => {
    if (!test.current) return;
    for (const task of entries.getEntries()) {
      if (task.startTime >= test.current.start) test.current.longTasks.push(task.duration);
    }
  }).observe({ entryTypes: ["longtask"] });
  const roles = { pawn: "p", knight: "n", bishop: "b", rook: "r", queen: "q", king: "k" };
  test.boardFen = () => {
    const squares = new Map();
    for (const piece of document.querySelectorAll("#left cg-board piece")) {
      if (piece.cgFading || !piece.cgKey) continue;
      const role = Object.keys(roles).find((key) => piece.classList.contains(key));
      if (!role || squares.has(piece.cgKey)) return "duplicate";
      squares.set(
        piece.cgKey,
        piece.classList.contains("white") ? roles[role].toUpperCase() : roles[role],
      );
    }
    return Array.from({ length: 8 }, (_, r) =>
      Array.from("abcdefgh", (f) => squares.get(f + (8 - r)) || "1")
        .join("")
        .replace(/1+/g, (empty) => empty.length),
    ).join("/");
  };
  function input(event) {
    if (!test.current || !test.expected.length) return;
    if (event.type === "keydown" && !["ArrowLeft", "ArrowRight"].includes(event.key)) return;
    if (event.type === "click" && !event.target.closest("#bottomRight button")) return;
    if (test.pending) test.current.superseded++;
    test.pending = { fen: test.expected.shift(), input: event.timeStamp };
  }
  document.addEventListener("keydown", input, true);
  document.addEventListener("click", input, true);
  test.start = (expected) => {
    test.expected = expected;
    test.pending = null;
    test.previousFrame = undefined;
    test.animation = false;
    test.current = {
      start: performance.now(),
      frames: [],
      moves: [],
      superseded: 0,
      ipc: {},
      serialization: [],
      storage: [],
      longTasks: [],
    };
  };
  function frame(now) {
    if (test.current) {
      if (test.previousFrame) test.current.frames.push(now - test.previousFrame);
      test.previousFrame = now;
      if (test.pending && test.boardFen() === test.pending.fen) {
        test.current.moves.push(performance.now() - test.pending.input);
        test.pending = null;
      }
      if (document.querySelector("#left cg-board piece.anim")) test.animation = true;
    }
    requestAnimationFrame(frame);
  }
  requestAnimationFrame(frame);
  test.finish = () => {
    const result = {
      ...test.current,
      pending: test.pending,
      missingInputs: test.expected.length,
      board: test.boardFen(),
      animation: test.animation,
    };
    test.current = null;
    return result;
  };
  return location.href;
}

const percentile = (values, percent) => {
  const sorted = values.toSorted((a, b) => a - b);
  return sorted[Math.ceil(sorted.length * percent) - 1] ?? null;
};

function summarize(trace) {
  return {
    samples: trace.moves.length,
    superseded: trace.superseded,
    boardP50: percentile(trace.moves, 0.5),
    boardP95: percentile(trace.moves, 0.95),
    maxBoard: percentile(trace.moves, 1),
    frameP95: percentile(trace.frames, 0.95),
    maxFrame: percentile(trace.frames, 1),
    droppedFrameIntervals: trace.frames.filter((ms) => ms > 25).length,
    longTasks: trace.longTasks.length,
    maxTask: percentile(trace.longTasks, 1),
    ipc: trace.ipc,
    serialization: trace.serialization,
    storage: trace.storage,
    animation: trace.animation,
  };
}

const js = (socket, code, ...args) =>
  evaluate(socket, `(${code})(${args.map((arg) => JSON.stringify(arg)).join(",")})`);
const key = (socket, name, type, repeat = false) =>
  webViewCommand(socket, "Input.dispatchKeyEvent", {
    type,
    key: name,
    code: name,
    autoRepeat: repeat,
    windowsVirtualKeyCode: name === "ArrowRight" ? 39 : 37,
  });

async function switches(socket, alternate) {
  // The first main line and alternative SAN are pinned by the fixture.
  for (let i = 0; i < 6; i++) {
    const label = i % 2 ? "Bb5" : "Bc4";
    await js(
      socket,
      (san) => {
        const button = [...document.querySelectorAll("#bottomRight button")].find(
          (el) => el.textContent.trim().replace(/^[♗♝]/, "B") === san,
        );
        if (!button) throw new Error("Missing variation " + san);
        button.click();
        return true;
      },
      label,
    );
    await sleep(95);
  }
  assert.equal(await evaluate(socket, "largePgnTest.boardFen()"), alternate);
}

const notation = "#bottomRight button";
const reset = `document.querySelector('${notation}:has(.tabler-icon-chevrons-left)').click(); true`;
const variations =
  "#bottomRight button:has(.tabler-icon-arrows-split), #bottomRight button:has(.tabler-icon-arrow-right)";

async function benchmark(socket, name, count, fixture, row, file, db) {
  const { mainFens: fens, italianFen } = fixture;
  const nodeCounts = () =>
    evaluate(
      socket,
      '[...document.querySelectorAll("#bottomRight button")].filter(el => /^e4$/.test(el.textContent.trim())).length && document.querySelectorAll("#bottomRight button").length',
    );
  await until(
    async () => (await nodeCounts()) >= fixture.moveCount,
    "all PGN move buttons",
    90_000,
  );
  row.buttons = await nodeCounts();
  row.results = {};
  async function run(label, { profile = false, branch = true } = {}) {
    await evaluate(socket, reset);
    await until(
      () => evaluate(socket, `largePgnTest.boardFen() === ${JSON.stringify(fens[0])}`),
      "board reset",
    );
    await sleep(420);
    if (profile) {
      await webViewCommand(socket, "Profiler.enable");
      await webViewCommand(socket, "Profiler.start");
    }
    const forward = fens.slice(1, 15);
    const back = fens.slice(4, 14).reverse();
    const choice = Array.from({ length: 6 }, (_, i) => (i % 2 ? fens[5] : italianFen));
    await js(
      socket,
      (expected) => {
        document.activeElement?.blur();
        largePgnTest.start(expected);
        return true;
      },
      [...forward, ...back, ...(branch ? choice : [])],
    );
    const sent = performance.now();
    for (const [arrow, moves] of [
      ["ArrowRight", forward],
      ["ArrowLeft", back],
    ]) {
      for (let i = 0; i < moves.length; i++) {
        await key(socket, arrow, "rawKeyDown", i > 0);
        await sleep(32);
      }
      await key(socket, arrow, "keyUp");
    }
    if (branch) await switches(socket, fens[5]);
    const inputWallMs = performance.now() - sent;
    await sleep(530);
    const trace = await evaluate(socket, "largePgnTest.finish()");
    row.results[label] = { ...summarize(trace), inputWallMs };
    save();
    assert.equal(trace.missingInputs, 0, label + ": every key and click must reach the WebView");
    assert.equal(trace.board, branch ? fens[5] : fens[4], label + ": correct final position");
    assert.equal(trace.pending, null, label + ": final position displayed in a frame");
    if (profile) {
      const { profile: cpu } = await webViewCommand(socket, "Profiler.stop", {}, 45000);
      writeFileSync(join(output, `${name}-${count}-${label}.cpuprofile`), JSON.stringify(cpu));
      await webViewCommand(socket, "Profiler.disable");
    }
  }

  await evaluate(
    socket,
    'document.querySelector("#topRight [role=tab][id$=tab-info]").click(); true',
  );
  await run("study");
  assert.equal(
    Object.keys(row.results.study.ipc).some((command) =>
      /search_position|search_pgn|coverage|get_db_info|get_position_stats/.test(command),
    ),
    false,
    "ordinary study must not query the selected reference database",
  );
  assert.equal(
    Object.keys(row.results.study.ipc).some((command) =>
      /write_text_file|write_game|write_pgn/.test(command),
    ),
    false,
    "read-only study must not write the PGN",
  );
  if (count === 360 || count === 1000) await run("profile", { profile: true });
  assert.equal(
    digest(readFileSync(file)),
    row.sha256,
    "read-only study must preserve source PGN bytes",
  );

  await evaluate(
    socket,
    'document.querySelector("#topRight [role=tab][id$=tab-analysis]").click(); true',
  );
  await until(
    () =>
      evaluate(
        socket,
        'Boolean(document.querySelector("#topRight button:has(.tabler-icon-player-play)"))',
      ),
    "the Stockfish analysis panel",
  );
  await evaluate(
    socket,
    'document.querySelector("#topRight button:has(.tabler-icon-player-play)").click(); true',
  );
  await until(async () => {
    const tab = await evaluate(socket, 'JSON.parse(sessionStorage.getItem("activeTab"))');
    const logs = await invoke(socket, "get_engine_logs", { engine: "large-pgn-stockfish", tab });
    return logs.length > 5;
  }, "native Stockfish UCI output");
  await run("stockfish", { profile: count === 360 });
  await evaluate(
    socket,
    'document.querySelector("#topRight button:has(.tabler-icon-player-pause)").click(); true',
  );

  if (count === 360) {
    await evaluate(
      socket,
      'document.querySelector("#topRight [role=tab][id$=tab-info]").click(); true',
    );
    await evaluate(socket, `document.querySelector(${JSON.stringify(variations)}).click(); true`);
    await until(async () => (await nodeCounts()) < 100, "only the mainline shown");
    await run("hidden-variations", { branch: false });

    const documents = await evaluate(socket, 'JSON.parse(localStorage.getItem("document-dir"))');
    const title = "Repertoire navigation fixture";
    const repertoire = join(documents, title + ".pgn");
    writeFileSync(repertoire, fixture.source);
    writeFileSync(join(documents, title + ".info"), '{"type":"repertoire","tags":[]}');
    await evaluate(socket, 'location.assign("/files"); true');
    await until(
      () =>
        js(
          socket,
          (title) => {
            if (location.pathname !== "/files") return false;
            const entry = [...document.querySelectorAll("span, p")].find(
              (el) => el.textContent === title,
            );
            if (!entry) return false;
            entry.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
            return true;
          },
          title,
        ),
      "opening the annotated repertoire through Files",
    );
    await until(
      () =>
        evaluate(
          socket,
          'Boolean(document.querySelector("#topRight [role=tab][id$=tab-practice]"))',
        ),
      "the Practice panel for a repertoire file",
    );
    row.page = await js(socket, installObservers, db);
    await until(async () => (await nodeCounts()) >= fixture.moveCount, "the repertoire notation");
    const deckKey = `deck-${repertoire}-0`;
    const readDeck = () => js(socket, (key) => localStorage.getItem(key), deckKey);
    const deckBefore = await until(readDeck, "the synchronized position deck");
    assert.ok(JSON.parse(deckBefore).positions.length > 0, "Practice has eligible cards");
    await run("practice", { profile: true });
    assert.equal(await readDeck(), deckBefore, "navigation must preserve the practice deck");
    assert.equal(
      digest(readFileSync(repertoire)),
      row.sha256,
      "repertoire navigation preserves PGN bytes",
    );
    row.deckPositions = JSON.parse(deckBefore).positions.length;
    save();
  }
}

let port = 41793;
for (const [name, installer, app, identifier, version] of [
  ["upstream", upstream, "en-croissant", "org.encroissant.app", "0.15.1"],
  ["stable", stable, "Chessora", "io.github.rgilbery1234.chessora", "0.16.2"],
  ...(candidate
    ? [["candidate", candidate, "Chessora", "io.github.rgilbery1234.chessora", "0.16.2"]]
    : []),
]) {
  execFileSync(installer, ["/S"], { timeout: 120_000 });
  const executable = join(process.env.LOCALAPPDATA, app, app.toLowerCase() + ".exe");
  const data = join(process.env.APPDATA, identifier);
  const engines = join(data, "engines");
  const db = join(data, "db", "Large PGN reference.db3");
  const referencePgn = join(data, "reference.pgn");
  mkdirSync(engines, { recursive: true });
  mkdirSync(join(data, "db"), { recursive: true });
  writeFileSync(referencePgn, '[Event "Reference"]\n[Result "*"]\n\n1. e4 e5 2. Nf3 Nc6 *\n');
  writeFileSync(
    join(engines, "engines.json"),
    JSON.stringify([
      {
        id: "large-pgn-stockfish",
        name: "Stockfish",
        version: "17.1",
        path: stockfish,
        loaded: true,
        type: "local",
        go: { t: "Infinite" },
        settings: [
          { name: "Threads", value: "1" },
          { name: "Hash", value: "32" },
          { name: "MultiPV", value: "1" },
        ],
      },
    ]),
  );
  report[name] = { version, cases: {} };
  for (const [index, count] of counts.entries()) {
    const fixture = fixtures[index];
    const file = join(data, `${name}-${count}-variations.pgn`);
    writeFileSync(file, fixture.source);
    const sha256 = digest(fixture.source);
    const runName = `${name}-${count}`;
    const ready = join(output, runName + "-ready.json");
    const stop = join(output, runName + "-stop");
    const csv = join(output, runName + "-memory.csv");
    const wrapper = spawn(
      "pwsh",
      [
        "-NoProfile",
        "-File",
        fileURLToPath(new URL("./measure-windows-memory.ps1", import.meta.url)),
        executable,
        ready,
        stop,
        csv,
        "-IncludeCpu",
        "-InputPgn",
        file,
      ],
      {
        env: {
          ...process.env,
          WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${++port} --remote-debugging-address=127.0.0.1`,
        },
        stdio: "inherit",
        windowsHide: true,
      },
    );
    const exited = once(wrapper, "exit");
    let socket;
    try {
      const hardware = await until(
        () => JSON.parse(readFileSync(ready, "utf8")),
        "the Windows job",
      );
      assert.equal(hardware.cap, 8 * 1024 ** 3);
      report[name].hardware = hardware;
      const row = (report[name].cases[count] = { sha256, moves: fixture.moveCount });
      save();
      const target = await until(async () => {
        const tabs = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
        return tabs.find((tab) => tab.type === "page" && tab.webSocketDebuggerUrl);
      }, "native WebView");
      socket = await connect(target.webSocketDebuggerUrl);
      await until(
        () => evaluate(socket, "Boolean(window.__TAURI_INTERNALS__?.invoke)"),
        "Tauri IPC",
      );
      assert.equal(await invoke(socket, "plugin:app|version", {}), version);
      if (!existsSync(db)) {
        await invoke(socket, "convert_pgn", {
          files: [referencePgn],
          dbPath: db,
          title: "Large PGN reference",
          description: null,
          timestamp: null,
        });
      }
      assert.equal((await invoke(socket, "get_db_info", { file: db })).game_count, 1);
      await until(
        () => evaluate(socket, 'Boolean(document.querySelector("#left cg-board"))'),
        "the study board",
        90_000,
      );
      row.page = await js(socket, installObservers, db);
      await benchmark(socket, name, count, fixture, row, file, db);
      console.log(`${name} ${count} variations`, JSON.stringify(row.results.study));
    } finally {
      socket?.close();
      writeFileSync(stop, "");
      assert.equal((await exited)[0], 0);
    }
    const samples = readFileSync(csv, "utf8")
      .trim()
      .split(/\r?\n/)
      .filter(Boolean)
      .map((line) => line.split(",").map(Number));
    report[name].cases[count].peakWorkingSet = Math.max(...samples.map((row) => row[2]));
    report[name].cases[count].peakJobCommit = Math.max(...samples.map((row) => row[5]));
    save();
  }
}
