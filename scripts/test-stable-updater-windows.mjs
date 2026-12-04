import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { connect, evaluate, invoke, until } from "./windows-webview.mjs";

assert.equal(process.platform, "win32");
assert.equal(process.env.GITHUB_ACTIONS, "true", "Use a disposable Windows runner.");
const tag = /^chessora-verify-v(\d+\.\d+\.\d+)-to-v(\d+\.\d+\.\d+)$/.exec(
  process.env.GITHUB_REF_NAME ?? "",
);
assert.ok(tag, "Use a verification tag such as chessora-verify-v0.15.7-to-v0.15.8.");
const [, previous, next] = tag;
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

const manifest = await (await fetchAsset(`${repository}/chessora-stable/latest.json`)).json();
const versioned = await (await fetchAsset(`${release(next)}/latest.json`)).json();
assert.deepEqual(
  manifest,
  versioned,
  "The Stable pointer must match the tested versioned manifest.",
);
assert.equal(manifest.version, next);
const platform = manifest.platforms["windows-x86_64"];
assert.equal(platform.url, `${release(next)}/${installer(next)}`);
assert.ok(platform.signature && manifest.notes.trim());

const executable = join(process.env.LOCALAPPDATA, "Chessora", "chessora.exe");
const profile = join(process.env.APPDATA, "io.github.rgilbery1234.chessora");
const work = join(profile, "stable-update-acceptance");
mkdirSync(work, { recursive: true });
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

const app = spawn(executable, [], {
  env: {
    ...process.env,
    WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS:
      "--remote-debugging-port=41778 --remote-debugging-address=127.0.0.1",
  },
  stdio: "ignore",
});
const pgn = join(work, "repertoire.pgn");
const database = join(work, "reference.db3");
const index = join(work, "reference.ecsi");
let socket;
try {
  const target = await until(async () => {
    const tabs = await (await fetch("http://127.0.0.1:41778/json/list")).json();
    return tabs.find((tab) => tab.type === "page" && tab.webSocketDebuggerUrl);
  }, "the installed Stable WebView");
  socket = await connect(target.webSocketDebuggerUrl);
  await until(() => evaluate(socket, "Boolean(window.__TAURI_INTERNALS__?.invoke)"), "Tauri IPC");
  assert.equal(await invoke(socket, "plugin:app|version", {}), previous);
  const firstNote = manifest.notes.trim().split(/\r?\n/)[0];
  await until(
    () =>
      evaluate(
        socket,
        `document.body.innerText.includes(${JSON.stringify(`Latest available version: ${next}`)}) && document.body.innerText.includes(${JSON.stringify(firstNote)})`,
      ),
    "the automatic Stable notification and release notes",
  );

  writeFileSync(pgn, '[Event "Stable update data check"]\n[Result "*"]\n\n1. e4 e5 *\n');
  await invoke(socket, "install_reference_database", {
    id: "stable-update-acceptance",
    source: pgn,
    destination: database,
    title: "Reference",
    description: null,
    extraSources: null,
    remote: false,
  });
  const [moves] = await invoke(socket, "search_position", {
    file: database,
    tabId: "stable-update-acceptance",
    includeGames: false,
    query: {
      position: { type_: "exact", fen: "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1" },
    },
  });
  assert.ok(moves.some((move) => move.move === "e4"));
  const original = [pgn, database, index].map((file) => digest(readFileSync(file)));

  const click = (label) =>
    until(
      () =>
        evaluate(
          socket,
          `(() => {
    const button = [...document.querySelectorAll("button")].find(item => item.getClientRects().length && item.textContent.trim() === ${JSON.stringify(label)});
    if (!button || button.disabled) return false;
    button.click();
    return true;
  })()`,
        ),
      label,
    );
  await click("Download and install");
  await until(
    () => evaluate(socket, 'document.body.innerText.includes("Download verified.")'),
    "signature verification",
    180000,
  );
  assert.equal(await invoke(socket, "plugin:app|version", {}), previous);
  await click("Install and restart");
  await until(
    () =>
      runPowerShell(`
    Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
    $root = [System.Windows.Automation.AutomationElement]::RootElement
    $tree = [System.Windows.Automation.TreeScope]
    $name = [System.Windows.Automation.AutomationElement]::NameProperty
    $condition = [System.Windows.Automation.PropertyCondition]::new($name, 'Restart Chessora')
    $dialog = $root.FindFirst($tree::Children, $condition)
    if ($dialog -and $dialog.Current.ProcessId -eq ${app.pid}) {
      $type = [System.Windows.Automation.AutomationElement]::ControlTypeProperty
      $buttons = [System.Windows.Automation.PropertyCondition]::new($type, [System.Windows.Automation.ControlType]::Button)
      foreach ($button in $dialog.FindAll($tree::Descendants, $buttons)) {
        if ($button.Current.Name -match '^(&?Yes|OK)$') {
          $button.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern).Invoke()
          Write-Output 'approved'
          break
        }
      }
    }
  `) === "approved",
    "the native installation confirmation",
  );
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
  assert.deepEqual(
    [pgn, database, index].map((file) => digest(readFileSync(file))),
    original,
  );
  console.log(
    `Stable ${previous} verified and installed ${next} from GitHub Releases. The PGN, SQLite database, and index hashes still match.`,
  );
} finally {
  socket?.close();
  if (app.exitCode === null) app.kill();
}
