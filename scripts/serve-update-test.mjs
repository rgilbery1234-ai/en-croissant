import { createServer } from "node:http";
import { readFileSync } from "node:fs";

const manifest = JSON.parse(readFileSync(new URL("./latest.json", import.meta.url), "utf8"));
const platform = manifest.platforms["windows-x86_64"];
const asset = new URL(platform.url).pathname;
const installer = readFileSync(new URL(`.${asset}`, import.meta.url));
const mode = process.argv[2] ?? "valid";
if (!["valid", "invalid-signature", "corrupt", "interrupt"].includes(mode))
  throw new Error("Unknown test mode.");
if (mode === "invalid-signature") platform.signature = "invalid";
if (mode === "corrupt") installer[installer.length - 1] ^= 1;
createServer((request, response) => {
  if (request.url === "/latest.json") {
    response.setHeader("Content-Type", "application/json");
    response.end(JSON.stringify(manifest));
  } else if (request.url === asset) {
    response.writeHead(200, {
      "Content-Length": installer.length,
      "Content-Type": "application/octet-stream",
    });
    if (mode === "interrupt") {
      response.write(installer.subarray(0, 65536), () => response.destroy());
    } else {
      response.end(installer);
    }
  } else {
    response.writeHead(404).end();
  }
}).listen(41777, "127.0.0.1", () => console.log(`Chessora isolated update test running (${mode})`));
