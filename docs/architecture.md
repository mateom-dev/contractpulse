# Architecture

ContractPulse answers one question before a contract change merges: **who could this break, and by which rule?** This page describes the parts that answer it, how data moves between them, where untrusted input enters, and the main decision behind the design: which compatibility questions a schema can settle on its own, and when CI should hand the question to a person.

## Parts

```mermaid
flowchart LR
  subgraph Local["Runs without a database"]
    Files[Contract files] --> Parse["Bounded parser<br/>packages/cli/src/contract.ts<br/>engine/bounds.ts, refs.ts"]
    Parse --> Canon["Canonical form + sha256<br/>engine/canonical.ts"]
    Canon --> Rules["Directional rules<br/>rules/*.ts"]
    Rules --> Out["CLI: text, JSON, exit code<br/>pr-check: Markdown report"]
  end

  subgraph Registry["Registry (packages/api)"]
    API["Fastify API<br/>bearer token per workspace"] --> Store[("PostgreSQL via Prisma")]
    API --> Impact["Consumer impact<br/>impact.ts"]
    Impact --> Report["Review report<br/>report.ts: Markdown / JSON"]
  end

  Web["Next.js UI<br/>packages/web"] -- "server-side fetch,<br/>token never sent to the browser" --> API
  API -- "same parser and rules<br/>(@contractpulse/cli)" --> Parse
  CI["GitHub Actions<br/>contract-check.yml"] --> Out
```

| Package | What it does | Depends on |
|---|---|---|
| `packages/cli` | Parses, bounds, canonicalizes and compares contracts. Commands `validate`, `diff`, `pr-check`. Also exported as a library. | nothing at runtime |
| `packages/api` | Workspace-scoped registry: services, contracts, append-only versions, consumer dependencies, impact, review reports, waivers. | `@contractpulse/cli`, PostgreSQL |
| `packages/web` | Read-only views over the registry: services, version history, impact per consumer, report downloads. | the API |
| `e2e` | The release walkthrough against the built packages (see [Reproduce it](#reproduce-it)). | all of the above |

The engine has no database, network or clock dependency, so a reviewer can reproduce any finding with two files and the CLI. The registry adds history and consumers on top; it calls the same parser and rules, so a finding means the same thing in the terminal, in a pull request and in the UI.

## Data flow

1. **Parse with bounds.** A contract is refused before or while it is read if it breaks a [limit](limits.md): 1 MiB, depth 64, 100,000 values, 64 Ki-unit strings. Only local `$ref`s are resolved, at most 32 hops; remote references are never fetched.
2. **Canonicalize and hash.** Keys are sorted and set-like arrays (`required`, `type`, `enum`) are ordered, so equivalent files get the same `sha256:` hash. The registry uses the hash to recognise a re-import of the latest version (200, no new version).
3. **Compare by direction.** Rules walk both versions together and report each change for the direction that reads the data: responses and events are read by consumers, requests by the provider. The same change can be SAFE one way and BREAKING the other (golden case 39).
4. **Map to consumers.** Each registered consumer is compared against the version it pinned, and only findings at or under the JSON pointers it said it `uses` count against it. Statuses: `breaking`, `review` (UNKNOWN finding, or a used pointer is gone), `safe`.
5. **Apply waivers.** An active waiver sets aside matching findings (rule + pointer, for one consumer or all) until it expires or is revoked; the finding stays visible as `waived`. Expired waivers stop applying with no job or migration: state is computed from `expiresAt` at request time.
6. **Report.** CLI text/JSON with exit codes, a Markdown pull request report, or a review report (Markdown or JSON, `reportVersion` 1) from the registry.

## Entities

```mermaid
erDiagram
  Workspace ||--o{ ApiToken : "authenticates"
  Workspace ||--o{ Service : has
  Service ||--o{ Contract : provides
  Contract ||--o{ ContractVersion : "append-only history"
  Service ||--o{ Dependency : "consumes"
  Dependency }o--|| Contract : "on"
  Dependency }o--|| ContractVersion : "pinned to"
  Contract ||--o{ Waiver : "has"
  Waiver ||--o{ WaiverEvent : "granted / revoked"
```

- Every table carries `workspaceId`, and foreign keys between workspace-owned rows are composite (`workspaceId`, `id`), so a row can't point into another workspace even if application code had a bug.
- `ContractVersion` rows are immutable (an UPDATE trigger refuses changes); a new file is always a new sequence number.
- `Waiver` can change once, from active to revoked; `WaiverEvent` is append-only. Expiry is at most 90 days after the grant.
- `Difference`, `AnalysisRun` and `PullRequestCheck` from the original plan are not stored: findings are recomputed from stored versions on each request (they are deterministic), and pull request checks live in the CI job summary. Storing them would only be needed for trend reports.

## Trust boundaries

| Boundary | Untrusted input | How it is handled |
|---|---|---|
| Contract files (CLI, `pr-check`, API upload) | Anyone who can open a pull request or holds a workspace token | Size/depth/value/string limits before rules run; local `$ref`s only, bounded hops; iterative schema walk (no stack overflow on long `$ref` chains); invalid → exit 3 / 422, never a partial verdict |
| Markdown reports | Contract text (titles, enum values, property names) shown in GitHub | Escaped, including characters GitHub would parse inside `<code>` |
| Registry API | Bearer token | Tokens stored as SHA-256 hashes; a token only sees its own workspace (other workspaces answer 404); request bodies validated with strict Zod schemas |
| Web UI | Browser | Reads the API on the server with the workspace token; pages never contain the token (checked by the walkthrough) |
| `pull_request` workflow | Pull request branch | Runs with `contents: read`; the base side is checked out from the base commit, not from the branch |

## Decision: what a schema can settle, and when CI defers to a reviewer

A schema says which values are valid. It says nothing about which values a consumer reads, how it parses them, or whether a new enum value will hit a `switch` without a default. ContractPulse therefore only gives a verdict when the schemas alone prove it:

- **BREAKING** needs a concrete value that one side accepted and the other refuses, in the direction that matters: `orderId` was a string and is now a number; `customerId` was always sent and may now be missing.
- **SAFE** needs the opposite proof: every value valid before is still valid for the reader.
- **Everything else is UNKNOWN**: composition (`oneOf`, `anyOf`, `not`, `if/then/else`), value constraints (`enum`, `pattern`, bounds, `format`), remote or cyclic references, boolean schemas and the other forms listed in [Unsupported schema forms](unsupported-schema-forms.md). Adding `"marketplace"` to an enum is UNKNOWN, not SAFE: it is valid JSON Schema evolution and a real outage for a consumer with an exhaustive match.

CI defers to a reviewer in three places:

1. **UNKNOWN findings.** `--fail-on breaking` (the default) lets them through with the finding in the report; teams that want a person to look at every one use `--fail-on unknown`.
2. **Impact status `review`.** A consumer whose used field is behind an UNKNOWN finding, or no longer exists, is neither `breaking` nor `safe`.
3. **Waivers.** A reviewer who knows a consumer already handles a change records it as a waiver with a reason and an expiry. The finding stays in every report as waived, and the waiver stops applying on its own.

Two more limits are stated rather than hidden: impact only covers **registered** consumers (every impact response carries a `coverage` note saying unregistered clients are unknown), and some changes are not compared at all yet (operation removal, parameter style, security, non-JSON media types — see the "Not compared at all" table). Neither is reported as SAFE.

## Reproduce it

The release walkthrough in `e2e/tests/walkthrough.e2e.ts` is the five-minute demo as a test. It needs a PostgreSQL database:

```sh
pnpm install
DATABASE_URL=postgresql://contractpulse:contractpulse@127.0.0.1:5432/contractpulse pnpm e2e
```

`pnpm e2e` builds every package, applies migrations, seeds the demo workspace, starts the built API and `next start` on free local ports, and then:

1. runs `validate` and `diff` on `orders.created` v1 → v2: `type.changed` on `/properties/orderId`, `field.removed` + `required.removed` on `/properties/customerId` (BREAKING), and the `channel` enum change as UNKNOWN;
2. registers a provider and three consumers through the API — billing uses `orderId`, shipping uses `orderId` and `customerId`, ledger uses neither — and refuses a dependency on a field that doesn't exist;
3. checks the unsaved v2: exactly billing and shipping are `breaking`, ledger is `safe`, every consumer finding is one the CLI reported, nothing is stored;
4. imports v2 and checks the stored impact, the Markdown and JSON review reports and the web version page agree;
5. waives billing's `type.changed`, sees billing turn `safe` while shipping stays `breaking`, revokes it and sees billing break again;
6. runs `pr-check` on a base/head pair of the same files: same rules, exit 1, labelled as a simulation.

Each run uses its own service slugs, so it can be repeated on the same database. CI runs it in the `e2e` job against `postgres:17`. Without a database, `scripts/pr-check-demo.sh` and the `diff` commands in the README still show the engine side.

## Known limits

- One API instance is enough; there is no queue and no background job (waiver expiry is computed when read).
- Impact is recomputed on each request from stored versions. A contract with thousands of consumers would want cached results keyed by version hash.
- YAML, Swagger 2.0, AsyncAPI and Protobuf contracts are not read.
- The pull request check runs in this repository's workflow on demo fixtures; checks against an external repository need a token for it, which is not set up.
