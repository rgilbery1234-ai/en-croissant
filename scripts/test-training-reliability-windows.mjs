import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { lineSnapshot } from "./test-line-training-windows.mjs";
import { webViewCommand } from "./windows-webview.mjs";

const basicSource =
  '[Event "Training reliability"]\n[Start "[0]"]\n\n' +
  "1. e4 e5 (1... c5 2. Nf3 {Sicilian note [%cal Gg1f3]}) 2. Nf3 $1 {Open game note} *\n";

export async function verifyTrainingReliability({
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
  output,
}) {
  const controls = "#topRight button";
  const button = (text) => clickText(controls, text);
  const phase = (name) =>
    wait((name) => !!document.querySelector(`[data-line-phase="${name}"]`), name, name);
  const simplified = report.version === "0.16.14";
  const source = simplified
    ? '[Event "Training reliability"]\n[Start "[0]"]\n\n' +
      "1. e4 (1. e4 e5 2. Nf3 Nc6 3. Bb5 $1 {Open game note}) " +
      "(1. e4 c5 2. Nf3 {Sicilian note [%cal Gg1f3]}) e5 2. Nf3 *\n"
    : basicSource;
  const title = "Training reliability";
  const legacyScope = JSON.stringify(["Older repertoire", 0, "white"]);
  const resetArchive = JSON.stringify(["line-reset-backups", "Older repertoire"]);
  if (simplified && !relaunch) {
    await js(
      async (legacyScope, resetArchive) => {
        const db = await new Promise((resolve, reject) => {
          const open = indexedDB.open("chessora-line-practice", 1);
          open.onupgradeneeded = () => {
            open.result
              .createObjectStore("cards", { keyPath: ["scope", "id"] })
              .createIndex("scope", "scope");
            open.result
              .createObjectStore("reviews", { autoIncrement: true })
              .createIndex("scope", "scope");
          };
          open.onsuccess = () => resolve(open.result);
          open.onerror = () => reject(open.error);
        });
        try {
          await new Promise((resolve, reject) => {
            const tx = db.transaction(["cards", "reviews"], "readwrite");
            tx.oncomplete = resolve;
            tx.onabort = () => reject(tx.error);
            const cards = tx.objectStore("cards");
            cards.put({
              scope: "line-session-checkpoints-v1",
              id: legacyScope,
              checkpoint: { version: 1 },
            });
            cards.put({
              scope: "line-session-checkpoints-v1",
              id: "another-chapter",
              checkpoint: { version: 1 },
            });
            cards.put({ scope: legacyScope, id: "old-card", entry: { marker: "old card" } });
            cards.put({
              scope: resetArchive,
              id: "old-reset",
              cards: [],
              reviews: [{ marker: "archived review" }],
            });
            tx.objectStore("reviews").add({
              scope: legacyScope,
              id: "old-card",
              marker: "old review",
            });
          });
        } finally {
          db.close();
        }
      },
      legacyScope,
      resetArchive,
    );
  }
  const { path, deckKey } = await openRepertoire(documents, title, relaunch ? undefined : source);
  async function startAppearance(label) {
    return wait(
      (label) => {
        const pane = document.querySelector("#topRight");
        const start = [...pane.querySelectorAll("button")].find((node) =>
          node.textContent.startsWith(label),
        );
        const stats = pane.querySelector(".mantine-SimpleGrid-root");
        if (!start || !stats || start.disabled) return false;
        const styles = getComputedStyle(start);
        return {
          variant: start.dataset.variant,
          background: styles.backgroundColor,
          cards: [...stats.children].map((node) => node.classList.contains("mantine-Paper-root")),
        };
      },
      label,
      label,
    );
  }
  const positionsAppearance =
    simplified && !relaunch ? await startAppearance("Start Practice") : undefined;
  await clickText("#topRight label", "Lines");
  const scope = JSON.stringify([path, 0, "white"]);
  const local = (key) => js((key) => localStorage.getItem(key), key);
  const state = async () => {
    const { cards, reviews } = await lineSnapshot(js);
    return {
      cards: cards.filter((row) => row.scope === scope),
      reviews: reviews.filter((row) => row.scope === scope),
    };
  };
  const checkpoint = async () =>
    (await lineSnapshot(js)).cards.find(
      (row) => row.scope === "line-session-checkpoints-v1" && row.id === scope,
    )?.checkpoint;
  const prefs = async () => JSON.parse(await local("line-practice-settings-v1"));
  const all = () => click('#topRight [aria-label="Practise All Lines"]');
  const at = (moves) => boardAt(pieces(fen(moves)));
  const stop = () => button(simplified ? "Stop" : "Stop practice");
  const menu = () =>
    wait(() => {
      const pane = document.querySelector("#topRight");
      const all = pane.querySelector('[aria-label="Practise All Lines"]');
      return (
        all &&
        !all.disabled &&
        !pane.querySelector("[data-line-phase]") &&
        !/Resume session|Start new session|Unfinished session/.test(pane.innerText)
      );
    }, "ordinary Lines menu without resume controls");
  async function checkLegacyRecords() {
    const snapshot = await lineSnapshot(js);
    assert.equal(
      snapshot.cards.some((row) => row.scope === "line-session-checkpoints-v1"),
      false,
    );
    assert.deepEqual(snapshot.cards.find((row) => row.scope === legacyScope)?.entry, {
      marker: "old card",
    });
    assert.deepEqual(snapshot.cards.find((row) => row.scope === resetArchive)?.reviews, [
      { marker: "archived review" },
    ]);
    assert.equal(snapshot.reviews.find((row) => row.scope === legacyScope)?.marker, "old review");
  }
  async function capture(name) {
    for (const [width, height] of [
      [1920, 1080],
      [1366, 768],
    ]) {
      await webViewCommand(socket, "Emulation.setDeviceMetricsOverride", {
        width,
        height,
        deviceScaleFactor: 1,
        mobile: false,
      });
      await js(
        () =>
          new Promise((resolve) =>
            requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))),
          ),
      );
      const shot = await webViewCommand(socket, "Page.captureScreenshot");
      writeFileSync(
        join(output, `${name}-${width}x${height}.png`),
        Buffer.from(shot.data, "base64"),
      );
    }
    await webViewCommand(socket, "Emulation.clearDeviceMetricsOverride");
  }
  async function move(from, to) {
    const rect = await js(() => {
      const { x, y, width } = document.querySelector("#left cg-board").getBoundingClientRect();
      return { x, y, width };
    });
    for (const square of [from, to]) {
      for (const type of ["mousePressed", "mouseReleased"]) {
        await webViewCommand(socket, "Input.dispatchMouseEvent", {
          type,
          button: "left",
          buttons: type === "mousePressed" ? 1 : 0,
          clickCount: 1,
          x: rect.x + (("abcdefgh".indexOf(square[0]) + 0.5) * rect.width) / 8,
          y: rect.y + ((8.5 - Number(square[1])) * rect.width) / 8,
        });
      }
    }
  }

  async function completeAndReviewMiss() {
    await move("g1", "f3");
    await phase("rate");
    if (simplified) await capture("lines-rating");
    await click('[data-played-moves] button[aria-label="First move"]');
    await at("e4");
    await arrows("ArrowRight", 2);
    await at("e4 c5 Nf3");
    assert.equal((await state()).reviews.length, 1);
    await button("Good");
    await wait(() => !!document.querySelector("[data-line-summary]"), "completed session summary");
    await button("Review missed lines (1)");
    await phase("user");
    await at("e4 e5");
    if (simplified)
      await wait(
        () => document.querySelector("[data-line-phase]")?.innerText.includes("Line 1 of 1"),
        "missed line only",
      );
    else assert.equal((await checkpoint()).total, 1);
    await stop();
    if (simplified) await menu();
    else await button("Start new session");
  }

  if (!relaunch) {
    await button("Options");
    await js(() => {
      for (const [selector, value] of [
        ['[aria-label="Start lines from"]', "marked"],
        ["select:has(option[value=sequential])", "sequential"],
      ]) {
        const field = document.querySelector(selector);
        field.value = value;
        field.dispatchEvent(new Event("change", { bubbles: true }));
      }
    });
    await button("Options");
    if (simplified) {
      assert.deepEqual(await startAppearance("Start Line Practice"), positionsAppearance);
      await checkLegacyRecords();
      await capture("lines-menu");
    }
    await all();
    await phase("user");
    if (simplified)
      await wait(
        () => document.querySelector("[data-line-phase]")?.innerText.includes("Line 1 of 2"),
        "full line queue",
      );
    else assert.equal((await checkpoint()).total, 2);
    await at("e4 e5");
    assert.equal(await js(() => document.querySelectorAll("[data-played-moves] button").length), 0);
    await move("a2", "a3");
    await phase("failed");
    await wait(
      () => [...document.querySelectorAll("[data-line-actions] button")].some(
        (button) => button.textContent.trim() === "Retry line" && !button.disabled,
      ),
      "the failed review has been saved",
    );
    await click('[data-played-moves] button[aria-label="Last move"]');
    await at("e4 e5 Nf3");
    await arrows("ArrowLeft", 1);
    await at("e4 e5");
    await clickText("[data-played-moves] li button", "Nf3");
    await at("e4 e5 Nf3");
    await button("Next line");
    await phase("user");
    await at("e4 c5");
    if (simplified) {
      await completeAndReviewMiss();
      const progress = await state();
      assert.equal(progress.reviews.length, 2);
      await checkLegacyRecords();
      writeFileSync(join(work, "reliability-before.json"), JSON.stringify(progress));
      report.firstSession = {
        reviews: 2,
        correctionReviewed: true,
        missedReview: true,
        classicAppearance: true,
      };
      return;
    }
    await stop();
    await wait(
      () => document.querySelector("#topRight").innerText.includes("Resume session"),
      "saved session controls",
    );
    const progress = await state();
    assert.equal(progress.reviews.length, 1);
    assert.equal((await checkpoint()).number, 2);
    writeFileSync(join(work, "reliability-before.json"), JSON.stringify(progress));
    report.firstSession = {
      reviews: progress.reviews.length,
      resumedLine: 2,
      correctionReviewed: true,
    };
    return;
  }

  await wait(
    () => JSON.parse(localStorage.getItem("line-practice-settings-v1"))?.start === "marked",
    "restored marked preference",
  );
  assert.deepEqual(
    await state(),
    JSON.parse(readFileSync(join(work, "reliability-before.json"), "utf8")),
  );
  if (simplified) {
    await menu();
    await checkLegacyRecords();
  } else {
    await button("Resume session");
    await phase("user");
    await at("e4 c5");
    await completeAndReviewMiss();
  }
  const originalProgress = await state();
  await all();
  await phase("user");
  if (simplified) {
    await at("e4 e5");
    await wait(
      () => document.querySelector("[data-line-phase]")?.innerText.includes("Line 1 of 2"),
      "fresh full queue",
    );
    await stop();
    await menu();
  } else {
    assert.equal((await checkpoint()).total, 2);
    await stop();
    await button("Start new session");
  }
  assert.deepEqual(await state(), originalProgress);

  // Select a real Explorer scope, then reset only its marked-start schedule.
  await clickText("#topRight button[aria-expanded]", "Repertoire Explorer");
  await wait(() => !!document.querySelector("[data-training-explorer]"), "inline Explorer");
  await js(() => {
    const input = document.querySelector("[data-training-explorer] input[placeholder]");
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(
      input,
      "Sicilian note",
    );
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const scopeButton = simplified
    ? '[data-training-explorer] [data-index]:has([data-explorer-row][aria-label*="1...c5"]) button[aria-label^="Set training scope to"]'
    : '[data-training-explorer] button[aria-label^="Set training scope to"]';
  await click(scopeButton);
  if (simplified) {
    await wait(
      (scope) =>
        JSON.parse(localStorage.getItem("line-practice-scopes-v1") ?? "{}")[scope]?.includes("c5"),
      "the Sicilian training scope is selected",
      scope,
    );
    await wait(
      () => document.querySelector("#topRight")?.innerText.includes("1 / 1 · 100%"),
      "the Lines panel counts only the selected branch",
    );
  }
  assert.equal((await prefs()).start, "marked");
  if (simplified) {
    await all();
    await phase("user");
    await at("e4 c5");
    await wait(
      () => document.querySelector("[data-line-phase]")?.innerText.includes("Line 1 of 1"),
      "fresh scoped queue",
    );
    await stop();
    await menu();
    assert.deepEqual(await state(), originalProgress);
  }
  const classic = await local(deckKey);
  await button("Reset lines");
  await wait(
    () => document.querySelector('[role="dialog"]')?.innerText.includes("1 line schedule with"),
    "branch count",
  );
  await clickText('[role="dialog"] button', "Reset lines");
  await wait(() => !document.querySelector('[role="dialog"]'), "branch reset committed");
  assert.equal((await state()).reviews.length, 1);
  await button("Reset lines");
  await js(() => {
    const scope = document.querySelector('[role="dialog"] select');
    scope.value = "all";
    scope.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await wait(
    () => document.querySelector('[role="dialog"]')?.innerText.includes("1 line schedule with"),
    "repertoire count",
  );
  await clickText('[role="dialog"] button', "Reset lines");
  await wait(() => !document.querySelector('[role="dialog"]'), "repertoire reset committed");
  assert.deepEqual(await state(), { cards: [], reviews: [] });
  const archived = (await lineSnapshot(js)).cards.filter(
    (row) => row.scope === JSON.stringify(["line-reset-backups", path]),
  );
  assert.equal(archived.flatMap((row) => row.reviews).length, 2);
  assert.equal(await local(deckKey), classic);
  assert.equal(readFileSync(path, "utf8"), source);
  if (simplified) await checkLegacyRecords();
  report.reliability = { resumed: !simplified, reviewedCompletedLine: true, all: 2, archived: 2 };
}
