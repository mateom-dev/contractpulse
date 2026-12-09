import { copyFile, mkdir, mkdtemp, readFile, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { run, type Output } from "../src/cli.js";
import { listContractFiles, MAX_CONTRACT_FILES, runPrCheck } from "../src/pr-check.js";
import { escapeMarkdown, formatMarkdown, MAX_FINDINGS_PER_FILE } from "../src/report/markdown.js";

const fixture = (name: string) => fileURLToPath(new URL(`../../../fixtures/${name}`, import.meta.url));

function capture(): Output & { out: string; err: string } {
  const sink = {
    out: "",
    err: "",
    stdout(text: string) {
      sink.out += text;
    },
    stderr(text: string) {
      sink.err += text;
    },
  };
  return sink;
}

/** Two empty trees, `base` and `head`, plus a helper to put files in them. */
async function trees() {
  const root = await mkdtemp(join(tmpdir(), "contractpulse-pr-"));
  const base = join(root, "base");
  const head = join(root, "head");
  await mkdir(base);
  await mkdir(head);
  const put = async (tree: string, path: string, content: string | object) => {
    const target = join(tree, ...path.split("/"));
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, typeof content === "string" ? content : JSON.stringify(content));
  };
  const copy = async (tree: string, path: string, source: string) => {
    const target = join(tree, ...path.split("/"));
    await mkdir(dirname(target), { recursive: true });
    await copyFile(fixture(source), target);
  };
  return { root, base, head, put, copy };
}

const schema = (properties: Record<string, unknown>, required: string[] = []) => ({
  $schema: "https://json-schema.org/draft/2020-12/schema",
  type: "object",
  required,
  properties,
});

const EVENT = "events/orders.created.schema.json";

describe("listContractFiles", () => {
  it("lists nested *.json files sorted, skipping hidden dirs, node_modules, other files and symlinks", async () => {
    const { root, base, put } = await trees();
    await put(base, "b.json", "{}");
    await put(base, "a/z.json", "{}");
    await put(base, "a/readme.md", "x");
    await put(base, ".git/config.json", "{}");
    await put(base, "node_modules/pkg/package.json", "{}");
    await put(root, "outside.json", "{}");
    await symlink(join(root, "outside.json"), join(base, "linked.json"));
    await symlink(root, join(base, "linked-dir"));

    expect(await listContractFiles(base)).toEqual(["a/z.json", "b.json"]);
  });

  it("refuses a missing root and trees with too many files", async () => {
    const { root, base, put } = await trees();
    await expect(listContractFiles(join(root, "missing"))).rejects.toMatchObject({ code: "NOT_A_DIRECTORY" });
    for (let i = 0; i <= MAX_CONTRACT_FILES; i += 1) await put(base, `c${i}.json`, "{}");
    await expect(listContractFiles(base)).rejects.toMatchObject({ code: "TOO_MANY_FILES" });
  });
});

describe("runPrCheck", () => {
  it("judges a changed contract with the same rules as diff", async () => {
    const { base, head, copy } = await trees();
    await copy(base, EVENT, "contracts/orders.created.v1.schema.json");
    await copy(head, EVENT, "changes/orders.created.v2.schema.json");
    await copy(base, "api/orders.openapi.json", "contracts/orders-api.v1.openapi.json");
    await copy(head, "api/orders.openapi.json", "equivalent/orders-api.v1.reordered.openapi.json");

    const result = await runPrCheck(base, head, "breaking");
    expect(result.files.map((file) => [file.path, file.status])).toEqual([
      ["api/orders.openapi.json", "unchanged"],
      [EVENT, "changed"],
    ]);
    const event = result.files[1];
    expect(event?.verdict).toBe("BREAKING");
    expect(event?.findings.some((finding) => finding.rule === "required.removed")).toBe(true);
    expect(result).toMatchObject({ verdict: "BREAKING", failed: true, invalid: false });
  });

  it("passes added contracts and fails removed ones", async () => {
    const added = await trees();
    await added.put(added.head, "new.json", schema({ id: { type: "string" } }));
    expect(await runPrCheck(added.base, added.head, "breaking")).toMatchObject({ verdict: "SAFE", failed: false });

    const removed = await trees();
    await removed.put(removed.base, "old.json", schema({ id: { type: "string" } }));
    const result = await runPrCheck(removed.base, removed.head, "breaking");
    expect(result.files[0]).toMatchObject({ path: "old.json", status: "removed", verdict: "BREAKING" });
    expect(result.failed).toBe(true);
  });

  it("marks an invalid head contract as invalid and an unreadable base as UNKNOWN", async () => {
    const { base, head, put } = await trees();
    await put(base, "broken-head.json", schema({ id: { type: "string" } }));
    await put(head, "broken-head.json", "{ not json");
    await put(base, "broken-base.json", "{ not json");
    await put(head, "broken-base.json", schema({ id: { type: "string" } }));

    const result = await runPrCheck(base, head, "never");
    expect(result.files.map((file) => [file.path, file.status, file.verdict, file.error?.code])).toEqual([
      ["broken-base.json", "unreadable-base", "UNKNOWN", "INVALID_JSON"],
      ["broken-head.json", "invalid", "BREAKING", "INVALID_JSON"],
    ]);
    // An invalid proposal fails the check whatever --fail-on says.
    expect(result).toMatchObject({ invalid: true, failed: true });
  });

  it("treats a contract that changes kind as invalid", async () => {
    const { base, head, put, copy } = await trees();
    await put(base, "orders.json", schema({ id: { type: "string" } }));
    await copy(head, "orders.json", "contracts/orders-api.v1.openapi.json");
    const result = await runPrCheck(base, head, "breaking");
    expect(result.files[0]).toMatchObject({ status: "invalid", error: { code: "KIND_MISMATCH" } });
  });

  it("applies --fail-on to the worst verdict across files", async () => {
    const { base, head, put } = await trees();
    await put(base, "base-broken.json", "[]");
    await put(head, "base-broken.json", schema({}));
    expect(await runPrCheck(base, head, "breaking")).toMatchObject({ verdict: "UNKNOWN", failed: false });
    expect(await runPrCheck(base, head, "unknown")).toMatchObject({ verdict: "UNKNOWN", failed: true });
  });
});

describe("formatMarkdown", () => {
  it("escapes Markdown and HTML so contract text can't add links, images or table cells", () => {
    expect(escapeMarkdown("<img src=x onerror=alert(1)> | [x](http://evil) `code`\nnext")).toBe(
      "&lt;img src=x onerror=alert\\(1\\)&gt; \\| \\[x\\]\\(http://evil\\) \\`code\\` next",
    );
  });

  it("renders hostile property names and values inertly", async () => {
    const { base, head, put } = await trees();
    const name = "<script>x</script>|`[a](b)`";
    await put(base, "e.json", schema({ [name]: { type: "string" } }, [name]));
    await put(head, "e.json", schema({ [name]: { type: "integer" } }, [name]));

    const markdown = formatMarkdown(await runPrCheck(base, head, "breaking"));
    expect(markdown).not.toContain("<script>");
    expect(markdown).not.toContain("](b)");
    expect(markdown).toContain("&#60;script&#62;");
    // Every table row keeps its six cells.
    const findingRows = markdown.split("\n").filter((line) => line.startsWith("| BREAKING |"));
    expect(findingRows.length).toBeGreaterThan(0);
    for (const row of findingRows) expect(row.split(/(?<!\\)\|/).length).toBe(8);
  });

  it("caps the findings listed per file", async () => {
    const { base, head, put } = await trees();
    const count = MAX_FINDINGS_PER_FILE + 5;
    const before = Object.fromEntries(Array.from({ length: count }, (_, i) => [`f${i}`, { type: "string" }]));
    await put(base, "wide.json", schema(before));
    await put(head, "wide.json", schema({}));

    const markdown = formatMarkdown(await runPrCheck(base, head, "breaking"));
    expect(markdown.split("\n").filter((line) => line.startsWith("| BREAKING |"))).toHaveLength(MAX_FINDINGS_PER_FILE);
    expect(markdown).toContain(`${count - MAX_FINDINGS_PER_FILE} more findings not shown`);
  });

  it("labels a simulation and reports when nothing changed", async () => {
    const { base, head, copy } = await trees();
    await copy(base, EVENT, "contracts/orders.created.v1.schema.json");
    await copy(head, EVENT, "equivalent/orders.created.v1.reordered.schema.json");

    const markdown = formatMarkdown(await runPrCheck(base, head, "breaking"), { simulation: true, title: "Demo" });
    expect(markdown).toContain("## Demo");
    expect(markdown).toContain("**Local simulation.**");
    expect(markdown).toContain("✅ **Passed**");
    expect(markdown).toContain("No contract changed (1 checked).");
    expect(formatMarkdown(await runPrCheck(base, head, "breaking"))).not.toContain("simulation");
  });
});

describe("contractpulse pr-check", () => {
  it("prints the report and exits 1 on a breaking change", async () => {
    const { base, head, copy } = await trees();
    await copy(base, EVENT, "contracts/orders.created.v1.schema.json");
    await copy(head, EVENT, "changes/orders.created.v2.schema.json");

    const sink = capture();
    expect(await run(["pr-check", "--base", base, "--head", head], sink)).toBe(1);
    expect(sink.out).toContain("❌ **Failed**");
    expect(sink.out).toContain(`| <code>${EVENT}</code> | changed | BREAKING |`);
    expect(sink.out).toContain("<code>required.removed</code>");

    const again = capture();
    await run(["pr-check", "--base", base, "--head", head], again);
    expect(again.out).toBe(sink.out);

    expect(await run(["pr-check", "--base", base, "--head", head, "--fail-on", "never"], capture())).toBe(0);
  });

  it("exits 3 for an invalid proposal or a missing tree, and 2 for usage errors", async () => {
    const { root, base, head, put } = await trees();
    await put(head, "bad.json", await readFile(fixture("invalid/swagger-2.json"), "utf8"));

    const invalid = capture();
    expect(await run(["pr-check", "--base", base, "--head", head], invalid)).toBe(3);
    expect(invalid.err).toContain("bad.json");
    expect(invalid.out).toContain("invalid contract");

    const missing = capture();
    expect(await run(["pr-check", "--base", join(root, "nope"), "--head", head], missing)).toBe(3);
    expect(missing.err).toContain("NOT_A_DIRECTORY");

    expect(await run(["pr-check", "--base", base], capture())).toBe(2);
    expect(await run(["pr-check", "--base", base, "--head", head, "--fail-on", "always"], capture())).toBe(2);
    expect(await run(["pr-check", "--base", base, "--head", head, "extra"], capture())).toBe(2);
  });
});
