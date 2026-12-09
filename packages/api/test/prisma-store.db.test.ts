/**
 * PrismaRegistryStore against a real PostgreSQL database with the migrations
 * applied. Skipped unless CONTRACTPULSE_TEST_DATABASE_URL is set; CI sets it in
 * the registry-database job. Each run creates its own workspaces (random slug
 * suffix) and deletes them afterwards, so it can share a database with the seed.
 */
import { randomUUID } from "node:crypto";
import { Prisma, PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PrismaRegistryStore } from "../src/prisma-store.js";
import { hashToken } from "../src/tokens.js";
import { describeRegistryStore, ORDERS_V1, version, waiver } from "./store-suite.js";

const databaseUrl = process.env["CONTRACTPULSE_TEST_DATABASE_URL"];
const runId = randomUUID().slice(0, 8);

function connect(): PrismaClient {
  if (!databaseUrl) throw new Error("CONTRACTPULSE_TEST_DATABASE_URL is not set");
  return new PrismaClient({ datasources: { db: { url: databaseUrl } } });
}

async function deleteRunWorkspaces(prisma: PrismaClient): Promise<void> {
  await prisma.workspace.deleteMany({ where: { slug: { endsWith: `-${runId}` } } });
}

describe.skipIf(!databaseUrl)("PostgreSQL registry", () => {
  describeRegistryStore("PrismaRegistryStore", async () => {
    const prisma = connect();
    return {
      store: new PrismaRegistryStore(prisma),
      addWorkspace: async (slug, name) => {
        const row = await prisma.workspace.create({ data: { slug: `${slug}-${runId}`, name } });
        return { id: row.id, slug: row.slug, name: row.name };
      },
      addToken: async (workspaceId, token, label, options) => {
        await prisma.apiToken.create({
          data: { workspaceId, label, tokenHash: hashToken(token), revokedAt: options?.revoked ? new Date() : null },
        });
      },
      close: async () => {
        await deleteRunWorkspaces(prisma);
        await prisma.$disconnect();
      },
    };
  });

  describe("database constraints", () => {
    let prisma: PrismaClient;
    let store: PrismaRegistryStore;

    beforeAll(() => {
      prisma = connect();
      store = new PrismaRegistryStore(prisma);
    });

    afterAll(async () => {
      await deleteRunWorkspaces(prisma);
      await prisma.$disconnect();
    });

    async function workspaceWithVersion(label: string) {
      const workspace = await prisma.workspace.create({ data: { slug: `${label}-${runId}`, name: label } });
      await store.createService(workspace.id, { slug: "orders", name: "Orders", description: null });
      await store.addVersion(workspace.id, "orders", "orders.created", version(ORDERS_V1));
      const contract = await prisma.contract.findFirstOrThrow({ where: { workspaceId: workspace.id } });
      return { workspace, contract };
    }

    it("rejects updates to an imported version", async () => {
      const { contract } = await workspaceWithVersion("immutable");
      await expect(
        prisma.contractVersion.updateMany({ where: { contractId: contract.id }, data: { content: "{}" } }),
      ).rejects.toThrow(/immutable/);
      const stored = await prisma.contractVersion.findFirstOrThrow({ where: { contractId: contract.id } });
      expect(stored.content).toBe(ORDERS_V1);
    });

    it("refuses a version row pointing at another workspace's contract", async () => {
      const { contract } = await workspaceWithVersion("owner");
      const intruder = await prisma.workspace.create({ data: { slug: `intruder-${runId}`, name: "Intruder" } });
      const input = version(ORDERS_V1);
      await expect(
        prisma.contractVersion.create({
          data: {
            workspaceId: intruder.id,
            contractId: contract.id,
            sequence: 2,
            kind: input.kind,
            specVersion: input.specVersion,
            hash: input.hash,
            sizeBytes: input.sizeBytes,
            content: input.content,
            sourcePath: input.source.path,
            importedBy: "intruder",
          },
        }),
      ).rejects.toBeInstanceOf(Prisma.PrismaClientKnownRequestError);
      expect(await prisma.contractVersion.count({ where: { contractId: contract.id } })).toBe(1);
    });

    it("refuses duplicate sequence numbers for one contract", async () => {
      const { workspace, contract } = await workspaceWithVersion("sequence");
      const input = version(ORDERS_V1);
      await expect(
        prisma.contractVersion.create({
          data: {
            workspaceId: workspace.id,
            contractId: contract.id,
            sequence: 1,
            kind: input.kind,
            specVersion: input.specVersion,
            hash: input.hash,
            sizeBytes: input.sizeBytes,
            content: input.content,
            sourcePath: input.source.path,
            importedBy: "duplicate",
          },
        }),
      ).rejects.toMatchObject({ code: "P2002" });
    });

    describe("dependencies", () => {
      /** Rows for a direct insert: `orders` publishes the contract, `shipping` consumes it. */
      async function dependencyRows(label: string) {
        const { workspace, contract } = await workspaceWithVersion(label);
        const shipping = await store.createService(workspace.id, { slug: "shipping", name: "Shipping", description: null });
        return {
          workspaceId: workspace.id,
          consumerServiceId: shipping.id,
          providerServiceId: contract.serviceId,
          contractId: contract.id,
          versionSequence: 1,
          uses: [] as string[],
          recordedBy: "db-test",
        };
      }

      it("refuses a service consuming its own contract", async () => {
        const row = await dependencyRows("self");
        await expect(
          prisma.dependency.create({ data: { ...row, consumerServiceId: row.providerServiceId } }),
        ).rejects.toThrow(/dependencies_not_self_check/);
      });

      it("refuses a version the contract doesn't have", async () => {
        const row = await dependencyRows("noversion");
        await expect(prisma.dependency.create({ data: { ...row, versionSequence: 2 } })).rejects.toBeInstanceOf(
          Prisma.PrismaClientKnownRequestError,
        );
      });

      it("refuses a consumer or contract from another workspace", async () => {
        const row = await dependencyRows("depowner");
        const other = await dependencyRows("depother");
        await expect(
          prisma.dependency.create({ data: { ...row, consumerServiceId: other.consumerServiceId } }),
        ).rejects.toBeInstanceOf(Prisma.PrismaClientKnownRequestError);
        await expect(
          prisma.dependency.create({
            data: { ...row, providerServiceId: other.providerServiceId, contractId: other.contractId },
          }),
        ).rejects.toBeInstanceOf(Prisma.PrismaClientKnownRequestError);
        // The contract must belong to the named provider service.
        const billing = await store.createService(row.workspaceId, { slug: "billing", name: "Billing", description: null });
        await expect(
          prisma.dependency.create({ data: { ...row, providerServiceId: billing.id } }),
        ).rejects.toBeInstanceOf(Prisma.PrismaClientKnownRequestError);
        expect(await prisma.dependency.count({ where: { workspaceId: row.workspaceId } })).toBe(0);
      });

      it("refuses null pointers and goes away with the consumer", async () => {
        const row = await dependencyRows("cascade");
        await expect(
          prisma.$executeRaw`INSERT INTO dependencies (id, workspace_id, consumer_service_id, provider_service_id, contract_id, version_sequence, uses, recorded_by)
            VALUES (${randomUUID()}::uuid, ${row.workspaceId}::uuid, ${row.consumerServiceId}::uuid, ${row.providerServiceId}::uuid,
                    ${row.contractId}::uuid, 1, ARRAY[NULL]::text[], 'db-test')`,
        ).rejects.toThrow(/dependencies_uses_check/);
        await prisma.dependency.create({ data: row });
        await prisma.service.delete({ where: { id: row.consumerServiceId } });
        expect(await prisma.dependency.count({ where: { workspaceId: row.workspaceId } })).toBe(0);
      });
    });

    describe("waivers", () => {
      const key = { providerSlug: "orders", contractName: "orders.created" };

      async function storedWaiver(label: string) {
        const { workspace, contract } = await workspaceWithVersion(label);
        await store.createService(workspace.id, { slug: "shipping", name: "Shipping", description: null });
        const created = await store.createWaiver(workspace.id, key, waiver());
        return { workspace, contract, created };
      }

      it("only allows revoking, once, and never edits the terms or the history", async () => {
        const { workspace, created } = await storedWaiver("waiver-terms");
        const far = new Date(created.createdAt.getTime() + 30 * 24 * 60 * 60 * 1000);
        await expect(prisma.waiver.update({ where: { id: created.id }, data: { expiresAt: far } })).rejects.toThrow(
          /immutable/,
        );
        await expect(
          prisma.waiver.update({ where: { id: created.id }, data: { reason: "rewritten after the fact" } }),
        ).rejects.toThrow(/immutable/);
        await expect(
          prisma.waiverEvent.updateMany({ where: { waiverId: created.id }, data: { note: "edited" } }),
        ).rejects.toThrow(/immutable/);

        await store.revokeWaiver(workspace.id, key, created.id, { revokedBy: "lead", reason: "done", at: new Date(created.createdAt.getTime() + 1000) });
        await expect(
          prisma.waiver.update({ where: { id: created.id }, data: { revokeReason: "changed" } }),
        ).rejects.toThrow(/already revoked/);
        const row = await prisma.waiver.findUniqueOrThrow({ where: { id: created.id } });
        expect([row.reason, row.expiresAt, row.revokeReason]).toEqual([created.reason, created.expiresAt, "done"]);
      });

      it("refuses waivers without an expiry window of at most 90 days, or with an unknown rule", async () => {
        const { workspace, contract } = await storedWaiver("waiver-checks");
        const base = {
          workspaceId: workspace.id,
          contractId: contract.id,
          rule: "type.changed",
          pointer: "/properties/orderId",
          reason: "a reason long enough",
          createdBy: "db-test",
          createdAt: new Date("2026-12-02T00:00:00Z"),
        };
        const day = 24 * 60 * 60 * 1000;
        await expect(prisma.waiver.create({ data: { ...base, expiresAt: base.createdAt } })).rejects.toThrow(
          /waivers_expiry_check/,
        );
        await expect(
          prisma.waiver.create({ data: { ...base, expiresAt: new Date(base.createdAt.getTime() + 91 * day) } }),
        ).rejects.toThrow(/waivers_expiry_check/);
        const ok = { ...base, expiresAt: new Date(base.createdAt.getTime() + 90 * day) };
        await expect(prisma.waiver.create({ data: { ...ok, rule: "field.renamed" } })).rejects.toThrow(/waivers_rule_check/);
        await expect(prisma.waiver.create({ data: { ...ok, pointer: "properties" } })).rejects.toThrow(/waivers_pointer_check/);
        await expect(prisma.waiver.create({ data: { ...ok, reason: "   short  " } })).rejects.toThrow(/waivers_reason_check/);
        expect((await prisma.waiver.create({ data: { ...ok, pointer: "" } })).pointer).toBe("");
      });

      it("refuses a waiver pointing at another workspace's contract", async () => {
        const { contract } = await storedWaiver("waiver-owner");
        const intruder = await prisma.workspace.create({ data: { slug: `waiver-intruder-${runId}`, name: "Intruder" } });
        await expect(
          prisma.waiver.create({ data: { ...waiverRow(intruder.id, contract.id) } }),
        ).rejects.toBeInstanceOf(Prisma.PrismaClientKnownRequestError);
      });
    });
  });
});

function waiverRow(workspaceId: string, contractId: string) {
  const createdAt = new Date("2026-12-02T00:00:00Z");
  return {
    workspaceId,
    contractId,
    rule: "type.changed",
    pointer: "/properties/orderId",
    reason: "a reason long enough",
    createdBy: "db-test",
    createdAt,
    expiresAt: new Date(createdAt.getTime() + 24 * 60 * 60 * 1000),
  };
}
