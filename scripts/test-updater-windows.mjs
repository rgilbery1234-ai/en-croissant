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
  execFileSync(join(kit, "bootstrap", "Chessora_0.15.2_x64-setup.exe"), ["/S"], {
    timeout: 120000,
  });
  mkdirSync(join(process.env.APPDATA, identity), { recursive: true });
  writeFileSync(sentinel, "preserve Chessora data");
  child = spawn(app, [], {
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
  if (installed !== "0.15.2") throw new Error(`Unexpected bootstrap version: ${installed}`);
  const check = () => invoke(socket, "plugin:updater|check", { timeout: 3000 });
  const offline = await check().then(
    () => false,
    () => true,
  );
  if (!offline) throw new Error("Expected the offline endpoint check to fail.");
  console.log("Bootstrap launches with the feed offline.");
  const repertoireDir = join(process.env.RUNNER_TEMP, "Chessora ACL test");
  mkdirSync(repertoireDir, { recursive: true });
  const pgnPath = join(repertoireDir, "Native repertoire.pgn");
  const intro = '[Event "Introduction"]\n[Result "*"]\n\n{A comment-only chapter.} *';
  const chapters = Array.from(
    { length: 376 },
    (_, i) => `[Event "Native chapter ${i + 1}"]\n[Result "*"]\n\n1. ${i === 375 ? "d4" : "e4"} *`,
  );
  const source = [intro, ...chapters].join("\n\n") + "\n";
  writeFileSync(pgnPath, source);
  writeFileSync(join(repertoireDir, "Native repertoire.info"), '{"type":"repertoire","tags":[]}');
  const stat = await invoke(socket, "plugin:fs|stat", { path: pgnPath });
  if (stat.size !== Buffer.byteLength(source)) throw new Error("PGN stat returned the wrong size.");
  const blocked = await invoke(socket, "plugin:fs|stat", {
    path: join(repertoireDir, "Native repertoire.info"),
  }).then(
    () => false,
    (error) => /forbidden|scope|denied/i.test(error.message),
  );
  if (!blocked) throw new Error("Stat unexpectedly permitted a non-PGN outside app directories.");

  await evaluate(
    socket,
    `localStorage.setItem("document-dir", ${JSON.stringify(
      JSON.stringify(repertoireDir),
    )}); location.reload(); true`,
  );
  const waitFor = (expression, name) => until(() => evaluate(socket, expression), name);
  const clickText = (selector, value) =>
    evaluate(
      socket,
      `(() => {
      const item = [...document.querySelectorAll(${JSON.stringify(selector)})]
        .find((item) => item.textContent.trim() === ${JSON.stringify(value)} && item.getClientRects().length);
      if (!item || item.disabled) return false;
      item.click();
      return true;
    })()`,
    );
  const click = (selector, value) => until(() => clickText(selector, value), value);
  const chooseScope = async (value) => {
    await waitFor(
      `(() => {
      const label = [...document.querySelectorAll("label")].find((label) => label.textContent === "Repertoire scope");
      if (!label?.control) return false;
      label.control.click();
      return true;
    })()`,
      "repertoire scope control",
    );
    await click('[role="option"]', value);
  };
  await waitFor(
    `(() => {
    const files = document.querySelector('a[href="/files"]');
    if (!files) return false;
    files.click();
    return true;
  })()`,
    "Files page",
  );
  await click("span, p", "Native repertoire");
  await waitFor(
    `(() => {
    if (!document.body.innerText.includes("377 Games") && !document.body.innerText.includes("377 games")) return false;
    const button = document.querySelector("button:has(.tabler-icon-zoom-check)");
    if (!button) return false;
    button.click();
    return true;
  })()`,
    "opening the 377-chapter repertoire from Files",
  );
  await click('[role="tab"]', "Practice");
  await chooseScope("Entire repertoire");
  await waitFor(
    'document.body.innerText.includes("376 eligible chapters")',
    "376 playable chapters",
  );
  await click("button", "Review next position");
  await click("button", "End review");
  await click("label", "Line Training");
  await click("button", "Start training");
  const play = async (move) => {
    await waitFor(
      `(() => {
      const input = [...document.querySelectorAll("input")].find(
        (item) => item.labels?.[0]?.textContent === "Enter move (SAN or UCI)" && item.getClientRects().length
      );
      if (!input || input.disabled) return false;
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(input, ${JSON.stringify(move)});
      input.dispatchEvent(new Event("input", { bubbles: true }));
      input.form.requestSubmit();
      return true;
    })()`,
      "playing " + move,
    );
    await waitFor('document.body.innerText.includes("Line completed")', "completed saved line");
    await clickText("button", "End session");
    await click("button", "New session");
  };
  await play("d4");
  await chooseScope("Selected chapters");
  await waitFor(
    `(() => {
    const label = [...document.querySelectorAll("label")].find((label) => label.textContent === "Chapters");
    if (!label?.control) return false;
    const input = label.control;
    input.click();
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(input, "377. Native chapter 376");
    input.dispatchEvent(new Event("input", { bubbles: true }));
    return true;
  })()`,
    "chapter selector",
  );
  await click('[role="option"]', "377. Native chapter 376");
  await waitFor(
    'document.body.innerText.includes("1 eligible chapters")',
    "one selected playable chapter",
  );
  await click("label", "Position Training");
  await click("button", "Review next position");
  await click("button", "End review");
  await click("label", "Line Training");
  await click("button", "Start training");
  await play("d4");
  await chooseScope("All lines from current position");
  await waitFor(
    'document.body.innerText.includes("376 eligible chapters")',
    "shared-position chapter pool",
  );
  await click("label", "Position Training");
  await click("button", "Review next position");
  await click("button", "End review");
  await click("label", "Line Training");
  await click("button", "Start training");
  await play("d4");
  if (readFileSync(pgnPath, "utf8") !== source) throw new Error("Practice changed the source PGN.");
  console.log(
    "Native repertoire: indexed 377 chapters, skipped the annotation-only introduction, and exercised Position and Line Training in all three pooled scopes. Source PGN preserved.",
  );

  const referenceDir = join(process.env.APPDATA, identity, "integration-db");
  mkdirSync(referenceDir, { recursive: true });
  const database = join(referenceDir, "Kasparov vs. Deep Blue (1997).db3");
  const importSource = (source, destination) =>
    invoke(
      socket,
      "install_reference_database",
      {
        id: "integration-db",
        source,
        extraSources: null,
        description: null,
        remote: true,
        destination,
        title: "Kasparov vs. Deep Blue (1997)",
      },
      60000,
    );
  const incompatible = join(referenceDir, "MillionBase.db3");
  const reason = await importSource(
    "https://db.encroissant.org/MillionBase.duckdb",
    incompatible,
  ).then(
    () => "",
    (error) => error.message,
  );
  if (!reason.includes("DuckDB") || existsSync(incompatible)) {
    throw new Error(
      `Incompatible database was not rejected safely: ${reason || "command succeeded"}`,
    );
  }
  await importSource(
    "https://raw.githubusercontent.com/niklasf/python-chess/28c7159ebd30de52bc5ed4c06860d8cdf3ac0384/data/pgn/kasparov-deep-blue-1997.pgn",
    database,
  );
  const info = await invoke(socket, "get_db_info", { file: database });
  if (info.game_count !== 6 || info.storage_size <= 0)
    throw new Error("Unexpected converted database metadata.");
  const search = await invoke(socket, "search_position", {
    file: database,
    tabId: "integration-db-search",
    query: {
      position: { fen: "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1", type_: "exact" },
    },
  });
  if (!search[0]?.length) throw new Error("Converted database returned no opening statistics.");
  console.log(
    "Downloaded and converted the live six-game catalogue PGN, opened SQLite and retrieved opening statistics.",
  );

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
    if (update?.version !== "0.15.3") throw new Error("Expected a 0.15.3 test candidate.");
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
  if (!update?.body?.includes("Chessora integration preview"))
    throw new Error("Missing test release notes.");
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
    return /^0\.15\.3(\.0)?$/.test(data.trim());
  }, "the installed 0.15.3 executable");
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
    "Native Tauri updater installed 0.15.3, restarted Chessora, and preserved the app-data sentinel.",
  );
} finally {
  socket?.close();
  feed?.kill();
  if (child?.exitCode === null) child.kill();
}
