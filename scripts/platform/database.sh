#!/usr/bin/env bash
# =============================================================================
# database.sh dump <container> <database> <file>
# database.sh load <container> <database> <file>
# database.sh swap <container> <database>
#
# An app's Postgres, dumped and restored from inside its own container: the
# official image lets its superuser in over the local socket, so no password
# passes through here. Run by the deployer (runs/databases.ts).
#
#   dump  into <file>, which appears whole or not at all
#   load  <file> into <database>_restored, beside the one in use
#   swap  <database>_restored takes <database>'s name at once; what the app
#         used until now stays as <database>_before_restore, until the next one
#
# A dump holds the database's objects and who owns them, not the roles
# themselves: the app creates those as it first starts.
# =============================================================================
set -euo pipefail

action="${1:?}" container="${2:?}" database="${3:?}"
fail() { echo "database ${database}: $*" >&2; exit 1; }

# A Postgres program as the container's superuser, whose name only it knows.
# shellcheck disable=SC2016 # read in the container
postgres() { docker exec -i "$container" sh -c 'program=$1; shift; exec "$program" --username="${POSTGRES_USER:-postgres}" "$@"' sh "$@"; }

case "$action" in
    dump)
        file="${4:?}"
        umask 077
        mkdir -p "$(dirname "$file")"
        trap 'rm -f "${file}.part"' EXIT
        postgres pg_dump --format=custom --dbname="$database" < /dev/null > "${file}.part"
        mv "${file}.part" "$file"
        echo "${database}: dumped, $(wc -c < "$file" | xargs) bytes"
        ;;
    load)
        file="${4:?}"
        owner="$(postgres psql --no-psqlrc --dbname=template1 --tuples-only --no-align \
            --command="select pg_get_userbyid(datdba) from pg_database where datname = '${database}'" < /dev/null)"
        [ -n "$owner" ] || fail "there is none by that name"
        postgres dropdb --maintenance-db=template1 --if-exists "${database}_restored" < /dev/null
        postgres createdb --maintenance-db=template1 --template=template0 --owner="$owner" "${database}_restored" < /dev/null
        postgres pg_restore --exit-on-error --dbname="${database}_restored" < "$file"
        echo "${database}: loaded beside the one in use"
        ;;
    swap)
        postgres dropdb --maintenance-db=template1 --if-exists "${database}_before_restore" < /dev/null
        # Whoever is still connected would hold the rename up; Postgres waits 5 seconds for them to go.
        postgres psql --no-psqlrc --quiet --dbname=template1 --set=ON_ERROR_STOP=1 --single-transaction --output=/dev/null \
            --command="select pg_terminate_backend(pid) from pg_stat_activity where datname in ('${database}', '${database}_restored')" \
            --command="alter database \"${database}\" rename to \"${database}_before_restore\"" \
            --command="alter database \"${database}_restored\" rename to \"${database}\"" < /dev/null
        echo "${database}: restored; what it held until now is ${database}_before_restore"
        ;;
    *) fail "unknown action ${action}" ;;
esac
