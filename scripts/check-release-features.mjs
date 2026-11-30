import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

const features = JSON.parse(
  readFileSync(new URL("../config/release-features.json", import.meta.url), "utf8"),
);
const required = [
  "fullLineTrainer",
  "unifiedRepertoireAndMultiChapterTraining",
  "databaseDownloadAndCompatibility",
  "independentUpdater",
];
const missing = [];
for (const name of required) {
  const commit = features[name];
  if (commit == null) {
    missing.push(name);
    continue;
  }
  if (typeof commit !== "string" || !/^[a-f0-9]{40}$/.test(commit)) {
    throw new Error(`Invalid feature commit for ${name}.`);
  }
  execFileSync("git", ["merge-base", "--is-ancestor", commit, "HEAD"]);
}
if (missing.length) {
  const message = `Feature commits pending integration: ${missing.join(", ")}`;
  if (!process.argv.includes("--test-build")) throw new Error(message);
  console.warn(message);
} else {
  console.log("All required feature commits are ancestors of HEAD.");
}
