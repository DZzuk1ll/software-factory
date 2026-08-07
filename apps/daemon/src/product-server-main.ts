import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { z } from "zod";
import { startProductServer } from "./product-server.js";

const EnvironmentSchema = z.object({
  SSSF_DAEMON_DB: z.string().trim().min(1).default("tmp/product/alpha/factory.sqlite"),
  SSSF_DATA_DIR: z.string().trim().min(1).default("tmp/product/alpha"),
  SSSF_WORKTREE_ROOT: z.string().trim().min(1).default("tmp/product/alpha/worktrees"),
  SSSF_PI_PATH: z.string().trim().min(1).default("pi"),
  SSSF_DAEMON_PORT: z.coerce.number().int().positive().max(65_535).default(4777),
}).passthrough();

const environment = EnvironmentSchema.parse(process.env);
const databasePath = resolve(environment.SSSF_DAEMON_DB);
const dataDir = resolve(environment.SSSF_DATA_DIR);
const worktreeRoot = resolve(environment.SSSF_WORKTREE_ROOT);
const piPath = environment.SSSF_PI_PATH.includes("/") ? resolve(environment.SSSF_PI_PATH) : environment.SSSF_PI_PATH;
mkdirSync(dirname(databasePath), { recursive: true });
mkdirSync(dataDir, { recursive: true });
mkdirSync(worktreeRoot, { recursive: true });

const server = await startProductServer({
  databasePath,
  dataDir,
  worktreeRoot,
  piPath,
  port: environment.SSSF_DAEMON_PORT,
});
process.stdout.write(`SSSF product API ready at ${server.url}\n`);

async function shutdown(): Promise<void> {
  await server.close();
  process.exitCode = 0;
}

process.once("SIGINT", () => void shutdown());
process.once("SIGTERM", () => void shutdown());
