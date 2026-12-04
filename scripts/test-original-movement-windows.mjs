import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import {
  copyFileSync,
  createReadStream,
  linkSync,
  mkdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { open } from "node:fs/promises";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { Chess } from "chessops/chess";
import { makeFen } from "chessops/fen";
import { parseSan } from "chessops/san";
import { connect, evaluate, invoke, until, webViewCommand } from "./windows-webview.mjs";
import { writeMovementReplay } from "./windows-movement-replay.mjs";

assert.equal(process.platform, "win32");
assert.equal(process.env.GITHUB_ACTIONS, "true", "Use a disposable Windows runner.");
const [upstreamInstaller, stableInstaller, previewInstaller, directory, mode] =
  process.argv.slice(2);
assert.ok(
  ["offline", "gigabase"].includes(mode),
  "Choose the offline or full Gigabase comparison.",
);
const output = resolve(directory);
const work = join(process.env.RUNNER_TEMP, "Chessora movement comparison");
const documents = join(work, "PGNs");
const file = join(documents, "Movement comparison.pgn");
const modernDb = join(work, "Gigabase.db3");
const stableDb = join(work, "Gigabase-stable.db3");
const originalDb = join(work, "Gigabase-upstream.db3");
const indexPath = (path) => path.replace(/\.db3$/, ".ecsi");
const gameCount = 10_235_596;
const line = "e4 e5 Nf3 Nc6 Bb5 a6 Ba4 Nf6 O-O Be7 Re1 b5 Bb3 d6 c3 O-O h3 Nb8 d4 Nbd7 c4 c6 cxb5";
const pgn = `[Event "Movement comparison"]\n[Result "*"]\n\n1. e4 e5 2. Nf3 Nc6 3. Bb5 (3. Bc4 Bc5) a6 4. Ba4 Nf6 5. O-O Be7 6. Re1 b5 7. Bb3 d6 8. c3 O-O 9. h3 Nb8 10. d4 Nbd7 11. c4 c6 12. cxb5 *\n`;
const apps = [
  {
    version: "0.15.1",
    name: "en-croissant",
    label: "En Croissant 0.15.1",
    installer: upstreamInstaller,
  },
  { version: "0.15.9", name: "Chessora", label: "Chessora 0.15.9", installer: stableInstaller },
  {
    version: "0.15.10",
    name: "Chessora",
    label: "Chessora 0.15.10 preview",
    installer: previewInstaller,
  },
];
const report = { mode, apps: {} };
const clips = {};
const save = () => writeFileSync(join(output, "movement.json"), JSON.stringify(report, null, 2));
mkdirSync(documents, { recursive: true });
mkdirSync(output, { recursive: true });
writeFileSync(file, pgn);
writeFileSync(join(documents, "Movement comparison.info"), '{"type":"repertoire","tags":[]}');

function positions(moves) {
  const chess = Chess.default();
  return ["", ...moves.split(" ")].map((san) => {
    if (san) {
      const move = parseSan(chess, san);
      assert.ok(move, san);
      chess.play(move);
    }
    return makeFen(chess.toSetup());
  });
}
const fens = positions(line);
const boards = fens.map((fen) => fen.split(" ", 1)[0]);
const variation = positions("e4 e5 Nf3 Nc6 Bc4").at(-1).split(" ", 1)[0];

let nextPort = 41900;
async function withApp(app, phase, workWith, memoryGiB = 8) {
  const scenario = `${app.version}-${phase}`;
  const port = ++nextPort;
  const ready = join(work, `${scenario}.ready`);
  const stop = join(work, `${scenario}.stop`);
  const memory = join(output, `${scenario}-memory.csv`);
  const executable = join(process.env.LOCALAPPDATA, app.name, `${app.name.toLowerCase()}.exe`);
  const wrapper = spawn(
    "pwsh",
    [
      "-NoProfile",
      "-File",
      resolve("scripts/measure-windows-memory.ps1"),
      executable,
      ready,
      stop,
      memory,
      "-IncludeCpu",
      "-MemoryGiB",
      String(memoryGiB),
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
      `the ${scenario} Windows job`,
    );
    assert.equal(hardware.cap, memoryGiB * 1024 ** 3);
    const target = await until(async () => {
      const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
      return targets.find((item) => item.type === "page" && item.webSocketDebuggerUrl);
    }, `the ${scenario} WebView`);
    socket = await connect(target.webSocketDebuggerUrl);
    await until(() => evaluate(socket, "Boolean(window.__TAURI_INTERNALS__?.invoke)"), "Tauri IPC");
    assert.equal(await invoke(socket, "plugin:app|version", {}), app.version);
    console.log(`Started ${app.label} for ${phase} with a ${memoryGiB} GiB process-tree cap.`);
    return await workWith(socket, hardware);
  } catch (error) {
    if (socket?.readyState === WebSocket.OPEN) {
      const shot = await webViewCommand(socket, "Page.captureScreenshot", {}, 8000).catch(
        () => null,
      );
      if (shot)
        writeFileSync(join(output, `${scenario}-failure.png`), Buffer.from(shot.data, "base64"));
      const state = await evaluate(
        socket,
        `({
        board:window.movementTest?.fen(), inputs:window.movementTest?.inputs,
        build:document.querySelector("#topRight")?.innerText?.slice(0,800),
      })`,
        5000,
      ).catch(() => null);
      if (state)
        writeFileSync(join(output, `${scenario}-failure.json`), JSON.stringify(state, null, 2));
    }
    throw error;
  } finally {
    socket?.close();
    writeFileSync(stop, "");
    assert.equal((await exited)[0], 0, `The Windows job for ${scenario} failed.`);
  }
}

async function click(socket, selector, label = null) {
  return until(
    () =>
      evaluate(
        socket,
        `(() => {
    const label = ${JSON.stringify(label)};
    const item = [...document.querySelectorAll(${JSON.stringify(selector)})].find(el =>
      el.getClientRects().length && (label === null || el.textContent.trim() === label));
    if (!item) return false;
    item.click();
    return true;
  })()`,
      ),
    label ?? selector,
  );
}

async function openRepertoire(socket, legacyPreference = false) {
  await evaluate(
    socket,
    `
    sessionStorage.clear();
    localStorage.setItem("document-dir", ${JSON.stringify(JSON.stringify(documents))});
    localStorage.removeItem("reference-database");
    ${legacyPreference ? `localStorage.setItem("piece-animation", '{"enabled":false,"duration":350}');` : `localStorage.removeItem("piece-animation");`}
    location.reload(); true;
  `,
  );
  await click(socket, 'a[href="/files"]');
  await click(socket, "span, p", "Movement comparison");
  await until(
    () =>
      evaluate(
        socket,
        'Array.from(document.querySelectorAll("button")).some(el => el.getClientRects().length && el.textContent.trim() === "e4")',
      ),
    "the parsed repertoire preview",
  );
  await click(socket, "button:has(.tabler-icon-zoom-check)");
  await click(socket, '[role="tab"]', "Practice");
  await click(socket, '[role="tab"]', "Build");
  await until(
    () =>
      evaluate(
        socket,
        'document.querySelector("#topRight")?.innerText.includes("Select a reference database to use the Build view.")',
      ),
    "Build with the reference database cleared",
  );
}

const observation = `(() => {
  const board = document.querySelector("#left cg-board");
  const role = {pawn:"p",knight:"n",bishop:"b",rook:"r",queen:"q",king:"k"};
  const figurine = {"♘":"N","♞":"N","♗":"B","♝":"B","♖":"R","♜":"R","♕":"Q","♛":"Q","♔":"K","♚":"K"};
  function pieces() {
    return [...board.children].filter(el => el.tagName === "PIECE" && !el.cgFading && el.cgKey);
  }
  function fen() {
    const squares = new Map();
    for (const piece of pieces()) {
      const kind = Object.keys(role).find(key => piece.classList.contains(key));
      if (!kind || squares.has(piece.cgKey)) return "duplicate";
      squares.set(piece.cgKey, piece.classList.contains("white") ? role[kind].toUpperCase() : role[kind]);
    }
    return Array.from({length:8}, (_,r) => Array.from("abcdefgh", f => squares.get(f + (8-r)) || "1").join("")
      .replace(/1+/g, empty => empty.length)).join("/");
  }
  const state = window.movementTest = { fen, events: [] };
  const active = () => Boolean(board.querySelector("piece.anim, piece.fading"));
  state.mark = expected => {
    if (state.pending) state.pending.superseded = true;
    const event = {expected, input:performance.now(), interrupted:active()};
    state.inputs.push(event);
    state.pending = event;
  };
  state.findButton = (selector, label) => [...document.querySelectorAll(selector)].find(el =>
    el.getClientRects().length && (label === null || el.textContent.trim().replace(/^./, c => figurine[c] ?? c) === label));
  state.start = () => Object.assign(state, {
    frames:[], inputs:[], keyboard:[], pending:null, started:performance.now(),
    boardWidth:board.getBoundingClientRect().width, running:true,
  });
  document.addEventListener("keydown", event => {
    if (state.running && ["ArrowRight", "ArrowLeft"].includes(event.key) && state.keyboard.length) {
      state.mark(state.keyboard.shift());
    }
  }, true);
  function frame(now) {
    if (state.running) {
      const animating = active();
      const pending = state.pending;
      if (pending && fen() === pending.expected) {
        pending.latency = performance.now() - pending.input;
        state.pending = null;
      }
      const pawn = pieces().find(el => el.classList.contains("white") && el.classList.contains("pawn") &&
        ["e2","e4"].includes(el.cgKey));
      const y = pawn?.style.transform ? new DOMMatrixReadOnly(pawn.style.transform).m42 * 8 / state.boardWidth : null;
      state.frames.push({time:now, animating, pawnY:y});
    }
    requestAnimationFrame(frame);
  }
  requestAnimationFrame(frame);
  return { viewport:[innerWidth,innerHeight], scale:devicePixelRatio, board:[board.clientWidth,board.clientHeight] };
})()`;

async function watchSearch(socket) {
  await evaluate(
    socket,
    `(async () => {
    const tauri = window.__TAURI_INTERNALS__;
    const callback = tauri.transformCallback(({payload}) => {
      window.movementTest.events.push({time:performance.now(), id:payload.id,
        phase:payload.phase ?? "searching", progress:payload.progress, finished:payload.finished});
    });
    await tauri.invoke("plugin:event|listen", {event:"search_progress",handler:callback,target:{kind:"Any"}});
    return true;
  })()`,
  );
}

const moveControl = (name) => `#bottomRight button:has(.tabler-icon-${name})`;
const waitBoard = (socket, fen) =>
  until(
    () => evaluate(socket, `window.movementTest.fen() === ${JSON.stringify(fen)}`),
    "the expected board",
    5000,
  );
const inputKey = (socket, direction, type, repeat) => {
  const key = direction === "right" ? "ArrowRight" : "ArrowLeft";
  const code = direction === "right" ? 39 : 37;
  return webViewCommand(socket, "Input.dispatchKeyEvent", {
    type,
    key,
    code: key,
    windowsVirtualKeyCode: code,
    nativeVirtualKeyCode: code,
    autoRepeat: repeat,
  });
};

async function keys(socket, directions, expected, repeat = false) {
  await evaluate(socket, `window.movementTest.keyboard = ${JSON.stringify(expected)}; true`);
  for (const [i, direction] of directions.entries()) {
    await inputKey(socket, direction, "rawKeyDown", repeat && directions[i - 1] === direction);
    if (!repeat || directions[i + 1] !== direction)
      await inputKey(socket, direction, "keyUp", false);
    await sleep(28);
  }
  assert.equal(await evaluate(socket, "window.movementTest.keyboard.length"), 0);
}

const pointer = (socket, type, [x, y], down) =>
  webViewCommand(socket, "Input.dispatchMouseEvent", {
    type,
    x,
    y,
    buttons: down ? 1 : 0,
    ...(type === "mouseMoved" ? {} : { button: "left", clickCount: 1 }),
  });
async function pointerClick(socket, point) {
  await pointer(socket, "mousePressed", point, true);
  await pointer(socket, "mouseReleased", point, false);
}

async function buttonMove(socket, selector, label, fen) {
  const point = await evaluate(
    socket,
    `(() => {
    const item = window.movementTest.findButton(${JSON.stringify(selector)}, ${JSON.stringify(label)});
    if (!item) throw new Error("Missing move control " + ${JSON.stringify(label ?? selector)});
    item.scrollIntoView({block:"nearest"});
    const r = item.getBoundingClientRect();
    window.movementTest.mark(${JSON.stringify(fen)});
    return [r.left + r.width/2, r.top + r.height/2];
  })()`,
  );
  await pointerClick(socket, point);
  await sleep(26);
}

async function movePawn(socket, drag) {
  const [origin, destination] = await evaluate(
    socket,
    `(() => {
    const r = document.querySelector("#left cg-board").getBoundingClientRect();
    return [6.5, 4.5].map(row => [r.left + r.width*4.5/8, r.top + r.height*row/8]);
  })()`,
  );
  if (drag) {
    await pointer(socket, "mousePressed", origin, true);
    for (const ratio of [0.2, 0.4, 0.6, 0.8, 1]) {
      await pointer(
        socket,
        "mouseMoved",
        [origin[0], origin[1] + ratio * (destination[1] - origin[1])],
        true,
      );
      await sleep(18);
    }
  } else {
    await pointerClick(socket, origin);
  }
  await evaluate(socket, `window.movementTest.mark(${JSON.stringify(boards[1])}); true`);
  if (drag) await pointer(socket, "mouseReleased", destination, false);
  else await pointerClick(socket, destination);
}

const alternating = Array.from({ length: 10 }, (_, i) => (i % 2 === 0 ? "right" : "left"));
const scenarios = [
  { name: "Single move", end: boards[1], play: (socket) => keys(socket, ["right"], [boards[1]]) },
  {
    name: "Held arrows",
    end: boards[4],
    play: (socket) =>
      keys(
        socket,
        Array(12).fill("right").concat(Array(8).fill("left")),
        boards.slice(1, 13).concat(boards.slice(4, 12).reverse()),
        true,
      ),
  },
  {
    name: "Rapid reversals",
    end: boards[0],
    play: (socket) =>
      keys(
        socket,
        alternating,
        alternating.map((direction) => (direction === "right" ? boards[1] : boards[0])),
      ),
  },
  {
    name: "Controls and variations",
    end: boards[5],
    play: async (socket) => {
      await buttonMove(socket, moveControl("chevron-right"), null, boards[1]);
      await buttonMove(socket, moveControl("chevron-left"), null, boards[0]);
      await buttonMove(socket, "#bottomRight button", "Nf6", boards[8]);
      await buttonMove(socket, "#bottomRight button", "Bc4", variation);
      await buttonMove(socket, "#bottomRight button", "Bb5", boards[5]);
    },
  },
  { name: "Click a piece", end: boards[1], play: (socket) => movePawn(socket, false) },
  { name: "Drag a piece", end: boards[1], play: (socket) => movePawn(socket, true) },
];

async function reset(socket) {
  await click(socket, moveControl("chevrons-left"));
  await waitBoard(socket, boards[0]);
  await sleep(270);
  await evaluate(socket, "document.activeElement?.blur(); true");
}

async function recordScenario(socket, scenario, onStart) {
  await reset(socket);
  await evaluate(socket, "window.movementTest.start(); true");
  if (onStart) await onStart();
  await scenario.play(socket);
  await waitBoard(socket, scenario.end);
  const record = await evaluate(
    socket,
    `(async () => {
    const state = window.movementTest;
    const stop = performance.now() + 1300;
    while ((state.pending || document.querySelector("#left cg-board piece.anim, #left cg-board piece.fading")) && performance.now() < stop) {
      await new Promise(resolve => requestAnimationFrame(resolve));
    }
    state.running = false;
    const end = performance.now();
    const last = state.inputs.at(-1);
    const settled = state.frames.find(frame => frame.time >= last.input + last.latency && !frame.animating);
    return {inputs:state.inputs, frames:state.frames, final:state.fen(), boardWidth:state.boardWidth,
      lastInputToRestMs:(settled?.time ?? end) - last.input,
      pending:!!state.pending, unfinished:!!document.querySelector("#left cg-board piece.anim, #left cg-board piece.fading"),
      searchEvents:state.events.filter(event => event.time >= state.started && event.time <= end)};
  })()`,
  );
  assert.equal(record.final, scenario.end, scenario.name);
  assert.equal(record.pending || record.unfinished, false, scenario.name);
  return { name: scenario.name, ...record };
}

async function capture(socket, scenario) {
  const frames = [];
  let start;
  const listener = ({ data }) => {
    const event = JSON.parse(data);
    if (event.method !== "Page.screencastFrame") return;
    const { data: jpeg, metadata, sessionId } = event.params;
    const time = (metadata.timestamp ?? Date.now() / 1000) * 1000;
    start ??= time;
    frames.push({ t: Math.round(time - start), jpeg });
    void webViewCommand(socket, "Page.screencastFrameAck", { sessionId }).catch(() => {});
  };
  await reset(socket);
  socket.addEventListener("message", listener);
  try {
    await webViewCommand(socket, "Page.startScreencast", {
      format: "jpeg",
      quality: 70,
      maxWidth: 900,
      maxHeight: 640,
    });
    await sleep(180);
    await evaluate(socket, "window.movementTest.start(); true");
    await scenario.play(socket);
    await sleep(450);
    await webViewCommand(socket, "Page.stopScreencast");
  } catch (error) {
    if (!/screencast|not supported|did not finish/i.test(error.message)) throw error;
    console.log(`Screencast unavailable, capturing WebView screenshots for ${scenario.name}.`);
  } finally {
    socket.removeEventListener("message", listener);
    await evaluate(socket, "window.movementTest.running = false; true");
  }
  if (frames.length >= 3) return frames;

  await reset(socket);
  frames.length = 0;
  let recording = true;
  const begun = Date.now();
  const screenshots = (async () => {
    while (recording) {
      const t = Date.now() - begun;
      const { data: jpeg } = await webViewCommand(socket, "Page.captureScreenshot", {
        format: "jpeg",
        quality: 65,
      });
      frames.push({ t, jpeg });
      await sleep(38);
    }
  })();
  try {
    await sleep(140);
    await evaluate(socket, "window.movementTest.start(); true");
    await scenario.play(socket);
    await sleep(380);
  } finally {
    recording = false;
    await screenshots;
    await evaluate(socket, "window.movementTest.running = false; true");
  }
  assert.ok(frames.length >= 3, `Expected rendered WebView frames for ${scenario.name}.`);
  return frames;
}

const reference = (socket, database) =>
  evaluate(
    socket,
    `(() => {
  const newValue = ${JSON.stringify(JSON.stringify(database))};
  localStorage.setItem("reference-database", newValue);
  window.dispatchEvent(new StorageEvent("storage", {key:"reference-database", newValue, storageArea:localStorage}));
  return true;
})()`,
  );

async function compare(app, phase, database) {
  await withApp(app, phase, async (socket, hardware) => {
    await openRepertoire(socket);
    const display = await evaluate(socket, observation);
    const evidence = { hardware, display, scenarios: [] };
    report.apps[app.version][phase] = evidence;
    if (database) await watchSearch(socket);
    // The first burst starts as the real Build search starts. Other cases run while coverage progresses.
    const order = database
      ? [scenarios[1], ...scenarios.filter((item) => item !== scenarios[1])]
      : scenarios;
    for (const scenario of order) {
      const start =
        database && scenario === order[0] ? () => reference(socket, database) : undefined;
      evidence.scenarios.push(await recordScenario(socket, scenario, start));
      console.log(`${app.label} / ${phase}: ${scenario.name} reached its expected board.`);
      save();
    }
    if (database) {
      const duringBurst = evidence.scenarios.flatMap((row) => row.searchEvents);
      assert.ok(
        duringBurst.some(
          (event) => event.phase === "searching" && !event.finished && event.progress > 0,
        ),
        `Expected real searches to overlap the ${app.label} Gigabase navigation.`,
      );
      const beforeClip = await evaluate(socket, "window.movementTest.events.length");
      clips[app.version]["Gigabase selected · Rapid reversals"] = await capture(
        socket,
        scenarios[2],
      );
      evidence.replaySearchEvents = await evaluate(
        socket,
        `window.movementTest.events.slice(${beforeClip})`,
      );
      writeMovementReplay(join(output, "movement-replay.html"), apps, clips);
      await until(
        () =>
          evaluate(
            socket,
            'document.querySelector("#topRight")?.innerText.includes("Your response")',
          ),
        "the saved position opening statistics",
        180000,
      );
      save();
    } else {
      if (app === apps.at(-1)) {
        // A stored preference from an older Chessora install must not turn stock animation off.
        await openRepertoire(socket, true);
        await evaluate(socket, observation);
        const legacy = await recordScenario(socket, scenarios[0]);
        assert.ok(
          legacy.frames.some((frame) => frame.animating),
          "The stock animation must ignore the old preference.",
        );
        evidence.oldAnimationPreferenceIgnored = true;
        save();
      }
      clips[app.version] = {};
      for (const scenario of [scenarios[0], scenarios[2], scenarios[5]]) {
        clips[app.version][scenario.name] = await capture(socket, scenario);
      }
      writeMovementReplay(join(output, "movement-replay.html"), apps, clips);
    }
  });
}

function install(app) {
  execFileSync(resolve(app.installer), ["/S"], { timeout: 120000 });
}

async function hash(path) {
  const digest = createHash("sha256");
  for await (const chunk of createReadStream(path)) digest.update(chunk);
  return digest.digest("hex");
}

for (const app of apps) {
  install(app);
  report.apps[app.version] = { label: app.label };
  await compare(app, "offline");
}

if (mode === "gigabase") {
  const [original, stable, preview] = apps;
  await withApp(preview, "import", async (socket) => {
    const started = Date.now();
    await invoke(
      socket,
      "install_reference_database",
      {
        id: "Gigabase",
        source: "https://db.encroissant.org/Lumbra%27s%20GigaBase.duckdb",
        destination: modernDb,
        title: "Gigabase",
        description: null,
        extraSources: null,
        remote: true,
      },
      75 * 60_000,
    );
    assert.equal((await invoke(socket, "get_db_info", { file: modernDb })).game_count, gameCount);
    report.gigabase = { gameCount, conversionMs: Date.now() - started };
    console.log(`Converted the full ${gameCount} game Gigabase.`);
    save();
    await invoke(
      socket,
      "search_position",
      {
        file: modernDb,
        tabId: "movement-index",
        includeGames: false,
        query: { position: { type_: "exact", fen: fens[0] }, player1: -1 },
      },
      120000,
    );
  });
  const originalHash = await hash(modernDb);
  const indexModified = statSync(indexPath(modernDb)).mtimeMs;
  // Distinct paths keep both Chessora runs cold while sharing the same read-only test files.
  linkSync(modernDb, stableDb);
  linkSync(indexPath(modernDb), indexPath(stableDb));
  await compare(preview, "gigabase", modernDb);
  install(stable);
  await compare(stable, "gigabase", stableDb);
  assert.equal(statSync(indexPath(modernDb)).mtimeMs, indexModified);
  assert.equal(await hash(modernDb), originalHash);
  assert.equal(readFileSync(file, "utf8"), pgn);
  report.gigabase.sourcesPreserved = true;
  save();
  // The original program creates its monolithic v4 index on a separate copy.
  // Build that fixture with more headroom, then apply the common 8 GiB cap for navigation.
  copyFileSync(modernDb, originalDb);
  const legacyStarted = Date.now();
  await withApp(
    original,
    "legacy-index",
    async (socket) => {
      await invoke(socket, "preload_reference_db", { file: originalDb }, 300000);
      const handle = await open(indexPath(originalDb), "r");
      const header = Buffer.alloc(8);
      try {
        await handle.read(header, 0, header.length, 0);
      } finally {
        await handle.close();
      }
      assert.equal(header.toString("ascii", 0, 4), "ECSI");
      assert.equal(header.readUInt32LE(4), 4);
    },
    12,
  );
  report.gigabase.upstreamIndex = {
    version: 4,
    preparationCapGiB: 12,
    preparationMs: Date.now() - legacyStarted,
  };
  save();
  await compare(original, "gigabase", originalDb);
  assert.equal(await hash(originalDb), originalHash);
}
save();
