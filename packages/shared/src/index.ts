import { z } from "zod";
import { EntityIdSchema, InstantSchema } from "./primitives.js";

export { EntityIdSchema, InstantSchema } from "./primitives.js";

export const PROTOCOL_VERSION = 1 as const;

export const ContentIdSchema = z.string().regex(/^sha256:[a-f0-9]{64}$/u);
export const MessageTypeSchema = z.string().regex(/^[a-z][a-z0-9-]*(?:\.[a-z][a-z0-9-]*)+$/u);
export const ErrorCodeSchema = MessageTypeSchema;

export const ProtocolErrorSchema = z
  .object({
    code: ErrorCodeSchema,
    message: z.string().min(1),
    details: z.record(z.string(), z.unknown()).optional(),
  })
  .strict();

const envelopeFields = {
  protocolVersion: z.literal(PROTOCOL_VERSION),
  messageId: EntityIdSchema,
  occurredAt: InstantSchema,
} as const;

export function commandEnvelopeSchema<const Type extends string, Payload extends z.ZodType>(
  type: Type,
  payload: Payload,
) {
  MessageTypeSchema.parse(type);
  return z
    .object({
      ...envelopeFields,
      kind: z.literal("command"),
      type: z.literal(type),
      payload,
    })
    .strict();
}

export function eventEnvelopeSchema<const Type extends string, Payload extends z.ZodType>(
  type: Type,
  payload: Payload,
) {
  MessageTypeSchema.parse(type);
  return z
    .object({
      ...envelopeFields,
      kind: z.literal("event"),
      type: z.literal(type),
      payload,
    })
    .strict();
}

export type EntityId = z.infer<typeof EntityIdSchema>;
export type ContentId = z.infer<typeof ContentIdSchema>;
export type ProtocolError = z.infer<typeof ProtocolErrorSchema>;

export * from "./product.js";
