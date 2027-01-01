#!/usr/bin/env bash
# =============================================================================
# blue-green-policy.sh <app> <blue_green> <routes> < config.json
#
# Admission for an app that deploys blue/green (app.yml `blue_green`, as
# JSON), run after compose-policy.sh on the same resolved config. During such
# a deploy two copies of the app run at once; this refuses what would break
# then, or what nobody has said anything about: a worker running twice, two
# copies writing to one volume. Prints one line per problem and exits 1 if
# there is any. What it cannot see is the app's promise: that the old code
# lives with the new release's migrations, or `overlap: false`.
# =============================================================================
set -euo pipefail

usage="Usage: blue-green-policy.sh <app> <blue_green> <routes> < config.json"
app="${1:?$usage}"
spec="${2:?$usage}"
routes="${3:?$usage}"

jq -r --arg app "$app" --argjson spec "$spec" --argjson routes "$routes" '
  (.services // {}) as $services |
  (.networks // {}) as $networks |
  ($spec.services // {}) as $listed |
  ([$routes[].service] | unique) as $routed |
  def placement: $listed[.] // "copied";
  def dependencies: ($services[.].depends_on // {}) | keys;
  def checked: (.healthcheck // null) != null and (.healthcheck.disable // false | not);

  (if ($routed | length) == 0 then "no routes: there is nothing to switch from one copy to the next" else empty end),

  ($listed | keys[] | select($services[.] == null)
    | "service \(.): listed, but not in the compose files"),

  ($services | to_entries[] | .key as $name | .value as $service | ($name | placement) as $where |
    (
      (if ($routed | index($name)) then
        (if $where != "copied" then "has a route, so it must be copied, not \($where)" else empty end),
        (if ($service | checked | not) and ([$routes[] | select(.service == $name and .check != null)] | length == 0)
          then "has a route, but neither a healthcheck nor a route with a check: nothing says when it may take over" else empty end)
      elif $listed[$name] == null then
        "has no route: list it as copied (two may run at once), stable (one, shared by both copies) or single (never two at once)"
      else empty end),
      (if $where != "stable" then
        ($service.volumes // [] | .[] | select(.type == "volume" and (.source // "") != "")
          | "volume \(.source): two copies would write to it; only a stable service may keep data"),
        ($name | dependencies[] | select($where == "copied" and placement == "single")
          | "depends on \(.), which is single and starts only once this copy is live")
      else
        ($name | dependencies[] | select(placement != "stable")
          | "is stable, but depends on \(.), which is not"),
        ($services | keys[] | select(placement != "stable") | select($name == "\(.)-blue" or $name == "\(.)-green")
          | "\(.) is called that in its copy: rename one of them")
      end)
    ) | "service \($name): \(.)"
  ),

  ($networks | to_entries[] |
    (select(.value.external) | "network \(.key): external; each copy needs its own"),
    (select((.value.ipam.config // []) | length > 0) | "network \(.key): fixed addresses; two copies cannot both have them"))
' | { problems=$(cat); [ -z "$problems" ] || { sed 's/^/blue_green: /' <<< "$problems"; exit 1; }; }
