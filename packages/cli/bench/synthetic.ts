/**
 * Deterministic synthetic contracts for the limit tests and the parsing benchmark.
 * Each shape comes as an old/new pair of JSON texts that differ in exactly one
 * place, as far from the root as the shape allows, so comparing them has to walk
 * the whole contract and ends with one BREAKING `type.changed` finding.
 */

export interface ContractPair {
  readonly shape: Shape;
  /** Shape-specific size: paths, nesting levels or chain links. */
  readonly size: number;
  readonly oldText: string;
  readonly newText: string;
}

export type Shape = "wide" | "deep" | "ref-chain";

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

const OPENAPI_HEADER = { openapi: "3.1.0", info: { title: "Synthetic", version: "1.0.0" } };

function jsonResponse(schema: Json): Json {
  return { responses: { "200": { description: "OK", content: { "application/json": { schema } } } } };
}

function pair(shape: Shape, size: number, build: (lastType: string) => Json): ContractPair {
  return { shape, size, oldText: JSON.stringify(build("string")), newText: JSON.stringify(build("integer")) };
}

/**
 * `size` GET operations, each answering with a small object schema. The last
 * operation's `status` property changes type.
 */
export function wideContract(size: number): ContractPair {
  return pair("wide", size, (lastType) => {
    const paths: Record<string, Json> = {};
    for (let index = 0; index < size; index += 1) {
      paths[`/resources-${index}/{id}`] = {
        get: jsonResponse({
          type: "object",
          required: ["id", "status"],
          properties: {
            id: { type: "string" },
            status: { type: index === size - 1 ? lastType : "string" },
            total: { type: "number" },
          },
        }),
      };
    }
    return { ...OPENAPI_HEADER, paths };
  });
}

/**
 * A JSON Schema whose properties nest `size` objects deep. Every level adds two
 * JSON levels (`properties` → name), so `size` 31 is the deepest that fits the
 * default depth limit of 64 including the leaf `{ "type": … }`.
 */
export function deepContract(size: number): ContractPair {
  return pair("deep", size, (lastType) => {
    let schema: Json = { type: lastType };
    for (let level = size - 1; level >= 0; level -= 1) {
      schema = { type: "object", properties: { [`level${level}`]: schema } };
    }
    const root = schema as Record<string, Json>;
    return { $schema: "https://json-schema.org/draft/2020-12/schema", ...root };
  });
}

/**
 * `size` component schemas linked by `$ref` (`S0.next` → `S1`, …). The JSON stays
 * shallow, but the schemas the comparison walks nest `size` levels deep.
 */
export function refChainContract(size: number): ContractPair {
  return pair("ref-chain", size, (lastType) => {
    const schemas: Record<string, Json> = {};
    for (let index = 0; index < size; index += 1) {
      const next: Json = index + 1 < size ? { $ref: `#/components/schemas/S${index + 1}` } : { type: lastType };
      schemas[`S${index}`] = { type: "object", properties: { next } };
    }
    return {
      ...OPENAPI_HEADER,
      paths: { "/chain": { get: jsonResponse({ $ref: "#/components/schemas/S0" }) } },
      components: { schemas },
    };
  });
}

export const SHAPES: Record<Shape, (size: number) => ContractPair> = {
  wide: wideContract,
  deep: deepContract,
  "ref-chain": refChainContract,
};

/** UTF-8 size of the larger text of a pair. */
export function pairBytes(contract: ContractPair): number {
  return Math.max(Buffer.byteLength(contract.oldText, "utf8"), Buffer.byteLength(contract.newText, "utf8"));
}

/** The largest pair of `shape` whose texts both fit in `maxBytes` (binary search on size). */
export function largestWithin(shape: Shape, maxBytes: number): ContractPair {
  const build = SHAPES[shape];
  let low = 1;
  let high = 2;
  while (pairBytes(build(high)) <= maxBytes) high *= 2;
  while (high - low > 1) {
    const middle = Math.floor((low + high) / 2);
    if (pairBytes(build(middle)) <= maxBytes) low = middle;
    else high = middle;
  }
  return build(low);
}
