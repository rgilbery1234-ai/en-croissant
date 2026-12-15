import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { powershell, stageStableFeed } from "./stable-candidate-feed-windows.mjs";
import { connect, evaluate, invoke, until } from "./windows-webview.mjs";

assert.equal(process.platform, "win32");
assert.equal(process.env.GITHUB_ACTIONS, "true", "Use a disposable Windows runner.");
const [mode, baseline = "baseline.exe", signed = "signed"] = process.argv.slice(2);
assert.ok(mode === "draft" || mode === "public");
const previous = "0.16.5";
const next = "0.16.6";
const downloads = "https://github.com/rgilbery1234-ai/en-croissant/releases/download";
const name = `Chessora_${next}_x64-setup.exe`;
const profile = join(process.env.APPDATA, "io.github.rgilbery1234.chessora");
const executable = join(process.env.LOCALAPPDATA, "Chessora", "chessora.exe");
const work = join(process.env.RUNNER_TEMP, `Chessora ${next} ${mode} verification`);
const output = resolve("stable-verification");
for (const dir of [work, output]) mkdirSync(dir, { recursive: true });

const report = { from: previous, to: next, mode };
const save = () => writeFileSync(join(output, "results.json"), JSON.stringify(report, null, 2));
const digest = (file) => createHash("sha256").update(readFileSync(file)).digest("hex");
const browser = (socket, fn, ...args) => evaluate(socket, `(${fn})(...${JSON.stringify(args)})`);
const readJson = (file) => JSON.parse(readFileSync(file, "utf8"));
const readKey = (socket, key) =>
  browser(socket, (key) => JSON.parse(localStorage.getItem(key)), key);
let port = 41880;

async function withApp(version, phase, feed, test) {
  const ready = join(work, phase + ".ready");
  const stop = join(work, phase + ".stop");
  const samples = join(output, phase + "-memory.csv");
  const debug = `http://127.0.0.1:${++port}/json/list`;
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
      stdio: "inherit",
      env: {
        ...process.env,
        ...feed?.env,
        CHESSORA_PROFILE_SEARCH: "1",
        WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${port} --remote-debugging-address=127.0.0.1`,
      },
    },
  );
  const finished = once(wrapper, "exit");
  let socket;
  try {
    const hardware = await until(() => readJson(ready), phase + " memory job");
    assert.equal(hardware.cap, 8 * 1024 ** 3);
    report.hardware ??= hardware;
    const target = await until(async () => {
      const pages = await (await fetch(debug)).json();
      return pages.find((item) => item.type === "page" && item.webSocketDebuggerUrl);
    }, phase + " WebView");
    socket = await connect(target.webSocketDebuggerUrl);
    await until(
      () => evaluate(socket, "Boolean(window.__TAURI_INTERNALS__?.invoke)"),
      "native IPC",
    );
    assert.equal(await invoke(socket, "plugin:app|version", {}), version);
    await test(socket, hardware);
  } catch (error) {
    if (socket?.readyState === WebSocket.OPEN) {
      const state = await evaluate(socket, "document.body.innerText.slice(0, 2500)").catch(
        () => "",
      );
      writeFileSync(join(output, phase + "-failure.txt"), error.stack + "\n" + state);
    }
    throw error;
  } finally {
    socket?.close();
    powershell(
      "Get-Process chessora -ErrorAction SilentlyContinue | ForEach-Object { [void]$_.CloseMainWindow() }",
    );
    try {
      await until(
        () => !powershell("(Get-Process chessora -ErrorAction SilentlyContinue).Id"),
        "Chessora's normal exit",
      );
      await until(
        () => Number(readFileSync(samples, "utf8").trim().split("\n").at(-1)?.split(",")[1]) === 0,
        "WebView processes to exit",
      );
    } finally {
      writeFileSync(stop, "");
      assert.equal((await finished)[0], 0);
      save();
    }
  }
}

async function click(socket, selector, label, prefix = false) {
  await until(
    () =>
      browser(
        socket,
        (selector, label, prefix) => {
          const item = [...document.querySelectorAll(selector)].find((item) => {
            const content = item.textContent.trim();
            return (
              item.getClientRects().length &&
              !item.disabled &&
              (!label || (prefix ? content.startsWith(label) : content === label))
            );
          });
          if (!item) return false;
          item.click();
          return true;
        },
        selector,
        label ?? null,
        prefix,
      ),
    label ?? selector,
  );
}
const waitText = (socket, label) =>
  until(() => browser(socket, (label) => document.body.innerText.includes(label), label), label);
const install = (file) => execFileSync(resolve(file), ["/S"], { timeout: 180_000 });
const get = async (url) => {
  const response = await fetch(url, { signal: AbortSignal.timeout(30_000) });
  if (!response.ok) throw new Error(`Public release request failed (HTTP ${response.status})`);
  return response.json();
};

async function approveRestart(socket, acceptedAction) {
  await browser(
    socket,
    (acceptedAction) => {
      window.releaseConfirmationCount = 0;
      const nativeFetch = window.fetch;
      window.fetch = function (input, options) {
        const url = new URL(input instanceof Request ? input.url : input, location.href);
        const ipc = url.protocol === "ipc:" || url.hostname === "ipc.localhost";
        if (ipc && decodeURIComponent(url.pathname) === "/plugin:dialog|ask") {
          const args = JSON.parse(options.body);
          if (
            args.title === "Restart Chessora" &&
            args.message === "Install the verified Chessora update and restart now?"
          ) {
            return Promise.resolve(
              new Response(JSON.stringify(++window.releaseConfirmationCount === acceptedAction), {
                headers: { "Tauri-Response": "ok", "Content-Type": "application/json" },
              }),
            );
          }
        }
        return nativeFetch.call(this, input, options);
      };
      return true;
    },
    acceptedAction,
  );
}

async function upgrade(socket, hardware, manifest, testDecline) {
  await waitText(socket, "Latest available version: " + next);
  await waitText(socket, manifest.notes.trim().split(/\r?\n/)[0]);
  await click(socket, '[role="dialog"] button', "Download and install");
  await waitText(socket, "Download verified. Chessora is ready to install the update.");
  assert.equal(await invoke(socket, "plugin:app|version", {}), previous);
  // Drive the response to the native confirmation in this test profile.
  // The updater still checks, downloads, verifies, installs and restarts itself.
  await approveRestart(socket, testDecline ? 2 : 1);
  if (testDecline) {
    await click(socket, '[role="dialog"] button', "Install and restart");
    await until(
      () => evaluate(socket, "window.releaseConfirmationCount === 1"),
      "restart declined",
    );
    assert.equal(await invoke(socket, "plugin:app|version", {}), previous);
  }
  await click(socket, '[role="dialog"] button', "Install and restart");
  await until(
    () => {
      const version = powershell(
        "(Get-Item (Join-Path $env:LOCALAPPDATA 'Chessora/chessora.exe')).VersionInfo.ProductVersion",
      );
      return version === next || version === next + ".0";
    },
    "installed Windows executable v" + next,
    180_000,
  );
  await until(
    () =>
      powershell(
        "(Get-Process chessora -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 }).Id",
      )
        .split(/\s+/)
        .some((pid) => Number(pid) > 0 && Number(pid) !== hardware.pid),
    "a new Chessora window after automatic restart",
    180_000,
  );
  report.upgrade = {
    detectedAtStartup: true,
    verifiedDownload: true,
    automaticRestart: true,
    testedDecline: testDecline,
  };
  save();
  console.log(`Verified the ${mode} signed ${previous} → ${next} update and automatic restart.`);
}

assert.equal(digest(baseline), "6e2b0b986afe02407970a1019ee9428b3e66d2684134ce80e4e772eec67a9605");
install(baseline);

if (mode === "public") {
  const manifest = await get(downloads + "/chessora-stable/latest.json");
  assert.deepEqual(manifest, await get(`${downloads}/chessora-v${next}/latest.json`));
  assert.equal(manifest.version, next);
  assert.equal(manifest.platforms["windows-x86_64"].url, `${downloads}/chessora-v${next}/${name}`);
  report.publicManifest = true;
  await withApp(previous, "public-upgrade", null, (socket, hardware) =>
    upgrade(socket, hardware, manifest, false),
  );
} else {
  await verifyFixture();
}

async function verifyFixture() {
  const manifest = readJson(join(signed, "latest.json"));
  assert.equal(manifest.version, next);
  const installer = join(signed, name);
  const feed = await stageStableFeed(work, manifest, installer);
  const documents = join(profile, "Verified repertoires");
  mkdirSync(documents, { recursive: true });
  const pgn = join(documents, "Preserve repertoire.pgn");
  writeFileSync(pgn, '[Event "Preserve repertoire"]\n[Result "*"]\n\n1. e4! {Saved note} e5 *\n');
  const before = digest(pgn);
  const settings = {
    "document-dir": documents,
    "board-image": "wood.jpg",
    "piece-set": "merida",
    "chessora-update-preferences": { automatic: true, notify: true, download: false, skipped: "" },
  };
  try {
    await withApp(previous, "prepare", feed, async (socket) => {
      await until(() => feed.requests.manifest > 0, "v0.16.5 startup check");
      await browser(
        socket,
        (settings) => {
          for (const [key, value] of Object.entries(settings))
            localStorage.setItem(key, JSON.stringify(value));
        },
        settings,
      );
    });
    feed.enable();
    await withApp(previous, "candidate-upgrade", feed, (socket, hardware) =>
      upgrade(socket, hardware, manifest, true),
    );
    assert.ok(feed.requests.installer > 0);
  } finally {
    feed.close();
  }

  // Exercise detection only with a synthetic newer version on the isolated feed.
  // The upgrade above uses the actual signed v0.16.6 package.
  const synthetic = structuredClone(manifest);
  synthetic.version = "0.16.7";
  synthetic.platforms["windows-x86_64"].url =
    downloads + "/chessora-v0.16.7/Chessora_0.16.7_x64-setup.exe";
  const probe = await stageStableFeed(work, synthetic, installer);
  probe.enable();
  try {
    await withApp(next, "dialog", probe, async (socket) => {
      for (const [key, value] of Object.entries(settings)) {
        assert.deepEqual(await readKey(socket, key), value);
      }
      assert.equal(digest(pgn), before);
      await waitText(socket, "Latest available version: 0.16.7");
      await waitText(socket, synthetic.notes.trim().split(/\r?\n/)[0]);
      const dialogs = () => evaluate(socket, 'document.querySelectorAll("[role=dialog]").length');
      assert.equal(await dialogs(), 1);
      assert.equal(
        await evaluate(socket, 'document.body.innerText.includes("Download size:")'),
        false,
      );
      await click(socket, '[role="dialog"] button', "Remind me later");
      const requests = probe.requests.manifest;
      await evaluate(socket, 'location.assign("/settings"); true');
      await until(() => probe.requests.manifest > requests, "automatic check after navigation");
      await click(socket, '[role="tab"][id$=tab-updates]');
      await new Promise((resolve) => setTimeout(resolve, 1000));
      assert.equal(await dialogs(), 0);
      await click(socket, "button", "Check for updates now");
      await waitText(socket, "Latest available version: 0.16.7");
      assert.equal(await dialogs(), 1);
      assert.equal(probe.requests.installer, 0);
      report.dialog = { automaticOnce: true, manualReopen: true, releaseNotes: true };
      report.profilePreserved = true;
      console.log(
        "Confirmed one automatic dialog per session, manual reopening, and profile retention.",
      );
    });
  } finally {
    probe.close();
    save();
  }
}
