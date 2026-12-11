/**
 * The release walkthrough, end to end: what a fresh reviewer does to see a
 * breaking change and its impact. A fictional `orders.created` event changes
 * `orderId` from string to number and drops `customerId`.
 *
 *  1. the CLI classifies the change without a database
 *  2. the registry stores v1, consumers register what they use
 *  3. the candidate v2 shows exactly the two consumers it breaks
 *  4. v2 is imported; stored impact, the review report and the web UI agree
 *  5. a waiver sets one consumer's finding aside, with the reason on record
 *  6. the pull request check reports the same rules for the same files
 *
 * Steps share state and run in order.
 */
import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";

const apiUrl = inject("apiUrl");
const webUrl = inject("webUrl");
const token = inject("token");
const workspace = inject("workspace");
const repoRoot = inject("repoRoot");
const cli = inject("cli");
const runId = inject("runId");

const V1 = "fixtures/contracts/orders.created.v1.schema.json";
const V2 = "fixtures/changes/orders.created.v2.schema.json";
const CONTRACT = "orders.created";

const provider = `orders-${runId}`;
const billing = `billing-${runId}`;
const shipping = `shipping-${runId}`;
const ledger = `ledger-${runId}`;

const contractPath = `/v1/workspaces/${workspace}/services/${provider}/contracts/${CONTRACT}`;

interface Finding {
  rule: string;
  verdict: "BREAKING" | "UNKNOWN" | "SAFE";
  direction: string;
  oldPointer: string | null;
  newPointer: string | null;
}
interface ConsumerImpact {
  consumer: { slug: string };
  status: "breaking" | "review" | "safe";
  findings: Finding[];
  waived: { waiverId: string; finding: Finding }[];
}
interface Impact {
  summary: { consumers: number; breaking: number; review: number; safe: number };
  consumers: ConsumerImpact[];
  coverage: string;
}

async function call(method: string, path: string, body?: unknown): Promise<{ status: number; json: unknown; text: string; headers: Headers }> {
  const response = await fetch(`${apiUrl}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  let json: unknown = null;
  if (response.headers.get("content-type")?.includes("application/json")) json = JSON.parse(text);
  return { status: response.status, json, text, headers: response.headers };
}

const file = (relative: string) => readFileSync(join(repoRoot, relative), "utf8");
const upload = (relative: string) => ({ content: file(relative), source: { path: relative, repository: "example/orders", ref: "main" } });

function runCli(args: string[]): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync(process.execPath, [cli, ...args], { cwd: repoRoot, encoding: "utf8" });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

/** rule@pointer for each finding, sorted, so CLI and API results compare directly. */
const keys = (findings: Finding[]) => findings.map((f) => `${f.rule}@${f.oldPointer ?? f.newPointer}`).sort();
const byConsumer = (impact: Impact, slug: string): ConsumerImpact => {
  const found = impact.consumers.find((c) => c.consumer.slug === slug);
  if (!found) throw new Error(`no impact entry for ${slug}`);
  return found;
};

describe("a breaking change and its impact, end to end", () => {
  let cliFindings: Finding[] = [];
  let candidateImpact: Impact;
  let workDir: string;

  beforeAll(() => {
    workDir = mkdtempSync(join(tmpdir(), "contractpulse-e2e-"));
  });
  afterAll(() => {
    rmSync(workDir, { recursive: true, force: true });
  });

  it("1. the CLI classifies v1 → v2 without a database", () => {
    const valid = runCli(["validate", V1, V2]);
    expect(valid.status, valid.stderr).toBe(0);

    const text = runCli(["diff", V1, V2]);
    expect(text.status).toBe(1);
    expect(text.stdout).toContain("type.changed");
    expect(text.stdout).toContain("/properties/orderId");

    const json = runCli(["diff", "--format", "json", V1, V2]);
    expect(json.status).toBe(1);
    const report = JSON.parse(json.stdout) as { verdict: string; findings: Finding[] };
    expect(report.verdict).toBe("BREAKING");
    cliFindings = report.findings;
    expect(keys(cliFindings)).toEqual([
      "field.removed@/properties/customerId",
      "required.removed@/properties/customerId",
      "schema.unsupported@/properties/channel/enum",
      "type.changed@/properties/orderId",
    ]);
    // The enum change can't be judged from the schema alone, so it is UNKNOWN, not guessed.
    expect(cliFindings.find((f) => f.rule === "schema.unsupported")?.verdict).toBe("UNKNOWN");

    // --fail-on never always passes; the verdict is still reported.
    expect(runCli(["diff", "--fail-on", "never", V1, V2]).status).toBe(0);
  });

  it("2. the registry stores v1 and the consumers' dependencies", async () => {
    for (const [slug, name] of [
      [provider, "Orders"],
      [billing, "Billing"],
      [shipping, "Shipping"],
      [ledger, "Ledger"],
    ]) {
      const created = await call("POST", `/v1/workspaces/${workspace}/services`, { slug, name });
      expect(created.status, created.text).toBe(201);
    }

    const v1 = await call("POST", `${contractPath}/versions`, upload(V1));
    expect(v1.status, v1.text).toBe(201);
    expect(v1.json).toMatchObject({ created: true, version: { sequence: 1, declaredVersion: "1.0.0" } });

    // The same content again (keys reordered) is recognised by its canonical hash.
    const again = await call("POST", `${contractPath}/versions`, upload("fixtures/equivalent/orders.created.v1.reordered.schema.json"));
    expect(again.status).toBe(200);
    expect(again.json).toMatchObject({ created: false, version: { sequence: 1 } });

    const uses: Record<string, string[]> = {
      [billing]: ["/properties/orderId", "/properties/totalCents"],
      [shipping]: ["/properties/orderId", "/properties/customerId"],
      [ledger]: ["/properties/totalCents", "/properties/currency"],
    };
    for (const [consumer, pointers] of Object.entries(uses)) {
      const put = await call("PUT", `/v1/workspaces/${workspace}/services/${consumer}/dependencies/${provider}/${CONTRACT}`, {
        version: 1,
        uses: pointers,
      });
      expect(put.status, put.text).toBe(201);
    }

    // A typo in a used field is refused rather than hiding the consumer later.
    const typo = await call("PUT", `/v1/workspaces/${workspace}/services/${ledger}/dependencies/${provider}/${CONTRACT}`, {
      version: 1,
      uses: ["/properties/totalCent"],
    });
    expect(typo.status).toBe(422);
    expect(typo.json).toMatchObject({ error: { code: "UNKNOWN_POINTER" } });

    const consumers = await call("GET", `${contractPath}/consumers`);
    expect(consumers.status).toBe(200);
    const listed = (consumers.json as { consumers: { consumer: { slug: string } }[] }).consumers.map((c) => c.consumer.slug);
    expect(listed.sort()).toEqual([billing, ledger, shipping].sort());
  });

  it("3. the candidate v2 breaks exactly the two consumers that use what changed", async () => {
    const response = await call("POST", `${contractPath}/impact`, upload(V2));
    expect(response.status, response.text).toBe(200);
    candidateImpact = response.json as Impact;

    expect(candidateImpact.summary).toEqual({ consumers: 3, breaking: 2, review: 0, safe: 1, waived: 0 });
    expect(byConsumer(candidateImpact, billing).status).toBe("breaking");
    expect(keys(byConsumer(candidateImpact, billing).findings)).toEqual(["type.changed@/properties/orderId"]);
    expect(byConsumer(candidateImpact, shipping).status).toBe("breaking");
    expect(keys(byConsumer(candidateImpact, shipping).findings)).toEqual([
      "field.removed@/properties/customerId",
      "required.removed@/properties/customerId",
      "type.changed@/properties/orderId",
    ]);
    expect(byConsumer(candidateImpact, ledger).status).toBe("safe");

    // Every finding shown to a consumer is one the CLI reported for the same files.
    const cliKeys = new Set(keys(cliFindings));
    for (const consumer of candidateImpact.consumers) {
      for (const key of keys(consumer.findings)) expect(cliKeys.has(key)).toBe(true);
    }
    // Impact never claims to know clients that didn't register.
    expect(candidateImpact.coverage).toMatch(/unregistered clients/);

    // Nothing was stored by the candidate check.
    const versions = await call("GET", `${contractPath}/versions`);
    expect((versions.json as { versions: unknown[] }).versions).toHaveLength(1);
  });

  it("4. after importing v2, stored impact, the review report and the web UI agree", async () => {
    const v2 = await call("POST", `${contractPath}/versions`, upload(V2));
    expect(v2.status, v2.text).toBe(201);
    expect(v2.json).toMatchObject({ created: true, version: { sequence: 2, declaredVersion: "2.0.0" } });

    const stored = (await call("GET", `${contractPath}/impact?version=2`)).json as Impact;
    expect(stored.summary).toEqual(candidateImpact.summary);
    for (const slug of [billing, shipping, ledger]) {
      expect(byConsumer(stored, slug).status).toBe(byConsumer(candidateImpact, slug).status);
      expect(keys(byConsumer(stored, slug).findings)).toEqual(keys(byConsumer(candidateImpact, slug).findings));
    }

    const markdown = await call("GET", `${contractPath}/impact/report?version=2`);
    expect(markdown.status).toBe(200);
    expect(markdown.headers.get("content-disposition")).toMatch(/^attachment; filename=".+\.md"$/);
    for (const text of [billing, shipping, ledger, "type.changed", "field.removed", "/properties/orderId"]) {
      expect(markdown.text).toContain(text);
    }

    const json = await call("GET", `${contractPath}/impact/report?version=2&format=json`);
    expect(json.status).toBe(200);
    expect(JSON.parse(json.text)).toMatchObject({ reportVersion: 1 });

    // The web UI renders the same impact from the API, with the token kept server-side.
    const page = await fetch(`${webUrl}/services/${provider}/contracts/${CONTRACT}/versions/2`);
    expect(page.status).toBe(200);
    const html = (await page.text()).replaceAll("<!-- -->", "");
    expect(html).toContain(`id="consumer-${billing}"`);
    expect(html).toContain(`id="consumer-${shipping}"`);
    expect(html).toContain(`id="consumer-${ledger}"`);
    expect(html).toContain("impact-breaking");
    expect(html).toContain("type.changed");
    expect(html).not.toContain(token);

    const download = await fetch(`${webUrl}/services/${provider}/contracts/${CONTRACT}/versions/2/report?format=markdown`);
    expect(download.status).toBe(200);
    expect(await download.text()).toContain(shipping);

    const missing = await fetch(`${webUrl}/services/${provider}/contracts/${CONTRACT}/versions/99`);
    expect(missing.status).toBe(404);
  });

  it("5. a waiver sets billing's finding aside until it expires, and stays on record", async () => {
    const expiresAt = new Date(Date.now() + 7 * 24 * 3600 * 1000).toISOString();
    const granted = await call("POST", `${contractPath}/waivers`, {
      rule: "type.changed",
      pointer: "/properties/orderId",
      consumer: billing,
      reason: "Billing parses orderId as a number since its release 4.2.",
      expiresAt,
    });
    expect(granted.status, granted.text).toBe(201);
    const waiverId = (granted.json as { waiver: { id: string } }).waiver.id;

    const impact = (await call("GET", `${contractPath}/impact?version=2`)).json as Impact;
    const billingImpact = byConsumer(impact, billing);
    expect(billingImpact.status).toBe("safe");
    expect(billingImpact.waived.map((w) => w.waiverId)).toEqual([waiverId]);
    // The waiver names one consumer; shipping is still broken by the same change.
    expect(byConsumer(impact, shipping).status).toBe("breaking");

    const revoked = await call("POST", `${contractPath}/waivers/${waiverId}/revoke`, { reason: "Release 4.2 was rolled back." });
    expect(revoked.status, revoked.text).toBe(200);
    const after = (await call("GET", `${contractPath}/impact?version=2`)).json as Impact;
    expect(byConsumer(after, billing).status).toBe("breaking");

    const detail = await call("GET", `${contractPath}/waivers/${waiverId}`);
    expect(detail.json).toMatchObject({ waiver: { state: "revoked" } });
  });

  it("6. the pull request check reports the same rules for the same files", () => {
    mkdirSync(join(workDir, "base", "events"), { recursive: true });
    mkdirSync(join(workDir, "head", "events"), { recursive: true });
    cpSync(join(repoRoot, V1), join(workDir, "base", "events", "orders.created.schema.json"));
    cpSync(join(repoRoot, V2), join(workDir, "head", "events", "orders.created.schema.json"));

    const check = runCli(["pr-check", "--base", join(workDir, "base"), "--head", join(workDir, "head"), "--simulation"]);
    expect(check.status, check.stderr).toBe(1);
    expect(check.stdout).toContain("events/orders.created.schema.json");
    for (const rule of new Set(cliFindings.map((f) => f.rule))) expect(check.stdout).toContain(rule);
    // A local run is labelled as a simulation, never presented as a real pull request.
    expect(check.stdout.toLowerCase()).toContain("simulation");
  });
});
