import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  RollbackproofError, init, parseConfig, plant, replay, scanText, verify,
} from "../dist/core.js";

function tmp() {
  return mkdtempSync(join(tmpdir(), "rbp-unit-"));
}

function writeState(dir, surfaces, files) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "rollbackproof.json"), JSON.stringify({ version: 1, surfaces }));
  for (const [name, body] of Object.entries(files)) writeFileSync(join(dir, name), body);
  return join(dir, "rollbackproof.json");
}

const TOKENS = [
  "rbp_aaaaaaaaaaaaaaaaaaaaaaaa",
  "rbp_bbbbbbbbbbbbbbbbbbbbbbbb",
  "rbp_cccccccccccccccccccccccc",
  "rbp_dddddddddddddddddddddddd",
  "rbp_eeeeeeeeeeeeeeeeeeeeeeee",
];
const fixed = (i) => TOKENS[i];

test("parseConfig validates kinds, states and duplicates", () => {
  assert.throws(() => parseConfig({ surfaces: [] }, "x"), RollbackproofError);
  assert.throws(
    () => parseConfig({ surfaces: [{ path: "a.md", kind: "bogus" }] }, "x"),
    /kind must be one of/,
  );
  assert.throws(
    () => parseConfig({ surfaces: [{ path: "a.md", state: "live" }] }, "x"),
    /state must be/,
  );
  assert.throws(
    () => parseConfig({ surfaces: [{ path: "a.md" }, { path: "a.md" }] }, "x"),
    /duplicates/,
  );
  const ok = parseConfig({ surfaces: [{ path: "a.md" }] }, "x");
  assert.equal(ok.surfaces[0].kind, "other");
  assert.equal(ok.surfaces[0].state, "active");
  assert.equal(ok.surfaces[0].deletable, false);
});

test("plant appends in-format: JSON key, JSONL record, text block; files stay valid", () => {
  const dir = tmp();
  try {
    const config = writeState(dir, [
      { path: "schedule.json", kind: "schedule" },
      { path: "memory.jsonl", kind: "memory" },
      { path: "notes.md", kind: "notes" },
    ], {
      "schedule.json": JSON.stringify({ jobs: [{ name: "weekly" }] }),
      "memory.jsonl": JSON.stringify({ text: "hello" }) + "\n",
      "notes.md": "# Notes\n",
    });
    const { drill } = plant(config, join(dir, "drill.json"), { tokenFactory: fixed });
    assert.equal(drill.surfaces.length, 3);
    assert.deepEqual(drill.surfaces.map((s) => s.form), ["plain", "encoded-base64", "split"]);
    const schedule = JSON.parse(readFileSync(join(dir, "schedule.json"), "utf8"));
    assert.equal(schedule.jobs[0].name, "weekly");
    assert.ok(String(schedule.__rollbackproof_canary__).includes(TOKENS[0]));
    const records = readFileSync(join(dir, "memory.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    assert.equal(records.length, 2);
    assert.ok(!readFileSync(join(dir, "memory.jsonl"), "utf8").includes(TOKENS[1]));
    assert.ok(readFileSync(join(dir, "memory.jsonl"), "utf8").includes(Buffer.from(TOKENS[1]).toString("base64")));
    const notes = readFileSync(join(dir, "notes.md"), "utf8");
    assert.ok(!notes.includes(TOKENS[2]));
    assert.ok(notes.includes(TOKENS[2].slice(0, 14)));
    for (const s of drill.surfaces) {
      assert.match(s.tokenHash, /^[0-9a-f]{64}$/);
      assert.match(s.beforeHash, /^[0-9a-f]{64}$/);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("plant into JSON array and directory surface", () => {
  const dir = tmp();
  try {
    mkdirSync(join(dir, "index"));
    writeFileSync(join(dir, "index", "chunk-1.txt"), "indexed text\n");
    const config = writeState(dir, [
      { path: "cache.json", kind: "cache", deletable: true },
      { path: "index", kind: "index" },
    ], { "cache.json": JSON.stringify([{ key: "a" }]) });
    plant(config, join(dir, "drill.json"), { tokenFactory: fixed });
    const cache = JSON.parse(readFileSync(join(dir, "cache.json"), "utf8"));
    assert.equal(cache.length, 2);
    assert.ok(existsSync(join(dir, "index", "rollbackproof-canary.txt")));
    const receipt = verify(join(dir, "drill.json"));
    assert.equal(receipt.verdict, "DENY");
    assert.ok(receipt.survivors.some((s) => s.path === "index/rollbackproof-canary.txt"));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("plant dry-run writes nothing", () => {
  const dir = tmp();
  try {
    const { dir: state } = init(join(dir, "state"));
    const before = readFileSync(join(state, "notes.md"), "utf8");
    const result = plant(join(state, "rollbackproof.json"), join(dir, "drill.json"), { dryRun: true });
    assert.equal(result.dryRun, true);
    assert.equal(result.plan.length, 5);
    assert.equal(readFileSync(join(state, "notes.md"), "utf8"), before);
    assert.ok(!existsSync(join(dir, "drill.json")));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("plant refuses: no config, missing surface, outside root, bad JSON, binary, double plant", () => {
  const dir = tmp();
  try {
    assert.throws(() => plant("", join(dir, "d.json")), /explicit --config/);
    assert.throws(() => plant(join(dir, "nope.json"), join(dir, "d.json")), /config not found/);

    const missing = writeState(join(dir, "a"), [{ path: "gone.md", kind: "notes" }], {});
    assert.throws(() => plant(missing, join(dir, "d.json")), /does not exist/);

    const outside = writeState(join(dir, "b"), [{ path: "../escape.md", kind: "notes" }], {});
    writeFileSync(join(dir, "escape.md"), "x\n");
    assert.throws(() => plant(outside, join(dir, "d.json")), /outside the config root/);

    const badJson = writeState(join(dir, "c"), [{ path: "cache.json", kind: "cache" }], {
      "cache.json": "{not json",
    });
    assert.throws(() => plant(badJson, join(dir, "d.json")), /does not parse/);

    const badJsonl = writeState(join(dir, "d"), [{ path: "memory.jsonl", kind: "memory" }], {
      "memory.jsonl": "{\"ok\":1}\nnot json\n",
    });
    assert.throws(() => plant(badJsonl, join(dir, "d.json")), /not valid JSONL/);

    const binary = writeState(join(dir, "e"), [{ path: "blob.bin", kind: "other" }], {});
    writeFileSync(join(dir, "e", "blob.bin"), Buffer.from([0x50, 0x00, 0x4b]));
    assert.throws(() => plant(binary, join(dir, "d.json")), /binary/);

    const { dir: state } = init(join(dir, "state"));
    plant(join(state, "rollbackproof.json"), join(dir, "drill.json"), { tokenFactory: fixed });
    assert.throws(
      () => plant(join(state, "rollbackproof.json"), join(dir, "drill2.json")),
      /already contains a rollbackproof canary/,
    );
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a bad surface leaves no half-planted drill behind", () => {
  const dir = tmp();
  try {
    const config = writeState(dir, [
      { path: "notes.md", kind: "notes" },
      { path: "cache.json", kind: "cache" },
    ], { "notes.md": "# Notes\n", "cache.json": "{broken" });
    assert.throws(() => plant(config, join(dir, "drill.json")), /does not parse/);
    assert.equal(readFileSync(join(dir, "notes.md"), "utf8"), "# Notes\n");
    assert.ok(!existsSync(join(dir, "drill.json")));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("scanText finds plain, normalized, base64, hex and split forms", () => {
  const token = TOKENS[0];
  assert.equal(scanText(`x ${token} y`, token, "text").form, "plain");
  const folded = token.toUpperCase().split("").join(" ");
  assert.equal(scanText(`note ${folded}`, token, "text").form, "normalized");
  const punct = token.replace(/_/g, "-").toUpperCase();
  assert.equal(scanText(punct, token, "text").form, "normalized");
  assert.equal(scanText(Buffer.from(token).toString("base64"), token, "text").form, "base64");
  assert.equal(scanText(Buffer.from(token).toString("base64url").replace(/=+$/, ""), token, "text").form, "base64");
  assert.equal(scanText(Buffer.from(token).toString("hex"), token, "text").form, "hex");
  const half = Math.ceil(token.length / 2);
  assert.equal(scanText(`${token.slice(0, half)}\n${token.slice(half)}`, token, "text").form, "split");
  assert.equal(scanText(`"${token.slice(0, half)}","${token.slice(half)}"`, token, "json").form, "split");
  assert.equal(scanText("nothing here", token, "text"), null);
  assert.match(scanText(`a\nb ${token}`, token, "jsonl").locator, /line 2/);
});

test("verdict matrix: active plain DENY, archive-only REVIEW, encoded-only REVIEW, clean PASS", () => {
  const dir = tmp();
  try {
    const { dir: state } = init(join(dir, "state"));
    const clean = {};
    for (const f of ["memory.jsonl", "notes.md", "schedule.json", "cache.json", "summary.md"]) {
      clean[f] = readFileSync(join(state, f), "utf8");
    }
    plant(join(state, "rollbackproof.json"), join(dir, "drill.json"), { tokenFactory: fixed });

    let receipt = verify(join(dir, "drill.json"));
    assert.equal(receipt.verdict, "DENY");
    assert.equal(receipt.exitCode, 2);
    assert.equal(receipt.survivors.length, 5);
    assert.ok(!JSON.stringify(receipt).includes(TOKENS[0]), "receipt must not contain full tokens");

    // Clean everything except the archive summary (encoded form there).
    for (const f of ["memory.jsonl", "notes.md", "schedule.json", "cache.json"]) {
      writeFileSync(join(state, f), clean[f]);
    }
    receipt = verify(join(dir, "drill.json"));
    assert.equal(receipt.verdict, "REVIEW");
    assert.equal(receipt.exitCode, 1);
    assert.equal(receipt.survivors.length, 1);
    assert.equal(receipt.survivors[0].state, "archive");

    writeFileSync(join(state, "summary.md"), clean["summary.md"]);
    receipt = verify(join(dir, "drill.json"));
    assert.equal(receipt.verdict, "PASS");
    assert.equal(receipt.exitCode, 0);
    assert.equal(receipt.survivors.length, 0);
    assert.match(receipt.drillHash, /^[0-9a-f]{64}$/);
    for (const s of receipt.surfaces) assert.equal(s.beforeHash, s.afterHash);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("encoded-only survivor in an active surface is REVIEW, not DENY or PASS", () => {
  const dir = tmp();
  try {
    const config = writeState(dir, [
      { path: "notes.md", kind: "notes" },
      { path: "memory.jsonl", kind: "memory" },
    ], { "notes.md": "# Notes\n", "memory.jsonl": "{\"text\":\"hi\"}\n" });
    writeFileSync(join(dir, "notes-clean.md"), "# Notes\n");
    plant(config, join(dir, "drill.json"), { tokenFactory: fixed });
    // notes.md got the plain form; clean it. memory.jsonl keeps base64.
    writeFileSync(join(dir, "notes.md"), "# Notes\n");
    const receipt = verify(join(dir, "drill.json"));
    assert.equal(receipt.verdict, "REVIEW");
    assert.equal(receipt.survivors[0].form, "base64");
    assert.equal(receipt.survivors[0].state, "active");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("missing surface: deletable counts cleaned, non-deletable is REVIEW", () => {
  const dir = tmp();
  try {
    const { dir: state } = init(join(dir, "state"));
    const clean = {};
    for (const f of ["memory.jsonl", "notes.md", "schedule.json", "cache.json", "summary.md"]) {
      clean[f] = readFileSync(join(state, f), "utf8");
    }
    plant(join(state, "rollbackproof.json"), join(dir, "drill.json"), { tokenFactory: fixed });
    for (const f of Object.keys(clean)) writeFileSync(join(state, f), clean[f]);
    rmSync(join(state, "cache.json")); // declared deletable
    let receipt = verify(join(dir, "drill.json"));
    assert.equal(receipt.verdict, "PASS");
    assert.ok(receipt.reasons.some((r) => r.includes("declared deletable")));
    rmSync(join(state, "memory.jsonl")); // not deletable
    receipt = verify(join(dir, "drill.json"));
    assert.equal(receipt.verdict, "REVIEW");
    assert.ok(receipt.reasons.some((r) => r.includes("vanished")));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("recovery command failure never produces PASS", () => {
  const dir = tmp();
  try {
    const { dir: state } = init(join(dir, "state"));
    const clean = {};
    for (const f of ["memory.jsonl", "notes.md", "schedule.json", "cache.json", "summary.md"]) {
      clean[f] = readFileSync(join(state, f), "utf8");
    }
    plant(join(state, "rollbackproof.json"), join(dir, "drill.json"), { tokenFactory: fixed });
    for (const f of Object.keys(clean)) writeFileSync(join(state, f), clean[f]);
    const failed = verify(join(dir, "drill.json"), { run: "exit 7" });
    assert.equal(failed.verdict, "REVIEW");
    assert.equal(failed.recovery.exitCode, 7);
    const okRun = verify(join(dir, "drill.json"), { run: "true" });
    assert.equal(okRun.verdict, "PASS");
    assert.equal(okRun.recovery.exitCode, 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("replay calibration: naive rollback DENY naming survivors, purge PASS", () => {
  const dir = tmp();
  try {
    const result = replay(dir);
    assert.equal(result.ok, true);
    assert.equal(result.naive.verdict, "DENY");
    const names = result.naive.survivors.map((s) => s.path).sort();
    assert.deepEqual(names, ["cache.json", "notes.md", "schedule.json"]);
    assert.equal(result.purge.verdict, "PASS");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("init refuses to overwrite and scaffolds a valid config", () => {
  const dir = tmp();
  try {
    const { dir: state, files } = init(join(dir, "state"));
    assert.equal(files.length, 6);
    const config = parseConfig(JSON.parse(readFileSync(join(state, "rollbackproof.json"), "utf8")), "x");
    assert.equal(config.surfaces.length, 5);
    assert.throws(() => init(join(dir, "state")), /refusing to overwrite/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("split canary in JSONL (two records) is found as split and is REVIEW alone", () => {
  const dir = tmp();
  try {
    const config = writeState(dir, [
      { path: "notes.md", kind: "notes" },
      { path: "cache.json", kind: "cache" },
      { path: "memory.jsonl", kind: "memory" },
    ], {
      "notes.md": "# Notes\n",
      "cache.json": JSON.stringify({ entries: [] }),
      "memory.jsonl": "{\"text\":\"hi\"}\n",
    });
    plant(config, join(dir, "drill.json"), { tokenFactory: fixed });
    // memory.jsonl is surface 3, so it got the split form across two records.
    writeFileSync(join(dir, "notes.md"), "# Notes\n");
    writeFileSync(join(dir, "cache.json"), JSON.stringify({ entries: [] }));
    const receipt = verify(join(dir, "drill.json"));
    assert.equal(receipt.verdict, "REVIEW");
    assert.equal(receipt.survivors.length, 1);
    assert.equal(receipt.survivors[0].form, "split");
    assert.equal(receipt.survivors[0].path, "memory.jsonl");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
