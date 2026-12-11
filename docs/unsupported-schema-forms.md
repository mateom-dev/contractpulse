# Unsupported schema forms

ContractPulse decides a change automatically only when the schema text settles it: type changes, removed fields and requiredness (see [rule scope](rule-scope.md)). This page lists everything else, in two groups:

1. **Reported as UNKNOWN.** The engine sees the change, refuses to guess, and reports a `schema.unsupported` finding. A reviewer decides.
2. **Not compared at all.** The engine does not look at these parts of an OpenAPI document yet. A change there produces **no finding**, so `diff` prints nothing for it and `pr-check` counts the file as SAFE when nothing else changed. Review these by hand.

The keyword tables below are checked against the engine by `packages/cli/test/unsupported-doc.test.ts`: every keyword the walker refuses (`UNSUPPORTED_KEYWORDS` and `CONSTRAINT_KEYWORDS` in `packages/cli/src/rules/walk.ts`) must be listed, every listed golden case must exist and end UNKNOWN, and every "not compared" row must still produce no finding. When a rule lands for one of these forms, that test fails until this page is updated.

## How an UNKNOWN finding looks

| Field | Value |
|---|---|
| `rule` | `schema.unsupported` |
| `verdict` | `UNKNOWN` |
| `direction` | `request` or `response`, as for every other finding |
| `oldPointer` / `newPointer` | the schema that holds the keyword (composition and structure), or the keyword itself (value constraints) |
| `oldValue` / `newValue` | the whole schema, or the keyword's value; `null` when absent |
| `message` | `uses <keywords>, which the rules do not cover yet`, `<keyword> changed; value constraints are not classified yet`, `cannot compare: <reason>`, `boolean or non-object schema changed`, or `items changed shape (tuple, boolean or added/removed)` |

A run's verdict is the worst of its findings, so one UNKNOWN makes the run UNKNOWN unless something is BREAKING.

## Composition and structure keywords

When either version of a schema uses one of these keywords, the walker reports the whole schema as one UNKNOWN finding if it changed, and **does not descend into it**. Type, field and requiredness changes inside it are therefore not reported separately; the single UNKNOWN stands for all of them. A schema that uses one of these keywords and contains a `$ref` is UNKNOWN even when its text is identical, because the referenced schema may have changed (`18-event-composite-with-ref`); without a `$ref`, identical text is not a finding (`17-event-composite-unchanged`).

| Keyword | Why the text alone can't decide it | Golden case |
|---|---|---|
| `allOf` | Every branch must hold; a change in one branch can tighten or loosen the whole, depending on what the other branches already demand. | `18-event-composite-with-ref` |
| `anyOf` | Adding a branch widens what is accepted (safe for requests, breaking for responses) only if no other branch already covered those values. | `20-unknown-any-of-added` |
| `oneOf` | Exactly one branch must match: a new branch can widen the schema, or make values that matched one branch now match two and be rejected. | `19-unknown-one-of` |
| `not` | Negation flips every rule: widening the excluded set narrows the schema. Deciding it means reasoning about the complement. | `21-unknown-not` |
| `if` | Conditional schemas apply only to values that match the condition; the engine does not evaluate conditions. | `22-unknown-if-then-else` |
| `then` | See `if`. | `22-unknown-if-then-else` |
| `else` | See `if`. | `22-unknown-if-then-else` |
| `discriminator` | An OpenAPI hint for choosing a `oneOf`/`anyOf` branch; changing `propertyName` or `mapping` changes which branch consumers pick, which the schema can't show. | `40-unknown-discriminator` |
| `patternProperties` | Which properties a pattern governs depends on the names in real payloads, which the contract doesn't list. | `23-unknown-pattern-properties` |
| `dependentRequired` | Requiredness that depends on another property being present. | — |
| `dependentSchemas` | A schema that applies only when another property is present. | — |
| `unevaluatedProperties` | Depends on which properties every other keyword (including composition) already evaluated. | — |
| `unevaluatedItems` | Same as `unevaluatedProperties`, for array items. | — |
| `prefixItems` | Tuple validation: position-by-position schemas, and how they interact with `items`, are not modelled. | `29-unknown-tuple-items` |
| `contains` | "At least one item matches" can't be compared item by item. | — |

Rows without a golden case are covered by the keyword sweep in `packages/cli/test/golden.test.ts`, which checks every keyword changed, added and removed, in both directions, and with a hidden type change.

## Value constraints

A changed value constraint is one UNKNOWN finding at the keyword, for example `/properties/sku/maxLength`. The walker keeps going: other keywords and nested properties of the same schema are still checked.

These are UNKNOWN rather than decided because the direction of a change depends on the values: raising `maximum` from 10 to 20 is safe for requests and breaking for responses, but changing `pattern` from `^a+$` to `^[ab]+$` needs regular-expression containment, and `format` values are only advisory in many validators.

| Keyword | Why it is UNKNOWN for now | Golden case |
|---|---|---|
| `enum` | Added values widen the set and removed values narrow it; a change that does both is breaking in both directions. Generated clients often fail on any unknown value. | `24-unknown-enum-value-added` |
| `const` | A different constant can't be compared as wider or narrower. | — |
| `pattern` | Deciding whether one regular expression accepts a subset of another is not attempted. | `25-unknown-bounds-and-pattern` |
| `format` | Validators disagree on whether `format` is enforced, and on what each format accepts. | `26-unknown-format` |
| `minimum` | A numeric bound; direction depends on whether it moved up or down. | — |
| `maximum` | A numeric bound; see `minimum`. | — |
| `exclusiveMinimum` | Boolean in OpenAPI 3.0, a number in JSON Schema 2019-09 and later; the forms aren't reconciled yet. | — |
| `exclusiveMaximum` | See `exclusiveMinimum`. | — |
| `multipleOf` | Only a divisor of the old value widens the set; neither direction is a simple comparison. | — |
| `minLength` | A length bound; see `minimum`. | — |
| `maxLength` | A length bound; see `minimum`. | `25-unknown-bounds-and-pattern` |
| `minItems` | An array size bound; see `minimum`. | — |
| `maxItems` | An array size bound; see `minimum`. | — |
| `uniqueItems` | Turning it on narrows, turning it off widens. | — |
| `minProperties` | An object size bound; see `minimum`. | — |
| `maxProperties` | An object size bound; see `minimum`. | — |

The engine only reports a constraint that **changed**. A constraint that is the same in both versions is not a finding.

## References and schema shapes

| Form | What happens | Golden case |
|---|---|---|
| `$ref` that leaves the document (`other.json#/…`, `https://…`) | Never fetched. If the reference changed, `cannot compare: $ref … is remote`. | `27-unknown-remote-ref` |
| Reference cycle, or a chain longer than 32 hops | Kept as a reference; a change is `cannot compare: $ref … is cycle` (or `too-deep`). Identical reference text still counts as a change when anything along the chain differs between the versions or the chain ends in a schema that refers further ([limits](limits.md#contracts-deeper-than-their-json)). A recursive schema that resolves normally is walked once and is not UNKNOWN (`13-event-recursive-ref`). | — |
| `$ref` with sibling keywords other than `description`, `summary`, `title`, `$comment` | The siblings may constrain the target, so the pair is `cannot compare: $ref … has sibling keywords`, also when the text is identical but the referenced schema changed. | `28-unknown-ref-with-siblings` |
| Boolean schema (`true` / `false`) or a non-object schema | `boolean or non-object schema changed`. | `30-unknown-boolean-schema` |
| `items` changes shape (array of schemas, boolean, added or removed) | `items changed shape (tuple, boolean or added/removed)`; a schema-valued `items` on both sides is walked normally. | `29-unknown-tuple-items` |

## Not compared at all

These OpenAPI changes are **not reported** by the current engine. Each row is checked to produce no finding, so a future rule can't land without updating this table.

| Case | Change | What it can break |
|---|---|---|
| `operation-removed` | An operation (or a whole path) is removed | Every consumer calling it |
| `response-removed` | A response status code is removed | Consumers handling that status |
| `parameter-removed` | A parameter is removed | Usually nothing, unless the server now rejects it |
| `parameter-added-required` | A new required parameter | Every existing caller |
| `parameter-now-required` | An optional parameter becomes required | Callers that omit it |
| `parameter-style` | `style` / `explode` changes | How arrays and objects are serialized in the URL |
| `request-body-required` | `requestBody.required` becomes `true` | Callers that send no body |
| `non-json-media-type` | A media type other than `application/json` changes | Clients using that media type |
| `security` | Security requirements or schemes change | Callers without the new credentials |

Response headers, links, callbacks, webhooks and servers are not compared either.

What is still compared for these operations: parameter schemas matched by `in` + `name`, the `application/json` request body, and `application/json` responses whose status exists in both versions.

## What to do with an UNKNOWN

- **In CI**, `pr-check` and `diff` fail only on BREAKING by default (`--fail-on breaking`). Set `--fail-on unknown` (or `FAIL_ON: unknown` in `contract-check.yml`) to stop a pull request until someone has looked. See [pull request check](pr-check.md).
- **In the registry**, an UNKNOWN finding that touches what a consumer uses gives that consumer the impact status `review` (BREAKING gives `breaking`). After review, a waiver can set it aside: `POST …/contracts/:contract/waivers` with `rule: "schema.unsupported"`, the finding's old or new pointer, a reason, an expiry at most 90 days ahead and, optionally, the one consumer it covers. The waived finding stays listed in impact results and reports.
- **Rewrite the schema** when the construct isn't needed: an `enum` that only documents examples can be a plain `string` with a description, and a `oneOf` of one branch can be the branch itself.

## Moving a form into the rules

A form leaves this page only with:

1. a rule in `packages/cli/src/rules/` and its removal from `UNSUPPORTED_KEYWORDS` / `CONSTRAINT_KEYWORDS` (or from the "not compared" table);
2. golden cases in `fixtures/golden/` for its SAFE, BREAKING and UNKNOWN outcomes, in both directions where they differ; any `unknown-*` case it replaces is renamed and its `expected.json` rewritten by hand;
3. a row in the rule table of [rule scope](rule-scope.md) and the update of this page in the same commit.
