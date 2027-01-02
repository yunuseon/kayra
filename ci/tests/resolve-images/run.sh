#!/usr/bin/env bash
# What resolve-images.sh --ensure hands BuildKit, with curl and buildctl
# stubbed: no two builds may be given files of the same time. BuildKit takes a
# file for one it was sent before, from any directory, when path, size and time
# agree, so an image was once built with another image's file. That BuildKit
# then does tell them apart is the upgrade lab's to show (step 5a).
# Needs GNU touch and date, as the builder has: not for a Mac.
# Usage: bash ci/tests/resolve-images/run.sh
set -euo pipefail

script="$(cd "$(dirname "$0")/../../.." && pwd)/scripts/platform/resolve-images.sh"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
mkdir "$work/bin" "$work/shop"
printf '#!/bin/sh\nprintf "%%s" "${FOUND:-404 }"\n' > "$work/bin/curl"
cat > "$work/bin/buildctl" <<'EOF'
#!/bin/bash
while [ $# -gt 0 ]; do
    case "$1" in
        context=*) find "${1#context=}" -name file -exec stat -c %.9Y {} + >> "$TIMES" ;;
        --metadata-file) printf '{"containerimage.digest": "%s"}' "$DIGEST" > "$2" ;;
    esac
    shift
done
echo "BUILT a line of the app's own build"
EOF
chmod +x "$work/bin/"*

cd "$work/shop"
git init -q
for name in admin web; do
    mkdir -p "$name/docker"
    echo "$name" > "$name/file"
    printf '{"image": "shop/%s", "dockerfile": "%s/Dockerfile", "context": "%s", "inputs": ["%s"]}' "$name" "$name" "$name" "$name" > "$name/docker/image.json"
done
git add .
git -c user.name=t -c user.email=t@example.com commit -qm fixture
find . -name file -exec touch -d '2027-01-01T00:00:00Z' {} +

digest="sha256:$(printf "%064d" 7)"
for name in admin web; do
    DIGEST="$digest" TIMES="$work/times" BUILDKIT_HOST=tcp://none PATH="$work/bin:$PATH" bash "$script" shop "$work/shop" --ensure "$name" > "$work/said" 2> /dev/null
    [[ "$(cat "$work/said")" =~ ^BUILT\ localhost:5000/shop/${name}:[0-9a-f]{12}@${digest}$ ]] || { echo "✗ a build does not end with the digest it pushed: $(cat "$work/said")" >&2; exit 1; }
done
echo "✓ a build answers with its image's digest alone; the app's own output stays apart"
ensure_web() { PATH="$work/bin:$PATH" TIMES="$work/more" BUILDKIT_HOST=tcp://none bash "$script" shop "$work/shop" --ensure web; }
[[ "$(FOUND="200 $digest" ensure_web)" =~ ^CACHED\ .*@${digest}$ ]] || { echo "✗ an image already there is not named by its digest" >&2; exit 1; }
echo "✓ an image the registry has is named by its digest"
if FOUND="200 " ensure_web > /dev/null 2>&1 || DIGEST="" ensure_web > /dev/null 2>&1; then echo "✗ an image without a digest passed" >&2; exit 1; fi
echo "✓ an image without a digest fails the build"
[ "$(wc -l < "$work/times")" -eq 2 ] || { echo "✗ not every build was given its file" >&2; exit 1; }
[ "$(sort -u "$work/times" | wc -l)" -eq 2 ] || { echo "✗ two directories' files have the same time: $(head -1 "$work/times")" >&2; exit 1; }
echo "✓ two directories checked out in the same instant reach BuildKit with a time each"
