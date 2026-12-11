import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { MAX_CONTRACT_BYTES } from "../src/contract.js";
import { DEFAULT_LIMITS } from "../src/engine/bounds.js";
import { MAX_CONTRACT_FILES } from "../src/pr-check.js";
import { MAX_FINDINGS_PER_FILE } from "../src/report/markdown.js";

/** Keeps the limits table in docs/limits.md equal to the constants the code enforces. */
const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const doc = readFileSync(`${ROOT}docs/limits.md`, "utf8");

function limitsTable(): Map<string, string[]> {
  const start = doc.indexOf("\n## Limits\n");
  const lines = doc.slice(start, doc.indexOf("\n## ", start + 1)).split("\n");
  const first = lines.findIndex((line) => line.startsWith("|"));
  const rows = new Map<string, string[]>();
  for (const line of lines.slice(first + 2)) {
    if (!line.startsWith("|")) break;
    const cells = line.slice(1, -1).split("|").map((cell) => cell.trim());
    rows.set(cells[0] ?? "", cells);
  }
  return rows;
}

/** `1,048,576 bytes` → 1048576. */
const numberIn = (cell: string): number => Number(/^[\d,]+/.exec(cell)?.[0].replace(/,/g, ""));

describe("docs/limits.md", () => {
  const table = limitsTable();
  const expected: Array<[string, number, string]> = [
    ["File size", MAX_CONTRACT_BYTES, "MAX_CONTRACT_BYTES"],
    ["Nesting depth", DEFAULT_LIMITS.maxDepth, "maxDepth"],
    ["JSON values", DEFAULT_LIMITS.maxNodes, "maxNodes"],
    ["String or key length", DEFAULT_LIMITS.maxStringLength, "maxStringLength"],
    ["`$ref` hops", DEFAULT_LIMITS.maxRefHops, "maxRefHops"],
    ["Contract files per tree", MAX_CONTRACT_FILES, "MAX_CONTRACT_FILES"],
    ["Findings listed per file", MAX_FINDINGS_PER_FILE, "MAX_FINDINGS_PER_FILE"],
  ];

  it("has exactly one row per enforced limit", () => {
    expect([...table.keys()].sort()).toEqual(expected.map(([name]) => name).sort());
  });

  it.each(expected)("%s is %d and names %s", (name, value, constant) => {
    const row = table.get(name) ?? [];
    expect(numberIn(row[1] ?? "")).toBe(value);
    expect(row[2]).toContain(`\`${constant}\``);
  });

  it("covers every key of DEFAULT_LIMITS", () => {
    const named = expected.map(([, , constant]) => constant);
    for (const key of Object.keys(DEFAULT_LIMITS)) expect(named).toContain(key);
  });
});
