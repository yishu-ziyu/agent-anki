#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
PG_BIN="/opt/homebrew/opt/postgresql@16/bin"
if [ ! -x "$PG_BIN/postgres" ]; then
  PG_BIN="$(dirname "$(which postgres)")"
fi

PGDATA="$ROOT_DIR/data/pgdata"
PGRUN="$ROOT_DIR/data/pgrun"
PGLOG="$ROOT_DIR/data/pg.log"
PGPORT="${AGENT_ANKI_PG_PORT:-5439}"
DBNAME="agent_anki_sync"

case "${1:-status}" in
  start)
    mkdir -p "$PGRUN"
    if [ ! -f "$PGDATA/PG_VERSION" ]; then
      "$PG_BIN/initdb" -D "$PGDATA" -E UTF8 --no-locale --auth=trust >/dev/null
    fi
    if "$PG_BIN/pg_ctl" -D "$PGDATA" status >/dev/null 2>&1; then
      echo "Agent Anki PostgreSQL 16 already running on 127.0.0.1:$PGPORT"
    else
      "$PG_BIN/pg_ctl" -D "$PGDATA" -l "$PGLOG" \
        -o "-p $PGPORT -h 127.0.0.1 -k $PGRUN" start >/dev/null
    fi
    "$PG_BIN/createdb" -h 127.0.0.1 -p "$PGPORT" "$DBNAME" 2>/dev/null || true
    echo "DATABASE_URL=postgres://127.0.0.1:$PGPORT/$DBNAME"
    ;;
  stop)
    if [ -f "$PGDATA/postmaster.pid" ]; then
      "$PG_BIN/pg_ctl" -D "$PGDATA" stop -m fast >/dev/null
      echo "Stopped Agent Anki PostgreSQL 16 (port $PGPORT)"
    else
      echo "Agent Anki PostgreSQL 16 is not running"
    fi
    ;;
  status)
    "$PG_BIN/pg_ctl" -D "$PGDATA" status || true
    ;;
  *)
    echo "Usage: $0 {start|stop|status}"
    exit 1
    ;;
esac
