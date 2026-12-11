# Size and depth limits

ContractPulse reads contracts that may come from anyone who can open a pull request or call the registry API. Every contract is checked against fixed limits before the rules run, so a hostile or accidentally huge file is refused with a clear error instead of exhausting memory or the stack. This page lists the limits, what happens at each one, and what a contract at the limits costs to parse and compare.

## Limits

Values are inclusive: a contract exactly at a limit is accepted, one unit past it is refused. `packages/cli/test/limits.test.ts` tests every row at both sides of the boundary, and `packages/cli/test/limits-doc.test.ts` keeps this table equal to the constants in the code.

| Limit | Value | Where it is checked | When exceeded |
|---|---|---|---|
| File size | 1,048,576 bytes | `MAX_CONTRACT_BYTES` in `packages/cli/src/contract.ts`, before the file is read; the registry API checks the uploaded text the same way | `TOO_LARGE` (API: 413 `TOO_LARGE`) |
| Nesting depth | 64 | `maxDepth`, first on the raw text before `JSON.parse`, then on the parsed document | `LIMIT_EXCEEDED` |
| JSON values | 100,000 | `maxNodes`: objects, arrays and scalars together | `LIMIT_EXCEEDED` |
| String or key length | 65,536 | `maxStringLength`, in UTF-16 code units (a character outside the Basic Multilingual Plane, such as an emoji, counts twice) | `LIMIT_EXCEEDED` |
| `$ref` hops | 32 | `maxRefHops`: `$ref` objects followed to resolve one reference | Not an error: a changed schema behind the chain is UNKNOWN (`cannot compare: $ref … is too-deep`) |
| Contract files per tree | 500 | `MAX_CONTRACT_FILES` in `packages/cli/src/pr-check.ts` | `pr-check` exits 3 (`TOO_MANY_FILES`) |
| Findings listed per file | 50 | `MAX_FINDINGS_PER_FILE` in `packages/cli/src/report/markdown.ts` | The Markdown report says how many more there are; the verdict and exit code still count all of them |

Notes:

- The file size is measured in UTF-8 bytes, not characters, so a file of 600,000 two-byte characters is refused.
- Depth counts objects and arrays only, starting at 1 for the top-level object. Each level of `properties` adds two (`properties`, then the property's schema), so a schema can nest at most 31 properties deep.
- The `validate` command exits 1 for a file over a limit, `diff` exits 3.
- The registry API accepts request bodies up to twice the file limit plus 64 KiB, because JSON string escaping can make the body larger than the file; the contract text itself is then held to the file limit.

## Contracts deeper than their JSON

`$ref` lets a contract nest schemas much deeper than its JSON does: a chain of component schemas where each one's property refers to the next is only six JSON levels deep, yet comparing it walks one schema further per link. About 12,000 such links fit in 1 MiB. The schema walker (`packages/cli/src/rules/walk.ts`) therefore uses an explicit work stack instead of recursion, and visits schemas in the same order as before, so findings keep their order.

An unresolved local `$ref` (a cycle, a chain past 32 hops, or a `$ref` with sibling keywords) whose text is identical in both versions is only treated as unchanged when the whole chain it starts is identical in both versions and does not end in a schema that refers further. Otherwise a change behind it would go unnoticed, so the pair is UNKNOWN. Remote references are never fetched; an identical remote `$ref` is treated as unchanged.

## Benchmark

`pnpm --filter @contractpulse/cli bench` runs `packages/cli/bench/parse.bench.ts` with Vitest's benchmark mode. It builds deterministic contracts with `packages/cli/bench/synthetic.ts`, each as two versions that differ in one place, as far from the root as the shape allows:

- **wide**: many GET operations, each answering with a small object schema
- **deep**: one JSON Schema whose properties nest as deep as the depth limit allows
- **ref-chain**: component schemas linked by `$ref`, as described above

`parse` is `parseContract` on one version (depth pre-scan, `JSON.parse`, bounds walk, `$ref` collection and the canonical hash). `compare` is `compareContracts` on both parsed versions. A `diff` costs two parses and one compare.

Measured 2026-12-11 on an AMD Ryzen 9 5950X (4 vCPUs), Node.js 22.23.5, Vitest 2.1.9; mean time per run:

| Shape | Size | Larger version | parse | compare |
|---|---|---|---|---|
| wide | 50 operations | 12 KiB | 0.61 ms | 4.2 ms |
| wide | 4,165 operations | 1,024 KiB | 90 ms | 406 ms |
| deep | 8 levels | under 1 KiB | 0.02 ms | 0.09 ms |
| deep | 31 levels | 1 KiB | 0.06 ms | 0.60 ms |
| ref-chain | 50 links | 4 KiB | 0.27 ms | 0.74 ms |
| ref-chain | 12,165 links | 1,024 KiB | 101 ms | 197 ms |

The largest contracts the limits allow take well under a second to diff. Times vary by machine and from run to run (the 1 MiB cases took 10 samples each, with a relative margin of error of 5–9 %), so the tests only check a loose 10-second ceiling; rerun the benchmark when changing the parser or the walker and compare against this table.
