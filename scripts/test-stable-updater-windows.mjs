import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { connect, evaluate, invoke, until, webViewCommand } from "./windows-webview.mjs";

assert.equal(process.platform, "win32");
assert.equal(process.env.GITHUB_ACTIONS, "true", "Use a disposable Windows runner.");
const [localCandidate, localPrevious, localNext] = process.argv.slice(2);
const ref = process.env.CHESSORA_PUBLIC_CHECK ?? process.env.GITHUB_REF_NAME ?? "";
const versions = localCandidate
  ? [localPrevious, localNext ?? /^chessora-v(\d+\.\d+\.\d+)(?:-build\.\d+)?$/.exec(ref)?.[1]]
  : /^chessora-check-v(\d+\.\d+\.\d+)-to-v(\d+\.\d+\.\d+)$/.exec(ref)?.slice(1);
const [previous, next] = versions ?? [];
assert.ok(
  previous && next,
  "Use the release tag for a local candidate or a public verification tag.",
);
const expansionUpgrade = previous === "0.16.0" && next === "0.16.1";
const noveltyUpgrade = previous === "0.16.1" && next === "0.16.2";
const lineUpgrade = previous === "0.16.7" && next === "0.16.8";
const explorerUpgrade = previous === "0.16.10" && next === "0.16.11";
const refinementUpgrade = previous === "0.16.13" && next === "0.16.14";
const preserveTraining = lineUpgrade || explorerUpgrade || refinementUpgrade;
const transpositionUpgrade = preserveTraining || (previous === "0.16.6" && next === "0.16.7");
const explorerPane = "[data-repertoire-explorer]";
const explorerKey = "repertoire-explorer-v1";
const repository = "https://github.com/rgilbery1234-ai/en-croissant/releases/download";
const release = (version) => `${repository}/chessora-v${version}`;
const installer = (version) => `Chessora_${version}_x64-setup.exe`;
const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
const runPowerShell = (script) =>
  execFileSync("pwsh", ["-NoProfile", "-Command", script], {
    encoding: "utf8",
    timeout: 15000,
  }).trim();

async function fetchAsset(url) {
  const response = await fetch(url, { signal: AbortSignal.timeout(60000) });
  if (!response.ok) throw new Error(`${url} returned HTTP ${response.status}`);
  return response;
}

async function liveManifest() {
  const manifest = await (await fetchAsset(`${repository}/chessora-stable/latest.json`)).json();
  const versioned = await (await fetchAsset(`${release(next)}/latest.json`)).json();
  assert.deepEqual(manifest, versioned, "The Stable pointer must match the versioned manifest.");
  assert.equal(manifest.version, next);
  const platform = manifest.platforms["windows-x86_64"];
  assert.equal(platform.url, `${release(next)}/${installer(next)}`);
  assert.ok(platform.signature && manifest.notes.trim());
  return manifest;
}

const manifest = localCandidate ? null : await liveManifest();

const executable = join(process.env.LOCALAPPDATA, "Chessora", "chessora.exe");
const profile = join(process.env.APPDATA, "io.github.rgilbery1234.chessora");
const work = join(profile, "stable-update-acceptance");
const databaseDir = noveltyUpgrade ? join(profile, "db") : work;
mkdirSync(work, { recursive: true });
mkdirSync(databaseDir, { recursive: true });
const bootstrap = join(process.env.RUNNER_TEMP, installer(previous));
const bootstrapBytes = Buffer.from(
  await (await fetchAsset(`${release(previous)}/${installer(previous)}`)).arrayBuffer(),
);
const checksums = await (await fetchAsset(`${release(previous)}/SHA256SUMS.txt`)).text();
assert.ok(
  checksums
    .toLowerCase()
    .includes(`${digest(bootstrapBytes)}  ${installer(previous).toLowerCase()}`),
);
writeFileSync(bootstrap, bootstrapBytes);
execFileSync(bootstrap, ["/S"], { timeout: 120000 });

const launch = () =>
  spawn(executable, [], {
    env: {
      ...process.env,
      CHESSORA_PROFILE_SEARCH: "1",
      WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS:
        "--remote-debugging-port=41778 --remote-debugging-address=127.0.0.1",
    },
    stdio: "ignore",
  });
const pgn = join(work, "repertoire.pgn");
const sidecar = join(work, "repertoire.info");
const referenceSource = join(work, "database-fixture.pgn");
const database = join(databaseDir, "reference.db3");
const index = join(databaseDir, "reference.ecsi");
const openingIndex = `${database}.openings.sqlite3`;
const noveltyFilter = `${database}.novelty.bloom`;
const databaseTitle = noveltyUpgrade ? "Stable acceptance reference" : "Reference";
const alternateDatabase = join(databaseDir, "alternate.db3");
const alternateTitle = "Stable acceptance alternate";
const engineConfig = join(profile, "engines", "engines.json");
const files = [pgn, sidecar, database, index];
const fen = "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1";
const learnedFen = "rnbqkbnr/pppppppp/8/8/8/7P/PPPPPPP1/RNBQKBNR b KQkq - 0 1";
const noveltyFen = "rnbqkbnr/pppppppp/8/8/8/P7/1PPPPPPP/RNBQKBNR b KQkq - 0 1";
const direct = "rnbqkb1r/ppp1pppp/5n2/3p4/8/5NP1/PPPPPP1P/RNBQKB1R w KQkq - 1 3";
const transposed = direct.replace(" - 1 3", " - 2 3");
const deckKey = `deck-${pgn}-0`;
const backupKey = `fsrs-before-transpositions-v1:${deckKey}`;
const archiveKey = `fsrs-archive-v1:${deckKey}`;
const previousReview = "2025-01-01T00:00:00.000Z";
const due = "2025-01-05T00:00:00.000Z";
const stored = {
  "piece-set": JSON.stringify("merida"),
  "board-image": JSON.stringify("wood.jpg"),
  "mantine-color-scheme": "dark",
  "reference-database": JSON.stringify(database),
  ...(noveltyUpgrade && { "databases-dir": JSON.stringify(databaseDir) }),
  ...(transpositionUpgrade && { "document-dir": JSON.stringify(work) }),
  "chessora-update-preferences": JSON.stringify({
    automatic: true,
    notify: true,
    download: false,
    skipped: "",
  }),
  [`deck-${pgn}-0`]: JSON.stringify({
    positions: [
      {
        fen,
        answer: "e4",
        card: {
          due,
          stability: 4,
          difficulty: 5,
          elapsed_days: 0,
          scheduled_days: 4,
          reps: 1,
          lapses: 0,
          state: 2,
          last_review: previousReview,
        },
      },
    ],
    logs: [
      {
        fen,
        rating: 3,
        state: 0,
        due: previousReview,
        stability: 0,
        difficulty: 0,
        elapsed_days: 0,
        last_elapsed_days: 0,
        scheduled_days: 0,
        review: previousReview,
      },
    ],
  }),
};
if (transpositionUpgrade) {
  const deck = JSON.parse(stored[deckKey]);
  const [original] = deck.positions;
  deck.positions = [
    { fen: transposed, answer: "Bg2", card: original.card },
    {
      fen: direct,
      answer: "Bg2",
      card: { ...original.card, last_review: "2025-02-01T00:00:00.000Z", reps: 2 },
    },
  ];
  deck.logs = [
    { ...deck.logs[0], fen: transposed },
    { ...deck.logs[0], fen: direct, review: "2025-02-01T00:00:00.000Z" },
  ];
  if (preserveTraining) {
    stored[backupKey] = JSON.stringify(deck.positions);
    deck.archivedPositions = [deck.positions[0]];
    stored[archiveKey] = JSON.stringify(deck.archivedPositions);
    deck.positions = [deck.positions[1]];
  }
  stored[deckKey] = JSON.stringify(deck);
}
const keys = Object.keys(stored);
const readSettings = (webview) =>
  evaluate(
    webview,
    `Object.fromEntries(${JSON.stringify(keys)}.map(key => [key, localStorage.getItem(key)]))`,
  );
const search = (
  webview,
  type = "exact",
  tabId = "stable-update-acceptance",
  { position = fen, opening } = {},
) =>
  invoke(webview, "search_position", {
    file: database,
    tabId,
    includeGames: false,
    query: { position: { type_: type, fen: position } },
    opening,
  });

async function verifySearch(webview, expected, expectedSource, type = "exact", options) {
  const tabId = `stable-verify-${type}`;
  await evaluate(
    webview,
    `(async () => {
      window.stableSearchProfile = null;
      const tauri = window.__TAURI_INTERNALS__;
      const handler = tauri.transformCallback(({ payload }) => {
        if (payload[0] === ${JSON.stringify(tabId)}) window.stableSearchProfile = payload[1];
      });
      await tauri.invoke("plugin:event|listen", { event: "search_profile", handler, target: { kind: "Any" } });
    })()`,
  );
  assert.deepEqual(await search(webview, type, tabId, options), expected);
  assert.equal(
    await until(() => evaluate(webview, "window.stableSearchProfile?.source"), "search profile"),
    expectedSource,
  );
}

const openingStatus = (webview) => invoke(webview, "opening_index_status", { file: database });

async function buildOpeningIndex(webview, capacity) {
  await invoke(webview, "start_opening_index", { file: database, depth: 60, capacity });
  const result = await until(async () => {
    const current = await openingStatus(webview);
    return ["ready", "failed"].includes(current.phase) && current;
  }, "opening index generation");
  assert.equal(result.phase, "ready", result.error);
  assert.equal(result.processed, 1);
  assert.equal(result.total, 1);
  assert.equal(result.positions, 3);
  if (capacity) assert.equal(result.capacity, capacity);
  assert.ok(statSync(openingIndex).size > 0);
  return result;
}

function verifyIndexCleanup() {
  const indexFiles = readdirSync(databaseDir).filter(
    (name) => name.startsWith("reference.db3.openings.") || name.startsWith(".tmp"),
  );
  assert.deepEqual(indexFiles.sort(), [
    "reference.db3.openings.lock",
    "reference.db3.openings.sqlite3",
  ]);
}

const noveltyStatus = (webview) => invoke(webview, "novelty_filter_status", { file: database });

async function selectDatabase(webview, title) {
  await until(
    () =>
      evaluate(
        webview,
        `(() => {
      const title = ${JSON.stringify(title)};
      const card = [...document.querySelectorAll('div[tabindex="0"]')].find((element) =>
        [...element.querySelectorAll('p')].some((text) => text.textContent === title));
      if (!card) return false;
      card.click();
      return true;
    })()`,
      ),
    `the ${title} database card`,
  );
  await until(
    () =>
      evaluate(
        webview,
        `[...document.querySelectorAll('input')].some((input) => input.value === ${JSON.stringify(title)})`,
      ),
    `the ${title} database settings`,
  );
  const controls = await evaluate(
    webview,
    `(() => {
    const labels = [...document.querySelectorAll('p')].map((text) => text.textContent);
    return ['Opening position index', 'Novelty filter'].map((name) => labels.filter((label) => label === name).length);
  })()`,
  );
  assert.deepEqual(controls, [1, 1], "Only the selected database should have index controls.");
}

async function buildNoveltyFilter(webview) {
  await until(
    () =>
      evaluate(
        webview,
        `(() => {
      const link = document.querySelector('a[href="/databases"], a[href="/databases/"]');
      if (!link) return false;
      link.click();
      return true;
    })()`,
      ),
    "the Databases sidebar link",
  );
  await selectDatabase(webview, databaseTitle);
  await selectDatabase(webview, alternateTitle);
  await selectDatabase(webview, databaseTitle);
  assert.equal((await noveltyStatus(webview)).phase, "missing");
  assert.equal(existsSync(noveltyFilter), false);
  assert.equal(existsSync(`${database}.novelty.partial`), false);
  await until(
    () =>
      evaluate(
        webview,
        `(() => {
      const title = [...document.querySelectorAll('p')].find((text) => text.textContent === 'Novelty filter');
      const button = [...(title?.parentElement.querySelectorAll('button') ?? [])].find((item) =>
        item.textContent.trim() === 'Build filter' && !item.disabled);
      if (!button) return false;
      button.click();
      return true;
    })()`,
      ),
    "Databases → Novelty filter → Build filter",
  );
  const ready = await until(async () => {
    const status = await noveltyStatus(webview);
    return ["ready", "failed"].includes(status.phase) && status;
  }, "novelty filter construction");
  assert.equal(ready.phase, "ready", ready.error);
  assert.equal(ready.total, 1);
  assert.equal(ready.processed, 1);
  assert.equal(ready.positions, 3);
  assert.equal(ready.storage_bytes, statSync(noveltyFilter).size);
  assert.equal(existsSync(`${database}.novelty.partial`), false);
  assert.equal(existsSync(`${alternateDatabase}.novelty.bloom`), false);
  console.log("Built the optional novelty filter through the Databases controls.");
  return ready;
}

async function openWebView() {
  const target = await until(async () => {
    const tabs = await (await fetch("http://127.0.0.1:41778/json/list")).json();
    return tabs.find((tab) => tab.type === "page" && tab.webSocketDebuggerUrl);
  }, "the installed Stable WebView");
  const webview = await connect(target.webSocketDebuggerUrl);
  await until(() => evaluate(webview, "Boolean(window.__TAURI_INTERNALS__?.invoke)"), "Tauri IPC");
  return webview;
}
let app = launch();
let socket;
async function closeApp() {
  socket.close();
  runPowerShell("Get-Process chessora | ForEach-Object { [void]$_.CloseMainWindow() }");
  await until(
    () => !runPowerShell("(Get-Process chessora -ErrorAction SilentlyContinue).Id"),
    "Chessora to close cleanly",
  );
}
async function restart(setup) {
  await closeApp();
  if (setup) execFileSync(resolve(setup), ["/S"], { timeout: 120000 });
  app = launch();
  socket = await openWebView();
}

try {
  socket = await openWebView();
  assert.equal(await invoke(socket, "plugin:app|version", {}), previous);
  if (manifest) {
    const firstNote = manifest.notes.trim().split(/\r?\n/)[0];
    await until(
      () =>
        evaluate(
          socket,
          `document.body.innerText.includes(${JSON.stringify(`Latest available version: ${next}`)}) && document.body.innerText.includes(${JSON.stringify(firstNote)})`,
        ),
      "the automatic Stable notification and release notes",
    );
  }

  writeFileSync(pgn, '[Event "Stable update data check"]\n[Result "*"]\n\n1. e4 e5 *\n');
  writeFileSync(sidecar, JSON.stringify({ type: "repertoire", tags: ["Stable acceptance"] }));
  if (transpositionUpgrade) {
    writeFileSync(referenceSource, readFileSync(pgn));
    writeFileSync(
      pgn,
      '[Event "Stable transposition recovery"]\n[Start "[0,0,0]"]\n\n' +
        "1. Nf3 (1. g3 d5 2. Nf3 Nf6 3. Bg2 $5 {Alternative move order [%cal Gf1g2]}) d5 2. g3 Nf6 3. Bg2 e6 4. O-O *\n",
    );
  }
  const installReference = (destination, title, id) =>
    invoke(socket, "install_reference_database", {
      id,
      source: transpositionUpgrade ? referenceSource : pgn,
      destination,
      title,
      description: null,
      extraSources: null,
      remote: false,
    });
  await installReference(database, databaseTitle, "stable-update-acceptance");
  if (noveltyUpgrade) {
    await installReference(alternateDatabase, alternateTitle, "stable-update-alternate");
    files.push(alternateDatabase);
  }
  const [moves] = await search(socket);
  assert.ok(moves.some((move) => move.move === "e4"));
  let compatibleIndex;
  let cachedStats;
  if (expansionUpgrade || noveltyUpgrade || transpositionUpgrade) {
    mkdirSync(join(profile, "engines"), { recursive: true });
    writeFileSync(
      engineConfig,
      JSON.stringify([
        {
          type: "local",
          id: "stable-acceptance-engine",
          name: "Stable acceptance engine",
          version: "1",
          path: join(profile, "engines", "acceptance-engine.exe"),
          enabled: false,
        },
      ]),
    );
    files.push(engineConfig);
    // A partial query uses the regular persistent cache and cannot hit the opening index.
    cachedStats = await search(socket, "partial");
    assert.ok(cachedStats[0].some((move) => move.move === "e4"));
    if (noveltyUpgrade) {
      assert.deepEqual(
        await search(socket, "exact", "learn-before-update", {
          position: learnedFen,
          opening: "learn",
        }),
        [[], []],
      );
    }
    const status = await buildOpeningIndex(socket, noveltyUpgrade ? 20_000_000 : undefined);
    compatibleIndex = {
      status,
      hash: digest(readFileSync(openingIndex)),
      modified: statSync(openingIndex).mtimeMs,
    };
    verifyIndexCleanup();
  }
  let existingFilter;
  if (transpositionUpgrade) {
    await invoke(socket, "start_novelty_filter", { file: database });
    const status = await until(async () => {
      const current = await noveltyStatus(socket);
      return ["ready", "failed"].includes(current.phase) && current;
    }, "small fixture Bloom filter");
    assert.equal(status.phase, "ready", status.error);
    assert.equal(status.processed, 1);
    existingFilter = status;
    files.push(openingIndex, noveltyFilter);
  }
  if (preserveTraining) {
    const bytes = readFileSync(index);
    assert.equal(bytes.toString("ascii", 0, 4), "ECSI");
    assert.equal(bytes.readUInt32LE(4), 5);
    const drill = join(work, "Drill.pgn");
    const info = join(work, "Drill.info");
    writeFileSync(drill, '[Event "Line test"]\n[Start "[0]"]\n\n1. e4 Nf6 {Preserve [%cal Gg8f6]} (1... d6 {Other study order} 2. Nf3 Nf6 3. d3 e5 4. Nc3) 2. Nf3 d6 3. d3 e5 4. Nc3 *\n');
    writeFileSync(info, readFileSync(sidecar));
    files.push(drill, info);
    if (manifest) {
      assert.equal(
        await evaluate(socket, `document.querySelectorAll('[role="dialog"]').length`),
        1,
      );
    }
  }
  const original = files.map((file) => digest(readFileSync(file)));
  const indexModified = statSync(index).mtimeMs;
  const filterModified = existingFilter ? statSync(noveltyFilter).mtimeMs : undefined;
  await evaluate(
    socket,
    `
    for (const [key, value] of ${JSON.stringify(Object.entries(stored))}) localStorage.setItem(key, value);
    true
  `,
  );
  assert.deepEqual(await readSettings(socket), stored);

  let incomingLineState;
  if (explorerUpgrade || refinementUpgrade) {
    if (manifest) await clickButton('[role="dialog"] button', "Remind me later");
    const old = JSON.parse(stored[deckKey]);
    await openTrainingRepertoire();
    await awaitBrowser(
      () => !!document.querySelector('#topRight button[aria-label="Practice Full Repertoire"]'),
      "the Classic position deck",
    );
    const normalized = await readSettings(socket);
    const classic = JSON.parse(normalized[deckKey]);
    assert.deepEqual(classic.archivedPositions, old.archivedPositions);
    assert.deepEqual(classic.logs, old.logs);
    assert.deepEqual(
      classic.positions.find((card) => card.answer === "Bg2").card,
      old.positions[0].card,
    );
    stored[deckKey] = normalized[deckKey];
    await openTrainingRepertoire("Drill");
    if (refinementUpgrade) {
      await clickButton("#topRight label", "Lines");
      await clickButton("#topRight button", "Options");
      await setMerge(false);
      await clickButton("#topRight button", "Options");
    }
    await awaitBrowser(() => document.querySelector("#topRight")?.innerText.includes("0 / 2 · 0%"), "two saved move orders in Stable");
    await seedLineFixture();
    incomingLineState = await snapshotLines();
    assert.equal(incomingLineState.cards.length, 2);
    assert.equal(incomingLineState.reviews.length, 2);
    if (refinementUpgrade) {
      await clickButton("#topRight button[aria-expanded]", "Repertoire Explorer");
    } else await openExplorer();
    await setText('input[aria-label="Search repertoire"]', "preserve");
    await awaitBrowser(
      () => document.querySelector("[data-repertoire-explorer]")?.innerText.includes("2 results"),
      "existing annotated line",
    );
    await clickSelector("[data-explorer-row]");
    if (refinementUpgrade) await clickSelector('[data-training-explorer] button[aria-label="Bookmark variation"]');
    else await explorerMenu("Toggle bookmark for current position");
    incomingLineState.explorer = await readExplorerPreferences();
    if (refinementUpgrade) {
      await clickButton("#topRight button", "Options");
      await awaitBrowser(() => {
        const start = document.querySelector('[aria-label="Start lines from"]');
        if (!start?.getClientRects().length) return false;
        start.value = "marked";
        start.dispatchEvent(new Event("change", {bubbles:true}));
        return true;
      }, "the starting-position select in v0.16.12");
      await clickButton("#topRight button", "Options");
      await awaitBrowser(() => JSON.parse(localStorage.getItem("line-practice-settings-v1"))?.start === "marked", "saved marked preference");
      incomingLineState.preferences = await readLinePreferences();
      await seedOldCheckpoint();
      assert.equal((await rawLineSnapshot()).cards.some((row) =>
        row.scope === "line-session-checkpoints-v1" && row.id === "v0.16.13 upgrade fixture"), true);

      // Let the older WebView local-storage write finish before closing it.
      await new Promise((resolve) => setTimeout(resolve, 6000));
    }
    assert.equal(incomingLineState.explorer.bookmarks.length, 1);
    console.log(
      `Seeded two existing line schedules and reviews. Saved a bookmark and recent study in ${previous}.`,
    );
  }
  if (manifest && preserveTraining) {
    // Direct fixture IPC emits convert_progress outside the import dialog's
    // lifecycle. Start a fresh application session after completing all setup.
    console.log(
      "Fixture session conversion flag",
      await evaluate(
        socket,
        `JSON.parse(sessionStorage.getItem("database-conversion-state"))?.inProgress`,
      ),
    );
    await restart();
    assert.equal(await invoke(socket, "plugin:app|version", {}), previous);
    await until(
      () =>
        evaluate(
          socket,
          `document.querySelectorAll('[role=dialog]').length === 1 &&
      document.body.innerText.includes("Latest available version: ${next}")`,
        ),
      "one startup update dialog",
    );
    assert.deepEqual(await readSettings(socket), stored);
  }
  if (localCandidate) {
    await restart(localCandidate);
  } else {
    await installPublicUpdate();
    // Relaunch with the test runner's local DevTools environment.
    await restart();
  }
  assert.equal(await invoke(socket, "plugin:app|version", {}), next);
  assert.deepEqual(await readSettings(socket), stored);
  if (compatibleIndex) {
    const openingCapacity = noveltyUpgrade ? 20_000_000 : 1_000_000;
    assert.deepEqual(await openingStatus(socket), {
      ...compatibleIndex.status,
      capacity: openingCapacity,
    });
    await verifySearch(socket, [moves, []], "opening-index");
    await verifySearch(socket, cachedStats, "disk", "partial");
    assert.equal(digest(readFileSync(openingIndex)), compatibleIndex.hash);
    assert.equal(statSync(openingIndex).mtimeMs, compatibleIndex.modified);
    verifyIndexCleanup();
    console.log(
      `Reused the existing ${openingCapacity}-position tier and the persistent statistics cache.`,
    );

    for (const capacity of expansionUpgrade ? [5_000_000, 10_000_000, 20_000_000] : []) {
      await buildOpeningIndex(socket, capacity);
      verifyIndexCleanup();
      assert.deepEqual(await search(socket), [moves, []]);
      console.log(
        `Built the ${capacity}-position tier from the existing database and removed its work files.`,
      );
    }

    if (transpositionUpgrade) {
      assert.deepEqual(await noveltyStatus(socket), existingFilter);
      await verifySearch(socket, [[], []], "novelty-filter", "exact", { position: noveltyFen });
      if (refinementUpgrade) await verifyRefinement(incomingLineState);
      else if (explorerUpgrade) await verifyExplorerUpgrade(incomingLineState);
      else if (lineUpgrade) await verifyLineUpgrade();
      else await verifyTrainingRecovery();
      assert.deepEqual(await noveltyStatus(socket), existingFilter);
      await verifySearch(socket, [moves, []], "opening-index");
      await verifySearch(socket, cachedStats, "disk", "partial");
    }

    let completedFilterHash;
    if (noveltyUpgrade) {
      await verifySearch(socket, [[], []], "repertoire-index", "exact", { position: learnedFen });
      console.log("Reused the learned repertoire cache created by v0.16.1.");
      const finished = await buildNoveltyFilter(socket);
      completedFilterHash = digest(readFileSync(noveltyFilter));
      await verifySearch(socket, [[], []], "novelty-filter", "exact", { position: noveltyFen });
      await restart();
      assert.equal(await invoke(socket, "plugin:app|version", {}), next);
      assert.deepEqual(await noveltyStatus(socket), finished);
      assert.equal(digest(readFileSync(noveltyFilter)), completedFilterHash);
      await verifySearch(socket, [[], []], "novelty-filter", "exact", { position: noveltyFen });
      await verifySearch(socket, [moves, []], "opening-index");
      assert.equal(digest(readFileSync(openingIndex)), compatibleIndex.hash);
      assert.equal(statSync(openingIndex).mtimeMs, compatibleIndex.modified);
      console.log(
        "Reopened the same novelty filter after restart and reused the existing opening index.",
      );
    }

    if (localCandidate && !transpositionUpgrade) {
      const expandedHash = digest(readFileSync(openingIndex));
      await restart(bootstrap);
      assert.equal(await invoke(socket, "plugin:app|version", {}), previous);
      await verifySearch(socket, [moves, []], "opening-index");
      await verifySearch(socket, cachedStats, "disk", "partial");
      assert.equal(digest(readFileSync(openingIndex)), expandedHash);
      if (noveltyUpgrade) {
        await verifySearch(socket, [[], []], "repertoire-index", "exact", { position: learnedFen });
        await verifySearch(socket, [[], []], "scan", "exact", { position: noveltyFen });
        assert.equal(digest(readFileSync(noveltyFilter)), completedFilterHash);
        assert.equal(statSync(openingIndex).mtimeMs, compatibleIndex.modified);
      }
      console.log(`Recovery to ${previous} reused the existing opening index and profile.`);
    }
  } else if (next === "0.16.0") {
    assert.deepEqual(await search(socket), [moves, []]);
    assert.equal((await openingStatus(socket)).phase, "missing");
    const built = await buildOpeningIndex(socket);
    const indexStat = statSync(openingIndex);
    await restart();
    assert.deepEqual(await openingStatus(socket), built);
    await verifySearch(socket, [moves, []], "opening-index");
    assert.equal(statSync(openingIndex).mtimeMs, indexStat.mtimeMs);
    console.log(
      `Generated and reused the ${built.positions}-position opening index after upgrading.`,
    );
  } else {
    assert.deepEqual(await search(socket), [moves, []]);
  }
  assert.equal(
    statSync(index).mtimeMs,
    indexModified,
    "The compatible database index was rebuilt.",
  );
  assert.deepEqual(
    files.map((file) => digest(readFileSync(file))),
    original,
  );
  if (existingFilter) assert.equal(statSync(noveltyFilter).mtimeMs, filterModified);
  const finalSettings = await readSettings(socket);
  if (transpositionUpgrade && !explorerUpgrade && !refinementUpgrade) finalSettings[deckKey] = stored[deckKey];
  assert.deepEqual(finalSettings, stored);
  console.log(
    `Stable ${previous} to ${next} passed with ${localCandidate ? "the signed candidate" : "the public updater"}. Repertoire, database, search index and preferences survived.`,
  );
} finally {
  socket?.close();
  if (app.exitCode === null) app.kill();
}

async function installPublicUpdate() {
  if (preserveTraining) await approvePublicDialog();
  else await downloadAndInstall();
  await verifyRestart();
  console.log(
    "Confirmed installed executable version and a new Chessora process before test relaunch.",
  );
}

async function downloadAndInstall() {
  const platform = manifest.platforms["windows-x86_64"];
  const update = await invoke(socket, "plugin:updater|check", { timeout: 12000 });
  assert.equal(update?.version, next);
  assert.equal(update.body, manifest.notes);
  const download = await evaluate(
    socket,
    `(async () => {
    const tauri = window.__TAURI_INTERNALS__;
    const { promise: progress, resolve } = Promise.withResolvers();
    const callback = tauri.transformCallback(({ message }) => {
      if (message?.event === "Progress") resolve(message.data.chunkLength);
    });
    try {
      const bytesRid = await tauri.invoke("plugin:updater|download", {
        rid: ${update.rid}, timeout: 180000, onEvent: "__CHANNEL__:" + callback
      });
      return { bytesRid, received: await progress };
    } finally {
      tauri.unregisterCallback(callback);
    }
  })()`,
    180000,
  );
  assert.ok(download.received > 0 && download.received <= platform.size);
  assert.equal(await invoke(socket, "plugin:app|version", {}), previous);
  // Exercise the signed Windows installer. Personal acceptance exercises the confirmation dialog.
  void evaluate(
    socket,
    `window.__TAURI_INTERNALS__.invoke("plugin:updater|install", {
    updateRid: ${update.rid}, bytesRid: ${download.bytesRid}
  })`,
  ).catch(() => {});
}

async function verifyRestart() {
  await until(
    () =>
      [next, `${next}.0`].includes(
        runPowerShell(
          "(Get-Item (Join-Path $env:LOCALAPPDATA 'Chessora/chessora.exe')).VersionInfo.ProductVersion",
        ),
      ),
    `the installed ${next} executable`,
  );
  await until(
    () =>
      runPowerShell("(Get-Process chessora -ErrorAction SilentlyContinue).Id")
        .split(/\s+/)
        .some((pid) => Number(pid) > 0 && Number(pid) !== app.pid),
    "Chessora to restart",
  );
}

async function verifyTrainingRecovery() {
  const readLocal = (key) =>
    evaluate(socket, `JSON.parse(localStorage.getItem(${JSON.stringify(key)}))`);
  const original = JSON.parse(stored[deckKey]);
  await openTrainingRepertoire();
  const migrated = await until(async () => {
    const value = await readLocal(deckKey);
    return value?.archivedPositions?.length && value;
  }, "transposition migration");
  assert.deepEqual(await readLocal(backupKey), original.positions);
  assert.deepEqual(await readLocal(archiveKey), [original.positions[0]]);
  assert.deepEqual(
    migrated.positions.filter(({ answer }) => answer === "Bg2"),
    [original.positions[1]],
  );
  assert.deepEqual(migrated.logs, original.logs);

  await restart(bootstrap);
  assert.equal(await invoke(socket, "plugin:app|version", {}), previous);
  if (manifest) {
    await until(
      () =>
        evaluate(
          socket,
          `(() => {
        const button = [...document.querySelectorAll('[role="dialog"] button')]
          .find((node) => node.textContent.trim() === "Remind me later");
        if (!button) return false;
        button.click();
        return true;
      })()`,
        ),
      "dismiss the update dialog while testing the downgraded installation",
    );
  }
  await openTrainingRepertoire();
  const legacy = await until(async () => {
    const value = await readLocal(deckKey);
    return value && !("archivedPositions" in value) && value;
  }, "v0.16.6 to read the same deck and strip its unknown archive field");
  assert.deepEqual(legacy.logs, original.logs);
  assert.deepEqual(await readLocal(backupKey), original.positions);
  assert.deepEqual(await readLocal(archiveKey), [original.positions[0]]);
  await rateClassicBishopMove();
  const reviewed = await until(async () => {
    const value = await readLocal(deckKey);
    return value?.logs.length === 3 && value;
  }, "newer FSRS review recorded in v0.16.6");
  const current = reviewed.positions.find(({ fen, answer }) => fen === direct && answer === "Bg2");
  assert.equal(current.card.reps, original.positions[1].card.reps + 1);
  assert.ok(current.card.last_review > original.positions[1].card.last_review);

  if (localCandidate) {
    await restart(localCandidate);
  } else {
    await installPublicUpdate();
    await restart();
  }
  assert.equal(await invoke(socket, "plugin:app|version", {}), next);
  await openTrainingRepertoire();
  const recovered = await until(async () => {
    const value = await readLocal(deckKey);
    return value?.archivedPositions?.length && value;
  }, "archive restored from the independent backup record");
  assert.deepEqual(
    recovered.positions.filter(({ answer }) => answer === "Bg2"),
    [current],
  );
  assert.deepEqual(recovered.logs, reviewed.logs);
  assert.deepEqual(recovered.archivedPositions, [original.positions[0]]);
  assert.deepEqual(await readLocal(backupKey), original.positions);
  console.log(
    "Original FSRS schedules survived downgrade. Re-upgrade recovered the archived schedule and kept the newer Classic review.",
  );
}

async function openTrainingRepertoire(title = "repertoire") {
  await evaluate(socket, 'location.assign("/files"); true');
  await until(
    () =>
      evaluate(
        socket,
        `(() => {
      if (location.pathname !== "/files") return false;
      const entry = [...document.querySelectorAll("span, p")].find((node) => node.textContent === ${JSON.stringify(title)});
      if (!entry) return false;
      entry.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
      return true;
    })()`,
      ),
    "opening the saved repertoire through Files",
  );
  await until(
    () =>
      evaluate(
        socket,
        `(() => {
      const tab = document.querySelector("#topRight [role=tab][id$=tab-practice]");
      if (!tab) return false;
      tab.click();
      return true;
    })()`,
      ),
    "Classic Practice tab",
  );
}

async function rateClassicBishopMove() {
  const click = (text) =>
    until(
      () =>
        evaluate(
          socket,
          `(() => {
      const node = [...document.querySelectorAll("#topRight button")].find((el) =>
        el.textContent.trim().startsWith(${JSON.stringify(text)}) && el.getClientRects().length && !el.disabled
      );
      if (!node) return false;
      node.click();
      return true;
    })()`,
        ),
      text,
    );
  await click("Start Practice");
  const box = await until(
    () =>
      evaluate(
        socket,
        `(() => {
      const board = document.querySelector("#left cg-board");
      if (!board?.querySelector("piece.white.bishop").cgKey) return null;
      const { x, y, width } = board.getBoundingClientRect();
      return { x, y, width };
    })()`,
      ),
    "the Classic training board",
  );
  for (const [file, rank] of [
    [5, 1],
    [6, 2],
  ]) {
    for (const type of ["mousePressed", "mouseReleased"]) {
      await webViewCommand(socket, "Input.dispatchMouseEvent", {
        type,
        x: Math.round(box.x + ((file + 0.5) * box.width) / 8),
        y: Math.round(box.y + ((8.5 - rank) * box.width) / 8),
        button: "left",
        clickCount: 1,
      });
    }
  }
  await click("Good");
}

async function verifyLineUpgrade() {
  const { lineSnapshot } = await import("./test-line-training-windows.mjs");
  const js = (fn) => evaluate(socket, `(${fn})()`);
  const state = () => lineSnapshot(js);
  const wait = (fn, label) => until(() => js(fn), label);
  const click = (text) =>
    until(
      () =>
        evaluate(
          socket,
          `(() => {
    const b = [...document.querySelectorAll("#topRight button")].find(b =>
      (b.getAttribute("aria-label") === ${JSON.stringify(text)} || b.textContent.trim().startsWith(${JSON.stringify(text)}))
      && b.getClientRects().length && !b.disabled);
    if (!b) return false;
    b.click();
    return true;
  })()`,
        ),
      text,
    );
  const move = async (from, to) => {
    const box = await js(() => {
      const { x, y, width } = document.querySelector("#left cg-board").getBoundingClientRect();
      return { x, y, width };
    });
    for (const square of [from, to]) {
      for (const type of ["mousePressed", "mouseReleased"]) {
        await webViewCommand(socket, "Input.dispatchMouseEvent", {
          type,
          x: box.x + (("abcdefgh".indexOf(square[0]) + 0.5) * box.width) / 8,
          y: box.y + ((8.5 - Number(square[1])) * box.width) / 8,
          button: "left",
          buttons: type === "mousePressed" ? 1 : 0,
          clickCount: 1,
        });
      }
    }
  };
  await verifySearch(socket, [[], []], "scan", "partial", { position: learnedFen });
  console.log("Exercised the V5 scan, persistent cache, opening index and Bloom filter.");
  const old = JSON.parse(stored[deckKey]);
  await openTrainingRepertoire();
  await rateClassicBishopMove();
  const classic = await until(async () => {
    const current = JSON.parse((await readSettings(socket))[deckKey]);
    return current.logs.length === 3 && current;
  }, "new Classic rating");
  assert.deepEqual(classic.logs.slice(0, 2), old.logs);
  assert.deepEqual(classic.archivedPositions, old.archivedPositions);
  assert.equal(classic.positions.find((p) => p.answer === "Bg2").card.reps, 3);
  console.log(
    "Classic advanced the saved schedule, retaining prior logs and archived transposition.",
  );
  await openTrainingRepertoire("Drill");
  await click("Practice Full Repertoire");
  await wait(() => document.body.innerText.includes("Make your move"), "Full Repertoire prompt");
  await move("g1", "f3");
  await wait(
    () => document.body.innerText.includes("Start Practice"),
    "Full Repertoire completion",
  );
  const positionDeck = () =>
    evaluate(
      socket,
      `localStorage.getItem(${JSON.stringify("deck-" + join(work, "Drill.pgn") + "-0")})`,
    );
  const before = await positionDeck();
  await click("Start Line Practice");
  await wait(() => !!document.querySelector('[data-line-phase="user"]'), "Line start");
  await js(() => {
    window.lineBoard = document.querySelector("#left cg-board");
    return true;
  });
  await move("e2", "e4");
  await wait(
    () =>
      !!document.querySelector('[data-line-phase="user"]') &&
      document.querySelector("#bottomRight").innerText.includes("e5"),
    "automated e5",
  );
  await move("g1", "f3");
  await wait(() => !!document.querySelector('[data-line-phase="rate"]'), "Line rating");
  assert.ok(await js(() => window.lineBoard === document.querySelector("#left cg-board")));
  await click("Good");
  await wait(() => document.body.innerText.includes("0 unseen · 1 eligible"), "Line recorded");
  const saved = await state();
  assert.equal(saved.cards.length, 1);
  assert.equal(saved.reviews.length, 1);
  assert.equal(saved.reviews[0].log.rating, 3);
  assert.equal(saved.reviews[0].completed, true);
  assert.equal(await positionDeck(), before);
  console.log(
    "Full Repertoire and Line Practice passed. Line completion left the position deck intact.",
  );
  await restart();
  assert.deepEqual(await state(), saved);
  if (localCandidate) {
    await restart(bootstrap);
    assert.equal(await invoke(socket, "plugin:app|version", {}), previous);
    await restart(localCandidate);
    assert.equal(await invoke(socket, "plugin:app|version", {}), next);
    assert.deepEqual(await state(), saved);
    console.log(
      "Line FSRS cards and logs survived rollback to 0.16.7 and a second signed upgrade.",
    );
  }
  assert.deepEqual(JSON.parse((await readSettings(socket))[deckKey]), classic);
  assert.equal(await positionDeck(), before);
  console.log(
    "Normal restart preserved exact line FSRS and Classic schedules, histories and archives.",
  );
}

async function approvePublicDialog() {
  const click = async (label) => {
    await until(
      () =>
        evaluate(
          socket,
          `(() => {
      const dialog = document.querySelector('[role="dialog"]');
      const button = [...(dialog?.querySelectorAll('button') ?? [])].find(b => b.textContent.trim() === ${JSON.stringify(label)});
      if (!button || button.disabled) return false;
      button.click();
      return true;
    })()`,
        ),
      label,
    );
  };
  await click("Download and install");
  await until(
    () =>
      evaluate(
        socket,
        'document.body.innerText.includes("Download verified. Chessora is ready to install the update.")',
      ),
    "Tauri signature verification",
    180000,
  );
  assert.equal(await invoke(socket, "plugin:app|version", {}), previous);
  console.log(
    "One startup dialog displayed release notes. The public package downloaded and verified before installation.",
  );
  await click("Install and restart");
  const accepted = runPowerShell(`
    Add-Type -TypeDefinition @'
using System;
using System.Text;
using System.Runtime.InteropServices;
public static class ChessoraDialog {
  [DllImport("user32.dll", CharSet=CharSet.Unicode)]
  static extern IntPtr FindWindow(string cls, string title);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr window, out uint pid);
  private delegate bool Visitor(IntPtr handle, IntPtr param);
  [DllImport("user32.dll")] static extern bool EnumChildWindows(IntPtr window, Visitor visitor, IntPtr arg);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int GetClassName(IntPtr window, StringBuilder cls, int len);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern IntPtr SendMessage(IntPtr window, uint msg, int len, StringBuilder text);
  [DllImport("user32.dll")] static extern bool PostMessage(IntPtr window, uint msg, IntPtr w, IntPtr l);
  public static string Confirm(uint expected) {
    IntPtr prompt = FindWindow(null, "Restart Chessora");
    if (prompt == IntPtr.Zero) return "no dialog";
    uint pid;
    GetWindowThreadProcessId(prompt, out pid);
    if (pid != expected) return "different process";
    string result = "buttons:";
    EnumChildWindows(prompt, (button, unused) => {
      StringBuilder kind = new StringBuilder(100);
      GetClassName(button, kind, kind.Capacity);
      if (!kind.ToString().Equals("Button", StringComparison.OrdinalIgnoreCase)) return true;
      StringBuilder text = new StringBuilder(100);
      SendMessage(button, 13, text.Capacity, text);
      string label = text.ToString().Replace("&", "").Trim();
      result += " [" + label + "]";
      if ((label == "Yes" || label == "OK") && PostMessage(button, 0x00F5, IntPtr.Zero, IntPtr.Zero)) {
        result = "approved";
        return false;
      }
      return true;
    }, IntPtr.Zero);
    return result;
  }
}
'@
    for ($i=0; $i -lt 25; $i++) {
      $result = [ChessoraDialog]::Confirm(${app.pid})
      if ($result -eq "approved") { break }
      Start-Sleep -Milliseconds 200
    }
    Write-Output $result
  `);
  if (accepted !== "approved") {
    console.log(
      "Dialog state",
      accepted,
      await evaluate(socket, "document.querySelector('[role=dialog] [role=status]')?.textContent"),
    );
  }
  assert.equal(accepted, "approved", "Expected the native Chessora installation confirmation.");
  console.log("Approved the native Restart Chessora confirmation.");
}

function browser(fn, ...args) {
  return evaluate(socket, `(${fn})(${args.map((arg) => JSON.stringify(arg)).join(",")})`);
}

function awaitBrowser(fn, label, ...args) {
  return until(() => browser(fn, ...args), label);
}

async function clickButton(selector, text) {
  await awaitBrowser(
    (selector, text) => {
      const button = [...document.querySelectorAll(selector)].find(
        (element) =>
          (text === undefined ||
            element.getAttribute("aria-label") === text ||
            element.textContent.trim().startsWith(text)) &&
          element.getClientRects().length &&
          !element.disabled,
      );
      if (!button) return false;
      button.click();
      return true;
    },
    text ?? selector,
    selector,
    text ?? null,
  );
}

function clickSelector(selector) {
  return awaitBrowser(
    (selector) => {
      const node = document.querySelector(selector);
      if (!node?.getClientRects().length || node.disabled) return false;
      node.click();
      return true;
    },
    selector,
    selector,
  );
}

function setText(selector, value) {
  return awaitBrowser(
    (selector, value) => {
      const input = document.querySelector(selector);
      if (!input) return false;
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
      return true;
    },
    selector,
    selector,
    value,
  );
}

async function rawLineSnapshot() {
  const { lineSnapshot } = await import("./test-line-training-windows.mjs");
  return lineSnapshot(browser);
}

async function snapshotLines() {
  const snapshot = await rawLineSnapshot();
  if (refinementUpgrade) snapshot.cards = snapshot.cards.filter((row) => row.entry);
  return snapshot;
}

async function seedOldCheckpoint() {
  await browser(async () => {
    const db = await new Promise((resolve, reject) => {
      const request = indexedDB.open("chessora-line-practice", 1);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    try {
      await new Promise((resolve, reject) => {
        const tx = db.transaction("cards", "readwrite");
        tx.oncomplete = resolve;
        tx.onabort = () => reject(tx.error);
        tx.objectStore("cards").put({
          scope: "line-session-checkpoints-v1",
          id: "v0.16.13 upgrade fixture",
          checkpoint: { version: 1 },
        });
      });
    } finally { db.close(); }
  });
}

async function completeDrill() {
  await awaitBrowser(
    () => !!document.querySelector('[data-line-phase="user"]'),
    "first line prompt",
  );
  const board = await browser(() => {
    window.fixtureBoard = document.querySelector("#left cg-board");
    const { x, y, width } = window.fixtureBoard.getBoundingClientRect();
    return { x, y, width };
  });
  const move = async (from, to) => {
    for (const square of [from, to]) {
      for (const type of ["mousePressed", "mouseReleased"]) {
        await webViewCommand(socket, "Input.dispatchMouseEvent", {
          type,
          x: board.x + (("abcdefgh".indexOf(square[0]) + 0.5) * board.width) / 8,
          y: board.y + ((8.5 - Number(square[1])) * board.width) / 8,
          button: "left",
          buttons: type === "mousePressed" ? 1 : 0,
          clickCount: 1,
        });
      }
    }
  };
  await move("e2", "e4");
  await awaitBrowser(
    () =>
      !!document.querySelector('[data-line-phase="user"]') &&
      document.querySelector("#bottomRight").innerText.includes("e5"),
    "automatic e5 reply",
  );
  await move("g1", "f3");
  await awaitBrowser(() => !!document.querySelector('[data-line-phase="rate"]'), "line rating");
  assert.ok(await browser(() => window.fixtureBoard === document.querySelector("#left cg-board")));
  await clickButton("#topRight button", "Good");
  await awaitBrowser(() => !document.querySelector("[data-line-phase]"), "saved line rating");
}

async function openExplorer() {
  await clickSelector('[aria-label="Open repertoire explorer"]');
  await awaitBrowser(() => !!document.querySelector("[data-explorer-row]"), "Explorer loaded");
}

async function explorerMenu(item, label = "Explorer options") {
  await clickSelector(`[aria-label="${label}"]`);
  await clickButton('[role="menuitem"]', item);
}

function readExplorerPreferences() {
  return browser(
    (key, path) => JSON.parse(localStorage.getItem(key) ?? "{}")[path],
    explorerKey,
    join(work, "Drill.pgn"),
  );
}


async function seedLineFixture() {
  await browser(async (scope, fixture) => {
    const db = await new Promise((resolve, reject) => {
      const request = indexedDB.open("chessora-line-practice");
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const dates = (row) => JSON.parse(JSON.stringify(row), (key, value) =>
      ["due", "last_review", "review", "nextDue"].includes(key) && typeof value === "string"
        ? new Date(value)
        : value,
    );
    try {
      await new Promise((resolve, reject) => {
        const tx = db.transaction(["cards", "reviews"], "readwrite");
        tx.oncomplete = resolve;
        tx.onabort = () => reject(tx.error);
        for (const row of fixture.cards) tx.objectStore("cards").put({ ...dates(row), scope });
        for (const row of fixture.reviews) tx.objectStore("reviews").add({ ...dates(row), scope });
      });
    } finally { db.close(); }
  }, JSON.stringify([join(work, "Drill.pgn"), 0, "white"]), {
  "cards": [
    {
      "id": "[\"rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq -\",0,\"e2e4 d7d6 g1f3 g8f6 d2d3 e7e5 b1c3\"]",
      "entry": {
        "card": {
          "due": "2026-12-23T01:29:03.311Z",
          "stability": 4.1386,
          "difficulty": 5.1443,
          "elapsed_days": 0,
          "scheduled_days": 0,
          "reps": 1,
          "lapses": 0,
          "state": 1,
          "last_review": "2026-12-23T01:19:03.311Z"
        },
        "correct": 1,
        "incorrect": 0,
        "lastFailed": false
      }
    },
    {
      "id": "[\"rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq -\",0,\"e2e4 g8f6 g1f3 d7d6 d2d3 e7e5 b1c3\"]",
      "entry": {
        "card": {
          "due": "2026-12-20T01:29:03.309Z",
          "stability": 4.1386,
          "difficulty": 5.1443,
          "elapsed_days": 0,
          "scheduled_days": 0,
          "reps": 1,
          "lapses": 0,
          "state": 1,
          "last_review": "2026-12-20T01:19:03.309Z"
        },
        "correct": 1,
        "incorrect": 0,
        "lastFailed": false
      }
    }
  ],
  "reviews": [
    {
      "id": "[\"rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq -\",0,\"e2e4 g8f6 g1f3 d7d6 d2d3 e7e5 b1c3\"]",
      "moves": "e2e4 g8f6 g1f3 d7d6 d2d3 e7e5 b1c3",
      "nextDue": "2026-12-20T01:29:03.309Z",
      "mistakes": [],
      "completed": true,
      "assisted": false,
      "log": {
        "rating": 3,
        "state": 0,
        "due": "2026-12-20T01:19:03.309Z",
        "stability": 0,
        "difficulty": 0,
        "elapsed_days": 0,
        "last_elapsed_days": 0,
        "scheduled_days": 0,
        "review": "2026-12-20T01:19:03.309Z"
      }
    },
    {
      "id": "[\"rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq -\",0,\"e2e4 d7d6 g1f3 g8f6 d2d3 e7e5 b1c3\"]",
      "moves": "e2e4 d7d6 g1f3 g8f6 d2d3 e7e5 b1c3",
      "nextDue": "2026-12-23T01:29:03.311Z",
      "mistakes": [],
      "completed": true,
      "assisted": false,
      "log": {
        "rating": 3,
        "state": 0,
        "due": "2026-12-23T01:19:03.311Z",
        "stability": 0,
        "difficulty": 0,
        "elapsed_days": 0,
        "last_elapsed_days": 0,
        "scheduled_days": 0,
        "review": "2026-12-23T01:19:03.311Z"
      }
    }
  ]
});
}

async function verifyExplorerUpgrade({ explorer: previousExplorer, ...incoming }) {
  const button = (text) => clickButton("#topRight button", text);
  const stats = (needle) => awaitBrowser((text) => document.querySelector("#topRight").innerText.includes(text), needle, needle);
  const choose = (name) => clickButton("#topRight label", name);
  const merge = (enabled) => awaitBrowser((enabled) => {
    const input = [...document.querySelectorAll("label")].find((node) => node.textContent === "Merge transposed lines")?.control;
    if (!input) return false;
    if (input.checked !== enabled) input.click();
    return input.checked === enabled;
  }, "merge setting", enabled);
  const breadcrumb = () => browser(() => document.querySelector('[aria-label="Line training scope"]')?.textContent);
  assert.deepEqual(await readSettings(socket), stored);
  assert.deepEqual(await snapshotLines(), incoming);
  assert.deepEqual(await readExplorerPreferences(), previousExplorer);
  await openTrainingRepertoire("Drill");
  await stats("Start Practice");
  assert.equal(await browser(() => document.querySelector("#topRight").innerText.includes("Start Line Practice")), false);
  await choose("Lines");
  await stats("1 due · 0 unseen · 1 eligible");
  assert.equal(await browser(() => /\bStart Practice\b/.test(document.querySelector("#topRight").innerText)), false);
  await button("Line options");
  await merge(false);
  await stats("2 due · 0 unseen · 2 eligible");
  await button("Line options");
  await button("Choose branch");
  await setText('input[aria-label="Search repertoire"]', "Other study order");
  await clickSelector('[data-index]:has([data-explorer-row][aria-label$="1.e4 1...d6"]) button[aria-label^="Actions for"]');
  await clickButton('[role="menuitem"]', "Set Lines training scope");
  await stats("1 due · 0 unseen · 1 eligible");
  const selected = await breadcrumb();
  assert.match(selected, /Entire repertoire.+/);
  await restart();
  await openTrainingRepertoire("Drill");
  await choose("Lines");
  await stats("1 due · 0 unseen · 1 eligible");
  await awaitBrowser(
    (selected) => document.querySelector('[aria-label="Line training scope"]')?.textContent === selected,
    "the restored scope breadcrumb after the lazy panel loads",
    selected,
  );
  await clickButton('[aria-label="Line training scope"] button', "Entire repertoire");
  await stats("2 due · 0 unseen · 2 eligible");
  assert.deepEqual(await snapshotLines(), incoming);
  assert.deepEqual(await readExplorerPreferences(), previousExplorer);
  assert.deepEqual(await readSettings(socket), stored);
  console.log("Classic schedules, archived schedules, reviews, bookmarks and line schedules survived. Separate views, shared scope, deduplication and independent schedules passed, including after restart.");
}

function setMerge(enabled) {
  return awaitBrowser((enabled) => {
    const input = [...document.querySelectorAll("label")].find(
      (node) => node.textContent === "Merge transposed lines",
    )?.control;
    if (!input) return false;
    if (input.checked !== enabled) input.click();
    return input.checked === enabled;
  }, "merge setting", enabled);
}

function readLinePreferences() {
  return browser(() => localStorage.getItem("line-practice-settings-v1"));
}

async function verifyRefinement({ explorer: previousExplorer, preferences, ...incoming }) {
  assert.deepEqual(await snapshotLines(), incoming);
  assert.deepEqual(await readExplorerPreferences(), previousExplorer);
  assert.equal(await readLinePreferences(), preferences);
  assert.deepEqual(await readSettings(socket), stored);
  await openTrainingRepertoire("Drill");
  await clickButton("#topRight label", "Lines");
  await awaitBrowser(() => !/Resume session|Start new session|Unfinished session/.test(
    document.querySelector("#topRight")?.innerText ?? ""), "no unfinished-session controls");
  const cards = (await rawLineSnapshot()).cards;
  assert.equal(cards.some((row) => row.scope === "line-session-checkpoints-v1"), false);
  const durable = cards.find((row) => row.scope === "line-preferences-v1" && row.id === "settings");
  assert.deepEqual(durable?.value, JSON.parse(preferences));
  console.log("Removed the legacy checkpoint and preserved the durable marked-start preference.");
  await awaitBrowser(() => {
    const pane = document.querySelector("#topRight");
    return pane?.innerText.includes("Start Line Practice") && pane.innerText.includes("From marked position");
  }, "preserved independent lines");
  await clickButton("#topRight button[aria-expanded]", "Repertoire Explorer");
  await awaitBrowser(
    () => !!document.querySelector("#topRight [data-training-explorer] [data-pinned]"),
    "persisted bookmark in the compact Explorer",
  );
  await restart();
  assert.deepEqual(await snapshotLines(), incoming);
  assert.deepEqual(await readExplorerPreferences(), previousExplorer);
  assert.equal(await readLinePreferences(), preferences);
  assert.deepEqual(await readSettings(socket), stored);
  console.log("Preserved Classic and line schedules, archived schedules, review histories, bookmarks and preferences through upgrade and restart.");
}
