import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { z } from "zod";
import { startProductServer } from "./product-server.js";

const EnvironmentSchema = z
  .object({
    SSSF_DAEMON_DB: z.string().min(1).default(resolve("tmp/product/alpha-integration/factory.sqlite")),
    SSSF_DAEMON_PORT: z.coerce.number().int().positive().max(65_535).default(4777),
    SSSF_PROCESS_PREFIX: z.string().regex(/^sssf-product-alpha-[a-z0-9-]+$/u).default("sssf-product-alpha-daemon"),
  })
  .passthrough();

const environment = EnvironmentSchema.parse(process.env);
process.title = environment.SSSF_PROCESS_PREFIX;
mkdirSync(dirname(environment.SSSF_DAEMON_DB), { recursive: true });
const server = await startProductServer({ databasePath: environment.SSSF_DAEMON_DB, port: environment.SSSF_DAEMON_PORT });
process.stdout.write(`SSSF product API ready at ${server.url}\n`);

async function shutdown(): Promise<void> {
  await server.close();
  process.exitCode = 0;
}

process.once("SIGINT", () => void shutdown());
process.once("SIGTERM", () => void shutdown());
