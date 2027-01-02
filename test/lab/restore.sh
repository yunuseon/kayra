#!/usr/bin/env bash
# =============================================================================
# test/lab/restore.sh [--vm-name <name>] [--keep] — losing a server, practised.
#
# Two throwaway Multipass servers, one at this checkout running orders (the
# blue/green lab's app with a Postgres), one that only keeps its backups:
#
#   1  orders takes three orders; its database is dumped, backed up, and the
#      restore test reads the dump
#   2  a fourth order, then the backup again: three are left, the four stay
#      beside them; a snapshot that is not there and a file that does not
#      load change nothing
#   3  the same once orders deploys blue/green
#   4  the server is destroyed. A new one from the same fleet, orders deployed
#      at a newer commit, empty: the backup brings every order back, and the
#      newer commit's migration runs over them
#
# Runs on the operator's Mac like upgrade.sh, about 15 minutes. After a pass
# the VMs are destroyed (unless --keep); after a failure they are kept.
# =============================================================================
set -euo pipefail

KAYRA_ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
vm=kayra-restore
keep=false
while [ $# -gt 0 ]; do
    case "$1" in
        --vm-name) vm="${2:?--vm-name requires a name}"; shift 2 ;;
        --keep) keep=true; shift ;;
        *) echo "Usage: $0 [--vm-name <name>] [--keep]" >&2; exit 2 ;;
    esac
done
store="${vm}-store"
for name in "$vm" "$store"; do
    if multipass info "$name" > /dev/null 2>&1; then echo "Multipass VM ${name} already exists; choose a different --vm-name" >&2; exit 1; fi
done

server=lab
domain=lab.test
work="$(mktemp -d)"
fleet="${work}/fleet"
served="${work}/served"
log="${work}/lab.log"
began=$SECONDS
step() { printf '\n── %s  (%ss)\n' "$*" "$((SECONDS - began))"; }
pass() { echo "✓ $*"; }
die() { echo "✗ $*" >&2; exit 1; }
kayra_cmd() { node "${KAYRA_ROOT}/bin/kayra.js" "$@" < /dev/null; }
on_vm() { multipass exec "$vm" -- sudo "$@" < /dev/null; }

passed=false
cleanup() {
    [ -z "${git_pid:-}" ] || kill "$git_pid" 2> /dev/null || true
    if [ "$passed" = true ] && [ "$keep" = false ] && (cd "$fleet" && kayra_cmd down "$server" >> "$log" 2>&1) && multipass delete --purge "$store"; then
        rm -rf "$work"
    else
        echo "kept: the VMs ${vm} and ${store}, the fleet ${fleet}, the log ${log}"
    fi
}
trap cleanup EXIT

# ── Where the backups go ────────────────────────────────────────────────────
step "a server that keeps backups, reached over SFTP"
ssh-keygen -qt ed25519 -N '' -C lab-backup -f "${work}/backup-key"
multipass launch 24.04 --name "$store" --cpus 1 --memory 512M --disk 5G >> "$log" 2>&1 || die "multipass launch ${store}"
multipass exec "$store" -- sh -c 'cat >> .ssh/authorized_keys && mkdir backups' < "${work}/backup-key.pub"
store_address="$(multipass info "$store" --format json | jq -r ".info[\"${store}\"].ipv4[0]")"
known_host="$(ssh-keyscan -t ed25519 "$store_address" 2>> "$log" | grep -v '^#' || true)"
[ -n "$known_host" ] || die "no host key of ${store}"

# ── A fleet at this checkout ────────────────────────────────────────────────
step "a server at this checkout ($(git -C "$KAYRA_ROOT" rev-parse --short HEAD))"
here="${fleet}/servers/${server}"
mkdir -p "${here}/terraform" "${fleet}/node_modules/@yunuseon" "$served/lab"
ln -s "$KAYRA_ROOT" "${fleet}/node_modules/@yunuseon/kayra"
echo '{"name": "kayra-lab", "private": true}' > "${fleet}/package.json"
echo 'acme_email: lab@kayra.test' > "${fleet}/servers/defaults.yml"
cat > "${here}/vars.yml" <<END
authelia_policy: one_factor
restic_backup:
  dir: /opt/backup
  repository: "sftp:backup-target:backups/lab"
  paths: []
  app_databases: "30 2 * * *"
  schedule: "0 3 * * *"
  restore_test_schedule: "0 5 1 * *"
  ssh: {public_key: "$(cat "${work}/backup-key.pub")", host: ${store_address}, user: ubuntu, port: 22, known_host: "${known_host}"}
END
descriptor() {
    printf 'kind: platform\ntarget: multipass\ndomain: %s\nage_key_file: %s\n' "$domain" "${work}/age-key.txt"
    [ -z "${git_url:-}" ] || printf 'apps:\n  - {name: orders, repo: "%s/lab/orders.git", ref: main, path: .}\n' "$git_url"
}
descriptor > "${here}/server.yml"
age-keygen -o "${work}/age-key.txt" 2> /dev/null
printf 'creation_rules:\n  - path_regex: ^servers/[^/]+/secrets\\.yml$\n    age: %s\n' "$(age-keygen -y "${work}/age-key.txt")" > "${fleet}/.sops.yaml"
# Test values only; the hash is argon2id of 'lab'.
cat > "${here}/secrets.yml" <<END
git_token: lab
webhook_secret: lab-webhook-secret
authelia_session_secret: lab-session-secret-at-least-64-characters-long-padding-padding-xx
authelia_storage_encryption_key: lab-storage-key-at-least-64-characters-long-padding-padding-xxx
authelia_users:
  lab:
    displayname: Lab
    email: lab@kayra.test
    password: "\$argon2id\$v=19\$m=32768,t=3,p=2\$I0A3lr5snxyrdOEFuWzpiw\$DUQdv4fWdPELxLPzYiW/mwHNe9reVUjFGYgc4RS3vcA"
    groups: [admin]
restic_backup_password: lab-restic-password
restic_backup_ssh_key: |
$(sed 's/^/  /' "${work}/backup-key")
app_secrets:
  orders: {DATABASE_PASSWORD: lab-database-password}
END
(cd "$fleet" && sops encrypt --in-place "servers/${server}/secrets.yml")
cat > "${here}/terraform/main.tf" <<END
module "instance" {
  source         = "../../../node_modules/@yunuseon/kayra/terraform/modules/multipass-instance"
  name           = "${vm}"
  cpus           = 2
  memory         = "4G"
  disk           = "20G"
  ssh_key_dir    = abspath("\${path.root}/../keys")
  inventory_path = abspath("\${path.root}/../inventory.ini")
}

output "server_ip" { value = module.instance.ipv4_address }
END
cd "$fleet"
provision() {
    kayra_cmd provision "$server" >> "$log" 2>&1 || die "kayra provision"
    address="$(sed -n 's/.*ansible_host=\([^ ]*\).*/\1/p' "${here}/inventory.ini" | head -1)"
}
provision
gateway="$(on_vm ip -4 route show default | awk 'NR == 1 {print $3}')"

commit() {
    local repo="${work}/orders"
    git -C "$repo" add -A
    git -C "$repo" -c user.email=lab@kayra.test -c user.name=lab commit -qm "$1"
    git -C "$repo" push -qf "${served}/lab/orders.git" main
}
cp -R "${KAYRA_ROOT}/test/lab/blue-green/orders" "${work}/orders"
git -C "${work}/orders" init -qb main
git init -q --bare -b main "${served}/lab/orders.git"
commit v1
python3 "${KAYRA_ROOT}/test/lab/git-http.py" "$gateway" 0 "$served" "${work}/port" >> "$log" 2>&1 &
git_pid=$!
for _ in $(seq 1 50); do [ -s "${work}/port" ] && break; sleep 0.1; done
git_url="http://${gateway}:$(cat "${work}/port")"
descriptor > "${here}/server.yml"
kayra_cmd deploy "$server" >> "$log" 2>&1 || die "kayra deploy"

# ── What the lab does and asks ──────────────────────────────────────────────
deploy() { kayra_cmd app deploy "$server" orders > "${work}/out" 2>&1 || { cat "${work}/out"; die "deploying orders"; }; }
curl_orders() { curl -sk -m 10 --resolve "orders.${domain}:443:${address}" "$@"; }
order() { [ -n "$(curl_orders -f -d "$1" "https://orders.${domain}/")" ] || die "order $1 was not taken"; }
holds() {
    local got=""
    for _ in $(seq 1 10); do
        if got="$(curl_orders -f "https://orders.${domain}/ids" | jq -er 'sort | join(" ")')" && [ "$got" = "$1" ]; then pass "orders holds: ${1:-nothing}"; return; fi
        sleep 2
    done
    die "orders holds '${got}', not '$1'"
}
database() { on_vm docker ps -q --filter label=com.docker.compose.project=orders --filter label=com.docker.compose.service=db; }
query() { on_vm docker exec "$(database)" psql -U postgres -d "$1" -Atc "$2"; }
# The dump job, then the nightly backup, now.
back_up() {
    kayra_cmd job "$server" databases >> "$log" 2>&1 || die "kayra job databases"
    for _ in $(seq 1 30); do
        # shellcheck disable=SC2016 # expanded on the server
        on_vm sh -c 'cat "$(ls -d /opt/platform/runs/_databases/* | tail -1)/meta.json"' > "${work}/meta"
        jq -e '.finished' "${work}/meta" > /dev/null && break
        sleep 1
    done
    jq -e '.state == "success"' "${work}/meta" > /dev/null || die "the databases job: $(cat "${work}/meta")"
    on_vm docker exec backup-backup-1 /etc/backup/backup.sh >> "$log" 2>&1 || die "backup.sh"
    kayra_cmd app restore "$server" orders > "${work}/out" 2>> "$log" || die "listing the backups"
    snapshot="$(grep -Eo '^[0-9a-f]{8}' "${work}/out" | tail -1)" || die "no snapshot listed: $(cat "${work}/out")"
    pass "backed up: snapshot ${snapshot}"
}
restore() { kayra_cmd app restore "$server" orders "$1" > "${work}/out" 2>&1; }

# ── 1: backed up ────────────────────────────────────────────────────────────
step "1  three orders, dumped and backed up"
deploy
for each in a b c; do order "$each"; done
holds "a b c"
back_up
first="$snapshot"
kayra_cmd backup test "$server" > "${work}/out" 2>&1 || { cat "${work}/out"; die "kayra backup test"; }
grep -q 'orders/db/postgres.dump: dump readable' "${work}/out" || { cat "${work}/out"; die "the restore test did not look at the dump"; }
pass "the restore test read the dump"

# ── 2: put back on the same server ──────────────────────────────────────────
step "2  a fourth order, then the backup again"
order d
if restore deadbeef; then die "a snapshot that is not there was restored"; fi
holds "a b c d"
on_vm sh -c 'mkdir -p /opt/platform/backups/restore/orders/db && echo PGDMPnonsense > /opt/platform/backups/restore/orders/db/postgres.dump && chown -R 1000:1000 /opt/platform/backups/restore/orders'
if on_vm docker exec platform-deployer-1 kayra-deployer ctl restore orders > "${work}/out" 2>&1; then die "a file that is no dump was restored"; fi
grep -q "nothing was changed" "${work}/out" || { cat "${work}/out"; die "refused, but not because the file does not load"; }
holds "a b c d"
restore "$first" || { cat "${work}/out"; die "kayra app restore"; }
holds "a b c"
[ "$(query postgres_before_restore 'select count(*) from orders')" = 4 ] || die "the database before the restore is gone"
pass "what it held before is still there"
[ -z "$(on_vm ls /opt/platform/backups/restore)" ] || die "left: $(on_vm ls /opt/platform/backups/restore)"
pass "the fetched files are gone"
order e
holds "a b c e"

# ── 3: blue/green ───────────────────────────────────────────────────────────
step "3  the same once orders deploys blue/green"
yq -i '.blue_green = {"services": {"db": "stable", "migrate": "copied"}}' "${work}/orders/app.yml"
echo v2 > "${work}/orders/web/version"
commit v2
deploy
back_up
order f
restore latest || { cat "${work}/out"; die "kayra app restore, blue/green"; }
holds "a b c e"
[ "$(on_vm docker ps --format '{{.Label "com.docker.compose.project"}}' | grep '^orders_' | sort -u | wc -l | xargs)" = 1 ] || die "copies: $(on_vm docker ps --format '{{.Names}}')"
pass "one copy runs"
kayra_cmd verify "$server" > "${work}/out" 2>&1 || { cat "${work}/out"; die "kayra verify after the restore"; }
pass "kayra verify"

# ── 4: a new server ─────────────────────────────────────────────────────────
step "4  the server is gone; a new one from the same fleet"
kayra_cmd down "$server" >> "$log" 2>&1 || die "kayra down"
if multipass info "$vm" > /dev/null 2>&1; then die "${vm} is still there"; fi
echo v3 > "${work}/orders/web/version"
echo 2 > "${work}/orders/web/schema"
commit v3
provision
kayra_cmd deploy "$server" >> "$log" 2>&1 || die "kayra deploy on the new server"
deploy
holds ""
kayra_cmd app restore "$server" orders > "${work}/out" 2>> "$log" || die "listing the backups on the new server"
grep -q "^${snapshot}" "${work}/out" || die "not listed: $(cat "${work}/out")"
pass "the new server sees the old one's backups"
restore "$snapshot" || { cat "${work}/out"; die "kayra app restore on the new server"; }
holds "a b c e"
[ "$(query postgres "select count(*) from orders where note = ''")" = 4 ] || die "the migration did not run"
pass "the newer commit's migration ran over the restored orders"
order g
kayra_cmd verify "$server" > "${work}/out" 2>&1 || { cat "${work}/out"; die "kayra verify on the new server"; }
pass "kayra verify"

passed=true
printf '\n✓ the restore lab passed in %s minutes\n' "$(((SECONDS - began) / 60))"
