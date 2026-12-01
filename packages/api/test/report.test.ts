import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { MemoryRegistryStore } from "../src/memory-store.js";
import { escapeMarkdown, inlineCode, type ReviewReport } from "../src/report.js";

const fixture = (path: string) =>
  readFileSync(fileURLToPath(new URL(`../../../fixtures/${path}`, import.meta.url)), "utf8");

const ORDERS_V1 = fixture("contracts/orders.created.v1.schema.json");
const ORDERS_V2 = fixture("changes/orders.created.v2.schema.json");
const ORDERS_API = fixture("contracts/orders-api.v1.openapi.json");

const ACME_TOKEN = "cp_test_acme_token_000000000001";
const GLOBEX_TOKEN = "cp_test_globex_token_00000000001";

const WS = "/v1/workspaces/acme";
const CONTRACT = `${WS}/services/orders/contracts/orders.created`;
const REPORT = `${CONTRACT}/impact/report`;
const SOURCE = { path: "contracts/orders.created.schema.json", repository: "acme/orders", ref: "main" };
const GENERATED_AT = new Date(Date.UTC(2026, 11, 1, 9, 30, 0));

let app: FastifyInstance;

function call(method: "GET" | "POST" | "PUT", url: string, body?: unknown, token: string | null = ACME_TOKEN) {
  return app.inject({
    method,
    url,
    headers: token ? { authorization: `Bearer ${token}` } : {},
    ...(body === undefined ? {} : { payload: body as object }),
  });
}

beforeEach(async () => {
  let tick = 0;
  const store = new MemoryRegistryStore({ clock: () => new Date(Date.UTC(2026, 10, 27, 12, 0, tick++)) });
  const acme = store.addWorkspace("acme", "Acme | Platform");
  const globex = store.addWorkspace("globex", "Globex");
  store.addToken(acme.id, ACME_TOKEN, "acme-ci");
  store.addToken(globex.id, GLOBEX_TOKEN, "globex-ci");
  app = buildApp({ store, clock: () => GENERATED_AT });
  await app.ready();

  for (const [slug, name] of [
    ["orders", "Orders"],
    ["shipping", "Shipping *core*"],
    ["billing", "Billing"],
    ["audit", "Audit"],
  ] as const) {
    expect((await call("POST", `${WS}/services`, { slug, name })).statusCode).toBe(201);
  }
  for (const content of [ORDERS_V1, ORDERS_V2]) {
    expect((await call("POST", `${CONTRACT}/versions`, { content, source: SOURCE })).statusCode).toBe(201);
  }
  const register = async (consumer: string, body: unknown) =>
    expect((await call("PUT", `${WS}/services/${consumer}/dependencies/orders/orders.created`, body)).statusCode).toBe(201);
  // The spec's demo: v2 retypes orderId and drops customerId, which two consumers read.
  await register("shipping", { version: 1, uses: ["/properties/orderId"] });
  await register("billing", { version: 1, uses: ["/properties/customerId", "/properties/totalCents"] });
  await register("audit", { version: 1, uses: ["/properties/eventId"] });
});

afterEach(async () => {
  await app.close();
});

describe("review report for a stored version", () => {
  it("defaults to Markdown with the rule, field and affected consumers", async () => {
    const response = await call("GET", REPORT);
    expect(response.statusCode).toBe(200);
    expect(response.headers["content-type"]).toBe("text/markdown; charset=utf-8");
    expect(response.headers["content-disposition"]).toBe(
      'attachment; filename="contractpulse-review-orders-orders.created-v2.md"',
    );
    expect(response.headers["cache-control"]).toBe("no-store");

    const markdown = response.body;
    expect(markdown).toMatch(/^# Review report: orders\.created\n/);
    expect(markdown).toContain("- Workspace: Acme \\| Platform (`acme`)");
    expect(markdown).toContain("- Target: version 2 (imported from `acme/orders:contracts/orders.created.schema.json` @ `main`)");
    expect(markdown).toContain("- Verdict: **Breaking**: 2 of 3 registered consumers affected");
    expect(markdown).toContain("- Generated: 2026-12-01T09:30:00.000Z");
    expect(markdown).toMatch(/> Only consumers registered in this workspace are listed; unregistered clients/);
    expect(markdown).toContain("| Breaking | 2 |");

    // Consumers in impact order, names escaped so `*core*` isn't rendered as emphasis.
    const headings = markdown.match(/^### .*$/gm);
    expect(headings).toEqual([
      "### Billing (`billing`): Breaking",
      "### Shipping \\*core\\* (`shipping`): Breaking",
      "### Audit (`audit`): Safe",
    ]);

    const shipping = markdown.slice(markdown.indexOf("### Shipping"), markdown.indexOf("### Audit"));
    expect(shipping).toContain("- Uses: `/properties/orderId`");
    expect(shipping).toMatch(/\| \*\*BREAKING\*\* \| `type\.changed` \| `\/properties\/orderId` \| response \| `\["string"\]` \| `\["number"\]` \| type changed from string to number \|/);
    expect(shipping).toMatch(/3 other findings between these versions do not touch what this consumer uses\./);

    const billing = markdown.slice(markdown.indexOf("### Billing"), markdown.indexOf("### Shipping"));
    expect(billing).toContain("- Missing in the target: `/properties/customerId`");
    expect(billing).toContain("`field.removed`");
    expect(billing).toContain("`required.removed`");

    const audit = markdown.slice(markdown.indexOf("### Audit"));
    expect(audit).toContain("No finding touches what this consumer uses.");
  });

  it("exports the same data as JSON, matching the impact endpoint", async () => {
    const response = await call("GET", `${REPORT}?format=json&version=2`);
    expect(response.statusCode).toBe(200);
    expect(response.headers["content-type"]).toBe("application/json; charset=utf-8");
    expect(response.headers["content-disposition"]).toContain('filename="contractpulse-review-orders-orders.created-v2.json"');

    const report = response.json<ReviewReport>();
    const impact = (await call("GET", `${CONTRACT}/impact?version=2`)).json<{
      summary: unknown;
      consumers: unknown;
      coverage: string;
    }>();
    expect(report).toMatchObject({
      reportVersion: 1,
      generatedAt: "2026-12-01T09:30:00.000Z",
      workspace: { slug: "acme", name: "Acme | Platform" },
      provider: "orders",
      contract: "orders.created",
      target: { stored: true, sequence: 2, matchesLatest: null, kind: "json-schema", source: SOURCE },
      verdict: "breaking",
      coverage: impact.coverage,
    });
    expect(report.summary).toEqual(impact.summary);
    expect(report.consumers).toEqual(impact.consumers);
  });

  it("is byte-identical for the same inputs", async () => {
    const first = await call("GET", REPORT);
    const second = await call("GET", REPORT);
    expect(second.body).toBe(first.body);
  });

  it("reports an older version on its own terms", async () => {
    const markdown = (await call("GET", `${REPORT}?version=1`)).body;
    expect(markdown).toContain("- Verdict: **Safe**: 0 of 3 registered consumers affected");
    expect(markdown).toContain("same canonical content");
  });

  it("says so when no consumer is registered", async () => {
    await call("POST", `${WS}/services/billing/contracts/invoices.issued/versions`, { content: ORDERS_V1, source: SOURCE });
    const markdown = (await call("GET", `${WS}/services/billing/contracts/invoices.issued/impact/report`)).body;
    expect(markdown).toContain("- Verdict: **Safe**: 0 of 0 registered consumers affected");
    expect(markdown).toContain("No consumers are registered for this contract.");
  });

  it("rejects bad queries, unknown versions and other workspaces' tokens", async () => {
    for (const [url, token, status] of [
      [`${REPORT}?format=pdf`, ACME_TOKEN, 400],
      [`${REPORT}?version=0`, ACME_TOKEN, 400],
      [`${REPORT}?extra=1`, ACME_TOKEN, 400],
      [`${REPORT}?version=9`, ACME_TOKEN, 404],
      [`${WS}/services/orders/contracts/orders.shipped/impact/report`, ACME_TOKEN, 404],
      [REPORT, GLOBEX_TOKEN, 404],
      [REPORT, null, 401],
    ] as const) {
      const response = await call("GET", url, undefined, token);
      expect(response.statusCode, url).toBe(status);
      expect(response.headers["content-type"]).toMatch(/^application\/json/);
    }
  });
});

describe("review report for a candidate file", () => {
  it("reports an un-imported file without storing it", async () => {
    const response = await call("POST", REPORT, {
      content: ORDERS_V2,
      source: { path: "contracts/orders.created.schema.json", ref: "feature/retype-order-id" },
    });
    expect(response.statusCode).toBe(200);
    expect(response.headers["content-disposition"]).toMatch(
      /filename="contractpulse-review-orders-orders\.created-candidate-[0-9a-f]{12}\.md"/,
    );
    expect(response.body).toContain(
      "- Target: candidate file `contracts/orders.created.schema.json` @ `feature/retype-order-id`, not imported; same content as stored version 2",
    );
    expect(response.body).toContain("compared with the candidate");

    const versions = (await call("GET", `${CONTRACT}/versions`)).json<{ versions: unknown[] }>();
    expect(versions.versions).toHaveLength(2);
  });

  it("returns JSON for a candidate and refuses another contract kind", async () => {
    const json = await call("POST", `${REPORT}?format=json`, { content: ORDERS_V1, source: { path: "x.json" } });
    expect(json.json<ReviewReport>()).toMatchObject({
      target: { stored: false, sequence: null, matchesLatest: null },
      // Every consumer is pinned to v1, so v1 itself breaks nobody.
      verdict: "safe",
    });

    const openapi = await call("POST", REPORT, { content: ORDERS_API, source: { path: "openapi.json" } });
    expect(openapi.statusCode).toBe(409);
    expect((await call("POST", `${REPORT}?version=1`, { content: ORDERS_V1, source: { path: "x.json" } })).statusCode).toBe(
      400,
    );
  });
});

describe("Markdown escaping", () => {
  it("shows text literally", () => {
    expect(escapeMarkdown("a|b *c* [d](e) <script>")).toBe("a\\|b \\*c\\* \\[d\\](e) \\<script\\>");
    expect(escapeMarkdown("two\nlines")).toBe("two lines");
  });

  it("fences code spans around backticks", () => {
    expect(inlineCode("/properties/id")).toBe("`/properties/id`");
    expect(inlineCode("a`b")).toBe("``a`b``");
    expect(inlineCode("`x`")).toBe("`` `x` ``");
  });
});
