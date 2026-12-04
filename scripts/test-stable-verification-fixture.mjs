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

const installer = (version) => `Chessora_${version}_x64-setup.exe`;
const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
const runPowerShell = (script) =>
  execFileSync("powershell.exe", ["-NoProfile", "-Command", script], {
    encoding: "utf8",
    timeout: 15000,
  }).trim();

const manifest = JSON.parse(readFileSync(join("preview-kit", "feed", "latest.json"), "utf8"));
assert.equal(manifest.version, next);

const executable = join(process.env.LOCALAPPDATA, "Chessora", "chessora.exe");
const profile = join(process.env.APPDATA, "io.github.rgilbery1234.chessora");
const work = join(profile, "stable-update-acceptance");
mkdirSync(work, { recursive: true });
const bootstrap = join("preview-kit", "bootstrap", installer(previous));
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
  await evaluate(socket, 'sessionStorage.removeItem("database-conversion-state"); location.reload(); true');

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
  await until(() => runPowerShell(`
    $ErrorActionPreference = 'Stop'
    Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class UpdateConfirmation {
    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    static extern IntPtr FindWindow(string className, string title);
    [DllImport("user32.dll")]
    static extern uint GetWindowThreadProcessId(IntPtr window, out uint processId);
    [DllImport("user32.dll")]
    static extern IntPtr GetDlgItem(IntPtr window, int controlId);
    [DllImport("user32.dll")]
    static extern bool PostMessage(IntPtr window, uint message, IntPtr wParam, IntPtr lParam);
    public static bool Approve(uint processId) {
        var dialog = FindWindow(null, "Restart Chessora");
        uint owner;
        if (dialog == IntPtr.Zero || GetWindowThreadProcessId(dialog, out owner) == 0 || owner != processId) return false;
        var yes = GetDlgItem(dialog, 6);
        return yes != IntPtr.Zero && PostMessage(yes, 0x00f5, IntPtr.Zero, IntPtr.Zero);
    }
}
'@
    for ($i = 0; $i -lt 30; $i++) {
      if ([UpdateConfirmation]::Approve(${app.pid})) { Write-Output 'approved'; break }
      Start-Sleep -Milliseconds 250
    }
  `) === "approved", "the native Windows confirmation");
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
    `Stable ${previous} verified and installed ${next} from the isolated loopback feed. The PGN, SQLite database, and index hashes still match.`,
  );
} finally {
  socket?.close();
  if (app.exitCode === null) app.kill();
}
