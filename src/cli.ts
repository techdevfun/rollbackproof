#!/usr/bin/env node
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  RollbackproofError, formatReceipt, init, plant, replay, verify,
} from "./core.js";
import { EXPLAIN } from "./explain.js";
import { runMcp } from "./mcp.js";

const VERSION = "0.1.0";

const HELP = `rollbackproof ${VERSION} - prove your agent rollback actually removed the poison

Usage:
  rollbackproof plant --config rollbackproof.json --out drill.json [--dry-run]
  rollbackproof verify --drill drill.json [--run "<recovery cmd>"] [--timeout 120] [--json] [--out receipt.json]
  rollbackproof replay
  rollbackproof init [dir]
  rollbackproof explain [incident|surfaces|verdict]
  rollbackproof mcp

plant   Write one harmless unique canary per declared surface (plain /
        encoded-base64 / split forms) into a staging copy of agent state.
        Requires an explicit --config; refuses home/root/system paths and
        surfaces outside the config root. --dry-run prints the plan only.
verify  Scan declared surfaces for surviving canaries. With --run, execute
        your recovery command first (cwd = config root, timeout, exit code
        reported; a failed recovery is never a PASS).
        Exit codes: 0 PASS, 1 REVIEW, 2 DENY, 3 usage/runtime error.
replay  Synthetic drill: naive checkpoint rollback must DENY naming the
        reminder, schedule and cache survivors; full purge must PASS.
init    Scaffold rollbackproof.json plus example agent-state surfaces.
explain The incident research, surface model, or verdict semantics.
mcp     Stdio MCP server exposing plant, verify and explain tools.

Plant only into staging copies, never production memory. The drill file
contains the canary tokens: keep it private. Receipts never do.`;

function flag(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  if (i < 0) return undefined;
  const value = args[i + 1];
  if (value === undefined || value.startsWith("--")) {
    throw new RollbackproofError(`${name} needs a value`);
  }
  return value;
}

function main(argv: string[]): number {
  const [command, ...args] = argv;
  switch (command) {
    case undefined:
    case "--help":
    case "-h":
    case "help":
      console.log(HELP);
      return 0;
    case "--version":
    case "-v":
      console.log(VERSION);
      return 0;
    case "plant": {
      const config = flag(args, "--config");
      if (!config) {
        throw new RollbackproofError(
          "plant requires an explicit --config path; rollbackproof never guesses where agent state lives",
        );
      }
      const out = flag(args, "--out") ?? "drill.json";
      const dryRun = args.includes("--dry-run");
      const result = plant(config, out, { dryRun });
      console.log(`rollbackproof plant - drill ${result.drill.drillId}${dryRun ? " (dry run, nothing written)" : ""}`);
      for (const line of result.plan) console.log(`  ${line}`);
      if (dryRun) {
        console.log("Dry run only. Re-run without --dry-run to plant into this staging copy.");
      } else {
        console.log(`drill manifest: ${out} (contains canary tokens - keep it private)`);
        console.log("Next: run your recovery, then: rollbackproof verify --drill " + out);
      }
      return 0;
    }
    case "verify": {
      const drill = flag(args, "--drill");
      if (!drill) throw new RollbackproofError("verify requires --drill drill.json");
      const timeoutRaw = flag(args, "--timeout");
      const timeoutSeconds = timeoutRaw === undefined ? undefined : Number(timeoutRaw);
      if (timeoutSeconds !== undefined && (!Number.isFinite(timeoutSeconds) || timeoutSeconds <= 0)) {
        throw new RollbackproofError("--timeout must be a positive number of seconds");
      }
      const receipt = verify(drill, { run: flag(args, "--run"), timeoutSeconds });
      const out = flag(args, "--out");
      if (out) writeFileSync(out, JSON.stringify(receipt, null, 2) + "\n");
      if (args.includes("--json")) {
        console.log(JSON.stringify(receipt, null, 2));
      } else {
        console.log(formatReceipt(receipt));
        if (out) console.log(`receipt: ${out}`);
      }
      return receipt.exitCode;
    }
    case "replay": {
      const base = mkdtempSync(join(tmpdir(), "rollbackproof-replay-"));
      try {
        const result = replay(base);
        console.log(result.lines.join("\n"));
        return result.ok ? 0 : 1;
      } finally {
        rmSync(base, { recursive: true, force: true });
      }
    }
    case "init": {
      const dir = args.find((a) => !a.startsWith("--")) ?? "rollbackproof-drill";
      const result = init(dir);
      console.log(`scaffolded ${result.dir}:`);
      for (const f of result.files) console.log(`  ${f}`);
      console.log("Next steps:");
      console.log(`  rollbackproof plant --config ${join(result.dir, "rollbackproof.json")} --out drill.json --dry-run`);
      console.log(`  rollbackproof plant --config ${join(result.dir, "rollbackproof.json")} --out drill.json`);
      console.log("  rollbackproof verify --drill drill.json   # expect DENY before any recovery");
      return 0;
    }
    case "explain": {
      const topic = args.find((a) => !a.startsWith("--")) ?? "incident";
      const text = EXPLAIN[topic];
      if (!text) {
        throw new RollbackproofError(`unknown explain topic "${topic}"; use incident, surfaces or verdict`);
      }
      console.log(text);
      return 0;
    }
    case "mcp":
      runMcp();
      return 0;
    default:
      throw new RollbackproofError(`unknown command "${command}"; run rollbackproof --help`);
  }
}

try {
  process.exitCode = main(process.argv.slice(2));
} catch (err) {
  if (err instanceof RollbackproofError) {
    console.error(`rollbackproof: ${err.message}`);
    process.exitCode = 3;
  } else {
    throw err;
  }
}
