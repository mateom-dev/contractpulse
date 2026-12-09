import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { MemoryRegistryStore } from "../src/memory-store.js";

const fixture = (path: string) =>
  readFileSync(fileURLToPath(new URL(`../../../fixtures/${path}`, import.meta.url)), "utf8");

const ORDERS_V1 = fixture("contracts/orders.created.v1.schema.json");
const ORDERS_V2 = fixture("changes/orders.created.v2.schema.json");

const ACME_TOKEN = "cp_test_acme_token_000000000001";
const GLOBEX_TOKEN = "cp_test_globex_token_00000000001";

const WS = "/v1/workspaces/acme";
const CONTRACT = `${WS}/services/orders/contracts/orders.created`;
const WAIVERS = `${CONTRACT}/waivers`;
const IMPACT = `${CONTRACT}/impact`;
const SOURCE = { path: "contracts/orders.created.schema.json" };

const DAY = 24 * 60 * 60 * 1000;
const START = Date.UTC(2026, 11, 2, 9, 0, 0);

/** Shipping reads orderId, which v2 retypes from string to integer. */
const SHIPPING_WAIVER = {
  rule: "type.changed",
  pointer: "/properties/orderId",
  consumer: "shipping",
  reason: "Shipping deploys the integer orderId parser on 2026-12-05",
};

interface WaiverBody {
  id: string;
  consumer: string | null;
  rule: string;
  pointer: string;
  state: string;
  createdBy: string;
  createdAt: string;
  expiresAt: string;
  revokedAt: string | null;
  revokedBy: string | null;
  revokeReason: string | null;
  events?: Array<{ action: string; actor: string; note: string; at: string }>;
}

interface ImpactConsumer {
  consumer: { slug: string };
  status: string;
  findings: Array<{ rule: string; oldPointer: string }>;
  waived: Array<{ waiverId: string; expiresAt: string; finding: { rule: string; oldPointer: string } }>;
  lapsedWaivers: string[];
  missingPointers: string[];
}

interface ImpactBody {
  summary: { consumers: number; breaking: number; review: number; safe: number; waived: number };
  consumers: ImpactConsumer[];
}

let app: FastifyInstance;
let now: number;

function call(method: "GET" | "POST" | "PUT", url: string, body?: unknown, token: string | null = ACME_TOKEN) {
  return app.inject({
    method,
    url,
    headers: token ? { authorization: `Bearer ${token}` } : {},
    ...(body === undefined ? {} : { payload: body as object }),
  });
}

const inDays = (days: number) => new Date(now + days * DAY).toISOString();

async function grant(overrides: Record<string, unknown> = {}): Promise<WaiverBody> {
  const response = await call("POST", WAIVERS, { ...SHIPPING_WAIVER, expiresAt: inDays(7), ...overrides });
  expect(response.statusCode).toBe(201);
  return response.json<{ waiver: WaiverBody }>().waiver;
}

async function impact(): Promise<ImpactBody> {
  const response = await call("GET", IMPACT);
  expect(response.statusCode).toBe(200);
  return response.json<ImpactBody>();
}

const consumerIn = (body: ImpactBody, slug: string) => body.consumers.find((entry) => entry.consumer.slug === slug)!;

beforeEach(async () => {
  now = START;
  const clock = () => new Date(now);
  const store = new MemoryRegistryStore({ clock });
  const acme = store.addWorkspace("acme", "Acme");
  const globex = store.addWorkspace("globex", "Globex");
  store.addToken(acme.id, ACME_TOKEN, "release-manager");
  store.addToken(globex.id, GLOBEX_TOKEN, "globex-ci");
  app = buildApp({ store, clock });
  await app.ready();

  for (const slug of ["orders", "shipping", "billing", "reporting"]) {
    expect((await call("POST", `${WS}/services`, { slug, name: slug })).statusCode).toBe(201);
  }
  for (const content of [ORDERS_V1, ORDERS_V2]) {
    expect((await call("POST", `${CONTRACT}/versions`, { content, source: SOURCE })).statusCode).toBe(201);
  }
  const register = async (consumer: string, body: unknown) =>
    expect((await call("PUT", `${WS}/services/${consumer}/dependencies/orders/orders.created`, body)).statusCode).toBe(201);
  await register("shipping", { version: 1, uses: ["/properties/orderId"] });
  await register("billing", { version: 1, uses: ["/properties/customerId"] });
  await register("reporting", { version: 1 });
});

afterEach(async () => {
  await app.close();
});

describe("granting waivers", () => {
  it("records who granted it, why and until when, with a created event", async () => {
    const waiver = await grant();
    expect(waiver).toMatchObject({
      consumer: "shipping",
      rule: "type.changed",
      pointer: "/properties/orderId",
      state: "active",
      createdBy: "release-manager",
      createdAt: new Date(START).toISOString(),
      expiresAt: new Date(START + 7 * DAY).toISOString(),
      revokedAt: null,
    });

    const detail = (await call("GET", `${WAIVERS}/${waiver.id}`)).json<{ waiver: WaiverBody }>().waiver;
    expect(detail.events).toEqual([
      { action: "created", actor: "release-manager", note: SHIPPING_WAIVER.reason, at: new Date(START).toISOString() },
    ]);
  });

  it("requires an expiry in the future and at most 90 days ahead", async () => {
    for (const expiresAt of [inDays(0), inDays(-1), new Date(now + 90 * DAY + 1000).toISOString()]) {
      const response = await call("POST", WAIVERS, { ...SHIPPING_WAIVER, expiresAt });
      expect([response.statusCode, response.json().error.code]).toEqual([422, "INVALID_EXPIRY"]);
    }
    expect((await call("POST", WAIVERS, SHIPPING_WAIVER)).statusCode).toBe(400);
    expect((await grant({ expiresAt: inDays(90) })).state).toBe("active");
  });

  it("rejects unknown rules, malformed pointers, short reasons and extra fields", async () => {
    const bodies = [
      { rule: "field.renamed" },
      { pointer: "properties/orderId" },
      { reason: "ok" },
      { expiresAt: "next week" },
      { approvedBy: "someone" },
    ];
    for (const override of bodies) {
      const response = await call("POST", WAIVERS, { ...SHIPPING_WAIVER, expiresAt: inDays(7), ...override });
      expect(response.statusCode).toBe(400);
    }
  });

  it("refuses unknown consumers and contracts, and the provider waiving for itself", async () => {
    const unknownConsumer = await call("POST", WAIVERS, { ...SHIPPING_WAIVER, consumer: "nobody", expiresAt: inDays(7) });
    expect(unknownConsumer.statusCode).toBe(404);
    const self = await call("POST", WAIVERS, { ...SHIPPING_WAIVER, consumer: "orders", expiresAt: inDays(7) });
    expect([self.statusCode, self.json().error.code]).toEqual([422, "SELF_DEPENDENCY"]);
    const unknownContract = await call("POST", `${WS}/services/orders/contracts/orders.shipped/waivers`, {
      ...SHIPPING_WAIVER,
      expiresAt: inDays(7),
    });
    expect(unknownContract.statusCode).toBe(404);
  });
});

describe("waivers in impact results", () => {
  it("sets a matching finding aside for the named consumer only", async () => {
    const before = await impact();
    expect(consumerIn(before, "shipping").status).toBe("breaking");

    const waiver = await grant();
    const after = await impact();
    const shipping = consumerIn(after, "shipping");
    expect(shipping).toMatchObject({ status: "safe", findings: [], lapsedWaivers: [] });
    expect(shipping.waived).toEqual([
      {
        waiverId: waiver.id,
        expiresAt: waiver.expiresAt,
        finding: expect.objectContaining({ rule: "type.changed", oldPointer: "/properties/orderId" }),
      },
    ]);
    // Reporting relies on the whole contract and isn't covered by a shipping-only waiver.
    expect(consumerIn(after, "reporting").findings.map((finding) => finding.rule)).toContain("type.changed");
    expect(consumerIn(after, "reporting").status).toBe("breaking");
    expect(after.summary).toMatchObject({ breaking: 2, safe: 1, waived: 1 });
  });

  it("covers every consumer when no consumer is named", async () => {
    await grant({ consumer: undefined });
    const body = await impact();
    expect(consumerIn(body, "shipping").status).toBe("safe");
    const reporting = consumerIn(body, "reporting");
    expect(reporting.waived.map((item) => item.finding.rule)).toEqual(["type.changed"]);
    expect(reporting.findings.map((finding) => finding.rule)).not.toContain("type.changed");
  });

  it("needs the exact rule and pointer", async () => {
    await grant({ rule: "type.narrowed" });
    await grant({ pointer: "/properties/order" });
    expect(consumerIn(await impact(), "shipping")).toMatchObject({ status: "breaking", waived: [] });
  });

  it("can't waive a used field that no longer exists", async () => {
    await grant({ consumer: "billing", rule: "field.removed", pointer: "/properties/customerId" });
    await grant({ consumer: "billing", rule: "required.removed", pointer: "/properties/customerId" });
    const billing = consumerIn(await impact(), "billing");
    expect(billing).toMatchObject({ status: "review", findings: [], missingPointers: ["/properties/customerId"] });
    expect(billing.waived).toHaveLength(2);
  });

  it("stops bypassing the policy once it expires", async () => {
    const waiver = await grant({ expiresAt: inDays(1) });
    expect(consumerIn(await impact(), "shipping").status).toBe("safe");

    now += DAY - 1;
    expect(consumerIn(await impact(), "shipping").status).toBe("safe");

    now += 1;
    const shipping = consumerIn(await impact(), "shipping");
    expect(shipping).toMatchObject({ status: "breaking", waived: [], lapsedWaivers: [waiver.id] });
    expect(shipping.findings.map((finding) => finding.rule)).toEqual(["type.changed"]);

    const listed = (await call("GET", `${WAIVERS}?state=expired`)).json<{ waivers: WaiverBody[] }>().waivers;
    expect(listed.map((item) => [item.id, item.state])).toEqual([[waiver.id, "expired"]]);
  });

  it("applies to candidate files and review reports too", async () => {
    await grant();
    const candidate = await call("POST", IMPACT, { content: ORDERS_V2, source: SOURCE });
    expect(consumerIn(candidate.json<ImpactBody>(), "shipping").status).toBe("safe");

    const report = await call("GET", `${IMPACT}/report?format=markdown`);
    expect(report.statusCode).toBe(200);
    expect(report.body).toContain("Waived: `type.changed` at `/properties/orderId`");
  });
});

describe("revoking waivers", () => {
  it("ends the waiver at once and keeps the history", async () => {
    const waiver = await grant();
    now += 60_000;
    const response = await call("POST", `${WAIVERS}/${waiver.id}/revoke`, { reason: "Parser rollout postponed" });
    expect(response.statusCode).toBe(200);
    const revoked = response.json<{ waiver: WaiverBody }>().waiver;
    expect(revoked).toMatchObject({
      state: "revoked",
      revokedBy: "release-manager",
      revokeReason: "Parser rollout postponed",
      revokedAt: new Date(START + 60_000).toISOString(),
    });

    const detail = (await call("GET", `${WAIVERS}/${waiver.id}`)).json<{ waiver: WaiverBody }>().waiver;
    expect(detail.events?.map((event) => [event.action, event.note])).toEqual([
      ["created", SHIPPING_WAIVER.reason],
      ["revoked", "Parser rollout postponed"],
    ]);
    expect(consumerIn(await impact(), "shipping")).toMatchObject({ status: "breaking", lapsedWaivers: [waiver.id] });
  });

  it("refuses to revoke twice or after expiry", async () => {
    const waiver = await grant({ expiresAt: inDays(1) });
    const revokeUrl = `${WAIVERS}/${waiver.id}/revoke`;
    expect((await call("POST", revokeUrl, { reason: "done" })).statusCode).toBe(200);
    const again = await call("POST", revokeUrl, { reason: "again" });
    expect([again.statusCode, again.json().error]).toEqual([
      409,
      expect.objectContaining({ code: "WAIVER_NOT_ACTIVE", details: { state: "revoked" } }),
    ]);

    const other = await grant({ expiresAt: inDays(1) });
    now += 2 * DAY;
    const late = await call("POST", `${WAIVERS}/${other.id}/revoke`, { reason: "too late" });
    expect([late.statusCode, late.json().error.details]).toEqual([409, { state: "expired" }]);
    expect((await call("POST", revokeUrl, {})).statusCode).toBe(400);
  });

  it("lists newest first and filters by state", async () => {
    const first = await grant();
    now += 1000;
    const second = await grant({ consumer: "reporting" });
    now += 1000;
    await call("POST", `${WAIVERS}/${first.id}/revoke`, { reason: "superseded" });

    const all = (await call("GET", WAIVERS)).json<{ waivers: WaiverBody[] }>().waivers;
    expect(all.map((item) => [item.id, item.state])).toEqual([
      [second.id, "active"],
      [first.id, "revoked"],
    ]);
    const active = (await call("GET", `${WAIVERS}?state=active`)).json<{ waivers: WaiverBody[] }>().waivers;
    expect(active.map((item) => item.id)).toEqual([second.id]);
    expect((await call("GET", `${WAIVERS}?state=lapsed`)).statusCode).toBe(400);
  });
});

describe("workspace isolation", () => {
  it("hides waivers from other workspaces and needs a token", async () => {
    const waiver = await grant();
    expect((await call("GET", WAIVERS, undefined, GLOBEX_TOKEN)).statusCode).toBe(404);
    expect((await call("GET", `${WAIVERS}/${waiver.id}`, undefined, GLOBEX_TOKEN)).statusCode).toBe(404);
    expect((await call("POST", `${WAIVERS}/${waiver.id}/revoke`, { reason: "x" }, GLOBEX_TOKEN)).statusCode).toBe(404);
    expect((await call("POST", WAIVERS, { ...SHIPPING_WAIVER, expiresAt: inDays(7) }, null)).statusCode).toBe(401);
    // A waiver id is only found under its own contract.
    expect((await call("GET", `${WS}/services/orders/contracts/orders.other/waivers/${waiver.id}`)).statusCode).toBe(404);
    expect((await call("GET", `${WAIVERS}/not-a-uuid`)).statusCode).toBe(400);
  });
});
