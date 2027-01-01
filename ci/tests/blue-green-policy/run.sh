#!/usr/bin/env bash
# Runs blue-green-policy.sh against every case in cases/. A case's first line
# names the problem it must produce (or "nothing"), `# blue_green:` and
# `# routes:` what its app.yml says. Needs jq and Compose (COMPOSE names one;
# else `docker compose`, no daemon needed).
#   bash ci/tests/blue-green-policy/run.sh
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
policy="${here}/../../../scripts/platform/blue-green-policy.sh"
failed=0

for case in "${here}"/cases/*.yml; do
    expect=$(sed -n '1s/^# expect: //p' "$case")
    spec=$(sed -n 's/^# blue_green: //p' "$case")
    routes=$(sed -n 's/^# routes: //p' "$case")
    # shellcheck disable=SC2086 # COMPOSE may be two words
    out=$(${COMPOSE:-docker compose} -p demo -f "$case" config --no-env-resolution --format json | bash "$policy" demo "$spec" "${routes:-[]}" 2>&1) && rc=0 || rc=$?
    if [ "$expect" = "nothing" ]; then
        [ "$rc" = 0 ] && ok=1 || ok=0
    else
        [ "$rc" = 1 ] && grep -qF -- "$expect" <<< "$out" && ok=1 || ok=0
    fi
    if [ "$ok" = 1 ]; then echo "ok    $(basename "$case" .yml)"; else echo "FAIL  $(basename "$case" .yml): ${out:-<no output>}"; failed=1; fi
done
exit "$failed"
