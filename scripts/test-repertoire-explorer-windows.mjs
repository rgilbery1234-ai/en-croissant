import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { largePgn } from "./large-pgn-fixture.mjs";
import { webViewCommand } from "./windows-webview.mjs";

const explorer = "[data-repertoire-explorer]";
const prefs = "repertoire-explorer-v1";

export async function testExplorer({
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
}) {
  const opens = () => click('[aria-label="Open repertoire explorer"]');
  const visible = (text) =>
    wait(
      (text) => document.querySelector("[data-repertoire-explorer]")?.innerText.includes(text),
      text,
      text,
    );
  const menu =
    (text, label = "Explorer options") =>
    async () => {
      await wait(
        (label) => {
          const button = [...document.querySelectorAll("[aria-label]")].find(
            (el) => el.getAttribute("aria-label") === label && el.getClientRects().length,
          );
          if (!button) return false;
          button.click();
          return true;
        },
        label,
        label,
      );
      await clickText('[role="menuitem"]', text);
    };
  async function select(label, option) {
    await click(`${explorer} input[aria-label="${label}"]`);
    await clickText('[role="option"]', option);
  }
  const query = async (text) => {
    const result = await js(async (text) => {
      const input = document.querySelector('input[aria-label="Search repertoire"]');
      input.focus();
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
      const start = performance.now();
      setter.call(input, text);
      input.dispatchEvent(new Event("input", { bubbles: true }));
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      const root = document.querySelector("[data-repertoire-explorer]");
      return {
        ms: performance.now() - start,
        status: root.querySelector('[role="status"]')?.textContent ?? "",
        rows: [...root.querySelectorAll("[data-explorer-row]")].map((el) => el.innerText),
      };
    }, text);
    return result;
  };
  const capture = async (name) => {
    const snapshot = await webViewCommand(socket, "Page.captureScreenshot");
    writeFileSync(`${output}/${name}.png`, Buffer.from(snapshot.data, "base64"));
  };

  report.explorer = { benchmarks: [] };
  const cases = process.env.CHESSORA_EXPLORER_BENCHMARKS;
  const benchmarks =
    cases === undefined ? [100, 360, 500, 1000] : cases ? cases.split(",").map(Number) : [];
  for (const count of benchmarks) {
    const fixture = largePgn(count);
    const file = await openRepertoire(documents, `Explorer benchmark ${count}`, fixture.source);
    const mount = await js(async () => {
      const button = document.querySelector('[aria-label="Open repertoire explorer"]');
      if (!button) return null;
      const start = performance.now();
      button.click();
      while (!document.querySelector("[data-explorer-row]")) {
        if (performance.now() - start > 5000) break;
        await new Promise(requestAnimationFrame);
      }
      return performance.now() - start;
    });
    await wait(() => !!document.querySelector("[data-explorer-row]"), "Explorer ready");
    const searches = [];
    for (const text of [
      "Bench note 11",
      "1. e4 e5 2. Nf3",
      "italIAN",
      "C6",
      "$1",
      "no such training position",
      "Bench note 22",
      "e4 e5",
      "bEnCH note",
      "do not match",
    ]) {
      const found = await query(text);
      assert.match(found.status, /\d+ results/);
      searches.push({ query: text, ...found, rows: found.rows.length });
      if (text === "1. e4 e5 2. Nf3") assert.equal(found.status, `${count + 1} results`);
      if (text === "no such training position") assert.equal(found.status, "0 results");
      if (text === "Bench note 11" || text === "italIAN") assert.ok(found.rows.length);
    }
    await query("1. e4 e5");
    const rendered = await js(() => document.querySelectorAll("[data-explorer-row]").length);
    assert.ok(rendered < 50, "A bounded slice of search results is mounted");
    assert.equal(readFileSync(file.path, "utf8"), fixture.source);
    report.explorer.benchmarks.push({
      variations: count,
      moves: fixture.moveCount,
      mount,
      rendered,
      searches,
    });
  }

  const french =
    '[Event "French repertoire"]\n[ECO "C15"]\n\n1. e4 e6 2. d4 d5 3. Nc3 Bb4 (3... Nf6 4. e5) 4. e5 $1 {Unique Explorer note [%cal Ge4e5]} c5 (4... Ne7 5. a3) 5. a3 *\n';
  const black =
    '[Event "Caro-Kann chapter"]\n[Orientation "black"]\n\n1. e4 c6 {Black response} *\n';
  const transpose =
    '[Event "Two move orders"]\n\n1. Nf3 (1. g3 d5 2. Nf3 Nf6) d5 2. g3 Nf6 3. Bg2 *\n';
  const source = french + "\n" + black + "\n" + transpose;
  const file = await openRepertoire(documents, "Explorer repertoire", source);
  await opens();
  await menu("Expand all")();
  await visible("French");
  await webViewCommand(socket, "Emulation.setDeviceMetricsOverride", {
    width: 1500,
    height: 1000,
    deviceScaleFactor: 1,
    mobile: false,
  });
  await js(
    () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
  );
  await capture("01-hierarchy");
  await webViewCommand(socket, "Emulation.clearDeviceMetricsOverride");
  let result = await query("unique explorer note");
  assert.ok(result.rows.length > 0);
  await capture("02-search");
  const clickFirst = () => click(`${explorer} [data-explorer-row]`);
  await clickFirst();
  await boardAt(pieces(fen("e4 e6 d4 d5 Nc3 Bb4 e5")));
  await menu("Toggle bookmark for current position")();
  await select("Explorer view", "Bookmarks");
  await visible("1 results");
  await clickFirst();
  await query("e4 e6 d4 d5 Nc3 Bb4 e5 c5 a3");
  await wait(() => !!document.querySelector("[data-explorer-row]"), "Winawer search result");
  await clickFirst();
  await boardAt(pieces(fen("e4 e6 d4 d5 Nc3 Bb4 e5 c5 a3")));
  await menu("Collapse all")();
  await wait(
    () => document.querySelectorAll("[data-explorer-row]").length === 1,
    "collapsed chapter",
  );
  await menu("Train this branch", "Actions for French repertoire")();
  await wait(() => !!document.querySelector("[data-line-phase=user]"), "branch line training");
  assert.equal(await js(() => !!document.querySelector("[data-repertoire-explorer]")), false);
  await clickText("#topRight button", "Stop");
  await wait(() => !!document.querySelector("[data-repertoire-explorer]"), "Explorer restored");
  await select("Search scope", "All chapters");
  await query("black response");
  await visible("1 results");
  await clickFirst();
  await boardAt(pieces(fen("e4 c6")));
  await query("black response");
  await visible("1 results");
  await click(`${explorer} [data-index] button[aria-label^="Actions for"]`);
  await clickText('[role="menuitem"]', "Train this line");
  await wait(() => !!document.querySelector("[data-line-phase=user]"), "Black line prompt");
  await boardAt(pieces(fen("e4")));
  assert.ok(
    await js(() => !!document.querySelector("#left cg-board").closest(".orientation-black")),
  );
  await clickText("#topRight button", "Stop");
  await wait(
    () => !!document.querySelector("[data-repertoire-explorer]"),
    "Explorer restored after Black line",
  );
  await select("Search scope", "All chapters");
  await query("Nf3 d5 g3 Nf6");
  await visible("1 results");
  await clickFirst();
  await boardAt(pieces(fen("Nf3 d5 g3 Nf6 Bg2")));
  await js(() => document.activeElement.blur());
  await webViewCommand(socket, "Input.dispatchKeyEvent", {
    type: "keyDown",
    key: "ArrowLeft",
    code: "ArrowLeft",
    windowsVirtualKeyCode: 37,
  });
  await webViewCommand(socket, "Input.dispatchKeyEvent", {
    type: "keyUp",
    key: "ArrowLeft",
    code: "ArrowLeft",
    windowsVirtualKeyCode: 37,
  });
  await boardAt(pieces(fen("Nf3 d5 g3 Nf6")));
  await menu("Find current position")();
  await visible("2 saved occurrences");
  await capture("03-transpositions");
  assert.equal(readFileSync(file.path, "utf8"), source);
  const separate = join(documents, "Separate test repertoire.pgn");
  writeFileSync(
    separate,
    '[Event "Separate test chapter"]\n\n1. d4 d5 {Separate test comment} *\n',
  );
  writeFileSync(separate.replace(/\.pgn$/, ".info"), '{"type":"repertoire","tags":[]}');
  await select("Search scope", "Find other repertoire files");
  await wait(
    () => !document.body.innerText.includes("Finding repertoire files"),
    "discovery finished",
  );
  await select("Search scope", "Separate test repertoire");
  await clickText(`${explorer} button`, "Hierarchy");
  await query("Separate test comment");
  await visible("1 results");
  await clickFirst();
  await boardAt(pieces(fen("d4 d5")));
  const saved = await js((key) => JSON.parse(localStorage.getItem(key)), prefs);
  assert.equal(saved[file.path].bookmarks.length, 1);
  assert.ok(saved[file.path].recent.length >= 4);
  writeFileSync(
    `${output}/explorer-snapshot.json`,
    JSON.stringify({ path: file.path, prefs: saved[file.path], pid: report.hardware.pid }),
  );
  report.explorer.navigation = {
    annotation: true,
    multiChapter: true,
    branchTraining: true,
    blackLine: true,
    otherFile: true,
    occurrences: 2,
    pgnPreserved: true,
  };
}

export async function verifyExplorerRelaunch({
  js,
  wait,
  click,
  documents,
  openRepertoire,
  output,
  report,
}) {
  const saved = JSON.parse(readFileSync(`${output}/../explorer-snapshot.json`, "utf8"));
  assert.notEqual(report.hardware.pid, saved.pid);
  await openRepertoire(documents, "Explorer repertoire");
  await click('[aria-label="Open repertoire explorer"]');
  await wait(
    () => !!document.querySelector("[data-repertoire-explorer] [data-explorer-row]"),
    "Explorer after restart",
  );
  assert.deepEqual(
    await js((key, path) => JSON.parse(localStorage.getItem(key) ?? "{}")[path], prefs, saved.path),
    saved.prefs,
  );
  assert.equal(await js(() => document.querySelectorAll("[data-explorer-row]").length), 1);
  report.explorerRestart = {
    bookmarks: saved.prefs.bookmarks.length,
    expandedAndRecentPreserved: true,
  };
}
