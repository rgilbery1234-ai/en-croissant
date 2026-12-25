import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { createEmptyCard, fsrs, Rating } from "ts-fsrs";
import { lineSnapshot } from "./test-line-training-windows.mjs";
import { webViewCommand } from "./windows-webview.mjs";

const title = "Explorer Training refinement";
const source =
  '[Event "Training refinement"]\n\n' +
  "1. e4 Nf6 {Direct study order [%cal Gg8f6]} " +
  "(1... d6 {Other study order} 2. Nf3 Nf6 3. d3 e5 4. Nc3) " +
  "2. Nf3 d6 3. d3 e5 4. Nc3 *\n";
const start = "#topRight button";
const explorer = "[data-repertoire-explorer]";
const scope = '[aria-label="Line training scope"]';

export async function verifyRefinement({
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
}) {
  const button = (text) => clickText(start, text);
  const text = (needle) =>
    wait(
      (needle) => document.querySelector("#topRight").innerText.includes(needle),
      needle,
      needle,
    );
  const chooseView = (name) => clickText("#topRight label", name);
  const showOptions = () => button("Line options");
  const merge = (enabled) =>
    wait(
      (enabled) => {
        const input =
          document.querySelector('input[aria-label="Merge transposed lines"]') ??
          [...document.querySelectorAll("label")].find(
            (node) => node.textContent === "Merge transposed lines",
          )?.control;
        if (!input) return false;
        if (input.checked !== enabled) input.click();
        return input.checked === enabled;
      },
      "Merge transposed lines " + enabled,
      enabled,
    );
  const screenshot = async (name, width = 1280, height = 900) => {
    await webViewCommand(socket, "Emulation.setDeviceMetricsOverride", {
      width,
      height,
      deviceScaleFactor: 1,
      mobile: false,
    });
    try {
      await sleep(350);
      const image = await webViewCommand(socket, "Page.captureScreenshot");
      writeFileSync(join(output, name + ".png"), Buffer.from(image.data, "base64"));
    } finally {
      await webViewCommand(socket, "Emulation.clearDeviceMetricsOverride");
    }
  };

  const file = await openRepertoire(documents, title, relaunch ? undefined : source);
  await chooseView("Lines");
  await text("Start Line Practice");

  if (report.version === "0.16.10") {
    await text("2 eligible");
    await text("Start Practice");
    await screenshot("01-before-combined");
    report.eligibleBefore = 2;
    return;
  }
  if (relaunch) {
    await text("1 eligible");
    await wait(
      () =>
        document.querySelector('[aria-label="Line training scope"]')?.querySelectorAll("button")
          .length > 1,
      "selected scope restored",
    );
    const saved = JSON.parse(readFileSync(join(output, "..", "schedules.json"), "utf8"));
    assert.deepEqual(await lineSnapshot(js), saved);
    await clickText(scope + " button", "Entire repertoire");
    await text("2 eligible");
    report.persisted = ["independent line IDs and review logs", "merge preference", "branch scope"];
    return;
  }

  await text("0 due · 1 unseen · 1 eligible");
  await screenshot("02-after-lines");
  await chooseView("Positions");
  await text("Start Practice");
  assert.equal(
    await js(() => document.querySelector("#topRight").innerText.includes("Start Line Practice")),
    false,
  );
  await screenshot("03-after-positions");
  await chooseView("Lines");
  assert.equal(
    await js(() => /\bStart Practice\b/.test(document.querySelector("#topRight").innerText)),
    false,
  );
  await button("Show all lines");
  await click("[data-line-viewer] details summary");
  await wait(
    () => !!document.querySelector("[data-line-viewer] details[open]"),
    "alternative move order",
  );
  await screenshot("04-alternative-move-orders");
  await button("Tree notation");

  // Seed both legacy IDs and their independent reviews as they would exist in Stable.
  const normalized = "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq -";
  const deck = JSON.stringify([file.path, 0, "white"]);
  const records = ["e2e4 g8f6 g1f3 d7d6 d2d3 e7e5 b1c3", "e2e4 d7d6 g1f3 g8f6 d2d3 e7e5 b1c3"].map(
    (moves, index) => {
      const id = JSON.stringify([normalized, 0, moves]);
      const when = new Date(Date.now() - (index ? 2 : 5) * 24 * 60 * 60 * 1000);
      const { card, log } = fsrs().repeat(createEmptyCard(when), when)[Rating.Good];
      return { id, card: JSON.stringify(card), log: JSON.stringify(log), moves };
    },
  );
  await js(
    async (scope, records) => {
      const db = await new Promise((resolve, reject) => {
        const request = indexedDB.open("chessora-line-practice");
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      const withDates = (value) =>
        JSON.parse(value, (key, value) =>
          ["due", "last_review", "review"].includes(key) && typeof value === "string"
            ? new Date(value)
            : value,
        );
      try {
        await new Promise((resolve, reject) => {
          const tx = db.transaction(["cards", "reviews"], "readwrite");
          tx.oncomplete = resolve;
          tx.onabort = () => reject(tx.error);
          for (const { id, card, log, moves } of records) {
            const schedule = withDates(card);
            tx.objectStore("cards").put({
              scope,
              id,
              entry: { card: schedule, correct: 1, incorrect: 0, lastFailed: false },
            });
            tx.objectStore("reviews").add({
              scope,
              id,
              moves,
              nextDue: schedule.due,
              mistakes: [],
              completed: true,
              assisted: false,
              log: withDates(log),
            });
          }
        });
      } finally {
        db.close();
      }
    },
    deck,
    records,
  );
  const original = await lineSnapshot(js);
  assert.equal(original.cards.length, 2);
  assert.equal(original.reviews.length, 2);
  await openRepertoire(documents, title);
  await chooseView("Lines");
  await text("1 due · 0 unseen · 1 eligible");
  await text("Correct 2");
  await showOptions();
  await merge(false);
  await text("2 due · 0 unseen · 2 eligible");
  await merge(true);
  await text("1 due · 0 unseen · 1 eligible");
  await showOptions();

  const query = async (value) => {
    await wait(
      (value) => {
        const input = document.querySelector('input[aria-label="Search repertoire"]');
        if (!input) return false;
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(input, value);
        input.dispatchEvent(new Event("input", { bubbles: true }));
        return true;
      },
      "search " + value,
      value,
    );
    await wait(() => !!document.querySelector("[data-explorer-row]"), "Explorer results");
  };
  await button("Choose branch");
  await query("e4 d6");
  await wait(
    () =>
      document
        .querySelector('[data-repertoire-explorer] [role="status"]')
        ?.textContent.includes("1 result") ||
      Array.from(document.querySelectorAll("[data-explorer-row]")).some((row) =>
        row.getAttribute("aria-label").includes("1... d6"),
      ),
    "alternate route in Explorer",
  );
  const chooseResult = () =>
    click(explorer + ' [data-index]:has([data-explorer-row]) button[aria-label^="Actions for"]');
  await chooseResult();
  await clickText('[role="menuitem"]', "Set Lines training scope");
  await wait(
    () =>
      document.querySelector('[aria-label="Line training scope"]')?.querySelectorAll("button")
        .length > 1,
    "scope breadcrumb",
  );
  await text("1 due · 0 unseen · 1 eligible");
  await screenshot("05-explorer-scope", 960, 850);
  const priorScope = await js(
    () => document.querySelector('[aria-label="Line training scope"]').innerText,
  );
  await query("e4 Nf6");
  await click(explorer + " [data-explorer-row]");
  await boardAt(pieces(fen("e4 Nf6")));
  assert.equal(
    await js(() => document.querySelector('[aria-label="Line training scope"]').innerText),
    priorScope,
  );
  await button("Start Line Practice");
  await text("Line 1 of 1");
  await button("Stop");

  await clickText(scope + " button", "Entire repertoire");
  await text("1 due · 0 unseen · 1 eligible");
  await openRepertoire(
    documents,
    "Explorer Black refinement",
    '[Event "Black refinement"]\n[Orientation "black"]\n\n1. Nf3 (1. g3 d5 2. Nf3 Nf6 3. Bg2 e6) d5 2. g3 Nf6 3. Bg2 e6 *\n',
  );
  await chooseView("Lines");
  await text("0 due · 1 unseen · 1 eligible");
  await button("Start Line Practice");
  await boardAt(pieces(fen("Nf3")));
  await button("Stop");
  const annotated = await openRepertoire(documents, "Explorer 360 refinement", large.source);
  await chooseView("Lines");
  await text("eligible");
  await arrows("ArrowRight", 8);
  await arrows("ArrowLeft", 8);
  assert.equal(readFileSync(annotated.path, "utf8"), large.source);
  assert.equal(readFileSync(file.path, "utf8"), source);

  await openRepertoire(documents, title);
  await chooseView("Lines");
  await showOptions();
  await merge(false);
  await text("2 due · 0 unseen · 2 eligible");
  await showOptions();
  await button("Choose branch");
  await query("e4 d6");
  await chooseResult();
  await clickText('[role="menuitem"]', "Set Lines training scope");
  await text("1 due · 0 unseen · 1 eligible");
  assert.deepEqual(await lineSnapshot(js), original);
  writeFileSync(join(output, "schedules.json"), JSON.stringify(original));
  report.verification = {
    whiteEligible: [2, 1],
    blackEligible: [2, 1],
    originalReviews: 2,
    originalSchedules: 2,
    annotatedVariations: 360,
    scopePreservedDuringStudy: true,
  };
}
