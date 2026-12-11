import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { run, type Output } from "../src/cli.js";
import { ContractError, MAX_CONTRACT_BYTES, loadContract, parseContract } from "../src/contract.js";
import { DEFAULT_LIMITS, LimitExceededError, checkDocumentBounds } from "../src/engine/bounds.js";
import { resolveRef } from "../src/engine/refs.js";
import { compareContracts } from "../src/rules/compare.js";
import { deepContract, largestWithin, pairBytes, refChainContract, type ContractPair, type Shape } from "../bench/synthetic.js";

/**
 * Every limit in docs/limits.md, tested exactly at the boundary (accepted) and one
 * past it (refused), plus contracts as large as the limits allow, which must still
 * parse and compare without exhausting the stack.
 */

const DIALECT = "https://json-schema.org/draft/2020-12/schema";

function codeOf(fn: () => unknown): string | undefined {
  try {
    fn();
  } catch (error) {
    if (error instanceof ContractError) return error.code;
    throw error;
  }
  return undefined;
}

async function loadCode(path: string): Promise<string | undefined> {
  try {
    await loadContract(path);
  } catch (error) {
    if (error instanceof ContractError) return error.code;
    throw error;
  }
  return undefined;
}

/** A JSON Schema document nesting exactly `depth` objects/arrays, counting the root object. */
function schemaWithDepth(depth: number): string {
  const inner = "[".repeat(depth - 1) + "]".repeat(depth - 1);
  return `{"$schema":"${DIALECT}","type":"object","x-nest":${inner}}`;
}

/** A JSON Schema document holding exactly `nodes` JSON values. */
function schemaWithNodes(nodes: number): string {
  // root object + `$schema` string + `type` string + the array = 4 values.
  const items = new Array(nodes - 4).fill(0);
  return JSON.stringify({ $schema: DIALECT, type: "object", "x-items": items });
}

function capture(): Output & { out: string; err: string } {
  const io = {
    out: "",
    err: "",
    stdout: (text: string) => {
      io.out += text;
    },
    stderr: (text: string) => {
      io.err += text;
    },
  };
  return io;
}

async function tempFile(name: string, text: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "contractpulse-limits-"));
  const path = join(dir, name);
  await writeFile(path, text, "utf8");
  return path;
}

/** Pad a JSON object's text with trailing spaces to exactly `bytes` UTF-8 bytes. */
function padTo(text: string, bytes: number): string {
  const missing = bytes - Buffer.byteLength(text, "utf8");
  if (missing < 0) throw new Error(`text is already ${-missing} bytes over`);
  return text + " ".repeat(missing);
}

describe("depth limit", () => {
  const { maxDepth } = DEFAULT_LIMITS;

  it(`accepts exactly ${maxDepth} levels and refuses ${maxDepth + 1}`, () => {
    expect(codeOf(() => parseContract("depth.json", schemaWithDepth(maxDepth)))).toBeUndefined();
    expect(codeOf(() => parseContract("depth.json", schemaWithDepth(maxDepth + 1)))).toBe("LIMIT_EXCEEDED");
  });

  it("counts depth the same way in the text pre-scan and the document walk", () => {
    // The text scan refuses first in parseContract; the document walk must agree on its own.
    expect(() => checkDocumentBounds(JSON.parse(schemaWithDepth(maxDepth)))).not.toThrow();
    expect(() => checkDocumentBounds(JSON.parse(schemaWithDepth(maxDepth + 1)))).toThrow(LimitExceededError);
  });

  it("compares the deepest property nesting that fits", () => {
    const contract = deepContract(31);
    const old = parseContract("old.json", contract.oldText);
    const findings = compareContracts(old, parseContract("new.json", contract.newText));
    expect(findings).toHaveLength(1);
    expect(findings[0]?.rule).toBe("type.changed");
    expect(codeOf(() => parseContract("too-deep.json", deepContract(32).oldText))).toBe("LIMIT_EXCEEDED");
  });
});

describe("node limit", () => {
  const { maxNodes } = DEFAULT_LIMITS;

  it(`accepts exactly ${maxNodes.toLocaleString("en")} values and refuses one more`, () => {
    const atLimit = schemaWithNodes(maxNodes);
    expect(checkDocumentBounds(JSON.parse(atLimit))).toBe(maxNodes);
    expect(codeOf(() => parseContract("nodes.json", atLimit))).toBeUndefined();
    expect(codeOf(() => parseContract("nodes.json", schemaWithNodes(maxNodes + 1)))).toBe("LIMIT_EXCEEDED");
  });
});

describe("string length limit", () => {
  const { maxStringLength } = DEFAULT_LIMITS;
  const withValue = (value: string) => JSON.stringify({ $schema: DIALECT, type: "object", description: value });
  const withKey = (key: string) => JSON.stringify({ $schema: DIALECT, type: "object", properties: { [key]: {} } });

  it(`accepts strings of exactly ${maxStringLength} code units and refuses one more`, () => {
    expect(codeOf(() => parseContract("s.json", withValue("x".repeat(maxStringLength))))).toBeUndefined();
    expect(() => parseContract("s.json", withValue("x".repeat(maxStringLength + 1)))).toThrow(
      /string-length limit of 65536 exceeded at \/description/,
    );
  });

  it("applies the same limit to object keys", () => {
    expect(codeOf(() => parseContract("k.json", withKey("k".repeat(maxStringLength))))).toBeUndefined();
    expect(codeOf(() => parseContract("k.json", withKey("k".repeat(maxStringLength + 1))))).toBe("LIMIT_EXCEEDED");
  });

  it("counts UTF-16 code units, so a character outside the BMP counts twice", () => {
    const astral = "😀".repeat(maxStringLength / 2);
    expect(codeOf(() => parseContract("e.json", withValue(astral)))).toBeUndefined();
    expect(codeOf(() => parseContract("e.json", withValue(`${astral}x`)))).toBe("LIMIT_EXCEEDED");
  });
});

describe("$ref hop limit", () => {
  const { maxRefHops } = DEFAULT_LIMITS;

  /** The response schema refers to Alias0 → Alias1 → … → Alias(n-1) → Target. */
  function aliasChain(aliases: number, targetType: string): string {
    const schemas: Record<string, unknown> = { Target: { type: targetType } };
    for (let index = 0; index < aliases; index += 1) {
      const next = index + 1 < aliases ? `Alias${index + 1}` : "Target";
      schemas[`Alias${index}`] = { $ref: `#/components/schemas/${next}` };
    }
    return JSON.stringify({
      openapi: "3.1.0",
      info: { version: "1" },
      paths: {
        "/x": {
          get: {
            responses: {
              "200": {
                description: "OK",
                content: { "application/json": { schema: { $ref: "#/components/schemas/Alias0" } } },
              },
            },
          },
        },
      },
      components: { schemas },
    });
  }

  it(`follows ${maxRefHops} chained aliases and stops at ${maxRefHops + 1}`, () => {
    const within = JSON.parse(aliasChain(maxRefHops, "string"));
    const past = JSON.parse(aliasChain(maxRefHops + 1, "string"));
    expect(resolveRef(within, "#/components/schemas/Alias0").status).toBe("local");
    expect(resolveRef(past, "#/components/schemas/Alias0").status).toBe("too-deep");
  });

  it("compares through the longest allowed chain and reports a longer one as UNKNOWN", () => {
    const compare = (aliases: number) =>
      compareContracts(
        parseContract("old.json", aliasChain(aliases, "string")),
        parseContract("new.json", aliasChain(aliases, "integer")),
      );

    const within = compare(maxRefHops);
    expect(within.map((finding) => [finding.rule, finding.verdict])).toEqual([["type.changed", "BREAKING"]]);

    const past = compare(maxRefHops + 1);
    expect(past.map((finding) => [finding.rule, finding.verdict])).toEqual([["schema.unsupported", "UNKNOWN"]]);
    expect(past[0]?.message).toContain("is too-deep");
  });
});

describe("unresolved local $refs with identical text", () => {
  const event = (schemas: Record<string, unknown>, root: Record<string, unknown>) =>
    JSON.stringify({ $schema: DIALECT, type: "object", properties: { payload: root }, $defs: schemas });
  const compare = (oldText: string, newText: string) =>
    compareContracts(parseContract("old.json", oldText), parseContract("new.json", newText));

  it("does not report an unchanged reference cycle", () => {
    const cycle = { A: { $ref: "#/$defs/B" }, B: { $ref: "#/$defs/A" } };
    const text = event(cycle, { $ref: "#/$defs/A" });
    expect(compare(text, text)).toEqual([]);
  });

  it("reports a changed target behind a $ref with sibling keywords as UNKNOWN", () => {
    const root = { $ref: "#/$defs/Id", minLength: 3 };
    const findings = compare(event({ Id: { type: "string" } }, root), event({ Id: { type: "integer" } }, root));
    expect(findings.map((finding) => [finding.rule, finding.message])).toEqual([
      ["schema.unsupported", "cannot compare: $ref #/$defs/Id has sibling keywords"],
    ]);
  });

  it("does not report an unchanged $ref with sibling keywords whose target has no further $ref", () => {
    const text = event({ Id: { type: "string" } }, { $ref: "#/$defs/Id", minLength: 3 });
    expect(compare(text, text)).toEqual([]);
  });
});

describe("file size limit", () => {
  const base = JSON.stringify({ $schema: DIALECT, type: "object", properties: { id: { type: "string" } } });

  it(`loads a file of exactly ${MAX_CONTRACT_BYTES} bytes and refuses one more byte`, async () => {
    expect(await loadCode(await tempFile("at.json", padTo(base, MAX_CONTRACT_BYTES)))).toBeUndefined();
    expect(await loadCode(await tempFile("over.json", padTo(base, MAX_CONTRACT_BYTES + 1)))).toBe("TOO_LARGE");
  });

  it("measures bytes, not characters", async () => {
    // 10 strings of 60,000 two-byte characters: 600,000 characters but about 1.2 MB of UTF-8.
    const wide = { $schema: DIALECT, type: "object" } as Record<string, unknown>;
    for (let index = 0; index < 10; index += 1) wide[`x-note-${index}`] = "é".repeat(60_000);
    const text = JSON.stringify(wide);
    expect(text.length).toBeLessThan(MAX_CONTRACT_BYTES);
    expect(await loadCode(await tempFile("utf8.json", text))).toBe("TOO_LARGE");
  });

  it("makes validate exit 1 and diff exit 3 for an oversized file", async () => {
    const small = await tempFile("small.json", base);
    const big = await tempFile("big.json", padTo(base, MAX_CONTRACT_BYTES + 1));

    const validate = capture();
    expect(await run(["validate", big], validate)).toBe(1);
    expect(validate.out + validate.err).toContain("TOO_LARGE");

    const diff = capture();
    expect(await run(["diff", small, big], diff)).toBe(3);
    expect(diff.out + diff.err).toContain("TOO_LARGE");
  });
});

describe("contracts as large as the limits allow", () => {
  /** Loose ceiling for parsing and comparing both versions; the benchmark records real times. */
  const BUDGET_MS = 10_000;

  function compareTimed(contract: ContractPair, limits = DEFAULT_LIMITS) {
    const started = performance.now();
    const old = parseContract("old.json", contract.oldText, limits);
    const findings = compareContracts(old, parseContract("new.json", contract.newText, limits));
    return { findings, elapsed: performance.now() - started };
  }

  it.each<Shape>(["wide", "ref-chain"])("%s: the largest pair under the file limit compares to one finding", (shape) => {
    const contract = largestWithin(shape, MAX_CONTRACT_BYTES);
    expect(pairBytes(contract)).toBeLessThanOrEqual(MAX_CONTRACT_BYTES);
    expect(contract.size).toBeGreaterThan(1_000);

    const { findings, elapsed } = compareTimed(contract);
    expect(findings.map((finding) => [finding.rule, finding.verdict])).toEqual([["type.changed", "BREAKING"]]);
    expect(elapsed).toBeLessThan(BUDGET_MS);
  });

  it("walks a $ref chain thousands of schemas deep without recursion", () => {
    // The JSON is only 6 levels deep, but each link nests the walk one schema further.
    // 20,000 links need 100,000+ values, so this raises the node limit to isolate the walker.
    const contract = refChainContract(20_000);
    const { findings } = compareTimed(contract, { ...DEFAULT_LIMITS, maxNodes: 1_000_000 });
    expect(findings).toHaveLength(1);
    expect(findings[0]?.oldPointer).toBe("/components/schemas/S19999/properties/next");
  });

  it("diffs the largest $ref chain end to end through the CLI", async () => {
    const contract = largestWithin("ref-chain", MAX_CONTRACT_BYTES);
    const oldPath = await tempFile("old.json", contract.oldText);
    const newPath = await tempFile("new.json", contract.newText);

    const io = capture();
    expect(await run(["diff", "--format", "json", oldPath, newPath], io)).toBe(1);
    const report = JSON.parse(io.out) as { verdict: string; findings: { rule: string }[] };
    expect(report.verdict).toBe("BREAKING");
    expect(report.findings.map((finding) => finding.rule)).toEqual(["type.changed"]);
  });
});
