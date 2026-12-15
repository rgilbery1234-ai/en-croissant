import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { largePgn } from "./large-pgn-fixture.mjs";
import { connect, evaluate, invoke, until, webViewCommand } from "./windows-webview.mjs";

assert.equal(process.platform, "win32");
assert.equal(process.env.GITHUB_ACTIONS, "true");
const output = resolve("alternative-training-results");
mkdirSync(output, { recursive: true });
const installer = resolve(process.argv[2]);
execFileSync(installer, ["/S"], { timeout: 120_000 });
const executable = join(process.env.LOCALAPPDATA, "Chessora", "chessora.exe");
const report = { passed: [] };
const save = () => writeFileSync(join(output, "results.json"), JSON.stringify(report, null, 2));
function pass(name) {
  console.log(name);
  report.passed.push(name);
  save();
}

const js = (socket, code, ...args) =>
  evaluate(socket, `(${code})(${args.map((arg) => JSON.stringify(arg)).join(",")})`);
const clickText = (socket, selector, name, prefix = false) =>
  until(
    () =>
      js(
        socket,
        (selector, name, prefix) => {
          const elements = [...document.querySelectorAll(selector)];
          const element = elements.find(
            (item) =>
              item.getClientRects().length &&
              (prefix
                ? item.textContent.trim().startsWith(name)
                : item.textContent.trim() === name),
          );
          if (!element || element.disabled) return false;
          element.click();
          return true;
        },
        selector,
        name,
        prefix,
      ),
    name,
  );
const practice = (socket) => clickText(socket, "#topRight [role=tab]", "Practice");
const train = (socket) => clickText(socket, "#topRight [role=tab]", "Train");
const clickButton = (socket, label, prefix) => clickText(socket, "#topRight button", label, prefix);
const readStorage = (socket, key) => js(socket, (key) => localStorage.getItem(key), key);
const modeValue = (socket) => evaluate(socket, 'document.querySelector("#topRight input").value');
const waitText = (socket, value) =>
  until(
    () =>
      js(socket, (text) => document.querySelector("#topRight")?.innerText.includes(text), value),
    value,
  );

async function setMode(socket, mode) {
  await evaluate(socket, 'document.querySelector("#topRight input").click(); true');
  await clickText(socket, "[role=option]", mode);
  assert.equal(await modeValue(socket), mode);
}

async function openFile(socket, title) {
  await evaluate(socket, 'location.assign("/files"); true');
  await until(
    () =>
      js(
        socket,
        (title) => {
          if (location.pathname !== "/files") return false;
          const item = [...document.querySelectorAll("span, p")].find(
            (node) => node.textContent === title,
          );
          if (!item) return false;
          item.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
          return true;
        },
        title,
      ),
    title + " in Files",
  );
  await until(
    () =>
      evaluate(socket, 'Boolean(document.querySelector("#topRight [role=tab][id$=tab-practice]"))'),
    "the repertoire Practice tab",
  );
  await practice(socket);
  await train(socket);
}

const keys = { ArrowRight: 39, ArrowLeft: 37, F10: 121 };
async function key(socket, code, modifiers = 0) {
  const params = { key: code, code, windowsVirtualKeyCode: keys[code], modifiers };
  await webViewCommand(socket, "Input.dispatchKeyEvent", { ...params, type: "rawKeyDown" });
  await webViewCommand(socket, "Input.dispatchKeyEvent", { ...params, type: "keyUp" });
}

async function menu(socket, san, keyboard = false) {
  await until(
    () =>
      js(
        socket,
        (wanted, useKeyboard) => {
          const symbols = { "♗": "B", "♝": "B", "♘": "N", "♞": "N" };
          const button = [...document.querySelectorAll("#bottomRight button")].find((item) => {
            const caption = item.textContent.trim().replace(/^[♗♝♘♞]/, (piece) => symbols[piece]);
            return caption.startsWith(wanted) && !/[a-z0-9]/i.test(caption.slice(wanted.length));
          });
          if (!button) return false;
          if (useKeyboard) button.focus();
          else button.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, button: 2 }));
          return true;
        },
        san,
        keyboard,
      ),
    san + " notation move",
  );
  if (keyboard) await key(socket, "F10", 8);
  return until(
    () =>
      evaluate(
        socket,
        '[...document.querySelectorAll("[role=menuitemradio]")].find(item => item.getAttribute("aria-checked") === "true")?.textContent.trim()',
      ),
    san + " checked move classification",
  );
}

async function playMove(socket, from, to) {
  for (const square of [from, to]) {
    const point = await js(
      socket,
      (square) => {
        const board = document.querySelector("#left cg-board");
        const box = board.getBoundingClientRect();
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

function installBoardReader() {
  window.trainingBoard = () => {
    const roles = { pawn: "p", knight: "n", bishop: "b", rook: "r", queen: "q", king: "k" };
    const squares = {};
    for (const piece of document.querySelectorAll("#left cg-board piece")) {
      const role = Object.keys(roles).find((candidate) => piece.classList.contains(candidate));
      if (!role || !piece.cgKey || piece.cgFading) continue;
      squares[piece.cgKey] = piece.classList.contains("white")
        ? roles[role].toUpperCase()
        : roles[role];
    }
    return Array.from({ length: 8 }, (_, rank) =>
      Array.from("abcdefgh", (file) => squares[file + (8 - rank)] ?? "1")
        .join("")
        .replace(/1+/g, (empty) => empty.length),
    ).join("/");
  };
  return true;
}

async function openRepertoire(socket, title) {
  await openFile(socket, title);
  await js(socket, installBoardReader);
}

const readBoard = (socket) => evaluate(socket, "window.trainingBoard()");
const modeOff = "Classic (alternative training off)";
const annotatedTitle = "Alternative training annotations";
let alternatives;
let recordKey;
let reviewsBeforeRestart;
let notationBeforeRestart;

const annotatedPgn = [
  '[Event "Approved openings"]',
  '[SetUp "1"]',
  '[FEN "rnbqkbnr/pppp1ppp/8/4p3/4P3/8/PPPP1PPP/RNBQKBNR w KQkq - 0 2"]',
  '[Result "*"]',
  "",
  "2. Nf3 (2. Bc4!? $14 {Keep this note [%cal Gf1c4]} Bc5 3. d3) (2. Qh5?! Nc6) Nc6 3. Bb5 a6 *",
  "",
].join("\n");

function createRepertoire(directory, title, contents) {
  const file = join(directory, title + ".pgn");
  writeFileSync(file, contents);
  writeFileSync(join(directory, title + ".info"), '{"type":"repertoire","tags":[]}');
  return file;
}

function reviewByMove(deck, uci) {
  return Object.entries(deck).find(([key]) => key.endsWith(":" + uci))?.[1];
}

async function firstLaunch(socket) {
  const directory = JSON.parse(
    await until(() => readStorage(socket, "document-dir"), "Chessora's directory"),
  );
  const fixture = largePgn(360);
  const largeTitle = "Alternative training large PGN";
  const largeFile = createRepertoire(directory, largeTitle, fixture.source);
  alternatives = createRepertoire(directory, annotatedTitle, annotatedPgn);
  recordKey = `repertoire-move-reviews-v1:${alternatives}`;

  await openRepertoire(socket, largeTitle);
  const legacyKey = `deck-${largeFile}-0`;
  const classicDeck = await until(() => readStorage(socket, legacyKey), "the Classic FSRS deck");
  report.classicPositions = JSON.parse(classicDeck).positions.length;
  report.pgnMoves = fixture.moveCount;
  assert.equal(await modeValue(socket), modeOff);
  assert.ok(report.classicPositions > 300);

  await evaluate(socket, "document.activeElement.blur(); true");
  for (let i = 0; i < 10; i++) await key(socket, "ArrowRight");
  for (let i = 0; i < 6; i++) await key(socket, "ArrowLeft");
  await until(
    async () => (await readBoard(socket)) === fixture.mainFens[4],
    "the correct board after rapid navigation",
  );
  assert.equal(await readStorage(socket, legacyKey), classicDeck);
  await clickButton(socket, "Start Practice", true);
  await playMove(socket, "g1", "f3");
  await waitText(socket, "How difficult was this?");
  await clickButton(socket, "Good", true);
  await clickButton(socket, "Stop");
  const classicAfterReview = await readStorage(socket, legacyKey);
  assert.equal(JSON.parse(classicAfterReview).logs.length, 1);
  assert.equal(readFileSync(largeFile, "utf8"), fixture.source);
  pass("360-variation PGN supports Classic review and rapid navigation without altering the PGN.");

  await setMode(socket, "Primary moves only");
  await clickButton(socket, "Review due moves", true);
  await playMove(socket, "e2", "e4");
  await waitText(socket, "e4 is an approved move.");
  await clickButton(socket, "Good", true);
  await clickButton(socket, "Stop");
  assert.equal(readFileSync(largeFile, "utf8"), fixture.source);
  assert.equal(await readStorage(socket, legacyKey), classicAfterReview);
  pass("Primary-only review works on the large PGN and leaves the Classic deck intact.");

  await openRepertoire(socket, annotatedTitle);
  assert.equal(await menu(socket, "Bc4", true), "Study-only variation");
  await clickText(socket, '[role="menuitemradio"]', "Trainable alternative");
  const saved = await until(() => {
    const contents = readFileSync(alternatives, "utf8");
    return contents.includes("[%chessora_training alternative]") && contents;
  }, "saved training markup");
  assert.match(saved, /Bc4!\? \$14/);
  assert.ok(saved.includes("Keep this note") && saved.includes("[%cal Gf1c4]"));
  pass(
    "Shift+F10 assigns a status and native PGN saving preserves the annotation, NAGs and arrow.",
  );

  await setMode(socket, "Accept any approved alternative");
  await clickButton(socket, "Review due moves", true);
  await playMove(socket, "f1", "c4");
  await waitText(socket, "Bc4 is an approved move.");
  await clickButton(socket, "Good", true);
  await clickButton(socket, "Stop");
  const records = JSON.parse(await readStorage(socket, recordKey));
  assert.equal(Object.keys(records).length, 1);
  assert.equal(reviewByMove(records, "f1c4")?.card.reps, 1);
  assert.equal(reviewByMove(records, "g1f3"), undefined);
  pass("Accept-any mode grades only the approved alternative that was played.");

  await setMode(socket, "Primary moves only");
  await clickButton(socket, "Review due moves", true);
  await playMove(socket, "f1", "c4");
  await waitText(socket, "Recall a different continuation for this review.");
  await clickButton(socket, "Try again");
  await playMove(socket, "d1", "h5");
  await waitText(socket, "The correct move was Nf3");
  await clickButton(socket, "Stop");
  const afterStudy = JSON.parse(await readStorage(socket, recordKey));
  assert.equal(reviewByMove(afterStudy, "g1f3")?.lastRating, 1);
  assert.equal(reviewByMove(afterStudy, "d1h5"), undefined);
  assert.deepEqual(reviewByMove(afterStudy, "f1c4"), reviewByMove(records, "f1c4"));
  pass("An unapproved study move is rejected without changing the alternative's FSRS history.");

  await setMode(socket, "Train all approved alternatives");
  await clickButton(socket, "Train approved moves", true);
  await playMove(socket, "f1", "c4");
  await waitText(socket, "Bc4 is an approved move.");
  await clickButton(socket, "Good", true);
  await until(
    async () => (await readBoard(socket)) === "rnbqk1nr/pppp1ppp/8/2b1p3/2B1P3/8/PPPP1PPP/RNBQK1NR",
    "the saved Bc5 continuation",
  );
  await playMove(socket, "d2", "d3");
  await waitText(socket, "d3 is an approved move.");
  await clickButton(socket, "Good", true);
  await clickButton(socket, "Stop");
  await setMode(socket, "Smart review");
  await waitText(socket, "Review due moves");
  assert.equal(await readStorage(socket, "repertoire-move-training-mode"), JSON.stringify("smart"));
  reviewsBeforeRestart = await readStorage(socket, recordKey);
  notationBeforeRestart = readFileSync(alternatives, "utf8");
  pass(
    "Train-all follows the selected move's real continuation and Smart review loads its due queue.",
  );
}

async function secondLaunch(socket) {
  await openRepertoire(socket, annotatedTitle);
  assert.equal(await modeValue(socket), "Smart review");
  assert.equal(await readStorage(socket, recordKey), reviewsBeforeRestart);
  assert.equal(readFileSync(alternatives, "utf8"), notationBeforeRestart);
  await setMode(socket, modeOff);
  assert.equal(await menu(socket, "Bc4"), "Trainable alternative");
  await clickText(socket, '[role="menuitem"]', "Practise this alternative");
  await waitText(socket, "Recall the selected alternative.");
  await playMove(socket, "f1", "c4");
  await waitText(socket, "Bc4 is an approved move.");
  await clickButton(socket, "Good", true);
  const updated = JSON.parse(await readStorage(socket, recordKey));
  assert.equal(reviewByMove(updated, "f1c4")?.card.reps, 3);
  assert.equal(await modeValue(socket), modeOff);
  assert.equal(readFileSync(alternatives, "utf8"), notationBeforeRestart);
  pass(
    "The preference, roles and FSRS records survive restart. On-demand review works with Classic selected.",
  );
}

for (const [index, test] of [firstLaunch, secondLaunch].entries()) {
  const port = 41826 + index;
  const ready = join(output, `ready-${index}.json`);
  const stop = join(output, `stop-${index}`);
  const samples = join(output, `memory-${index}.csv`);
  const wrapper = spawn(
    "pwsh",
    [
      "-NoProfile",
      "-File",
      fileURLToPath(new URL("./measure-windows-memory.ps1", import.meta.url)),
      executable,
      ready,
      stop,
      samples,
    ],
    {
      env: {
        ...process.env,
        WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${port} --remote-debugging-address=127.0.0.1`,
      },
      stdio: "inherit",
      windowsHide: true,
    },
  );
  const exit = once(wrapper, "exit");
  let socket;
  try {
    const hardware = await until(
      () => JSON.parse(readFileSync(ready, "utf8")),
      "the native Windows memory job",
    );
    assert.equal(hardware.cap, 8 * 1024 ** 3);
    report.hardware = hardware;
    save();
    const page = await until(async () => {
      const pages = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
      return pages.find((entry) => entry.type === "page" && entry.webSocketDebuggerUrl);
    }, "the WebView2 debug connection");
    socket = await connect(page.webSocketDebuggerUrl);
    await until(
      () => evaluate(socket, "Boolean(window.__TAURI_INTERNALS__?.invoke)"),
      "native Tauri IPC",
    );
    assert.equal(await invoke(socket, "plugin:app|version", {}), "0.16.4");
    await test(socket);
    execFileSync(
      "pwsh",
      [
        "-NoProfile",
        "-Command",
        `$chessoraProcess = Get-Process -Id ${hardware.pid} -ErrorAction Stop
if (!$chessoraProcess.CloseMainWindow()) { throw 'Could not close the Chessora window.' }
if (!$chessoraProcess.WaitForExit(30000)) { throw 'Chessora did not exit normally.' }`,
      ],
      { timeout: 35000 },
    );
    await until(
      () => Number(readFileSync(samples, "utf8").trim().split("\n").at(-1)?.split(",")[1]) === 0,
      "Chessora's WebView processes to exit cleanly",
    );
  } catch (error) {
    report.failure = String(error);
    if (socket) {
      const details = await evaluate(
        socket,
        `({
        practice: document.querySelector("#topRight")?.innerText.slice(0, 1000),
        moves: [...document.querySelectorAll("#bottomRight button")]
          .slice(0, 30).map((button) => button.textContent.trim()).filter(Boolean),
      })`,
      ).catch(() => undefined);
      report.details = details;
      if (details) console.log("Native test panel", JSON.stringify(details));
    }
    save();
    throw error;
  } finally {
    socket?.close();
    writeFileSync(stop, "");
    assert.equal((await exit)[0], 0);
  }
}
