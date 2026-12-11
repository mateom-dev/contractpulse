/**
 * Starts the stack the walkthrough runs against, from the built packages:
 * applies the registry migrations, seeds the demo workspace, then starts the
 * API (`packages/api/dist/server.js`) and the web UI (`next start`) on free
 * local ports. Both are stopped again when the run ends.
 *
 * Needs DATABASE_URL pointing at a PostgreSQL database the run may write to.
 * Rerunning on the same database is fine: the walkthrough uses its own slugs.
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { GlobalSetupContext } from "vitest/node";

const root = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const apiDir = join(root, "packages", "api");
const webDir = join(root, "packages", "web");
const cliEntry = join(root, "packages", "cli", "dist", "index.js");

/** Public, test-only token for the demo workspace. */
const TOKEN = "cp_e2e_local_only_not_secret_0001";
const WORKSPACE = "demo";

declare module "vitest" {
  export interface ProvidedContext {
    apiUrl: string;
    webUrl: string;
    token: string;
    workspace: string;
    repoRoot: string;
    cli: string;
    runId: string;
  }
}

function freePort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close(() => {
        if (address && typeof address === "object") resolvePort(address.port);
        else reject(new Error("no port assigned"));
      });
    });
  });
}

async function waitForHealth(url: string, child: ChildProcess, name: string, log: string[]): Promise<void> {
  const deadline = Date.now() + 90_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`${name} exited with code ${child.exitCode}:\n${log.join("")}`);
    }
    try {
      const response = await fetch(url);
      if (response.ok) return;
    } catch {
      // not listening yet
    }
    await new Promise((r) => setTimeout(r, 300));
  }
  throw new Error(`${name} did not answer ${url} within 90 s:\n${log.join("")}`);
}

function run(command: string, args: string[], cwd: string, env: NodeJS.ProcessEnv, what: string): void {
  const result = spawnSync(command, args, { cwd, env, encoding: "utf8" });
  if (result.status !== 0) {
    throw new Error(`${what} failed (exit ${result.status}):\n${result.stdout}\n${result.stderr}`);
  }
}

function start(command: string, args: string[], cwd: string, env: NodeJS.ProcessEnv, log: string[]): ChildProcess {
  const child = spawn(command, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
  const keep = (chunk: Buffer) => {
    log.push(chunk.toString("utf8"));
    if (log.length > 200) log.shift();
  };
  child.stdout?.on("data", keep);
  child.stderr?.on("data", keep);
  return child;
}

async function stop(child: ChildProcess | undefined): Promise<void> {
  if (!child || child.exitCode !== null) return;
  const exited = new Promise<void>((r) => child.once("exit", () => r()));
  child.kill("SIGTERM");
  const timer = setTimeout(() => child.kill("SIGKILL"), 10_000);
  await exited;
  clearTimeout(timer);
}

export default async function setup({ provide }: GlobalSetupContext): Promise<() => Promise<void>> {
  const databaseUrl = process.env["DATABASE_URL"];
  if (!databaseUrl) {
    throw new Error("DATABASE_URL is not set: the end-to-end run needs a PostgreSQL database (see e2e/README.md)");
  }
  for (const [file, hint] of [
    [cliEntry, "pnpm --filter @contractpulse/cli build"],
    [join(apiDir, "dist", "server.js"), "pnpm --filter @contractpulse/api build"],
    [join(webDir, ".next", "BUILD_ID"), "pnpm --filter @contractpulse/web build"],
  ] as const) {
    if (!existsSync(file)) throw new Error(`${file} is missing; build first (${hint}) or run \`pnpm e2e\``);
  }

  const baseEnv: NodeJS.ProcessEnv = { ...process.env, DATABASE_URL: databaseUrl, NODE_ENV: "production" };
  const prisma = join(apiDir, "node_modules", ".bin", "prisma");
  run(prisma, ["migrate", "deploy"], apiDir, baseEnv, "prisma migrate deploy");
  run(process.execPath, ["dist/seed.js"], apiDir, { ...baseEnv, CONTRACTPULSE_DEMO_TOKEN: TOKEN }, "demo seed");

  const [apiPort, webPort] = [await freePort(), await freePort()];
  const apiUrl = `http://127.0.0.1:${apiPort}`;
  const webUrl = `http://127.0.0.1:${webPort}`;

  const apiLog: string[] = [];
  const webLog: string[] = [];
  let api: ChildProcess | undefined;
  let web: ChildProcess | undefined;
  try {
    api = start(process.execPath, ["dist/server.js"], apiDir, { ...baseEnv, PORT: String(apiPort), HOST: "127.0.0.1" }, apiLog);
    await waitForHealth(`${apiUrl}/health`, api, "API", apiLog);

    const nextBin = createRequire(join(webDir, "package.json")).resolve("next/dist/bin/next");
    web = start(
      process.execPath,
      [nextBin, "start", "--port", String(webPort), "--hostname", "127.0.0.1"],
      webDir,
      {
        ...baseEnv,
        CONTRACTPULSE_API_URL: apiUrl,
        CONTRACTPULSE_WORKSPACE: WORKSPACE,
        CONTRACTPULSE_API_TOKEN: TOKEN,
        NEXT_TELEMETRY_DISABLED: "1",
      },
      webLog,
    );
    await waitForHealth(`${webUrl}/health`, web, "web", webLog);
  } catch (error) {
    await Promise.all([stop(web), stop(api)]);
    throw error;
  }

  provide("apiUrl", apiUrl);
  provide("webUrl", webUrl);
  provide("token", TOKEN);
  provide("workspace", WORKSPACE);
  provide("repoRoot", root);
  provide("cli", cliEntry);
  // Slugs are unique per run, so the walkthrough can repeat on the same database.
  provide("runId", Date.now().toString(36));

  return async () => {
    await Promise.all([stop(web), stop(api)]);
  };
}
