import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { Chess } from "chessops/chess";
import { makeFen } from "chessops/fen";
import { parseSan } from "chessops/san";
import { createEmptyCard, fsrs } from "ts-fsrs";
import { largePgn } from "./large-pgn-fixture.mjs";
import { connect, evaluate, invoke, until, webViewCommand } from "./windows-webview.mjs";

assert.equal(process.platform, "win32");
assert.equal(process.env.GITHUB_ACTIONS, "true");

const relaunch = process.argv[4] === "--relaunch";
const trainingRepertoire = process.env.CHESSORA_TRAINING_REPERTOIRE === "1";
const refinement = process.env.CHESSORA_REFINEMENT_ONLY === "1";
const output = resolve("transposition-results", relaunch ? "relaunch" : "");
const work = resolve("transposition-fixtures");
mkdirSync(output, { recursive: true });
mkdirSync(work, { recursive: true });
const report = {};
const port = 41793;
const ready = join(output, "windows-job.json");
const stop = join(work, relaunch ? "stop-relaunch" : "stop");
const samples = join(output, "memory.csv");
const large = largePgn(360);
const launchPgn = join(work, "Launch.pgn");
if (!relaunch) writeFileSync(launchPgn, large.source);
const wrapper = spawn(
  "pwsh",
  [
    "-NoProfile",
    "-File",
    resolve("scripts/measure-windows-memory.ps1"),
    resolve(process.argv[2]),
    ready,
    stop,
    samples,
    "-InputPgn",
    launchPgn,
  ],
  {
    stdio: "inherit",
    windowsHide: true,
    env: {
      ...process.env,
      WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${port} --remote-debugging-address=127.0.0.1`,
    },
  },
);
const exited = once(wrapper, "exit");

let socket;
const js = (fn, ...args) =>
  evaluate(socket, `(${fn})(${args.map((arg) => JSON.stringify(arg)).join(",")})`);
const wait = (fn, label, ...args) => until(() => js(fn, ...args), label);
const click = (selector) =>
  wait(
    (selector) => {
      const el = document.querySelector(selector);
      if (!el || el.disabled) return false;
      el.click();
      return true;
    },
    selector,
    selector,
  );
const clickText = (selector, text) =>
  wait(
    (selector, text) => {
      const el = [...document.querySelectorAll(selector)].find(
        (el) =>
          el.textContent
            .trim()
            .replace(/^[♗♝]/, "B")
            .startsWith(text) &&
          el.getClientRects().length &&
          !el.disabled,
      );
      if (!el) return false;
      el.click();
      return true;
    },
    text,
    selector,
    text,
  );
const top = (tab) => click(`#topRight [role=tab][id$=tab-${tab}]`);
const readLocal = (key) => js((key) => JSON.parse(localStorage.getItem(key)), key);
const fen = (moves) => {
  const board = Chess.default();
  for (const san of moves.split(" ")) board.play(parseSan(board, san));
  return makeFen(board.toSetup());
};
const pieces = (position) => position.split(" ")[0];
const notation = "#bottomRight button";
const practice = "#topRight button";

async function boardAt(placement) {
  await wait(
    (placement) => {
      const roles = { pawn: "p", knight: "n", bishop: "b", rook: "r", queen: "q", king: "k" };
      const squares = new Map();
      for (const piece of document.querySelectorAll("#left cg-board piece")) {
        if (piece.cgFading || !piece.cgKey) continue;
        const role = Object.keys(roles).find((name) => piece.classList.contains(name));
        if (!role || squares.has(piece.cgKey)) return false;
        squares.set(
          piece.cgKey,
          piece.classList.contains("white") ? roles[role].toUpperCase() : roles[role],
        );
      }
      return (
        Array.from({ length: 8 }, (_, rank) =>
          [..."abcdefgh"]
            .map((file) => squares.get(file + (8 - rank)) ?? "1")
            .join("")
            .replace(/1+/g, (empty) => empty.length),
        ).join("/") === placement
      );
    },
    "board at " + placement,
    placement,
  );
}

async function arrows(key, times) {
  const code = key === "ArrowRight" ? 39 : 37;
  for (let i = 0; i < times; i++) {
    for (const type of ["keyDown", "keyUp"]) {
      await webViewCommand(socket, "Input.dispatchKeyEvent", {
        type,
        key,
        code: key,
        windowsVirtualKeyCode: code,
      });
    }
    await sleep(30);
  }
}

async function openRepertoire(documents, title, source, legacyDeck) {
  const path = join(documents, title + ".pgn");
  if (source !== undefined) {
    writeFileSync(path, source);
    writeFileSync(join(documents, title + ".info"), '{"type":"repertoire","tags":[]}');
  }
  const deckKey = `deck-${path}-0`;
  if (legacyDeck) {
    await js((key, deck) => localStorage.setItem(key, JSON.stringify(deck)), deckKey, legacyDeck);
  }
  await evaluate(socket, 'location.assign("/files"); true');
  if (title.startsWith("Explorer ")) {
    await wait(
      (title) => {
        if (location.pathname !== "/files") return false;
        const entry = [...document.querySelectorAll("span,p")].find(
          (el) => el.textContent === title,
        );
        if (!entry?.getClientRects().length) return false;
        entry.click();
        return true;
      },
      "select " + title,
      title,
    );
    await wait(
      (title) => {
        if (location.pathname !== "/files") return false;
        const action = [...document.querySelectorAll("button")].find(
          (b) => !!b.querySelector(".tabler-icon-zoom-check") && b.getClientRects().length,
        );
        const panel = action?.closest(".mantine-Stack-root");
        if (!panel?.innerText.includes(title) || !panel.querySelector("cg-board") || !action)
          return false;
        action.click();
        return true;
      },
      "open selected " + title,
      title,
    );
    await top("practice");
    return { path, deckKey };
  }
  await wait(
    (title) => {
      if (location.pathname !== "/files") return false;
      const entry = [...document.querySelectorAll("span, p")].find(
        (el) => el.textContent === title,
      );
      if (!entry) return false;
      entry.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
      return true;
    },
    "opening " + title,
    title,
  );
  await top("practice");
  return { path, deckKey };
}

const direct = "Nf3 d5 g3 Nf6";
const transposed = "g3 d5 Nf3 Nf6";
const directFen = fen(direct);
const transposedFen = fen(transposed);
assert.notEqual(directFen, transposedFen);

async function savedMove(san, percent) {
  await wait(
    (san, percent) => {
      const row = [...document.querySelectorAll("#topRight button")].find(
        (el) => el.firstElementChild?.firstElementChild?.textContent.trim().split(" ")[1] === san,
      );
      return Boolean(
        row?.querySelector(".tabler-icon-check") &&
        (percent === null || row.querySelector(`[aria-valuenow="${percent}"]`)),
      );
    },
    `saved ${san} with ${percent}% coverage`,
    san,
    percent,
  );
}

async function verify() {
  report.hardware = await until(
    () => JSON.parse(readFileSync(ready, "utf8")),
    "Windows memory job",
  );
  assert.equal(report.hardware.cap, 8 * 1024 ** 3);
  const target = await until(async () => {
    const tabs = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
    return tabs.find((tab) => tab.type === "page" && tab.webSocketDebuggerUrl);
  }, "Tauri WebView2");
  socket = await connect(target.webSocketDebuggerUrl);
  await until(() => evaluate(socket, "Boolean(window.__TAURI_INTERNALS__?.invoke)"), "Tauri IPC");
  report.version = await invoke(socket, "plugin:app|version", {});
  assert.equal(report.version, process.argv[3] ?? "0.16.7");
  const documents = await until(() => readLocal("document-dir"), "repertoire directory");
  if (process.env.CHESSORA_TRAINING_RELIABILITY === "1") {
    const { verifyTrainingReliability } = await import("./test-training-reliability-windows.mjs");
    await verifyTrainingReliability({
      js,
      wait,
      click,
      clickText,
      socket,
      documents,
      openRepertoire,
      boardAt,
      fen,
      pieces,
      arrows,
      relaunch,
      work,
      report,
    });
    return;
  }
  if (trainingRepertoire) {
    const { verifyTrainingRepertoire } = await import("./test-training-repertoire-windows.mjs");
    await verifyTrainingRepertoire({
      js,
      wait,
      click,
      clickText,
      socket,
      report,
      output,
      documents,
      openRepertoire,
      boardAt,
      fen,
      pieces,
      large,
      arrows,
      relaunch,
      work,
    });
    return;
  }
  if (refinement) {
    const { verifyRefinement } = await import("./test-training-refinement-windows.mjs");
    await verifyRefinement({
      socket,
      js,
      wait,
      click,
      clickText,
      boardAt,
      output,
      report,
      documents,
      openRepertoire,
      fen,
      pieces,
      relaunch,
      arrows,
      large,
    });
    return;
  }
  if (relaunch && report.version === "0.16.9") {
    const { verifyExplorerRelaunch } = await import("./test-repertoire-explorer-windows.mjs");
    await verifyExplorerRelaunch({ js, wait, click, documents, openRepertoire, output, report });
    return;
  }
  if (relaunch) {
    const { lineSnapshot } = await import("./test-line-training-windows.mjs");
    const first = JSON.parse(readFileSync(join(work, "line-snapshot.json"), "utf8"));
    report.previousPid = first.pid;
    await openRepertoire(documents, "Winawer");
    await top("train");
    // The intervening Caro-Kann test switched the preference to beginning.
    // Reopen the same marked drill, which has its own FSRS schedule.
    await wait(() => {
      const start = document.querySelector('select[aria-label="Start lines from"]');
      if (!start) return false;
      start.value = "marked";
      start.dispatchEvent(new Event("change", { bubbles: true }));
      return true;
    }, "marked Winawer start");
    await wait(
      () => document.querySelector("#topRight")?.innerText.includes("0 unseen · 2 eligible"),
      "two previously reviewed Winawer lines",
    );
    const restored = await lineSnapshot(js);
    assert.deepEqual(restored, first.state);
    await clickText(practice, "Show line logs");
    await wait(
      () => document.body.innerText.includes("Expected e5, played a3"),
      "Winawer mistake after relaunch",
    );
    report.restored = { cards: restored.cards.length, reviews: restored.reviews.length };
    return;
  }
  if (process.env.CHESSORA_EXPLORER_ONLY === "1") {
    assert.equal(report.version, "0.16.9");
    await verifyExplorer(documents);
    return;
  }
  const referenceDir = join(process.env.APPDATA, "io.github.rgilbery1234.chessora", "db");
  mkdirSync(referenceDir, { recursive: true });
  const db = join(referenceDir, "Transposition reference.db3");
  const reference = join(work, "reference.pgn");
  writeFileSync(
    reference,
    Array.from({ length: 10 }, (_, i) => {
      const line = i < 6 ? "1. Nf3 d5 2. g3 Nf6 3. Bg2 e6 4. O-O" : "1. g3 d5 2. Nf3 Nf6 3. Bg2 c5";
      return `[Event "Reference ${i}"]\n[White "White ${i}"]\n[Black "Black"]\n[Result "1-0"]\n\n${line} 1-0\n`;
    }).join("\n"),
  );
  await invoke(socket, "convert_pgn", {
    files: [reference],
    dbPath: db,
    title: "Transposition reference",
    description: null,
    timestamp: null,
  });
  report.referenceGames = (await invoke(socket, "get_db_info", { file: db })).game_count;
  assert.equal(report.referenceGames, 10);
  await js((db) => {
    localStorage.setItem("reference-database", JSON.stringify(db));
    localStorage.setItem("coverage-min-games", "1");
  }, db);

  const largeFile = await openRepertoire(documents, "Large transposition test", large.source);
  await wait(
    (count) => document.querySelectorAll("#bottomRight button").length >= count,
    "all 360-variation PGN move buttons",
    large.moveCount,
  );
  const before = await until(() => readLocal(largeFile.deckKey), "large PGN Classic deck");
  await boardAt(large.mainFens[0]);
  await arrows("ArrowRight", 12);
  await boardAt(large.mainFens[12]);
  await arrows("ArrowLeft", 8);
  await boardAt(large.mainFens[4]);
  await clickText(notation, "Bc4");
  await boardAt(large.italianFen);
  assert.deepEqual(await readLocal(largeFile.deckKey), before);
  assert.equal(readFileSync(largeFile.path, "utf8"), large.source);
  report.largePgn = {
    variations: 360,
    notationMoves: large.moveCount,
    cards: before.positions.length,
    boardAndPgnPassed: true,
  };

  if (["0.16.8", "0.16.9"].includes(report.version)) {
    const { testLineTraining } = await import("./test-line-training-windows.mjs");
    await testLineTraining({
      socket,
      js,
      wait,
      top,
      click,
      clickText,
      boardAt,
      readLocal,
      report,
      output,
      largeFile,
      large,
      documents,
      openRepertoire,
      fen,
      pieces,
    });
  }

  const whiteSource =
    '[Event "White coverage"]\n[Start "[1,0,0,0]"]\n\n' +
    "1. Nf3 (1. g3 d5 2. Nf3 Nf6 {Transposed [%cal Gf1g2]}) d5 2. g3 Nf6 3. Bg2 $1 e6 4. O-O *\n";
  const white = await openRepertoire(documents, "White coverage", whiteSource);
  await boardAt(pieces(transposedFen));
  await top("build");
  await savedMove("Bg2", 60);
  await clickText(practice, "Go to your next gap");
  await boardAt(pieces(fen(direct + " Bg2")));
  await savedMove("e6", 100);
  await wait(
    () =>
      [...document.querySelectorAll("#topRight button")].some(
        (el) =>
          el.firstElementChild?.firstElementChild?.textContent.trim() === "3... c5" &&
          !el.querySelector(".tabler-icon-check"),
      ),
    "c5 displayed as missing",
  );
  await arrows("ArrowLeft", 1);
  await boardAt(pieces(directFen));
  await clickText(practice, "Go to your biggest gap");
  await boardAt(pieces(fen(direct + " Bg2")));
  assert.equal(readFileSync(white.path, "utf8"), whiteSource);
  report.whiteCoverage = { percent: 60, nextGap: "c5", biggestGap: "c5", pgnPreserved: true };

  if (report.version === "0.16.8") {
    const { testLineWeights } = await import("./test-line-training-windows.mjs");
    await testLineWeights({ js, wait, documents, openRepertoire, top, clickText, report });
  }

  const blackSource =
    '[Event "Black coverage"]\n[Orientation "black"]\n[Start "[1,0,0,0,0]"]\n\n' +
    "1. Nf3 (1. g3 d5 2. Nf3 Nf6 3. Bg2) d5 2. g3 Nf6 3. Bg2 e6 4. O-O *\n";
  const black = await openRepertoire(documents, "Black coverage", blackSource);
  await wait(
    () => Boolean(document.querySelector("#left .orientation-black cg-board")),
    "Black repertoire orientation",
  );
  await top("build");
  await savedMove("e6", 100);
  assert.equal(readFileSync(black.path, "utf8"), blackSource);
  report.blackCoverage = { percent: 100, borrowedMove: "e6", pgnPreserved: true };

  const practiceSource =
    '[Event "Legacy deck"]\n[Start "[0,0,0]"]\n\n' +
    "1. Nf3 (1. g3 d5 2. Nf3 Nf6 3. Bg2 $5 {Alternative move order}) d5 2. g3 Nf6 3. Bg2 e6 4. O-O *\n";
  const scheduler = fsrs();
  const oldDate = new Date("2025-01-01T00:00:00Z");
  const newDate = new Date("2025-02-01T00:00:00Z");
  const prior = scheduler.repeat(createEmptyCard(oldDate), oldDate)[3];
  const latest = scheduler.repeat(prior.card, newDate)[3];
  const fixtureDeck = {
    positions: [
      { fen: transposedFen, answer: "Bg2", card: prior.card },
      { fen: directFen, answer: "Bg2", card: latest.card },
    ],
    logs: [
      { ...prior.log, fen: transposedFen },
      { ...latest.log, fen: directFen },
    ],
  };
  const classic = await openRepertoire(
    documents,
    "Classic legacy deck",
    practiceSource,
    fixtureDeck,
  );
  await top("train");
  const deck = await until(async () => {
    const candidate = await readLocal(classic.deckKey);
    return candidate?.archivedPositions?.length ? candidate : null;
  }, "legacy duplicate Classic FSRS migration");
  const byAnswer = deck.positions.filter((card) => card.answer === "Bg2");
  assert.equal(byAnswer.length, 1);
  assert.deepEqual(byAnswer[0].card, JSON.parse(JSON.stringify(latest.card)));
  assert.deepEqual(deck.archivedPositions[0].card, JSON.parse(JSON.stringify(prior.card)));
  assert.deepEqual(deck.logs, JSON.parse(JSON.stringify(fixtureDeck.logs)));
  await clickText(practice, "Start Practice");
  await boardAt(pieces(directFen));
  const board = await js(() => {
    const { x, y, width } = document.querySelector("#left cg-board").getBoundingClientRect();
    return { x, y, width };
  });
  for (const [file, rank] of [
    [5, 1],
    [6, 2],
  ]) {
    const pos = {
      x: Math.round(board.x + ((file + 0.5) * board.width) / 8),
      y: Math.round(board.y + ((8.5 - rank) * board.width) / 8),
      button: "left",
      clickCount: 1,
    };
    for (const type of ["mousePressed", "mouseReleased"]) {
      await webViewCommand(socket, "Input.dispatchMouseEvent", { ...pos, type });
    }
  }
  await boardAt(pieces(fen(direct + " Bg2")));
  await clickText(practice, "Good");
  const rated = await until(async () => {
    const next = await readLocal(classic.deckKey);
    return next?.logs.length === 3 ? next : null;
  }, "native Classic rating recorded");
  assert.equal(
    rated.positions.find((card) => card.answer === "Bg2").card.reps,
    latest.card.reps + 1,
  );
  assert.deepEqual(rated.archivedPositions, deck.archivedPositions);
  assert.equal(readFileSync(classic.path, "utf8"), practiceSource);
  report.classic = {
    duplicateCards: 2,
    activeCardsForPosition: 1,
    archivedSchedules: 1,
    preservedPriorLogs: 2,
    nativeReviewPassed: true,
  };
  if (report.version === "0.16.9") await verifyExplorer(documents);
  if (report.version === "0.16.8") {
    const { lineSnapshot } = await import("./test-line-training-windows.mjs");
    const state = await lineSnapshot(js);
    assert.equal(state.cards.length, 3);
    assert.equal(state.reviews.length, 4);
    writeFileSync(
      join(work, "line-snapshot.json"),
      JSON.stringify({ pid: report.hardware.pid, state }),
    );
  }
}

async function verifyExplorer(documents) {
  const { testExplorer } = await import("./test-repertoire-explorer-windows.mjs");
  await testExplorer({
    socket,
    js,
    wait,
    click,
    clickText,
    boardAt,
    output,
    report,
    documents,
    openRepertoire,
    fen,
    pieces,
  });
}

function closeChessora(pid) {
  assert.ok(Number.isInteger(pid) && pid > 0);
  // A normal WM_CLOSE lets WebView2 flush localStorage before the Job Object
  // is disposed. Forced shutdown is reserved for failures and timeouts.
  execFileSync(
    "pwsh",
    [
      "-NoProfile",
      "-Command",
      `
    $app = Get-Process -Id ${pid} -ErrorAction Stop
    if (-not $app.CloseMainWindow()) { throw 'Chessora window could not be closed.' }
    Wait-Process -InputObject $app -Timeout 15 -ErrorAction Stop
  `,
    ],
    { timeout: 18000, stdio: "pipe" },
  );
  report.closedNormally = true;
}

try {
  await verify();
  if (trainingRepertoire || refinement || process.env.CHESSORA_TRAINING_RELIABILITY === "1" || report.version === "0.16.9")
    closeChessora(report.hardware.pid);
} catch (error) {
  report.error = error.stack;
  if (socket) {
    const snapshot = await webViewCommand(socket, "Page.captureScreenshot").catch(() => null);
    if (snapshot) writeFileSync(join(output, "failure.png"), Buffer.from(snapshot.data, "base64"));
  }
  report.interface = await evaluate(socket, "document.body.innerText.slice(-3000)").catch(
    () => null,
  );
  throw error;
} finally {
  socket?.close();
  writeFileSync(stop, "");
  const [code] = await exited;
  report.memoryMonitorExit = code;
  try {
    const rows = readFileSync(samples, "utf8")
      .trim()
      .split(/\r?\n/)
      .map((row) => row.split(",").map(Number));
    report.peakWorkingSetMiB = Math.round(Math.max(...rows.map((row) => row[2])) / 1024 ** 2);
    report.peakCommitMiB = Math.round(Math.max(...rows.map((row) => row[5])) / 1024 ** 2);
  } catch (error) {
    report.memorySampleError = String(error);
  }
  writeFileSync(join(output, "results.json"), JSON.stringify(report, null, 2));
  console.log(report);
  assert.equal(code, 0);
}
