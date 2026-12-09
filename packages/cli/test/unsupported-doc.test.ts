import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parseContract } from "../src/contract.js";
import { compareContracts } from "../src/rules/compare.js";
import { CONSTRAINT_KEYWORDS, UNSUPPORTED_KEYWORDS } from "../src/rules/walk.js";

/**
 * Keeps docs/unsupported-schema-forms.md equal to what the engine does: the
 * keyword tables list exactly the keywords the walker refuses, their golden
 * cases exist and end UNKNOWN, and every "not compared" row still produces no
 * finding (so a new rule can't land without updating the page).
 */
const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const doc = readFileSync(`${ROOT}docs/unsupported-schema-forms.md`, "utf8");

/** Body rows of the first table after `## heading`, as trimmed cells. */
function tableRows(heading: string): string[][] {
  const start = doc.indexOf(`\n## ${heading}\n`);
  if (start < 0) throw new Error(`missing section: ${heading}`);
  const end = doc.indexOf("\n## ", start + 1);
  const lines = doc.slice(start, end < 0 ? undefined : end).split("\n");
  const first = lines.findIndex((line) => line.startsWith("|"));
  const rows: string[][] = [];
  for (const line of lines.slice(first + 2)) {
    if (!line.startsWith("|")) break;
    rows.push(line.slice(1, -1).split("|").map((cell) => cell.trim()));
  }
  return rows;
}

const ticked = (cell: string): string[] => [...cell.matchAll(/`([^`]+)`/g)].map((match) => match[1] as string);

function goldenCasesIn(rows: readonly string[][]): string[] {
  return [...new Set(rows.flatMap((row) => ticked(row.at(-1) ?? "")))].sort();
}

describe("docs/unsupported-schema-forms.md", () => {
  const structure = tableRows("Composition and structure keywords");
  const constraints = tableRows("Value constraints");
  const references = tableRows("References and schema shapes");

  it("lists exactly the composition and structure keywords the walker refuses", () => {
    expect(structure.map((row) => ticked(row[0] ?? "")[0]).sort()).toEqual([...UNSUPPORTED_KEYWORDS].sort());
  });

  it("lists exactly the value constraints the walker reports", () => {
    expect(constraints.map((row) => ticked(row[0] ?? "")[0]).sort()).toEqual([...CONSTRAINT_KEYWORDS].sort());
  });

  it.each(goldenCasesIn([...structure, ...constraints, ...references]))("golden case %s exists and is UNKNOWN", (name) => {
    const expectedFile = `${ROOT}fixtures/golden/${name}/expected.json`;
    expect(existsSync(expectedFile)).toBe(true);
    const expected = JSON.parse(readFileSync(expectedFile, "utf8")) as { verdict: string; findings: { rule: string }[] };
    expect(expected.verdict).toBe("UNKNOWN");
    expect(expected.findings.some((finding) => finding.rule === "schema.unsupported")).toBe(true);
  });

  it("quotes every UNKNOWN message the walker can produce", () => {
    const source = readFileSync(`${ROOT}packages/cli/src/rules/walk.ts`, "utf8");
    for (const fixed of [
      "which the rules do not cover yet",
      "value constraints are not classified yet",
      "cannot compare: ",
      "boolean or non-object schema changed",
      "items changed shape (tuple, boolean or added/removed)",
    ]) {
      expect(source).toContain(fixed);
      expect(doc).toContain(fixed);
    }
  });
});

const operation = {
  parameters: [{ in: "query", name: "q", required: false, schema: { type: "string" } }],
  requestBody: { content: { "application/json": { schema: { type: "string" } } } },
  responses: {
    "200": { description: "ok", content: { "application/json": { schema: { type: "string" } } } },
    "404": { description: "missing", content: { "application/json": { schema: { type: "string" } } } },
  },
};

const openApi = (paths: Record<string, unknown>, extra: Record<string, unknown> = {}): string =>
  JSON.stringify({ openapi: "3.1.0", info: { title: "t", version: "1" }, paths, ...extra });

const withOperation = (changed: Record<string, unknown>, extra?: Record<string, unknown>): string =>
  openApi({ "/orders": { post: { ...operation, ...changed } } }, extra);

/** One changed document per row of the "Not compared at all" table. */
const NOT_COMPARED: Record<string, string> = {
  "operation-removed": openApi({}),
  "response-removed": withOperation({ responses: { "200": operation.responses["200"] } }),
  "parameter-removed": withOperation({ parameters: [] }),
  "parameter-added-required": withOperation({
    parameters: [...operation.parameters, { in: "query", name: "r", required: true, schema: { type: "string" } }],
  }),
  "parameter-now-required": withOperation({ parameters: [{ ...operation.parameters[0], required: true }] }),
  "parameter-style": withOperation({ parameters: [{ ...operation.parameters[0], style: "form", explode: false }] }),
  "request-body-required": withOperation({ requestBody: { ...operation.requestBody, required: true } }),
  "non-json-media-type": withOperation({
    requestBody: { content: { ...operation.requestBody.content, "application/xml": { schema: { type: "integer" } } } },
  }),
  security: withOperation({ security: [{ apiKey: [] }] }, {
    components: { securitySchemes: { apiKey: { type: "apiKey", in: "header", name: "X-Key" } } },
  }),
};

describe("changes the engine does not compare yet", () => {
  const rows = tableRows("Not compared at all");

  it("documents every probed change", () => {
    expect(rows.map((row) => ticked(row[0] ?? "")[0]).sort()).toEqual(Object.keys(NOT_COMPARED).sort());
  });

  it.each(Object.keys(NOT_COMPARED).sort())("%s produces no finding", (name) => {
    const before = parseContract("old.json", withOperation({}));
    const after = parseContract("new.json", NOT_COMPARED[name] as string);
    expect(before.hash).not.toBe(after.hash);
    expect(compareContracts(before, after)).toEqual([]);
  });
});
