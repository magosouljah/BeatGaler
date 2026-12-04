#!/bin/bash
# Prueba manual: laboratorio PostgreSQL 18 desechable de WSL (127.0.0.1:54329, solo loopback, confianza local).
# Lo lanza scripts/prueba-manual.cjs como usuario postgres de WSL. Nunca toca el clúster 18/main (5432).
#   start  crea el clúster si falta y lo arranca; imprime CREATED, STARTED o ALREADY
#   stop   lo detiene (STOPPED)
#   purge  lo detiene y borra su directorio (PURGED)
set -e
B=/usr/lib/postgresql/18/bin
D=/tmp/bg-catlab-pg
P=54329
ID=bgct-m71ef-local-0123456789
case "$1" in
  start)
    [ -x "$B/pg_ctl" ] || { echo NO_POSTGRES_18; exit 3; }
    created=0
    if [ ! -d "$D" ]; then
      "$B/initdb" -D "$D" -U bg_lab_admin --auth=trust -E UTF8 --locale=C.UTF-8 >/dev/null
      created=1
    fi
    if "$B/pg_ctl" -D "$D" status >/dev/null 2>&1; then echo ALREADY; exit 0; fi
    "$B/pg_ctl" -D "$D" -o "-p $P -c listen_addresses=127.0.0.1 -c unix_socket_directories=/tmp -c max_connections=200" \
      -l /tmp/bg-catlab-pg.log -w start >/dev/null
    "$B/psql" -h 127.0.0.1 -p "$P" -U bg_lab_admin -d postgres -qAtc "CREATE SCHEMA IF NOT EXISTS bg_test_lab;
      CREATE TABLE IF NOT EXISTS bg_test_lab.lab_identity(instance_id text PRIMARY KEY);
      INSERT INTO bg_test_lab.lab_identity VALUES ('$ID') ON CONFLICT DO NOTHING" >/dev/null
    if [ "$created" = 1 ]; then echo CREATED; else echo STARTED; fi
    ;;
  stop)
    "$B/pg_ctl" -D "$D" -m fast -w stop >/dev/null 2>&1 || true
    echo STOPPED
    ;;
  purge)
    "$B/pg_ctl" -D "$D" -m fast -w stop >/dev/null 2>&1 || true
    rm -rf "$D"
    echo PURGED
    ;;
  *)
    echo "uso: pg-lab.sh start|stop|purge" >&2
    exit 2
    ;;
esac
