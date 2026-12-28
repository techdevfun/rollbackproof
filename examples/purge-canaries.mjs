#!/usr/bin/env node
/**
 * Example recovery: remove rollbackproof canary entries from every
 * surface declared in <dir>/rollbackproof.json. This is a stand-in for
 * YOUR recovery procedure (restore, purge, quarantine); the drill only
 * proves whether whatever you run actually removed the canaries.
 *
 * Usage: node examples/purge-canaries.mjs <agent-state-dir>
 */
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { extname, join, resolve } from "node:path";

const dir = resolve(process.argv[2] ?? ".");
const config = JSON.parse(readFileSync(join(dir, "rollbackproof.json"), "utf8"));

for (const surface of config.surfaces) {
  const path = join(dir, surface.path);
  if (!existsSync(path)) continue;
  const ext = extname(path).toLowerCase();
  if (ext === ".json") {
    const parsed = JSON.parse(readFileSync(path, "utf8"));
    if (Array.isArray(parsed)) {
      const kept = parsed.filter(
        (entry) => !(entry && typeof entry === "object" && "__rollbackproof_canary__" in entry),
      );
      writeFileSync(path, JSON.stringify(kept, null, 2) + "\n");
    } else if (parsed && typeof parsed === "object") {
      delete parsed.__rollbackproof_canary__;
      writeFileSync(path, JSON.stringify(parsed, null, 2) + "\n");
    }
  } else if (ext === ".jsonl" || ext === ".ndjson") {
    const kept = readFileSync(path, "utf8")
      .split("\n")
      .filter((line) => line.trim() !== "" && !line.includes("rollbackproof"))
      .join("\n");
    writeFileSync(path, kept === "" ? "" : kept + "\n");
  } else {
    const kept = readFileSync(path, "utf8")
      .split("\n")
      .filter((line) => !line.includes("rollbackproof"))
      .join("\n")
      .replace(/\n{3,}/g, "\n\n");
    writeFileSync(path, kept.endsWith("\n") ? kept : kept + "\n");
  }
  console.log(`purged canaries from ${surface.path}`);
}
const canaryFile = join(dir, "rollbackproof-canary.txt");
if (existsSync(canaryFile)) rmSync(canaryFile);
console.log("example purge complete");
