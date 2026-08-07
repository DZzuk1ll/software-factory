import { z } from "zod";
import {
  ContentIdSchema,
  RunEventSchema,
  VersionEnvelopeSchema,
  VersionKindSchema,
  type ContentId,
  type PersistedVersion,
  type RunEvent,
  type VersionKind,
  type VersionRef,
} from "./schema.js";
import type { LineageStore } from "./store.js";

const EngineeringMemoryKnowledgeSchema = z
  .object({
    domain: z.literal("engineering-integration"),
    status: z.literal("design-approved"),
    subject: z.string().min(1),
    decision: z.string().min(1),
  })
  .strict();

export const EngineeringMemoryBodySchema = EngineeringMemoryKnowledgeSchema.extend({
  confirmationEventId: ContentIdSchema,
}).strict();

const EngineeringMemoryConfirmationPayloadSchema = z
  .object({
    actor: z.literal("local-user"),
    confirmedAt: z.string().datetime(),
    memory: EngineeringMemoryKnowledgeSchema,
  })
  .strict();

const EngineeringMemoryEnvelopeSchema = z
  .object({
    id: ContentIdSchema.optional(),
    kind: z.literal("engineering-memory"),
    schemaVersion: z.literal(1),
    body: z.json(),
  })
  .strict();

export interface PersistedConfirmationRecord {
  readonly event: RunEvent;
  readonly runManifestId: ContentId;
}

export type PersistedConfirmationLookup = (eventId: ContentId) => PersistedConfirmationRecord | undefined;
export type EngineeringMemoryConfirmationRecord = PersistedConfirmationRecord;
export type EngineeringMemoryConfirmationLookup = PersistedConfirmationLookup;

const QualityPolicyKnowledgeSchema = z
  .object({
    domain: z.literal("quality-policy"),
    revision: z.literal(1),
    required: z.array(z.string().min(1)).min(1),
  })
  .strict();

export const QualityPolicyBodySchema = QualityPolicyKnowledgeSchema.extend({
  confirmationEventId: ContentIdSchema,
}).strict();

const QualityPolicyConfirmationPayloadSchema = z
  .object({
    actor: z.literal("local-user"),
    confirmedAt: z.string().datetime(),
    policy: QualityPolicyKnowledgeSchema,
  })
  .strict();

const QualityPolicyEnvelopeSchema = z
  .object({
    id: ContentIdSchema.optional(),
    kind: z.literal("quality-policy"),
    schemaVersion: z.literal(1),
    body: z.json(),
  })
  .strict();

const NonMemoryVersionKindSchema = z.enum([
  "project-config",
  "execution-contract",
  "workflow",
  "autonomy-policy",
]);

type NonMemoryVersionKind = z.infer<typeof NonMemoryVersionKindSchema>;

const VersionDomainSchemaRegistry: Record<NonMemoryVersionKind, ReadonlyMap<number, z.ZodType>> = {
  "project-config": new Map([
    [
      1,
      z
        .object({
          domain: z.literal("project-config"),
          revision: z.literal(1),
          settings: z.record(z.string(), z.json()).refine((settings) => Object.keys(settings).length > 0),
        })
        .strict(),
    ],
  ]),
  "execution-contract": new Map([
    [
      1,
      z
        .object({
          domain: z.literal("execution-contract"),
          revision: z.literal(1),
          command: z.string().min(1),
        })
        .strict(),
    ],
  ]),
  workflow: new Map([
    [
      1,
      z
        .object({ domain: z.literal("workflow"), revision: z.literal(1), steps: z.array(z.string().min(1)).min(1) })
        .strict(),
    ],
  ]),
  "autonomy-policy": new Map([
    [
      1,
      z
        .object({
          domain: z.literal("autonomy-policy"),
          revision: z.literal(1),
          level: z.enum(["ask", "allow", "deny"]),
        })
        .strict(),
    ],
  ]),
};

export class VersionService {
  readonly #current = new Map<VersionKind, VersionRef>();

  constructor(private readonly store: LineageStore) {}

  publishDraft(value: unknown): PersistedVersion {
    const draft = VersionEnvelopeSchema.parse(value);
    assertValidVersionDomain(this.store, draft);
    const version = this.store.appendVersion(draft);
    this.#current.set(version.kind, { kind: version.kind, id: version.id });
    return version;
  }

  current(kind: unknown): VersionRef | undefined {
    return this.#current.get(VersionKindSchema.parse(kind));
  }
}

export function assertValidVersionDomain(store: LineageStore, value: unknown): void {
  const version = VersionEnvelopeSchema.parse(value);
  if (version.kind === "engineering-memory") {
    assertConfirmedEngineeringMemoryEnvelope(store, version);
    return;
  }
  if (version.kind === "quality-policy") {
    assertConfirmedQualityPolicyEnvelope(store, version);
    return;
  }
  const kind = NonMemoryVersionKindSchema.parse(version.kind);
  const schema = VersionDomainSchemaRegistry[kind].get(version.schemaVersion);
  if (schema === undefined || !schema.safeParse(version.body).success) {
    throw new Error(`Invalid ${kind} domain content for schema version ${version.schemaVersion}.`);
  }
}

export function assertValidReplacementDomain(
  store: LineageStore,
  value: unknown,
  parentRunId: string,
  confirmedAt: string,
): void {
  const version = VersionEnvelopeSchema.parse(value);
  if (version.kind === "quality-policy") {
    assertAppliedQualityPolicyEnvelope(store, version, parentRunId, confirmedAt);
    return;
  }
  assertValidVersionDomain(store, version);
  const confirmationEventId = version.kind === "engineering-memory"
    ? EngineeringMemoryBodySchema.parse(version.body).confirmationEventId
    : undefined;
  if (confirmationEventId === undefined) return;
  const event = store.getEvent(confirmationEventId);
  if (event === undefined) throw new Error("Replacement confirmation event is missing.");
  if (event.runId !== parentRunId) throw new Error("Replacement confirmation must belong to the parent run.");
  if (Date.parse(event.createdAt) >= Date.parse(confirmedAt)) {
    throw new Error("Replacement confirmation must be persisted before application.");
  }
}

export function assertConfirmedQualityPolicy(store: LineageStore, value: unknown): void {
  void confirmedQualityPolicyBodyWithLookup(value, confirmationLookup(store));
}

export function assertConfirmedQualityPolicyEnvelope(store: LineageStore, value: unknown): void {
  assertConfirmedQualityPolicyEnvelopeWithLookup(value, confirmationLookup(store));
}

export function assertConfirmedQualityPolicyEnvelopeWithLookup(
  value: unknown,
  lookup: PersistedConfirmationLookup,
): void {
  void confirmedQualityPolicyEvent(value, lookup);
}

export function assertAppliedQualityPolicyEnvelope(
  store: LineageStore,
  value: unknown,
  parentRunId: string,
  confirmedAt: string,
): void {
  assertAppliedQualityPolicyEnvelopeWithLookup(value, confirmationLookup(store), parentRunId, confirmedAt);
}

export function assertAppliedQualityPolicyEnvelopeWithLookup(
  value: unknown,
  lookup: PersistedConfirmationLookup,
  parentRunId: string,
  confirmedAt: string,
): void {
  const event = confirmedQualityPolicyEvent(value, lookup);
  if (event.runId !== parentRunId) throw new Error("Quality-policy confirmation must belong to the parent run.");
  if (Date.parse(event.createdAt) >= Date.parse(confirmedAt)) {
    throw new Error("Quality-policy confirmation must be persisted before application.");
  }
}

function confirmedQualityPolicyEvent(value: unknown, lookup: PersistedConfirmationLookup): RunEvent {
  const version = QualityPolicyEnvelopeSchema.safeParse(value);
  if (!version.success) throw new Error("Quality policy requires schema version 1.");
  return confirmedQualityPolicyBodyWithLookup(version.data.body, lookup);
}

function confirmedQualityPolicyBodyWithLookup(value: unknown, lookup: PersistedConfirmationLookup): RunEvent {
  const result = QualityPolicyBodySchema.safeParse(value);
  if (!result.success) throw new Error("Quality policy requires a front-loaded local-user confirmation.");
  const { confirmationEventId, ...policy } = result.data;
  const record = lookup(confirmationEventId);
  if (record === undefined) {
    throw new Error("Quality policy requires a persisted local-user confirmation event.");
  }
  const event = RunEventSchema.parse(record.event);
  if (
    event.eventId !== confirmationEventId ||
    event.type !== "quality-policy-confirmed" ||
    event.manifestId !== record.runManifestId
  ) {
    throw new Error("Quality-policy confirmation event is not bound to its persisted run Manifest.");
  }
  const confirmation = QualityPolicyConfirmationPayloadSchema.safeParse(event.payload);
  if (
    !confirmation.success ||
    confirmation.data.confirmedAt !== event.createdAt ||
    confirmation.data.policy.domain !== policy.domain ||
    confirmation.data.policy.revision !== policy.revision ||
    confirmation.data.policy.required.length !== policy.required.length ||
    confirmation.data.policy.required.some((requirement, index) => requirement !== policy.required[index])
  ) {
    throw new Error("Quality policy confirmation does not match the confirmed policy.");
  }
  return event;
}

export function assertConfirmedEngineeringMemory(store: LineageStore, value: unknown): void {
  assertConfirmedEngineeringMemoryWithLookup(value, confirmationLookup(store));
}

export function assertConfirmedEngineeringMemoryEnvelope(store: LineageStore, value: unknown): void {
  assertConfirmedEngineeringMemoryEnvelopeWithLookup(value, confirmationLookup(store));
}

export function assertConfirmedEngineeringMemoryEnvelopeWithLookup(
  value: unknown,
  lookup: EngineeringMemoryConfirmationLookup,
): void {
  const version = EngineeringMemoryEnvelopeSchema.safeParse(value);
  if (!version.success) throw new Error("Engineering memory requires schema version 1.");
  assertConfirmedEngineeringMemoryWithLookup(version.data.body, lookup);
}

function confirmationLookup(store: LineageStore): PersistedConfirmationLookup {
  return (confirmationEventId) => {
    const event = store.getEvent(confirmationEventId);
    if (event === undefined) return undefined;
    const run = store.getRun(event.runId);
    store.getManifest(run.manifestId);
    return { event, runManifestId: run.manifestId };
  };
}

export function assertConfirmedEngineeringMemoryWithLookup(
  value: unknown,
  lookup: EngineeringMemoryConfirmationLookup,
): void {
  const result = EngineeringMemoryBodySchema.safeParse(value);
  if (!result.success) {
    throw new Error("Engineering memory must be structured, engineering-integration, and design-approved.");
  }
  const { confirmationEventId, ...knowledge } = result.data;
  const record = lookup(confirmationEventId);
  if (record === undefined) {
    throw new Error("Engineering memory requires a persisted human confirmation event.");
  }
  const event = RunEventSchema.parse(record.event);
  if (
    event.eventId !== confirmationEventId ||
    event.type !== "engineering-memory-confirmed" ||
    event.manifestId !== record.runManifestId
  ) {
    throw new Error("Engineering memory confirmation event is not bound to its persisted run Manifest.");
  }
  const confirmation = EngineeringMemoryConfirmationPayloadSchema.safeParse(event.payload);
  if (
    !confirmation.success ||
    confirmation.data.confirmedAt !== event.createdAt ||
    confirmation.data.memory.domain !== knowledge.domain ||
    confirmation.data.memory.status !== knowledge.status ||
    confirmation.data.memory.subject !== knowledge.subject ||
    confirmation.data.memory.decision !== knowledge.decision
  ) {
    throw new Error("Engineering memory confirmation does not match the approved knowledge.");
  }
}
