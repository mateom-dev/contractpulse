# Containers

The root `Dockerfile` builds three images from one workspace build, so the CLI, the registry API and the web UI always ship the same comparison engine.

| Target | Image contents | Runs as | Port | Health check |
| --- | --- | --- | --- | --- |
| `cli` | `@contractpulse/cli` with production dependencies only | `node` | — | — |
| `api` | `@contractpulse/api` (compiled), its Prisma schema and migrations, the CLI as a dependency, Prisma CLI for migrations | `node` | 3001 | `GET /health` |
| `web` | Next.js standalone server (`output: "standalone"`, enabled by `CONTRACTPULSE_WEB_STANDALONE=1` at build time) | `node` | 3000 | `GET /health` |

```sh
docker build --target cli -t contractpulse-cli .
docker build --target api -t contractpulse-api .
docker build --target web -t contractpulse-web .
```

No lockfile is committed yet, so each build resolves dependencies from the `package.json` ranges, as CI does. Two builds on different days can get different patch versions.

## CLI

The image's working directory is `/work`; mount the contracts there. Exit codes are the same as the local CLI (see the README).

```sh
docker run --rm -v "$PWD:/work:ro" contractpulse-cli validate contracts/*.json
docker run --rm -v "$PWD:/work:ro" contractpulse-cli diff --fail-on unknown old.json new.json
docker run --rm -v "$PWD:/work:ro" contractpulse-cli pr-check --base base/contracts --head contracts
```

Shell globs expand on the host, so paths must be relative to the mounted folder.

## Registry API

The entry point takes one command:

| Command | What it does |
| --- | --- |
| `serve` (default) | Starts the API on `HOST`:`PORT` (`0.0.0.0`:`3001` in the image) |
| `migrate` | `prisma migrate deploy`, then exits. Safe to rerun: applied migrations are skipped |
| `seed` | Creates the demo workspace and a token for it, then exits. Safe to rerun. Uses `CONTRACTPULSE_DEMO_TOKEN` (≥ 24 characters) or prints a generated token once |

Every command needs `DATABASE_URL`; without it the entry point exits with code 2. Run `migrate` as a one-off job before starting a new version — `serve` never migrates on its own, so several API replicas can start at once.

```sh
docker run --rm -e DATABASE_URL=postgresql://… contractpulse-api migrate
docker run -d -p 3001:3001 -e DATABASE_URL=postgresql://… contractpulse-api
```

`GET /health` answers without touching the database; it says the process is up, not that PostgreSQL is reachable. The API logs JSON lines (Fastify/pino) to stdout and stops on `SIGTERM` after open requests finish.

## Web UI

| Variable | Read | |
| --- | --- | --- |
| `CONTRACTPULSE_API_URL` | at run time | Registry API, as seen from the web container |
| `CONTRACTPULSE_WORKSPACE` | at run time | Workspace slug to show (default `demo`) |
| `CONTRACTPULSE_API_TOKEN` | at run time | Bearer token for that workspace. Only the Next.js server reads it; it is never sent to the browser or baked into the image |

`GET /health` answers without calling the API, so a slow registry doesn't get the web container restarted.

## Local stack

The `app` profile in `compose.yaml` runs PostgreSQL, a one-off `migrate` job (migrations, then the demo seed), the API and the web UI, in that order:

```sh
docker compose --profile app up --build
# http://localhost:3000 — the web UI
# http://localhost:3001 — the API, token cp_demo_local_only_change_me_0001
docker compose --profile app down --volumes   # stop and delete the data
```

The database password and the demo token in `compose.yaml` are public: the profile is for local demos with synthetic data only. Both ports are bound to `127.0.0.1`.

CI's `containers` job builds all three images, runs the CLI image on the fixtures, starts the `app` profile, waits for the web health check, calls both health endpoints, the home page and an authenticated API route, and reruns the `migrate` job to check it is idempotent.

## Not covered

- No image is published to a registry and nothing is deployed; there is no CD target yet.
- No TLS: put a reverse proxy in front of both services outside local use.
- Tokens are created with `seed` or directly in the database; there is no token management route.
