import { z } from "zod";

export const ContentIdSchema = z.string().regex(/^sha256:[0-9a-f]{64}$/u);

export const VersionKindSchema = z.enum([
  "project-config",
  "execution-contract",
  "workflow",
  "autonomy-policy",
  "quality-policy",
  "engineering-memory",
]);

export const VersionRefSchema = z
  .object({
    kind: VersionKindSchema,
    id: ContentIdSchema,
  })
  .strict();

export const RunManifestBodySchema = z
  .object({
    projectId: z.string().min(1),
    sourceCommitOid: z.string().regex(/^[0-9a-f]{40,64}$/u),
    projectConfig: VersionRefSchema,
    executionContract: VersionRefSchema,
    workflow: VersionRefSchema,
    autonomyPolicy: VersionRefSchema,
    qualityPolicy: VersionRefSchema,
    engineeringMemory: z.array(VersionRefSchema),
    createdAt: z.string().datetime(),
  })
  .strict();

export const RunManifestSchema = RunManifestBodySchema.extend({ manifestId: ContentIdSchema }).strict();

export const RunAmendmentBodySchema = z
  .object({
    idempotencyKey: z.string().min(1),
    parentRunId: z.string().uuid(),
    childRunId: z.string().uuid(),
    parentManifestId: ContentIdSchema,
    childManifestId: ContentIdSchema,
    checkpointId: z.string().min(1),
    changedRefs: z.array(z.object({ from: VersionRefSchema, to: VersionRefSchema }).strict()).min(1),
    reason: z.string().min(1),
    confirmedBy: z.literal("local-user"),
    confirmedAt: z.string().datetime(),
  })
  .strict();

export const RunAmendmentSchema = RunAmendmentBodySchema.extend({ amendmentId: ContentIdSchema }).strict();

export const VersionEnvelopeSchema = z
  .object({
    kind: VersionKindSchema,
    schemaVersion: z.number().int().positive(),
    body: z.json(),
  })
  .strict();

export const PersistedVersionSchema = VersionEnvelopeSchema.extend({ id: ContentIdSchema }).strict();

export const RunSchema = z
  .object({
    runId: z.string().uuid(),
    manifestId: ContentIdSchema,
    parentRunId: z.string().uuid().nullable(),
    status: z.enum(["created", "running", "paused", "completed", "failed", "cancelled"]),
    createdAt: z.string().datetime(),
  })
  .strict();

export const RunEventBodySchema = z
  .object({
    runId: z.string().uuid(),
    manifestId: ContentIdSchema,
    sequence: z.number().int().positive(),
    type: z.string().min(1),
    createdAt: z.string().datetime(),
    payload: z.json(),
  })
  .strict();

export const RunEventSchema = RunEventBodySchema.extend({ eventId: ContentIdSchema }).strict();

export const LineageAuditIssueCodeSchema = z.enum([
  "AUDIT_DATA_INVALID",
  "ROOT_RUN_MISSING",
  "RUN_PARENT_MISSING",
  "RUN_MANIFEST_MISSING",
  "RUN_PROJECT_MISMATCH",
  "RUN_GRAPH_CYCLE",
  "VERSION_HASH_MISMATCH",
  "VERSION_KIND_MISMATCH",
  "ENGINEERING_MEMORY_INVALID",
  "QUALITY_POLICY_INVALID",
  "MANIFEST_HASH_MISMATCH",
  "MANIFEST_VERSION_MISSING",
  "AMENDMENT_HASH_MISMATCH",
  "AMENDMENT_MISSING",
  "AMENDMENT_ROW_MISMATCH",
  "AMENDMENT_PARENT_MISMATCH",
  "AMENDMENT_MANIFEST_MISMATCH",
  "MANIFEST_DELTA_MISMATCH",
  "CHANGED_REF_PARENT_MISSING",
  "CHANGED_REF_CHILD_MISSING",
  "CHECKPOINT_NOT_OWNED",
  "CHECKPOINT_UNSAFE",
  "EVENT_HASH_MISMATCH",
  "EVENT_ROW_MISMATCH",
  "EVENT_RUN_MISSING",
  "EVENT_MANIFEST_MISMATCH",
  "RUN_TIMESTAMP_MISMATCH",
]);

export const LineageAuditIssueSchema = z
  .object({
    code: LineageAuditIssueCodeSchema,
    message: z.string().min(1).max(500),
  })
  .strict();

export const LineageAuditSchema = z
  .object({
    rootRunId: z.string().uuid(),
    valid: z.boolean(),
    issues: z.array(LineageAuditIssueSchema).max(100),
  })
  .strict();

export type ContentId = z.infer<typeof ContentIdSchema>;
export type VersionKind = z.infer<typeof VersionKindSchema>;
export type VersionRef = z.infer<typeof VersionRefSchema>;
export type RunManifestBody = z.infer<typeof RunManifestBodySchema>;
export type RunManifest = z.infer<typeof RunManifestSchema>;
export type RunAmendmentBody = z.infer<typeof RunAmendmentBodySchema>;
export type RunAmendment = z.infer<typeof RunAmendmentSchema>;
export type VersionEnvelope = z.infer<typeof VersionEnvelopeSchema>;
export type PersistedVersion = z.infer<typeof PersistedVersionSchema>;
export type Run = z.infer<typeof RunSchema>;
export type RunEventBody = z.infer<typeof RunEventBodySchema>;
export type RunEvent = z.infer<typeof RunEventSchema>;
export type LineageAuditIssueCode = z.infer<typeof LineageAuditIssueCodeSchema>;
export type LineageAuditIssue = z.infer<typeof LineageAuditIssueSchema>;
export type LineageAudit = z.infer<typeof LineageAuditSchema>;
