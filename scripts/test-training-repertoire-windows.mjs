import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { lineSnapshot } from "./test-line-training-windows.mjs";
import { invoke, until, webViewCommand } from "./windows-webview.mjs";

const french =
  '[Event "French prep"]\n[Orientation "black"]\n\n' +
  "1. e4 e6 2. d4 (2. Nf3 d5 3. Nc3 Nf6) d5 3. e5 (3. exd5 {Exchange study [%cal Ge6d5]} exd5 4. Nf3 Nf6) c5 *\n";
const drill = '[Event "Practice verification"]\n\n1. e4 e5 2. Nf3 $1 {A note [%cal Gg1f3]} *\n';
const title = "Explorer French prep";
const controls = "#topRight button";
const explorer = "[data-repertoire-explorer]";
const toggle = "#topRight button[aria-expanded]";
const rootPlacement = "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR";

export async function verifyTrainingRepertoire({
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
}) {
  const candidate = report.version === "0.16.12";
  const uiOnly = process.env.CHESSORA_TRAINING_UI_ONLY === "1";
  const practiceSource = uiOnly
    ? '[Event "French line practice"]\n[Start "[0,0,0,0]"]\n\n1. e4 e6 2. d4 d5 3. Nc3 Bb4 (3... Nf6 4. Bg5) 4. e5 {Saved note [%cal Ge4e5]} *\n'
    : drill;
  const sessionBounds = new Map();
  const button = (name) => clickText(controls, name);
  const view = (name) => clickText("#topRight label", name);
  const phase = (name) =>
    wait((name) => !!document.querySelector('[data-line-phase="' + name + '"]'), name, name);
  const capture = async (name, width = 1280, height = 960) => {
    await webViewCommand(socket, "Emulation.setDeviceMetricsOverride", {
      width,
      height,
      deviceScaleFactor: 1,
      mobile: false,
    });
    try {
      await sleep(250);
      const shot = await webViewCommand(socket, "Page.captureScreenshot");
      writeFileSync(join(output, name + ".png"), Buffer.from(shot.data, "base64"));
    } finally {
      await webViewCommand(socket, "Emulation.clearDeviceMetricsOverride");
      await sleep(350);
    }
  };
  async function capturePolish(name, checkControls = false) {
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
      try {
        await sleep(300);
        if (checkControls) {
          const visibility = await js(() => {
            const start = [...document.querySelectorAll("#topRight button")].find((el) =>
              el.textContent.trim().startsWith("Start Line Practice"),
            );
            const all = document.querySelector('#topRight [aria-label="Practise All Lines"]');
            const pane = start?.closest('[role="tabpanel"]');
            if (!pane || !all) return false;
            pane.scrollTop = 0;
            const bounds = pane.getBoundingClientRect();
            const pins = [...pane.querySelectorAll("[data-pinned-detail]")];
            const lastPin = pins.at(-1);
            if (lastPin) {
              // Frame the pins in the laptop capture without scrolling past Start or All.
              const pinBottom = lastPin.getBoundingClientRect().bottom;
              const startTop = Math.min(
                start.getBoundingClientRect().top,
                all.getBoundingClientRect().top,
              );
              pane.scrollTop = Math.max(
                0,
                Math.min(pinBottom - bounds.bottom + 5, startTop - bounds.top - 5),
              );
            }
            return [start, all].every((node) => {
              const box = node.getBoundingClientRect();
              return box.top >= bounds.top && box.bottom <= bounds.bottom;
            });
          });
          assert.equal(visibility, true, `Start and All are visible at ${width}×${height}`);
          await sleep(100);
        }
        if (["active", "retry", "rating", "progress"].includes(name)) {
          const boxes = await js(() => {
            const panel = document.querySelector("[data-line-phase]");
            const stop = [...panel.querySelectorAll("button")].find(
              (button) => button.textContent === "Stop practice",
            );
            const actions = panel.querySelector("[data-line-actions]");
            const progress = panel.querySelector('[aria-label="Line session progress"]');
            const clip = panel.closest('[role="tabpanel"]').getBoundingClientRect();
            const visible = (el) => {
              const bounds = el.getBoundingClientRect();
              return bounds.top >= clip.top && bounds.bottom <= clip.bottom;
            };
            return {
              visible: [stop, actions, progress].every(visible),
              positions: [stop, actions, progress].map((el) => el.getBoundingClientRect().top),
              boardRetained: window.sessionBoard === document.querySelector("#left cg-board"),
            };
          });
          assert.ok(boxes.visible, `Session controls fit at ${width}×${height} during ${name}`);
          assert.ok(boxes.boardRetained, "The chessboard instance survived the session transition");
          const previous = sessionBounds.get(width);
          if (previous)
            boxes.positions.forEach((top, i) =>
              assert.ok(
                Math.abs(top - previous[i]) <= 2,
                `Session control ${i} moved at ${width}×${height} during ${name}`,
              ),
            );
          else sessionBounds.set(width, boxes.positions);
        }
        const shot = await webViewCommand(socket, "Page.captureScreenshot");
        writeFileSync(
          join(output, `${name}-${width}x${height}.png`),
          Buffer.from(shot.data, "base64"),
        );
      } finally {
        await webViewCommand(socket, "Emulation.clearDeviceMetricsOverride");
        await sleep(350);
      }
    }
  }
  async function move(from, to) {
    const positions = await js(
      (from, to) => {
        const { x, y, width } = document.querySelector("#left cg-board").getBoundingClientRect();
        return [from, to].map((s) => ({
          x: x + (("abcdefgh".indexOf(s[0]) + 0.5) * width) / 8,
          y: y + ((8.5 - Number(s[1])) * width) / 8,
        }));
      },
      from,
      to,
    );
    for (const xy of positions)
      for (const type of ["mousePressed", "mouseReleased"])
        await webViewCommand(socket, "Input.dispatchMouseEvent", {
          type,
          x: Math.round(xy.x),
          y: Math.round(xy.y),
          button: "left",
          buttons: type === "mousePressed" ? 1 : 0,
          clickCount: 1,
        });
  }
  const lookup = (value) =>
    wait(
      (value) => {
        const input = document.querySelector('input[aria-label="Search repertoire"]');
        if (!input) return false;
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(input, value);
        input.dispatchEvent(new Event("input", { bubbles: true }));
        return true;
      },
      "Explorer search",
      value,
    );
  const clickInView = async (selector) => {
    await wait(
      (selector) => {
        const element = document.querySelector(selector);
        if (!element) return false;
        element.scrollIntoView({ block: "nearest" });
        return true;
      },
      "scroll to " + selector,
      selector,
    );
    await sleep(180);
    await click(selector);
  };
  const expand = () =>
    candidate ? clickText(toggle, "Repertoire Explorer") : button("Choose branch");
  const expandAll = async () => {
    await click(explorer + ' [aria-label="Explorer options"]');
    await clickText('[role="menuitem"]', "Expand all");
  };

  if (relaunch) {
    const saved = JSON.parse(readFileSync(join(work, "refinement-persistence.json"), "utf8"));
    assert.deepEqual(await lineSnapshot(js), saved.lines);
    await openRepertoire(documents, title);
    await view("Lines");
    await wait(
      () =>
        [...document.querySelectorAll("#topRight button[aria-expanded]")].some(
          (node) =>
            node.textContent.startsWith("Repertoire Explorer") &&
            node.textContent.includes("Exchange"),
        ),
      "restored Exchange scope",
    );
    await expand();
    await wait(
      () => document.querySelectorAll("[data-pinned]").length >= 2,
      "restored group and line pins",
    );
    assert.equal(await js(() => localStorage.getItem("repertoire-explorer-v1")), saved.preferences);
    await openRepertoire(documents, "Practice verification");
    assert.equal(await js((key) => localStorage.getItem(key), saved.classicKey), saved.classic);
    report.persistence = [
      "line FSRS histories",
      "Classic FSRS history",
      "bookmarks",
      "scope",
      "preferences",
    ];
    return;
  }

  if (!uiOnly) {
    const reference = join(work, "reference.pgn");
    const database = join(work, "Reference.db3");
    writeFileSync(reference, '[Event "Reference"]\n\n1. e4 e5 2. Nf3 *\n');
    await invoke(socket, "convert_pgn", {
      files: [reference],
      dbPath: database,
      title: "Reference",
      description: null,
      timestamp: null,
    });
    report.referenceGames = (await invoke(socket, "get_db_info", { file: database })).game_count;
    assert.equal(report.referenceGames, 1);
    await js(
      (database) => localStorage.setItem("reference-database", JSON.stringify(database)),
      database,
    );
  }

  const small = await openRepertoire(documents, "Practice verification", practiceSource);
  let classic;
  if (!uiOnly) {
    report.navigation = {};
    await profileNavigation(
      "small, Explorer closed",
      [rootPlacement, ...["e4", "e4 e5", "e4 e5 Nf3"].map((moves) => pieces(fen(moves)))],
      3,
    );
    await capture("01-positions");
    await button("Start Practice");
    await wait(
      () => document.querySelector("#topRight").innerText.includes("Make your move"),
      "Classic prompt",
    );
    const started = performance.now();
    // The first prompt can be either White answer. Read the legal board moves.
    if (
      await js(
        () =>
          !!document.querySelector("#left piece.black.pawn") &&
          [...document.querySelectorAll("#left piece.black.pawn")].some((p) => p.cgKey === "e5"),
      )
    ) {
      await move("g1", "f3");
    } else {
      await move("e2", "e4");
    }
    await wait(
      () => document.querySelector("#topRight").innerText.includes("How difficult"),
      "Classic rating",
    );
    report.classicMsIncludingDriver = Math.round(performance.now() - started);
    await button("Good");
    classic = await wait(
      (key) => {
        const value = localStorage.getItem(key);
        return JSON.parse(value || "{}").logs?.length && value;
      },
      "saved Classic review",
      small.deckKey,
    );
    const stop = await js(
      () =>
        [...document.querySelectorAll("#topRight button")].find(
          (el) => el.textContent.trim() === "Stop",
        )?.outerHTML,
    );
    if (stop) await button("Stop");
    await openRepertoire(documents, "Practice verification");
    const all = "#topRight button[aria-label='Practice Full Repertoire']";
    const fullStarted = performance.now();
    await click(all);
    await wait(
      () => document.querySelector("#topRight").innerText.includes("Make your move"),
      "full repertoire prompt",
    );
    report.fullPromptMsIncludingDriver = Math.round(performance.now() - fullStarted);
    await button("Stop");
  }

  await view("Lines");
  if (candidate)
    await wait(
      () =>
        !!document.querySelector('#topRight button[aria-expanded="false"]') &&
        document.querySelector("#topRight").innerText.includes("Repertoire Explorer"),
      "collapsed Explorer",
    );
  if (uiOnly) await capturePolish("lines");
  else await capture("02-lines-collapsed");
  if (candidate) {
    await button("Options");
  } else {
    await button("Line options");
  }
  if (!uiOnly) await capture("05-options", 960, 850);
  await js((marked) => {
    const select = [...document.querySelectorAll("select")].find((node) =>
      [...node.options].some((o) => o.value === "sequential"),
    );
    select.value = "sequential";
    select.dispatchEvent(new Event("change", { bubbles: true }));
    if (marked) {
      const start = document.querySelector('[aria-label="Start lines from"]');
      start.value = "marked";
      start.dispatchEvent(new Event("change", { bubbles: true }));
    }
  }, uiOnly);
  await button(candidate ? "Options" : "Line options");
  if (candidate) {
    await expand();
    await wait(
      () => !!document.querySelector("[data-training-explorer]"),
      "expanded practice Explorer",
    );
  }
  await button("Start Line Practice");
  await phase("user");
  assert.equal(await js(() => !!document.querySelector("[data-training-explorer]")), false);
  if (uiOnly) {
    await boardAt(pieces(fen("e4 e6 d4 d5")));
    await wait(
      () => document.querySelector("[data-line-opening]")?.textContent.includes("French Defense"),
      "established French opening",
    );
    const opening = await js(() => document.querySelector("[data-line-opening]").innerText);
    assert.doesNotMatch(opening, /Winawer/);
    assert.equal(await js(() => document.querySelectorAll("[data-played-moves] li").length), 0);
    const text = await js(() => document.querySelector("[data-line-phase]").innerText);
    assert.doesNotMatch(text, /Accuracy|Streak|(?:Correct|Incorrect)\s+\d/);
    await js(() => {
      window.sessionBoard = document.querySelector("#left cg-board");
    });
  } else {
    await capture("06-active", 960, 850);
  }

  await move("a2", "a3");
  await phase("failed");
  if (uiOnly) await capturePolish("retry");
  else await capture("07-incorrect", 960, 850);
  await button("Retry line");
  await phase("user");
  await boardAt(uiOnly ? pieces(fen("e4 e6 d4 d5")) : rootPlacement);
  await move(uiOnly ? "b1" : "e2", uiOnly ? "c3" : "e4");
  await boardAt(pieces(fen(uiOnly ? "e4 e6 d4 d5 Nc3 Bb4" : "e4 e5")));
  await phase("user");
  if (uiOnly) {
    await wait(
      () =>
        document.querySelector("[data-line-opening]")?.textContent.includes("Winawer Variation"),
      "Winawer identified after Bb4",
    );
    const moves = await js(() => document.querySelector("[data-played-moves] li").textContent);
    assert.equal(moves, "3.Nc3Bb4");
    await capturePolish("active");
  }
  const lineStarted = performance.now();
  await move(uiOnly ? "e4" : "g1", uiOnly ? "e5" : "f3");
  await phase("rate");
  report.lineRatingMsIncludingDriver = Math.round(performance.now() - lineStarted);
  if (uiOnly) await capturePolish("rating");
  else await capture("08-rating", 960, 850);
  await button("Good");
  if (uiOnly) {
    await wait(() => {
      const text = document.querySelector("[data-line-phase]")?.innerText;
      return text?.includes("Line 2 of 2") && text.includes("1 / 2 · 50%");
    }, "next line and updated session progress");
    await capturePolish("progress");
    await button("Stop practice");
  }
  await wait(() => !document.querySelector("[data-line-phase]"), "line review committed");
  const lines = await lineSnapshot(js);
  assert.equal(lines.reviews.length, 2);
  assert.equal(lines.cards.length, 1);
  await button("Show all lines");
  await wait(
    () => !!document.querySelector("#bottomRight [data-line-viewer]"),
    "saved line viewer",
  );
  await button("Tree notation");

  if (!uiOnly) {
    const annotated = await openRepertoire(documents, "Explorer large training", large.source);
    await profileNavigation("large, Explorer closed");
    if (candidate) {
      await click('#topRight [role="tab"][id$="tab-analysis"]');
      await profileNavigation("large, normal study");
      await click('#topRight [role="tab"][id$="tab-practice"]');
    }
    await view("Lines");
    await expand();
    await wait(() => !!document.querySelector("[data-repertoire-explorer]"), "Explorer loaded");
    // In v0.16.11 the standalone Explorer makes the arrow buttons read-only, but
    // the shared keyboard navigation remains available on the board.
    await profileNavigation("large, Explorer open");
    if (process.env.CHESSORA_TEST_STOCKFISH) {
      const engine = "training-refinement-stockfish";
      const tab = "training-refinement-profile";
      const request = invoke(
        socket,
        "get_best_moves",
        {
          id: engine,
          engine: process.env.CHESSORA_TEST_STOCKFISH,
          tab,
          goMode: { t: "Infinite" },
          options: {
            fen: fen("e4 e5"),
            moves: [],
            extraOptions: [
              { name: "Threads", value: "1" },
              { name: "Hash", value: "32" },
            ],
          },
        },
        120000,
      );
      request.catch(() => {});
      try {
        await until(
          async () => (await invoke(socket, "get_engine_logs", { engine, tab })).length > 5,
          "running Stockfish analysis",
        );

        await profileNavigation("large, Explorer open, Stockfish");
      } finally {
        await invoke(socket, "kill_engines", { tab });
      }
    }
    assert.equal(readFileSync(annotated.path, "utf8"), large.source);

    if (candidate) {
      await openRepertoire(
        documents,
        "Explorer Transposed orders",
        '[Event "Two transposed orders"]\n\n1. e4 Nf6 (1... d6 2. Nf3 Nf6 3. d3 e5 4. Nc3) 2. Nf3 d6 3. d3 e5 4. Nc3 *\n',
      );
      await view("Lines");
      const expectProgress = (value) =>
        wait(
          (value) => document.querySelector("#topRight").innerText.includes(value),
          value,
          value,
        );
      await expectProgress("0 / 1");
      await button("Options");
      const merge = (enabled) =>
        wait(
          (enabled) => {
            const input = [...document.querySelectorAll("label")].find(
              (node) => node.textContent === "Merge transposed lines",
            )?.control;
            if (!input) return false;
            if (input.checked !== enabled) input.click();
            return input.checked === enabled;
          },
          "merge transposed lines setting",
          enabled,
        );
      await merge(false);
      await expectProgress("0 / 2");
      await merge(true);
      await expectProgress("0 / 1");
      await button("Options");
      report.transposedEligible = [1, 2, 1];
    }
  }

  const saved = await openRepertoire(documents, title, french);
  await view("Lines");
  await expand();
  if (!uiOnly) await expandAll();
  if (!candidate) await capture("03-hierarchy");
  await lookup("Exchange study");
  const group = '[data-index]:has([data-explorer-row][aria-label$="3.exd5"])';
  await clickInView(explorer + " " + group + ' button[aria-label="Bookmark variation"]');
  if (candidate) {
    await clickInView(explorer + " " + group + ' button[aria-label^="Set training scope to"]');
  } else {
    await click(explorer + " " + group + ' button[aria-label^="Actions for"]');
    await clickText('[role="menuitem"]', "Set Lines training scope");
  }
  await boardAt(pieces(fen("e4 e6 d4 d5 exd5")));
  if (candidate) {
    await lookup("e4 e6 d4 d5 exd5 exd5 Nf3 Nf6");
    const leaf = '[data-index]:has([data-explorer-row][aria-label$="4...Nf6"])';
    await clickInView(explorer + " " + leaf + ' button[aria-label="Bookmark variation"]');
  }
  await clickInView(explorer + ' button[aria-label="Clear search"]');
  if (candidate) {
    await wait(
      () =>
        !!document.querySelector("#topRight [data-training-explorer]") &&
        !!document.querySelector('#bottomRight button[aria-label="Open repertoire explorer"]'),
      "independent Tree Notation",
    );
    await wait(
      () => document.querySelectorAll("[data-pinned]").length >= 2,
      "group and individual line pins",
    );
    if (uiOnly) {
      const labels = await js(() =>
        [...document.querySelectorAll("[data-pinned-detail]")].map((label) => label.textContent),
      );
      assert.equal(labels.length, 2);
      assert.equal(new Set(labels).size, 2);
      await capturePolish("explorer", true);
      report.polish = {
        resolutions: ["1920×1080", "1366×768"],
        labels,
        practiceButtonsVisible: true,
      };
    } else {
      await capture("03-hierarchy");
      await capture("04-pinned-compact", 960, 850);
    }
    const label = () =>
      js(
        () =>
          [...document.querySelectorAll("#topRight button[aria-expanded]")].find((node) =>
            node.textContent.startsWith("Repertoire Explorer"),
          )?.textContent,
      );
    const scopeBeforeStudy = await label();
    assert.match(scopeBeforeStudy, /Exchange/);
    await clickInView(explorer + ' [data-pinned] [data-explorer-row][aria-label$="4...Nf6"]');
    await boardAt(pieces(fen("e4 e6 d4 d5 exd5 exd5 Nf3 Nf6")));
    assert.equal(await label(), scopeBeforeStudy);

    if (!uiOnly) {
      await clickInView(explorer + ' [aria-label="Explorer options"]');
      await clickText('[role="menuitem"]', "Detailed");
      await wait(
        () => !!document.querySelector("[data-training-explorer][data-detailed]"),
        "Detailed hierarchy",
      );
      await click(explorer + ' [aria-label="Explorer options"]');
      await clickText('[role="menuitem"]', "Simplified");
    }
  } else {
    await capture("04-pinned-compact", 960, 850);
  }
  assert.equal(readFileSync(saved.path, "utf8"), french);
  assert.equal(readFileSync(small.path, "utf8"), practiceSource);
  assert.deepEqual(await lineSnapshot(js), lines);
  if (uiOnly) {
    report.sessionPresentation = {
      openingAfterPlayedMoves: true,
      stableControls: true,
      reviewCount: lines.reviews.length,
    };
    return;
  }
  writeFileSync(
    join(work, "refinement-persistence.json"),
    JSON.stringify({
      lines,
      classic,
      classicKey: small.deckKey,
      preferences: await js(() => localStorage.getItem("repertoire-explorer-v1")),
    }),
  );
  report.checks = [
    "Classic and Full Repertoire Practice",
    "sequential Line Practice",
    "failed and successful FSRS reviews",
    "White and Black repertoires",
    "scope selection",
    "bookmarks",
    "exact PGN preservation",
  ];

  async function profileNavigation(label, positions = large.mainFens, depth = 8) {
    await boardAt(positions[0]);
    await js(
      (expected) => {
        document.activeElement?.blur();
        const board = document.querySelector("#left cg-board");
        const roles = { pawn: "p", knight: "n", bishop: "b", rook: "r", queen: "q", king: "k" };
        const trace = (window.trainingTrace = {
          frames: [],
          input: [],
          activeFrames: 0,
          duplicateFrames: 0,
          running: true,
          remount: false,
        });
        let last,
          pending,
          index = 0;
        function input(e) {
          if (e.key === "ArrowRight" || e.key === "ArrowLeft")
            pending = { start: performance.now(), target: expected[index++] };
        }
        const frame = (time) => {
          if (!trace.running) {
            document.removeEventListener("keydown", input, true);
            return;
          }
          if (last !== undefined) trace.frames.push(time - last);
          last = time;
          trace.remount ||= board !== document.querySelector("#left cg-board");
          const squares = new Map();
          for (const piece of board.querySelectorAll("piece")) {
            if (piece.cgFading || !piece.cgKey) continue;
            const role = Object.keys(roles).find((r) => piece.classList.contains(r));
            if (!role || squares.has(piece.cgKey)) trace.duplicateFrames++;
            if (role)
              squares.set(
                piece.cgKey,
                piece.classList.contains("white") ? roles[role].toUpperCase() : roles[role],
              );
          }
          if (board.querySelector("piece.anim")) trace.activeFrames++;
          const placement = Array.from({ length: 8 }, (_, rank) =>
            Array.from("abcdefgh", (file) => squares.get(file + (8 - rank)) ?? "1")
              .join("")
              .replace(/1+/g, (empty) => empty.length),
          ).join("/");
          if (pending?.target === placement) {
            trace.input.push(performance.now() - pending.start);
            pending = undefined;
          }
          requestAnimationFrame(frame);
        };
        document.addEventListener("keydown", input, true);
        requestAnimationFrame(frame);
      },
      [...positions.slice(1, depth + 1), ...positions.slice(0, depth).reverse()],
    );
    await arrows("ArrowRight", depth);
    await boardAt(positions[depth]);
    await arrows("ArrowLeft", depth);
    await boardAt(positions[0]);
    await sleep(300);
    const trace = await js(() => {
      const data = window.trainingTrace;
      data.running = false;
      return data;
    });
    assert.equal(trace.remount, false);
    assert.ok(trace.input.length > 0);
    assert.ok(trace.activeFrames > 0);
    const percentile = (values, frac) =>
      +[...values].sort((a, b) => a - b)[Math.ceil(values.length * frac) - 1].toFixed(1);
    report.navigation[label] = {
      samples: trace.input.length,
      inputP50: percentile(trace.input, 0.5),
      inputP95: percentile(trace.input, 0.95),
      frameP95: percentile(trace.frames, 0.95),
      worstFrame: percentile(trace.frames, 1),
      activeFrames: trace.activeFrames,
      duplicateFrames: trace.duplicateFrames,
      boardRemounted: trace.remount,
    };
  }
}
