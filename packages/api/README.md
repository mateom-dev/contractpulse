# Registry API

Fastify service that keeps a workspace-scoped history of contract versions. Every imported file goes through the same bounded parser and canonical hashing as the CLI, and each version records where it came from.

## Model

- **Workspace** — a tenant. API tokens belong to one workspace; only their SHA-256 is stored.
- **Service** — e.g. `orders`, unique by slug within the workspace.
- **Contract** — a named contract of a service, e.g. `orders-api` (OpenAPI) or `orders.created` (JSON Schema). Its kind is fixed by the first import.
- **ContractVersion** — numbered 1, 2, 3, … per contract. Stores the file exactly as imported, its `sha256:` canonical hash, declared and spec versions, size, and source metadata (`path`, optional `repository` and `ref`), plus the importing token's label and time. Rows are append-only; a database trigger rejects updates.

- **Dependency** — a registered consumer: service `shipping` reads contract `orders.created` of service `orders` and was built against version 1. `uses` lists the JSON Pointers into that version it relies on (empty = the whole contract), checked against the version when recorded. One record per consumer and contract; registering again replaces it. A service can't consume its own contract.

- **Waiver** — a time-limited exception: findings of one rule at one pointer of a contract stop counting against one consumer (or all of them) until it expires, at most 90 days after it was granted. Its terms never change; it can only be revoked early, once. Each grant and revocation is kept as a `waiver_events` row with who, why and when; database triggers reject any other update.

Contracts, versions, dependencies and waivers carry the workspace id, and composite foreign keys tie each row to a service and contract of the same workspace.

## Endpoints

All `/v1` routes need `Authorization: Bearer <token>`. A token used against another workspace's slug gets 404, so slugs don't leak between workspaces.

| Method | Path | |
| --- | --- | --- |
| GET | `/health` | Liveness, no token |
| GET | `/v1/workspaces/:workspace` | The token's workspace |
| GET, POST | `/v1/workspaces/:workspace/services` | List or create services (`slug`, `name`, `description?`) |
| GET | `/v1/workspaces/:workspace/services/:service` | Service with its contracts, version counts and latest versions |
| POST | `…/services/:service/contracts/:contract/versions` | Import a file: `{ "content": "<file text>", "source": { "path", "repository?", "ref?" } }` |
| GET | `…/contracts/:contract/versions` | Version history, newest first, without file contents |
| GET | `…/contracts/:contract/versions/:sequence` | One version including `content` |
| GET | `…/contracts/:contract/consumers` | Registered consumers of the contract, with the version each is pinned to |
| GET | `…/services/:service/dependencies` | Contracts the service consumes |
| PUT, DELETE | `…/services/:service/dependencies/:provider/:contract` | Register or remove a dependency: `{ "version": 1, "uses?": ["/properties/orderId"], "note?" }` |
| GET | `…/contracts/:contract/impact?version=` | Impact of a stored version (default: the latest) on every registered consumer |
| POST | `…/contracts/:contract/impact` | Impact of a file that isn't imported (same body as an import); nothing is stored |
| GET | `…/contracts/:contract/impact/report?version=&format=` | Review report for a stored version, as a download (`markdown`, the default, or `json`) |
| POST | `…/contracts/:contract/impact/report?format=` | Review report for a file that isn't imported; nothing is stored |
| POST | `…/contracts/:contract/waivers` | Grant a waiver: `{ rule, pointer, consumer?, reason, expiresAt }` |
| GET | `…/contracts/:contract/waivers?state=` | Waivers, newest first, each with its `state` now (`active`, `expired`, `revoked`) |
| GET | `…/contracts/:contract/waivers/:id` | One waiver with its `events` (audit history) |
| POST | `…/contracts/:contract/waivers/:id/revoke` | End an active waiver early: `{ reason }` |

Consumer lists only know what was registered, and the consumers and impact responses say so in `coverage`: an empty list does not mean nobody else reads the contract.

### Change impact

Each consumer is checked against the version it is pinned to: the CLI's rules compare that version with the target, and the findings that touch the consumer's `uses` decide its `status`:

| Status | When |
| --- | --- |
| `breaking` | A BREAKING finding touches what the consumer uses |
| `review` | An UNKNOWN finding does, or a used pointer no longer exists in the target (`missingPointers`) |
| `safe` | Nothing the consumer uses changed incompatibly |

A finding touches a used pointer when it is at that pointer, inside it, or above it (removing or retyping `/properties/customer` breaks `/properties/customer/properties/id`). Used pointers are also matched after following local `$ref`s, since findings point at the resolved schema, and requiredness changes also count as changes to the parent's `/required`. A consumer registered without `uses` relies on the whole contract. Each consumer entry lists its matching `findings` (same shape as `contractpulse diff --format json`, BREAKING first) and how many `unrelatedFindings` were left out; consumers are sorted breaking, review, safe, then by slug.

### Waivers

A finding that touches a consumer is set aside when an active waiver of the contract names its `rule` and its old or new pointer (as shown in the finding) and covers that consumer, or every consumer when `consumer` was omitted. Waived findings don't decide the status; they are listed under `waived` with the waiver id and expiry, and `summary.waived` counts them. Once a waiver expires or is revoked it waives nothing: the finding counts again, and the consumer's `lapsedWaivers` names the waiver so a reviewer sees why. Missing used pointers can't be waived. `expiresAt` must be in the future and no more than 90 days ahead; extending a waiver means granting a new one. Review reports list waived findings and lapsed waivers per consumer.

### Review reports

The report endpoints return the same impact as a file a reviewer can attach to a pull request or release ticket (`content-disposition: attachment`, e.g. `contractpulse-review-orders-orders.created-v2.md`). Both formats carry the target (stored version or candidate file, source path, canonical hash), an overall verdict (the worst consumer status), the per-status counts, the coverage note, and for each consumer its pinned version, used pointers, missing pointers and every matching finding with rule, field, direction and before/after values. The JSON report is versioned by `reportVersion` (currently `1`; fields are only added within a version) and its `summary` and `consumers` are exactly what the impact endpoint returns. In Markdown, names, messages and values are escaped so they render literally. For the same data the output only differs in `generatedAt`.

Importing returns `201` with `created: true` for a new version. If the file's canonical hash equals the latest version's (whitespace or key order changes only), the latest version is returned with `200` and `created: false`. Re-importing older content after a change adds a new version, so reverts stay visible in history.

Errors use `{ "error": { "code", "message", "details?" } }`:

| Status | Code | When |
| --- | --- | --- |
| 400 | `BAD_REQUEST` | Invalid body or path parameter |
| 401 | `UNAUTHENTICATED` | Missing, unknown or revoked token |
| 404 | `NOT_FOUND` | Unknown or other workspace, service, contract or version |
| 409 | `SLUG_TAKEN` | Service slug already used in the workspace |
| 409 | `KIND_MISMATCH` | OpenAPI file for a JSON Schema contract, or the reverse (import or impact) |
| 409 | `WAIVER_NOT_ACTIVE` | Revoking a waiver that is already revoked or expired; `details.state` says which |
| 413 | `TOO_LARGE` | File over 1 MiB |
| 422 | `SELF_DEPENDENCY` | A service registered as a consumer of its own contract, or named in a waiver of its own contract |
| 422 | `UNKNOWN_VERSION` | The pinned version doesn't exist |
| 422 | `UNKNOWN_POINTER` | A `uses` pointer isn't in the pinned version; `details.pointers` lists them |
| 422 | `INVALID_EXPIRY` | A waiver's `expiresAt` isn't in the future or is more than 90 days ahead |
| 422 | `INVALID_CONTRACT` | The parser rejected the file; `details.reason` is the CLI error code (`INVALID_JSON`, `BROKEN_REF`, …) |

## Running locally

```sh
docker compose up -d postgres
cp packages/api/.env.example packages/api/.env
cd packages/api
pnpm db:migrate
pnpm db:seed          # workspace "demo" with the token from CONTRACTPULSE_DEMO_TOKEN
pnpm dev
```

```sh
TOKEN=cp_demo_local_only_change_me_0001
curl -s -X POST localhost:3001/v1/workspaces/demo/services \
  -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{"slug":"orders","name":"Orders"}'

jq -n --rawfile content ../../fixtures/contracts/orders.created.v1.schema.json \
  '{content: $content, source: {path: "contracts/orders.created.json", ref: "main"}}' |
curl -s -X POST localhost:3001/v1/workspaces/demo/services/orders/contracts/orders.created/versions \
  -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' -d @-
```

## Tests

`pnpm test` runs the HTTP tests and a shared store suite (`test/store-suite.ts`) against the in-memory store; no database needed. The same suite covers version numbering, duplicate and revert handling, exact content and source, kind locking, concurrent imports, consumer dependencies and workspace isolation.

To run it against PostgreSQL as well, point `CONTRACTPULSE_TEST_DATABASE_URL` at a database with the migrations applied:

```sh
cd packages/api
CONTRACTPULSE_TEST_DATABASE_URL=postgresql://contractpulse:contractpulse@localhost:5432/contractpulse pnpm test
```

The PostgreSQL run also checks the database rules directly: versions can't be updated, a version can't reference another workspace's contract, sequence numbers are unique per contract, and dependencies can't point at the consumer's own contract, a missing version or another workspace's rows. It creates its own workspaces and deletes them afterwards. CI runs it in the `registry-database` job.
