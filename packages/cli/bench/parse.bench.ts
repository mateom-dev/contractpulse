/**
 * Parsing and comparison benchmark over deterministic synthetic contracts
 * (bench/synthetic.ts). Run with `pnpm --filter @contractpulse/cli bench`;
 * docs/limits.md records the results and how they were measured.
 *
 * Each shape is measured at a small size and at the largest size the limits allow:
 * for `wide` and `ref-chain` the largest whose texts fit the 1 MiB file limit, for
 * `deep` the deepest nesting within the depth limit of 64. `parse` is
 * `parseContract` (depth pre-scan, JSON.parse, bounds walk, `$ref` collection,
 * canonical hash) on the old text; `compare` is `compareContracts` on two parsed
 * versions that differ in one place.
 */
import { bench, describe } from "vitest";
import { MAX_CONTRACT_BYTES, parseContract } from "../src/contract.js";
import { compareContracts } from "../src/rules/compare.js";
import { SHAPES, largestWithin, pairBytes, type ContractPair, type Shape } from "./synthetic.js";

const SMALL_SIZES: Record<Shape, number> = { wide: 50, deep: 8, "ref-chain": 50 };

/** Nesting levels of `deepContract` that fit the default depth limit (two JSON levels each, plus root). */
const DEEPEST = 31;

function cases(shape: Shape): ContractPair[] {
  const largest = shape === "deep" ? SHAPES.deep(DEEPEST) : largestWithin(shape, MAX_CONTRACT_BYTES);
  return [SHAPES[shape](SMALL_SIZES[shape]), largest];
}

function label(contract: ContractPair): string {
  return `${contract.shape} size=${contract.size} (${(pairBytes(contract) / 1024).toFixed(0)} KiB)`;
}

for (const shape of Object.keys(SHAPES) as Shape[]) {
  for (const contract of cases(shape)) {
    const oldContract = parseContract("old.json", contract.oldText);
    const newContract = parseContract("new.json", contract.newText);

    describe(label(contract), () => {
      bench("parse", () => {
        parseContract("old.json", contract.oldText);
      });
      bench("compare", () => {
        compareContracts(oldContract, newContract);
      });
    });
  }
}
