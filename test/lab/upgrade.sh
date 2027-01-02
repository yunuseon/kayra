#!/usr/bin/env bash
# =============================================================================
# test/lab/upgrade.sh [--from <version>] [--vm-name <name>] [--keep] — the upgrade lab.
#
# What broke on real servers broke on upgrades, not fresh installs. This
# brings a throwaway platform server up as a Multipass VM at the last
# release (or --from), with a fixture app (test/lab/app), then upgrades it to
# this checkout and runs every deploy path against it:
#
#   1  the release: kayra deploy, the app's first deploy by a signed webhook,
#      the app as the release knew it (test/lab/app at its tag)
#   2  the upgrade: the fleet's kayra becomes this checkout, kayra plan (check
#      mode on the release's server), kayra deploy (which ends with kayra
#      verify), kayra status reading back the kayra that set it up; the old
#      containers keep serving
#   3  the app as this checkout knows it, in a commit of its own (what an app
#      does when kayra's contract changes), then a new commit by webhook;
#      deploying it again builds nothing (CACHED);
#      the image runs by its digest, and verify notices one that is not the release's
#   4  a commit the compose policy refuses: the run fails, the old one serves
#      then one that never gets healthy, and one that starts but does not
#      answer its check: each fails, and the release before it runs again
#   5  kayra app rollback to the first release after the upgrade; the
#      registry GC; kayra verify
#   5a kayra status names the merged change the server lacks, and only that;
#      kayra drift finds nothing, then what was changed by hand, then nothing again;
#   5b two images whose files are alike in path, size and time: each gets its own;
#   5c the deployer killed in the middle of a deploy: it finishes it when it is
#      back; 5d a full disk: the deploy is refused, what runs keeps running;
#      5e a reboot: everything runs again
#   5f operators: a second person is let in and removed again, a list without
#      the key in use is refused, kayra access names a key added by hand
#   6  webhooks: false with a short deploy_poll: verify sees no /hook, and a
#      push nobody announces deploys by the poll alone
#   7  the server's own setup.yml, with a role, a setting and a secret of the
#      fleet's: kayra plan shows it and changes nothing, kayra setup runs it
#      beside the platform; then the same server as kind custom, without the
#      platform's playbook, kayra's own file where kayra_dir says
#
# The fleet lives in a temp directory, never in a real one; the app's
# repository is served to the VM over HTTP from this Mac. Runs on the
# operator's Mac (Multipass, mkcert, OpenTofu, Ansible, Node, python3), about
# 20 minutes. After a full pass the VM is destroyed (unless --keep); after a
# failure it is kept, with the fleet and the log, for a look.
# =============================================================================
set -euo pipefail

KAYRA_ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
from=""
keep=false
vm_name="kayra-lab"
while [ $# -gt 0 ]; do
    case "$1" in
        --from) [ $# -ge 2 ] || { echo "--from requires a version" >&2; exit 2; }; from="$2"; shift 2 ;;
        --vm-name) [ $# -ge 2 ] || { echo "--vm-name requires a name" >&2; exit 2; }; vm_name="$2"; shift 2 ;;
        --keep) keep=true; shift ;;
        *) echo "Usage: $0 [--from <version>] [--vm-name <name>] [--keep]" >&2; exit 2 ;;
    esac
done
[[ "$vm_name" =~ ^[a-z]([a-z0-9-]{0,61}[a-z0-9])?$ ]] || { echo "invalid Multipass VM name: ${vm_name}" >&2; exit 2; }
if multipass info "$vm_name" >/dev/null 2>&1; then
    echo "Multipass VM ${vm_name} already exists; choose a different --vm-name" >&2
    exit 1
fi
[ -n "$from" ] || from="$(git -C "$KAYRA_ROOT" describe --tags --abbrev=0 --match 'v*' | sed 's/^v//')"

server=lab
domain=lab.test
secret=lab-webhook-secret
work="$(mktemp -d)"
fleet="${work}/fleet"
repo="${work}/repo"
served="${work}/served"
log="${work}/lab.log"
step() { printf '\n── %s\n' "$*"; }
die() { echo "✗ $*" >&2; echo "  the lab: ${work} (log: ${log})" >&2; exit 1; }

passed=false
retain_lab_log() {
    [ -f "$log" ] || return 0
    local archive
    archive="$(mktemp -d "/tmp/kayra-upgrade-${vm_name}.XXXXXX")"
    cp "$log" "${archive}/lab.log"
    chmod 0600 "${archive}/lab.log"
    echo "raw lab log: ${archive}/lab.log"
}
cleanup() {
    [ -z "${server_pid:-}" ] || kill "$server_pid" 2>/dev/null || true
    if [ "$passed" = false ]; then
        retain_lab_log
        echo "kept for a look: the VM (${vm_name}), the fleet ${fleet}, the log ${log}"
        echo "  then: (cd ${fleet} && node node_modules/@yunuseon/kayra/bin/kayra.js down ${server}) && rm -rf ${work}"
    elif [ "$keep" = true ]; then
        retain_lab_log
        echo "kept: the VM (${vm_name}) and ${work}; kayra down ${server} from ${fleet} removes the VM"
    elif [ -d "${fleet}/servers/${server}/terraform" ]; then
        if (cd "$fleet" && kayra_cmd down "$server" >> "$log" 2>&1); then
            retain_lab_log
            rm -rf "$work"
        else
            retain_lab_log
            echo "kayra down ${server} failed; kept the VM (${vm_name}), fleet ${fleet}, and log ${log}" >&2
            echo "  retry: (cd ${fleet} && node node_modules/@yunuseon/kayra/bin/kayra.js down ${server}) && rm -rf ${work}" >&2
            trap - EXIT
            exit 1
        fi
    fi
}
trap cleanup EXIT

kayra_cmd() { node "${fleet}/node_modules/@yunuseon/kayra/bin/kayra.js" "$@"; }

# ── A fleet pinned to the release ───────────────────────────────────────────
step "a fleet at kayra ${from}"
mkdir -p "${fleet}/servers/${server}/terraform" "${fleet}/servers/${server}/apps"
cat > "${fleet}/package.json" <<EOF
{"name": "kayra-lab", "private": true, "devDependencies": {"@yunuseon/kayra": "${from}"}}
EOF
(cd "$fleet" && npm install --silent --no-audit --no-fund >> "$log" 2>&1) || die "npm install @yunuseon/kayra@${from}"
cat > "${fleet}/servers/defaults.yml" <<'EOF'
---
acme_email: lab@kayra.test
EOF
# Before 0.21 a fleet's secrets were Ansible Vault (vault: in server.yml, an
# app's in apps/<app>.secrets.yml); since, secrets.yml is SOPS, opened with an
# age key, an app's under app_secrets.
sops_fleet=false
[ "$(printf '%s\n0.21.0\n' "$from" | sort -V | head -1)" = 0.21.0 ] && sops_fleet=true
descriptor() {
    printf -- '---\nkind: platform\ntarget: multipass\ndomain: %s\n' "$domain"
    if [ "$sops_fleet" = true ]; then printf 'age_key_file: %s\n' "${work}/age-key.txt"; else printf 'vault: false\n'; fi
    [ "$1" = without-app ] || # owner/name, as on a forge: the builder knows a repo's forge, and its webhooks, by that shape.
    printf 'apps:\n  - {name: sample, repo: "http://%s:%s/lab/sample.git", ref: main, path: .}\n' "$host_ip" "$port"
}
descriptor without-app > "${fleet}/servers/${server}/server.yml"
cat > "${fleet}/servers/${server}/vars.yml" <<'EOF'
---
authelia_policy: one_factor
EOF
# Test values only; the hash is argon2id of 'lab'.
cat > "${fleet}/servers/${server}/secrets.yml" <<EOF
---
git_token: lab
webhook_secret: ${secret}
authelia_session_secret: lab-session-secret-at-least-64-characters-long-padding-padding-xx
authelia_storage_encryption_key: lab-storage-key-at-least-64-characters-long-padding-padding-xxx
authelia_users:
  lab:
    displayname: Lab
    email: lab@kayra.test
    password: "\$argon2id\$v=19\$m=32768,t=3,p=2\$I0A3lr5snxyrdOEFuWzpiw\$DUQdv4fWdPELxLPzYiW/mwHNe9reVUjFGYgc4RS3vcA"
    groups: [admin]
EOF
printf 'MODE: lab\n' > "${fleet}/servers/${server}/apps/sample.yml"
printf 'GREETING: hello\n' > "${fleet}/servers/${server}/apps/sample.secrets.yml"
# What an operator does once on the way to 0.21 (Upgrading to 0.21): an age
# key, .sops.yaml naming it, the app's secrets into secrets.yml, encrypted.
to_sops() {
    age-keygen -o "${work}/age-key.txt" 2> /dev/null
    printf 'creation_rules:\n  - path_regex: ^servers/[^/]+/secrets\\.yml$\n    age: %s\n' "$(age-keygen -y "${work}/age-key.txt")" > "${fleet}/.sops.yaml"
    yq -i ".app_secrets.sample = load(\"${fleet}/servers/${server}/apps/sample.secrets.yml\")" "${fleet}/servers/${server}/secrets.yml"
    rm "${fleet}/servers/${server}/apps/sample.secrets.yml"
    (cd "$fleet" && sops encrypt --in-place "servers/${server}/secrets.yml")
}
[ "$sops_fleet" = false ] || to_sops
# Releases before 0.26 let the fleet select the Multipass provider's major.
# Keep the old provider for the first deployment, then switch the disposable
# fleet to the checkout's module constraints before planning the upgrade.
legacy_providers="${fleet}/servers/${server}/terraform/legacy-providers.tf"
if [ "$(printf '%s\n0.26.0\n' "$from" | sort -V | head -1)" != 0.26.0 ]; then
    cat > "$legacy_providers" <<'EOF'
terraform {
  required_providers {
    multipass = { source = "todoroff/multipass", version = "~> 1.7" }
    tls       = { source = "hashicorp/tls", version = "~> 4.0" }
    local     = { source = "hashicorp/local", version = "~> 2.5" }
  }
}
EOF
fi
sed "s/__KAYRA_LAB_VM_NAME__/${vm_name}/" > "${fleet}/servers/${server}/terraform/main.tf" <<'EOF'
module "instance" {
  source         = "../../../node_modules/@yunuseon/kayra/terraform/modules/multipass-instance"
  name           = "__KAYRA_LAB_VM_NAME__"
  cpus           = 2
  memory         = "4G"
  disk           = "20G"
  ssh_key_dir    = abspath("${path.root}/../keys")
  inventory_path = abspath("${path.root}/../inventory.ini")
}

output "server_ip" { value = module.instance.ipv4_address }
EOF
cd "$fleet"
# ── Waiting on runs, and asking the app what it serves ──────────────────────
# The deployer's ctl as text, which every kayra the lab runs has: what `kayra app …` draws from it may change.
ctl() { kayra_cmd ssh "$server" -- cd /opt/platform '&&' docker compose exec -T deployer kayra-deployer ctl "$@"; }
# Whatever reads kayra's output here reads all of it: a reader that leaves early (head, grep -q) fails kayra's write, and with pipefail the lab.
newest_run() { ctl runs sample 2>/dev/null | sed -n 1p; }
# Waits for a run newer than $1 to end; prints its line (id state sha why what).
await_run() {
    local before="$1" line
    for _ in $(seq 1 90); do
        line="$(newest_run)"
        case "$line" in "$before"|"") ;; *" running "*|*" queued "*) ;; *) echo "$line"; return 0 ;; esac
        sleep 10
    done
    die "no run ended within 15 minutes after: ${before}"
}
push_hook() {
    local body sig
    body='{"ref":"refs/heads/main"}'
    sig="$(printf '%s' "$body" | openssl dgst -sha256 -hmac "$secret" | awk '{print $NF}')"
    curl -sf -o /dev/null --resolve "deploy.${domain}:443:${address}" -X POST \
        -H "X-Forgejo-Signature: ${sig}" -d "$body" "https://deploy.${domain}/hook/sample" || die "the signed webhook was refused"
}
serves() { curl -sf -m 10 --resolve "www.${domain}:443:${address}" "https://www.${domain}/" | tr -d '\n'; }
expect_serves() {
    local want="$1" got
    for _ in $(seq 1 12); do got="$(serves || true)"; [ "$got" = "$want" ] && { echo "✓ www.${domain} serves ${want}"; return 0; }; sleep 5; done
    die "www.${domain} serves '${got}', not ${want}"
}
state_of() { awk '{print $2}' <<< "$1"; }

# ── 1: the release ──────────────────────────────────────────────────────────
step "1  kayra ${from}: provision, deploy, the first webhook deploy"
kayra_cmd provision "$server" >> "$log" 2>&1 || die "kayra provision (${from})"
address="$(awk '{for (i = 1; i <= NF; i++) if (index($i, "ansible_host=") == 1) print substr($i, 14)}' "servers/${server}/inventory.ini")"
echo "VM at ${address}"
# Multipass creates its private network on demand. Ask the provisioned VM
# for the gateway and bind the Git fixture only to that host interface.
host_ip="$(multipass exec "$vm_name" -- ip -4 route show default | awk 'NR == 1 && $1 == "default" && $2 == "via" { print $3 }')" ||
    die "reading the disposable VM gateway"
[ -n "$host_ip" ] || die "the disposable VM has no IPv4 gateway"
# ── The app's repository, served over git's smart HTTP (kayra clones shallow) ─
step "the fixture app's repository"
mkdir -p "$served"
mkdir -p "$repo"
# The app as the release knew it: a contract change between it and this
# checkout is the app's to make, in a commit of its own (step 3).
if git -C "$KAYRA_ROOT" cat-file -e "v${from}:test/lab/app" 2>/dev/null; then
    git -C "$KAYRA_ROOT" archive "v${from}" test/lab/app | tar -x -C "$work"
    cp -R "${work}/test/lab/app/." "$repo/"
else
    cp -R "${KAYRA_ROOT}/test/lab/app/." "$repo/"
fi
# The app as this checkout knows it.
adopt_checkout_app() {
    find "$repo" -mindepth 1 -maxdepth 1 ! -name .git -exec rm -rf {} +
    cp -R "${KAYRA_ROOT}/test/lab/app/." "$repo/"
}
git -C "$repo" init -q -b main
commit() { git -C "$repo" add -A && git -C "$repo" -c user.email=lab@kayra.test -c user.name=lab commit -qm "$1"; publish; }
publish() {
    rm -rf "${served}/lab/sample.git"
    git clone -q --bare "$repo" "${served}/lab/sample.git"
}
commit v1
port_file="${work}/git-port"
python3 "${KAYRA_ROOT}/test/lab/git-http.py" "$host_ip" 0 "$served" "$port_file" >> "$log" 2>&1 &
server_pid=$!
for _ in $(seq 1 50); do
    [ ! -s "$port_file" ] || break
    kill -0 "$server_pid" 2>/dev/null || die "the fixture HTTP server did not start"
    sleep 0.1
done
[ -s "$port_file" ] && kill -0 "$server_pid" 2>/dev/null || die "the fixture HTTP server did not start"
port="$(cat "$port_file")"
git clone -q --depth 1 "http://${host_ip}:${port}/lab/sample.git" "${work}/probe" || die "the app's repository is not served at http://${host_ip}:${port}/lab/sample.git"
[ "$(git -C "${work}/probe" rev-parse HEAD)" = "$(git -C "$repo" rev-parse HEAD)" ] && kill -0 "$server_pid" 2>/dev/null || die "the fixture HTTP server did not return this lab's repository"
rm -rf "${work}/probe"
echo "http://${host_ip}:${port}/lab/sample.git"

descriptor with-app > "servers/${server}/server.yml"
# Releases before http:// on multipass refuse the served repository: then the
# release sets up the platform only, and the app arrives with the upgrade.
app_at_release=true
if ! kayra_cmd validate "$server" >> "$log" 2>&1; then
    app_at_release=false
    descriptor without-app > "servers/${server}/server.yml"
    kayra_cmd validate "$server" >> "$log" 2>&1 || die "kayra ${from} refuses the lab fleet (${log})"
    echo "kayra ${from} cannot clone over http://: the app arrives with the upgrade"
fi

kayra_cmd deploy "$server" >> "$log" 2>&1 || die "kayra deploy (${from})"
first_deploy() {
    local before run
    before="$(newest_run)"
    push_hook
    run="$(await_run "$before")"
    [ "$(state_of "$run")" = success ] || die "the first deploy: ${run}"
    expect_serves v1
}
[ "$app_at_release" = false ] || first_deploy

# ── 2: the upgrade ──────────────────────────────────────────────────────────
step "2  the upgrade to this checkout ($(git -C "$KAYRA_ROOT" rev-parse --short HEAD))"
# In git, as a fleet is: what setup and apps record, kayra status compares with.
printf 'node_modules/\n.cache/\nterraform.tfstate*\n.terraform/\n' > .gitignore
fleet_commit() { git add -A && git -c user.name=lab -c user.email=lab@example.com -c commit.gpgsign=false commit -qm "$1"; }
git init -q -b main
fleet_commit "the lab's fleet"
waiting() { kayra_cmd status --json 2>> "$log" | jq -c '.servers[0].waiting | [.state, (.changes | map(.title))]'; }
rm -rf node_modules/@yunuseon/kayra
ln -s "$KAYRA_ROOT" node_modules/@yunuseon/kayra
if [ -f "$legacy_providers" ]; then
    rm "$legacy_providers"
    tofu -chdir="servers/${server}/terraform" init -upgrade -input=false >> "$log" 2>&1 ||
        die "upgrading the disposable fleet's OpenTofu providers"
fi
upgrade() {
    local upgraded ok
    upgraded="$(kayra_cmd "$1" "$server" 2>&1)" && ok=true || ok=false
    printf '%s\n' "$upgraded" >> "$log"
    grep -E '^(    )?(✓|✗|!)' <<< "$upgraded" || true
    [ "$ok" = true ] || die "kayra $1 after the upgrade"
}
if [ "$sops_fleet" = false ]; then
    sops_fleet=true
    to_sops
    descriptor "$([ "$app_at_release" = true ] && echo with-app || echo without-app)" > "servers/${server}/server.yml"
    echo "✓ the fleet's secrets moved to SOPS, as Upgrading to 0.21 says"
fi
[ "$app_at_release" = true ] || descriptor with-app > "servers/${server}/server.yml"
kayra_cmd plan "$server" >> "$log" 2>&1 || die "kayra plan after the upgrade, before its deploy (check mode)"
echo "✓ kayra plan: the upgraded playbook in check mode"
# Where the app contract changed since the release, the cutover an operator
# follows: the platform first (setup keeps the registrations the release
# wrote, and the old containers keep serving), then the app's own commit,
# then kayra deploy registers it from its new app.yml.
cutover=false
if [ "$app_at_release" = false ]; then
    adopt_checkout_app
    commit "v1: the app as this checkout knows it"
    upgrade deploy
    first_deploy
elif diff -rq -x .git "$repo" "${KAYRA_ROOT}/test/lab/app" > /dev/null; then
    upgrade deploy
else
    cutover=true
    echo "the app contract changed since ${from}: kayra setup first, kayra deploy after the app's own commit"
    upgrade setup
fi
running="$(kayra_cmd status --json | jq -r --arg name "$server" '.servers[] | select(.name == $name) | .kayra | select(.state == "recorded" and .version == .pin) | .version')"
[ -n "$running" ] || die "kayra status does not read back the kayra that set ${server} up: $(kayra_cmd status --json | jq -c '.servers[].kayra')"
echo "✓ kayra status: set up by kayra ${running}, the pin"
expect_serves v1

step "2a  the deployer refuses work while the host owns the app lock"
before="$(newest_run)"
multipass exec "$vm_name" -- sudo flock /opt/platform/removal-locks/sample.lock sh -c 'touch /tmp/kayra-app-lock-held; sleep 15' >> "$log" 2>&1 &
holder=$!
for _ in $(seq 1 25); do
    multipass exec "$vm_name" -- test -e /tmp/kayra-app-lock-held && break
    sleep 0.2
done
multipass exec "$vm_name" -- test -e /tmp/kayra-app-lock-held || die "the host did not acquire the fixture app lock"
if refused="$(ctl deploy sample 2>&1)"; then
    die "the deployer accepted work during a host app operation"
fi
grep -q 'being registered, removed or purged' <<< "$refused" || die "unexpected deploy refusal while the app lock is held"
[ "$(newest_run)" = "$before" ] || die "a refused deploy wrote a run record"
wait "$holder"
echo "✓ host app lock refused deployment before queuing a run"

# ── 3: the app as this checkout knows it; a new commit; the same again ─────
step "3  the app as this checkout knows it, a new commit by webhook, then the same commit again"
adopt_checkout_app
echo v2 > "${repo}/web/index.html"
commit "v2: the app as this checkout knows it"
before="$(newest_run)"
push_hook
run="$(await_run "$before")"
[ "$(state_of "$run")" = success ] || die "the v2 deploy: ${run}"
expect_serves v2
v2="$(awk '{print $3}' <<< "$run")"
if [ "$cutover" = true ]; then
    upgrade deploy
    expect_serves v2
fi
echo v3 > "${repo}/web/index.html"
commit v3
before="$run"
push_hook
run="$(await_run "$before")"
[ "$(state_of "$run")" = success ] || die "the v3 deploy: ${run}"
expect_serves v3
kayra_cmd app runs "$server" sample | grep "^  STATE  *COMMIT" > /dev/null || die "kayra app runs prints the deployer's answer undrawn"
echo "✓ kayra app runs draws the runs"
before="$run"
deployed="$(kayra_cmd app deploy "$server" sample 2>&1)" || { printf '%s\n' "$deployed" >> "$log"; die "kayra app deploy did not end in success"; }
printf '%s\n' "$deployed" >> "$log"
grep -q "✓ sample [0-9a-f]\{7\} deployed (run " <<< "$deployed" || die "kayra app deploy does not end with what it deployed"
grep -q "https://www.${domain}/" <<< "$deployed" || die "kayra app deploy does not say where the app answers"
echo "✓ kayra app deploy follows its run to the end: what it deployed, and where"
run="$(await_run "$before")"
[ "$(state_of "$run")" = success ] || die "deploying v3 again: ${run}"
kayra_cmd app logs "$server" sample | grep "CACHED localhost:5000/sample/web" > /dev/null || die "deploying the same commit again rebuilt the image"
echo "✓ the same commit again: CACHED"
runs="$(multipass exec "$vm_name" -- sudo docker inspect -f '{{.Config.Image}}' sample-web-1)"
[[ "$runs" =~ ^localhost:5000/sample/web:[0-9a-f]{12}@sha256:[0-9a-f]{64}$ ]] || die "the app's image is not named by its digest: ${runs}"
newest_record='/opt/platform/releases/sample/$(ls /opt/platform/releases/sample | sort | tail -1)'
multipass exec "$vm_name" -- sudo sh -c "grep -qxF 'WEB_IMAGE=${runs}' \"${newest_record}\"" || die "the release does not record the image that runs: ${runs}"
echo "✓ what runs is the image that was built, by its digest"
multipass exec "$vm_name" -- sudo docker run -d --name stray --label com.docker.compose.project=sample "${runs%%@*}" >> "$log" 2>&1 || die "could not start the stray container"
verified="$(kayra_cmd verify "$server" 2>&1)" && die "verify passes while another image runs for the app"
grep -q "stray runs another image than the live release's" <<< "$verified" || die "verify does not name the container with another image: ${verified}"
multipass exec "$vm_name" -- sudo docker rm -f stray >> "$log" 2>&1
echo "✓ verify names a container that runs another image"
kayra_cmd app logs "$server" sample | grep "ready  https://www.${domain}/  " > /dev/null || die "the deploy did not ask its route through Traefik"
echo "✓ readiness: www.${domain} answered through Traefik"

step "3a  an app that was stopped comes back when the deployer restarts"
before="$run"
multipass exec "$vm_name" -- sudo docker stop sample-web-1 >> "$log" 2>&1 || die "could not stop the fixture app"
multipass exec "$vm_name" -- sudo docker restart platform-deployer-1 >> "$log" 2>&1 || die "could not restart the lab deployer"
run="$(await_run "$before")"
[ "$(state_of "$run")" = success ] || die "the restore failed: ${run}"
case "$run" in *" restore "*) ;; *) die "the app restarted for a reason other than restore: ${run}" ;; esac
expect_serves v3
echo "✓ the stopped app runs again"

step "3b  changed config redeploys the live commit, once"
before="$run"
yq -i '.MODE = "updated"' "${fleet}/servers/${server}/apps/sample.yml"
upgrade apps
run="$(await_run "$before")"
[ "$(state_of "$run")" = success ] || die "the redeploy after a config change failed"
[ "$(awk '{print $3}' <<< "$run")" = "$(awk '{print $3}' <<< "$before")" ] ||
    die "the redeploy after a config change switched commits"
multipass exec "$vm_name" -- sudo docker exec sample-web-1 printenv MODE | grep -qx updated ||
    die "the live container has the old configuration"
upgrade apps
[ "$(newest_run)" = "$run" ] || die "an unchanged registration redeployed the app"
expect_serves v3
echo "✓ the changed config reached the same release, and an unchanged registration left it running"

# ── 4: a commit the policy refuses ──────────────────────────────────────────
step "4  a commit the compose policy refuses"
yq -i '.services.web.volumes = ["/etc:/host-etc"]' "${repo}/deploy/compose.yml"
commit "bind mount"
before="$run"
push_hook
run="$(await_run "$before")"
[ "$(state_of "$run")" = failure ] || die "the refused commit deployed: ${run}"
kayra_cmd app logs "$server" sample | grep "bind mount /etc -> /host-etc" > /dev/null || die "the refusal does not name the bind mount"
echo "✓ refused: bind mount /etc -> /host-etc"
expect_serves v3
kayra_cmd app rollback "$server" sample | grep " live$" > /dev/null || die "a refused commit replaced nothing, yet no release is called live"

v3="$(git -C "$repo" rev-parse HEAD~1)"
# A release that replaced v3 and did not come up: the run fails, v3 runs again by itself and is the live one.
expect_return() {
    local why="$1" shown
    before="$run"
    push_hook
    run="$(await_run "$before")"
    [ "$(state_of "$run")" = failure ] || die "${why}: the run did not fail: ${run}"
    expect_serves v3
    kayra_cmd app rollback "$server" sample | grep "${v3:0:7} .* live$" > /dev/null || die "${why}: the release that runs again is not called live"
    shown="$(kayra_cmd app logs "$server" sample)" || die "${why}: kayra app logs"
    grep -q "${v3:0:7}, the last good release, runs again" <<< "$shown" || die "${why}: the log does not say what runs now"
    grep -q "The last lines of its containers" <<< "$shown" || die "${why}: the log does not show the failed containers"
    echo "✓ ${why}: the run failed, and the last good release runs again"
}

step "4a  releases that fail once they have replaced the one before"
yq -i 'del(.services.web.volumes) | .services.web.healthcheck = {"test": ["CMD", "false"], "interval": "1s", "retries": 2}' "${repo}/deploy/compose.yml"
echo broken > "${repo}/web/index.html"
commit "never healthy"
expect_return "never healthy"
yq -i 'del(.services.web.healthcheck)' "${repo}/deploy/compose.yml"
yq -i '.routes[0].check = "/missing"' "${repo}/app.yml"
commit "starts, but never ready"
expect_return "starts, but never ready"
yq -i 'del(.routes[0].check)' "${repo}/app.yml"

# ── 5: rollback, GC, verify ─────────────────────────────────────────────────
step "5  rollback to v2, the registry GC, kayra verify"
ctl rollback sample | grep "^  ${v2}" > /dev/null || die "the deployer does not list v2 (${v2}) as an earlier release"
kayra_cmd app rollback "$server" sample | grep " live$" > /dev/null || die "kayra app rollback prints the releases undrawn"
echo "✓ kayra app rollback draws the releases"
before="$run"
kayra_cmd app rollback "$server" sample "$v2" >> "$log" 2>&1
run="$(await_run "$before")"
[ "$(state_of "$run")" = success ] || die "the rollback: ${run}"
expect_serves v2
kayra_cmd job "$server" gc >> "$log" 2>&1
for _ in $(seq 1 12); do
    kayra_cmd app logs "$server" gc 2>/dev/null | grep "Disk: .* free" > /dev/null && break
    sleep 5
done
kayra_cmd app logs "$server" gc | grep "Disk: .* free" > /dev/null || die "the registry GC did not run through"
echo "✓ the registry GC ran"
kayra_cmd job "$server" expiry >> "$log" 2>&1
for _ in $(seq 1 12); do
    kayra_cmd app logs "$server" expiry 2>/dev/null | grep "the certificate of www.* runs out on" > /dev/null && break
    sleep 5
done
kayra_cmd app logs "$server" expiry | grep "the certificate of www.* runs out on" || die "the expiry job did not read the app's certificate"
echo "✓ the expiry job read what runs out"
kayra_cmd verify "$server" || die "kayra verify after the scenario"

step "5a kayra status: what is merged and not on the server yet"
# The apps run and the setup it checks may be from different commits; deploy brings both to this one.
git diff --quiet || fleet_commit "what the steps above changed"
upgrade deploy
[ "$(waiting)" = '["known",[]]' ] || die "changes wait for a server that was just deployed: $(waiting)"
echo "# a change of the operator's" >> "servers/${server}/vars.yml"
fleet_commit "a setting, merged"
echo "not for this server" > README.md
fleet_commit "a change for no server"
[ "$(waiting)" = '["known",["a setting, merged"]]' ] || die "kayra status does not name the one merged change: $(waiting)"
echo "✓ kayra status names the merged change the server lacks, and only that"
drifted() { kayra_cmd drift "$server" --json 2>> "$log" > "${work}/drift.json" || true; cat "${work}/drift.json" >> "$log"; }
drifted
jq -e '.inStep' "${work}/drift.json" > /dev/null || die "kayra drift on a server nobody touched: $(jq -c .servers "${work}/drift.json")"
multipass exec "$vm_name" -- sudo sh -c 'echo "# by hand" >> /opt/platform/traefik/traefik.yml && cd /opt/platform && docker compose stop -t 2 registry' >> "$log" 2>&1
drifted
jq -e '.inStep == false and (.servers[0] | .result == "differs" and (.undeployed | map(.title)) == ["a setting, merged"] and any(.differences[]; .detail // "" | test("traefik.yml")) and any(.differences[]; .detail // "" | test("registry")))' "${work}/drift.json" > /dev/null ||
    die "kayra drift does not name what was changed by hand: $(jq -c .servers "${work}/drift.json")"
upgrade deploy
drifted
jq -e '.inStep' "${work}/drift.json" > /dev/null || die "kayra drift after the deploy that undid it: $(jq -c .servers "${work}/drift.json")"
echo "✓ kayra drift names a changed file and a stopped container; a deploy puts both right"

# ── 5b: two directories whose files only differ in content ──────────────────
step "5b an image is built from its own directory's files"
multipass exec "$vm_name" -- sudo docker exec -i platform-builder-1 bash -euo pipefail -s >> "$log" 2>&1 <<'EOF' || die "building the two images"
root="$(mktemp -d)"
cd "$root"
git init -q
for name in left right; do
    mkdir -p "$name/docker"
    printf 'FROM scratch\nCOPY file /file\nCMD ["/file"]\n' > "$name/Dockerfile"
    printf '%.4s\n' "${name}----" > "$name/file"
    printf '{"image": "labctx/%s", "dockerfile": "%s/Dockerfile", "context": "%s", "inputs": ["%s"]}' "$name" "$name" "$name" "$name" > "$name/docker/image.json"
done
git add .
git -c user.name=lab -c user.email=lab@example.com commit -qm lab
find . -name file -exec touch -d '2027-01-01T00:00:00Z' {} +
for name in left right; do bash /opt/kayra/scripts/platform/resolve-images.sh labctx "$root" --ensure "$name"; done
git rev-parse HEAD | cut -c1-12 > /tmp/labctx
rm -rf "$root"
EOF
for name in left right; do
    got="$(multipass exec "$vm_name" -- sudo bash -euo pipefail -c '
        image="localhost:5000/labctx/$1:$(docker exec platform-builder-1 cat /tmp/labctx)"
        docker pull -q "$image" >/dev/null
        id="$(docker create "$image")"
        docker cp "$id:/file" - | tar -xO
        docker rm "$id" >/dev/null' _ "$name")" || die "reading labctx/${name}"
    [ "$got" = "$(printf '%.4s' "${name}----")" ] || die "labctx/${name} was built with '${got}'"
done
echo "✓ two files alike but for their content each reach their own image"

# ── 5c–5e: what goes wrong around a deploy ─────────────────────────────────
# Waits until the app's last run is a success newer than $1; prints its line.
await_success() {
    local before="$1" line
    for _ in $(seq 1 40); do
        line="$(newest_run)"
        case "$line" in "$before"|"") ;; *" success "*) echo "$line"; return 0 ;; esac
        sleep 5
    done
    die "no run succeeded after: ${before}; the newest is ${line}"
}
on_vm() { multipass exec "$vm_name" -- sudo "$@"; }

step "5c the deployer dies in the middle of a deploy"
yq -i '.services.web.healthcheck = {"test": ["CMD", "sleep", "20"], "interval": "1s", "timeout": "40s"}' "${repo}/deploy/compose.yml"
echo killed > "${repo}/web/index.html"
commit "slow to get healthy"
before="$(newest_run)"
push_hook
for _ in $(seq 1 100); do
    on_vm sh -c 'grep -q "\"state\":\"running\".*\"replaced\":true" "$(ls -d /opt/platform/runs/sample/*/ | tail -1)meta.json"' && break
    sleep 1
done
on_vm sh -c 'kill -9 "$(docker inspect -f "{{.State.Pid}}" platform-deployer-1)"'
run="$(await_success "$before")"
case "$run" in *" restore "*) ;; *) die "the interrupted deploy was not resumed by the deployer itself: ${run}" ;; esac
ctl runs sample | sed -n 2p | grep -q " failure " || die "the interrupted run is not on record as failed"
expect_serves killed
echo "✓ the deployer came back and finished the deploy it had been killed in"

step "5d the server's disk is full"
on_vm sh -c 'fallocate -l "$(( ($(df --output=avail -B1 / | tail -1)) - 300 * 1048576 ))" /var/lab-fill'
yq -i 'del(.services.web.healthcheck)' "${repo}/deploy/compose.yml"
echo roomy > "${repo}/web/index.html"
commit "needs room"
before="$run"
push_hook
run="$(await_run "$before")"
[ "$(state_of "$run")" = failure ] || die "a deploy on a full disk: ${run}"
kayra_cmd app logs "$server" sample | grep "the server's disk is full" > /dev/null || die "the run does not say the disk is full"
expect_serves killed
# Not a byte left, and the deployer starts: it must come up and leave what runs alone.
on_vm sh -c 'dd if=/dev/zero of=/var/lab-fill-rest bs=1M 2>/dev/null || true; docker restart platform-deployer-1 >/dev/null'
sleep 40
[ "$(on_vm docker inspect -f '{{.State.Status}} {{.RestartCount}}' platform-deployer-1)" = "running 0" ] || die "the deployer does not survive a full disk"
expect_serves killed
on_vm rm -f /var/lab-fill /var/lab-fill-rest
before="$(newest_run)"
push_hook
run="$(await_success "$before")"
expect_serves roomy
echo "✓ a full disk refused the deploy and nothing else; with room again the same commit deployed"

step "5e the server reboots"
multipass restart "$vm_name" >> "$log" 2>&1 || die "multipass restart"
for _ in $(seq 1 60); do [ "$(serves || true)" = roomy ] && break; sleep 3; done
expect_serves roomy
verified="$(kayra_cmd verify "$server" 2>&1)" || { printf '%s\n' "$verified" >> "$log"; die "kayra verify after the reboot"; }
echo "✓ after a reboot everything runs again"

# ── 5f: who may log in ──────────────────────────────────────────────────────
step "5f operators: added, removed, and never locking out who runs it"
own_key="$(sed -n 's/.*ansible_ssh_private_key_file=\([^ ]*\).*/\1/p' "servers/${server}/inventory.ini")"
ssh-keygen -q -t ed25519 -N '' -C second@lab -f "${work}/second"
public() { ssh-keygen -y -f "$1" | cut -d' ' -f1,2; }
logs_in() { ssh -i "$1" -o IdentitiesOnly=yes -o IdentityAgent=none -o ControlPath=none -o BatchMode=yes -o ConnectTimeout=10 -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null "deploy@${address}" true >> "$log" 2>&1; }
cp "servers/${server}/vars.yml" "${work}/vars.before"
operators() {
    local each
    { cat "${work}/vars.before"; echo "operators:"; for each in "$@"; do printf '  %s: %s\n' "${each%%=*}" "$(public "${each#*=}")"; done; } > "servers/${server}/vars.yml"
}
accessed() { kayra_cmd access "$server" --json 2>> "$log" > "${work}/access.json" && access_exit=0 || access_exit=$?; cat "${work}/access.json" >> "$log"; }
logs_in "$own_key" || die "the lab's own key does not log in"
! logs_in "${work}/second" || die "a key nobody added logs in"
operators "lab=${own_key}" "second=${work}/second"
upgrade setup
logs_in "${work}/second" || die "an operator added to the list cannot log in"
accessed
[ "$access_exit" = 0 ] && jq -e '.onlyListed and ([.servers[0].ssh.keys[] | select(.account == "deploy") | .operator] | sort) == ["lab", "second"]' "${work}/access.json" > /dev/null ||
    die "kayra access does not name the two operators: $(jq -c . "${work}/access.json")"
operators "second=${work}/second"
refused="$(kayra_cmd setup "$server" 2>&1)" && die "a list without the key in use was applied"
printf '%s\n' "$refused" >> "$log"
grep "would lock you out" <<< "$refused" > /dev/null || die "the refusal does not say why"
logs_in "$own_key" || die "a refused list locked the lab out"
operators "lab=${own_key}"
upgrade setup
! logs_in "${work}/second" || die "an operator removed from the list still logs in"
multipass exec "$vm_name" -- sudo sh -c "echo '$(public "${work}/second") by-hand' > /home/deploy/.ssh/authorized_keys2 && chown deploy: /home/deploy/.ssh/authorized_keys2 && chmod 600 /home/deploy/.ssh/authorized_keys2" >> "$log" 2>&1
logs_in "${work}/second" || die "the key added by hand does not log in: the test proves nothing"
accessed
[ "$access_exit" = 1 ] && jq -e '.servers[0].result == "extra" and any(.servers[0].ssh.keys[]; .operator == null and .comment == "by-hand")' "${work}/access.json" > /dev/null ||
    die "kayra access misses a key added by hand: $(jq -c . "${work}/access.json")"
upgrade setup
! logs_in "${work}/second" || die "a key added by hand outlives kayra setup"
accessed
[ "$access_exit" = 0 ] || die "kayra access after the setup that removed it: $(jq -c . "${work}/access.json")"
fleet_commit "who may log in"
upgrade deploy
drifted
jq -e '.inStep' "${work}/drift.json" > /dev/null || die "kayra drift with operators set: $(jq -c .servers "${work}/drift.json")"
echo "✓ operators get in and out with the list, and a list that would lock out its author is refused"

# ── 6: a server that takes no webhooks ─────────────────────────────────────
step "6  webhooks: false — no /hook, and the poll alone deploys a push"
yq -i '.webhooks = false | .deploy_poll = "*/2 * * * *"' "${fleet}/servers/${server}/vars.yml"
verified="$(kayra_cmd deploy "$server" 2>&1)" || { printf '%s\n' "$verified" >> "$log"; die "kayra deploy with webhooks: false"; }
printf '%s\n' "$verified" >> "$log"
grep -q "webhooks are off: /hook is not served" <<< "$verified" || die "verify does not see /hook gone"
echo "✓ webhooks: false serves no /hook, and verify knows it"
echo v4 > "${repo}/web/index.html"
commit v4
before="$run"
run="$(await_run "$before")"
[ "$(state_of "$run")" = success ] || die "the polled deploy of v4: ${run}"
grep -q " poll " <<< "$run" || die "v4 deployed, but not by the poll: ${run}"
expect_serves v4
echo "✓ a push with no webhook deployed by deploy_poll"

# ── 7: what the fleet sets up itself ────────────────────────────────────────
step "7  the server's own setup.yml, beside the platform and then as kind custom"
own="${fleet}/servers/${server}"
mkdir -p "${fleet}/roles/greeter/tasks"
cat > "${fleet}/roles/greeter/tasks/main.yml" <<'EOF'
---
- name: Write the greeting
  ansible.builtin.copy:
    content: "{{ greeter.text }} {{ greeter_secret }}\n"
    dest: /opt/greeting
    mode: "0600"
  diff: false
EOF
cat > "${own}/setup.yml" <<'EOF'
---
- name: What this server runs besides the platform
  hosts: servers
  become: true
  vars_files:
    - "{{ server_dir }}/../defaults.yml"
    - "{{ server_dir }}/vars.yml"
    - "{{ lookup('ansible.builtin.env', 'KAYRA_SECRETS') }}"
  roles: [greeter]
EOF
yq -i '.greeter.text = "hello"' "${own}/vars.yml"
(cd "$fleet" && SOPS_AGE_KEY_FILE="${work}/age-key.txt" sops set "servers/${server}/secrets.yml" '["greeter_secret"]' '"from-the-fleet"')
# Silenced inside the VM: multipass exec never returns once it has output to write to this Mac's /dev/null.
greeting() { multipass exec "$vm_name" -- sudo sh -c 'cat /opt/greeting 2>/dev/null || true'; }
kayra_cmd validate "$server" >> "$log" 2>&1 || die "kayra validate refuses what the server's own setup uses"
yq '.greter = {}' "${own}/vars.yml" > "${work}/vars-typo.yml"
cp "${own}/vars.yml" "${work}/vars.yml"
cp "${work}/vars-typo.yml" "${own}/vars.yml"
refused="$(kayra_cmd validate "$server" 2>&1)" && die "a setting nothing uses was accepted"
grep -q "'greter' is not a setting, and neither setup.yml nor the fleet's roles use it" <<< "$refused" || die "unexpected refusal: ${refused}"
cp "${work}/vars.yml" "${own}/vars.yml"
echo "✓ validate takes what setup.yml uses, and refuses what nothing does"
planned="$(kayra_cmd plan "$server" 2>&1)" || { printf '%s\n' "$planned" >> "$log"; die "kayra plan with a setup.yml"; }
printf '%s\n' "$planned" >> "$log"
grep -q "Write the greeting" <<< "$planned" || die "kayra plan does not show the fleet's own change"
[ -z "$(greeting)" ] || die "kayra plan changed the server"
echo "✓ kayra plan shows the fleet's own change and makes none"
upgrade setup
[ "$(greeting)" = "hello from-the-fleet" ] || die "the server's own setup.yml did not run: '$(greeting)'"
expect_serves v4
echo "✓ setup.yml ran beside the platform"
sed 's/^kind: platform/kind: custom/' <<< "$(descriptor without-app)" > "${own}/server.yml"
yq -i 'del(.authelia_policy, .webhooks, .deploy_poll) | .kayra_dir = "/opt/own/.kayra" | .greeter.text = "goodbye"' "${own}/vars.yml"
customised="$(kayra_cmd setup "$server" 2>&1)" || { printf '%s\n' "$customised" >> "$log"; die "kayra setup of a custom server"; }
printf '%s\n' "$customised" >> "$log"
! grep -q "platform.yml" <<< "$customised" || die "a custom server ran the platform's playbook"
[ "$(greeting)" = "goodbye from-the-fleet" ] || die "the custom server's setup.yml did not run: '$(greeting)'"
running="$(kayra_cmd status --json | jq -r --arg name "$server" '.servers[] | select(.name == $name) | .kayra | select(.state == "recorded" and .version == .pin) | .version')"
[ -n "$running" ] && multipass exec "$vm_name" -- sudo test -f /opt/own/.kayra/version || die "kayra status does not read a custom server's kayra_dir"
echo "✓ kind custom: its own setup.yml alone, and kayra's file where kayra_dir says"

passed=true
step "the upgrade from ${from} holds"
