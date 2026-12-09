/**
 * Markdown rendering of a pull request check, for a GitHub job summary or a
 * pull request comment.
 *
 * Everything taken from a contract (paths, property names, values, messages)
 * comes from the pull request's author, so it is escaped before it is placed in
 * the page: it can't add links, images, HTML or break out of a table cell.
 */
import type { FileResult, FileStatus, PrCheckResult } from "../pr-check.js";
import { describeLocation, formatValue } from "./text.js";
import { VERDICT_ORDER } from "./json.js";

/** Findings listed per file; the rest are counted so one huge change can't drown the page. */
export const MAX_FINDINGS_PER_FILE = 50;

export interface MarkdownOptions {
  /** Heading of the report (default `Contract check`). */
  readonly title?: string;
  /** Mark the report as a local simulation rather than a real pull request. */
  readonly simulation?: boolean;
}

const STATUS_LABELS: Record<FileStatus, string> = {
  changed: "changed",
  unchanged: "unchanged",
  added: "added",
  removed: "removed",
  invalid: "invalid contract",
  "unreadable-base": "base not readable",
};

/** Escape text so Markdown and HTML in it are shown literally, on one line. */
export function escapeMarkdown(text: string): string {
  return text
    .replace(/\r\n|\r|\n/g, " ")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/([\\`*_{}[\]()#+\-.!|~])/g, "\\$1");
}

/**
 * A value as inline code. GitHub still parses Markdown inside `<code>`, so all
 * ASCII punctuation except `/ . - : , =` becomes a numeric entity: no link,
 * emphasis, HTML or cell break survives, and the text reads the same.
 */
export function code(text: string): string {
  const escaped = text
    .replace(/\r\n|\r|\n/g, " ")
    .replace(/[!#&()*<>[\\\]^_`|~]/g, (char) => `&#${char.charCodeAt(0)};`);
  return `<code>${escaped}</code>`;
}

function outcome(result: PrCheckResult): string {
  if (result.invalid) return "❌ **Failed** — a contract in this change is not valid.";
  if (result.failed) return `❌ **Failed** — the overall verdict is ${result.verdict} (fails on \`${result.failOn}\`).`;
  return `✅ **Passed** — the overall verdict is ${result.verdict} (fails on \`${result.failOn}\`).`;
}

function summaryRow(file: FileResult): string {
  const count = (verdict: string) => file.findings.filter((finding) => finding.verdict === verdict).length;
  const counts = file.findings.length === 0 ? "—" : VERDICT_ORDER.map((v) => `${count(v)} ${v.toLowerCase()}`).join(", ");
  return `| ${code(file.path)} | ${STATUS_LABELS[file.status]} | ${file.verdict} | ${counts} |`;
}

function findingsTable(file: FileResult): string[] {
  const ordered = VERDICT_ORDER.flatMap((verdict) => file.findings.filter((finding) => finding.verdict === verdict));
  const shown = ordered.slice(0, MAX_FINDINGS_PER_FILE);
  const lines = ["| Verdict | Rule | Where | Change | Before | After |", "| --- | --- | --- | --- | --- | --- |"];
  for (const finding of shown) {
    const where = describeLocation(finding.oldPointer) ?? describeLocation(finding.newPointer);
    const pointer = finding.newPointer || finding.oldPointer || "/";
    const place = where === undefined ? code(pointer) : `${escapeMarkdown(where)}<br>${code(pointer)}`;
    lines.push(
      `| ${finding.verdict} | ${code(finding.rule)} | ${place} | ${escapeMarkdown(finding.message)} | ` +
        `${code(formatValue(finding.oldValue))} | ${code(formatValue(finding.newValue))} |`,
    );
  }
  if (ordered.length > shown.length) {
    lines.push("", `${ordered.length - shown.length} more findings not shown; run \`contractpulse diff\` on this file for all of them.`);
  }
  return lines;
}

function fileSection(file: FileResult): string[] {
  const lines = [`### ${code(file.path)} — ${STATUS_LABELS[file.status]}, ${file.verdict}`, ""];
  if (file.status === "removed") {
    lines.push("The contract was deleted. Every consumer that reads it loses it; this counts as BREAKING.");
  } else if (file.status === "invalid" || file.status === "unreadable-base") {
    const side = file.status === "invalid" ? "The proposed file" : "The file on the base branch";
    lines.push(`${side} could not be checked: ${escapeMarkdown(file.error?.message ?? "unknown error")} (${code(file.error?.code ?? "ERROR")}).`);
    if (file.status === "unreadable-base") lines.push("", "Without a valid base the change can't be judged, so a reviewer must decide (UNKNOWN).");
  } else if (file.findings.length === 0) {
    lines.push("The file changed, but no compatibility rule matched the change.");
  } else {
    lines.push(...findingsTable(file));
  }
  return lines;
}

/** Render `result` as a Markdown report. Deterministic for the same inputs. */
export function formatMarkdown(result: PrCheckResult, options: MarkdownOptions = {}): string {
  const lines = [`## ${escapeMarkdown(options.title ?? "Contract check")}`, ""];
  if (options.simulation) {
    lines.push(
      "> [!WARNING]",
      "> **Local simulation.** This report compares two directories on disk; it was not produced for a real pull request.",
      "",
    );
  }
  lines.push(outcome(result), "");

  const touched = result.files.filter((file) => file.status !== "unchanged");
  const unchanged = result.files.length - touched.length;
  if (touched.length === 0) {
    lines.push(`No contract changed (${result.files.length} checked).`);
    return `${lines.join("\n")}\n`;
  }

  lines.push("| Contract | Change | Verdict | Findings |", "| --- | --- | --- | --- |", ...touched.map(summaryRow), "");
  if (unchanged > 0) lines.push(`${unchanged} unchanged ${unchanged === 1 ? "contract" : "contracts"} not listed.`, "");

  for (const file of touched) {
    if (file.status === "added") continue;
    lines.push(...fileSection(file), "");
  }
  lines.push("Verdicts: BREAKING can break an existing consumer; UNKNOWN needs a reviewer; SAFE is backward compatible.");
  return `${lines.join("\n")}\n`;
}
