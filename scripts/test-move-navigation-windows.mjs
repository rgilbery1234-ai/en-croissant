import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { once } from "node:events";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { Chess } from "chessops/chess";
import { makeFen } from "chessops/fen";
import { parseSan } from "chessops/san";
import { connect, evaluate, invoke, until } from "./windows-webview.mjs";

assert.equal(process.platform, "win32");
assert.equal(process.env.GITHUB_ACTIONS, "true");
const [baseline, stable, candidate, stockfish, rawOutput = "navigation-results"] =
  process.argv.slice(2);
const output = resolve(rawOutput);
mkdirSync(output, { recursive: true });
const source =
  '[Event "Navigation benchmark"]\n[Result "*"]\n\n1. e4 e5 2. Nf3 Nc6 3. Bb5 (3. Bc4 Bc5) a6 4. Ba4 Nf6 5. O-O Be7 6. Re1 b5 7. Bb3 d6 8. c3 O-O 9. h3 Nb8 10. d4 Nbd7 11. c4 c6 12. cxb5 *\n';
const file = join(process.env.RUNNER_TEMP, "Navigation benchmark.pgn");
writeFileSync(file, source);
const results = {};
const save = () => writeFileSync(join(output, "navigation.json"), JSON.stringify(results, null, 2));
function boardPositions(moves) {
  const board = Chess.default();
  return ["", ...moves.split(" ")].map((san) => {
    if (san) board.play(parseSan(board, san));
    return makeFen(board.toSetup()).split(" ")[0];
  });
}
const fens = boardPositions(
  "e4 e5 Nf3 Nc6 Bb5 a6 Ba4 Nf6 O-O Be7 Re1 b5 Bb3 d6 c3 O-O h3 Nb8 d4 Nbd7 c4 c6 cxb5",
);
const italian = boardPositions("e4 e5 Nf3 Nc6 Bc4").at(-1);
const helpers = `(() => {
  const roles = {pawn:"p", knight:"n", bishop:"b", rook:"r", queen:"q", king:"k"};
  function boardFen() {
    const squares = new Map();
    for (const piece of document.querySelectorAll("#left cg-board piece")) {
      if (piece.cgFading || !piece.cgKey) continue;
      const role = Object.keys(roles).find(key => piece.classList.contains(key));
      if (!role || squares.has(piece.cgKey)) return "duplicate";
      squares.set(piece.cgKey, piece.classList.contains("white") ? roles[role].toUpperCase() : roles[role]);
    }
    return Array.from({length:8}, (_,r) => Array.from("abcdefgh", f => squares.get(f + (8-r)) || "1").join("")
      .replace(/1+/g, empty => empty.length)).join("/");
  }
  window.navTest = { boardFen, frames: [], samples: [], pending: null, running: false, expected: [] };
  const nav = window.navTest;
  const letters = {"♘":"N","♞":"N","♗":"B","♝":"B","♖":"R","♜":"R","♕":"Q","♛":"Q","♔":"K","♚":"K"};
  const start = (fen) => {
    if (nav.pending) nav.samples.push({superseded:true});
    nav.lastInput = performance.now();
    nav.settled = null;
    nav.pending = {fen, started:nav.lastInput};
  };
  document.addEventListener("keydown", event => {
    if (nav.running && ["ArrowLeft", "ArrowRight"].includes(event.key) && nav.expected.length) start(nav.expected.shift());
  }, true);
  nav.mouse = (selector, label, fen) => {
    const item = Array.from(document.querySelectorAll(selector)).find(el =>
      el.getClientRects().length && (label === null || el.textContent.trim().replace(/^./, c => letters[c] ?? c) === label));
    if (!item) throw new Error("Missing navigation control " + label);
    start(fen);
    item.click();
  };
  function frame(now) {
    if (nav.running) {
      if (nav.previousFrame) nav.frames.push(now - nav.previousFrame);
      nav.previousFrame = now;
      const active = document.querySelectorAll("#left cg-board piece.anim, #left cg-board piece.fading").length;
      nav.maxAnimating = Math.max(nav.maxAnimating, active);
      if (nav.pending && boardFen() === nav.pending.fen) {
        nav.samples.push({ms: performance.now() - nav.pending.started});
        nav.pending = null;
      }
      if (!nav.pending && !active && nav.lastInput && nav.settled === null) {
        nav.settled = performance.now() - nav.lastInput;
      }
    }
    requestAnimationFrame(frame);
  }
  requestAnimationFrame(frame);
  return true;
})()`;

let request = 20000;
async function key(socket, name, type, repeat = false) {
  const id = ++request;
  const code = name === "ArrowRight" ? 39 : 37;
  return new Promise((done, reject) => {
    const timer = setTimeout(() => finish(new Error("WebView key event stalled")), 5000);
    const listener = (event) => {
      const result = JSON.parse(event.data);
      if (result.id === id) finish(result.error);
    };
    function finish(error) {
      clearTimeout(timer);
      socket.removeEventListener("message", listener);
      if (error) reject(error);
      else done();
    }
    socket.addEventListener("message", listener);
    socket.send(
      JSON.stringify({
        id,
        method: "Input.dispatchKeyEvent",
        params: {
          type,
          key: name,
          code: name,
          windowsVirtualKeyCode: code,
          nativeVirtualKeyCode: code,
          autoRepeat: repeat,
        },
      }),
    );
  });
}

async function keyboard(socket, names, expected, repeat) {
  await evaluate(
    socket,
    `Object.assign(window.navTest,{expected:${JSON.stringify(expected)}}); true`,
  );
  for (const [i, name] of names.entries()) {
    const repeating = repeat && i > 0 && names[i - 1] === name;
    await key(socket, name, "rawKeyDown", repeating);
    if (!repeat || names[i + 1] !== name) await key(socket, name, "keyUp");
    await sleep(28);
  }
  const untouched = await evaluate(socket, "window.navTest.expected.length");
  assert.equal(untouched, 0, "Every keyboard event should reach the WebView.");
}

async function benchmark(socket, stockfishPath, version) {
  await until(
    () =>
      evaluate(
        socket,
        'document.querySelectorAll("#left cg-board piece").length >= 32 && [...document.querySelectorAll("#bottomRight button")].some(el => el.textContent.trim() === "e4")',
      ),
    "the complete board and repertoire",
  );
  await evaluate(socket, helpers);
  const durations =
    version === "0.15.1" ? [null] : version === "0.15.8" ? [200, 350] : [50, 100, 150, 200, 350, 0];
  const rows = [];
  const right = "ArrowRight";
  const left = "ArrowLeft";
  const selector = (icon) => `#bottomRight button:has(.tabler-icon-${icon})`;
  const mouse = (css, label, fen) =>
    evaluate(
      socket,
      `window.navTest.mouse(${JSON.stringify(css)},${JSON.stringify(label)},${JSON.stringify(fen)}); true`,
    );
  const board = (fen) =>
    until(
      () => evaluate(socket, `window.navTest.boardFen() === ${JSON.stringify(fen)}`),
      "the final board",
      3500,
    );

  if (version === "0.15.9" && process.env.CHESSORA_NAVIGATION_PREFLIGHT !== "1") {
    await board(fens[0]);
    const arrowCount = () =>
      evaluate(socket, 'document.querySelectorAll("#left svg.cg-shapes > g > g").length');
    const drawArrow = () =>
      evaluate(
        socket,
        `(async () => {
      const board = document.querySelector("#left cg-board");
      const rect = board.getBoundingClientRect();
      const event = (type, rank, target) => target.dispatchEvent(new MouseEvent(type, {
        button: 2, buttons: type === "mouseup" ? 0 : 2, bubbles: true,
        clientX: rect.left + rect.width * 4.5 / 8,
        clientY: rect.top + rect.height * (8.5 - rank) / 8,
      }));
      const settle = () => new Promise(done => setTimeout(done, 80));
      event("mousedown", 2, board);
      event("mousemove", 4, document);
      await settle();
      event("mouseup", 4, document);
      await settle();
      return true;
    })()`,
      );
    const before = await arrowCount();
    await drawArrow();
    assert.equal(await arrowCount(), before + 1, "A saved arrow should appear only once.");
    await drawArrow();
    assert.equal(await arrowCount(), before, "Drawing the same arrow again should remove it.");
    results[version].annotations = "draw and toggle passed";
    save();
  }

  async function run(label, duration, actions, finalFen) {
    await mouse(selector("chevrons-left"), null, fens[0]);
    await board(fens[0]);
    await sleep(375);
    await evaluate(
      socket,
      "document.activeElement?.blur(); Object.assign(window.navTest, {frames:[], samples:[], pending:null, previousFrame:null, settled:null, lastInput:null, maxAnimating:0, running:true}); true",
    );
    await actions();
    await board(finalFen);
    const result = await evaluate(
      socket,
      `(async () => {
      const nav = window.navTest;
      const deadline = performance.now() + 1100;
      while (nav.settled === null && performance.now() < deadline)
        await new Promise(done => requestAnimationFrame(done));
      nav.running = false;
      return {frames:nav.frames, samples:nav.samples, final:nav.boardFen(), settledMs:nav.settled, maxAnimating:nav.maxAnimating, fades:document.querySelectorAll("#left cg-board piece.fading").length};
    })()`,
    );
    assert.equal(result.final, finalFen);
    assert.ok(Number.isFinite(result.settledMs), "The renderer must finish the final animation.");
    if (label === "held right and left" && duration !== null) {
      assert.equal(
        result.maxAnimating > 0,
        duration > 0,
        "The animation setting must take effect.",
      );
    }
    if (label === "while Stockfish runs") assert.ok(result.maxAnimating > 0);
    rows.push({ label, duration, ...result });
    results[version].rows = rows;
    save();
  }
  const setAnimation = (duration) =>
    evaluate(
      socket,
      `(() => {
        const value = JSON.stringify({enabled:${duration > 0},duration:${duration || 200}});
        localStorage.setItem("piece-animation", value);
        window.dispatchEvent(new StorageEvent("storage", {key:"piece-animation",newValue:value,storageArea:localStorage}));
        return true;
      })()`,
    );
  for (const duration of durations) {
    if (duration != null) await setAnimation(duration);
    await run(
      "held right and left",
      duration,
      async () => {
        await keyboard(
          socket,
          Array(12).fill(right).concat(Array(8).fill(left)),
          fens.slice(1, 13).concat(fens.slice(4, 12).reverse()),
          true,
        );
      },
      fens[4],
    );
    await run(
      "alternating arrows",
      duration,
      () =>
        keyboard(
          socket,
          [right, left, right, left, right, left, right, left],
          [fens[1], fens[0], fens[1], fens[0], fens[1], fens[0], fens[1], fens[0]],
          false,
        ),
      fens[0],
    );
    await run(
      "controls and variation clicks",
      duration,
      async () => {
        const moves = "#bottomRight button";
        for (const [css, label, fen] of [
          [selector("chevron-right"), null, fens[1]],
          [selector("chevron-right"), null, fens[2]],
          [selector("chevron-left"), null, fens[1]],
          [moves, "Nf6", fens[8]],
          [moves, "Bc4", italian],
          [moves, "Bb5", fens[5]],
        ]) {
          await mouse(css, label, fen);
          await sleep(26);
        }
      },
      fens[5],
    );
    await run(
      "capture and reversal",
      duration,
      async () => {
        await mouse("#bottomRight button", "c6", fens[22]);
        await board(fens[22]);
        await sleep(375);
        await keyboard(
          socket,
          [right, left, right, left, right],
          [fens[23], fens[22], fens[23], fens[22], fens[23]],
          false,
        );
      },
      fens[23],
    );
    await until(
      () => evaluate(socket, '!document.querySelector("#left cg-board piece.fading")'),
      "the captured piece to clear",
      3500,
    );
  }
  if (stockfishPath) {
    if (version !== "0.15.1") await setAnimation(200);
    const engine = "navigation-stockfish";
    const tab = "navigation-benchmark";
    const analysis = invoke(
      socket,
      "get_best_moves",
      {
        id: engine,
        engine: resolve(stockfishPath),
        tab,
        goMode: { t: "Infinite" },
        options: {
          fen: fens[0] + " w KQkq - 0 1",
          moves: [],
          extraOptions: [
            { name: "Threads", value: "1" },
            { name: "Hash", value: "32" },
          ],
        },
      },
      120_000,
    );
    analysis.catch(() => {});
    await until(
      async () => (await invoke(socket, "get_engine_logs", { engine, tab })).length > 5,
      "running Stockfish analysis",
    );
    try {
      await run(
        "while Stockfish runs",
        200,
        () => keyboard(socket, Array(12).fill(right), fens.slice(1, 13), true),
        fens[12],
      );
    } finally {
      await invoke(socket, "kill_engines", { tab });
    }
  }
}

for (const [installer, appName, version] of [
  [baseline, "en-croissant", "0.15.1"],
  [stable, "Chessora", "0.15.8"],
  [candidate, "Chessora", "0.15.9"],
]) {
  execFileSync(resolve(installer), ["/S"], { timeout: 120000 });
  const executable = join(process.env.LOCALAPPDATA, appName, appName.toLowerCase() + ".exe");
  const port = 41780 + Number(version.split(".").at(-1));
  const ready = join(output, version + "-ready.json");
  const stop = join(output, version + "-stop");
  const wrapper = spawn(
    "pwsh",
    [
      "-NoProfile",
      "-File",
      fileURLToPath(new URL("./measure-windows-memory.ps1", import.meta.url)),
      executable,
      ready,
      stop,
      join(output, version + "-memory.csv"),
      "-IncludeCpu",
      "-InputPgn",
      file,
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
  const exited = once(wrapper, "exit");
  let socket;
  try {
    const hardware = await until(
      () => JSON.parse(readFileSync(ready, "utf8")),
      "the 8 GiB Windows job",
    );
    assert.equal(hardware.cap, 8 * 1024 ** 3);
    results[version] = { hardware };
    save();
    const target = await until(async () => {
      const tabs = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
      return tabs.find((tab) => tab.type === "page" && tab.webSocketDebuggerUrl);
    }, "native WebView");
    socket = await connect(target.webSocketDebuggerUrl);
    await until(() => evaluate(socket, "Boolean(window.__TAURI_INTERNALS__?.invoke)"), "Tauri IPC");
    assert.equal(await invoke(socket, "plugin:app|version", {}), version);
    await benchmark(socket, stockfish, version);
  } finally {
    socket?.close();
    writeFileSync(stop, "");
    assert.equal((await exited)[0], 0);
  }
}
