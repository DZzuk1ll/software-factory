import { fileURLToPath } from "node:url";
import { z } from "zod";
import { CreateChildRunInputSchema, RunService } from "./run-service.js";
import { ContentIdSchema } from "./schema.js";
import { LineageStore } from "./store.js";

export const CrashWorkerCommittedMessageSchema = z
  .object({
    type: z.literal("committed"),
    childRunId: z.string().uuid(),
    amendmentId: ContentIdSchema,
  })
  .strict();

const WorkerArgumentsSchema = z
  .object({
    databasePath: z.string().min(1),
    request: CreateChildRunInputSchema,
  })
  .strict();

function argument(prefix: string): string {
  const value = process.argv.slice(2).find((candidate) => candidate.startsWith(prefix));
  if (value === undefined) throw new Error(`Missing worker argument ${prefix}.`);
  return value.slice(prefix.length);
}

function run(): void {
  const parsedRequest: unknown = JSON.parse(argument("--sssf-stage0-p4-request="));
  const input = WorkerArgumentsSchema.parse({
    databasePath: argument("--sssf-stage0-p4-database="),
    request: parsedRequest,
  });
  const store = new LineageStore(input.databasePath);
  const created = new RunService(store).createChildRun(input.request);
  store.close();

  const committed = CrashWorkerCommittedMessageSchema.parse({
    type: "committed",
    childRunId: created.run.runId,
    amendmentId: created.amendment.amendmentId,
  });
  if (process.send === undefined) throw new Error("The crash worker requires an IPC channel.");
  process.once("message", (message: unknown) => {
    if (message === "respond") console.log(JSON.stringify(created));
  });
  process.send(committed);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) run();
