#!/usr/bin/env bash
# Can Ansible get into a home machine (target: home)? If not, say why, in the
# terms of the failures seen there, before Ansible's UNREACHABLE does not.
#
# Usage: FLEET_ROOT=<fleet> bash scripts/local/home-reach.sh <server-name>
set -euo pipefail

FLEET_ROOT="${FLEET_ROOT:?the directory of the fleet (servers/), set by kayra}"
name="${1:?Usage: home-reach.sh <server-name>}"
inv="${FLEET_ROOT}/servers/${name}/inventory.ini"
field() { sed -n "s/.*${1}=\([^ ]*\).*/\1/p" "$inv" | head -1; }
host="$(field ansible_host)"
user="$(field ansible_user)"
key="$(field ansible_ssh_private_key_file)"
port="$(field ansible_port)"

if out="$(ssh -o BatchMode=yes -o ConnectTimeout=5 -o StrictHostKeyChecking=accept-new \
    -p "${port:-22}" -i "${key/#\~/$HOME}" "${user}@${host}" true 2>&1)"; then
  exit 0
fi

echo "ERROR: cannot SSH into ${name} (${user}@${host}):" >&2
echo "$out" | grep -v '^\*\*' | sed 's/^/  /' >&2
case "$out" in
  *"Connection refused"*)
    echo "  Nothing listens on port ${port:-22}: is sshd running? Some devices switch it off again after a while." >&2 ;;
  *"Permission denied"*)
    echo "  The key is refused. Is it in the agent? ssh-add ${key}" >&2
    echo "  If it is: sshd ignores a ~/.ssh others may write to. On ${name}:" >&2
    echo "    chmod 755 ~ && chmod 700 ~/.ssh && chmod 600 ~/.ssh/authorized_keys" >&2 ;;
  *"timed out"*|*"No route to host"*|*"not known"*)
    echo "  ${host} does not answer: is the machine on, and is this Mac on the home network?" >&2 ;;
esac
exit 1
