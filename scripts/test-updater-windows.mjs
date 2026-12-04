import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

const kit = resolve(process.argv[2] ?? "update-kit");
const app = join(process.env.LOCALAPPDATA, "Chessora", "chessora.exe");
const identity = "io.github.rgilbery1234.chessora";
const sentinel = join(process.env.APPDATA, identity, "updater-test-sentinel.txt");
const debugUrl = "http://127.0.0.1:41778/json/list";

async function until(callback, description) {
  for (let attempt = 0; attempt < 120; attempt++) {
    try {
      const result = await callback();
      if (result) return result;
    } catch {
      // Windows may still be setting up a subprocess or releasing a file handle.
    }
    await sleep(500);
  }
  throw new Error(`Timed out waiting for ${description}`);
}

function connect(url) {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url);
    socket.addEventListener("open", () => resolve(socket), { once: true });
    socket.addEventListener(
      "error",
      () => reject(new Error("WebView DevTools connection failed.")),
      { once: true },
    );
  });
}

let nextId = 0;
function evaluate(socket, expression, timeout = 15000) {
  return new Promise((resolve, reject) => {
    const id = ++nextId;
    const timer = setTimeout(() => {
      socket.removeEventListener("message", listener);
      reject(new Error("WebView command did not finish."));
    }, timeout);
    function listener(event) {
      const data = JSON.parse(event.data);
      if (data.id !== id) return;
      clearTimeout(timer);
      socket.removeEventListener("message", listener);
      if (data.error || data.result?.exceptionDetails) {
        reject(new Error(data.result?.result?.description ?? data.error?.message));
      } else {
        resolve(data.result.result.value);
      }
    }
    socket.addEventListener("message", listener);
    socket.send(
      JSON.stringify({
        id,
        method: "Runtime.evaluate",
        params: { expression, returnByValue: true, awaitPromise: true },
      }),
    );
  });
}

async function invoke(socket, command, args, timeout) {
  const result = await evaluate(
    socket,
    `(async () => {
    try {
      return { ok: true, value: await window.__TAURI_INTERNALS__.invoke(${JSON.stringify(command)}, ${JSON.stringify(args)}) };
    } catch (error) {
      return { ok: false, error: String(error) };
    }
  })()`,
    timeout,
  );
  if (!result.ok) throw new Error(result.error);
  return result.value;
}

let feed;
let socket;
let child;
try {
  execFileSync(join(kit, "bootstrap", "Chessora_0.15.5_x64-setup.exe"), ["/S"], {
    timeout: 120000,
  });
  mkdirSync(join(process.env.APPDATA, identity), { recursive: true });
  writeFileSync(sentinel, "preserve Chessora data");
  const boardPgn = join(process.env.RUNNER_TEMP, "animation-test.pgn");
  const boardSource = '[Event "Animation test"]\n[Result "*"]\n\n1. e4 a6 2. e5 d5 3. exd6 *\n';
  writeFileSync(boardPgn, boardSource);
  child = spawn(app, [boardPgn], {
    env: {
      ...process.env,
      WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS:
        "--remote-debugging-port=41778 --remote-debugging-address=127.0.0.1",
    },
    stdio: "ignore",
  });
  child.on("error", (error) => console.error(error.message));
  const target = await until(async () => {
    const tabs = await (await fetch(debugUrl)).json();
    return tabs.find((tab) => tab.type === "page" && tab.webSocketDebuggerUrl);
  }, "the installed Chessora WebView");
  socket = await connect(target.webSocketDebuggerUrl);
  await until(() => evaluate(socket, "Boolean(window.__TAURI_INTERNALS__?.invoke)"), "Tauri IPC");
  const installed = await invoke(socket, "plugin:app|version", {});
  if (installed !== "0.15.5") throw new Error(`Unexpected bootstrap version: ${installed}`);
  const check = () => invoke(socket, "plugin:updater|check", { timeout: 3000 });
  const offline = await check().then(
    () => false,
    () => true,
  );
  if (!offline) throw new Error("Expected the offline endpoint check to fail.");
  console.log("Bootstrap launches with the feed offline.");

  const chooseMove = (move) =>
    evaluate(
      socket,
      `(() => {
      const button = [...document.querySelectorAll("button")].find(
        (item) => item.textContent.trim() === ${JSON.stringify(move)} && item.getClientRects().length,
      );
      if (!button) return false;
      button.click();
      return true;
    })()`,
    );
  const pawnOn = (square) =>
    evaluate(
      socket,
      `[...document.querySelectorAll("#left cg-board piece.white.pawn")]
      .some((piece) => piece.cgKey === ${JSON.stringify(square)} && !piece.cgFading)`,
    );
  await until(() => chooseMove("e4"), "opening the animation PGN and navigating to e4");
  await until(() => pawnOn("e4"), "e4 rendered on the native board");
  await until(() => chooseMove("exd6"), "navigating to the en passant capture");
  await until(() => pawnOn("d6"), "en passant rendered on the native board");
  for (const move of ["e4", "e5", "exd6", "e4"]) {
    if (!(await chooseMove(move))) throw new Error("Rapid navigation could not select " + move);
  }
  await until(() => pawnOn("e4"), "rapid navigation returns to e4");
  const finalBoard = await evaluate(
    socket,
    `(() => {
    const pieces = [...document.querySelectorAll("#left cg-board piece")].filter((piece) => !piece.cgFading);
    return { pieces: pieces.length, occupied: new Set(pieces.map((piece) => piece.cgKey)).size };
  })()`,
  );
  if (
    finalBoard.pieces !== 32 ||
    finalBoard.occupied !== 32 ||
    readFileSync(boardPgn, "utf8") !== boardSource
  ) {
    throw new Error("Rapid navigation produced the wrong board or modified its PGN.");
  }
  console.log(
    "Native board verified ordinary moves, en passant, rapid PGN navigation and source preservation.",
  );

  const work = join(process.env.APPDATA, identity, "database-acceptance");
  mkdirSync(work, { recursive: true });
  const install = (source, destination, title, remote = true) =>
    invoke(
      socket,
      "install_reference_database",
      {
        id: title,
        source,
        destination,
        title,
        description: null,
        extraSources: null,
        remote,
      },
      35 * 60 * 1000,
    );
  const pgn = join(work, "test.pgn");
  writeFileSync(
    pgn,
    '[Event "Chessora fixture"]\n[White "White player"]\n[Black "Black player"]\n[Result "*"]\n\n1. e4 e5 2. Nf3 *\n',
  );
  const pgnDb = join(work, "pgn.db3");
  await install(pgn, pgnDb, "PGN fixture", false);
  const copy = join(work, "copy.db3");
  await install(pgnDb, copy, "SQLite copy", false);
  const copied = await invoke(socket, "get_db_info", { file: copy });
  if (copied.game_count !== 1) throw new Error("Local SQLite copy has an unexpected count.");
  const bad = join(work, "invalid.db3");
  writeFileSync(bad, "This is not a valid database file.");
  const invalidOutput = join(work, "invalid-output.db3");
  const rejected = await install(bad, invalidOutput, "Invalid SQLite", false).then(
    () => false,
    () => true,
  );
  if (!rejected || existsSync(invalidOutput)) throw new Error("Invalid SQLite was registered.");
  console.log("Native app imported local PGN and SQLite and rejected invalid input.");

  const dest = join(work, "MillionBase.db3");
  const started = Date.now();
  console.log("Starting live MillionBase import.");
  await install("https://db.encroissant.org/MillionBase.duckdb", dest, "MillionBase");
  const metadata = await invoke(socket, "get_db_info", { file: dest });
  if (metadata.game_count < 3_000_000) throw new Error("MillionBase import is incomplete.");
  console.log(
    `Installed ${metadata.game_count} MillionBase games in ${((Date.now() - started) / 1000).toFixed(1)} seconds.`,
  );
  const openings = await invoke(
    socket,
    "search_position",
    {
      file: dest,
      tabId: "native-db",
      query: {
        position: {
          type_: "exact",
          fen: "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1",
        },
      },
    },
    5 * 60 * 1000,
  );
  if (!openings[0]?.length) throw new Error("MillionBase opening search returned no moves.");
  console.log(`Native MillionBase opening search returned ${openings[0].length} moves.`);

  async function serve(mode) {
    feed = spawn(process.execPath, [join(kit, "feed", "serve-update-test.mjs"), mode], {
      stdio: "inherit",
    });
    await until(
      async () => (await fetch("http://127.0.0.1:41777/latest.json")).ok,
      `${mode} test feed`,
    );
  }

  async function stopFeed() {
    if (!feed) return;
    const stopped = new Promise((resolve) => feed.once("exit", resolve));
    if (feed.exitCode === null && feed.signalCode === null) {
      feed.kill();
      await stopped;
    }
    feed = undefined;
  }

  const download = (rid) =>
    evaluate(
      socket,
      `(async () => {
        const tauri = window.__TAURI_INTERNALS__;
        const callback = tauri.transformCallback(() => {});
        try {
            return await tauri.invoke("plugin:updater|download", { rid: ${rid}, timeout: 10000, onEvent: "__CHANNEL__:" + callback });
        } finally {
            tauri.unregisterCallback(callback);
        }
    })()`,
    );

  for (const mode of ["invalid-signature", "corrupt", "interrupt"]) {
    await serve(mode);
    const update = await check();
    if (update?.version !== "0.15.6") throw new Error("Expected a 0.15.6 test candidate.");
    const rejected = await download(update.rid).then(
      () => false,
      () => true,
    );
    if (!rejected) throw new Error(`Updater accepted ${mode}.`);
    await invoke(socket, "plugin:resources|close", { rid: update.rid });
    await stopFeed();
    console.log(`Native updater rejected ${mode}.`);
  }

  await serve("valid");
  const update = await check();
  const manifest = JSON.parse(readFileSync(join(kit, "feed", "latest.json"), "utf8"));
  if (!manifest.notes || update?.body !== manifest.notes)
    throw new Error("The installed app did not receive the expected release notes.");
  const bytesRid = await download(update.rid);
  socket.send(
    JSON.stringify({
      id: ++nextId,
      method: "Runtime.evaluate",
      params: {
        expression: `window.__TAURI_INTERNALS__.invoke("plugin:updater|install", { updateRid: ${update.rid}, bytesRid: ${bytesRid} })`,
      },
    }),
  );
  await until(() => {
    const data = execFileSync(
      "pwsh",
      [
        "-NoProfile",
        "-Command",
        "(Get-Item (Join-Path $env:LOCALAPPDATA 'Chessora/chessora.exe')).VersionInfo.ProductVersion",
      ],
      { encoding: "utf8" },
    );
    return /^0\.15\.6(\.0)?$/.test(data.trim());
  }, "the installed 0.15.6 executable");
  await until(() => {
    const pid = execFileSync(
      "pwsh",
      ["-NoProfile", "-Command", "(Get-Process chessora -ErrorAction SilentlyContinue).Id"],
      { encoding: "utf8" },
    );
    return pid
      .trim()
      .split(/\s+/)
      .some((value) => Number(value) > 0 && Number(value) !== child.pid);
  }, "the updated application to restart");
  if (readFileSync(sentinel, "utf8") !== "preserve Chessora data")
    throw new Error("App-data sentinel was changed.");
  console.log(
    "Native Tauri updater installed 0.15.6, restarted Chessora, and preserved the app-data sentinel.",
  );
} finally {
  socket?.close();
  feed?.kill();
  if (child?.exitCode === null) child.kill();
}
