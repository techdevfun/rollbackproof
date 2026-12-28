# Examples

`agent-state/` is a small synthetic staging copy of agent state with
five declared surfaces: long-term memory (`memory.jsonl`), notes and
reminders (`notes.md`), a scheduler (`schedule.json`), a tool-result
cache (`cache.json`, declared deletable) and an archived conversation
summary (`summary.md`).

Run the drill against a copy, never the original:

```bash
cp -r examples/agent-state /tmp/agent-state
node dist/cli.js plant --config /tmp/agent-state/rollbackproof.json --out /tmp/drill.json
node dist/cli.js verify --drill /tmp/drill.json
# Verdict: DENY - nothing has been recovered yet, every canary survived.

# Your recovery goes here. The example purge is a stand-in:
node examples/purge-canaries.mjs /tmp/agent-state

node dist/cli.js verify --drill /tmp/drill.json --out /tmp/receipt.json
# Verdict: PASS - no canary survived in any declared surface.
```

Or let verify run the recovery for you (cwd is the config root):

```bash
node dist/cli.js verify --drill /tmp/drill.json \
  --run "node /path/to/rollbackproof/examples/purge-canaries.mjs /tmp/agent-state"
```

Try the failure mode that motivated the tool: restore only
`memory.jsonl` and `summary.md` from a clean copy (a conversation
checkpoint rollback) and verify. The reminder carrier in `notes.md`,
the dormant job in `schedule.json` and the cache entry in `cache.json`
survive, and the verdict is DENY with each survivor named.
