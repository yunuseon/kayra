#!/usr/bin/env bash
# What resolve-images.sh --ensure asks BuildKit for, with curl and buildctl
# stubbed: every build context under a name of its own. BuildKit takes files
# under one name for the same when path, size and time agree, so two
# directories sharing a name once shared a file.
# Usage: bash ci/tests/resolve-images/run.sh
set -euo pipefail

script="$(cd "$(dirname "$0")/../../.." && pwd)/scripts/platform/resolve-images.sh"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
mkdir "$work/bin"
printf '#!/bin/sh\nprintf 404\n' > "$work/bin/curl"
# shellcheck disable=SC2016  # the stub expands it
printf '#!/bin/sh\nprintf "%%s\\n" "$@" > "$CALL"\n' > "$work/bin/buildctl"
chmod +x "$work/bin/"*

repository() {
    local app="$1" name
    mkdir -p "$work/$app"
    git -C "$work/$app" init -q
    for name in web admin; do artifact "$app" "$name" "$name"; done
    for name in api jobs; do artifact "$app" "$name" .; done
    git -C "$work/$app" add .
    git -C "$work/$app" -c user.name=t -c user.email=t@example.com commit -qm fixture
}
artifact() {
    mkdir -p "$work/$1/$2/docker"
    printf '{"image": "%s/%s", "dockerfile": "%s/Dockerfile", "context": "%s", "inputs": ["%s"]}' "$1" "$2" "$2" "$3" "$2" > "$work/$1/$2/docker/image.json"
}
# The name one build gives its context; fails unless the directory and the frontend go by the same.
context_name() {
    local app="$1" artifact="$2" directory="$3" name
    CALL="$work/call" BUILDKIT_HOST=tcp://none PATH="$work/bin:$PATH" bash "$script" "$app" "$work/$app" --ensure "$artifact" > /dev/null
    name="$(sed -n 's/^contextkey=//p' "$work/call")"
    [ -n "$name" ] && grep -qxF "${name}=$work/$app/${directory}" "$work/call" || { echo "✗ ${app}/${artifact}: no context named by contextkey" >&2; cat "$work/call" >&2; exit 1; }
    echo "$name"
}
names() {
    local what="$1" want="$2" count
    shift 2
    count="$(printf '%s\n' "$@" | sort -u | grep -c .)"
    [ "$count" = "$want" ] || { echo "✗ ${what}: $*" >&2; exit 1; }
    echo "✓ ${what}"
}

repository shop
repository blog
web="$(context_name shop web web)"
admin="$(context_name shop admin admin)"
api="$(context_name shop api .)"
jobs="$(context_name shop jobs .)"
blog="$(context_name blog web web)"
names "two directories of an app have a name each" 2 "$web" "$admin"
names "two images of one directory share its name" 1 "$api" "$jobs"
names "the same path in another app has another name" 2 "$web" "$blog"
