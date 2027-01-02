#!/usr/bin/env bash
# Runs scripts/platform/registry-gc.sh against stubs of docker, curl, buildctl
# and df that log what they are asked: which releases' images stay in the
# registry, and which of the host's images may go.
# Needs bash and jq.
#   bash ci/tests/registry-gc/run.sh
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
script="${here}/../../../scripts/platform/registry-gc.sh"
failed=0

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
mkdir -p "${tmp}/bin" "${tmp}/platform/apps" "${tmp}/platform/releases/shop"
echo '{}' > "${tmp}/platform/apps/shop.json"
echo '{}' > "${tmp}/platform/apps/new.json"
echo 'WEB_IMAGE=localhost:5000/shop/web:v1@sha256:1' > "${tmp}/platform/releases/shop/20270101-v1.env"
echo 'WEB_IMAGE=localhost:5000/shop/web:v2@sha256:2' > "${tmp}/platform/releases/shop/20270102-v2.env"

cat > "${tmp}/bin/docker" <<'STUB'
#!/usr/bin/env bash
echo "docker $*" >> "$CALLS"
case "$*" in
    "ps -a --format {{.Image}}") echo "localhost:5000/shop/web:running@sha256:0" ;;
    "ps -aq"*) echo registry-id ;;
    "image prune"*) echo "Total reclaimed space: 1GB" ;;
esac
STUB
cat > "${tmp}/bin/curl" <<'STUB'
#!/usr/bin/env bash
url="${!#}"
case "$*" in *"-X DELETE"*) echo "delete ${url##*/v2/}" >> "$CALLS"; exit ;; esac
case "$url" in
    */_catalog*) echo '{"repositories": ["shop/web", "new/web"]}' ;;
    */tags/list) echo '{"tags": ["v1", "v2", "running", "orphan", "same-as-v2"]}' ;;
    */manifests/same-as-v2) echo "Docker-Content-Digest: sha256:v2" ;;
    */manifests/*) echo "Docker-Content-Digest: sha256:${url##*/}" ;;
esac
STUB
cat > "${tmp}/bin/buildctl" <<'STUB'
#!/usr/bin/env bash
echo "Total: 0B"
STUB
cat > "${tmp}/bin/df" <<'STUB'
#!/usr/bin/env bash
printf 'Filesystem 1024-blocks Used Available Capacity Mounted on\noverlay 1000 0 %s 0%% /\n' "$AVAILABLE"
STUB
chmod +x "${tmp}/bin/"*
export PATH="${tmp}/bin:${PATH}" CALLS="${tmp}/calls" PLATFORM_DIR="${tmp}/platform" RENOVATE_IMAGE=renovate/renovate:44.1.0

run() { : > "$CALLS"; status=0; AVAILABLE="$1" KEEP_RELEASES="${2:-10}" bash "$script" > "${tmp}/out" 2>&1 || status=$?; }
expect() { if [ "$2" = "$3" ]; then echo "  ✓ $1"; else echo "  ✗ $1: got '$2', want '$3'"; failed=1; fi; }
deleted() { sed -n 's#^delete .*/sha256:##p' "$CALLS" | paste -sd' ' -; }
pruned() { sed -n 's#^docker image prune -f --filter label!=org.opencontainers.image.version=44.1.0 ##p' "$CALLS" | paste -sd'|' -; }

run 500
expect "the releases' images and the running one stay, and a digest one of them shares" "$status $(deleted)" "0 orphan"
expect "the registry is started again after its blobs are collected" "$(grep -cE '^docker (stop|start) registry-id' "$CALLS")" 2
expect "unused images go after a week, untagged ones after a day, this kayra's Renovate never" "$(pruned)" "--filter until=24h|-a --filter until=168h"
expect "the log ends with what is free" "$(tail -n 1 "${tmp}/out")" "Disk: 50% free"

run 200
expect "20% free is not low" "$(pruned)" "--filter until=24h|-a --filter until=168h"
run 199
expect "below it, every unused image goes after a day" "$(pruned)" "--filter until=24h|-a --filter until=24h"

run 500 1
expect "a release beyond those kept loses its image" "$status $(deleted)" "0 v1 orphan"

exit "$failed"
