/**
 * Liveness check for containers and load balancers. Answers without calling
 * the registry API, so a slow or missing API doesn't restart the web server.
 */
export const dynamic = "force-dynamic";

export function GET(): Response {
  return Response.json({ status: "ok" }, { headers: { "cache-control": "no-store" } });
}
