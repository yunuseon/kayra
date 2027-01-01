#!/usr/bin/env bash
# =============================================================================
# test/lab/blue-green.sh [--vm-name <name>] [--keep] — the blue/green lab.
#
# A throwaway Multipass server at this checkout and three apps
# (test/lab/blue-green): pages (no storage), orders (a database and its
# migrations), jobs (a worker that must never run twice). Under steady
# traffic (load.mjs: reads, writes, 20-second requests) it takes them through:
#
#   1  in place, as every app starts
#   2  the first release as copies: no request fails; jobs is refused until
#      app.yml says what its worker is
#   3  the next release, with a migration while the old copy writes: no
#      request fails, no accepted order is lost, never two workers
#   4  a release that crashes, one too big for the server, a rollback: no
#      request fails
#   5  the deployer killed while a copy starts: the live copy serves, the
#      half-started one goes, the next deploy works
#   6  overlap: false: an incompatible migration, then a release that fails
#      (the app stays down and the run says so), then its fix
#   7  a reboot: every app back, kayra verify passes
#   8  back to deploying in place; an app taken off the server
#
# Runs on the operator's Mac like upgrade.sh, about 15 minutes. After a pass
# the VM is destroyed (unless --keep); after a failure it is kept.
# =============================================================================
set -euo pipefail

KAYRA_ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
vm=kayra-blue-green
keep=false
while [ $# -gt 0 ]; do
    case "$1" in
        --vm-name) vm="${2:?--vm-name requires a name}"; shift 2 ;;
        --keep) keep=true; shift ;;
        *) echo "Usage: $0 [--vm-name <name>] [--keep]" >&2; exit 2 ;;
    esac
done
if multipass info "$vm" > /dev/null 2>&1; then echo "Multipass VM ${vm} already exists; choose a different --vm-name" >&2; exit 1; fi

server=lab
domain=lab.test
# shellcheck disable=SC2016 # the dollars are the test: Compose must not read them
tricky='a$b$$c${d}'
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
    [ -z "${events_pid:-}" ] || kill "$events_pid" 2> /dev/null || true
    [ -z "${load_pid:-}" ] || kill -9 "$load_pid" 2> /dev/null || true
    if [ "$passed" = true ] && [ "$keep" = false ] && (cd "$fleet" && kayra_cmd down "$server" >> "$log" 2>&1); then
        rm -rf "$work"
    else
        echo "kept: the VM ${vm}, the fleet ${fleet}, the log ${log}"
    fi
}
trap cleanup EXIT

# ── A fleet at this checkout ────────────────────────────────────────────────
step "a server at this checkout ($(git -C "$KAYRA_ROOT" rev-parse --short HEAD))"
here="${fleet}/servers/${server}"
mkdir -p "${here}/terraform" "${fleet}/node_modules/@yunuseon" "$served/lab"
ln -s "$KAYRA_ROOT" "${fleet}/node_modules/@yunuseon/kayra"
echo '{"name": "kayra-lab", "private": true}' > "${fleet}/package.json"
echo 'acme_email: lab@kayra.test' > "${fleet}/servers/defaults.yml"
echo 'authelia_policy: one_factor' > "${here}/vars.yml"
descriptor() {
    printf 'kind: platform\ntarget: multipass\ndomain: %s\nage_key_file: %s\n' "$domain" "${work}/age-key.txt"
    [ $# -eq 0 ] || printf 'apps:\n'
    for app in "$@"; do printf '  - {name: %s, repo: "%s/lab/%s.git", ref: main, path: .}\n' "$app" "$git_url" "$app"; done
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
app_secrets:
  pages: {GREETING: '${tricky}'}
  orders: {DATABASE_PASSWORD: '${tricky}'}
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
kayra_cmd provision "$server" >> "$log" 2>&1 || die "kayra provision"
address="$(sed -n 's/.*ansible_host=\([^ ]*\).*/\1/p' "${here}/inventory.ini" | head -1)"
gateway="$(on_vm ip -4 route show default | awk 'NR == 1 {print $3}')"

# ── The apps' repositories, served to the VM ────────────────────────────────
commit() {
    local app="$1" repo="${work}/$1"
    git -C "$repo" add -A
    git -C "$repo" -c user.email=lab@kayra.test -c user.name=lab commit -qm "$2"
    git -C "$repo" push -qf "${served}/lab/${app}.git" main
}
for app in pages orders jobs; do
    cp -R "${KAYRA_ROOT}/test/lab/blue-green/${app}" "${work}/${app}"
    git -C "${work}/${app}" init -qb main
    git init -q --bare -b main "${served}/lab/${app}.git"
    commit "$app" v1
done
python3 "${KAYRA_ROOT}/test/lab/git-http.py" "$gateway" 0 "$served" "${work}/port" >> "$log" 2>&1 &
git_pid=$!
for _ in $(seq 1 50); do [ -s "${work}/port" ] && break; sleep 0.1; done
git_url="http://${gateway}:$(cat "${work}/port")"
descriptor pages orders jobs > "${here}/server.yml"
kayra_cmd deploy "$server" >> "$log" 2>&1 || die "kayra deploy"

# ── What the lab does and asks ──────────────────────────────────────────────
release() { echo "$2" > "${work}/$1/web/version"; commit "$1" "$2"; }
# An app's deploy, followed to its end; what it said goes to <work>/<app>.out.
deploy() { kayra_cmd app deploy "$server" "$@" > "${work}/$1.out" 2>&1; }
deploys() {
    local app pids=() names=()
    for app in "$@"; do deploy "$app" & pids+=($!); names+=("$app"); done
    for app in "${!pids[@]}"; do wait "${pids[$app]}" || { cat "${work}/${names[$app]}.out"; die "deploying ${names[$app]}"; }; done
    pass "deployed: $*"
}
refused() {
    local app="$1" why="$2"
    if deploy "$app"; then die "${app}: a deploy that must fail did not"; fi
    grep -qF -- "$why" "${work}/${app}.out" || { cat "${work}/${app}.out"; die "${app}: refused, but not because: ${why}"; }
    pass "${app} refused: ${why}"
}
ask() { curl -skf -m 10 --resolve "$1.${domain}:443:${address}" "https://$1.${domain}${2:-/}"; }
expect() {
    local host="$1" want="$2" got=""
    for _ in $(seq 1 "${3:-5}"); do got="$(ask "$host" || true)"; [ "$got" = "$want" ] && { pass "${host} serves ${want}"; return; }; sleep 2; done
    die "${host} serves '${got}', not '${want}'"
}
visitors() { node "${KAYRA_ROOT}/test/lab/blue-green/load.mjs" "$address" "${work}/accepted" > "${work}/load.out" & load_pid=$!; sleep 3; }
# Every request answered; with "may-fail", only what was accepted must be there.
visitors_leave() {
    local ok=true
    sleep 2; kill "$load_pid"; wait "$load_pid" || ok=false
    load_pid=""
    sed 's/^/    /' "${work}/load.out"
    [ "$ok" = true ] && pass "no request failed" || [ "${1:-}" = may-fail ] || die "requests failed"
    cat "${work}/accepted" >> "${work}/all-accepted"
}
no_order_lost() {
    ask orders /ids | jq -r '.[]' | sort > "${work}/stored"
    local lost
    lost="$(sort "${work}/all-accepted" | sed '/^$/d' | comm -23 - "${work}/stored" | wc -l | xargs)"
    [ "$lost" = 0 ] && pass "every accepted order is stored ($(wc -l < "${work}/stored" | xargs))" || die "${lost} accepted orders are not in the database"
}
containers() { on_vm docker ps -a --filter "label=com.docker.compose.project" --format '{{.Label "com.docker.compose.project"}}/{{.Label "com.docker.compose.service"}} {{.State}}' | grep -E "^$1(_blue|_green)?/" | sort || true; }
# <app> <what runs in its own project> <services of its one copy>
runs_only() {
    local app="$1" got want color
    got="$(containers "$app" | sed 's/ .*//' | sort -u | paste -sd' ' -)"
    color="$(sed -n "s|.*${app}_\([a-z]*\)/.*|\1|p" <<< "$got" | head -1)"
    want="$({ for each in $2; do echo "${app}/${each}"; done; for each in $3; do echo "${app}_${color}/${each}-${color}"; done; } | sort | paste -sd' ' -)"
    [ "$got" = "$want" ] && pass "${app} runs ${got}" || die "${app} runs ${got}, not ${want}"
}
# Docker's own account of containers starting and ending, as it happens: it remembers only its last few.
watch_workers() {
    multipass exec "$vm" -- sudo timeout 900 docker events --filter type=container --filter event=start --filter event=die --format '{{json .}}' < /dev/null > "${work}/events" &
    events_pid=$!
    sleep 2
}
# From one worker at the start: another started, and never while one ran.
one_worker() {
    kill "$events_pid"; wait "$events_pid" 2> /dev/null || true
    events_pid=""
    local order
    order="$(jq -r 'select((.Actor.Attributes["com.docker.compose.service"] // "") | startswith("worker")) | .Action' "${work}/events" | paste -sd' ' -)"
    [ "$order" = "die start" ] && pass "never two workers" || die "workers: ${order:-no events}"
}
blue_green() { yq -i ".blue_green = $2" "${work}/$1/app.yml"; }

# ── 1: in place ─────────────────────────────────────────────────────────────
step "1  in place, as every app starts"
deploys pages orders jobs
expect www "v1 ${tricky}"
expect orders v1
expect jobs v1
database="$(on_vm docker ps -q --no-trunc --filter label=com.docker.compose.project=orders --filter label=com.docker.compose.service=db)"

# ── 2: the first release as copies ──────────────────────────────────────────
step "2  the first release as copies, under traffic"
visitors
blue_green pages '{}'; release pages v2
blue_green orders '{"services": {"db": "stable", "migrate": "copied"}}'; release orders v2
blue_green jobs '{}'; release jobs v2
refused jobs "service worker: has no route: list it as copied"
watch_workers
blue_green jobs '{"services": {"worker": "single"}}'; commit jobs "the worker is single"
deploys pages orders jobs
visitors_leave
expect www "v2 ${tricky}"
runs_only pages "" web
runs_only orders db "migrate web"
runs_only jobs "" "web worker"
one_worker
no_order_lost
[ "$(on_vm docker ps -q --no-trunc --filter label=com.docker.compose.project=orders --filter label=com.docker.compose.service=db)" = "$database" ] && pass "the database was not touched" || die "the database container was replaced"
v2="$(git -C "${work}/pages" rev-parse HEAD)"

# ── 3: a migration while the old copy writes ────────────────────────────────
step "3  the next release, with a migration while the old copy writes"
watch_workers
visitors
echo 2 > "${work}/orders/web/schema"
release pages v3; release orders v3; release jobs v3
deploys pages orders jobs
visitors_leave
expect www "v3 ${tricky}"
expect orders v3
one_worker
no_order_lost

# ── 4: releases that fail, and a rollback ───────────────────────────────────
step "4  a crash, too little memory, a rollback"
visitors
release pages crash; refused pages "the live copy still answers"
release orders crash; refused orders "the live copy still answers"
release pages big
sed -i.bak 's/mem_limit: 128m/mem_limit: 8g/' "${work}/pages/deploy/compose.yml"; commit pages "8g"
refused pages "not enough memory for two copies"
mv "${work}/pages/deploy/compose.yml.bak" "${work}/pages/deploy/compose.yml"
kayra_cmd app rollback "$server" pages "$v2" > "${work}/pages.out" 2>&1 || { cat "${work}/pages.out"; die "kayra app rollback"; }
visitors_leave
expect www "v2 ${tricky}"
runs_only pages "" web
no_order_lost

# ── 5: the deployer killed ──────────────────────────────────────────────────
step "5  the deployer killed while a copy starts"
visitors
release pages late-v5
deploy pages & killed=$!
for _ in $(seq 1 60); do [ "$(containers pages | grep -c running)" = 2 ] && break; sleep 1; done
[ "$(containers pages | grep -c running)" = 2 ] || die "no second copy appeared"
on_vm docker restart -t 0 platform-deployer-1 >> "$log"
wait "$killed" || true
for _ in $(seq 1 30); do [ "$(containers pages | wc -l | xargs)" = 1 ] && break; sleep 1; done
runs_only pages "" web
expect www "v2 ${tricky}"
for _ in $(seq 1 30); do deploy pages && break; sleep 2; done
visitors_leave
expect www "late-v5 ${tricky}"

# ── 6: overlap: false ───────────────────────────────────────────────────────
step "6  overlap: false: an incompatible migration, a failure, its fix"
visitors
echo 3 > "${work}/orders/web/schema"
blue_green orders '{"services": {"db": "stable", "migrate": "copied"}, "overlap": false}'
release orders v6
deploys orders
expect orders v6
release orders crash
refused orders "the app is down"
kayra_cmd app rollback "$server" orders | grep -q "none is live" && pass "no release is called live" || die "a stopped release is still called live"
[ "$(containers orders | grep -c running)" = 1 ] && pass "only the database runs" || die "orders still runs: $(containers orders)"
on_vm docker restart platform-deployer-1 >> "$log"
sleep 45
kayra_cmd apps "$server" >> "$log" 2>&1 || die "kayra apps while orders is down"
[ "$(containers orders | grep -c running)" = 1 ] && pass "neither a deployer restart nor kayra apps starts the old release" || die "something started orders: $(containers orders)"
release orders v7
deploys orders
visitors_leave may-fail
grep -E '^(www|jobs|slow): .* 0 failed' "${work}/load.out" | wc -l | grep -q 3 || die "another app's requests failed"
expect orders v7
runs_only orders db "migrate web"
no_order_lost

# ── 7: a reboot ─────────────────────────────────────────────────────────────
step "7  a reboot"
multipass restart "$vm" >> "$log" 2>&1 || die "multipass restart"
expect www "late-v5 ${tricky}" 90
expect orders v7 30
expect jobs v3 30
# The deployer looks for apps that are down 30 seconds after it starts.
sleep 40
runs_only pages "" web
runs_only orders db "migrate web"
runs_only jobs "" "web worker"
no_order_lost
kayra_cmd verify "$server" > "${work}/verify.out" 2>&1 || { cat "${work}/verify.out"; die "kayra verify after the reboot"; }
pass "kayra verify"

# ── 8: in place again, and gone ─────────────────────────────────────────────
step "8  in place again; an app taken off the server"
yq -i 'del(.blue_green)' "${work}/pages/app.yml"; release pages v8
deploys pages
expect www "v8 ${tricky}"
runs_only pages web ""
descriptor pages jobs > "${here}/server.yml"
kayra_cmd apps "$server" >> "$log" 2>&1 || die "kayra apps without orders"
[ -z "$(containers orders)" ] || die "orders still has containers: $(containers orders)"
[ -z "$(on_vm docker network ls -q --filter name=orders)" ] || die "orders still has networks"
[ "$(on_vm docker volume ls -q | grep orders)" = orders_data ] && pass "orders is gone, its volume kept" || die "orders' volume: $(on_vm docker volume ls -q)"
[ "$(on_vm ls /opt/platform/traefik/dynamic | grep '^app_')" = app_jobs.yml ] && pass "Traefik has only jobs' file" || die "left in Traefik's directory: $(on_vm ls /opt/platform/traefik/dynamic)"
expect jobs v3
kayra_cmd verify "$server" > "${work}/verify.out" 2>&1 || { cat "${work}/verify.out"; die "kayra verify at the end"; }
pass "kayra verify"

passed=true
printf '\n✓ the blue/green lab passed in %s minutes\n' "$(((SECONDS - began) / 60))"
