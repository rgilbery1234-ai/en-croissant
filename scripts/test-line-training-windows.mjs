import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { webViewCommand } from "./windows-webview.mjs";

// Serialize in the WebView to compare the exact FSRS dates across process lifetimes.
export function lineSnapshot(js) {
  return js(async () => {
    const db = await new Promise((resolve, reject) => {
      const req = indexedDB.open("chessora-line-practice");
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    try {
      const txn = db.transaction(["cards", "reviews"]);
      const read = (store) =>
        new Promise((resolve, reject) => {
          const req = txn.objectStore(store).getAll();
          req.onsuccess = () => resolve(req.result);
          req.onerror = () => reject(req.error);
        });
      const [cards, reviews] = await Promise.all([read("cards"), read("reviews")]);
      return JSON.parse(JSON.stringify({ cards, reviews }));
    } finally {
      db.close();
    }
  });
}

export async function testLineTraining({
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
}) {
  const practice = "#topRight button";
  const button = (text) => clickText(practice, text);
  const phase = (name) =>
    wait((name) => !!document.querySelector('[data-line-phase="' + name + '"]'), name, name);
  const text = (value) =>
    wait(
      (value) => document.body.innerText.toLowerCase().includes(value.toLowerCase()),
      value,
      value,
    );
  async function shot(name) {
    await sleep(350);
    const capture = async (suffix) => {
      const image = await webViewCommand(socket, "Page.captureScreenshot");
      writeFileSync(join(output, name + suffix + ".png"), Buffer.from(image.data, "base64"));
    };
    await capture("-compact");
    // Retain the original window for all input. Only the second screenshot
    // expands WebView2's viewport to show the desktop-sized practice panel.
    await webViewCommand(socket, "Emulation.setDeviceMetricsOverride", {
      width: 1664,
      height: 1080,
      deviceScaleFactor: 1,
      mobile: false,
    });
    try {
      await sleep(550);
      await capture("");
    } finally {
      await webViewCommand(socket, "Emulation.clearDeviceMetricsOverride");
      await sleep(400);
    }
  }
  async function select(value) {
    await wait(
      (value) => {
        const select = [...document.querySelectorAll("#topRight select")].find((el) =>
          [...el.options].some((o) => o.value === value),
        );
        if (!select) return false;
        select.value = value;
        select.dispatchEvent(new Event("change", { bubbles: true }));
        return true;
      },
      "select " + value,
      value,
    );
  }
  async function move(from, to, drag = false) {
    const [a, b] = await js(
      (from, to) => {
        const el = document.querySelector("#left cg-board");
        const { x, y, width } = el.getBoundingClientRect();
        const black = !!el.closest(".orientation-black");
        return [from, to].map((square) => {
          const file = "abcdefgh".indexOf(square[0]);
          const rank = Number(square[1]);
          return {
            x: x + (((black ? 7 - file : file) + 0.5) * width) / 8,
            y: y + ((black ? rank - 0.5 : 8.5 - rank) * width) / 8,
          };
        });
      },
      from,
      to,
    );
    const send = (type, xy) =>
      webViewCommand(socket, "Input.dispatchMouseEvent", {
        type,
        ...xy,
        button: "left",
        buttons: type === "mouseReleased" ? 0 : 1,
        clickCount: 1,
      });
    await send("mousePressed", a);
    if (drag) {
      for (let i = 1; i <= 6; i++) {
        await send("mouseMoved", {
          x: a.x + ((b.x - a.x) * i) / 6,
          y: a.y + ((b.y - a.y) * i) / 6,
        });
        await sleep(25);
      }
    } else {
      await send("mouseReleased", a);
      await send("mousePressed", b);
    }
    await send("mouseReleased", b);
  }
  const records = async () => (await lineSnapshot(js)).reviews;
  const initial = await readLocal(largeFile.deckKey);
  await top("train");
  await button("Line options");
  await select("sequential");
  await select("5");
  await button("Hide options");
  await shot("00-practice");
  await button("Show all lines");
  await text("Tree notation");
  await text("Manual only");
  await shot("01-lines");
  await button("Start Line Practice");
  await phase("user");
  await text("Line 1 of 5");
  await boardAt(large.mainFens[0]);
  await sleep(350);
  await js(() => {
    window.testBoard = document.querySelector("#left cg-board");
    window.lineFrames = [];
    function frame(t) {
      if (!window.lineFrames || window.lineFrames.length > 400) return;
      const pieces = Array.from(window.testBoard.querySelectorAll("piece.pawn"));
      const piece = (keys) => pieces.find((p) => keys.includes(p.cgKey) && !p.cgFading);
      const white = piece(["e2", "e4"]);
      const black = piece(["e7", "e5"]);
      window.lineFrames.push([
        Math.round(t),
        white?.cgKey,
        black?.cgKey,
        black?.style.transform,
        white?.style.transform,
      ]);
      requestAnimationFrame(frame);
    }
    requestAnimationFrame(frame);
  });
  await wait(() => window.lineFrames?.length >= 2, "initial animation frame");
  await move("e2", "e4");
  await boardAt(large.mainFens[2]);
  await sleep(350);
  const samples = await js(() => {
    const frames = window.lineFrames;
    window.lineFrames = null;
    return {
      frames,
      mounted: window.testBoard === document.querySelector("#left cg-board"),
      notation: document.querySelector("#bottomRight").innerText,
    };
  });
  writeFileSync(join(output, "frames.json"), JSON.stringify(samples));
  assert.ok(samples.mounted);
  assert.doesNotMatch(samples.notation, /Nf3|Bench note/);
  const changes = (i) =>
    samples.frames
      .map((f) => f[i])
      .filter(Boolean)
      .filter((v, j, a) => j === 0 || v !== a[j - 1]);
  assert.deepEqual(changes(1), ["e2", "e4"]);
  assert.deepEqual(changes(2), ["e7", "e5"]);
  // The logical square changes at animation start. Sample CSS translation too,
  // so returning to an old pixel position without changing cgKey cannot pass.
  const checkTravel = (column, direction) => {
    const y = changes(column).map((transform) => Number.parseFloat(transform.split(",")[1]));
    assert.ok(y.length > 2, "Pawn traverses intermediate frames");
    assert.ok(
      y.slice(1).every((v, i) => (v - y[i]) * direction >= 0),
      "Pawn never moves backwards",
    );
    return y.length;
  };
  report.lineAnimation = {
    samples: samples.frames.length,
    white: changes(1),
    black: changes(2),
    opponentTransforms: checkTravel(3, 1),
    playerTransforms: checkTravel(4, -1),
    sameBoard: true,
  };
  await shot("02-practising");
  await move("g1", "f3", true);
  await boardAt(large.mainFens[4]);
  await button("Stop");
  await boardAt(large.italianFen);
  assert.deepEqual(await readLocal(largeFile.deckKey), initial);
  assert.equal(readFileSync(largeFile.path, "utf8"), large.source);
  report.largePgn.lineInputAndStop = true;

  const source =
    '[Event "French Defence"]\n[Start "[0,0,0,0,0,0]"]\n\n1. e4 e6 2. d4 d5 3. Nc3 Bb4 4. e5 $1 {Hidden answer [%cal Ge4e5]} c5 (4... Ne7 5. a3) 5. a3 *\n';
  const french = await openRepertoire(documents, "Winawer", source);
  const start = "e4 e6 d4 d5 Nc3 Bb4";
  await top("train");
  await boardAt(pieces(fen(start)));
  const positions = await readLocal(french.deckKey);
  await select("current");
  await text("2 unseen");
  await button("Start Line Practice");
  await phase("user");
  assert.doesNotMatch(
    await js(() => document.querySelector("#bottomRight").innerText),
    /Hidden answer|e5/,
  );
  await move("a2", "a3");
  await text("Rated Again");
  await text("Expected e5, you played a3");
  await shot("03-strict");
  await button("Retry line");
  await phase("user");
  await text("Line 1 of 2");
  await move("e4", "e5");
  await boardAt(pieces(fen(start + " e5 c5")));
  await move("a2", "a3");
  await phase("rate");
  await shot("04-rating");
  for (const type of ["keyDown", "keyUp"])
    await webViewCommand(socket, "Input.dispatchKeyEvent", {
      type,
      key: "3",
      code: "Digit3",
      windowsVirtualKeyCode: 51,
    });
  await phase("user");
  await boardAt(pieces(fen(start)));
  await move("e4", "e5");
  await boardAt(pieces(fen(start + " e5 Ne7")));
  await move("a2", "a3");
  await phase("rate");
  await button("Easy");
  await text("0 unseen");
  const reviews = await records();
  assert.deepEqual(
    reviews.map((r) => r.log.rating),
    [1, 3, 4],
  );
  assert.equal(reviews[0].id, reviews[1].id);
  assert.notEqual(reviews[1].id, reviews[2].id);
  assert.deepEqual(await readLocal(french.deckKey), positions);
  await button("Show line logs");
  await text("Line reviews");
  await text("Next review");
  await shot("05-logs");
  // The native launch argument reopens Launch.pgn after reload. Load a
  // fresh WebView document and explicitly reopen the unchanged repertoire.
  await openRepertoire(documents, "Winawer");
  await top("train");
  await select("marked");
  await text("0 unseen");
  assert.deepEqual(await records(), reviews);
  await button("Show all lines");
  await clickText("[data-line-viewer] button", "Practise");
  await phase("user");
  await button("Tip");
  await text("Move from e4");
  await button("Solution");
  await text("Play e5");
  await button("Stop");
  assert.deepEqual(await records(), reviews);
  await click('[aria-label="Practise All Lines"]');
  await phase("user");
  await boardAt(pieces(fen(start)));
  await button("Stop");
  assert.equal(readFileSync(french.path, "utf8"), source);
  report.winawer = {
    strict: true,
    current: true,
    marked: true,
    retry: true,
    keyboardAndButtonRatings: true,
    preservedOnReload: true,
  };

  const blackSource = '[Event "Caro-Kann"]\n[Orientation "black"]\n\n1. e4 c6 2. d4 d5 *\n';
  const black = await openRepertoire(documents, "Black line", blackSource);
  await top("train");
  await select("beginning");
  await button("Line options");
  await select("learning");
  await select("1500");
  await button("Hide options");
  await button("Start Line Practice");
  await phase("opponent");
  await button("Stop");
  await sleep(1700);
  await boardAt(large.mainFens[0]);
  await button("Start Line Practice");
  await phase("user");
  await boardAt(pieces(fen("e4")));
  await move("e7", "e5");
  await text("Try again");
  await boardAt(pieces(fen("e4")));
  await move("c7", "c6", true);
  await boardAt(pieces(fen("e4 c6 d4")));
  await phase("user");
  await move("d7", "d5");
  await phase("failed");
  await text("Rated Again");
  const learning = (await records()).at(-1);
  assert.equal(learning.log.rating, 1);
  assert.equal(learning.completed, true);
  assert.equal(learning.mistakes[0].played, "e5");
  await button("Finish");
  assert.equal(readFileSync(black.path, "utf8"), blackSource);
  report.blackLine = { learning: true, drag: true, cancel: true };

  const shortSource = '[Event "Full position practice"]\n\n1. e4 e5 2. Nf3 *\n';
  const short = await openRepertoire(documents, "Full position practice", shortSource);
  await top("train");
  await text("Start Practice");
  const prior = await readLocal(short.deckKey);
  await click('#topRight button[aria-label="Practice Full Repertoire"]');
  await text("Make your move");
  await boardAt(pieces(fen("e4 e5")));
  await move("g1", "f3");
  await text("Start Practice");
  assert.deepEqual(await readLocal(short.deckKey), prior);
  assert.equal(readFileSync(short.path, "utf8"), shortSource);
  report.fullRepertoire = true;
}

// The preceding Build test has visited this fork in the 10-game fixture.
// Observe native search events without substituting data or touching the index.
export async function testLineWeights({
  js,
  wait,
  documents,
  openRepertoire,
  top,
  clickText,
  report,
}) {
  const source =
    '[Event "Frequency"]\n[Start "[0,0,0,0,0]"]\n\n1. Nf3 d5 2. g3 Nf6 3. Bg2 e6 (3... c5 4. O-O) 4. O-O *\n';
  const file = await openRepertoire(documents, "Line frequency", source);
  await top("train");
  await js(async () => {
    const tauri = window.__TAURI_INTERNALS__;
    window.weightProfiles = [];
    const handler = tauri.transformCallback(({ payload }) => {
      if (payload[0].endsWith(":line-weights")) window.weightProfiles.push(payload[1]);
    });
    await tauri.invoke("plugin:event|listen", {
      event: "search_profile",
      handler,
      target: { kind: "Any" },
    });
  });
  await clickText("#topRight button", "Line options");
  await wait(() => {
    const select = [...document.querySelectorAll("#topRight select")].find((el) =>
      [...el.options].some((o) => o.value === "database"),
    );
    if (!select) return false;
    select.value = "database";
    select.dispatchEvent(new Event("change", { bubbles: true }));
    return true;
  }, "enable database frequency");
  await wait(() => window.weightProfiles.length > 0, "line practice reference lookup");
  const profile = await js(() => window.weightProfiles[0]);
  assert.equal(profile.purpose, "prefetch-cached");
  assert.notEqual(profile.source, "scan");
  assert.equal(readFileSync(file.path, "utf8"), source);
  report.databaseWeighting = profile;
}
