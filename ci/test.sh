#!/bin/sh
# `cargo test` for the workspace, with rust.yml's rule for the multi-node
# loopback tests that time out now and then on a loaded machine: a failed test
# gets ONE retry, by exact name. A real bug fails both runs and fails the job.
set -u
log=$(mktemp)
if cargo test --workspace --locked --no-fail-fast >"$log" 2>&1; then
  grep -a '^test result:' "$log" | awk '{p+=$4; f+=$6; i+=$8} END {printf "tests: %d passed, %d failed, %d ignored\n", p, f, i}'
  exit 0
fi
failed=$(grep -aoE '^test [^ ]+ \.\.\. FAILED' "$log" | awk '{print $2}' | sort -u)
if [ -z "$failed" ]; then
  echo "cargo test failed without a failing test name (build or harness error):" >&2
  tail -n 80 "$log" >&2
  exit 1
fi
echo "retrying once: $(echo $failed | tr '\n' ' ')"
status=0
for t in $failed; do
  if ! cargo test --workspace --locked -- --exact "$t" >"$log.retry" 2>&1; then
    echo "FAILED TWICE: $t" >&2
    grep -a -B2 -A40 "^---- $t " "$log" | head -n 80 >&2
    status=1
  fi
done
grep -a '^test result:' "$log" | awk '{p+=$4; f+=$6; i+=$8} END {printf "tests (first run): %d passed, %d failed, %d ignored\n", p, f, i}'
exit $status
