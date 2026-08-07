import { randomUUID } from "node:crypto";
import { canonicalJson } from "../../../packages/prototype-kit/src/index.js";
import { z } from "zod";
import { amendmentId, manifestId, readAmendment, readManifest } from "./content-id.js";
import {
  RunManifestBodySchema,
  VersionRefSchema,
  type RunAmendment,
  type RunEvent,
  type RunManifest,
  type VersionRef,
} from "./schema.js";
import type { LineageStore, StoredRun } from "./store.js";
import { assertValidReplacementDomain } from "./version-service.js";

export interface VersionRefReplacement {
  readonly from: VersionRef;
  readonly to: VersionRef;
}

export interface CreateChildRunInput {
  readonly idempotencyKey: string;
  readonly parentRunId: string;
  readonly checkpointId: string;
  readonly replacements: readonly VersionRefReplacement[];
  readonly reason: string;
  readonly confirmation: {
    readonly actor: "local-user";
    readonly confirmedAt: string;
  };
}

export interface CreatedChildRun {
  readonly run: StoredRun;
  readonly manifest: RunManifest;
  readonly amendment: RunAmendment;
}

export const CheckpointPayloadSchema = z
  .object({
    checkpointId: z.string().min(1),
    unresolvedSideEffect: z.boolean(),
  })
  .strict();

const CheckpointIdentityPayloadSchema = z
  .object({ checkpointId: z.string().min(1) })
  .passthrough();

export function checkpointCandidates(
  events: readonly RunEvent[],
  parentRunId: string,
  checkpointId: string,
): readonly RunEvent[] {
  return events
    .filter((event) => event.runId === parentRunId && event.type === "checkpoint")
    .filter((event) => {
      const payload = CheckpointIdentityPayloadSchema.safeParse(event.payload);
      return payload.success && payload.data.checkpointId === checkpointId;
    });
}

export const CreateChildRunInputSchema = z
  .object({
    idempotencyKey: z.string().min(1),
    parentRunId: z.string().uuid(),
    checkpointId: z.string().min(1),
    replacements: z
      .array(z.object({ from: VersionRefSchema, to: VersionRefSchema }).strict())
      .min(1),
    reason: z.string().min(1),
    confirmation: z
      .object({ actor: z.literal("local-user"), confirmedAt: z.string().datetime() })
      .strict(),
  })
  .strict();

const scalarManifestFields = {
  "project-config": "projectConfig",
  "execution-contract": "executionContract",
  workflow: "workflow",
  "autonomy-policy": "autonomyPolicy",
  "quality-policy": "qualityPolicy",
} as const;

export class RunService {
  constructor(private readonly store: LineageStore) {}

  createChildRun(value: CreateChildRunInput): CreatedChildRun {
    const input = CreateChildRunInputSchema.parse(value);
    const parent = this.store.getRun(input.parentRunId);
    const checkpoint = this.#requireSafeCheckpoint(parent.runId, input.checkpointId);
    if (
      Date.parse(input.confirmation.confirmedAt) <= Date.parse(parent.createdAt) ||
      Date.parse(input.confirmation.confirmedAt) <= Date.parse(checkpoint.createdAt)
    ) {
      throw new Error("Child confirmation chronology must be strictly later than its parent and checkpoint.");
    }
    const parentManifest = this.store.getManifest(parent.manifestId);
    const childManifest = this.#buildChildManifest(
      parentManifest,
      input.replacements,
      parent.runId,
      input.confirmation.confirmedAt,
    );
    const existing = this.store.getChildRunByIdempotencyKey(input.idempotencyKey);
    const childRunId = existing?.run.runId ?? randomUUID();
    const run = {
      runId: childRunId,
      projectId: parent.projectId,
      manifestId: childManifest.manifestId,
      parentRunId: parent.runId,
      createdAt: input.confirmation.confirmedAt,
    };
    const amendmentBody = {
      idempotencyKey: input.idempotencyKey,
      parentRunId: parent.runId,
      childRunId,
      parentManifestId: parent.manifestId,
      childManifestId: childManifest.manifestId,
      checkpointId: input.checkpointId,
      changedRefs: input.replacements,
      reason: input.reason,
      confirmedBy: input.confirmation.actor,
      confirmedAt: input.confirmation.confirmedAt,
    };
    const amendment = readAmendment({ amendmentId: amendmentId(amendmentBody), ...amendmentBody });

    if (existing !== undefined) {
      const storedManifest = this.store.getManifest(existing.run.manifestId);
      if (
        canonicalJson(existing.run) !== canonicalJson(run) ||
        canonicalJson(existing.amendment) !== canonicalJson(amendment) ||
        canonicalJson(storedManifest) !== canonicalJson(childManifest)
      ) {
        throw new Error(`Idempotency key ${input.idempotencyKey} is already associated with another child run.`);
      }
      return { ...existing, manifest: storedManifest };
    }

    const created = this.store.createChildRun({ manifest: childManifest, run, amendment: amendmentBody });
    return { ...created, manifest: childManifest };
  }

  #requireSafeCheckpoint(parentRunId: string, checkpointId: string): RunEvent {
    const checkpoints = checkpointCandidates(this.store.getRunGraph(parentRunId).events, parentRunId, checkpointId);
    if (checkpoints.length !== 1) {
      throw new Error(`Checkpoint ${checkpointId} is not a persisted checkpoint for parent run ${parentRunId}.`);
    }
    const checkpoint = checkpoints[0];
    if (checkpoint === undefined) {
      throw new Error(`Checkpoint ${checkpointId} is not a valid checkpoint for parent run ${parentRunId}.`);
    }
    const payload = CheckpointPayloadSchema.safeParse(checkpoint.payload);
    if (!payload.success) throw new Error(`Checkpoint ${checkpointId} has an invalid safety payload.`);
    if (payload.data.unresolvedSideEffect) {
      throw new Error(`Checkpoint ${checkpointId} has an unresolved side effect.`);
    }
    return checkpoint;
  }

  #buildChildManifest(
    parent: RunManifest,
    replacements: readonly VersionRefReplacement[],
    parentRunId: string,
    createdAt: string,
  ): RunManifest {
    const { manifestId: ignoredManifestId, ...parentBody } = parent;
    void ignoredManifestId;
    const body = RunManifestBodySchema.parse({ ...parentBody, createdAt });
    const next = { ...body, engineeringMemory: [...body.engineeringMemory] };
    const changedSlots = new Set<string>();

    for (const replacement of replacements) {
      if (replacement.from.kind !== replacement.to.kind) {
        throw new Error("A replacement must preserve the version reference kind.");
      }
      if (replacement.from.id === replacement.to.id) throw new Error("A replacement must change its version ID.");
      const target = this.store.getVersion(replacement.to.id);
      const { id: ignoredTargetId, ...targetEnvelope } = target;
      void ignoredTargetId;
      assertValidReplacementDomain(this.store, targetEnvelope, parentRunId, createdAt);
      if (target.kind !== replacement.to.kind) {
        throw new Error(`Replacement target ${replacement.to.id} has the wrong version kind.`);
      }

      if (replacement.from.kind === "engineering-memory") {
        const matches = next.engineeringMemory
          .map((reference, index) => ({ reference, index }))
          .filter(({ reference }) => sameRef(reference, replacement.from));
        if (matches.length !== 1) throw new Error("Engineering-memory replacement source is not unique in the parent manifest.");
        const match = matches[0];
        if (match === undefined) throw new Error("Engineering-memory replacement source is missing.");
        const slot = `engineeringMemory:${match.index}`;
        if (changedSlots.has(slot)) throw new Error("A manifest slot may only be replaced once.");
        next.engineeringMemory[match.index] = replacement.to;
        changedSlots.add(slot);
        continue;
      }

      const field = scalarManifestFields[replacement.from.kind];
      if (!sameRef(next[field], replacement.from)) {
        throw new Error(`Replacement source does not match parent manifest field ${field}.`);
      }
      if (changedSlots.has(field)) throw new Error("A manifest slot may only be replaced once.");
      next[field] = replacement.to;
      changedSlots.add(field);
    }

    return readManifest({ manifestId: manifestId(next), ...next });
  }
}

function sameRef(left: VersionRef, right: VersionRef): boolean {
  return left.kind === right.kind && left.id === right.id;
}
