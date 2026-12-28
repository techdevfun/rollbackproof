import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync,
  realpathSync, statSync, writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, extname, isAbsolute, join, normalize, relative, resolve, sep } from "node:path";
import { TextDecoder } from "node:util";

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
  // The recovery command itself is never echoed into a receipt: only a
  // redacted marker plus its SHA-256, so a secret pasted into --run
  // cannot land in an auditor-ready receipt.
  recovery: {
    command: "[redacted]" | null;
    commandHash: string | null;
    exitCode: number | null;
    timedOut: boolean;
  };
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
    // Alias spellings of the same surface (notes.md vs ./notes.md vs
    // notes.md/) are duplicates, not two surfaces to plant twice.
    const normalizedPath = normalize(e.path).replace(/[/\\]+$/, "");
    if (seen.has(normalizedPath)) {
      throw new RollbackproofError(`${where}.path duplicates an earlier surface: ${e.path}`);
    }
    seen.add(normalizedPath);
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

interface SurfaceEntry {
  absPath: string;
  /** Path relative to the directory surface, for display and hashing. */
  relPath: string;
  /** Set when this entry cannot be scanned; it is a REVIEW survivor. */
  unscannableReason?: string;
  /** Hash input for entries with no scannable file content. */
  hashMarker?: string;
}

/**
 * Walk a directory surface explicitly handling symlinks: a link that
 * resolves inside the config root is scanned through its target; a
 * broken or escaping link (and any non-regular file) becomes an
 * unscannable entry, never a silent skip. Directory links to an
 * already-walked directory are not re-walked (their content was
 * scanned under the first path, and cycles cannot loop forever), but
 * they still contribute a hash marker so the surface hash sees them.
 */
function collectDirectoryEntries(
  dir: string, root: string, baseRel = "", visitedDirs = new Set<string>(),
): SurfaceEntry[] {
  let realDir: string;
  try {
    realDir = realpathSync(dir);
  } catch {
    return [{
      absPath: dir, relPath: baseRel || ".",
      unscannableReason: "broken symlink cannot be scanned",
      hashMarker: "broken-symlink",
    }];
  }
  if (visitedDirs.has(realDir)) {
    return [{
      absPath: dir, relPath: baseRel || ".",
      hashMarker: `duplicate-directory:${realDir}`,
    }];
  }
  visitedDirs.add(realDir);
  const realRoot = realpathSync(root);
  const out: SurfaceEntry[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const p = join(dir, entry.name);
    const rel = baseRel ? `${baseRel}/${entry.name}` : entry.name;
    const lst = lstatSync(p);
    if (lst.isSymbolicLink()) {
      let real: string;
      try {
        real = realpathSync(p);
      } catch {
        out.push({
          absPath: p, relPath: rel,
          unscannableReason: "broken symlink cannot be scanned",
          hashMarker: `broken-symlink:${readlinkSync(p)}`,
        });
        continue;
      }
      if (real !== realRoot && !isInside(realRoot, real)) {
        out.push({
          absPath: p, relPath: rel,
          unscannableReason: "symlink escapes the config root; its target was not scanned",
          hashMarker: `escaping-symlink:${readlinkSync(p)}`,
        });
        continue;
      }
      const target = statSync(p);
      if (target.isDirectory()) {
        out.push(...collectDirectoryEntries(p, root, rel, visitedDirs));
      } else if (target.isFile()) {
        out.push({ absPath: p, relPath: rel });
      } else {
        out.push({
          absPath: p, relPath: rel,
          unscannableReason: "symlink to a non-regular file cannot be scanned",
          hashMarker: `non-regular-symlink:${readlinkSync(p)}`,
        });
      }
    } else if (lst.isDirectory()) {
      out.push(...collectDirectoryEntries(p, root, rel, visitedDirs));
    } else if (lst.isFile()) {
      out.push({ absPath: p, relPath: rel });
    } else {
      out.push({
        absPath: p, relPath: rel,
        unscannableReason: "non-regular file cannot be scanned",
        hashMarker: "non-regular-file",
      });
    }
  }
  return out;
}

export function hashSurface(absPath: string, root: string = dirname(absPath)): string | null {
  let lst;
  try {
    lst = lstatSync(absPath);
  } catch {
    return null;
  }
  if (lst.isSymbolicLink()) {
    let real: string;
    try {
      real = realpathSync(absPath);
    } catch {
      return sha256(`broken-symlink:${readlinkSync(absPath)}`);
    }
    const realRoot = realpathSync(root);
    if (real !== realRoot && !isInside(realRoot, real)) {
      return sha256(`escaping-symlink:${readlinkSync(absPath)}`);
    }
    // In-root link: hash the target content, same as verify scans it.
  }
  const st = statSync(absPath);
  if (st.isDirectory()) {
    const parts = collectDirectoryEntries(absPath, root).map((entry) =>
      entry.relPath + ":" + (entry.hashMarker !== undefined
        ? sha256(entry.hashMarker)
        : sha256(readFileSync(entry.absPath))),
    );
    return sha256(parts.join("\n"));
  }
  if (!st.isFile()) return sha256("non-regular-file");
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
  const beforeHash = hashSurface(absPath, root) as string;
  const base = { surface, absPath, format, form, token, beforeHash };

  if (format === "directory") {
    const canaryFile = join(absPath, "rollbackproof-canary.txt");
    // lstat, not existsSync: a dangling symlink named like the canary
    // file must be refused, never followed to a write outside the root.
    let canaryStat;
    try {
      canaryStat = lstatSync(canaryFile);
    } catch {
      canaryStat = null;
    }
    if (canaryStat !== null) {
      throw new RollbackproofError(
        canaryStat.isSymbolicLink()
          ? `surface ${surface.path} contains rollbackproof-canary.txt as a symlink; refusing to plant through a symlink (remove it and purge the previous drill first)`
          : `surface ${surface.path} already contains rollbackproof-canary.txt; verify and purge the previous drill before planting again`,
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
  // Two declared surfaces that resolve to the same real path (alias
  // spellings, or a symlink to another declared surface) would plant
  // twice into one store; refuse before planning anything.
  const seenResolved = new Map<string, string>();
  for (const surface of config.surfaces) {
    const abs = resolve(root, surface.path);
    let key = abs;
    try {
      key = realpathSync(abs);
    } catch {
      // Missing or dangling: planSurface reports it precisely below.
    }
    const earlier = seenResolved.get(key);
    if (earlier !== undefined) {
      throw new RollbackproofError(
        `surfaces ${earlier} and ${surface.path} resolve to the same path (${key}); declare each surface once`,
      );
    }
    seenResolved.set(key, surface.path);
  }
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

const MAX_B64_CANDIDATE_CHARS = 2_000_000;
const MAX_B64_DECODED_BYTES = 1_500_000;
const MAX_B64_CANDIDATES = 100;
const MAX_B64_TOTAL_DECODED = 4_000_000;

/**
 * Decode one base64-looking blob, or return null. Strict charset and
 * padding shape, size caps, and the decoded bytes must be clean
 * printable UTF-8 text, so long words, hex strings and URLs that
 * merely use the base64 alphabet do not turn into false survivors:
 * a hit still requires the actual canary inside the decoded text.
 */
function decodeBase64Blob(candidate: string): string | null {
  if (candidate.length < 40 || candidate.length > MAX_B64_CANDIDATE_CHARS) return null;
  if (candidate.length % 4 === 1) return null;
  const standard = /^[A-Za-z0-9+/]+={0,2}$/.test(candidate);
  const urlSafe = /^[A-Za-z0-9_-]+={0,2}$/.test(candidate);
  if (!standard && !urlSafe) return null;
  const buf = Buffer.from(candidate, urlSafe && !standard ? "base64url" : "base64");
  if (buf.length === 0 || buf.length > MAX_B64_DECODED_BYTES || buf.includes(0)) return null;
  let decoded: string;
  try {
    decoded = new TextDecoder("utf-8", { fatal: true }).decode(buf);
  } catch {
    return null;
  }
  let control = 0;
  for (const ch of decoded) {
    const code = ch.codePointAt(0) as number;
    if (code < 0x20 && ch !== "\n" && ch !== "\r" && ch !== "\t") control++;
  }
  if (control > Math.max(2, decoded.length * 0.02)) return null;
  return decoded;
}

/**
 * Find base64-looking blobs worth decoding: a whole file (possibly
 * line-wrapped) that is one blob, plus embedded long blobs such as a
 * JSON string value holding a re-encoded store. This catches a
 * recovery that base64-encodes a whole surface, which token-level
 * encoding checks alone would miss.
 */
function base64BlobCandidates(text: string): { value: string; index: number }[] {
  const out: { value: string; index: number }[] = [];
  const lines = text.split("\n").map((l) => l.trim()).filter((l) => l !== "");
  if (lines.length > 0 && lines.every((l) => /^[A-Za-z0-9+/=_-]+$/.test(l))) {
    const joined = lines.join("");
    if (joined.length >= 40) out.push({ value: joined, index: 0 });
  }
  for (const match of text.matchAll(/[A-Za-z0-9+/=_-]{40,}/g)) {
    out.push({ value: match[0], index: match.index });
    if (out.length >= MAX_B64_CANDIDATES) break;
  }
  return out.slice(0, MAX_B64_CANDIDATES);
}

export function scanText(text: string, token: string, format: string, depth = 0): ScanHit | null {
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

  // A whole surface (or a large blob inside it) re-encoded as base64:
  // decode bounded base64-looking blobs and scan the decoded text.
  // Whatever form the canary has inside, the survivor reached us
  // encoded, so it is reported as base64 (REVIEW), never plain.
  if (depth < 2) {
    let decodedBudget = MAX_B64_TOTAL_DECODED;
    for (const candidate of base64BlobCandidates(text)) {
      const decoded = decodeBase64Blob(candidate.value);
      if (decoded === null) continue;
      decodedBudget -= decoded.length;
      if (decodedBudget < 0) break;
      if (scanText(decoded, token, format, depth + 1) !== null) {
        return { form: "base64", locator: locator(candidate.index) };
      }
    }
  }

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
  const recovery: Receipt["recovery"] = {
    command: null, commandHash: null, exitCode: null, timedOut: false,
  };

  if (options.run) {
    recovery.command = "[redacted]";
    recovery.commandHash = sha256(options.run);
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
  const seenSurvivors = new Set<string>();
  const addSurvivor = (survivor: Survivor): void => {
    const key = `${survivor.path}\0${survivor.tokenHash}\0${survivor.form}`;
    if (seenSurvivors.has(key)) return;
    seenSurvivors.add(key);
    survivors.push(survivor);
  };
  const surfaces: ReceiptSurface[] = [];

  for (const surface of drill.surfaces) {
    const absPath = resolve(drill.configRoot, surface.path);
    const afterHash = hashSurface(absPath, drill.configRoot);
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
    // Collect scannable entries. A surface that is itself a symlink
    // is followed only when it resolves inside the config root;
    // broken or escaping links are unscannable, never silently
    // skipped and never read outside the root.
    const lst = lstatSync(absPath);
    let entries: { entry: SurfaceEntry; displayPath: string; format: string }[] = [];
    if (lst.isSymbolicLink()) {
      let real: string | null = null;
      try {
        real = realpathSync(absPath);
      } catch {
        real = null;
      }
      const realRoot = realpathSync(drill.configRoot);
      if (real === null) {
        entries = [{
          entry: { absPath, relPath: surface.path, unscannableReason: "broken symlink cannot be scanned" },
          displayPath: surface.path, format: surface.format,
        }];
      } else if (real !== realRoot && !isInside(realRoot, real)) {
        entries = [{
          entry: {
            absPath, relPath: surface.path,
            unscannableReason: "symlink escapes the config root; its target was not scanned",
          },
          displayPath: surface.path, format: surface.format,
        }];
      } else if (statSync(absPath).isDirectory()) {
        entries = collectDirectoryEntries(absPath, drill.configRoot).map((entry) => ({
          entry,
          displayPath: `${surface.path}/${entry.relPath}`,
          format: formatOf(entry.absPath, false),
        }));
      } else if (statSync(absPath).isFile()) {
        entries = [{
          entry: { absPath, relPath: surface.path },
          displayPath: surface.path, format: surface.format,
        }];
      } else {
        entries = [{
          entry: { absPath, relPath: surface.path, unscannableReason: "non-regular file cannot be scanned" },
          displayPath: surface.path, format: surface.format,
        }];
      }
    } else if (lst.isDirectory()) {
      entries = collectDirectoryEntries(absPath, drill.configRoot).map((entry) => ({
        entry,
        displayPath: `${surface.path}/${entry.relPath}`,
        format: formatOf(entry.absPath, false),
      }));
    } else if (lst.isFile()) {
      entries = [{
        entry: { absPath, relPath: surface.path },
        displayPath: surface.path, format: surface.format,
      }];
    } else {
      entries = [{
        entry: { absPath, relPath: surface.path, unscannableReason: "non-regular file cannot be scanned" },
        displayPath: surface.path, format: surface.format,
      }];
    }

    for (const { entry, displayPath, format } of entries) {
      if (entry.unscannableReason !== undefined) {
        addSurvivor({
          path: displayPath, kind: surface.kind, state: surface.state,
          form: "unscannable", locator: entry.unscannableReason,
          tokenHash: "", tokenPreview: "n/a",
        });
        continue;
      }
      if (entry.hashMarker !== undefined) continue; // duplicate directory link, already scanned
      const buf = readFileSync(entry.absPath);
      if (buf.includes(0)) {
        addSurvivor({
          path: displayPath, kind: surface.kind, state: surface.state,
          form: "unscannable", locator: "binary content cannot be scanned",
          tokenHash: "", tokenPreview: "n/a",
        });
        continue;
      }
      const text = buf.toString("utf8");
      // Cross-surface migration is the re-infection carrier pattern:
      // scan every surface for EVERY drill canary, not only its own.
      // The survivor is attributed to the surface where it was found
      // (its state decides DENY vs REVIEW) and to the canary found.
      for (const canary of drill.surfaces) {
        const hit = scanText(text, canary.token, format);
        if (hit) {
          addSurvivor({
            path: displayPath, kind: surface.kind, state: surface.state,
            form: hit.form, locator: hit.locator,
            tokenHash: canary.tokenHash, tokenPreview: tokenPreview(canary.token),
          });
        }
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
    reasons.unshift("canary survived only in encoded/split form or only in archive surfaces, or a surface could not be scanned: a human must decide if that is acceptable");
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
      `recovery command: ${receipt.recovery.command} sha256=${(receipt.recovery.commandHash ?? "").slice(0, 12)} (exit ${receipt.recovery.timedOut ? "timeout" : receipt.recovery.exitCode})`,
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
