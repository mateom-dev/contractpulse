import { randomUUID } from "node:crypto";
import { Prisma, type PrismaClient } from "@prisma/client";
import type { ContractKind, RuleId } from "@contractpulse/cli";
import type {
  AddVersionResult,
  Caller,
  Dependency,
  DependencyKey,
  NewDependency,
  NewService,
  NewVersion,
  PutDependencyResult,
  Service,
  ServiceDetail,
  ServiceSummary,
  VersionDetail,
  VersionSummary,
  NewWaiver,
  Waiver,
  WaiverDetail,
  WaiverEvent,
  WaiverKey,
  WaiverRevocation,
} from "./domain.js";
import { waiverState } from "./domain.js";
import {
  KindMismatchError,
  NotFoundError,
  SelfDependencyError,
  SlugTakenError,
  UnknownVersionError,
  WaiverNotActiveError,
} from "./errors.js";
import type { RegistryStore } from "./store.js";

type VersionRow = Prisma.ContractVersionGetPayload<object>;

const summarySelect = {
  sequence: true,
  kind: true,
  declaredVersion: true,
  specVersion: true,
  hash: true,
  sizeBytes: true,
  sourcePath: true,
  sourceRepository: true,
  sourceRef: true,
  importedBy: true,
  importedAt: true,
} satisfies Prisma.ContractVersionSelect;

type SummaryRow = Pick<VersionRow, keyof typeof summarySelect>;

function toKind(kind: string): ContractKind {
  if (kind === "openapi" || kind === "json-schema") return kind;
  throw new Error(`unexpected contract kind ${kind}`);
}

function toSummary(row: SummaryRow): VersionSummary {
  return {
    sequence: row.sequence,
    kind: toKind(row.kind),
    declaredVersion: row.declaredVersion,
    specVersion: row.specVersion,
    hash: row.hash,
    sizeBytes: row.sizeBytes,
    source: { path: row.sourcePath, repository: row.sourceRepository, ref: row.sourceRef },
    importedBy: row.importedBy,
    importedAt: row.importedAt,
  };
}

const dependencyInclude = {
  consumer: { select: { slug: true, name: true } },
  contract: {
    select: {
      name: true,
      kind: true,
      service: { select: { slug: true, name: true } },
      versions: { orderBy: { sequence: "desc" }, take: 1, select: { sequence: true } },
    },
  },
  version: { select: { sequence: true, hash: true, declaredVersion: true } },
} satisfies Prisma.DependencyInclude;

type DependencyRow = Prisma.DependencyGetPayload<{ include: typeof dependencyInclude }>;

function toDependency(row: DependencyRow): Dependency {
  return {
    consumer: { slug: row.consumer.slug, name: row.consumer.name },
    provider: { slug: row.contract.service.slug, name: row.contract.service.name },
    contract: {
      name: row.contract.name,
      kind: toKind(row.contract.kind),
      latestSequence: row.contract.versions[0]?.sequence ?? 0,
    },
    version: { sequence: row.version.sequence, hash: row.version.hash, declaredVersion: row.version.declaredVersion },
    uses: [...row.uses],
    note: row.note,
    recordedBy: row.recordedBy,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

const waiverInclude = {
  contract: { select: { name: true, service: { select: { slug: true } } } },
  consumer: { select: { slug: true } },
} satisfies Prisma.WaiverInclude;

type WaiverRow = Prisma.WaiverGetPayload<{ include: typeof waiverInclude }>;

function toWaiver(row: WaiverRow): Waiver {
  return {
    id: row.id,
    provider: row.contract.service.slug,
    contract: row.contract.name,
    consumer: row.consumer?.slug ?? null,
    rule: row.rule as RuleId,
    pointer: row.pointer,
    reason: row.reason,
    createdBy: row.createdBy,
    createdAt: row.createdAt,
    expiresAt: row.expiresAt,
    revokedAt: row.revokedAt,
    revokedBy: row.revokedBy,
    revokeReason: row.revokeReason,
  };
}

function toWaiverEvent(row: { action: string; actor: string; note: string; at: Date }): WaiverEvent {
  if (row.action !== "created" && row.action !== "revoked") throw new Error(`unexpected waiver action ${row.action}`);
  return { action: row.action, actor: row.actor, note: row.note, at: row.at };
}

function toService(row: { id: string; slug: string; name: string; description: string | null; createdAt: Date }): Service {
  return { id: row.id, slug: row.slug, name: row.name, description: row.description, createdAt: row.createdAt };
}

/** PostgreSQL RegistryStore. Every query filters on the caller's workspace id. */
export class PrismaRegistryStore implements RegistryStore {
  constructor(private readonly prisma: PrismaClient) {}

  async findCaller(tokenHash: string): Promise<Caller | null> {
    const token = await this.prisma.apiToken.findUnique({
      where: { tokenHash },
      include: { workspace: true },
    });
    if (!token || token.revokedAt !== null) return null;
    const { id, slug, name } = token.workspace;
    return { workspace: { id, slug, name }, tokenLabel: token.label };
  }

  async listServices(workspaceId: string): Promise<ServiceSummary[]> {
    const rows = await this.prisma.service.findMany({
      where: { workspaceId },
      orderBy: { slug: "asc" },
      include: { _count: { select: { contracts: true } } },
    });
    return rows.map((row) => ({ ...toService(row), contractCount: row._count.contracts }));
  }

  async createService(workspaceId: string, input: NewService): Promise<Service> {
    try {
      return toService(await this.prisma.service.create({ data: { workspaceId, ...input } }));
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
        throw new SlugTakenError(input.slug);
      }
      throw error;
    }
  }

  async findService(workspaceId: string, serviceSlug: string): Promise<ServiceDetail | null> {
    const row = await this.prisma.service.findUnique({
      where: { workspaceId_slug: { workspaceId, slug: serviceSlug } },
      include: {
        contracts: {
          where: { workspaceId },
          orderBy: { name: "asc" },
          include: {
            _count: { select: { versions: true } },
            versions: { orderBy: { sequence: "desc" }, take: 1, select: summarySelect },
          },
        },
      },
    });
    if (!row) return null;
    return {
      ...toService(row),
      contracts: row.contracts.map((contract) => {
        const latest = contract.versions[0];
        return {
          name: contract.name,
          kind: toKind(contract.kind),
          versionCount: contract._count.versions,
          latest: latest ? toSummary(latest) : null,
          createdAt: contract.createdAt,
        };
      }),
    };
  }

  async addVersion(
    workspaceId: string,
    serviceSlug: string,
    contractName: string,
    input: NewVersion,
  ): Promise<AddVersionResult> {
    return this.prisma.$transaction(async (tx) => {
      const service = await tx.service.findUnique({
        where: { workspaceId_slug: { workspaceId, slug: serviceSlug } },
        select: { id: true },
      });
      if (!service) throw new NotFoundError("Service");

      // Create the contract on its first import. Prisma's upsert reads before it
      // inserts, so two concurrent first imports would both insert; ON CONFLICT
      // lets the second wait for the first and reuse its row.
      await tx.$executeRaw`
        INSERT INTO contracts (id, workspace_id, service_id, name, kind)
        VALUES (${randomUUID()}::uuid, ${workspaceId}::uuid, ${service.id}::uuid, ${contractName}, ${input.kind})
        ON CONFLICT (service_id, name) DO NOTHING`;
      // Lock the contract so concurrent imports get consecutive sequence numbers.
      const [contract] = await tx.$queryRaw<{ id: string; kind: string }[]>`
        SELECT id::text AS id, kind FROM contracts
        WHERE workspace_id = ${workspaceId}::uuid AND service_id = ${service.id}::uuid AND name = ${contractName}
        FOR UPDATE`;
      if (!contract) throw new NotFoundError("Contract");
      if (contract.kind !== input.kind) throw new KindMismatchError(contractName, contract.kind, input.kind);

      const latest = await tx.contractVersion.findFirst({
        where: { workspaceId, contractId: contract.id },
        orderBy: { sequence: "desc" },
        select: summarySelect,
      });
      if (latest && latest.hash === input.hash) return { version: toSummary(latest), created: false };

      const created = await tx.contractVersion.create({
        data: {
          workspaceId,
          contractId: contract.id,
          sequence: (latest?.sequence ?? 0) + 1,
          kind: input.kind,
          declaredVersion: input.declaredVersion,
          specVersion: input.specVersion,
          hash: input.hash,
          sizeBytes: input.sizeBytes,
          content: input.content,
          sourcePath: input.source.path,
          sourceRepository: input.source.repository,
          sourceRef: input.source.ref,
          importedBy: input.importedBy,
        },
        select: summarySelect,
      });
      return { version: toSummary(created), created: true };
    });
  }

  async listVersions(workspaceId: string, serviceSlug: string, contractName: string): Promise<VersionSummary[] | null> {
    const contract = await this.findContract(workspaceId, serviceSlug, contractName);
    if (!contract) return null;
    const rows = await this.prisma.contractVersion.findMany({
      where: { workspaceId, contractId: contract.id },
      orderBy: { sequence: "desc" },
      select: summarySelect,
    });
    return rows.map(toSummary);
  }

  async findVersion(
    workspaceId: string,
    serviceSlug: string,
    contractName: string,
    sequence: number,
  ): Promise<VersionDetail | null> {
    const contract = await this.findContract(workspaceId, serviceSlug, contractName);
    if (!contract) return null;
    const row = await this.prisma.contractVersion.findFirst({
      where: { workspaceId, contractId: contract.id, sequence },
      select: { ...summarySelect, content: true },
    });
    return row ? { ...toSummary(row), content: row.content } : null;
  }

  async putDependency(workspaceId: string, key: DependencyKey, input: NewDependency): Promise<PutDependencyResult> {
    return this.prisma.$transaction(async (tx) => {
      const consumer = await tx.service.findUnique({
        where: { workspaceId_slug: { workspaceId, slug: key.consumerSlug } },
        select: { id: true, slug: true },
      });
      if (!consumer) throw new NotFoundError("Consumer service");
      const provider = await tx.service.findUnique({
        where: { workspaceId_slug: { workspaceId, slug: key.providerSlug } },
        select: { id: true },
      });
      if (!provider) throw new NotFoundError("Provider service");
      if (provider.id === consumer.id) throw new SelfDependencyError(consumer.slug);
      const contract = await tx.contract.findFirst({
        where: { workspaceId, serviceId: provider.id, name: key.contractName },
        select: { id: true, name: true },
      });
      if (!contract) throw new NotFoundError("Contract");
      const version = await tx.contractVersion.findUnique({
        where: { contractId_sequence: { contractId: contract.id, sequence: input.versionSequence } },
        select: { id: true },
      });
      if (!version) throw new UnknownVersionError(contract.name, input.versionSequence);

      // One statement, so concurrent first registrations of the same pair can't
      // both insert; `xmax = 0` is true only for a freshly inserted row.
      const [row] = await tx.$queryRaw<{ id: string; created: boolean }[]>`
        INSERT INTO dependencies (
          id, workspace_id, consumer_service_id, provider_service_id, contract_id,
          version_sequence, uses, note, recorded_by
        )
        VALUES (
          ${randomUUID()}::uuid, ${workspaceId}::uuid, ${consumer.id}::uuid, ${provider.id}::uuid, ${contract.id}::uuid,
          ${input.versionSequence}, ${input.uses}::text[], ${input.note}, ${input.recordedBy}
        )
        ON CONFLICT (consumer_service_id, contract_id) DO UPDATE SET
          version_sequence = EXCLUDED.version_sequence,
          uses = EXCLUDED.uses,
          note = EXCLUDED.note,
          recorded_by = EXCLUDED.recorded_by,
          updated_at = CURRENT_TIMESTAMP
        RETURNING id::text AS id, (xmax = 0) AS created`;
      if (!row) throw new Error("dependency upsert returned no row");
      const stored = await tx.dependency.findUniqueOrThrow({ where: { id: row.id }, include: dependencyInclude });
      return { dependency: toDependency(stored), created: row.created };
    });
  }

  async removeDependency(workspaceId: string, key: DependencyKey): Promise<boolean> {
    const { count } = await this.prisma.dependency.deleteMany({
      where: {
        workspaceId,
        consumer: { workspaceId, slug: key.consumerSlug },
        contract: { workspaceId, name: key.contractName, service: { workspaceId, slug: key.providerSlug } },
      },
    });
    return count > 0;
  }

  async listDependencies(workspaceId: string, consumerSlug: string): Promise<Dependency[] | null> {
    const consumer = await this.prisma.service.findUnique({
      where: { workspaceId_slug: { workspaceId, slug: consumerSlug } },
      select: { id: true },
    });
    if (!consumer) return null;
    const rows = await this.prisma.dependency.findMany({
      where: { workspaceId, consumerServiceId: consumer.id },
      include: dependencyInclude,
      orderBy: [{ contract: { service: { slug: "asc" } } }, { contract: { name: "asc" } }],
    });
    return rows.map(toDependency);
  }

  async listConsumers(workspaceId: string, providerSlug: string, contractName: string): Promise<Dependency[] | null> {
    const contract = await this.findContract(workspaceId, providerSlug, contractName);
    if (!contract) return null;
    const rows = await this.prisma.dependency.findMany({
      where: { workspaceId, contractId: contract.id },
      include: dependencyInclude,
      orderBy: { consumer: { slug: "asc" } },
    });
    return rows.map(toDependency);
  }

  async createWaiver(workspaceId: string, key: WaiverKey, input: NewWaiver): Promise<WaiverDetail> {
    return this.prisma.$transaction(async (tx) => {
      const contract = await tx.contract.findFirst({
        where: { workspaceId, name: key.contractName, service: { workspaceId, slug: key.providerSlug } },
        select: { id: true, serviceId: true },
      });
      if (!contract) throw new NotFoundError("Contract");
      let consumerServiceId: string | null = null;
      if (input.consumerSlug !== null) {
        const consumer = await tx.service.findUnique({
          where: { workspaceId_slug: { workspaceId, slug: input.consumerSlug } },
          select: { id: true, slug: true },
        });
        if (!consumer) throw new NotFoundError("Consumer service");
        if (consumer.id === contract.serviceId) throw new SelfDependencyError(consumer.slug);
        consumerServiceId = consumer.id;
      }
      const row = await tx.waiver.create({
        data: {
          workspaceId,
          contractId: contract.id,
          consumerServiceId,
          rule: input.rule,
          pointer: input.pointer,
          reason: input.reason,
          createdBy: input.createdBy,
          createdAt: input.createdAt,
          expiresAt: input.expiresAt,
        },
        select: { id: true },
      });
      await tx.waiverEvent.create({
        data: { workspaceId, waiverId: row.id, action: "created", actor: input.createdBy, note: input.reason, at: input.createdAt },
      });
      return this.waiverDetailIn(tx, row.id);
    });
  }

  async listWaivers(workspaceId: string, key: WaiverKey): Promise<Waiver[] | null> {
    const contract = await this.findContract(workspaceId, key.providerSlug, key.contractName);
    if (!contract) return null;
    const rows = await this.prisma.waiver.findMany({
      where: { workspaceId, contractId: contract.id },
      include: waiverInclude,
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    });
    return rows.map(toWaiver);
  }

  async findWaiver(workspaceId: string, key: WaiverKey, waiverId: string): Promise<WaiverDetail | null> {
    const contract = await this.findContract(workspaceId, key.providerSlug, key.contractName);
    if (!contract) return null;
    const row = await this.prisma.waiver.findFirst({
      where: { workspaceId, contractId: contract.id, id: waiverId },
      include: { ...waiverInclude, events: { orderBy: [{ at: "asc" }, { action: "asc" }] } },
    });
    return row ? { ...toWaiver(row), events: row.events.map(toWaiverEvent) } : null;
  }

  async revokeWaiver(
    workspaceId: string,
    key: WaiverKey,
    waiverId: string,
    input: WaiverRevocation,
  ): Promise<WaiverDetail> {
    return this.prisma.$transaction(async (tx) => {
      const contract = await tx.contract.findFirst({
        where: { workspaceId, name: key.contractName, service: { workspaceId, slug: key.providerSlug } },
        select: { id: true },
      });
      if (!contract) throw new NotFoundError("Waiver");
      // Lock the row so two concurrent revocations can't both see it active.
      const [locked] = await tx.$queryRaw<{ revoked_at: Date | null; expires_at: Date }[]>`
        SELECT revoked_at, expires_at FROM waivers
        WHERE workspace_id = ${workspaceId}::uuid AND contract_id = ${contract.id}::uuid AND id = ${waiverId}::uuid
        FOR UPDATE`;
      if (!locked) throw new NotFoundError("Waiver");
      const state = waiverState({ revokedAt: locked.revoked_at, expiresAt: locked.expires_at }, input.at);
      if (state !== "active") throw new WaiverNotActiveError(state);

      await tx.waiver.update({
        where: { id: waiverId },
        data: {
          revokedAt: input.at,
          revokedBy: input.revokedBy,
          revokeReason: input.reason,
        },
      });
      await tx.waiverEvent.create({
        data: { workspaceId, waiverId, action: "revoked", actor: input.revokedBy, note: input.reason, at: input.at },
      });
      return this.waiverDetailIn(tx, waiverId);
    });
  }

  private async waiverDetailIn(tx: Prisma.TransactionClient, waiverId: string): Promise<WaiverDetail> {
    const row = await tx.waiver.findUniqueOrThrow({
      where: { id: waiverId },
      include: { ...waiverInclude, events: { orderBy: [{ at: "asc" }, { action: "asc" }] } },
    });
    return { ...toWaiver(row), events: row.events.map(toWaiverEvent) };
  }

  private findContract(workspaceId: string, serviceSlug: string, contractName: string) {
    return this.prisma.contract.findFirst({
      where: { workspaceId, name: contractName, service: { workspaceId, slug: serviceSlug } },
      select: { id: true },
    });
  }
}
