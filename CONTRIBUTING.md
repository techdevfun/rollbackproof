# Contributing

Thanks for helping make agent recovery provable.

## Ground rules

- Zero runtime dependencies. Node >= 20, TypeScript strict.
- Offline and deterministic: no network calls, no model calls.
- Canaries stay harmless: unique markers with no payload, no
  exfiltration shape, nothing an agent could act on.
- Safety rails are features, not friction: explicit config, config
  root containment, refusal of home/root/system roots, clear errors
  instead of silent skips. Do not weaken them without a test proving
  the new behaviour is at least as safe.
- Verdict semantics are a contract: DENY exit 2, REVIEW exit 1,
  PASS exit 0, usage/runtime errors exit 3. A failing recovery
  command must never produce PASS.
- Reports and receipts never contain a full canary token.

## Workflow

```bash
npm ci --ignore-scripts --no-audit --no-fund
npm test          # build + unit + e2e
npm run preflight # publishable files stay clean ASCII English
node dist/cli.js replay
```

Add tests for every behaviour change: plant formats, verify forms,
the verdict matrix and safety refusals all have coverage to extend.
Keep the README honest about limits; if a rival does something
better, say so in "Where rivals beat us".
