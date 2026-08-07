import {
  ConfigSnapshotBodySchema,
  type ConfigurationService,
  type InMemoryVersionRepository,
  RunManifestSchema,
  VersionRefSchema,
  canonicalContentId,
  canonicalJson,
  deepFreeze,
  type RunManifest,
  type VersionRef,
} from "../../config/src/index.js";
import { RunSchema, type Run } from "../../domain/src/index.js";
import { ExecutionContractVersionSchema, type ExecutionContractVersion } from "../../policy/src/index.js";
import { ContentIdSchema, EntityIdSchema, InstantSchema, MessageTypeSchema } from "../../shared/src/index.js";
import { z } from "zod";

export interface OperationSafetyPort {
  hasUnresolvedOperations(runId: string): boolean;
}

const BoundRunEventSchema = z
  .object({
    eventId: ContentIdSchema,
    runId: EntityIdSchema,
    manifestId: ContentIdSchema,
    sequence: z.number().int().positive(),
    type: MessageTypeSchema,
    occurredAt: InstantSchema,
    payload: z.json(),
  })
  .strict();
export type BoundRunEvent = z.infer<typeof BoundRunEventSchema>;

const CheckpointSchema = z
  .object({
    checkpointId: z.string().min(1),
    unresolvedSideEffect: z.boolean(),
    createdAt: InstantSchema,
  })
  .strict();
type Checkpoint = z.infer<typeof CheckpointSchema>;

const StartRunSchema = z
  .object({
    runId: EntityIdSchema,
    manifest: RunManifestSchema,
    contract: ExecutionContractVersionSchema,
    createdAt: InstantSchema,
  })
  .strict();

const ReplacementSchema = z
  .object({
    from: VersionRefSchema,
    to: VersionRefSchema,
  })
  .strict()
  .refine((replacement) => replacement.from.kind === replacement.to.kind, {
    message: "Replacement kind must be preserved.",
  })
  .refine((replacement) => replacement.from.id !== replacement.to.id, {
    message: "Replacement must change the content ID.",
  });

const CreateChildRunSchema = z
  .object({
    idempotencyKey: z.string().min(1),
    childRunId: EntityIdSchema,
    parentRunId: EntityIdSchema,
    checkpointId: z.string().min(1),
    replacements: z.array(ReplacementSchema).min(1),
    reason: z.string().trim().min(1),
    confirmation: z
      .object({ actor: z.literal("local-user"), confirmedAt: InstantSchema })
      .strict(),
  })
  .strict();
type CreateChildRun = z.infer<typeof CreateChildRunSchema>;

export const RunAmendmentSchema = z
  .object({
    amendmentId: ContentIdSchema,
    idempotencyKey: z.string().min(1),
    parentRunId: EntityIdSchema,
    childRunId: EntityIdSchema,
    parentManifestId: ContentIdSchema,
    childManifestId: ContentIdSchema,
    checkpointId: z.string().min(1),
    changedRefs: z.array(ReplacementSchema).min(1),
    reason: z.string().min(1),
    confirmedBy: z.literal("local-user"),
    confirmedAt: InstantSchema,
  })
  .strict();
export type RunAmendment = z.infer<typeof RunAmendmentSchema>;

export interface CreatedChildRun {
  readonly run: Run;
  readonly manifest: RunManifest;
  readonly amendment: RunAmendment;
}

interface StoredChildResult extends CreatedChildRun {
  readonly requestCanonical: string;
}

export class InMemoryLineageService {
  readonly #runs = new Map<string, Run>();
  readonly #events = new Map<string, BoundRunEvent[]>();
  readonly #eventsById = new Map<string, BoundRunEvent>();
  readonly #checkpoints = new Map<string, Map<string, Checkpoint>>();
  readonly #childrenByIdempotencyKey = new Map<string, StoredChildResult>();

  constructor(
    private readonly configuration: ConfigurationService,
    private readonly versions: InMemoryVersionRepository,
    private readonly operationSafety: OperationSafetyPort,
  ) {}

  startRun(value: unknown): Run {
    const input = StartRunSchema.parse(value);
    if (input.manifest.executionContract.id !== input.contract.id) {
      throw new Error("Run Manifest does not reference the approved execution contract.");
    }
    if (this.configuration.getManifest(input.manifest.manifestId) === undefined) {
      throw new Error("Run Manifest is not stored by the configuration service.");
    }
    if (this.#runs.has(input.runId)) throw new Error(`Run ${input.runId} already exists.`);
    const run = RunSchema.parse({
      id: input.runId,
      taskId: input.manifest.taskId,
      manifestId: input.manifest.manifestId,
      status: "created",
      version: 1,
      createdAt: input.createdAt,
      updatedAt: input.createdAt,
    });
    deepFreeze(run);
    this.#runs.set(run.id, run);
    return run;
  }

  getRun(runId: unknown): Run | undefined {
    return this.#runs.get(EntityIdSchema.parse(runId));
  }

  recordEvent(runIdValue: unknown, typeValue: unknown, payload: unknown, occurredAtValue: unknown): BoundRunEvent {
    const runId = EntityIdSchema.parse(runIdValue);
    const type = MessageTypeSchema.parse(typeValue);
    const occurredAt = InstantSchema.parse(occurredAtValue);
    const body = z.json().parse(payload);
    const run = this.#requireRun(runId);
    const events = this.#events.get(runId) ?? [];
    const eventBody = {
      runId,
      manifestId: run.manifestId,
      sequence: events.length + 1,
      type,
      occurredAt,
      payload: body,
    };
    const event = BoundRunEventSchema.parse({
      eventId: canonicalContentId("run-event", 1, eventBody),
      ...eventBody,
    });
    deepFreeze(event);
    events.push(event);
    this.#events.set(runId, events);
    this.#eventsById.set(event.eventId, event);
    return event;
  }

  getManifestForEvent(eventIdValue: unknown): RunManifest | undefined {
    const event = this.#eventsById.get(ContentIdSchema.parse(eventIdValue));
    return event === undefined ? undefined : this.configuration.getManifest(event.manifestId);
  }

  recordCheckpoint(runIdValue: unknown, value: unknown): Checkpoint {
    const runId = EntityIdSchema.parse(runIdValue);
    this.#requireRun(runId);
    const checkpoint = CheckpointSchema.parse(value);
    const checkpoints = this.#checkpoints.get(runId) ?? new Map<string, Checkpoint>();
    if (checkpoints.has(checkpoint.checkpointId)) {
      throw new Error(`Checkpoint ${checkpoint.checkpointId} already exists for run ${runId}.`);
    }
    checkpoints.set(checkpoint.checkpointId, checkpoint);
    this.#checkpoints.set(runId, checkpoints);
    this.recordEvent(
      runId,
      "run.checkpoint",
      { checkpointId: checkpoint.checkpointId, unresolvedSideEffect: checkpoint.unresolvedSideEffect },
      checkpoint.createdAt,
    );
    return checkpoint;
  }

  createChildRun(value: unknown): CreatedChildRun {
    const input = CreateChildRunSchema.parse(value);
    const requestCanonical = canonicalJson(input);
    const existing = this.#childrenByIdempotencyKey.get(input.idempotencyKey);
    if (existing !== undefined) {
      if (existing.requestCanonical !== requestCanonical) {
        throw new Error(`Idempotency key ${input.idempotencyKey} is already bound to another amendment intent.`);
      }
      return { run: existing.run, manifest: existing.manifest, amendment: existing.amendment };
    }

    const parent = this.#requireRun(input.parentRunId);
    const parentManifest = this.#requireManifest(parent.manifestId);
    const checkpoint = this.#checkpoints.get(parent.id)?.get(input.checkpointId);
    if (checkpoint === undefined) throw new Error(`Checkpoint ${input.checkpointId} is not owned by the parent run.`);
    if (checkpoint.unresolvedSideEffect || this.operationSafety.hasUnresolvedOperations(parent.id)) {
      throw new Error("Parent run has an unresolved operation and cannot create a child run.");
    }
    if (
      Date.parse(input.confirmation.confirmedAt) <= Date.parse(parent.createdAt) ||
      Date.parse(input.confirmation.confirmedAt) <= Date.parse(checkpoint.createdAt)
    ) {
      throw new Error("Child confirmation must be later than its parent run and checkpoint.");
    }

    const next = this.#replaceManifestRefs(parentManifest, input);
    const snapshot = this.configuration.createSnapshot({
      ...next,
      engineeringMemory: [],
      createdAt: input.confirmation.confirmedAt,
    });
    const manifest = this.configuration.createManifest({
      projectId: parentManifest.projectId,
      taskId: parentManifest.taskId,
      configSnapshotId: snapshot.snapshotId,
      sourceCommitOid: parentManifest.sourceCommitOid,
      createdAt: input.confirmation.confirmedAt,
    });
    const run = RunSchema.parse({
      id: input.childRunId,
      taskId: parent.taskId,
      manifestId: manifest.manifestId,
      parentRunId: parent.id,
      status: "created",
      version: 1,
      createdAt: input.confirmation.confirmedAt,
      updatedAt: input.confirmation.confirmedAt,
    });
    const amendmentBody = {
      idempotencyKey: input.idempotencyKey,
      parentRunId: parent.id,
      childRunId: run.id,
      parentManifestId: parent.manifestId,
      childManifestId: manifest.manifestId,
      checkpointId: input.checkpointId,
      changedRefs: input.replacements,
      reason: input.reason,
      confirmedBy: input.confirmation.actor,
      confirmedAt: input.confirmation.confirmedAt,
    };
    const amendment = RunAmendmentSchema.parse({
      amendmentId: canonicalContentId("run-amendment", 1, amendmentBody),
      ...amendmentBody,
    });
    deepFreeze(run);
    deepFreeze(amendment);
    this.#runs.set(run.id, run);
    this.#childrenByIdempotencyKey.set(input.idempotencyKey, {
      requestCanonical,
      run,
      manifest,
      amendment,
    });
    return { run, manifest, amendment };
  }

  #replaceManifestRefs(parent: RunManifest, input: CreateChildRun): z.infer<typeof ConfigSnapshotBodySchema> {
    let next = ConfigSnapshotBodySchema.parse({
      projectConfig: parent.projectConfig,
      executionContract: parent.executionContract,
      workflow: parent.workflow,
      autonomyPolicy: parent.autonomyPolicy,
      qualityPolicy: parent.qualityPolicy,
      engineeringMemory: [],
      createdAt: input.confirmation.confirmedAt,
    });
    const changedKinds = new Set<string>();
    for (const replacement of input.replacements) {
      if (changedKinds.has(replacement.from.kind)) throw new Error("Each Manifest slot may only change once.");
      const target = this.versions.get(replacement.to.id);
      if (target === undefined) throw new Error(`Replacement target ${replacement.to.id} is missing.`);
      if (target.kind !== replacement.to.kind) throw new Error("Replacement target kind does not match its reference.");
      switch (replacement.from.kind) {
        case "project-config":
          assertCurrent(next.projectConfig, replacement.from);
          next = { ...next, projectConfig: projectConfigRef(replacement.to) };
          break;
        case "execution-contract":
          assertCurrent(next.executionContract, replacement.from);
          ExecutionContractVersionSchema.parse(target);
          next = { ...next, executionContract: executionContractRef(replacement.to) };
          break;
        case "workflow":
          assertCurrent(next.workflow, replacement.from);
          next = { ...next, workflow: workflowRef(replacement.to) };
          break;
        case "autonomy-policy":
          assertCurrent(next.autonomyPolicy, replacement.from);
          next = { ...next, autonomyPolicy: autonomyPolicyRef(replacement.to) };
          break;
        case "quality-policy": {
          assertCurrent(next.qualityPolicy, replacement.from);
          const parentContract = this.#requireApprovedContract(parent.executionContract.id);
          if (!parentContract.body.qualityPolicyChanges.includes(replacement.to.id)) {
            throw new Error("Quality-policy replacement was not front-loaded in the parent contract.");
          }
          next = { ...next, qualityPolicy: qualityPolicyRef(replacement.to) };
          break;
        }
      }
      changedKinds.add(replacement.from.kind);
    }
    return next;
  }

  #requireApprovedContract(id: string): ExecutionContractVersion {
    const version = this.versions.get(ContentIdSchema.parse(id));
    if (version === undefined) throw new Error(`Execution contract ${id} is missing.`);
    return ExecutionContractVersionSchema.parse(version);
  }

  #requireRun(id: string): Run {
    const run = this.#runs.get(id);
    if (run === undefined) throw new Error(`Run ${id} is missing.`);
    return run;
  }

  #requireManifest(id: string): RunManifest {
    const manifest = this.configuration.getManifest(ContentIdSchema.parse(id));
    if (manifest === undefined) throw new Error(`Run Manifest ${id} is missing.`);
    return manifest;
  }
}

function assertCurrent(current: VersionRef, source: VersionRef): void {
  if (current.kind !== source.kind || current.id !== source.id) {
    throw new Error("Replacement source does not match the parent Manifest.");
  }
}

const projectConfigRef = (value: unknown) =>
  VersionRefSchema.extend({ kind: z.literal("project-config") }).strict().parse(value);
const executionContractRef = (value: unknown) =>
  VersionRefSchema.extend({ kind: z.literal("execution-contract") }).strict().parse(value);
const workflowRef = (value: unknown) =>
  VersionRefSchema.extend({ kind: z.literal("workflow") }).strict().parse(value);
const autonomyPolicyRef = (value: unknown) =>
  VersionRefSchema.extend({ kind: z.literal("autonomy-policy") }).strict().parse(value);
const qualityPolicyRef = (value: unknown) =>
  VersionRefSchema.extend({ kind: z.literal("quality-policy") }).strict().parse(value);
