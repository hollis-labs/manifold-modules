#!/bin/sh
# Temporary, private Unix socket only. Uses the local PostgreSQL tools.
set -eu
cd "$(dirname "$0")"
root=$(mktemp -d /tmp/connect.XXXXXXXX)
trap 'if [ -e "$root/db/postmaster.pid" ]; then pg_ctl -D "$root/db" -m fast -w stop; fi; rm -rf "$root"' EXIT
initdb --no-locale -E UTF8 -A trust -D "$root/db" >/dev/null
pg_ctl -D "$root/db" -l "$root/server.log" -o "-c listen_addresses='' -k $root" -w start
psql -X -v ON_ERROR_STOP=1 -h "$root" -d postgres <<'SQL'
create table public.devices (id bigint primary key, name text not null, cost numeric, active bool);
insert into public.devices values (1,'Atlas',3.02,true),(2,'North',null,false);
create role browser login;
grant select on public.devices to browser;
SQL
export CONNECT_DATABASE_URL="host=$root user=browser dbname=postgres sslmode=disable"
go run ./cmd/connect -provider postgres -url-env CONNECT_DATABASE_URL -relation public.devices provision "$root/db.json"
go run ./cmd/connect -config "$root/db.json" test postgres.public.devices
go run ./cmd/connect -config examples/profiles/postgres.json inspect
go run ./cmd/connect -config examples/profiles/postgres.json -limit 1 walk postgres.public.devices
go run ./cmd/connect -pg public.devices -limit 1 read postgres.public.devices
go run ./cmd/connect -pg public.devices generate postgres.public.devices > "$root/devices.go"
go test "$root/devices.go"
CONNECT_TEST_TEMP_DSN="$CONNECT_DATABASE_URL" go test -count=1 -run TestPostgresLocal .
