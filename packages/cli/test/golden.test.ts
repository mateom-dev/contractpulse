import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { loadContract, parseContract, type LoadedContract } from "../src/contract.js";
import { compareContracts } from "../src/rules/compare.js";
import { overallVerdict, type Direction, type Finding, type Verdict } from "../src/rules/finding.js";
import { CONSTRAINT_KEYWORDS, UNSUPPORTED_KEYWORDS } from "../src/rules/walk.js";

/**
 * Golden cases: `fixtures/golden/<case>/` holds an old and a new contract and a
 * hand-written `expected.json` with the overall verdict and every finding
 * (rule, verdict, direction and both pointers), in the engine's order.
 */
const GOLDEN_DIR = fileURLToPath(new URL("../../../fixtures/golden/", import.meta.url));

interface ExpectedFinding {
  readonly rule: string;
  readonly verdict: Verdict;
  readonly direction: Direction;
  readonly oldPointer: string;
  readonly newPointer: string;
}

interface Expected {
  readonly description: string;
  readonly verdict: Verdict;
  readonly findings: readonly ExpectedFinding[];
}

interface GoldenCase {
  readonly name: string;
  readonly oldFile: string;
  readonly newFile: string;
  readonly expected: Expected;
}

function goldenCases(): GoldenCase[] {
  return readdirSync(GOLDEN_DIR, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort()
    .map((name) => {
      const files = readdirSync(`${GOLDEN_DIR}${name}`).sort();
      const pick = (prefix: string): string => {
        const matches = files.filter((file) => file.startsWith(`${prefix}.`) && file.endsWith(".json"));
        if (matches.length !== 1) throw new Error(`${name}: expected exactly one ${prefix}.*.json, found ${matches.length}`);
        return `${GOLDEN_DIR}${name}/${matches[0]}`;
      };
      const expected = JSON.parse(readFileSync(`${GOLDEN_DIR}${name}/expected.json`, "utf8")) as Expected;
      return { name, oldFile: pick("old"), newFile: pick("new"), expected };
    });
}

const summary = (findings: readonly Finding[]): ExpectedFinding[] =>
  findings.map(({ rule, verdict, direction, oldPointer, newPointer }) => ({ rule, verdict, direction, oldPointer, newPointer }));

const cases = goldenCases();

describe("golden cases", () => {
  it("has cases for every verdict and both directions", () => {
    expect(cases.length).toBeGreaterThanOrEqual(40);
    const verdicts = new Set(cases.map((golden) => golden.expected.verdict));
    expect([...verdicts].sort()).toEqual(["BREAKING", "SAFE", "UNKNOWN"]);
    const directions = new Set(cases.flatMap((golden) => golden.expected.findings.map((finding) => finding.direction)));
    expect([...directions].sort()).toEqual(["request", "response"]);
  });

  it.each(cases)("$name: expected.json agrees with itself", ({ expected }) => {
    expect(expected.description.length).toBeGreaterThan(0);
    expect(overallVerdict(expected.findings as Finding[])).toBe(expected.verdict);
  });

  it.each(cases)("$name", async ({ oldFile, newFile, expected }) => {
    const previous = await loadContract(oldFile);
    const next = await loadContract(newFile);
    const findings = compareContracts(previous, next);
    expect(summary(findings)).toEqual(expected.findings);
    expect(overallVerdict(findings)).toBe(expected.verdict);
    // Comparing a version with itself never reports anything.
    expect(compareContracts(next, next)).toEqual([]);
  });
});

/** Two different values for each keyword; neither changes the `type` of the schema. */
const UNSUPPORTED_VALUES: Record<(typeof UNSUPPORTED_KEYWORDS)[number], readonly [unknown, unknown]> = {
  allOf: [[{ minLength: 1 }], [{ minLength: 2 }]],
  anyOf: [[{ type: "string" }], [{ type: "string" }, { type: "integer" }]],
  oneOf: [[{ type: "string" }], [{ type: "string" }, { type: "boolean" }]],
  not: [{ const: "a" }, { const: "b" }],
  if: [{ properties: { kind: { const: "a" } } }, { properties: { kind: { const: "b" } } }],
  then: [{ required: ["a"] }, { required: ["b"] }],
  else: [{ required: ["a"] }, { required: ["b"] }],
  discriminator: [{ propertyName: "kind" }, { propertyName: "type" }],
  patternProperties: [{ "^a": { type: "string" } }, { "^a": { type: "number" } }],
  dependentRequired: [{ a: ["b"] }, { a: ["c"] }],
  dependentSchemas: [{ a: { required: ["b"] } }, { a: { required: ["c"] } }],
  unevaluatedProperties: [true, false],
  unevaluatedItems: [true, false],
  prefixItems: [[{ type: "string" }], [{ type: "number" }]],
  contains: [{ type: "string" }, { type: "number" }],
};

const CONSTRAINT_VALUES: Record<(typeof CONSTRAINT_KEYWORDS)[number], readonly [unknown, unknown]> = {
  enum: [["a", "b"], ["a", "b", "c"]],
  const: ["a", "b"],
  pattern: ["^a+$", "^a*$"],
  format: ["date", "date-time"],
  minimum: [0, 1],
  maximum: [10, 20],
  exclusiveMinimum: [0, 1],
  exclusiveMaximum: [10, 20],
  multipleOf: [1, 2],
  minLength: [1, 2],
  maxLength: [8, 16],
  minItems: [1, 2],
  maxItems: [8, 16],
  uniqueItems: [false, true],
  minProperties: [1, 2],
  maxProperties: [8, 16],
};

const eventWith = (field: Record<string, unknown>): LoadedContract =>
  parseContract(
    "event.json",
    JSON.stringify({ $schema: "https://json-schema.org/draft/2020-12/schema", type: "object", properties: { field } }),
  );

const requestWith = (field: Record<string, unknown>): LoadedContract =>
  parseContract(
    "api.json",
    JSON.stringify({
      openapi: "3.1.0",
      info: { title: "t", version: "1" },
      paths: {
        "/items": {
          post: {
            requestBody: { content: { "application/json": { schema: { type: "object", properties: { field } } } } },
            responses: { "204": { description: "done" } },
          },
        },
      },
    }),
  );

const builders = [
  ["event", eventWith],
  ["request", requestWith],
] as const;

/** Every finding UNKNOWN, at least one, nothing SAFE or BREAKING decided by guessing. */
function expectOnlyUnknown(findings: readonly Finding[]): void {
  expect(findings.length).toBeGreaterThan(0);
  expect(findings.map((finding) => [finding.rule, finding.verdict])).toEqual(
    findings.map(() => ["schema.unsupported", "UNKNOWN"]),
  );
}

describe("unsupported constructs remain UNKNOWN", () => {
  it("covers every keyword the walker refuses to classify", () => {
    expect(Object.keys(UNSUPPORTED_VALUES).sort()).toEqual([...UNSUPPORTED_KEYWORDS].sort());
    expect(Object.keys(CONSTRAINT_VALUES).sort()).toEqual([...CONSTRAINT_KEYWORDS].sort());
  });

  for (const [label, build] of builders) {
    it.each(UNSUPPORTED_KEYWORDS)(`${label}: %s changed, added or removed`, (keyword) => {
      const [before, after] = UNSUPPORTED_VALUES[keyword];
      const base = { type: "string" };
      expectOnlyUnknown(compareContracts(build({ ...base, [keyword]: before }), build({ ...base, [keyword]: after })));
      expectOnlyUnknown(compareContracts(build(base), build({ ...base, [keyword]: after })));
      expectOnlyUnknown(compareContracts(build({ ...base, [keyword]: before }), build(base)));
    });

    it.each(UNSUPPORTED_KEYWORDS)(`${label}: %s stays UNKNOWN when it hides a type change`, (keyword) => {
      const [value] = UNSUPPORTED_VALUES[keyword];
      const findings = compareContracts(
        build({ type: "string", [keyword]: value }),
        build({ type: "number", [keyword]: value }),
      );
      expectOnlyUnknown(findings);
    });

    it.each(CONSTRAINT_KEYWORDS)(`${label}: %s changed is one UNKNOWN at the keyword`, (keyword) => {
      const [before, after] = CONSTRAINT_VALUES[keyword];
      const findings = compareContracts(build({ type: "string", [keyword]: before }), build({ type: "string", [keyword]: after }));
      expectOnlyUnknown(findings);
      expect(findings).toHaveLength(1);
      expect(findings[0]?.oldPointer.endsWith(`/properties/field/${keyword}`)).toBe(true);
      expect(findings[0]?.direction).toBe(label === "event" ? "response" : "request");
    });
  }
});
