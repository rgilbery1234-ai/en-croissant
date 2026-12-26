import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { lineSnapshot } from "./test-line-training-windows.mjs";
import { webViewCommand } from "./windows-webview.mjs";

const source =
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
}) {
  const controls = "#topRight button";
  const button = (text) => clickText(controls, text);
  const phase = (name) =>
    wait((name) => !!document.querySelector(`[data-line-phase="${name}"]`), name, name);
  const title = "Training reliability";
  const { path, deckKey } = await openRepertoire(documents, title, relaunch ? undefined : source);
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
    await all();
    await phase("user");
    assert.equal((await checkpoint()).total, 2);
    await at("e4 e5");
    assert.equal(await js(() => document.querySelectorAll("[data-played-moves] button").length), 0);
    await move("a2", "a3");
    await phase("failed");
    await click('[data-played-moves] button[aria-label="Last move"]');
    await at("e4 e5 Nf3");
    await arrows("ArrowLeft", 1);
    await at("e4 e5");
    await clickText("[data-played-moves] li button", "Nf3");
    await at("e4 e5 Nf3");
    await button("Next line");
    await phase("user");
    await at("e4 c5");
    await button("Stop practice");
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
  await button("Resume session");
  await phase("user");
  await at("e4 c5");
  await move("g1", "f3");
  await phase("rate");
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
  assert.equal((await checkpoint()).total, 1);
  await button("Stop practice");
  await button("Start new session");
  const originalProgress = await state();
  await all();
  await phase("user");
  assert.equal((await checkpoint()).total, 2);
  await button("Stop practice");
  await button("Start new session");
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
  await click('[data-training-explorer] button[aria-label^="Set training scope to"]');
  assert.equal((await prefs()).start, "marked");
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
  report.reliability = { resumed: true, reviewedCompletedLine: true, all: 2, archived: 2 };
}
