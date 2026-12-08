# Pull request check

`contractpulse pr-check` compares a folder of contracts on a pull request's base commit with the same folder in the pull request, and prints a Markdown report for the job summary. It uses the same rules as `contractpulse diff`.

```sh
contractpulse pr-check --base <dir> --head <dir> [--fail-on breaking|unknown|never] [--title <text>] [--simulation]
```

## What is compared

- Every `*.json` file below `--base` and `--head`, matched by its path relative to the folder. Renaming a contract therefore shows as one removal and one addition.
- Symbolic links, hidden folders (`.git`, …) and `node_modules` are skipped, so a pull request can't point the check at files outside the folder. More than 500 files in one folder is refused (exit 3) rather than checked in part.

| Change | Verdict | Why |
| --- | --- | --- |
| Same path, files differ | worst finding from the rules | see [rule scope](rule-scope.md) |
| Same path, equivalent (same hash) | SAFE | not listed, only counted |
| Only in the pull request (added) | SAFE | no consumer reads it yet |
| Only on the base (removed) | BREAKING | every consumer loses the contract |
| Proposed file isn't a valid contract, or changes kind (OpenAPI ↔ JSON Schema) | BREAKING, check fails with exit 3 | whatever `--fail-on` says |
| Base file isn't a valid contract | UNKNOWN | the change can't be judged; a reviewer decides |

## Exit codes

| Code | Meaning |
| --- | --- |
| 0 | No file at or above `--fail-on` (default `breaking`) |
| 1 | A file at or above `--fail-on` |
| 2 | Usage error |
| 3 | A proposed contract is invalid, or a folder can't be read |

## Report

The report starts with Passed/Failed and the overall verdict, then one row per added, removed or changed contract, then a table per changed contract: verdict, rule, OpenAPI operation and JSON Pointer, the message, and the before/after values. At most 50 findings are listed per file; the rest are counted (run `contractpulse diff` on that file for all of them). Output is byte-identical for the same inputs.

Contract text comes from the pull request's author, so it is escaped before it goes into the page: property names and values can't add links, images, HTML or extra table cells.

## GitHub Actions

`.github/workflows/contract-check.yml` runs on every pull request:

1. checks out the pull request with full history and builds the CLI;
2. checks out the base commit (`github.event.pull_request.base.sha`) into a separate worktree;
3. runs `pr-check` on `$CONTRACT_DIR` in both, appends the report to the job summary and fails the job on the exit code.

Set `CONTRACT_DIR` (default `fixtures/contracts`, this repository's sample contracts) and `FAIL_ON` at the top of the workflow. It uses the `pull_request` event with a read-only token: a pull request from a fork is parsed, never executed, and the check doesn't post comments. Making it a required status check is a branch-protection setting on the repository.

## Local simulation

`scripts/pr-check-demo.sh` builds a base and a head folder from the fixtures in a temporary directory (the published `orders.created` v1 against its proposed v2, and the Orders API against a reordered copy) and runs the check with `--simulation`, which puts a "Local simulation" warning at the top of the report. It exits 1, because v2 removes `customerId`.

```sh
pnpm --filter @contractpulse/cli build
scripts/pr-check-demo.sh
```
