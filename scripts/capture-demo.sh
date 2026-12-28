#!/usr/bin/env bash
# Capture a real demo transcript from the built CLI. The transcript is
# the source of truth for the GIF; nothing in it is hand-written output.
set -u
cd "$(dirname "$0")/.."
OUT="demo/transcript.txt"
mkdir -p demo
rm -rf /tmp/agent-state /tmp/drill.json
cp -r examples/agent-state /tmp/agent-state
{
  echo "# rollbackproof demo - real CLI output, synthetic agent state only"
  echo "\$ node dist/cli.js replay"
  node dist/cli.js replay
  echo "exit code: $?"
  echo ""
  echo "\$ node dist/cli.js plant --config /tmp/agent-state/rollbackproof.json --out /tmp/drill.json"
  node dist/cli.js plant --config /tmp/agent-state/rollbackproof.json --out /tmp/drill.json
  echo "\$ node dist/cli.js verify --drill /tmp/drill.json   # no recovery yet"
  node dist/cli.js verify --drill /tmp/drill.json > /tmp/verify-out.txt; code=$?
  grep -E "survivors:|SURVIVED|Verdict" /tmp/verify-out.txt
  echo "exit code: $code (DENY)"
  echo "\$ node examples/purge-canaries.mjs /tmp/agent-state   # full purge recovery"
  node examples/purge-canaries.mjs /tmp/agent-state | tail -1
  echo "\$ node dist/cli.js verify --drill /tmp/drill.json"
  node dist/cli.js verify --drill /tmp/drill.json > /tmp/verify-out.txt; code=$?
  grep -E "survivors:|Verdict" /tmp/verify-out.txt
  echo "exit code: $code (PASS)"
} > "$OUT" 2>&1
echo "wrote $OUT ($(wc -l < "$OUT") lines)"
