import { describe, expect, it } from "vitest";
import { GET } from "../src/app/health/route";

describe("GET /health", () => {
  it("answers ok without calling the registry API", async () => {
    const response = GET();
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual({ status: "ok" });
  });
});
