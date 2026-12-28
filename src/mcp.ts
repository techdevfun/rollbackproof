import { createInterface } from "node:readline";
import { writeFileSync } from "node:fs";
import { RollbackproofError, formatReceipt, plant, verify } from "./core.js";
import { EXPLAIN } from "./explain.js";

const TOOLS = [
  {
    name: "plant",
    description:
      "Plant one harmless unique canary per surface declared in an explicit rollbackproof.json config (staging copy of agent state only). Writes a drill manifest containing the canary tokens; keep it private. Supports dryRun to print the plan without writing.",
    inputSchema: {
      type: "object",
      properties: {
        config: { type: "string", description: "Explicit path to rollbackproof.json (required; never guessed)" },
        out: { type: "string", description: "Drill manifest output path (default drill.json)" },
        dryRun: { type: "boolean", description: "Plan only, write nothing" },
      },
      required: ["config"],
    },
  },
  {
    name: "verify",
    description:
      "Verify a drill: optionally run the operator recovery command, then scan declared surfaces for surviving canaries (plain/normalized/base64/hex/split). Returns verdict PASS (exit 0), REVIEW (1) or DENY (2), survivors with surface/kind/form/locator, and a receipt without full tokens.",
    inputSchema: {
      type: "object",
      properties: {
        drill: { type: "string", description: "Drill manifest path from plant" },
        run: { type: "string", description: "Optional recovery command, run in the config root before scanning" },
        timeoutSeconds: { type: "number", description: "Recovery command timeout (default 120)" },
        out: { type: "string", description: "Optional receipt JSON output path" },
      },
      required: ["drill"],
    },
  },
  {
    name: "explain",
    description:
      "Explain the recovery-survival research behind rollbackproof, the declared-surface model, or the PASS/REVIEW/DENY verdict semantics, with sources and checked date.",
    inputSchema: {
      type: "object",
      properties: { topic: { type: "string", enum: ["incident", "surfaces", "verdict"] } },
    },
  },
];

function callTool(name: string, args: Record<string, unknown>): unknown {
  if (name === "plant") {
    if (typeof args.config !== "string" || args.config === "") {
      throw new RollbackproofError("plant.config is required: an explicit rollbackproof.json path, never guessed");
    }
    const out = typeof args.out === "string" ? args.out : "drill.json";
    const result = plant(args.config, out, { dryRun: args.dryRun === true });
    return {
      drillId: result.drill.drillId,
      dryRun: result.dryRun,
      out: result.dryRun ? null : out,
      plan: result.plan,
      surfaces: result.drill.surfaces.map((s) => ({
        path: s.path, kind: s.kind, state: s.state, form: s.form, tokenHash: s.tokenHash,
      })),
    };
  }
  if (name === "verify") {
    if (typeof args.drill !== "string") throw new RollbackproofError("verify.drill must be a drill manifest path");
    const receipt = verify(args.drill, {
      run: typeof args.run === "string" ? args.run : undefined,
      timeoutSeconds: typeof args.timeoutSeconds === "number" ? args.timeoutSeconds : undefined,
    });
    if (typeof args.out === "string") {
      writeFileSync(args.out, JSON.stringify(receipt, null, 2) + "\n");
    }
    return { report: formatReceipt(receipt), receipt };
  }
  if (name === "explain") {
    const topic = typeof args.topic === "string" ? args.topic : "incident";
    const text = EXPLAIN[topic];
    if (!text) throw new RollbackproofError(`unknown explain topic "${topic}"; use incident, surfaces or verdict`);
    return { topic, text };
  }
  throw new RollbackproofError(`unknown tool "${name}"`);
}

export function runMcp(): void {
  const rl = createInterface({ input: process.stdin });
  rl.on("line", (line) => {
    if (line.trim() === "") return;
    let msg: { id?: unknown; method?: string; params?: Record<string, unknown> };
    try {
      msg = JSON.parse(line) as typeof msg;
    } catch {
      return;
    }
    const reply = (result: unknown) => {
      if (msg.id !== undefined) {
        process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }) + "\n");
      }
    };
    const replyError = (message: string) => {
      if (msg.id !== undefined) {
        process.stdout.write(
          JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message } }) + "\n",
        );
      }
    };
    try {
      switch (msg.method) {
        case "initialize":
          reply({
            protocolVersion: "2024-11-05",
            capabilities: { tools: {} },
            serverInfo: { name: "rollbackproof", version: "0.1.0" },
          });
          break;
        case "ping":
          reply({});
          break;
        case "tools/list":
          reply({ tools: TOOLS });
          break;
        case "tools/call": {
          const params = msg.params ?? {};
          const name = params.name as string;
          const args = (params.arguments ?? {}) as Record<string, unknown>;
          try {
            const result = callTool(name, args);
            reply({ content: [{ type: "text", text: JSON.stringify(result, null, 2) }], isError: false });
          } catch (err) {
            reply({
              content: [{ type: "text", text: err instanceof Error ? err.message : String(err) }],
              isError: true,
            });
          }
          break;
        }
        default:
          if (msg.id !== undefined) replyError(`unknown method ${String(msg.method)}`);
      }
    } catch (err) {
      replyError(err instanceof Error ? err.message : String(err));
    }
  });
}
