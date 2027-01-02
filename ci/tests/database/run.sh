#!/usr/bin/env bash
# Runs scripts/platform/database.sh against a stub docker that logs what it is
# asked and answers as Postgres would: a dump appears whole or not at all, a
# load that fails renames nothing, a swap is one transaction.
# Needs nothing but bash; the restore lab runs the same against a Postgres.
#   bash ci/tests/database/run.sh
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
script="${here}/../../../scripts/platform/database.sh"
failed=0

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
mkdir -p "${tmp}/bin"
# docker exec -i <container> sh -c <script> sh <program> <arguments…>
cat > "${tmp}/bin/docker" <<'STUB'
#!/usr/bin/env bash
shift 7
echo "$*" >> "$CALLS"
case "$*" in
    pg_dump*) printf PGDMPdata; exit "${DUMP_EXIT:-0}" ;;
    psql*pg_get_userbyid*) printf '%s\n' "${OWNER-app}" ;;
    pg_restore*) cat > /dev/null; exit "${RESTORE_EXIT:-0}" ;;
esac
STUB
chmod +x "${tmp}/bin/docker"
export PATH="${tmp}/bin:${PATH}" CALLS="${tmp}/calls"

run() { : > "$CALLS"; status=0; bash "$script" "$@" > "${tmp}/out" 2>&1 || status=$?; }
expect() { if [ "$2" = "$3" ]; then echo "  ✓ $1"; else echo "  ✗ $1: got '$2', want '$3'"; failed=1; fi; }
dump="${tmp}/backups/shop/db/shop.dump"

run dump c1 shop "$dump"
expect "a dump is written" "$status $(cat "$dump")" "0 PGDMPdata"
# GNU stat first: BSD's takes -f, which GNU's reads otherwise.
expect "only its owner reads it" "$(stat -c %a "$dump" 2> /dev/null || stat -f %Lp "$dump")" 600
echo before > "$dump"
DUMP_EXIT=1 run dump c1 shop "$dump"
expect "a dump that fails leaves the one before" "$status $(cat "$dump") $(ls "$(dirname "$dump")")" "1 before shop.dump"

run load c1 shop "$dump"
expect "a load goes into a database of its own, with the owner of the one in use" "$status $(grep -c 'createdb .*--owner=app shop_restored' "$CALLS")" "0 1"
RESTORE_EXIT=1 run load c1 shop "$dump"
expect "a load that fails fails" "$status $(grep -c rename "$CALLS" || true)" "1 0"
OWNER='' run load c1 shop "$dump"
expect "a database that is not there is refused" "$status $(grep -c createdb "$CALLS" || true)" "1 0"

run swap c1 shop
expect "a swap renames both in one transaction" \
    "$status $(grep -- --single-transaction "$CALLS" | grep -o 'rename to "[a-z_]*"' | paste -sd' ' -)" \
    '0 rename to "shop_before_restore" rename to "shop"'
exit "$failed"
