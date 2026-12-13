#!/usr/bin/env bash
# Capture a real transcript from live CLI runs. Never hand-edit the output.
set -u
cd "$(dirname "$0")/.."
npm run build >/dev/null
out="demo/transcript.txt"
: > "$out"
run() {
  echo "\$ node dist/cli.js $*" >> "$out"
  node dist/cli.js "$@" >> "$out" 2>&1
  echo "exit: $?" >> "$out"
  echo "" >> "$out"
}
echo "# querygate 0.1.0 - judge research by the questions it asked" >> "$out"
echo "" >> "$out"
run check examples/queries-smuggled.txt
run check examples/queries-clean.txt
run check examples/queries-mixed.jsonl
echo "\$ node dist/cli.js explain limits | head -n 6" >> "$out"
node dist/cli.js explain limits | head -n 6 >> "$out"
echo "exit: 0" >> "$out"
wc -l "$out"
