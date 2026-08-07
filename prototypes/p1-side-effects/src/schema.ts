import { z } from "zod";

export const OperationStateSchema = z.enum(["prepared", "dispatched", "succeeded", "failed", "outcome_unknown"]);
export const PrepareOperationSchema = z.object({
  operationId: z.uuid(),
  idempotencyKey: z.string().min(1),
  payload: z.record(z.string(), z.unknown()),
  contractId: z.string().min(1),
  runManifestId: z.string().min(1),
});
export const OperationSchema = PrepareOperationSchema.extend({
  state: OperationStateSchema,
  generation: z.number().int().nonnegative().nullable(),
  result: z.record(z.string(), z.unknown()).nullable(),
  failure: z.string().nullable(),
});
export const OperationEventSchema = z.object({
  sequence: z.number().int().positive(),
  operationId: z.uuid(),
  state: OperationStateSchema,
  detail: z.string(),
});

export type PrepareOperation = z.infer<typeof PrepareOperationSchema>;
export type Operation = z.infer<typeof OperationSchema>;
export type OperationState = z.infer<typeof OperationStateSchema>;
export type OperationEvent = z.infer<typeof OperationEventSchema>;
