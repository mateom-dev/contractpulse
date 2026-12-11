import path from "node:path";
import { fileURLToPath } from "node:url";
import type { NextConfig } from "next";

// The container image (Dockerfile target `web`) sets this to get a
// self-contained `.next/standalone` server; local builds stay as they were.
const standalone = process.env["CONTRACTPULSE_WEB_STANDALONE"] === "1";

const config: NextConfig = {
  reactStrictMode: true,
  poweredByHeader: false,
  // The repository runs ESLint once from the root (`pnpm lint`).
  eslint: { ignoreDuringBuilds: true },
  ...(standalone
    ? {
        output: "standalone" as const,
        // Trace files from the workspace root so pnpm's symlinked packages are included.
        outputFileTracingRoot: path.join(path.dirname(fileURLToPath(import.meta.url)), "../.."),
      }
    : {}),
};

export default config;
