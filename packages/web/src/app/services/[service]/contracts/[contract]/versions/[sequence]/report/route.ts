import { ApiError, api, type ReportFormat } from "../../../../../../../../lib/api";
import { parseSequence } from "../../../../../../../../lib/format";

const FORMATS: readonly ReportFormat[] = ["markdown", "json"];

/**
 * Download the review report for one version. The browser never sees the API
 * token: this handler fetches the report on the server and passes the file on.
 */
export async function GET(
  request: Request,
  { params }: { params: Promise<{ service: string; contract: string; sequence: string }> },
) {
  const { service, contract, sequence: raw } = await params;
  const sequence = parseSequence(raw);
  const format = new URL(request.url).searchParams.get("format") ?? "markdown";
  if (sequence === null || !FORMATS.includes(format as ReportFormat)) {
    return new Response("Not found\n", { status: 404, headers: { "content-type": "text/plain; charset=utf-8" } });
  }

  try {
    const file = await api().report(service, contract, sequence, format as ReportFormat);
    const headers = new Headers({ "content-type": file.contentType, "cache-control": "no-store" });
    if (file.disposition) headers.set("content-disposition", file.disposition);
    return new Response(file.body, { status: 200, headers });
  } catch (error) {
    const status = error instanceof ApiError ? (error.status === 404 ? 404 : 502) : 500;
    const message = error instanceof ApiError && status === 404 ? "Not found" : "The report could not be generated";
    return new Response(`${message}\n`, { status, headers: { "content-type": "text/plain; charset=utf-8" } });
  }
}
