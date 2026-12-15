import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { createReadStream, readFileSync, statSync } from "node:fs";
import { createServer as proxyServer } from "node:http";
import { createServer as feedServer } from "node:https";
import { connect } from "node:net";
import { join } from "node:path";

const host = "github.com";
const releasePath = "/rgilbery1234-ai/en-croissant/releases/download/";
const feedPath = releasePath + "chessora-stable/latest.json";

export const powershell = (script) =>
  execFileSync("pwsh", ["-NoProfile", "-Command", script], {
    encoding: "utf8",
    timeout: 30_000,
  }).trim();

export async function stageStableFeed(folder, manifest, installer) {
  assert.equal(process.platform, "win32");
  assert.equal(process.env.GITHUB_ACTIONS, "true", "Use a disposable Windows runner.");
  const target = new URL(manifest.platforms["windows-x86_64"].url);
  assert.equal(target.hostname, host);
  assert.match(manifest.version, /^\d+\.\d+\.\d+$/);
  assert.equal(
    target.pathname,
    releasePath + `chessora-v${manifest.version}/Chessora_${manifest.version}_x64-setup.exe`,
  );
  const length = statSync(installer).size;
  assert.equal(length, manifest.platforms["windows-x86_64"].size);

  // Use a short-lived local TLS identity for these two requests in this runner.
  // The updater's separate, permanent signature verification still applies.
  const openssl = join(process.env.ProgramFiles, "Git", "usr", "bin", "openssl.exe");
  const run = (...args) => execFileSync(openssl, args, { cwd: folder, stdio: "ignore" });
  run(
    "req",
    "-x509",
    "-newkey",
    "rsa:2048",
    "-nodes",
    "-days",
    "2",
    "-subj",
    "/CN=Chessora disposable Windows updater test",
    "-addext",
    "basicConstraints=critical,CA:TRUE",
    "-addext",
    "keyUsage=critical,keyCertSign,cRLSign",
    "-out",
    "root.pem",
    "-keyout",
    "root.key",
  );
  run(
    "req",
    "-new",
    "-newkey",
    "rsa:2048",
    "-nodes",
    "-subj",
    "/CN=" + host,
    "-addext",
    "subjectAltName=DNS:" + host,
    "-addext",
    "extendedKeyUsage=serverAuth",
    "-out",
    "feed.csr",
    "-keyout",
    "feed.key",
  );
  run(
    "x509",
    "-req",
    "-in",
    "feed.csr",
    "-CA",
    "root.pem",
    "-CAkey",
    "root.key",
    "-CAcreateserial",
    "-days",
    "2",
    "-copy_extensions",
    "copy",
    "-out",
    "feed.pem",
  );

  run("x509", "-in", "root.pem", "-outform", "DER", "-out", "root.cer");
  const root = join(folder, "root.cer");
  const thumbprint = createHash("sha1").update(readFileSync(root)).digest("hex");
  // The current-user root store opens a consent dialog in unattended runs.
  // This machine store belongs to the disposable Actions VM.
  const certutil = (...args) =>
    execFileSync("certutil.exe", args, { encoding: "utf8", timeout: 30_000 });
  certutil("-f", "-addstore", "Root", root);
  const requests = { manifest: 0, installer: 0 };
  let active = false;
  const sockets = new Set();
  const feed = feedServer(
    {
      key: readFileSync(join(folder, "feed.key")),
      cert: readFileSync(join(folder, "feed.pem")),
    },
    (request, response) => {
      if (request.method !== "GET") {
        response.writeHead(405).end();
      } else if (request.url === feedPath) {
        requests.manifest++;
        response.writeHead(active ? 200 : 204, { "content-type": "application/json" });
        response.end(active ? JSON.stringify(manifest) : undefined);
      } else if (active && request.url === target.pathname) {
        requests.installer++;
        response.writeHead(200, {
          "content-type": "application/octet-stream",
          "content-length": length,
        });
        const stream = createReadStream(installer);
        response.on("close", () => stream.destroy());
        stream.pipe(response);
      } else {
        response.writeHead(404).end();
      }
    },
  );
  const proxy = proxyServer((_request, response) => response.writeHead(403).end());
  for (const server of [feed, proxy]) {
    server.on("connection", (socket) => {
      sockets.add(socket);
      socket.once("close", () => sockets.delete(socket));
    });
  }
  proxy.on("connect", (request, client, head) => {
    if (request.url !== host + ":443") {
      client.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
      return;
    }
    const upstream = connect(feed.address().port, "127.0.0.1", () => {
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length) upstream.write(head);
      client.pipe(upstream).pipe(client);
    });
    client.on("error", () => upstream.destroy());
    upstream.on("error", () => client.destroy());
    client.on("close", () => upstream.destroy());
    upstream.on("close", () => client.destroy());
  });
  function close() {
    for (const server of [proxy, feed]) server.close();
    for (const socket of sockets) socket.destroy();
    certutil("-delstore", "Root", thumbprint);
  }
  try {
    await once(feed.listen(0, "127.0.0.1"), "listening");
    await once(proxy.listen(0, "127.0.0.1"), "listening");
  } catch (error) {
    close();
    throw error;
  }
  const address = "http://127.0.0.1:" + proxy.address().port;
  return {
    env: {
      HTTPS_PROXY: address,
      HTTP_PROXY: address,
      NO_PROXY: "127.0.0.1,localhost,tauri.localhost,ipc.localhost",
    },
    requests,
    enable: () => {
      active = true;
    },
    close,
  };
}
