import { writeFileSync } from "node:fs";
import { z } from "zod";
import { PersistenceStore } from "../../../packages/persistence/src/index.js";
import { RuntimeDaemon } from "./runtime-daemon.js";

const EnvironmentSchema = z
  .object({
    SSSF_DAEMON_DB: z.string().min(1),
    SSSF_DAEMON_READY: z.string().min(1),
    SSSF_PROCESS_PREFIX: z.string().regex(/^sssf-product-core-[a-z0-9-]+$/u),
  })
  .passthrough();

const environment = EnvironmentSchema.parse(process.env);
process.title = environment.SSSF_PROCESS_PREFIX;
const store = new PersistenceStore(environment.SSSF_DAEMON_DB);
const daemon = new RuntimeDaemon(store, {
  inspect: () => Promise.resolve({ state: "not_seen" }),
});
const report = await daemon.start(new Date().toISOString());
writeFileSync(environment.SSSF_DAEMON_READY, `${JSON.stringify(report)}\n`, { encoding: "utf8", flag: "wx" });

const keepAlive = setInterval(() => undefined, 60_000);
process.once("SIGTERM", () => {
  clearInterval(keepAlive);
  store.close();
  process.exitCode = 0;
});
