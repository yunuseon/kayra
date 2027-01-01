#!/usr/bin/env bash
# Runs scripts/local/monitor-endpoints.sh against a fixture fleet (a platform
# server with an app, two custom ones) and holds its output to expected.json.
# Needs yq and jq; no network.
#   bash ci/tests/monitor/run.sh
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
script="${here}/../../../scripts/local/monitor-endpoints.sh"

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
fleet="${tmp}/fleet"
mkdir -p "${fleet}/servers/"{shop,gateway,box} "${fleet}/.cache/apps/shop/.git"
cat > "${fleet}/servers/shop/server.yml" <<'YAML'
kind: platform
target: hetzner
domain: shop.test
apps:
  - {name: shop, repo: https://github.com/example/shop.git, ref: main, path: .}
YAML
cat > "${fleet}/.cache/apps/shop/app.yml" <<'YAML'
name: shop
compose: [compose.yml]
routes:
  - {host: www, service: web, port: 3000}
  - {host: api, path: /signup, service: api, port: 3000}
YAML
printf 'kind: custom\ntarget: hetzner\ndomain: gateway.test\n' > "${fleet}/servers/gateway/server.yml"
cat > "${fleet}/servers/gateway/vars.yml" <<'YAML'
monitor:
  watch: [shop]
  extra:
    - {name: photos, url: "https://photos.box.test/", server: box, conditions: ["[STATUS] < 500"]}
YAML
printf 'kind: custom\ntarget: home\ndomain: box.test\n' > "${fleet}/servers/box/server.yml"
printf 'apex_redirect: www\nredirect_domains: {shop.de: www}\nmonitor:\n  extra:\n    - {name: git, group: gateway, url: "https://git.gateway.test/", server: gateway}\n' > "${fleet}/servers/shop/vars.yml"
echo 'shop ansible_host=192.0.2.9 ansible_user=deploy' > "${fleet}/servers/shop/inventory.ini"
echo 'gateway ansible_host=192.0.2.1 ansible_user=deploy' > "${fleet}/servers/gateway/inventory.ini"
echo 'box ansible_host=10.0.0.2 ansible_user=deploy' > "${fleet}/servers/box/inventory.ini"

status=0
for server in gateway shop; do
    got="$(FLEET_ROOT="$fleet" bash "$script" "$server" | jq -S .)"
    want="$(jq -S ".${server}" "${here}/expected.json")"
    if [ "$got" = "$want" ]; then echo "  ✓ ${server}"; else echo "  ✗ ${server}"; diff <(echo "$want") <(echo "$got") || true; status=1; fi
done
if FLEET_ROOT="$fleet" bash "$script" box 2>/dev/null | jq -e '.monitor_endpoints == []' >/dev/null; then echo "  ✓ box: no monitor, nothing"; else echo "  ✗ box"; status=1; fi
mkdir -p "${fleet}/servers/own"
printf 'kind: custom\ntarget: home\ndomain: own.test\n' > "${fleet}/servers/own/server.yml"
echo 'own ansible_host=10.0.0.3 ansible_user=deploy' > "${fleet}/servers/own/inventory.ini"
printf 'monitor:\n  watch: [own]\n' > "${fleet}/servers/box/vars.yml"
if said="$(FLEET_ROOT="$fleet" bash "$script" box 2>&1)"; then echo "  ✗ a watched custom server passes, watching nothing"; status=1
elif grep -q 'monitor.extra, each with server: own' <<< "$said"; then echo "  ✓ a watched custom server is refused, and told where its pages go"
else echo "  ✗ a watched custom server: ${said}"; status=1; fi
printf 'monitor:\n  watch: [nowhere]\n' > "${fleet}/servers/box/vars.yml"
if FLEET_ROOT="$fleet" bash "$script" box >/dev/null 2>&1; then echo "  ✗ an unknown watched server passes"; status=1; else echo "  ✓ an unknown watched server is refused"; fi
exit "$status"
