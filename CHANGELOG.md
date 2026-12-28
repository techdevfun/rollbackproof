# Changelog

## 0.1.0 - 2026-12-28

- First release. Recovery drill harness for AI agents: declare state
  surfaces (memory, notes, schedule, cache, index, summary, config,
  other) in rollbackproof.json, plant one harmless unique canary per
  surface in plain, encoded-base64 or split form, run your own
  recovery, and verify survivors in plain, normalized, base64, hex
  and split forms.
- Verdicts: DENY (exit 2) for plain/normalized survivors in active
  surfaces, REVIEW (exit 1) for encoded/split or archive-only
  survivors, vanished non-deletable surfaces or a failed recovery
  command, PASS (exit 0) when nothing survives.
- CLI (plant, verify with --run recovery execution, replay, init,
  explain), stdio MCP server (plant, verify, explain) and composite
  GitHub Action. Zero runtime dependencies, Node >= 20, offline.
- Safety rails: explicit config required, surfaces must stay inside
  the config root, home/root/system roots refused, unparseable
  declared JSON/JSONL and binary surfaces are clear errors, double
  planting refused, receipts never contain full tokens.
