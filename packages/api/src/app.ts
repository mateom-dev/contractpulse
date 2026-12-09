import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import { z, ZodError } from "zod";
import {
  ContractError,
  MAX_CONTRACT_BYTES,
  getAtPointer,
  parseContract,
  type LoadedContract,
  type RuleId,
} from "@contractpulse/cli";
import {
  waiverState,
  type Caller,
  type DependencyKey,
  type NewVersion,
  type VersionDetail,
  type VersionSummary,
  type Waiver,
  type WaiverKey,
} from "./domain.js";
import { HttpError, KindMismatchError, NotFoundError, SelfDependencyError, UnknownVersionError } from "./errors.js";
import { computeImpact, type PinnedConsumer } from "./impact.js";
import { buildReviewReport, renderReport, reportFilename, type ReportFormat, type ReportTarget } from "./report.js";
import type { RegistryStore } from "./store.js";
import { hashToken } from "./tokens.js";

export interface AppOptions {
  store: RegistryStore;
  logger?: boolean;
  /** Time stamped on review reports and used for waiver expiry; tests pin it. */
  clock?: () => Date;
}

const slug = z
  .string()
  .regex(/^[a-z0-9][a-z0-9-]{0,62}[a-z0-9]$/, "2-64 lowercase letters, digits or dashes; no leading/trailing dash");
/** Contract names may contain dots, e.g. `orders.created`. */
const contractName = z
  .string()
  .regex(
    /^[a-z0-9][a-z0-9._-]{0,98}[a-z0-9]$/,
    "2-100 lowercase letters, digits, dots, dashes or underscores; must start and end with a letter or digit",
  );

const workspaceParams = z.object({ workspace: slug });
const serviceParams = workspaceParams.extend({ service: slug });
const contractParams = serviceParams.extend({ contract: contractName });
const versionParams = contractParams.extend({
  sequence: z.coerce.number().int().min(1).max(2_147_483_647),
});

const dependencyParams = serviceParams.extend({ provider: slug, contract: contractName });

/** RFC 6901 JSON Pointer to something inside the document (not the root itself). */
const jsonPointer = z
  .string()
  .max(500)
  .regex(/^(\/([^~/]|~[01])*)+$/, "must be a JSON Pointer such as /properties/orderId");

const putDependencyBody = z
  .object({
    /** The provider's contract version the consumer was built and tested against. */
    version: z.number().int().min(1).max(2_147_483_647),
    /** Parts of that version the consumer relies on; omitted or empty means the whole contract. */
    uses: z.array(jsonPointer).max(200).optional(),
    note: z.string().trim().max(500).optional(),
  })
  .strict();

/** Said with every consumer list so a short list isn't read as "nobody else uses this". */
const CONSUMER_COVERAGE =
  "Only consumers registered in this workspace are listed; unregistered clients of this contract are not known.";

const impactQuery = z
  .object({ version: z.coerce.number().int().min(1).max(2_147_483_647).optional() })
  .strict();

const reportQuery = impactQuery
  .extend({ format: z.enum(["markdown", "json"]).default("markdown") })
  .strict();

/** Every rule the CLI can report. */
const RULE_IDS = [
  "type.changed",
  "type.widened",
  "type.narrowed",
  "field.removed",
  "field.added.optional",
  "field.added.required",
  "required.added",
  "required.removed",
  "schema.unsupported",
] as const satisfies readonly RuleId[];

/** A waiver can't be granted for longer than this; renewing means granting a new one, on the record. */
export const MAX_WAIVER_DAYS = 90;
const DAY_MS = 24 * 60 * 60 * 1000;

const waiverParams = contractParams.extend({ waiver: z.string().uuid() });

const createWaiverBody = z
  .object({
    rule: z.enum(RULE_IDS),
    /** The finding's old or new pointer, as shown in impact results; "" is the document root. */
    pointer: z.union([z.literal(""), jsonPointer]),
    /** Omitted: the waiver covers every consumer of the contract. */
    consumer: slug.optional(),
    reason: z.string().trim().min(10, "say why the change is acceptable (at least 10 characters)").max(500),
    expiresAt: z.string().datetime({ offset: true }),
  })
  .strict();

const revokeWaiverBody = z.object({ reason: z.string().trim().min(1).max(500) }).strict();

const waiverListQuery = z.object({ state: z.enum(["active", "expired", "revoked"]).optional() }).strict();

const createServiceBody = z
  .object({
    slug,
    name: z.string().trim().min(1).max(120),
    description: z.string().trim().max(1000).optional(),
  })
  .strict();

const importVersionBody = z
  .object({
    /** The contract file's text, exactly as stored in the repository. */
    content: z.string().min(1),
    source: z
      .object({
        path: z.string().trim().min(1).max(500),
        repository: z.string().trim().min(1).max(300).optional(),
        ref: z.string().trim().min(1).max(200).optional(),
      })
      .strict(),
  })
  .strict();

/** JSON string escaping can grow the body well past the file size; the file limit is checked separately. */
const BODY_LIMIT = MAX_CONTRACT_BYTES * 2 + 64 * 1024;

/** Parse an uploaded contract file with the CLI's bounded parser; 413/422 when it can't be accepted. */
function parseUpload(content: string, path: string): { parsed: LoadedContract; sizeBytes: number } {
  const sizeBytes = Buffer.byteLength(content, "utf8");
  if (sizeBytes > MAX_CONTRACT_BYTES) {
    throw new HttpError(413, "TOO_LARGE", `Contract is ${sizeBytes} bytes (limit ${MAX_CONTRACT_BYTES})`);
  }
  try {
    return { parsed: parseContract(path, content), sizeBytes };
  } catch (error) {
    if (error instanceof ContractError) {
      throw new HttpError(422, "INVALID_CONTRACT", error.message, { reason: error.code });
    }
    throw error;
  }
}

/** Stored versions were accepted by the same parser when imported. */
const parseStored = (version: VersionDetail): LoadedContract => parseContract(version.source.path, version.content);

function envelope(code: string, message: string, details?: Record<string, unknown>) {
  return { error: { code, message, ...(details ? { details } : {}) } };
}

export function buildApp(options: AppOptions): FastifyInstance {
  const { store } = options;
  const clock = options.clock ?? (() => new Date());
  const app = Fastify({ logger: options.logger ?? false, bodyLimit: BODY_LIMIT });

  app.setErrorHandler((error: unknown, request, reply) => {
    if (error instanceof HttpError) {
      return reply.status(error.statusCode).send(envelope(error.code, error.message, error.details));
    }
    if (error instanceof ZodError) {
      const message = error.issues.map((i) => `${i.path.join(".") || "body"}: ${i.message}`).join("; ");
      return reply.status(400).send(envelope("BAD_REQUEST", message));
    }
    const status = (error as { statusCode?: unknown }).statusCode;
    if (typeof status === "number" && status >= 400 && status < 500) {
      // Fastify's own client errors: malformed JSON, wrong content type, body too large.
      const code = status === 413 ? "TOO_LARGE" : "BAD_REQUEST";
      return reply.status(status).send(envelope(code, (error as Error).message));
    }
    request.log.error({ err: error }, "unhandled error");
    return reply.status(500).send(envelope("INTERNAL", "Internal server error"));
  });

  app.setNotFoundHandler((_request, reply) => reply.status(404).send(envelope("NOT_FOUND", "Route not found")));

  /**
   * Resolve the bearer token and check it belongs to the workspace in the URL.
   * A token for another workspace gets 404, not 403, so slugs don't leak across tenants.
   */
  async function authorize(request: FastifyRequest, workspaceSlug: string): Promise<Caller> {
    const header = request.headers.authorization;
    const match = header?.match(/^Bearer\s+(\S+)$/i);
    if (!match?.[1]) throw new HttpError(401, "UNAUTHENTICATED", "Missing bearer token");
    const caller = await store.findCaller(hashToken(match[1]));
    if (!caller) throw new HttpError(401, "UNAUTHENTICATED", "Unknown or revoked token");
    if (caller.workspace.slug !== workspaceSlug) throw new NotFoundError("Workspace");
    return caller;
  }

  app.get("/health", async () => ({ status: "ok" }));

  app.get("/v1/workspaces/:workspace", async (request) => {
    const params = workspaceParams.parse(request.params);
    const { workspace } = await authorize(request, params.workspace);
    return { workspace };
  });

  app.get("/v1/workspaces/:workspace/services", async (request) => {
    const params = workspaceParams.parse(request.params);
    const { workspace } = await authorize(request, params.workspace);
    return { services: await store.listServices(workspace.id) };
  });

  app.post("/v1/workspaces/:workspace/services", async (request, reply) => {
    const params = workspaceParams.parse(request.params);
    const { workspace } = await authorize(request, params.workspace);
    const body = createServiceBody.parse(request.body);
    const service = await store.createService(workspace.id, {
      slug: body.slug,
      name: body.name,
      description: body.description || null,
    });
    return reply.status(201).send({ service });
  });

  app.get("/v1/workspaces/:workspace/services/:service", async (request) => {
    const params = serviceParams.parse(request.params);
    const { workspace } = await authorize(request, params.workspace);
    const service = await store.findService(workspace.id, params.service);
    if (!service) throw new NotFoundError("Service");
    return { service };
  });

  /**
   * Import a contract file as the next version. The file goes through the same
   * bounded parser as the CLI; re-importing content equal to the latest version
   * (same canonical hash) returns that version with 200 instead of adding one.
   */
  app.post("/v1/workspaces/:workspace/services/:service/contracts/:contract/versions", async (request, reply) => {
    const params = contractParams.parse(request.params);
    const caller = await authorize(request, params.workspace);
    const body = importVersionBody.parse(request.body);

    const { parsed, sizeBytes } = parseUpload(body.content, body.source.path);

    const input: NewVersion = {
      kind: parsed.kind,
      declaredVersion: parsed.contractVersion ?? null,
      specVersion: parsed.specVersion,
      hash: parsed.hash,
      sizeBytes,
      content: body.content,
      source: { path: body.source.path, repository: body.source.repository ?? null, ref: body.source.ref ?? null },
      importedBy: caller.tokenLabel,
    };
    const result = await store.addVersion(caller.workspace.id, params.service, params.contract, input);
    return reply.status(result.created ? 201 : 200).send(result);
  });

  app.get("/v1/workspaces/:workspace/services/:service/contracts/:contract/versions", async (request) => {
    const params = contractParams.parse(request.params);
    const { workspace } = await authorize(request, params.workspace);
    const versions = await store.listVersions(workspace.id, params.service, params.contract);
    if (!versions) throw new NotFoundError("Contract");
    return { versions };
  });

  app.get("/v1/workspaces/:workspace/services/:service/contracts/:contract/versions/:sequence", async (request) => {
    const params = versionParams.parse(request.params);
    const { workspace } = await authorize(request, params.workspace);
    const version = await store.findVersion(workspace.id, params.service, params.contract, params.sequence);
    if (!version) throw new NotFoundError("Contract version");
    return { version };
  });

  /**
   * Register (or replace) the service's dependency on another service's
   * contract. Every pointer in `uses` must exist in the pinned version, so a
   * typo can't silently hide the consumer from impact reports later.
   */
  app.put("/v1/workspaces/:workspace/services/:service/dependencies/:provider/:contract", async (request, reply) => {
    const params = dependencyParams.parse(request.params);
    const caller = await authorize(request, params.workspace);
    const body = putDependencyBody.parse(request.body);
    const workspaceId = caller.workspace.id;

    if (!(await store.findService(workspaceId, params.service))) throw new NotFoundError("Consumer service");
    if (params.provider === params.service) throw new SelfDependencyError(params.service);
    const version = await store.findVersion(workspaceId, params.provider, params.contract, body.version);
    if (!version) {
      if (!(await store.listVersions(workspaceId, params.provider, params.contract))) throw new NotFoundError("Contract");
      throw new UnknownVersionError(params.contract, body.version);
    }

    const uses = [...new Set(body.uses ?? [])].sort();
    if (uses.length > 0) {
      const { document } = parseStored(version);
      const missing = uses.filter((pointer) => getAtPointer(document, pointer) === undefined);
      if (missing.length > 0) {
        throw new HttpError(
          422,
          "UNKNOWN_POINTER",
          `Version ${body.version} of "${params.contract}" has nothing at ${missing.join(", ")}`,
          { pointers: missing },
        );
      }
    }

    const key: DependencyKey = {
      consumerSlug: params.service,
      providerSlug: params.provider,
      contractName: params.contract,
    };
    const result = await store.putDependency(workspaceId, key, {
      versionSequence: body.version,
      uses,
      note: body.note || null,
      recordedBy: caller.tokenLabel,
    });
    return reply.status(result.created ? 201 : 200).send(result);
  });

  app.delete("/v1/workspaces/:workspace/services/:service/dependencies/:provider/:contract", async (request, reply) => {
    const params = dependencyParams.parse(request.params);
    const { workspace } = await authorize(request, params.workspace);
    const removed = await store.removeDependency(workspace.id, {
      consumerSlug: params.service,
      providerSlug: params.provider,
      contractName: params.contract,
    });
    if (!removed) throw new NotFoundError("Dependency");
    return reply.status(204).send();
  });

  app.get("/v1/workspaces/:workspace/services/:service/dependencies", async (request) => {
    const params = serviceParams.parse(request.params);
    const { workspace } = await authorize(request, params.workspace);
    const dependencies = await store.listDependencies(workspace.id, params.service);
    if (!dependencies) throw new NotFoundError("Service");
    return { dependencies };
  });

  app.get("/v1/workspaces/:workspace/services/:service/contracts/:contract/consumers", async (request) => {
    const params = contractParams.parse(request.params);
    const { workspace } = await authorize(request, params.workspace);
    const consumers = await store.listConsumers(workspace.id, params.service, params.contract);
    if (!consumers) throw new NotFoundError("Contract");
    return { consumers, coverage: CONSUMER_COVERAGE };
  });

  /**
   * Compare `target` with the version each registered consumer is pinned to.
   * Pinned versions are read and parsed once each, however many consumers share them.
   */
  async function impactOf(workspaceId: string, providerSlug: string, contractName: string, target: LoadedContract) {
    const consumers = await store.listConsumers(workspaceId, providerSlug, contractName);
    if (!consumers) throw new NotFoundError("Contract");
    const waivers = (await store.listWaivers(workspaceId, { providerSlug, contractName })) ?? [];

    const parsed = new Map<number, LoadedContract>();
    const pinned: PinnedConsumer[] = [];
    for (const dependency of consumers) {
      const sequence = dependency.version.sequence;
      let contract = parsed.get(sequence);
      if (!contract) {
        const version = await store.findVersion(workspaceId, providerSlug, contractName, sequence);
        if (!version) throw new Error(`pinned version ${sequence} of ${contractName} disappeared`);
        contract = parseStored(version);
        parsed.set(sequence, contract);
      }
      pinned.push({ dependency, pinned: contract });
    }
    return { ...computeImpact(target, pinned, { waivers, now: clock() }), coverage: CONSUMER_COVERAGE };
  }

  /** The stored version `sequence` (default: the latest) of a contract, parsed, with its public summary. */
  async function storedTarget(workspaceId: string, service: string, contract: string, sequence?: number) {
    const versions = await store.listVersions(workspaceId, service, contract);
    if (!versions) throw new NotFoundError("Contract");
    const wanted = sequence ?? versions[0]?.sequence;
    const version = wanted === undefined ? null : await store.findVersion(workspaceId, service, contract, wanted);
    if (!version) throw new NotFoundError("Contract version");
    // The file itself is available from the version endpoint; the report only names it.
    const summary: VersionSummary = {
      sequence: version.sequence,
      kind: version.kind,
      declaredVersion: version.declaredVersion,
      specVersion: version.specVersion,
      hash: version.hash,
      sizeBytes: version.sizeBytes,
      source: version.source,
      importedBy: version.importedBy,
      importedAt: version.importedAt,
    };
    return { parsed: parseStored(version), summary };
  }

  /** A candidate contract file from the request body, checked against the contract's kind. Nothing is stored. */
  async function candidateTarget(workspaceId: string, service: string, contract: string, rawBody: unknown) {
    const body = importVersionBody.parse(rawBody);
    const { parsed, sizeBytes } = parseUpload(body.content, body.source.path);

    const versions = await store.listVersions(workspaceId, service, contract);
    if (!versions) throw new NotFoundError("Contract");
    const latest = versions[0];
    if (latest !== undefined && latest.kind !== parsed.kind) throw new KindMismatchError(contract, latest.kind, parsed.kind);

    const candidate = {
      kind: parsed.kind,
      declaredVersion: parsed.contractVersion ?? null,
      specVersion: parsed.specVersion,
      hash: parsed.hash,
      sizeBytes,
      source: { path: body.source.path, repository: body.source.repository ?? null, ref: body.source.ref ?? null },
      // Sequence of the latest stored version when it has the same canonical content.
      matchesLatest: latest !== undefined && latest.hash === parsed.hash ? latest.sequence : null,
    };
    return { parsed, candidate };
  }

  /** Send a review report as a download in the requested format. */
  async function sendReport(
    reply: FastifyReply,
    caller: Caller,
    params: z.infer<typeof contractParams>,
    format: ReportFormat,
    target: ReportTarget,
    parsed: LoadedContract,
  ) {
    const report = buildReviewReport({
      workspace: caller.workspace,
      provider: params.service,
      contract: params.contract,
      target,
      impact: await impactOf(caller.workspace.id, params.service, params.contract, parsed),
      generatedAt: clock(),
    });
    const { body, contentType } = renderReport(report, format);
    return reply
      .header("content-type", contentType)
      .header("content-disposition", `attachment; filename="${reportFilename(report, format)}"`)
      .header("cache-control", "no-store")
      .send(body);
  }

  /** Impact of a stored version (default: the latest) on every registered consumer. */
  app.get("/v1/workspaces/:workspace/services/:service/contracts/:contract/impact", async (request) => {
    const params = contractParams.parse(request.params);
    const query = impactQuery.parse(request.query);
    const { workspace } = await authorize(request, params.workspace);
    const { parsed, summary } = await storedTarget(workspace.id, params.service, params.contract, query.version);
    return {
      target: { stored: true, version: summary },
      ...(await impactOf(workspace.id, params.service, params.contract, parsed)),
    };
  });

  /**
   * Impact of a contract file that hasn't been imported, e.g. the file on a
   * pull request branch. Nothing is stored.
   */
  app.post("/v1/workspaces/:workspace/services/:service/contracts/:contract/impact", async (request) => {
    const params = contractParams.parse(request.params);
    const { workspace } = await authorize(request, params.workspace);
    const { parsed, candidate } = await candidateTarget(workspace.id, params.service, params.contract, request.body);
    return {
      target: { stored: false, candidate },
      ...(await impactOf(workspace.id, params.service, params.contract, parsed)),
    };
  });

  /** The stored-version impact as a downloadable review report (`format=markdown` by default, or `json`). */
  app.get("/v1/workspaces/:workspace/services/:service/contracts/:contract/impact/report", async (request, reply) => {
    const params = contractParams.parse(request.params);
    const query = reportQuery.parse(request.query);
    const caller = await authorize(request, params.workspace);
    const { parsed, summary } = await storedTarget(caller.workspace.id, params.service, params.contract, query.version);
    const target: ReportTarget = {
      stored: true,
      sequence: summary.sequence,
      matchesLatest: null,
      kind: summary.kind,
      declaredVersion: summary.declaredVersion,
      specVersion: summary.specVersion,
      hash: summary.hash,
      source: summary.source,
    };
    return sendReport(reply, caller, params, query.format, target, parsed);
  });

  /** A candidate file's impact as a review report, e.g. for a pull request comment. Nothing is stored. */
  app.post("/v1/workspaces/:workspace/services/:service/contracts/:contract/impact/report", async (request, reply) => {
    const params = contractParams.parse(request.params);
    const query = reportQuery.omit({ version: true }).strict().parse(request.query);
    const caller = await authorize(request, params.workspace);
    const { parsed, candidate } = await candidateTarget(caller.workspace.id, params.service, params.contract, request.body);
    const target: ReportTarget = {
      stored: false,
      sequence: null,
      matchesLatest: candidate.matchesLatest,
      kind: candidate.kind,
      declaredVersion: candidate.declaredVersion,
      specVersion: candidate.specVersion,
      hash: candidate.hash,
      source: candidate.source,
    };
    return sendReport(reply, caller, params, query.format, target, parsed);
  });

  /** A waiver as returned by the API: its stored fields plus its state now. */
  const publicWaiver = <T extends Waiver>(waiver: T) => ({ ...waiver, state: waiverState(waiver, clock()) });

  const waiverKey = (params: z.infer<typeof contractParams>): WaiverKey => ({
    providerSlug: params.service,
    contractName: params.contract,
  });

  /**
   * Grant a waiver: findings of `rule` at `pointer` stop counting against the
   * consumer (or all consumers) until `expiresAt`, at most 90 days ahead.
   */
  app.post("/v1/workspaces/:workspace/services/:service/contracts/:contract/waivers", async (request, reply) => {
    const params = contractParams.parse(request.params);
    const caller = await authorize(request, params.workspace);
    const body = createWaiverBody.parse(request.body);

    const now = clock();
    const expiresAt = new Date(body.expiresAt);
    if (expiresAt.getTime() <= now.getTime()) {
      throw new HttpError(422, "INVALID_EXPIRY", "expiresAt must be in the future", { now: now.toISOString() });
    }
    if (expiresAt.getTime() > now.getTime() + MAX_WAIVER_DAYS * DAY_MS) {
      throw new HttpError(422, "INVALID_EXPIRY", `A waiver can last at most ${MAX_WAIVER_DAYS} days`, {
        maxDays: MAX_WAIVER_DAYS,
        latest: new Date(now.getTime() + MAX_WAIVER_DAYS * DAY_MS).toISOString(),
      });
    }
    if (body.consumer === params.service) throw new SelfDependencyError(params.service);

    const waiver = await store.createWaiver(caller.workspace.id, waiverKey(params), {
      consumerSlug: body.consumer ?? null,
      rule: body.rule,
      pointer: body.pointer,
      reason: body.reason,
      createdBy: caller.tokenLabel,
      createdAt: now,
      expiresAt,
    });
    return reply.status(201).send({ waiver: publicWaiver(waiver) });
  });

  /** Every waiver of the contract, newest first; `?state=` filters by its state now. */
  app.get("/v1/workspaces/:workspace/services/:service/contracts/:contract/waivers", async (request) => {
    const params = contractParams.parse(request.params);
    const query = waiverListQuery.parse(request.query);
    const { workspace } = await authorize(request, params.workspace);
    const waivers = await store.listWaivers(workspace.id, waiverKey(params));
    if (!waivers) throw new NotFoundError("Contract");
    const listed = waivers.map(publicWaiver);
    return { waivers: query.state ? listed.filter((waiver) => waiver.state === query.state) : listed };
  });

  /** One waiver with its audit history. */
  app.get("/v1/workspaces/:workspace/services/:service/contracts/:contract/waivers/:waiver", async (request) => {
    const params = waiverParams.parse(request.params);
    const { workspace } = await authorize(request, params.workspace);
    const waiver = await store.findWaiver(workspace.id, waiverKey(params), params.waiver);
    if (!waiver) throw new NotFoundError("Waiver");
    return { waiver: publicWaiver(waiver) };
  });

  /** End an active waiver early. Expired and revoked waivers can't be revoked (409). */
  app.post(
    "/v1/workspaces/:workspace/services/:service/contracts/:contract/waivers/:waiver/revoke",
    async (request) => {
      const params = waiverParams.parse(request.params);
      const caller = await authorize(request, params.workspace);
      const body = revokeWaiverBody.parse(request.body);
      const waiver = await store.revokeWaiver(caller.workspace.id, waiverKey(params), params.waiver, {
        revokedBy: caller.tokenLabel,
        reason: body.reason,
        at: clock(),
      });
      return { waiver: publicWaiver(waiver) };
    },
  );

  return app;
}
