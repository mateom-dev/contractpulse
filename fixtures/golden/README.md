# Golden cases

Each folder is one contract change with a hand-written expectation:

| File | Contents |
|---|---|
| `old.schema.json` / `old.openapi.json` | the version before the change |
| `new.schema.json` / `new.openapi.json` | the version after the change |
| `expected.json` | `description`, the overall `verdict`, and every finding as `rule`, `verdict`, `direction`, `oldPointer`, `newPointer`, in the order the engine reports them |

`packages/cli/test/golden.test.ts` compares each pair with `compareContracts` and checks the findings and verdict against `expected.json`. It also checks that comparing a version with itself reports nothing, and, outside these folders, that every keyword the engine does not classify yet (composition keywords and value constraints such as `enum`, `pattern` and bounds) stays UNKNOWN in both the response and the request direction.

Cases are grouped by prefix:

- `event-*`: JSON Schema event payloads, checked in the response direction.
- `request-*` / `response-*` / `shared-*`: OpenAPI operations, where request bodies and parameters are checked in the request direction.
- `unknown-*`: constructs the rules do not cover yet; they must stay UNKNOWN until a rule and new golden cases replace them.

When a rule changes a verdict, update the affected `expected.json` files by hand in the same commit, so the review shows each changed decision.
