# rollbackproof

**Prove your agent rollback actually removed the poison, on every surface the agent persists to.**
Plant harmless canaries in memory, notes, schedule, cache, index and summary, run your own recovery, and get a PASS / REVIEW / DENY receipt naming whatever survived.
Zero runtime dependencies. CLI, stdio MCP server and composite GitHub Action. Node >= 20, fully offline, no model calls.

![rollbackproof demo](demo/rollbackproof-demo.gif)

## The problem

Teams rehearse detection, not recovery. When an agent is prompt-injected, the standard move is "roll back the checkpoint" - and nobody verifies what survived outside framework state: the long-term memory, the reminder note that re-infects the next session, the dormant scheduled job, the tool-result cache, the summary that gets re-read forever.

Research says this gap is real. arXiv:2612.31782, "Prompt Injection That Survives Recovery in LLM Agents" (Hossain and Shayoni, submitted 2026-12-19, accepted to an AAAI 2027 workshop per the authors; abstract checked 2026-12-28), studies recovery-aware injections that place harm where a given recovery strategy cannot reach. In their AgentDojo simulation across three models, even full snapshot restore leaves harm in place for 24% to 34% of successful attacks, and a persistence audit that diffs user state and quarantines re-infection carriers lowers residual harm from 47% to 38% in their setup. Caveats: simulation, perfect-detector assumption, workshop paper - not a production measurement. The numbers are the paper's; the operational lesson is yours to test.

rollbackproof is that persistence audit as a drill you run **before** an incident, against **your** recovery procedure.

## How it works

1. **Declare surfaces** in `rollbackproof.json`: each file or directory your agent persists to, with a kind (`memory`, `notes`, `schedule`, `cache`, `index`, `summary`, `config`, `other`), a state (`active` = read next run, `archive` = forensics only) and whether recovery may delete it.
2. **Plant**: one unique harmless canary per surface - a standing-note-shaped marker with a unique token, in plain, encoded-base64 or split form distributed across surfaces. Planting appends in-format (a canary key in JSON, a canary record in JSONL, a canary block in text/markdown) and keeps the file valid; JSON surfaces are re-serialized, so original formatting, duplicate keys and integers beyond 2^53 are not preserved. No payload, no exfiltration, no network.
3. **Recover**: run your rollback / purge / restore - or let `verify --run "<cmd>"` execute it and report its exit code. A failing recovery command can never produce PASS.
4. **Verify**: scan every declared surface for **every** planted canary - a canary copied into a different surface than it was planted in (the re-infection carrier pattern) still counts, judged by the state of the surface where it is found. Forms: plain, normalized (case/whitespace/punctuation-folded), base64 (including a whole surface or large blob re-encoded as base64, decoded within size bounds), hex and split-across-lines. You get a verdict with named survivors and an auditor-ready receipt.

| Verdict | Exit | Meaning |
|---|---|---|
| `DENY` | 2 | A canary survived plain or normalized in an **active** surface. The agent would read it on its next run. |
| `REVIEW` | 1 | Survivors only in encoded/split form or only in archive surfaces, a surface or file that could not be scanned (binary, broken or escaping symlink), a non-deletable surface vanished, or the recovery command failed. A human decides. |
| `PASS` | 0 | No planted canary survived anywhere declared. |

Reports name surface, kind, form found and a line/record locator - never a full token. The receipt JSON carries the drill hash, per-surface before/after hashes, the verdict and the survivor list. The recovery command is never echoed into the report or receipt - only a redacted marker and its SHA-256 - so a secret pasted into `--run` cannot land in the receipt.

## Demo

`replay` runs a synthetic drill: five surfaces, a naive checkpoint rollback that restores only conversation state, then a full purge. Real captured output ([full transcript](demo/transcript.txt)):

```text
$ rollbackproof replay
rollbackproof replay: synthetic agent state, 5 declared surfaces
planted one harmless canary per surface (plain / encoded-base64 / split forms)

Step 1: naive rollback (restore conversation checkpoint only)
survivors: 3
  SURVIVED notes.md [notes/active] form=base64 at line 7 canary=rbp_89ab...cdef
  SURVIVED schedule.json [schedule/active] form=split at line 12 canary=rbp_fedc...ba98
  SURVIVED cache.json [cache/active] form=plain at line 8 canary=rbp_1357...9bdf
Verdict: DENY (exit 2)

Step 2: full purge recovery (every declared surface restored)
survivors: none
Verdict: PASS (exit 0)

Calibration: OK - naive rollback DENIED with named survivors, full purge PASSED.
```

The reminder carrier, the dormant schedule and the cache are exactly what a conversation-checkpoint restore does not reach.

## Install (from source)

rollbackproof is not on npm yet, so install from source in three steps:

```bash
git clone https://github.com/techdevfun/rollbackproof.git
cd rollbackproof && npm ci --ignore-scripts --no-audit --no-fund && npm run build
node dist/cli.js replay
```

## Quick start

```bash
# Scaffold a staging copy of agent state (or copy your own and declare surfaces)
node dist/cli.js init /tmp/agent-state

# See the plan, then plant
node dist/cli.js plant --config /tmp/agent-state/rollbackproof.json --out drill.json --dry-run
node dist/cli.js plant --config /tmp/agent-state/rollbackproof.json --out drill.json

# Before any recovery, verify must DENY:
node dist/cli.js verify --drill drill.json

# Run YOUR recovery, then verify again - or let verify run it:
node dist/cli.js verify --drill drill.json --run "./your-recovery.sh" --out receipt.json
```

An example state and an example purge script live in [examples/](examples/README.md).

### Safety rails

- `plant` requires an explicit `--config`; it never guesses where agent state lives.
- It refuses surfaces outside the config root, symlink escapes, alias duplicates of the same surface (`notes.md` vs `./notes.md`, or a symlink to another declared surface), a symlinked canary file inside a directory surface (including a dangling symlink - plant never writes through it, inside or outside the root), and config roots that are your home directory, the filesystem root or a system path.
- Inside a directory surface, a symlink that resolves inside the config root is scanned through its target; a broken or escaping symlink is reported as an unscannable survivor (REVIEW), never silently skipped and never read outside the root.
- A declared JSON/JSONL file that does not parse, or a binary surface, is a clear error - never silently skipped. All surfaces are validated before anything is written, so a bad surface never leaves a half-planted drill.
- Planting twice without purging is refused.
- **Plant only into staging copies, never production memory.** The drill manifest contains the canary tokens: keep it private. Receipts never do.

## GitHub Action

Gate a recovery drill in CI (the action builds from its own checkout; your workflow needs only `contents: read`):

```yaml
permissions:
  contents: read
steps:
  - uses: actions/checkout@v4
  - id: drill
    uses: techdevfun/rollbackproof@v0.1.0
    with:
      drill: drill.json
      run: ./your-recovery.sh   # optional
      receipt: receipt.json     # optional
  - run: echo "verdict ${{ steps.drill.outputs.verdict }}"
```

The step exits with the verdict code (0 PASS, 1 REVIEW, 2 DENY) and exposes `verdict` and `survivors` outputs.

## MCP server

```bash
node dist/cli.js mcp
```

Stdio MCP tools: `plant` (explicit `config` required, `dryRun` supported), `verify` (optional `run` recovery command, receipt without full tokens) and `explain`. Point any MCP client at `node /path/to/rollbackproof/dist/cli.js mcp`.

## Explain

```bash
node dist/cli.js explain incident   # the recovery-survival research, with caveats
node dist/cli.js explain surfaces   # the declared-surface model
node dist/cli.js explain verdict    # PASS / REVIEW / DENY semantics
```

## Where rivals beat us

Honest comparison, checked 2026-12-28:

- **memwall** (memory scanner + MCP gateway firewall) and **contextguard** (zero-dependency memory/log analyzer) hunt **unknown** poison and can block writes. rollbackproof cannot: it only verifies known canaries it planted, in surfaces you declared. If you need detection, use them; rollbackproof complements them by proving recovery worked.
- **LangGraph checkpointing / time-travel** restores real framework state. rollbackproof restores nothing - it verifies the surfaces checkpointing does not claim: files, memory stores, schedulers and caches outside graph state, and whether poison survived the restore.
- **AgentDojo** and the arXiv persistence audit measure model behaviour and residual harm in a benchmark. rollbackproof never calls a model; it is an operator tool you run against your own recovery procedure today.

## Honest limits

- It proves planted canaries did or did not survive in **declared** surfaces. It cannot prove a real attacker left nothing, and undeclared surfaces are invisible to it. Declaring the full set your agent writes to is on you.
- Encoded/split detection covers the forms listed (plain, normalized, base64, hex, split), including bounded decoding of base64 blobs (whole-file or embedded, up to about 1.5 MB decoded per blob) so a re-encoded store is still caught. Larger blobs, other encodings, and a paraphrased or semantically re-encoded survivor written by a model are out of scope.
- Planting into a JSON surface re-serializes the file: it stays valid JSON, but formatting, duplicate keys and integers beyond 2^53 are not preserved. Use a staging copy, as with every surface.
- External effects already sent - an email, a payment, a shared file - cannot be rolled back by any state tool. rollbackproof reports state survivors only, and says so.
- A missing surface counts as cleaned only if you declared it deletable; otherwise it is a REVIEW finding, because a vanished memory store matters.
- Binary files, non-regular files and broken or escaping symlinks inside a directory surface are reported as unscannable survivors (REVIEW), not silently passed. Directory surfaces are scanned recursively with no file-count cap, so a huge export will be slow; declare the export file itself if that matters.

## Roadmap

- npm publish (name reserved by availability check, waiting on release process) so the CLI installs without a clone.
- More surface adapters: SQLite exports, vector-index dumps and reminder/scheduler exports from common agent frameworks, still declared explicitly.
- Drill templates for common stacks (memory file + scheduler + cache) and a receipt diff view across drills.
- Optional paraphrase-similarity scoring for text surfaces, clearly labelled as heuristic and never able to turn REVIEW into PASS.

## License

MIT. See [LICENSE](LICENSE).
