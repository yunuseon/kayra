#!/usr/bin/env bash
# The fleet's commit a setup or apps run deploys, as Ansible's fleet_commit:
# the server records it, and `kayra status` counts the merged changes since.
# Empty in a fleet that is no git repository, which records nothing.
#
# Usage: FLEET_ROOT=<fleet> bash scripts/local/fleet-commit.sh
set -euo pipefail

FLEET_ROOT="${FLEET_ROOT:?the directory of the fleet (servers/), set by kayra}"
echo "fleet_commit=$(git -C "$FLEET_ROOT" rev-parse --verify -q HEAD 2>/dev/null || true)"
