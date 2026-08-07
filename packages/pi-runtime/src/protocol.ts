import { ContentIdSchema, EntityIdSchema, InstantSchema, PROTOCOL_VERSION } from "../../shared/src/index.js";
import { z } from "zod";

const ipcFields = {
  protocolVersion: z.literal(PROTOCOL_VERSION),
  messageId: EntityIdSchema,
  occurredAt: InstantSchema,
  taskId: EntityIdSchema,
  runId: EntityIdSchema,
  workstreamId: EntityIdSchema,
  sessionId: EntityIdSchema,
  configSnapshotId: ContentIdSchema,
  contractId: ContentIdSchema,
  generation: z.number().int().positive(),
} as const;

function command<const Type extends string, Payload extends z.ZodType>(type: Type, payload: Payload) {
  return z.object({ ...ipcFields, kind: z.literal("command"), type: z.literal(type), payload }).strict();
}

function event<const Type extends string, Payload extends z.ZodType>(type: Type, payload: Payload) {
  return z.object({ ...ipcFields, kind: z.literal("event"), type: z.literal(type), payload }).strict();
}

const StartSessionSchema = command(
  "worker.start-session",
  z.object({ cwd: z.string().min(1), sessionFile: z.string().min(1) }).strict(),
);
const AppendInstructionSchema = command(
  "worker.append-instruction",
  z.object({ instruction: z.string().trim().min(1) }).strict(),
);
const PauseAtBoundarySchema = command("worker.pause-at-boundary", z.object({}).strict());
const ResumeSessionSchema = command("worker.resume-session", z.object({}).strict());
const CancelSessionSchema = command(
  "worker.cancel-session",
  z.object({ reason: z.string().trim().min(1) }).strict(),
);

export const WorkerCommandSchema = z.discriminatedUnion("type", [
  StartSessionSchema,
  AppendInstructionSchema,
  PauseAtBoundarySchema,
  ResumeSessionSchema,
  CancelSessionSchema,
]);

const ReadySchema = event(
  "worker.ready",
  z.object({ activeTools: z.array(z.string().regex(/^sssf_[a-z][a-z0-9_]*$/u)) }).strict(),
);
const ToolRequestedSchema = event(
  "worker.tool-requested",
  z.object({ toolCallId: z.string().min(1), toolName: z.string().min(1), input: z.record(z.string(), z.unknown()) }).strict(),
);
const ToolCompletedSchema = event(
  "worker.tool-completed",
  z
    .object({
      toolCallId: z.string().min(1),
      outcome: z.enum(["succeeded", "failed", "cancelled"]),
      output: z.record(z.string(), z.unknown()),
    })
    .strict(),
);
const AgentEventSchema = event(
  "worker.agent-event",
  z.object({ eventType: z.string().min(1), data: z.record(z.string(), z.unknown()) }).strict(),
);
const CheckpointCreatedSchema = event(
  "worker.checkpoint-created",
  z.object({ oid: z.string().regex(/^[a-f0-9]{40,64}$/u) }).strict(),
);
const SessionCompletedSchema = event(
  "worker.session-completed",
  z.object({ reason: z.string().min(1) }).strict(),
);
const SessionFailedSchema = event(
  "worker.session-failed",
  z.object({ code: z.string().min(1), message: z.string().min(1) }).strict(),
);

export const WorkerEventSchema = z.discriminatedUnion("type", [
  ReadySchema,
  ToolRequestedSchema,
  ToolCompletedSchema,
  AgentEventSchema,
  CheckpointCreatedSchema,
  SessionCompletedSchema,
  SessionFailedSchema,
]);

export type WorkerCommand = z.infer<typeof WorkerCommandSchema>;
export type WorkerEvent = z.infer<typeof WorkerEventSchema>;
export type WorkerIpcContext = Omit<WorkerCommand, "kind" | "payload" | "type">;

export function decodeWorkerCommand(value: unknown): WorkerCommand {
  return WorkerCommandSchema.parse(value);
}

export function decodeWorkerEvent(value: unknown): WorkerEvent {
  return WorkerEventSchema.parse(value);
}
