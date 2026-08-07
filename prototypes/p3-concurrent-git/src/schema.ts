import { z } from "zod";

export const OidSchema = z.string().regex(/^[0-9a-f]{40,64}$/u);

export const IntegrationOperationSchema = z.object({
  operationId: z.string().uuid(),
  taskId: z.string().min(1),
  targetRef: z.string().startsWith("refs/heads/integration/"),
  expectedOldOid: OidSchema,
  preparedNewOid: OidSchema,
  fencingToken: z.number().int().positive(),
  state: z.enum(["prepared", "publishing", "succeeded", "conflicted", "failed"]),
  createdAt: z.string().datetime(),
  completedAt: z.string().datetime().nullable(),
});

export type IntegrationOperation = z.infer<typeof IntegrationOperationSchema>;

export const PreparationIntentSchema = z
  .object({
    operationId: z.string().uuid(),
    taskId: z.string().min(1),
    taskOid: OidSchema,
    targetRef: z.string().startsWith("refs/heads/integration/"),
    expectedOldOid: OidSchema,
    fencingToken: z.number().int().positive(),
    expectedProjectionVersion: z.number().int().positive(),
    worktreePath: z.string().min(1),
    retainedRef: z.string().startsWith("refs/sssf/integration/"),
    state: z.enum(["preparing", "conflicted", "stale"]),
    createdAt: z.string().datetime(),
  })
  .strict();

export type PreparationIntent = z.infer<typeof PreparationIntentSchema>;

export type RecoveryDecision =
  | { readonly kind: "already-published"; readonly currentOid: string }
  | { readonly kind: "safe-to-retry"; readonly currentOid: string }
  | { readonly kind: "conflict"; readonly currentOid: string };
