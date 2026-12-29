#!/usr/bin/env bash
# Run the end-to-end tests, one process per file, and print one summary line for each.
#
#   scripts/e2e.sh                                 # all of test/e2e
#   scripts/e2e.sh mouse pictures                  # these files
#   scripts/e2e.sh 'mouse::double click'           # only the tests whose name matches
#   scripts/e2e.sh 'mouse::!double click'          # all but those: the two together are the whole file, in two parts
#   scripts/e2e.sh server/test/setup.test.js       # a test file of the service
#
# The full output of each file is in test-logs/. The exit code is 0 if everything passed.
# JOBS=n sets how many files run at the same time: all of them on a computer with 8 or more cores, else
# one after another (many tests are about timing, and fail on a computer that is too busy).

set -u
cd "$(dirname "$0")/.." || exit 2

# The service's packages, if they are missing or not the ones of package-lock.json.
if ! (cd server && npm ls --silent >/dev/null 2>&1); then
  (cd server && npm ci --ignore-scripts --no-audit --no-fund --silent) || { echo 'npm ci failed in server/' >&2; exit 2; }
fi

cores=$(getconf _NPROCESSORS_ONLN 2>/dev/null || echo 1)
if [ $# -eq 0 ]; then
  for f in test/e2e/*.test.mjs; do
    # By far the longest: where the files run at the same time, this one does so in three parts.
    if [ "$cores" -ge 8 ] && [ "$f" = test/e2e/sessions.test.mjs ]; then
      long='a screenshot that would bring the tab to the front, stopped'
      set -- "$@" "sessions::^$long" "sessions::^(?!$long).*stopped" 'sessions::!stopped'
    else
      set -- "$@" "$f"
    fi
  done
fi
if [ "$cores" -ge 8 ]; then jobs=${JOBS:-$#}; else jobs=${JOBS:-1}; fi

logs=$PWD/test-logs
rm -rf "$logs"; mkdir -p "$logs"
# Each file has temporary files of its own. (Upload folders must not be writable by a group.)
umask 022
tmp=$(mktemp -d "${TMPDIR:-/tmp}/cctether-e2e-XXXXXX") || exit 2
trap 'rm -rf "$tmp"' EXIT

one() { # <number> <file or name>[::[!]<pattern>]
  local n=$1 file=${2%%::*} pattern='' only='' name log start rc dir=.
  [[ $2 == *::* ]] && pattern=${2#*::}
  if [[ $pattern == '!'* ]]; then only=--test-skip-pattern=${pattern#!}; elif [ -n "$pattern" ]; then only=--test-name-pattern=$pattern; fi
  [[ $file == */* ]] || file=test/e2e/${file%.test.mjs}.test.mjs
  name=$(basename "$file" | sed -E 's/\.test\.m?js$//')
  log=$logs/$name; [ -n "$pattern" ] && log=$log-$n
  if [ ! -f "$file" ]; then echo "✖ $file: no such file"; return 1; fi
  if [[ $file == server/* ]]; then dir=server; file=${file#server/}; fi
  mkdir -p "$tmp/$n"
  start=$SECONDS
  (cd "$dir" && TMPDIR=$tmp/$n node --test ${only:+"$only"} "$file") > "$log.log" 2>&1
  rc=$?
  # A pattern that matches nothing is not a success. (Node then reports the file itself as a test that passed.)
  if [ -n "$pattern" ] && grep -qF "✔ $file (" "$log.log"; then echo '✖ no test matches' >> "$log.log"; rc=1; fi
  {
    [ $rc -eq 0 ] && printf '✔ ' || printf '✖ '
    printf '%s%s: ' "$name" "${pattern:+ ($pattern)}"
    awk '/^(ℹ|#) (pass|fail|cancelled|skipped) / { printf "%s %s, ", $2, $3 }' "$log.log"
    echo "$((SECONDS - start)) s"
    [ $rc -eq 0 ] || grep -E '^ *✖ ' "$log.log" | grep -v 'failing tests' | sort -u | head -20 | sed 's/^ */    /'
  } > "$log.sum"
  cat "$log.sum"; rm "$log.sum"
  return $rc
}

failed=0
n=0
for f in "$@"; do
  n=$((n + 1))
  if [ "$jobs" -gt 1 ]; then
    while [ "$(jobs -rp | wc -l)" -ge "$jobs" ]; do sleep 0.2; done
    { one "$n" "$f" || echo "$f" >> "$tmp/failed"; } &
  else
    one "$n" "$f" || echo "$f" >> "$tmp/failed"
  fi
done
wait
[ -e "$tmp/failed" ] && failed=1
[ $failed -eq 0 ] || echo "Not everything passed. The full output is in test-logs/."
exit $failed
