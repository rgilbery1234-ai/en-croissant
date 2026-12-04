import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { connect, evaluate, invoke, until } from "./windows-webview.mjs";

assert.equal(process.platform, "win32");
assert.equal(process.env.GITHUB_ACTIONS, "true");
const version = process.argv[2];
assert.match(version, /^\d+\.\d+\.\d+$/);
execFileSync(resolve("draft-assets", `Chessora_${version}_x64-setup.exe`), ["/S"], {
  timeout: 120000,
});
const executable = join(process.env.LOCALAPPDATA, "Chessora", "chessora.exe");
const file = join(process.env.RUNNER_TEMP, "Release verification.pgn");
const pgn = '[Event "Release verification"]\n[Result "*"]\n\n1. e4 e5 2. Nf3 Nc6 *\n';
writeFileSync(file, pgn);
const app = spawn(executable, [file], {
  env: {
    ...process.env,
    WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS:
      "--remote-debugging-port=41778 --remote-debugging-address=127.0.0.1",
  },
  stdio: "ignore",
});
let socket;
try {
  const target = await until(async () => {
    const tabs = await (await fetch("http://127.0.0.1:41778/json/list")).json();
    return tabs.find((tab) => tab.type === "page" && tab.webSocketDebuggerUrl);
  }, "the signed application's WebView");
  socket = await connect(target.webSocketDebuggerUrl);
  await until(() => evaluate(socket, "Boolean(window.__TAURI_INTERNALS__?.invoke)"), "Tauri IPC");
  assert.equal(await invoke(socket, "plugin:app|version", {}), version);
  await until(
    () => evaluate(socket, `(() => {
      const move = [...document.querySelectorAll("#bottomRight button")]
        .find(item => item.getClientRects().length && item.textContent.trim() === "e4");
      if (!move) return false;
      move.click();
      return true;
    })()`),
    "the existing moves panel",
  );
  await until(
    () => evaluate(socket, `[...document.querySelectorAll("#left cg-board piece.white.pawn")]
      .some(piece => piece.cgKey === "e4" && !piece.cgFading)`),
    "navigation on the installed board",
  );
  assert.equal(readFileSync(file, "utf8"), pgn);
  console.log(`Signed Chessora ${version} installed and opened a PGN in the original workspace.`);
} finally {
  socket?.close();
  if (app.exitCode === null) app.kill();
}
