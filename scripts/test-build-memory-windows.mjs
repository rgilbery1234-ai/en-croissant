import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import {
  createReadStream,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { connect, evaluate, invoke, until } from "./windows-webview.mjs";

const [previewKit, baselineKit, destination = "memory-results"] = process.argv.slice(2);
const output = resolve(destination);
const executable = join(process.env.LOCALAPPDATA, "Chessora", "chessora.exe");
const suite = join(process.env.RUNNER_TEMP, "Chessora memory acceptance");
const documentDir = join(suite, "repertoires");
const database = join(suite, "Gigabase.db3");
const index = join(suite, "Gigabase.ecsi");
const pgn = join(documentDir, "Memory repertoire.pgn");
const pgnSource = '[Event "Memory repertoire"]\n[Result "*"]\n\n1. e4 e5 2. Nf3 Nc6 3. Bb5 a6 *\n';
const gigabase = "https://db.encroissant.org/Lumbra%27s%20GigaBase.duckdb";
const expectedGames = 10_235_596;
const rootFen = "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1";
const mib = 1024 * 1024;

mkdirSync(documentDir, { recursive: true });
mkdirSync(output, { recursive: true });
writeFileSync(pgn, pgnSource);
writeFileSync(join(documentDir, "Memory repertoire.info"), '{"type":"repertoire","tags":[]}');

function install(kit) {
  execFileSync(resolve(kit, "bootstrap", "Chessora_0.15.5_x64-setup.exe"), ["/S"], {
    timeout: 120_000,
  });
}

async function startApp(name, port) {
  const ready = join(suite, `${name}.ready`);
  const stop = join(suite, `${name}.stop`);
  const samples = join(output, `${name}.csv`);
  const wrapper = spawn(
    "pwsh",
    [
      "-NoProfile",
      "-File",
      resolve("scripts/measure-windows-memory.ps1"),
      executable,
      ready,
      stop,
      samples,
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
  async function close() {
    socket?.close();
    writeFileSync(stop, "");
    if ((await exited)[0] !== 0) throw new Error(`${name} memory monitor failed.`);
  }
  try {
    const job = await until(() => JSON.parse(readFileSync(ready, "utf8")), `${name} memory limit`);
    if (job.cap !== 8 * 1024 ** 3) throw new Error("Expected an 8 GiB Chessora job memory limit.");
    const target = await until(async () => {
      const tabs = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
      return tabs.find((tab) => tab.type === "page" && tab.webSocketDebuggerUrl);
    }, `${name} WebView`);
    socket = await connect(target.webSocketDebuggerUrl);
    await until(
      () => evaluate(socket, "Boolean(window.__TAURI_INTERNALS__?.invoke)"),
      `${name} Tauri IPC`,
    );
    return { socket, job, samples, close };
  } catch (error) {
    await close();
    throw error;
  }
}

function memory(session, start = 0, end = Infinity) {
  const rows = readFileSync(session.samples, "utf8")
    .trim()
    .split(/\r?\n/)
    .map((row) => row.split(",").map(Number))
    .filter(
      (row) => row.length === 6 && row.every(Number.isFinite) && row[0] >= start && row[0] <= end,
    );
  if (rows.length === 0) return null;
  const largest = (column) => rows.reduce((peak, row) => Math.max(peak, row[column]), 0);
  return {
    samples: rows.length,
    maxProcesses: largest(1),
    peakTreeWorkingSetMiB: largest(2) / mib,
    peakTreePrivateMiB: largest(3) / mib,
    peakChessoraWorkingSetMiB: largest(4) / mib,
    cumulativePeakJobCommitMiB: largest(5) / mib,
  };
}

async function click(socket, selector, label) {
  await until(
    () =>
      evaluate(
        socket,
        `(() => {
      const item = [...document.querySelectorAll(${JSON.stringify(selector)})].find(
        (node) => node.getClientRects().length && !node.disabled &&
          (${JSON.stringify(label ?? null)} === null || node.textContent.trim() === ${JSON.stringify(label ?? null)})
      );
      if (!item) return false;
      item.click();
      return true;
    })()`,
      ),
    label ?? selector,
  );
}

async function openRepertoire(socket, referencePath) {
  await evaluate(
    socket,
    `
    sessionStorage.clear();
    localStorage.setItem("document-dir", ${JSON.stringify(JSON.stringify(documentDir))});
    localStorage.setItem("reference-database", ${JSON.stringify(JSON.stringify(referencePath))});
    location.reload();
    true`,
  );
  await click(socket, 'a[href="/files"]');
  await click(socket, "span, p", "Memory repertoire");
  await until(
    () =>
      evaluate(
        socket,
        '[...document.querySelectorAll("button")].some(button => button.textContent.trim() === "e4" && button.getClientRects().length)',
      ),
    "the selected repertoire's PGN preview",
  );
  await click(socket, "button:has(.tabler-icon-zoom-check)");
  await click(socket, '[role="tab"]', "Practice");
  await click(socket, '[role="tab"]', "Train");
}

async function traceSearches(socket) {
  await evaluate(
    socket,
    `(async () => {
    window.gigabaseTrace = [];
    const tauri = window.__TAURI_INTERNALS__;
    const handler = tauri.transformCallback(({ payload }) => {
      window.gigabaseTrace.push({ ...payload, time: Date.now() });
    });
    await tauri.invoke("plugin:event|listen", { event: "search_progress", target: { kind: "Any" }, handler });
    return true;
  })()`,
  );
}

function trackResponsiveness(socket) {
  let stopped = false;
  const samples = [];
  const loop = (async () => {
    while (!stopped) {
      const start = performance.now();
      await evaluate(
        socket,
        `(async () => {
        await window.__TAURI_INTERNALS__.invoke("plugin:app|version");
        return Boolean(document.querySelector("#left cg-board"));
      })()`,
      );
      samples.push(performance.now() - start);
      await sleep(250);
    }
  })();
  // Surface any timeout when stopping the measurement.
  loop.catch(() => {});
  return async () => {
    stopped = true;
    await loop;
    const sorted = samples.sort((a, b) => a - b);
    return {
      calls: sorted.length,
      p95Ms: sorted[Math.floor(sorted.length * 0.95)],
      maxMs: sorted.at(-1),
    };
  };
}

function search(socket, fen, tabId, { requestId, type = "exact" } = {}) {
  return invoke(
    socket,
    "search_position",
    {
      file: database,
      tabId,
      requestId: requestId ?? null,
      includeGames: false,
      query: { position: { type_: type, fen } },
    },
    8 * 60_000,
  );
}

async function timed(callback) {
  const start = performance.now();
  const data = await callback();
  return { elapsedMs: Math.round(performance.now() - start), data };
}

function hashFile(path) {
  return new Promise((done, reject) => {
    const hash = createHash("sha256");
    const input = createReadStream(path);
    input.on("data", (chunk) => hash.update(chunk));
    input.once("end", () => done(hash.digest("hex")));
    input.once("error", reject);
  });
}

const results = { gameCount: expectedGames };
function save() {
  writeFileSync(join(output, "results.json"), JSON.stringify(results, null, 2) + "\n");
}

install(previewKit);
const current = await startApp("fixed", 41781);
let databaseHash;
try {
  results.environment = current.job;
  save();
  const { socket } = current;
  const installDatabase = (id, source, path, remote, timeout) =>
    invoke(
      socket,
      "install_reference_database",
      {
        id,
        source,
        destination: path,
        title: id,
        description: null,
        extraSources: null,
        remote,
      },
      timeout,
    );

  // Check the job limit, the repertoire picker and the Build selectors before the long import.
  const preflight = join(suite, "Preflight.db3");
  await installDatabase("Preflight", pgn, preflight, false, 60_000);
  await openRepertoire(socket, preflight);
  await click(socket, '[role="tab"]', "Build");
  await until(
    () => existsSync(join(suite, "Preflight.ecsi")),
    "Build to index the local preflight repertoire",
  );
  await until(
    () => evaluate(socket, 'document.body.innerText.includes("Your response")'),
    "Build to display preflight opening stats",
  );
  await click(socket, "#bottomRight button", "e4");
  await click(socket, "button:has(.tabler-icon-chevrons-left)");
  await click(socket, '[role="tab"]', "Train");
  console.log("Installed Build UI and memory-limit preflight passed.");

  const imported = Date.now();
  console.log("Downloading and converting the live Gigabase.");
  await installDatabase("Gigabase", gigabase, database, true, 75 * 60_000);
  const info = await invoke(socket, "get_db_info", { file: database });
  if (info.game_count !== expectedGames)
    throw new Error(`Unexpected Gigabase size: ${info.game_count} games.`);
  databaseHash = await hashFile(database);
  results.import = { elapsedMs: Date.now() - imported, databaseBytes: statSync(database).size };
  save();
  console.log(
    `Imported the live Gigabase in ${results.import.elapsedMs} ms (${info.game_count} games).`,
  );

  await openRepertoire(socket, database);
  await traceSearches(socket);
  await sleep(1500);
  if (existsSync(index)) throw new Error("The app indexed Gigabase before opening Build.");
  const probeStop = trackResponsiveness(socket);
  try {
    const start = Date.now();
    await click(socket, '[role="tab"]', "Build");
    await until(
      () => evaluate(socket, 'document.body.innerText.includes("Indexing reference database")'),
      "visible indexing progress",
      60_000,
    );
    // Move the board while the index is being created. Leave the final selection at the root.
    const navigation = await timed(async () => {
      await click(socket, "#bottomRight button", "e4");
      await until(
        () =>
          evaluate(
            socket,
            '[...document.querySelectorAll("#left cg-board piece.white.pawn")].some((piece) => piece.cgKey === "e4")',
          ),
        "board navigation while indexing",
        5000,
      );
      await click(socket, "button:has(.tabler-icon-chevrons-left)");
    });
    const ready = await until(
      () => evaluate(socket, 'document.body.innerText.includes("Your response") && Date.now()'),
      "Build opening statistics",
      8 * 60_000,
    );
    const coverageReady = await until(
      () =>
        evaluate(
          socket,
          `
        window.gigabaseTrace.some(event => event.id.endsWith(":build-coverage") && event.finished) &&
        !document.body.innerText.includes("Loading position data...") &&
        Date.now()
      `,
        ),
      "original Build coverage calculation",
      12 * 60_000,
    );
    const events = await evaluate(socket, "window.gigabaseTrace");
    const indexing = events.filter((event) => event.phase === "indexing");
    const indexStart = indexing.find((event) => event.processed === 0);
    const indexDone = indexing.find((event) => event.finished);
    if (
      !indexStart ||
      !indexDone ||
      indexing.filter((event) => event.processed === 0).length !== 1
    ) {
      throw new Error("Expected one shared Gigabase index build.");
    }
    if (indexDone.processed !== expectedGames || events.some((event) => event.file !== database)) {
      throw new Error("Native search progress reported the wrong database or game count.");
    }
    results.coldBuild = {
      indexMs: indexDone.time - indexStart.time,
      indexBytes: statSync(index).size,
      openingTableMs: ready - start,
      coverageMs: coverageReady - start,
      navigationMs: navigation.elapsedMs,
      indexingMemory: memory(current, indexStart.time, indexDone.time),
      coverageMemory: memory(current, ready, coverageReady),
      matchedCoverageSearches: events.filter(
        (event) => event.id.endsWith(":build-coverage") && event.finished,
      ).length,
    };
    if (!results.coldBuild.indexingMemory || results.coldBuild.indexingMemory.maxProcesses < 2) {
      throw new Error("Memory measurements did not include the app and WebView.");
    }
  } finally {
    const responsiveness = await probeStop();
    results.responsiveness = responsiveness;
    if (responsiveness.calls === 0 || responsiveness.maxMs > 5000) {
      throw new Error("The installed WebView or Tauri IPC stalled during Build.");
    }
  }
  save();
  console.log(`Cold Build result: ${JSON.stringify(results.coldBuild)}`);
} finally {
  await current.close();
}

const warm = await startApp("warm", 41782);
try {
  const { socket } = warm;
  await traceSearches(socket);
  const before = statSync(index);
  const start = Date.now();
  const first = await timed(() => search(socket, rootFen, "warm-root"));
  const rootCount = first.data[0].reduce(
    (sum, entry) => sum + entry.white + entry.draw + entry.black,
    0,
  );
  if (rootCount < 10_000_000 || first.data[1].length !== 0)
    throw new Error("Gigabase search returned incomplete counts or unexpected game samples.");
  const cached = await timed(() => search(socket, rootFen, "cached-root"));
  if (JSON.stringify(first.data) !== JSON.stringify(cached.data))
    throw new Error("Cached statistics differ from the full search.");
  const after = statSync(index);
  if (before.mtimeMs !== after.mtimeMs || before.size !== after.size)
    throw new Error("Search rebuilt an existing index.");

  const partial = search(socket, "8/8/8/8/8/8/8/8 w - - 0 1", "obsolete", {
    requestId: "obsolete",
    type: "partial",
  }).then(
    () => "completed",
    (error) => error.message,
  );
  await until(
    () => evaluate(socket, 'window.gigabaseTrace.some(event => event.id === "obsolete")'),
    "obsolete search to start",
  );
  const cancellation = await timed(async () => {
    await invoke(socket, "cancel_position_search", { requestId: "obsolete" });
    return partial;
  });
  if (cancellation.data !== "Search stopped")
    throw new Error(`Obsolete search did not cancel: ${cancellation.data}`);
  const d4 = "rnbqkbnr/pppppppp/8/8/3P4/8/PPP1PPPP/RNBQKBNR b KQkq d3 0 1";
  const follow = await timed(() => search(socket, d4, "latest"));
  if (follow.data[0].length === 0)
    throw new Error("Latest search did not return results after cancellation.");
  results.warmSearch = {
    rootMs: first.elapsedMs,
    cachedMs: cached.elapsedMs,
    afterD4Ms: follow.elapsedMs,
    cancellationMs: cancellation.elapsedMs,
    totalRootGames: rootCount,
    memory: memory(warm, start, Date.now()),
  };
  const events = await evaluate(socket, "window.gigabaseTrace");
  if (events.some((event) => event.phase === "indexing" || event.id === "cached-root")) {
    throw new Error("Warm or cached search performed duplicate work.");
  }
  if (results.warmSearch.memory.peakTreeWorkingSetMiB > 2048) {
    throw new Error("Large-database search exceeded the 2 GiB working-set regression threshold.");
  }
  // Clearing the selection keeps the old build's eager startup preload out of the comparison.
  await evaluate(socket, 'localStorage.setItem("reference-database", "null"); true');
  save();
  console.log(`Warm search result: ${JSON.stringify(results.warmSearch)}`);
} finally {
  await warm.close();
}

if (baselineKit) {
  renameSync(index, join(suite, "Gigabase-fixed.ecsi"));
  install(baselineKit);
  const baseline = await startApp("baseline", 41783);
  try {
    const { socket } = baseline;
    await openRepertoire(socket, null);
    await click(socket, '[role="tab"]', "Build");
    const start = Date.now();
    await evaluate(
      socket,
      `
      localStorage.setItem("reference-database", ${JSON.stringify(JSON.stringify(database))});
      window.dispatchEvent(new StorageEvent("storage", {
        key: "reference-database", newValue: localStorage.getItem("reference-database"), storageArea: localStorage
      }));
      true`,
    );
    let status = "timed out after two minutes";
    let sawLoading = false;
    let moved = false;
    const deadline = Date.now() + 120_000;
    while (Date.now() < deadline) {
      const usage = memory(baseline, start);
      if (usage && usage.peakTreePrivateMiB >= 6 * 1024) {
        status = "stopped at the 6 GiB process-tree commit threshold";
        break;
      }
      const view = await evaluate(
        socket,
        `(() => {
        const text = document.querySelector("#topRight").innerText;
        const loading = text.includes("Loading position data...");
        const loaded = text.includes("Opponent's moves") || text.includes("Your response");
        return { loading, loaded };
      })()`,
        2000,
      ).catch(() => null);
      sawLoading ||= Boolean(view?.loading);
      if (view?.loading && !moved) {
        // Recreate the case where the board search and coverage search target different FENs.
        moved = true;
        await evaluate(
          socket,
          `[...document.querySelectorAll("#bottomRight button")]
          .find(button => button.textContent.trim() === "e4")?.click()`,
          2000,
        ).catch(() => {});
      }
      if (sawLoading && view?.loaded && existsSync(index)) {
        status = "opening statistics appeared";
        break;
      }
      await sleep(500);
    }
    results.baseline = {
      observedMs: Date.now() - start,
      status,
      sawLoading,
      movedDuringIndexing: moved,
      memory: memory(baseline, start),
    };
    console.log(`Original Build comparison: ${JSON.stringify(results.baseline)}`);
  } finally {
    await baseline.close();
  }
}

if (databaseHash !== (await hashFile(database))) {
  throw new Error("The tests changed the converted Gigabase database.");
}
if (readFileSync(pgn, "utf8") !== pgnSource)
  throw new Error("The tests changed the repertoire PGN.");
results.sourceFilesPreserved = true;
save();
console.log(JSON.stringify(results, null, 2));
