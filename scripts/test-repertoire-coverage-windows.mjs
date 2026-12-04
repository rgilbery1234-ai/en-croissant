import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import {
  createReadStream,
  linkSync,
  mkdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { connect, evaluate, invoke, until, webViewCommand } from "./windows-webview.mjs";

assert.equal(process.platform, "win32");
assert.equal(process.env.GITHUB_ACTIONS, "true");
const [originalInstaller, candidateInstaller, directory, mode, phase] = process.argv.slice(2);
assert.ok(["fixture", "gigabase"].includes(mode));
assert.ok(["investigate", "verify"].includes(phase));
const output = resolve(directory);
const work = join(process.env.RUNNER_TEMP, "Coverage verification");
const documents = join(work, "Repertoires");
const source = join(work, "Fixture games.pgn");
const database = join(work, "Coverage.db3");
const originalDb = join(work, "Coverage original.db3");
const indexPath = (file) => file.replace(/\.db3$/, ".ecsi");
const numGames = 10_235_596;
const minGames = mode === "gigabase" ? 65_000 : 2;
const initial = "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1";
const applications = [
  { name: "en-croissant", version: "0.15.1", installer: originalInstaller },
  { name: "Chessora", version: "0.15.10", installer: candidateInstaller },
];
const [original, candidate] = applications;
const report = { mode, phase, minGames, runs: {} };
const save = () => writeFileSync(join(output, "coverage.json"), JSON.stringify(report, null, 2));
mkdirSync(documents, { recursive: true });
mkdirSync(output, { recursive: true });
const games = [
  [6, "1. e4 e5 2. Nf3 Nc6 3. Bb5 a6"],
  [4, "1. e4 e5 2. Bc4 Nc6 3. Nf3 Nf6"],
  [4, "1. e4 c5 2. Nf3 d6 3. d4"],
  [4, "1. d4 d5 2. c4 e6 3. Nc3"],
  [2, "1. d4 Nf6 2. c4 e6"],
];
const records = games.flatMap(([count, moves], line) =>
  Array.from({ length: count }, (_, game) =>
    '[Event "Coverage ' + line + '" ' + ']\n[White "White ' + game + '"]\n' +
    '[Black "Black ' + line + '"]\n[Result "1-0"]\n\n' + moves + " 1-0\n\n",
  ),
);
writeFileSync(source, records.join(""));
const lines = {
  white: "1. e4 (1. d4 d5 2. c4) e5 2. Nf3",
  black: "1. e4 e5 2. Nf3 Nc6",
  start: "1. e4 (1. d4 d5 2. c4) e5 2. Nf3",
};
for (const [type, moves] of Object.entries(lines)) {
  const name = "Coverage " + type;
  const headers = [
    '[Event "' + name + '"]',
    '[Orientation "' + (type === "black" ? "black" : "white") + '"]',
    '[Result "*"]',
  ];
  if (type === "start") headers.push('[Start "[0,0]"]');
  writeFileSync(join(documents, name + ".pgn"), headers.join("\n") + "\n\n" + moves + " *\n");
  writeFileSync(join(documents, name + ".info"), '{"type":"repertoire","tags":[]}');
}

let nextPort = 42050;
async function withApp(app, label, run, cap = 8) {
  const name = app.version + "-" + label;
  const port = ++nextPort;
  const ready = join(work, name + ".ready");
  const stop = join(work, name + ".stop");
  const executable = join(process.env.LOCALAPPDATA, app.name, app.name.toLowerCase() + ".exe");
  const processTree = spawn(
    "pwsh",
    [
      "-NoProfile", "-File", resolve("scripts/measure-windows-memory.ps1"),
      executable, ready, stop, join(output, name + "-memory.csv"),
      "-IncludeCpu", "-MemoryGiB", String(cap),
    ],
    {
      env: {
        ...process.env,
        CHESSORA_PROFILE_SEARCH: "1",
        WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS:
          "--remote-debugging-port=" + port + " --remote-debugging-address=127.0.0.1",
      },
      stdio: "inherit",
      windowsHide: true,
    },
  );
  const closed = once(processTree, "exit");
  let socket;
  try {
    const hardware = await until(() => JSON.parse(readFileSync(ready, "utf8")), name + " Job Object");
    assert.equal(hardware.cap, cap * 1024 ** 3);
    const target = await until(async () => {
      const response = await fetch("http://127.0.0.1:" + port + "/json/list");
      return (await response.json()).find((item) => item.type === "page" && item.webSocketDebuggerUrl);
    }, name + " WebView");
    socket = await connect(target.webSocketDebuggerUrl);
    await until(() => evaluate(socket, "Boolean(window.__TAURI_INTERNALS__?.invoke)"), "Tauri IPC");
    assert.equal(await invoke(socket, "plugin:app|version", {}), app.version);
    return await run(socket, hardware);
  } catch (error) {
    if (socket?.readyState === WebSocket.OPEN) {
      const state = await inspect(socket).catch(() => null);
      writeFileSync(join(output, name + "-failure.json"), JSON.stringify(state, null, 2));
      await screenshot(socket, name + "-failure").catch(() => {});
    }
    throw error;
  } finally {
    socket?.close();
    writeFileSync(stop, "");
    assert.equal((await closed)[0], 0, "Windows process tree failed for " + name);
  }
}

const install = (app) => execFileSync(resolve(app.installer), ["/S"], { timeout: 120_000 });
const browser = (socket, fn, ...args) =>
  evaluate(socket, "(" + fn.toString() + ")(..." + JSON.stringify(args) + ")");
const click = (socket, selector, text = null, context = false) =>
  until(
    () =>
      browser(socket, (selector, text, context) => {
        const symbols = { "♘": "N", "♞": "N", "♗": "B", "♝": "B" };
        const node = [...document.querySelectorAll(selector)].find((item) => {
          const label = item.textContent.trim().replace(/[♘♞♗♝]/g, (symbol) => symbols[symbol]);
          return item.getClientRects().length && (text === null || label === text);
        });
        if (!node) return false;
        if (context) node.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
        else node.click();
        return true;
      }, selector, text, context),
    text ?? selector,
  );
const rowSelector = "#topRight button:has(.mantine-Progress-root)";
const row = (socket, label) =>
  until(() => browser(socket, (selector, label) => {
    const button = [...document.querySelectorAll(selector)].find((item) =>
      item.getClientRects().length && item.firstElementChild?.firstElementChild?.innerText.trim() === label,
    );
    if (!button) return false;
    button.click();
    return true;
  }, rowSelector, label), label);
const control = (socket, icon) => click(socket, "#bottomRight button:has(.tabler-icon-" + icon + ")");
const moveList = (socket, san) => click(socket, "#bottomRight button", san);
const remove = async (socket, san) => {
  await click(socket, "#bottomRight button", san, true);
  await click(socket, '[role="menuitem"]', "Delete Move");
};
const shot = async (socket, name) => {
  const image = await webViewCommand(socket, "Page.captureScreenshot", { format: "png" });
  writeFileSync(join(output, name + ".png"), Buffer.from(image.data, "base64"));
};
const screenshot = shot;
const inspect = (socket) => browser(socket, (selector) => {
  const panel = document.querySelector("#topRight");
  const visible = (item) => item.getClientRects().length > 0;
  const rows = Object.fromEntries(
    [...document.querySelectorAll(selector)].filter(visible).map((item) => {
      const root = item.querySelectorAll(".mantine-Progress-root")[1];
      const bar = root?.querySelector(".mantine-Progress-section");
      const raw = bar?.style.getPropertyValue("--progress-section-size");
      return [
        item.firstElementChild?.firstElementChild?.innerText.trim(),
        {
          coverage: bar ? Number.parseFloat(raw || bar.getAttribute("aria-valuenow")) : null,
          pixelWidth: bar?.getBoundingClientRect().width ?? 0,
          text: item.innerText,
          state: item.querySelector("[data-coverage-state]")?.getAttribute("data-coverage-state") ?? null,
          percent: bar?.getAttribute("aria-valuenow") ?? null,
        },
      ];
    }),
  );
  return {
    panel: panel?.innerText,
    loading: Boolean(panel?.innerText.includes("Loading position data...")),
    rows,
    profiles: (window.coverageProfiles ?? []).slice(-80),
  };
}, rowSelector);

async function openRepertoire(socket, type, db) {
  await browser(socket, (docs, file, minimum) => {
    sessionStorage.clear();
    localStorage.setItem("document-dir", JSON.stringify(docs));
    localStorage.setItem("coverage-min-games", JSON.stringify(minimum));
    localStorage.setItem("reference-database", JSON.stringify(file));
    location.reload();
  }, documents, db, minGames);
  await click(socket, 'a[href="/files"]');
  await click(socket, "span, p", "Coverage " + type);
  await until(
    () => browser(socket, () => [...document.querySelectorAll("button")].some(
      (item) => item.getClientRects().length && item.textContent.trim() === "e4",
    )), "the PGN preview",
  );
  await click(socket, "button:has(.tabler-icon-zoom-check)");
  await click(socket, '[role="tab"]', "Practice");
  await click(socket, '[role="tab"]', "Build");
}

async function capture(socket, app, data, label, notation, predicate = () => true) {
  let last;
  const at = Date.now();
  try {
    await until(async () => {
      last = await inspect(socket);
      return !last.loading && last.rows[notation] && predicate(last.rows[notation]);
    }, label + " " + notation + " coverage", 120_000);
  } finally {
    data[label] = { ...last, elapsedMs: Date.now() - at };
    console.log(app.version + " / " + label + " " + JSON.stringify(data[label]?.rows?.[notation]));
    save();
    await screenshot(socket, app.version + "-" + label).catch(() => {});
  }
  return last.rows[notation].coverage;
}

const query = (socket, file, fen = initial, tag = "coverage-verification") =>
  invoke(socket, "search_position", {
    file, tabId: tag, includeGames: false,
    query: { position: { type_: "exact", fen }, wanted_result: "any" },
  }, 180_000);
async function hash(file) {
  const digest = createHash("sha256");
  for await (const chunk of createReadStream(file)) digest.update(chunk);
  return digest.digest("hex");
}
function checkChanges(data, prefix, notation) {
  const before = data[prefix + "-before"].rows[notation];
  const added = data[prefix + "-added"].rows[notation];
  const removed = data[prefix + "-removed"].rows[notation];
  assert.ok(added.coverage > before.coverage, "Adding a saved response did not increase " + prefix + " coverage.");
  assert.ok(added.pixelWidth > before.pixelWidth, "Adding a move did not enlarge the visible bar.");
  assert.equal(removed.coverage, before.coverage, "Removing the variation did not restore coverage.");
}

async function compare(app, file) {
  install(app);
  await withApp(app, "comparison", async (socket, hardware) => {
    const data = report.runs[app.version] = { hardware };
    const [stats] = await query(socket, file);
    data.openingStatistics = stats.toSorted((a, b) => a.move.localeCompare(b.move));
    for (const type of ["white", "black"]) {
      await openRepertoire(socket, type, file);
      await browser(socket, () => {
        window.coverageProfiles = [];
        window.__TAURI_INTERNALS__.invoke("plugin:event|listen", {
          event: "search_profile", target: { kind: "Any" },
          handler: window.__TAURI_INTERNALS__.transformCallback(({ payload }) => window.coverageProfiles.push(payload)),
        }).catch(() => {});
      });
      const e4 = "1. e4";
      const before = await capture(socket, app, data, type + "-before", e4, (move) => move.coverage > 3);
      if (type === "white") {
        await capture(socket, app, data, "white-alternate", "1. d4");
        await moveList(socket, "e4");
        if (mode === "fixture") await capture(socket, app, data, "white-missing", "1... c5");
        await row(socket, "1... c5");
        if (mode === "fixture") {
          await control(socket, "chevron-left");
          await capture(socket, app, data, "white-zero", "1... c5");
          await row(socket, "1... c5");
        }
        await row(socket, "2. Nf3");
      } else {
        await moveList(socket, "e5");
        await row(socket, "2. Bc4");
        await row(socket, "2... Nc6");
      }
      await control(socket, "chevrons-left");
      await capture(socket, app, data, type + "-added", e4, (move) => move.coverage > before);
      await remove(socket, type === "white" ? "c5" : "Bc4");
      await capture(socket, app, data, type + "-removed", e4, (move) => move.coverage === before);
      checkChanges(data, type, e4);
    }
    await openRepertoire(socket, "start", file);
    await capture(socket, app, data, "start-earlier", "1. e4");
    await moveList(socket, "d4");
    await capture(socket, app, data, "start-alternate", "1... d5");
    if (app === candidate && phase === "verify") {
      assert.ok(data["white-alternate"].rows["1. d4"].coverage > 3);
      assert.ok(data["start-alternate"].rows["1... d5"].coverage > 3);
    }
  });
}

install(candidate);
await withApp(candidate, "prepare", async (socket, hardware) => {
  const started = Date.now();
  await invoke(socket, "install_reference_database", {
    id: "Coverage",
    source: mode === "gigabase" ? "https://db.encroissant.org/Lumbra%27s%20GigaBase.duckdb" : source,
    destination: database, title: "Coverage database", description: null,
    extraSources: null, remote: mode === "gigabase",
  }, 75 * 60_000);
  const info = await invoke(socket, "get_db_info", { file: database });
  assert.equal(info.game_count, mode === "gigabase" ? numGames : records.length);
  report.database = { gameCount: info.game_count, conversionMs: Date.now() - started, hardware };
  console.log("Imported " + info.game_count + " games.");
  save();
  // Build the installed application's current index without warming the opening being tested.
  await invoke(socket, "search_position", {
    file: database, tabId: "coverage-index", includeGames: false,
    query: { position: { type_: "exact", fen: initial }, player1: -1 },
  }, 180_000);
  report.database.preparedMs = Date.now() - started;
  save();
});
const digest = await hash(database);
const indexModified = statSync(indexPath(database)).mtimeMs;
linkSync(database, originalDb);
if (mode === "gigabase") {
  install(original);
  await withApp(original, "prepare-legacy-index", async (socket) => {
    const start = Date.now();
    await invoke(socket, "search_position", {
      file: originalDb, tabId: "coverage-legacy-index",
      query: { position: { type_: "exact", fen: initial }, player1: -1 },
    }, 180_000);
    report.database.legacyPreparationMs = Date.now() - start;
    save();
  }, 12);
}
await compare(original, originalDb);
await compare(candidate, database);
assert.equal(await hash(database), digest);
assert.equal(statSync(indexPath(database)).mtimeMs, indexModified);
report.database.preserved = true;
save();
