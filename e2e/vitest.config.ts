import { defineConfig } from "vitest/config";

// Not part of `pnpm test`: run with `pnpm e2e` from the repository root, which
// builds every package first. Needs DATABASE_URL (see e2e/README.md).
export default defineConfig({
  test: {
    include: ["tests/**/*.e2e.ts"],
    environment: "node",
    globalSetup: ["./setup/global-setup.ts"],
    // One walkthrough, in order, against one running stack.
    fileParallelism: false,
    sequence: { concurrent: false },
    testTimeout: 60_000,
    hookTimeout: 180_000,
  },
});
