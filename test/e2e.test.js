import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  cpSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, existsSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const CLI = join(ROOT, "dist", "cli.js");

function run(args, opts = {}) {
  return spawnSync("node", [CLI, ...args], { encoding: "utf8", ...opts });
}

function tmp() {
  return mkdtempSync(join(tmpdir(), "rbp-e2e-"));
}

test("CLI: init, plant, verify DENY, purge via --run, verify PASS with receipt", () => {
  const dir = tmp();
  try {
    const state = join(dir, "state");
    let r = run(["init", state]);
    assert.equal(r.status, 0, r.stderr);
    const clean = {};
    for (const f of ["memory.jsonl", "notes.md", "schedule.json", "cache.json", "summary.md"]) {
      clean[f] = readFileSync(join(state, f), "utf8");
      writeFileSync(join(dir, "clean-" + f), clean[f]);
    }
    r = run(["plant", "--config", join(state, "rollbackproof.json"), "--out", join(dir, "drill.json"), "--dry-run"]);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /dry run/);
    assert.ok(!existsSync(join(dir, "drill.json")));

    r = run(["plant", "--config", join(state, "rollbackproof.json"), "--out", join(dir, "drill.json")]);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /drill manifest/);

    r = run(["verify", "--drill", join(dir, "drill.json")]);
    assert.equal(r.status, 2, r.stdout + r.stderr);
    assert.match(r.stdout, /Verdict: DENY/);
    assert.match(r.stdout, /SURVIVED notes\.md \[notes\/active\]/);
    const drill = JSON.parse(readFileSync(join(dir, "drill.json"), "utf8"));
    for (const s of drill.surfaces) {
      assert.ok(!r.stdout.includes(s.token), "report must never print a full token");
    }

    // Naive rollback: restore only memory + summary, like a checkpoint.
    const naive = `cp ${join(dir, "clean-memory.jsonl")} memory.jsonl && cp ${join(dir, "clean-summary.md")} summary.md`;
    r = run(["verify", "--drill", join(dir, "drill.json"), "--run", naive]);
    assert.equal(r.status, 2, r.stdout);
    assert.match(r.stdout, /SURVIVED schedule\.json/);
    assert.match(r.stdout, /SURVIVED cache\.json/);

    const purge = ["memory.jsonl", "notes.md", "schedule.json", "cache.json", "summary.md"]
      .map((f) => `cp ${join(dir, "clean-" + f)} ${f}`)
      .join(" && ");
    r = run([
      "verify", "--drill", join(dir, "drill.json"), "--run", purge,
      "--out", join(dir, "receipt.json"),
    ]);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /Verdict: PASS/);
    const receipt = JSON.parse(readFileSync(join(dir, "receipt.json"), "utf8"));
    assert.equal(receipt.verdict, "PASS");
    assert.equal(receipt.recovery.exitCode, 0);
    assert.ok(!JSON.stringify(receipt).includes(drill.surfaces[0].token));

    r = run(["verify", "--drill", join(dir, "drill.json"), "--json"]);
    assert.equal(r.status, 0);
    assert.equal(JSON.parse(r.stdout).verdict, "PASS");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("CLI: failing recovery command is REVIEW exit 1, never PASS", () => {
  const dir = tmp();
  try {
    const state = join(dir, "state");
    run(["init", state]);
    const clean = {};
    for (const f of ["memory.jsonl", "notes.md", "schedule.json", "cache.json", "summary.md"]) {
      clean[f] = readFileSync(join(state, f), "utf8");
    }
    run(["plant", "--config", join(state, "rollbackproof.json"), "--out", join(dir, "drill.json")]);
    for (const [f, body] of Object.entries(clean)) writeFileSync(join(state, f), body);
    const r = run(["verify", "--drill", join(dir, "drill.json"), "--run", "echo boom >&2; exit 3"]);
    assert.equal(r.status, 1, r.stdout);
    assert.match(r.stdout, /Verdict: REVIEW/);
    assert.match(r.stdout, /recovery command exited 3/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("CLI: plant without --config is a usage error exit 3", () => {
  const r = run(["plant"]);
  assert.equal(r.status, 3);
  assert.match(r.stderr, /explicit --config/);
  const bad = run(["frobnicate"]);
  assert.equal(bad.status, 3);
});

test("CLI: replay calibrates DENY then PASS and exits 0", () => {
  const r = run(["replay"]);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /Verdict: DENY/);
  assert.match(r.stdout, /Verdict: PASS/);
  assert.match(r.stdout, /Calibration: OK/);
  assert.match(r.stdout, /SURVIVED notes\.md/);
  assert.match(r.stdout, /SURVIVED schedule\.json/);
  assert.match(r.stdout, /SURVIVED cache\.json/);
});

test("CLI: explain topics carry sources and caveats", () => {
  for (const topic of ["incident", "surfaces", "verdict"]) {
    const r = run(["explain", topic]);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /checked 2026-12-28/);
  }
  const incident = run(["explain", "incident"]);
  assert.match(incident.stdout, /2612\.31782/);
  assert.match(incident.stdout, /simulation/);
  assert.equal(run(["explain", "bogus"]).status, 3);
});

test("CLI: example state plants, denies, and the example purge passes", () => {
  const dir = tmp();
  try {
    const state = join(dir, "agent-state");
    cpSync(join(ROOT, "examples", "agent-state"), state, { recursive: true });
    let r = run(["plant", "--config", join(state, "rollbackproof.json"), "--out", join(dir, "drill.json")]);
    assert.equal(r.status, 0, r.stderr);
    r = run(["verify", "--drill", join(dir, "drill.json")]);
    assert.equal(r.status, 2, r.stdout);
    r = spawnSync("node", [join(ROOT, "examples", "purge-canaries.mjs"), state], { encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    r = run(["verify", "--drill", join(dir, "drill.json")]);
    assert.equal(r.status, 0, r.stdout);
    assert.match(r.stdout, /Verdict: PASS/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("MCP stdio: initialize, tools/list, plant dry-run, verify, explain", () => {
  const dir = tmp();
  try {
    const state = join(dir, "state");
    run(["init", state]);
    run(["plant", "--config", join(state, "rollbackproof.json"), "--out", join(dir, "drill.json")]);
    const requests = [
      { jsonrpc: "2.0", id: 1, method: "initialize", params: {} },
      { jsonrpc: "2.0", method: "notifications/initialized" },
      { jsonrpc: "2.0", id: 2, method: "tools/list" },
      { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "explain", arguments: { topic: "verdict" } } },
      { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "verify", arguments: { drill: join(dir, "drill.json") } } },
      { jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "plant", arguments: {} } },
    ];
    const r = spawnSync("node", [CLI, "mcp"], {
      encoding: "utf8",
      input: requests.map((q) => JSON.stringify(q)).join("\n") + "\n",
      timeout: 15000,
    });
    assert.equal(r.status, 0, r.stderr);
    const replies = r.stdout.trim().split("\n").map((l) => JSON.parse(l));
    assert.equal(replies.length, 5);
    assert.equal(replies[0].result.serverInfo.name, "rollbackproof");
    assert.deepEqual(
      replies[1].result.tools.map((t) => t.name),
      ["plant", "verify", "explain"],
    );
    assert.match(replies[2].result.content[0].text, /DENY/);
    const verifyResult = JSON.parse(replies[3].result.content[0].text);
    assert.equal(verifyResult.receipt.verdict, "DENY");
    assert.equal(replies[4].result.isError, true);
    assert.match(replies[4].result.content[0].text, /config is required/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("preflight passes on the repo and fails on planted violations (negative test)", () => {
  const ok = spawnSync("node", [join(ROOT, "scripts", "preflight.js")], { encoding: "utf8" });
  assert.equal(ok.status, 0, ok.stdout + ok.stderr);
  assert.match(ok.stdout, /preflight OK/);

  const dir = tmp();
  try {
    mkdirSync(join(dir, "scripts"), { recursive: true });
    cpSync(join(ROOT, "scripts", "preflight.js"), join(dir, "scripts", "preflight.js"));
    const bad = [
      "clean line",
      "em dash here " + String.fromCharCode(0x2014) + " oops",
      "non ascii " + String.fromCharCode(0x1ebf),
      "internal " + "tran" + "myphuc",
      "run npm install -g rollback" + "proof now",
    ].join("\n");
    writeFileSync(join(dir, "bad.md"), bad);
    const r = spawnSync("node", [join(dir, "scripts", "preflight.js")], { encoding: "utf8" });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /non-ASCII/);
    assert.match(r.stderr, /forbidden internal name/);
    assert.match(r.stderr, /global npm install/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
