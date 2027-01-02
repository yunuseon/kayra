#!/usr/bin/env bash
# shellcheck disable=SC2154  # read_manifest assigns its variables via printf -v
# =============================================================================
# resolve-images.sh <app> <app-root> --plan | --ensure <artifact>
#
# Content-addressed image plan and build for any app. Every
# <app-root>/**/docker/image.json is an artifact, named after the directory
# that holds docker/:
#   { "image": "<app>/<name>", "dockerfile": "...", "context": "...",
#     "inputs": ["...", ...] }        all paths relative to <app-root>
#
# Two modes, because the builder has to know what it is about to do before it can
# show progress through it:
#   --plan            One TSV row per artifact: name, env var, image ref.
#                     Pure git — no registry, no daemon, no side effects.
#   --ensure <name>   Build and push that artifact if its tag is missing from
#                     the registry. Its last line of stdout is CACHED or BUILT
#                     and the ref with the image's digest, which is what the
#                     deploy runs: a tag can come to name another image.
#
# Tag = SHA of the last commit touching any declared input: same inputs, same
# content, same tag, no rebuild — on any branch.
#
# Builds go through buildkitd (BUILDKIT_HOST), never a docker daemon. Two
# registry names for the same storage:
#   REGISTRY_PUSH_HOST  registry:5000   reachable from containers (buildkit)
#   REGISTRY            localhost:5000  reachable from the host daemon (compose)
#
# Requires: git, jq; --ensure also curl and buildctl.
# =============================================================================
set -euo pipefail

app="${1:?Usage: $0 <app> <app-root> --plan | --ensure <artifact>}"
root="${2:?}"
shift 2
REGISTRY="${REGISTRY:-localhost:5000}"
REGISTRY_PUSH_HOST="${REGISTRY_PUSH_HOST:-registry:5000}"

manifests() {
    find "$root" -path '*/node_modules' -prune -o -path '*/docker/image.json' -print | sort
}

# Sets: image dockerfile context tag ref push_ref var_name
# (printf -v assigns them, which shellcheck cannot follow: see SC2154 above.)
read_manifest() {
    local manifest="$1" field
    for field in image dockerfile context; do
        printf -v "$field" '%s' "$(jq -er ".${field}" "$manifest")"
    done
    # The registry has one namespace per app; an app may only name images in its own.
    case "$image" in
        "${app}/"*) ;;
        *) echo "ERROR: ${manifest}: image ${image} is outside the ${app}/ namespace" >&2; return 1 ;;
    esac

    local inputs=() input
    while IFS= read -r input; do inputs+=("$input"); done < <(jq -r '.inputs[]' "$manifest")
    tag=$(git -C "$root" rev-list -1 HEAD -- "${inputs[@]}" | cut -c1-12)
    [ -n "$tag" ] || { echo "ERROR: ${manifest}: no commit touches its inputs" >&2; return 1; }

    ref="${REGISTRY}/${image}:${tag}"
    push_ref="${REGISTRY_PUSH_HOST}/${image}:${tag}"
    # shop/storefront -> STOREFRONT_IMAGE
    var_name="$(basename "$image" | tr '[:lower:]-' '[:upper:]_')_IMAGE"
}

artifact_name() { basename "$(dirname "$(dirname "$1")")"; }

plan() {
    local manifest
    for manifest in $(manifests); do
        read_manifest "$manifest"
        printf '%s\t%s\t%s\n' "$(artifact_name "$manifest")" "$var_name" "$ref"
    done
}

ensure() {
    local manifest
    # .../<artifact>/docker/image.json
    manifest=$(manifests | awk -F/ -v name="$1" '$(NF-2) == name')
    [ -n "$manifest" ] || { echo "ERROR: no artifact $1 under ${root}" >&2; return 1; }
    read_manifest "$manifest"

    # Every manifest type a push may leave, as registry-gc.sh asks: BuildKit
    # pushes OCI manifests, and the registry answers 404 to a request that does
    # not accept the type it holds — every image would look missing.
    local found metadata digest
    found=$(curl -s -o /dev/null -w '%{http_code} %header{docker-content-digest}' \
        -H 'Accept: application/vnd.oci.image.index.v1+json' \
        -H 'Accept: application/vnd.oci.image.manifest.v1+json' \
        -H 'Accept: application/vnd.docker.distribution.manifest.list.v2+json' \
        -H 'Accept: application/vnd.docker.distribution.manifest.v2+json' \
        "http://${REGISTRY_PUSH_HOST}/v2/${image}/manifests/${tag}" || true)
    if [ "${found%% *}" = "200" ]; then
        print_result CACHED "${found#* }"
        return
    fi

    : "${BUILDKIT_HOST:?BUILDKIT_HOST is required (e.g. tcp://buildkitd:1234)}"
    echo "BUILDING ${image} -> ${push_ref}" >&2
    # BuildKit keeps one copy of the files it was sent, for every directory of
    # every app, and is sent only those whose size or time differ from it. So a
    # directory's files get a time no other's have: checked out in the same
    # instant, another's of the same path and size would pass for this one's.
    find "${root}/${context}" -type f -exec touch -d "@$(date +%s.%N)" {} +
    metadata="$(mktemp)"
    buildctl build \
        --frontend dockerfile.v0 \
        --local context="${root}/${context}" \
        --local dockerfile="$(dirname "${root}/${dockerfile}")" \
        --opt filename="$(basename "$dockerfile")" \
        --output "type=image,name=${push_ref},push=true,registry.insecure=true" \
        --metadata-file "$metadata" >&2
    digest="$(jq -r '."containerimage.digest" // ""' "$metadata")"
    rm -f "$metadata"
    print_result BUILT "$digest"
}

print_result() {
    [[ "$2" =~ ^sha256:[0-9a-f]{64}$ ]] || { echo "ERROR: ${ref} has no digest (${2:-none given})" >&2; return 1; }
    echo "$1 ${ref}@$2"
}

case "${1:-}" in
    --plan) plan ;;
    --ensure) ensure "${2:?--ensure needs an artifact name}" ;;
    *) echo "Usage: $0 <app> <app-root> --plan | --ensure <artifact>" >&2; exit 2 ;;
esac
