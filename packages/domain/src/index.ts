import {
  ContentIdSchema,
  EntityIdSchema,
  InstantSchema,
  MessageTypeSchema,
  ProtocolErrorSchema,
} from "../../shared/src/index.js";
import { z } from "zod";

const projectionFields = {
  version: z.number().int().positive(),
  createdAt: InstantSchema,
  updatedAt: InstantSchema,
} as const;

export const WorkerStatusSchema = z.enum(["starting", "ready", "executing", "stopped", "failed", "lost"]);
export const OperationStatusSchema = z.enum([
  "prepared",
  "dispatched",
  "succeeded",
  "failed",
  "outcome_unknown",
]);

export const TaskSchema = z
  .object({
    id: EntityIdSchema,
    goal: z.string().trim().min(1),
    status: z.enum(["queued", "active", "paused", "completed", "failed", "cancelled"]),
    ...projectionFields,
  })
  .strict();

export const RunSchema = z
  .object({
    id: EntityIdSchema,
    taskId: EntityIdSchema,
    manifestId: ContentIdSchema,
    parentRunId: EntityIdSchema.optional(),
    status: z.enum(["created", "running", "paused", "completed", "failed", "cancelled", "replaced"]),
    ...projectionFields,
  })
  .strict();

export const PhaseSchema = z
  .object({
    id: EntityIdSchema,
    runId: EntityIdSchema,
    nodeKey: z.string().regex(/^[a-z][a-z0-9-]*$/u),
    status: z.enum(["pending", "running", "paused", "succeeded", "failed", "cancelled", "blocked"]),
    attempt: z.number().int().positive(),
    ...projectionFields,
  })
  .strict();

export const DurableOperationSchema = z
  .object({
    id: EntityIdSchema,
    runId: EntityIdSchema,
    phaseId: EntityIdSchema.nullable(),
    attemptId: EntityIdSchema,
    kind: MessageTypeSchema,
    idempotencyKey: z.string().min(1),
    intentHash: ContentIdSchema,
    status: OperationStatusSchema,
    fencingToken: z.number().int().positive(),
    createdAt: InstantSchema,
    updatedAt: InstantSchema,
  })
  .strict();

const receiptFields = {
  id: EntityIdSchema,
  operationId: EntityIdSchema,
  attemptId: EntityIdSchema,
  observedAt: InstantSchema,
} as const;

export const EffectReceiptSchema = z.discriminatedUnion("state", [
  z.object({ ...receiptFields, state: z.literal("accepted") }).strict(),
  z.object({ ...receiptFields, state: z.literal("executing") }).strict(),
  z.object({ ...receiptFields, state: z.literal("succeeded"), resultHash: ContentIdSchema }).strict(),
  z.object({ ...receiptFields, state: z.literal("failed"), error: ProtocolErrorSchema }).strict(),
]);

export const LeaseSchema = z
  .object({
    id: EntityIdSchema,
    resourceType: z.string().regex(/^[a-z][a-z0-9-]*$/u),
    resourceId: EntityIdSchema,
    ownerId: EntityIdSchema,
    fencingToken: z.number().int().positive(),
    expiresAt: InstantSchema,
    updatedAt: InstantSchema,
  })
  .strict();

export const EventSchema = z
  .object({
    id: EntityIdSchema,
    aggregateType: z.string().regex(/^[a-z][a-z0-9-]*$/u),
    aggregateId: EntityIdSchema,
    sequence: z.number().int().positive(),
    type: MessageTypeSchema,
    occurredAt: InstantSchema,
    payload: z.record(z.string(), z.unknown()),
  })
  .strict();

export type Task = z.infer<typeof TaskSchema>;
export type Run = z.infer<typeof RunSchema>;
export type Phase = z.infer<typeof PhaseSchema>;
export type DurableOperation = z.infer<typeof DurableOperationSchema>;
export type EffectReceipt = z.infer<typeof EffectReceiptSchema>;
export type Lease = z.infer<typeof LeaseSchema>;
export type Event = z.infer<typeof EventSchema>;
export type WorkerStatus = z.infer<typeof WorkerStatusSchema>;
export type OperationStatus = z.infer<typeof OperationStatusSchema>;
