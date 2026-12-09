/**
 * Review reports: the impact of one contract version (or an un-imported
 * candidate file) on every registered consumer, as a document a reviewer can
 * attach to a pull request or a release ticket.
 *
 * Two renderings of the same data: JSON (versioned by `reportVersion`, fields
 * only ever added within a version) and Markdown. Both list every finding that
 * counts against a consumer with its rule, field and before/after values, and
 * both repeat the coverage note, so a short consumer list is never read as
 * "nobody else uses this contract". Findings set aside by a waiver are listed
 * with the waiver and its expiry, so a waiver never hides a change silently.
 */
import { DIRECTION_LABELS, describeLocation, formatValue, type JsonFinding } from "@contractpulse/cli";
import type { VersionSource, Workspace } from "./domain.js";
import type { ConsumerImpact, ImpactStatus, ImpactSummary } from "./impact.js";

export const REVIEW_REPORT_VERSION = 1;

export type ReportFormat = "json" | "markdown";

export interface ReportTarget {
  /** True for an imported version, false for a candidate file that was only compared. */
  stored: boolean;
  /** Sequence of the imported version; `null` for a candidate. */
  sequence: number | null;
  /** For a candidate: the latest stored version with the same canonical content, if any. */
  matchesLatest: number | null;
  kind: string;
  declaredVersion: string | null;
  specVersion: string;
  hash: string;
  source: VersionSource;
}

export interface ReviewReport {
  reportVersion: typeof REVIEW_REPORT_VERSION;
  generatedAt: string;
  workspace: Pick<Workspace, "slug" | "name">;
  provider: string;
  contract: string;
  target: ReportTarget;
  /** The worst consumer status; `safe` when no consumer is registered. */
  verdict: ImpactStatus;
  summary: ImpactSummary;
  coverage: string;
  consumers: ConsumerImpact[];
}

export interface ReportInput {
  workspace: Workspace;
  provider: string;
  contract: string;
  target: ReportTarget;
  impact: { summary: ImpactSummary; consumers: ConsumerImpact[]; coverage: string };
  generatedAt: Date;
}

export function buildReviewReport(input: ReportInput): ReviewReport {
  const { summary } = input.impact;
  const verdict: ImpactStatus = summary.breaking > 0 ? "breaking" : summary.review > 0 ? "review" : "safe";
  return {
    reportVersion: REVIEW_REPORT_VERSION,
    generatedAt: input.generatedAt.toISOString(),
    workspace: { slug: input.workspace.slug, name: input.workspace.name },
    provider: input.provider,
    contract: input.contract,
    target: input.target,
    verdict,
    summary,
    coverage: input.impact.coverage,
    consumers: input.impact.consumers,
  };
}

/** Download name, e.g. `contractpulse-review-orders-orders.created-v2.md`. Slugs and names are already filename-safe. */
export function reportFilename(report: ReviewReport, format: ReportFormat): string {
  const which = report.target.stored ? `v${report.target.sequence}` : `candidate-${report.target.hash.replace(/^sha256:/, "").slice(0, 12)}`;
  return `contractpulse-review-${report.provider}-${report.contract}-${which}.${format === "json" ? "json" : "md"}`;
}

const STATUS_LABEL: Record<ImpactStatus, string> = { breaking: "Breaking", review: "Needs review", safe: "Safe" };

/**
 * Escape text so Markdown shows it literally (names, messages, file paths).
 * Parentheses stay as they are: with brackets escaped they can't form a link.
 */
export function escapeMarkdown(text: string): string {
  return text.replace(/\r?\n/g, " ").replace(/[\\`*_{}[\]<>#!|~]/g, "\\$&");
}

/** An inline code span that holds any text, including backticks. */
export function inlineCode(text: string): string {
  const flat = text.replace(/\r?\n/g, " ");
  const longest = Math.max(0, ...(flat.match(/`+/g) ?? []).map((run) => run.length));
  const fence = "`".repeat(longest + 1);
  const pad = flat.startsWith("`") || flat.endsWith("`") || flat === "" ? " " : "";
  return `${fence}${pad}${flat}${pad}${fence}`;
}

/** A GFM table cell: pipes must be escaped even inside code spans. */
const cell = (markdown: string) => markdown.replace(/\|/g, "\\|");

const pointer = (value: string) => inlineCode(value || "/");

function describeTarget(report: ReviewReport): string {
  const { target } = report;
  const source = [target.source.repository, target.source.path].filter(Boolean).join(":");
  const from = `${inlineCode(source)}${target.source.ref ? ` @ ${inlineCode(target.source.ref)}` : ""}`;
  if (target.stored) return `version ${target.sequence} (imported from ${from})`;
  const same = target.matchesLatest === null ? "" : `; same content as stored version ${target.matchesLatest}`;
  return `candidate file ${from}, not imported${same}`;
}

function findingsTable(findings: readonly JsonFinding[]): string[] {
  const rows = findings.map((finding) => {
    const at =
      finding.oldPointer === finding.newPointer
        ? pointer(finding.oldPointer)
        : `${pointer(finding.oldPointer)} → ${pointer(finding.newPointer)}`;
    const where = finding.location ?? describeLocation(finding.newPointer) ?? null;
    return [
      `**${finding.verdict}**`,
      inlineCode(finding.rule),
      where === null ? at : `${at}<br>${escapeMarkdown(where)}`,
      escapeMarkdown(finding.direction),
      inlineCode(formatValue(finding.oldValue)),
      inlineCode(formatValue(finding.newValue)),
      escapeMarkdown(finding.message),
    ]
      .map(cell)
      .join(" | ");
  });
  return [
    "| Verdict | Rule | Field | Direction | Before | After | Message |",
    "|---|---|---|---|---|---|---|",
    ...rows.map((row) => `| ${row} |`),
  ];
}

function consumerSection(impact: ConsumerImpact, report: ReviewReport): string[] {
  const name = `${escapeMarkdown(impact.consumer.name)} (${inlineCode(impact.consumer.slug)})`;
  const lines = [`### ${name}: ${STATUS_LABEL[impact.status]}`, ""];
  const versionLabel = report.target.stored ? `version ${report.target.sequence}` : "the candidate";
  lines.push(
    `- Pinned to version ${impact.pinned.sequence} (${inlineCode(impact.pinned.hash.slice(0, 19))}), compared with ${versionLabel}${impact.upToDate ? "; same canonical content" : ""}`,
  );
  lines.push(
    impact.uses.length === 0
      ? "- Uses: the whole contract (no fields registered)"
      : `- Uses: ${impact.uses.map(pointer).join(", ")}`,
  );
  if (impact.missingPointers.length > 0) {
    lines.push(`- Missing in the target: ${impact.missingPointers.map(pointer).join(", ")}`);
  }
  for (const item of impact.waived) {
    lines.push(
      `- Waived: ${inlineCode(item.finding.rule)} at ${pointer(item.finding.oldPointer)} (${item.finding.verdict}; waiver ${inlineCode(item.waiverId)} until ${item.expiresAt})`,
    );
  }
  if (impact.lapsedWaivers.length > 0) {
    lines.push(`- Expired or revoked waivers, no longer applied: ${impact.lapsedWaivers.map(inlineCode).join(", ")}`);
  }
  lines.push("");
  if (impact.findings.length > 0) {
    lines.push(...findingsTable(impact.findings), "");
  } else {
    lines.push("No finding touches what this consumer uses.", "");
  }
  if (impact.unrelatedFindings > 0) {
    lines.push(
      `${impact.unrelatedFindings} other finding${impact.unrelatedFindings === 1 ? "" : "s"} between these versions ${impact.unrelatedFindings === 1 ? "does" : "do"} not touch what this consumer uses.`,
      "",
    );
  }
  return lines;
}

export function renderMarkdown(report: ReviewReport): string {
  const { summary } = report;
  const affected = summary.breaking + summary.review;
  const lines = [
    `# Review report: ${escapeMarkdown(report.contract)}`,
    "",
    `- Workspace: ${escapeMarkdown(report.workspace.name)} (${inlineCode(report.workspace.slug)})`,
    `- Provider: ${inlineCode(report.provider)}`,
    `- Target: ${describeTarget(report)}`,
    `- Canonical hash: ${inlineCode(report.target.hash)}`,
    `- Verdict: **${STATUS_LABEL[report.verdict]}**: ${affected} of ${summary.consumers} registered consumer${summary.consumers === 1 ? "" : "s"} affected`,
    `- Generated: ${report.generatedAt}`,
    "",
    `> ${escapeMarkdown(report.coverage)}`,
    "",
    "| Status | Consumers |",
    "|---|---|",
    `| Breaking | ${summary.breaking} |`,
    `| Needs review | ${summary.review} |`,
    `| Safe | ${summary.safe} |`,
    ...(summary.waived > 0 ? ["", `${summary.waived} finding${summary.waived === 1 ? " is" : "s are"} set aside by active waivers; each is listed under its consumer.`] : []),
    "",
    "## Consumers",
    "",
  ];
  if (report.consumers.length === 0) {
    lines.push("No consumers are registered for this contract.", "");
  } else {
    for (const impact of report.consumers) lines.push(...consumerSection(impact, report));
  }
  lines.push(
    "## Directions",
    "",
    `- request: ${DIRECTION_LABELS.request}`,
    `- response: ${DIRECTION_LABELS.response}`,
    "",
    `Report format version ${report.reportVersion}. Values longer than 120 characters are shortened.`,
  );
  return `${lines.join("\n")}\n`;
}

export function renderReport(report: ReviewReport, format: ReportFormat): { body: string; contentType: string } {
  return format === "json"
    ? { body: `${JSON.stringify(report, null, 2)}\n`, contentType: "application/json; charset=utf-8" }
    : { body: renderMarkdown(report), contentType: "text/markdown; charset=utf-8" };
}
