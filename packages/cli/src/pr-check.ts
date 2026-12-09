/**
 * Pull request check: compare every contract in a base tree (the pull
 * request's target branch) with the same path in a head tree (the proposed
 * change) and decide whether the change may merge.
 *
 * Contracts are `*.json` files found below each root. Files are matched by
 * their path relative to the root, so renaming a contract shows up as one
 * removal plus one addition. Symbolic links and hidden directories are skipped,
 * so a pull request cannot make the check read files outside the tree.
 */
import { readdir } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import { ContractError, loadContract, type LoadedContract } from "./contract.js";
import { failsPolicy, type FailOn } from "./report/json.js";
import { CompareError, compareContracts } from "./rules/compare.js";
import { overallVerdict, type Finding, type Verdict } from "./rules/finding.js";

/** More files than this in one tree is refused rather than half-checked. */
export const MAX_CONTRACT_FILES = 500;

const SKIPPED_DIRECTORIES = new Set(["node_modules"]);

export class PrCheckError extends Error {
  constructor(
    readonly code: "NOT_A_DIRECTORY" | "TOO_MANY_FILES",
    message: string,
  ) {
    super(message);
    this.name = "PrCheckError";
  }
}

export type FileStatus =
  /** Same path on both sides and both load; `findings` says what changed. */
  | "changed"
  | "unchanged"
  /** Only in the head tree: a new contract can't break an existing consumer. */
  | "added"
  /** Only in the base tree: every consumer of it loses the contract. */
  | "removed"
  /** The head file isn't a valid contract (or can't be compared with the base): the check fails. */
  | "invalid"
  /** The base file isn't a valid contract, so the change can't be judged: a reviewer decides. */
  | "unreadable-base";

export interface FileResult {
  /** Path relative to the roots, with `/` separators. */
  readonly path: string;
  readonly status: FileStatus;
  readonly verdict: Verdict;
  readonly findings: readonly Finding[];
  readonly base?: LoadedContract;
  readonly head?: LoadedContract;
  /** Why the file is `invalid` or `unreadable-base`. */
  readonly error?: { readonly code: string; readonly message: string };
}

export interface PrCheckResult {
  readonly verdict: Verdict;
  readonly failOn: FailOn;
  /** A finding at or above `failOn`; the check then exits 1. */
  readonly failed: boolean;
  /** A head contract is invalid; the check then exits 3. */
  readonly invalid: boolean;
  /** Every file present on either side, sorted by path. */
  readonly files: readonly FileResult[];
}

const VERDICT_RANK: Record<Verdict, number> = { SAFE: 0, UNKNOWN: 1, BREAKING: 2 };

/** Relative paths of the `*.json` files below `root`, sorted, `/`-separated. */
export async function listContractFiles(root: string): Promise<string[]> {
  const found: string[] = [];
  const pending = [root];
  while (pending.length > 0) {
    const directory = pending.pop() as string;
    let entries;
    try {
      entries = await readdir(directory, { withFileTypes: true });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (directory === root && (code === "ENOENT" || code === "ENOTDIR")) {
        throw new PrCheckError("NOT_A_DIRECTORY", `${root} is not a directory`);
      }
      throw error;
    }
    for (const entry of entries) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) {
        if (!entry.name.startsWith(".") && !SKIPPED_DIRECTORIES.has(entry.name)) pending.push(path);
      } else if (entry.isFile() && entry.name.endsWith(".json")) {
        found.push(relative(root, path).split(sep).join("/"));
        if (found.length > MAX_CONTRACT_FILES) {
          throw new PrCheckError("TOO_MANY_FILES", `${root} holds more than ${MAX_CONTRACT_FILES} contract files`);
        }
      }
    }
  }
  return found.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

async function load(root: string, path: string): Promise<LoadedContract | ContractError> {
  try {
    return await loadContract(join(root, ...path.split("/")));
  } catch (error) {
    if (error instanceof ContractError) return error;
    throw error;
  }
}

function asError(error: ContractError) {
  return { code: error.code, message: error.message };
}

async function checkFile(baseRoot: string, headRoot: string, path: string, inBase: boolean, inHead: boolean): Promise<FileResult> {
  const head = inHead ? await load(headRoot, path) : undefined;
  if (head instanceof ContractError) {
    return { path, status: "invalid", verdict: "BREAKING", findings: [], error: asError(head) };
  }
  const base = inBase ? await load(baseRoot, path) : undefined;
  if (base instanceof ContractError) {
    return {
      path,
      status: "unreadable-base",
      verdict: "UNKNOWN",
      findings: [],
      ...(head === undefined ? {} : { head }),
      error: asError(base),
    };
  }
  if (base === undefined) return { path, status: "added", verdict: "SAFE", findings: [], ...(head ? { head } : {}) };
  if (head === undefined) return { path, status: "removed", verdict: "BREAKING", findings: [], base };

  try {
    const findings = compareContracts(base, head);
    const status = base.hash === head.hash ? "unchanged" : "changed";
    return { path, status, verdict: overallVerdict(findings), findings, base, head };
  } catch (error) {
    if (!(error instanceof CompareError)) throw error;
    return { path, status: "invalid", verdict: "BREAKING", findings: [], base, head, error: { code: "KIND_MISMATCH", message: error.message } };
  }
}

/** Compare the contracts under `baseRoot` with those under `headRoot`. */
export async function runPrCheck(baseRoot: string, headRoot: string, failOn: FailOn): Promise<PrCheckResult> {
  const [baseFiles, headFiles] = await Promise.all([listContractFiles(baseRoot), listContractFiles(headRoot)]);
  const inBase = new Set(baseFiles);
  const inHead = new Set(headFiles);
  const paths = [...new Set([...baseFiles, ...headFiles])].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

  const files: FileResult[] = [];
  for (const path of paths) files.push(await checkFile(baseRoot, headRoot, path, inBase.has(path), inHead.has(path)));

  let verdict: Verdict = "SAFE";
  for (const file of files) if (VERDICT_RANK[file.verdict] > VERDICT_RANK[verdict]) verdict = file.verdict;
  const invalid = files.some((file) => file.status === "invalid");
  return { verdict, failOn, failed: invalid || failsPolicy(verdict, failOn), invalid, files };
}
