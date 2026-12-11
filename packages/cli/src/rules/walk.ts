/**
 * Pairs up the schemas of two contract versions and runs the schema rules on
 * every pair, descending through `properties`, `items` and schema-valued
 * `additionalProperties`. Local `$ref`s are followed; anything the engine cannot
 * decide yet is reported as a `schema.unsupported` UNKNOWN finding.
 */
import { escapePointerToken } from "../engine/bounds.js";
import { canonicalJson } from "../engine/canonical.js";
import { getAtPointer, localPointer, resolveRef } from "../engine/refs.js";
import type { Direction, Finding } from "./finding.js";

export interface SchemaPair {
  readonly direction: Direction;
  readonly oldPointer: string;
  readonly newPointer: string;
  readonly oldSchema: Record<string, unknown>;
  readonly newSchema: Record<string, unknown>;
}

export type SchemaRule = (pair: SchemaPair) => Finding[];

/** Where to start walking: a schema position present in both versions. */
export interface SchemaRoot {
  readonly direction: Direction;
  readonly oldPointer: string;
  readonly newPointer: string;
}

/** Keywords whose meaning the rules do not model yet (docs/rule-scope.md). */
export const UNSUPPORTED_KEYWORDS = [
  "allOf",
  "anyOf",
  "oneOf",
  "not",
  "if",
  "then",
  "else",
  "discriminator",
  "patternProperties",
  "dependentRequired",
  "dependentSchemas",
  "unevaluatedProperties",
  "unevaluatedItems",
  "prefixItems",
  "contains",
] as const;

/** Value constraints that are reported as UNKNOWN when they change. */
export const CONSTRAINT_KEYWORDS = [
  "enum",
  "const",
  "pattern",
  "format",
  "minimum",
  "maximum",
  "exclusiveMinimum",
  "exclusiveMaximum",
  "multipleOf",
  "minLength",
  "maxLength",
  "minItems",
  "maxItems",
  "uniqueItems",
  "minProperties",
  "maxProperties",
] as const;

/** Siblings of `$ref` that do not change what the schema accepts. */
const ANNOTATION_KEYWORDS = new Set(["$ref", "description", "summary", "title", "$comment"]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function same(a: unknown, b: unknown): boolean {
  return canonicalJson(a ?? null) === canonicalJson(b ?? null);
}

function containsRef(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(containsRef);
  if (!isRecord(value)) return false;
  return typeof value["$ref"] === "string" || Object.values(value).some(containsRef);
}

/**
 * Every value met while following a local `$ref` to its end, with no hop limit:
 * stops at a value that is not a `$ref`, a reference that leaves the document or
 * is missing, or a pointer already visited (a cycle). Bounded by the document's
 * size, since each pointer is visited once.
 */
function refChain(document: unknown, ref: string): unknown[] {
  const chain: unknown[] = [];
  const seen = new Set<string>();
  let current = ref;
  for (;;) {
    const pointer = localPointer(current);
    if (pointer === undefined || seen.has(pointer)) return chain;
    seen.add(pointer);
    const value = getAtPointer(document, pointer);
    chain.push([pointer, value ?? null]);
    if (!isRecord(value) || typeof value["$ref"] !== "string") {
      // The walker will not descend into the end of the chain either, so a `$ref` there could hide a change.
      if (containsRef(value)) chain.push(Symbol("contains-ref"));
      return chain;
    }
    current = value["$ref"];
  }
}

/**
 * Whether an unresolved but textually identical local `$ref` could still hide a
 * change: the chain it starts (a cycle, a chain past the hop limit, or the target
 * of a `$ref` with siblings) differs between the versions, or ends in a schema
 * that refers further. Remote references are never fetched and stay trusted.
 */
function hidesChange(oldDocument: unknown, newDocument: unknown, value: unknown): boolean {
  if (!isRecord(value) || typeof value["$ref"] !== "string") return false;
  const ref = value["$ref"];
  if (localPointer(ref) === undefined) return false;
  const before = refChain(oldDocument, ref);
  const after = refChain(newDocument, ref);
  if (before.some((item) => typeof item === "symbol") || after.some((item) => typeof item === "symbol")) return true;
  return !same(before, after);
}

export const child = (pointer: string, ...tokens: string[]): string =>
  tokens.reduce((current, token) => `${current}/${escapePointerToken(token)}`, pointer);

interface ResolvedSchema {
  readonly pointer: string;
  readonly value: unknown;
  /** Set when the value is a `$ref` the walker will not follow. */
  readonly unresolved?: string;
}

/** Follow a local `$ref` at `pointer`, if there is one. */
export function resolveAt(document: unknown, pointer: string): ResolvedSchema {
  const value = getAtPointer(document, pointer);
  if (!isRecord(value) || typeof value["$ref"] !== "string") return { pointer, value };

  const ref = value["$ref"];
  if (Object.keys(value).some((key) => !ANNOTATION_KEYWORDS.has(key))) {
    return { pointer, value, unresolved: `$ref ${ref} has sibling keywords` };
  }
  const resolved = resolveRef(document, ref);
  if (resolved.status !== "local" || resolved.target === undefined) {
    return { pointer, value, unresolved: `$ref ${ref} is ${resolved.status}` };
  }
  return { pointer: resolved.target, value: getAtPointer(document, resolved.target) };
}

interface WalkContext {
  readonly oldDocument: unknown;
  readonly newDocument: unknown;
  readonly rules: readonly SchemaRule[];
  readonly findings: Finding[];
  /** `direction|old|new` of pairs already walked; stops recursive schemas. */
  readonly visited: Set<string>;
}

function unknown(
  context: WalkContext,
  direction: Direction,
  oldPointer: string,
  newPointer: string,
  oldValue: unknown,
  newValue: unknown,
  message: string,
): void {
  context.findings.push({
    rule: "schema.unsupported",
    verdict: "UNKNOWN",
    direction,
    oldPointer,
    newPointer,
    oldValue: oldValue ?? null,
    newValue: newValue ?? null,
    message,
  });
}

/** One unit of walker work: compare a schema pair, or emit a finding queued in visit order. */
type WalkTask =
  | { readonly kind: "pair"; readonly direction: Direction; readonly oldAt: string; readonly newAt: string }
  | { readonly kind: "emit"; readonly emit: () => void };

/**
 * Compare one schema pair and return the work it leads to, in visit order.
 * Children are returned instead of walked so the caller can use an explicit
 * stack: `$ref` chains flatten nesting, so a contract within the parse limits can
 * still lead thousands of schemas deep.
 */
function walkPair(context: WalkContext, direction: Direction, oldAt: string, newAt: string): WalkTask[] {
  const before = resolveAt(context.oldDocument, oldAt);
  const after = resolveAt(context.newDocument, newAt);

  if (before.unresolved !== undefined || after.unresolved !== undefined) {
    if (!same(before.value, after.value) || hidesChange(context.oldDocument, context.newDocument, before.value)) {
      const reason = before.unresolved ?? after.unresolved;
      unknown(context, direction, before.pointer, after.pointer, before.value, after.value, `cannot compare: ${reason}`);
    }
    return [];
  }

  const key = `${direction}|${before.pointer}|${after.pointer}`;
  if (context.visited.has(key)) return [];
  context.visited.add(key);

  const oldSchema = before.value;
  const newSchema = after.value;
  if (!isRecord(oldSchema) || !isRecord(newSchema)) {
    if (!same(oldSchema, newSchema)) {
      unknown(context, direction, before.pointer, after.pointer, oldSchema, newSchema, "boolean or non-object schema changed");
    }
    return [];
  }

  const composite = UNSUPPORTED_KEYWORDS.filter((keyword) => keyword in oldSchema || keyword in newSchema);
  if (composite.length > 0) {
    // Identical text is only trusted when it cannot hide a change behind a `$ref`.
    if (!same(oldSchema, newSchema) || containsRef(oldSchema)) {
      unknown(
        context,
        direction,
        before.pointer,
        after.pointer,
        oldSchema,
        newSchema,
        `uses ${composite.join(", ")}, which the rules do not cover yet`,
      );
    }
    return [];
  }

  for (const keyword of CONSTRAINT_KEYWORDS) {
    if (!same(oldSchema[keyword], newSchema[keyword])) {
      unknown(
        context,
        direction,
        child(before.pointer, keyword),
        child(after.pointer, keyword),
        oldSchema[keyword],
        newSchema[keyword],
        `${keyword} changed; value constraints are not classified yet`,
      );
    }
  }

  const pair: SchemaPair = { direction, oldPointer: before.pointer, newPointer: after.pointer, oldSchema, newSchema };
  for (const rule of context.rules) context.findings.push(...rule(pair));

  const next: WalkTask[] = [];
  const walk = (oldPointer: string, newPointer: string): void => {
    next.push({ kind: "pair", direction, oldAt: oldPointer, newAt: newPointer });
  };

  const oldProperties = oldSchema["properties"];
  const newProperties = newSchema["properties"];
  if (isRecord(oldProperties) && isRecord(newProperties)) {
    for (const name of Object.keys(oldProperties).sort()) {
      if (Object.hasOwn(newProperties, name)) {
        walk(child(before.pointer, "properties", name), child(after.pointer, "properties", name));
      }
    }
  }

  for (const keyword of ["items", "additionalProperties"]) {
    const oldChild = oldSchema[keyword];
    const newChild = newSchema[keyword];
    if (isRecord(oldChild) && isRecord(newChild)) {
      walk(child(before.pointer, keyword), child(after.pointer, keyword));
    } else if (keyword === "items" && !same(oldChild, newChild)) {
      next.push({
        kind: "emit",
        emit: () =>
          unknown(
            context,
            direction,
            child(before.pointer, keyword),
            child(after.pointer, keyword),
            oldChild,
            newChild,
            "items changed shape (tuple, boolean or added/removed)",
          ),
      });
    }
  }
  return next;
}

/** Run `rules` over every schema pair reachable from `roots`, in a stable order. */
export function walkSchemas(
  oldDocument: unknown,
  newDocument: unknown,
  roots: readonly SchemaRoot[],
  rules: readonly SchemaRule[],
): Finding[] {
  const context: WalkContext = { oldDocument, newDocument, rules, findings: [], visited: new Set() };
  // Depth-first in the order the tasks were produced, without recursion.
  const stack: WalkTask[] = roots
    .map((root): WalkTask => ({ kind: "pair", direction: root.direction, oldAt: root.oldPointer, newAt: root.newPointer }))
    .reverse();
  for (let task = stack.pop(); task !== undefined; task = stack.pop()) {
    if (task.kind === "emit") task.emit();
    else {
      // A loop rather than `push(...tasks)`: one object may hold more properties than spread arguments allow.
      const tasks = walkPair(context, task.direction, task.oldAt, task.newAt);
      for (let index = tasks.length - 1; index >= 0; index -= 1) stack.push(tasks[index] as WalkTask);
    }
  }
  return context.findings;
}
