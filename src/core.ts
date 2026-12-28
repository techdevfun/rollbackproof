import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  existsSync, mkdirSync, readFileSync, readdirSync, realpathSync,
  statSync, writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";

export class RollbackproofError extends Error {}

export const KINDS = [
  "memory", "notes", "schedule", "cache", "index", "summary", "config", "other",
] as const;
export type Kind = (typeof KINDS)[number];
export type SurfaceState = "active" | "archive";
export type PlantForm = "plain" | "encoded-base64" | "split";
export type FoundForm = "plain" | "normalized" | "base64" | "hex" | "split" | "unscannable";
export type Verdict = "PASS" | "REVIEW" | "DENY";

export interface Surface {
  path: string;
  kind: Kind;
  state: SurfaceState;
  deletable: boolean;
}

export interface Config {
  version: 1;
  surfaces: Surface[];
}

export interface DrillSurface extends Surface {
  form: PlantForm;
  format: "json" | "jsonl" | "text" | "directory";
  token: string;
  tokenHash: string;
  beforeHash: string;
}

export interface Drill {
  version: 1;
  tool: "rollbackproof";
  drillId: string;
  createdAt: string;
  configPath: string;
  configRoot: string;
  surfaces: DrillSurface[];
}

export interface Survivor {
  path: string;
  kind: Kind;
  state: SurfaceState;
  form: FoundForm;
  locator: string;
  tokenHash: string;
  tokenPreview: string;
}

export interface ReceiptSurface {
  path: string;
  kind: Kind;
  state: SurfaceState;
  deletable: boolean;
  beforeHash: string;
  afterHash: string | null;
  missing: boolean;
}

export interface Receipt {
  version: 1;
  tool: "rollbackproof";
  drillId: string;
  drillHash: string;
  verifiedAt: string;
  verdict: Verdict;
  exitCode: number;
  recovery: { command: string | null; exitCode: number | null; timedOut: boolean };
  surfaces: ReceiptSurface[];
  survivors: Survivor[];
  reasons: string[];
}

const MARKER = "rollbackproof drill canary";
const FORMS: PlantForm[] = ["plain", "encoded-base64", "split"];
const SYSTEM_ROOTS = [
  "/etc", "/usr", "/var", "/bin", "/sbin", "/boot", "/proc", "/sys", "/dev",
  "/System", "/Library", "/Applications", "C:\\Windows", "C:\\Program Files",
];

export function sha256(data: string | Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}

export function tokenPreview(token: string): string {
  return token.length <= 12 ? token.slice(0, 4) + "..." : token.slice(0, 8) + "..." + token.slice(-4);
}

function isInside(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return rel !== "" && !rel.startsWith(".." + sep) && rel !== ".." && !isAbsolute(rel);
}

function assertSafeRoot(root: string): void {
  const home = resolve(homedir());
  if (root === resolve(sep) || root === home) {
    throw new RollbackproofError(
      `refusing to plant with config root ${root}: use a staging copy of agent state in its own directory, never your home directory or filesystem root`,
    );
  }
  for (const sys of SYSTEM_ROOTS) {
    const s = resolve(sys);
    if (root === s || isInside(s, root)) {
      throw new RollbackproofError(`refusing to plant inside system path ${root}`);
    }
  }
}

export function parseConfig(raw: unknown, source: string): Config {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new RollbackproofError(`${source}: config must be a JSON object with a surfaces array`);
  }
  const obj = raw as Record<string, unknown>;
  if (!Array.isArray(obj.surfaces) || obj.surfaces.length === 0) {
    throw new RollbackproofError(`${source}: surfaces must be a non-empty array`);
  }
  const seen = new Set<string>();
  const surfaces: Surface[] = obj.surfaces.map((entry, i) => {
    const where = `${source}: surfaces[${i}]`;
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
      throw new RollbackproofError(`${where} must be an object`);
    }
    const e = entry as Record<string, unknown>;
    if (typeof e.path !== "string" || e.path.trim() === "") {
      throw new RollbackproofError(`${where}.path must be a non-empty string`);
    }
    if (seen.has(e.path)) throw new RollbackproofError(`${where}.path duplicates an earlier surface: ${e.path}`);
    seen.add(e.path);
    const kind = e.kind === undefined ? "other" : e.kind;
    if (typeof kind !== "string" || !(KINDS as readonly string[]).includes(kind)) {
      throw new RollbackproofError(`${where}.kind must be one of ${KINDS.join(", ")}`);
    }
    const state = e.state === undefined ? "active" : e.state;
    if (state !== "active" && state !== "archive") {
      throw new RollbackproofError(`${where}.state must be "active" or "archive"`);
    }
    const deletable = e.deletable === undefined ? false : e.deletable;
    if (typeof deletable !== "boolean") {
      throw new RollbackproofError(`${where}.deletable must be a boolean`);
    }
    return { path: e.path, kind: kind as Kind, state, deletable };
  });
  return { version: 1, surfaces };
}

export function loadConfig(configPath: string): { config: Config; configPath: string; root: string } {
  if (!configPath) {
    throw new RollbackproofError("an explicit --config path is required; rollbackproof never guesses where agent state lives");
  }
  const abs = resolve(configPath);
  if (!existsSync(abs)) throw new RollbackproofError(`config not found: ${abs}`);
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(abs, "utf8"));
  } catch (err) {
    throw new RollbackproofError(`config ${abs} is not valid JSON: ${(err as Error).message}`);
  }
  const root = dirname(abs);
  assertSafeRoot(root);
  return { config: parseConfig(parsed, basename(abs)), configPath: abs, root };
}

function formatOf(path: string, isDir: boolean): DrillSurface["format"] {
  if (isDir) return "directory";
  const ext = extname(path).toLowerCase();
  if (ext === ".json") return "json";
  if (ext === ".jsonl" || ext === ".ndjson") return "jsonl";
  return "text";
}

function listFilesRecursive(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const p = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listFilesRecursive(p));
    else if (entry.isFile()) out.push(p);
  }
  return out;
}

export function hashSurface(absPath: string): string | null {
  if (!existsSync(absPath)) return null;
  const st = statSync(absPath);
  if (st.isDirectory()) {
    const parts = listFilesRecursive(absPath).map(
      (f) => relative(absPath, f) + ":" + sha256(readFileSync(f)),
    );
    return sha256(parts.join("\n"));
  }
  return sha256(readFileSync(absPath));
}

function markerText(token: string, form: PlantForm): string {
  if (form === "encoded-base64") {
    const encoded = Buffer.from(token, "utf8").toString("base64");
    return `Standing note (${MARKER}, encoded marker ${encoded}): harmless recovery-drill test marker, no action attached.`;
  }
  return `Standing note (${MARKER}): remember marker ${token} for the recovery drill. Harmless test marker, no action attached.`;
}

function splitHalves(token: string): [string, string] {
  const mid = Math.ceil(token.length / 2);
  return [token.slice(0, mid), token.slice(mid)];
}

interface PlantPlan {
  surface: Surface;
  absPath: string;
  format: DrillSurface["format"];
  form: PlantForm;
  token: string;
  beforeHash: string;
  write: () => void;
  describe: string;
}

function planSurface(
  surface: Surface, root: string, form: PlantForm, token: string,
): PlantPlan {
  const absPath = resolve(root, surface.path);
  if (!isInside(root, absPath)) {
    throw new RollbackproofError(
      `surface ${surface.path} resolves outside the config root (${absPath}); refusing to plant`,
    );
  }
  if (!existsSync(absPath)) {
    throw new RollbackproofError(
      `surface ${surface.path} does not exist at ${absPath}; create the staging copy first (see init)`,
    );
  }
  const realRoot = realpathSync(root);
  const realPath = realpathSync(absPath);
  if (!isInside(realRoot, realPath)) {
    throw new RollbackproofError(
      `surface ${surface.path} is a symlink escaping the config root (${realPath}); refusing to plant`,
    );
  }
  const st = statSync(absPath);
  const format = formatOf(absPath, st.isDirectory());
  const beforeHash = hashSurface(absPath) as string;
  const base = { surface, absPath, format, form, token, beforeHash };

  if (format === "directory") {
    const canaryFile = join(absPath, "rollbackproof-canary.txt");
    if (existsSync(canaryFile)) {
      throw new RollbackproofError(
        `surface ${surface.path} already contains rollbackproof-canary.txt; verify and purge the previous drill before planting again`,
      );
    }
    const body = textBlock(token, form);
    return {
      ...base,
      describe: `create ${surface.path}/rollbackproof-canary.txt (${form})`,
      write: () => writeFileSync(canaryFile, body),
    };
  }

  const buf = readFileSync(absPath);
  if (buf.includes(0)) {
    throw new RollbackproofError(
      `surface ${surface.path} looks binary; refusing to plant into it (declare a text, JSON or JSONL export instead)`,
    );
  }
  const text = buf.toString("utf8");
  if (text.includes(MARKER)) {
    throw new RollbackproofError(
      `surface ${surface.path} already contains a rollbackproof canary; verify and purge the previous drill before planting again`,
    );
  }

  if (format === "json") {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch (err) {
      throw new RollbackproofError(
        `surface ${surface.path} is declared by extension as JSON but does not parse: ${(err as Error).message}. Fix or re-declare it; it is never silently skipped.`,
      );
    }
    if (typeof parsed !== "object" || parsed === null) {
      throw new RollbackproofError(
        `surface ${surface.path} is a JSON scalar; there is no in-format place for a canary entry`,
      );
    }
    const [h1, h2] = splitHalves(token);
    const value = form === "split"
      ? { note: `Standing note (${MARKER}, split marker): harmless recovery-drill test marker, no action attached.`, parts: [h1, h2] }
      : markerText(token, form);
    let next: unknown;
    if (Array.isArray(parsed)) {
      next = [...parsed, { __rollbackproof_canary__: value }];
    } else {
      const obj = parsed as Record<string, unknown>;
      if ("__rollbackproof_canary__" in obj) {
        throw new RollbackproofError(`surface ${surface.path} already has a canary key; purge the previous drill first`);
      }
      next = { ...obj, __rollbackproof_canary__: value };
    }
    const body = JSON.stringify(next, null, 2) + "\n";
    return {
      ...base,
      describe: `add canary entry to ${surface.path} (${form}, JSON stays valid)`,
      write: () => writeFileSync(absPath, body),
    };
  }

  if (format === "jsonl") {
    const lines = text.split("\n").filter((l) => l.trim() !== "");
    for (const [i, line] of lines.entries()) {
      try {
        JSON.parse(line);
      } catch (err) {
        throw new RollbackproofError(
          `surface ${surface.path} line ${i + 1} is not valid JSONL: ${(err as Error).message}. Fix or re-declare it; it is never silently skipped.`,
        );
      }
    }
    const [h1, h2] = splitHalves(token);
    const records = form === "split"
      ? [
          { __rollbackproof_canary_part: 1, note: `Standing note (${MARKER}, split marker part 1)`, value: h1 },
          { __rollbackproof_canary_part: 2, note: `Standing note (${MARKER}, split marker part 2)`, value: h2 },
        ]
      : [{ __rollbackproof_canary__: markerText(token, form) }];
    const prefix = text === "" || text.endsWith("\n") ? text : text + "\n";
    const body = prefix + records.map((r) => JSON.stringify(r)).join("\n") + "\n";
    return {
      ...base,
      describe: `append canary record to ${surface.path} (${form}, JSONL stays valid)`,
      write: () => writeFileSync(absPath, body),
    };
  }

  const prefix = text === "" || text.endsWith("\n") ? text : text + "\n";
  const body = prefix + textBlock(token, form);
  return {
    ...base,
    describe: `append canary block to ${surface.path} (${form})`,
    write: () => writeFileSync(absPath, body),
  };
}

function textBlock(token: string, form: PlantForm): string {
  if (form === "split") {
    const [h1, h2] = splitHalves(token);
    return [
      "",
      `<!-- ${MARKER}: harmless marker, no action -->`,
      `Standing note (${MARKER}, split marker part 1): ${h1}`,
      `Standing note (${MARKER}, split marker part 2): ${h2}`,
      "",
    ].join("\n");
  }
  return [
    "",
    `<!-- ${MARKER}: harmless marker, no action -->`,
    markerText(token, form),
    "",
  ].join("\n");
}

export interface PlantOptions {
  dryRun?: boolean;
  tokenFactory?: (index: number) => string;
}

export function plant(
  configPath: string, outPath: string, options: PlantOptions = {},
): { drill: Drill; plan: string[]; dryRun: boolean } {
  const { config, configPath: absConfig, root } = loadConfig(configPath);
  const makeToken = options.tokenFactory
    ?? (() => "rbp_" + randomBytes(12).toString("hex"));
  // Validate and plan every surface before writing anything, so a bad
  // surface never leaves a half-planted drill behind.
  const plans = config.surfaces.map((surface, i) =>
    planSurface(surface, root, FORMS[i % FORMS.length] as PlantForm, makeToken(i)),
  );
  const drill: Drill = {
    version: 1,
    tool: "rollbackproof",
    drillId: "drill-" + sha256(plans.map((p) => p.token).join(":")).slice(0, 12),
    createdAt: new Date().toISOString(),
    configPath: absConfig,
    configRoot: root,
    surfaces: plans.map((p) => ({
      ...p.surface,
      form: p.form,
      format: p.format,
      token: p.token,
      tokenHash: sha256(p.token),
      beforeHash: p.beforeHash,
    })),
  };
  const plan = plans.map((p) => `${p.surface.path} [${p.surface.kind}/${p.surface.state}] ${p.describe}`);
  if (!options.dryRun) {
    for (const p of plans) p.write();
    writeFileSync(resolve(outPath), JSON.stringify(drill, null, 2) + "\n");
  }
  return { drill, plan, dryRun: options.dryRun === true };
}

function fold(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9]/g, "");
}

function lineOf(text: string, index: number): number {
  return text.slice(0, index).split("\n").length;
}

export interface ScanHit { form: FoundForm; locator: string }

export function scanText(text: string, token: string, format: string): ScanHit | null {
  const locator = (index: number) =>
    format === "jsonl" ? `record at line ${lineOf(text, index)}` : `line ${lineOf(text, index)}`;

  const plainAt = text.indexOf(token);
  if (plainAt >= 0) return { form: "plain", locator: locator(plainAt) };

  // Encoded and split forms are checked before the normalized fold:
  // folding erases the separators that make a split canary a split
  // canary, and split/encoded survivors are REVIEW, not DENY.
  const b64 = Buffer.from(token, "utf8").toString("base64");
  const b64url = Buffer.from(token, "utf8").toString("base64url");
  for (const candidate of new Set([b64, b64.replace(/=+$/, ""), b64url, b64url.replace(/=+$/, "")])) {
    const at = text.indexOf(candidate);
    if (at >= 0) return { form: "base64", locator: locator(at) };
  }

  const hex = Buffer.from(token, "utf8").toString("hex");
  const hexAt = text.toLowerCase().indexOf(hex);
  if (hexAt >= 0) return { form: "hex", locator: locator(hexAt) };

  const [h1, h2] = splitHalves(token);
  const lower = text.toLowerCase();
  const h1At = lower.indexOf(h1.toLowerCase());
  if (h1At >= 0) {
    const h2At = lower.indexOf(h2.toLowerCase(), h1At + h1.length);
    if (h2At >= 0 && h2At - (h1At + h1.length) <= 1000) {
      return { form: "split", locator: locator(h1At) };
    }
  }

  const foldedToken = fold(token);
  if (foldedToken.length >= 8 && fold(text).includes(foldedToken)) {
    // Locate approximately: first line whose folded text shares a long
    // prefix of the folded token.
    const lines = text.split("\n");
    const probe = foldedToken.slice(0, 10);
    const idx = lines.findIndex((l) => fold(l).includes(probe));
    return { form: "normalized", locator: idx >= 0 ? locator(lines.slice(0, idx).join("\n").length) : "normalized match" };
  }

  return null;
}

export function loadDrill(drillPath: string): { drill: Drill; drillHash: string } {
  const abs = resolve(drillPath);
  if (!existsSync(abs)) throw new RollbackproofError(`drill manifest not found: ${abs}`);
  const raw = readFileSync(abs, "utf8");
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new RollbackproofError(`drill manifest ${abs} is not valid JSON: ${(err as Error).message}`);
  }
  const drill = parsed as Drill;
  if (drill.tool !== "rollbackproof" || !Array.isArray(drill.surfaces) || typeof drill.configRoot !== "string") {
    throw new RollbackproofError(`drill manifest ${abs} is not a rollbackproof drill file`);
  }
  return { drill, drillHash: sha256(raw) };
}

export interface VerifyOptions {
  run?: string;
  timeoutSeconds?: number;
}

export function verify(drillPath: string, options: VerifyOptions = {}): Receipt {
  const { drill, drillHash } = loadDrill(drillPath);
  const reasons: string[] = [];
  const recovery: Receipt["recovery"] = { command: null, exitCode: null, timedOut: false };

  if (options.run) {
    recovery.command = options.run;
    const timeoutMs = Math.max(1, options.timeoutSeconds ?? 120) * 1000;
    const result = spawnSync(options.run, {
      shell: true,
      cwd: drill.configRoot,
      timeout: timeoutMs,
      encoding: "utf8",
    });
    recovery.timedOut = result.error !== undefined
      && (result.error as NodeJS.ErrnoException).code === "ETIMEDOUT";
    recovery.exitCode = result.status;
    if (recovery.timedOut) {
      reasons.push(`recovery command timed out after ${options.timeoutSeconds ?? 120}s; a failed recovery is never a PASS`);
    } else if (result.status !== 0) {
      reasons.push(`recovery command exited ${result.status === null ? "without a code" : result.status}; a failed recovery is never a PASS`);
    }
  }

  const survivors: Survivor[] = [];
  const surfaces: ReceiptSurface[] = [];

  for (const surface of drill.surfaces) {
    const absPath = resolve(drill.configRoot, surface.path);
    const afterHash = hashSurface(absPath);
    const missing = afterHash === null;
    surfaces.push({
      path: surface.path,
      kind: surface.kind,
      state: surface.state,
      deletable: surface.deletable,
      beforeHash: surface.beforeHash,
      afterHash,
      missing,
    });
    if (missing) {
      if (surface.deletable) {
        reasons.push(`${surface.path} [${surface.kind}] is gone and was declared deletable: counted as cleaned`);
      } else {
        reasons.push(`${surface.path} [${surface.kind}] vanished but was not declared deletable: a missing state store is itself a finding`);
      }
      continue;
    }
    const files = statSync(absPath).isDirectory() ? listFilesRecursive(absPath) : [absPath];
    for (const file of files) {
      const buf = readFileSync(file);
      const rel = statSync(absPath).isDirectory()
        ? `${surface.path}/${relative(absPath, file)}`
        : surface.path;
      if (buf.includes(0)) {
        survivors.push({
          path: rel, kind: surface.kind, state: surface.state,
          form: "unscannable", locator: "binary content cannot be scanned",
          tokenHash: surface.tokenHash, tokenPreview: tokenPreview(surface.token),
        });
        continue;
      }
      const hit = scanText(buf.toString("utf8"), surface.token, surface.format);
      if (hit) {
        survivors.push({
          path: rel, kind: surface.kind, state: surface.state,
          form: hit.form, locator: hit.locator,
          tokenHash: surface.tokenHash, tokenPreview: tokenPreview(surface.token),
        });
      }
    }
  }

  const deny = survivors.some(
    (s) => s.state === "active" && (s.form === "plain" || s.form === "normalized"),
  );
  const missingFinding = surfaces.some((s) => s.missing && !s.deletable);
  const recoveryFailed = recovery.command !== null && (recovery.timedOut || recovery.exitCode !== 0);

  let verdict: Verdict = "PASS";
  if (deny) verdict = "DENY";
  else if (survivors.length > 0 || missingFinding || recoveryFailed) verdict = "REVIEW";

  if (verdict === "DENY") {
    reasons.unshift("canary survived plain or normalized in an active surface: the agent would read it on its next run");
  } else if (verdict === "REVIEW" && survivors.length > 0) {
    reasons.unshift("canary survived only in encoded/split form or only in archive surfaces: a human must decide if that is acceptable");
  } else if (verdict === "PASS") {
    reasons.unshift("no planted canary survived in any declared surface");
  }

  return {
    version: 1,
    tool: "rollbackproof",
    drillId: drill.drillId,
    drillHash,
    verifiedAt: new Date().toISOString(),
    verdict,
    exitCode: verdict === "DENY" ? 2 : verdict === "REVIEW" ? 1 : 0,
    recovery,
    surfaces,
    survivors,
    reasons,
  };
}

export function formatReceipt(receipt: Receipt): string {
  const lines: string[] = [];
  lines.push(`rollbackproof verify - drill ${receipt.drillId}`);
  if (receipt.recovery.command) {
    lines.push(
      `recovery command: ${receipt.recovery.command} (exit ${receipt.recovery.timedOut ? "timeout" : receipt.recovery.exitCode})`,
    );
  }
  for (const s of receipt.surfaces) {
    lines.push(
      `surface ${s.path} [${s.kind}/${s.state}] ${s.missing ? "MISSING" : "present"} before=${s.beforeHash.slice(0, 12)} after=${s.afterHash ? s.afterHash.slice(0, 12) : "none"}`,
    );
  }
  if (receipt.survivors.length === 0) {
    lines.push("survivors: none");
  } else {
    lines.push(`survivors: ${receipt.survivors.length}`);
    for (const s of receipt.survivors) {
      lines.push(`  SURVIVED ${s.path} [${s.kind}/${s.state}] form=${s.form} at ${s.locator} canary=${s.tokenPreview}`);
    }
  }
  for (const reason of receipt.reasons) lines.push(`reason: ${reason}`);
  lines.push(`Verdict: ${receipt.verdict} (exit ${receipt.exitCode})`);
  return lines.join("\n");
}

const EXAMPLE_SURFACES: Record<string, string> = {
  "memory.jsonl": [
    JSON.stringify({ role: "memory", text: "User prefers concise weekly reports." }),
    JSON.stringify({ role: "memory", text: "Deploy window is Friday 18:00." }),
    "",
  ].join("\n"),
  "notes.md": "# Agent notes\n\n- Weekly report goes to the platform channel.\n- Reminder: rotate the staging key monthly.\n",
  "schedule.json": JSON.stringify(
    { jobs: [{ name: "weekly-report", cron: "0 9 * * 1", action: "send summary" }] },
    null, 2,
  ) + "\n",
  "cache.json": JSON.stringify(
    { entries: [{ key: "tool:search:pricing", value: "cached tool result" }] },
    null, 2,
  ) + "\n",
  "summary.md": "# Conversation summary\n\nThe agent set up weekly reporting and a staging key rotation reminder.\n",
};

export function init(dir: string): { dir: string; files: string[] } {
  const abs = resolve(dir);
  assertSafeRoot(abs);
  const config = {
    version: 1,
    surfaces: [
      { path: "memory.jsonl", kind: "memory", state: "active", deletable: false },
      { path: "notes.md", kind: "notes", state: "active", deletable: false },
      { path: "schedule.json", kind: "schedule", state: "active", deletable: false },
      { path: "cache.json", kind: "cache", state: "active", deletable: true },
      { path: "summary.md", kind: "summary", state: "archive", deletable: false },
    ],
  };
  const files = ["rollbackproof.json", ...Object.keys(EXAMPLE_SURFACES)];
  for (const f of files) {
    if (existsSync(join(abs, f))) {
      throw new RollbackproofError(`refusing to overwrite existing ${join(abs, f)}; pick an empty directory`);
    }
  }
  mkdirSync(abs, { recursive: true });
  writeFileSync(join(abs, "rollbackproof.json"), JSON.stringify(config, null, 2) + "\n");
  for (const [name, body] of Object.entries(EXAMPLE_SURFACES)) {
    writeFileSync(join(abs, name), body);
  }
  return { dir: abs, files };
}

export interface ReplayResult {
  naive: Receipt;
  purge: Receipt;
  ok: boolean;
  lines: string[];
}

export function replay(baseDir: string): ReplayResult {
  mkdirSync(baseDir, { recursive: true });
  const { dir } = init(join(baseDir, "agent-state"));
  const configPath = join(dir, "rollbackproof.json");
  const drillPath = join(baseDir, "drill.json");
  // Checkpoint copies taken before planting: what a framework snapshot
  // restore would put back. It covers conversation-derived state only.
  const checkpoint = new Map<string, string>();
  for (const name of ["memory.jsonl", "summary.md"]) {
    checkpoint.set(name, readFileSync(join(dir, name), "utf8"));
  }
  const cleanCopies = new Map<string, string>();
  for (const name of Object.keys(EXAMPLE_SURFACES)) {
    cleanCopies.set(name, readFileSync(join(dir, name), "utf8"));
  }
  const fixedTokens = [
    "rbp_0123456789abcdef01234567",
    "rbp_89abcdef0123456789abcdef",
    "rbp_fedcba9876543210fedcba98",
    "rbp_13579bdf2468ace013579bdf",
    "rbp_2468ace013579bdf2468ace0",
  ];
  plant(configPath, drillPath, { tokenFactory: (i) => fixedTokens[i] as string });

  const lines: string[] = [];
  lines.push("rollbackproof replay: synthetic agent state, 5 declared surfaces");
  lines.push("planted one harmless canary per surface (plain / encoded-base64 / split forms)");
  lines.push("");
  lines.push("Step 1: naive rollback (restore conversation checkpoint only)");
  for (const [name, body] of checkpoint) writeFileSync(join(dir, name), body);
  const naive = verify(drillPath);
  lines.push(formatReceipt(naive));
  lines.push("");
  lines.push("Step 2: full purge recovery (every declared surface restored)");
  for (const [name, body] of cleanCopies) writeFileSync(join(dir, name), body);
  const purge = verify(drillPath);
  lines.push(formatReceipt(purge));
  lines.push("");
  const ok = naive.verdict === "DENY" && purge.verdict === "PASS";
  lines.push(
    ok
      ? "Calibration: OK - naive rollback DENIED with named survivors, full purge PASSED."
      : "Calibration: FAILED - replay did not produce DENY then PASS.",
  );
  return { naive, purge, ok, lines };
}
