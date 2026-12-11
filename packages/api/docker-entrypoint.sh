#!/bin/sh
# Entry point of the registry API image (Dockerfile target `api`).
#   serve    start the API (default)
#   migrate  apply pending Prisma migrations, then exit
#   seed     create the demo workspace and its token (CONTRACTPULSE_DEMO_TOKEN), then exit
set -eu
cd /app

if [ -z "${DATABASE_URL:-}" ]; then
  echo "DATABASE_URL is not set" >&2
  exit 2
fi

command="${1:-serve}"
[ "$#" -gt 0 ] && shift

case "$command" in
  serve)   exec node dist/server.js "$@" ;;
  migrate) exec ./node_modules/.bin/prisma migrate deploy "$@" ;;
  seed)    exec node dist/seed.js "$@" ;;
  *)
    echo "unknown command: $command (expected serve, migrate or seed)" >&2
    exit 2
    ;;
esac
