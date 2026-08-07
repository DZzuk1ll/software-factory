import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { GitRepository } from "./git.js";
import { GitIntegrationPublisher } from "./integration.js";
import { OidSchema } from "./schema.js";
import { StateStore } from "./state-store.js";

export const WorkerStartMessageSchema = z
  .object({
    kind: z.literal("start"),
    originPath: z.string().min(1),
    statePath: z.string().min(1),
    worktreesRoot: z.string().min(1),
    operationId: z.string().uuid(),
    taskId: z.string().min(1),
    taskOid: OidSchema,
    targetRef: z.string().startsWith("refs/heads/integration/"),
    fencingToken: z.number().int().positive(),
    expectedProjectionVersion: z.number().int().positive(),
    now: z.string().datetime(),
  })
  .strict();

export const WorkerMessageSchema = z
  .object({
    kind: z.literal("ref-updated"),
    operationId: z.string().uuid(),
    preparedNewOid: OidSchema,
  })
  .strict();

export type WorkerStartMessage = z.infer<typeof WorkerStartMessageSchema>;
export type WorkerMessage = z.infer<typeof WorkerMessageSchema>;

async function receiveStart(): Promise<WorkerStartMessage> {
  return await new Promise<WorkerStartMessage>((complete, reject) => {
    const timeout = setTimeout(() => reject(new Error("Worker IPC start timed out.")), 10_000);
    process.once("message", (value: unknown) => {
      clearTimeout(timeout);
      try {
        complete(WorkerStartMessageSchema.parse(value));
      } catch (error: unknown) {
        reject(error);
      }
    });
  });
}

async function send(message: WorkerMessage): Promise<void> {
  const validated = WorkerMessageSchema.parse(message);
  process.stdout.write(`${JSON.stringify(validated)}\n`);
  if (process.send === undefined) throw new Error("Worker IPC channel is unavailable.");
  await new Promise<void>((complete, reject) => {
    process.send?.(validated, (error) => {
      if (error === null) complete();
      else reject(error);
    });
  });
}

export async function runWorkerProcess(): Promise<void> {
  const input = await receiveStart();
  process.title = `sssf-stage0-p3-publisher-${input.taskId}`;
  const store = new StateStore(input.statePath);
  const publisher = new GitIntegrationPublisher({
    repository: new GitRepository(input.originPath),
    store,
    worktreesRoot: input.worktreesRoot,
    clock: () => input.now,
    failpoint: {
      async afterRefUpdated(operation) {
        await send({
          kind: "ref-updated",
          operationId: operation.operationId,
          preparedNewOid: operation.preparedNewOid,
        });
        await new Promise<never>(() => {
          setInterval(() => undefined, 1_000);
        });
      },
    },
  });
  try {
    const prepared = await publisher.prepare({
      operationId: input.operationId,
      taskId: input.taskId,
      taskOid: input.taskOid,
      targetRef: input.targetRef,
      fencingToken: input.fencingToken,
      expectedProjectionVersion: input.expectedProjectionVersion,
      now: input.now,
    });
    await publisher.publish(prepared.operationId, input.fencingToken);
  } finally {
    store.close();
  }
}

const entry = process.argv[1];
if (entry !== undefined && resolve(entry) === fileURLToPath(import.meta.url)) await runWorkerProcess();
