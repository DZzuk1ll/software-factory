import { DatabaseSync } from "node:sqlite";
import { canonicalJson } from "../../../packages/prototype-kit/src/index.js";
import { z } from "zod";
import { readAmendment, readEvent, readManifest, readVersion } from "./content-id.js";
import { assertExactManifestDelta } from "./manifest-delta.js";
import { checkpointCandidates, CheckpointPayloadSchema } from "./run-service.js";
import {
  ContentIdSchema,
  LineageAuditSchema,
  RunAmendmentBodySchema,
  RunEventBodySchema,
  RunManifestBodySchema,
  VersionKindSchema,
  type LineageAudit,
  type LineageAuditIssue,
  type LineageAuditIssueCode,
  type PersistedVersion,
  type RunAmendment,
  type RunEvent,
  type RunManifest,
  type VersionKind,
  type VersionRef,
} from "./schema.js";
import {
  assertAppliedQualityPolicyEnvelopeWithLookup,
  assertConfirmedEngineeringMemoryEnvelopeWithLookup,
  type PersistedConfirmationLookup,
} from "./version-service.js";

const TimestampSchema = z.string().datetime();
const VersionRowSchema = z
  .object({
    version_id: ContentIdSchema,
    kind: VersionKindSchema,
    schema_version: z.number().int().positive(),
    canonical_body: z.string(),
    created_at: TimestampSchema,
  })
  .strict();
const ManifestRowSchema = z
  .object({ manifest_id: ContentIdSchema, canonical_body: z.string(), created_at: TimestampSchema })
  .strict();
const RunRowSchema = z
  .object({
    run_id: z.string().uuid(),
    project_id: z.string().min(1),
    manifest_id: ContentIdSchema,
    parent_run_id: z.string().uuid().nullable(),
    created_at: TimestampSchema,
  })
  .strict();
const AmendmentRowSchema = z
  .object({
    amendment_id: ContentIdSchema,
    idempotency_key: z.string().min(1),
    parent_run_id: z.string().uuid(),
    child_run_id: z.string().uuid(),
    canonical_body: z.string(),
    created_at: TimestampSchema,
  })
  .strict();
const EventRowSchema = z
  .object({
    event_id: ContentIdSchema,
    run_id: z.string().uuid(),
    manifest_id: ContentIdSchema,
    sequence: z.number().int().positive(),
    canonical_body: z.string(),
    created_at: TimestampSchema,
  })
  .strict();

interface AuditSnapshot {
  readonly versions: readonly z.infer<typeof VersionRowSchema>[];
  readonly manifests: readonly z.infer<typeof ManifestRowSchema>[];
  readonly runs: readonly z.infer<typeof RunRowSchema>[];
  readonly amendments: readonly z.infer<typeof AmendmentRowSchema>[];
  readonly events: readonly z.infer<typeof EventRowSchema>[];
}

type ParsedBody = { readonly success: true; readonly value: unknown } | { readonly success: false };
type DecodedEvent = { readonly row: AuditSnapshot["events"][number]; readonly value: RunEvent };
type DecodedAmendment = {
  readonly row: AuditSnapshot["amendments"][number];
  readonly value: RunAmendment;
  readonly hashValid: boolean;
};

export function auditRunGraph(databasePath: string, rootRunId: string): LineageAudit {
  const root = LineageAuditSchema.shape.rootRunId.parse(rootRunId);
  const issues: LineageAuditIssue[] = [];
  const issueKeys = new Set<string>();
  const addIssue = (code: LineageAuditIssueCode, message: string): void => {
    const boundedMessage = message.slice(0, 500);
    const key = `${code}:${boundedMessage}`;
    if (issues.length < 100 && !issueKeys.has(key)) {
      issues.push({ code, message: boundedMessage });
      issueKeys.add(key);
    }
  };

  let snapshot: AuditSnapshot;
  try {
    snapshot = readSnapshot(databasePath);
  } catch (error) {
    addIssue("AUDIT_DATA_INVALID", error instanceof Error ? error.message : "The audit snapshot is invalid.");
    return LineageAuditSchema.parse({ rootRunId: root, valid: false, issues });
  }

  const runsById = new Map(snapshot.runs.map((run) => [run.run_id, run]));
  if (!runsById.has(root)) {
    addIssue("ROOT_RUN_MISSING", `Root run ${root} does not exist.`);
    return LineageAuditSchema.parse({ rootRunId: root, valid: false, issues });
  }

  const graphRunIds = descendantRunIds(snapshot, root);
  detectCycles(snapshot, graphRunIds, addIssue);
  const boundaryRunIds = new Set(graphRunIds);
  const incomingParentRunId = runsById.get(root)?.parent_run_id;
  if (incomingParentRunId !== null && incomingParentRunId !== undefined) boundaryRunIds.add(incomingParentRunId);

  const manifestRows = new Map(snapshot.manifests.map((row) => [row.manifest_id, row]));
  const manifests = new Map<string, RunManifest>();
  for (const manifestId of new Set(
    snapshot.runs.filter((run) => boundaryRunIds.has(run.run_id)).map((run) => run.manifest_id),
  )) {
    const row = manifestRows.get(manifestId);
    if (row === undefined) {
      addIssue("RUN_MANIFEST_MISSING", `Graph manifest ${manifestId} does not exist.`);
      continue;
    }
    try {
      manifests.set(manifestId, decodeManifestRow(row));
    } catch {
      addIssue("MANIFEST_HASH_MISMATCH", `Manifest ${manifestId} does not match its content ID.`);
    }
  }

  const confirmationLookup = createConfirmationLookup(snapshot);
  const versions = verifyVersions(snapshot, manifests, confirmationLookup, addIssue);
  const events = decodeEvents(snapshot, boundaryRunIds, addIssue);
  const amendments = decodeAmendments(snapshot, graphRunIds, addIssue);
  verifyRunsAndEvents(snapshot, graphRunIds, runsById, manifests, events, addIssue);
  verifyAmendments(
    snapshot,
    graphRunIds,
    runsById,
    manifests,
    versions,
    confirmationLookup,
    events,
    amendments,
    addIssue,
  );

  return LineageAuditSchema.parse({ rootRunId: root, valid: issues.length === 0, issues });
}

function readSnapshot(databasePath: string): AuditSnapshot {
  const database = new DatabaseSync(databasePath, { readOnly: true });
  try {
    database.exec("BEGIN");
    try {
      const snapshot = {
        versions: database
          .prepare(
            "SELECT version_id, kind, schema_version, canonical_body, created_at FROM versions ORDER BY version_id",
          )
          .all()
          .map((row) => VersionRowSchema.parse(row)),
        manifests: database
          .prepare("SELECT manifest_id, canonical_body, created_at FROM manifests ORDER BY manifest_id")
          .all()
          .map((row) => ManifestRowSchema.parse(row)),
        runs: database
          .prepare(
            "SELECT run_id, project_id, manifest_id, parent_run_id, created_at FROM runs ORDER BY created_at, run_id",
          )
          .all()
          .map((row) => RunRowSchema.parse(row)),
        amendments: database
          .prepare(
            `SELECT amendment_id, idempotency_key, parent_run_id, child_run_id, canonical_body, created_at
             FROM run_amendments ORDER BY created_at, amendment_id`,
          )
          .all()
          .map((row) => AmendmentRowSchema.parse(row)),
        events: database
          .prepare(
            `SELECT event_id, run_id, manifest_id, sequence, canonical_body, created_at
             FROM run_events ORDER BY run_id, sequence`,
          )
          .all()
          .map((row) => EventRowSchema.parse(row)),
      };
      database.exec("COMMIT");
      return snapshot;
    } catch (error) {
      database.exec("ROLLBACK");
      throw error;
    }
  } finally {
    database.close();
  }
}

function descendantRunIds(snapshot: AuditSnapshot, rootRunId: string): Set<string> {
  const runIds = new Set<string>([rootRunId]);
  let changed = true;
  while (changed) {
    changed = false;
    for (const run of snapshot.runs) {
      if (run.parent_run_id !== null && runIds.has(run.parent_run_id) && !runIds.has(run.run_id)) {
        runIds.add(run.run_id);
        changed = true;
      }
    }
  }
  return runIds;
}

function detectCycles(
  snapshot: AuditSnapshot,
  graphRunIds: ReadonlySet<string>,
  addIssue: (code: LineageAuditIssueCode, message: string) => void,
): void {
  for (const start of graphRunIds) {
    const path = new Set<string>();
    let current = snapshot.runs.find((run) => run.run_id === start);
    while (current !== undefined && graphRunIds.has(current.run_id)) {
      if (path.has(current.run_id)) {
        addIssue("RUN_GRAPH_CYCLE", `Run graph rooted at ${start} contains a cycle.`);
        return;
      }
      path.add(current.run_id);
      current = current.parent_run_id === null
        ? undefined
        : snapshot.runs.find((run) => run.run_id === current?.parent_run_id);
    }
  }
}

function verifyVersions(
  snapshot: AuditSnapshot,
  manifests: ReadonlyMap<string, RunManifest>,
  confirmationLookup: PersistedConfirmationLookup,
  addIssue: (code: LineageAuditIssueCode, message: string) => void,
): ReadonlyMap<string, PersistedVersion> {
  const rows = new Map(snapshot.versions.map((row) => [row.version_id, row]));
  const versions = new Map<string, PersistedVersion>();
  const required = new Map<string, VersionKind>();
  for (const manifest of manifests.values()) {
    for (const [reference, expectedKind] of manifestReferences(manifest)) {
      required.set(reference.id, expectedKind);
      if (reference.kind !== expectedKind) {
        addIssue("VERSION_KIND_MISMATCH", `Manifest ${manifest.manifestId} has ${reference.kind} in ${expectedKind}.`);
      }
    }
  }
  for (const [versionId, expectedKind] of required) {
    const row = rows.get(versionId);
    if (row === undefined) {
      addIssue("MANIFEST_VERSION_MISSING", `Manifest reference ${versionId} does not exist.`);
      continue;
    }
    const body = parseCanonicalBody(row.canonical_body);
    if (!body.success) {
      addIssue("VERSION_HASH_MISMATCH", `Version ${versionId} has invalid canonical content.`);
      continue;
    }
    const version = { id: row.version_id, kind: row.kind, schemaVersion: row.schema_version, body: body.value };
    try {
      versions.set(versionId, readVersion(version));
    } catch {
      addIssue("VERSION_HASH_MISMATCH", `Version ${versionId} does not match its content ID.`);
    }
    if (row.kind !== expectedKind) {
      addIssue("VERSION_KIND_MISMATCH", `Version ${versionId} has kind ${row.kind}, expected ${expectedKind}.`);
    }
    if (expectedKind === "engineering-memory") {
      try {
        assertConfirmedEngineeringMemoryEnvelopeWithLookup(version, confirmationLookup);
      } catch {
        addIssue("ENGINEERING_MEMORY_INVALID", `Engineering memory ${versionId} has no valid persisted confirmation.`);
      }
    }
  }
  return versions;
}

function verifyRunsAndEvents(
  snapshot: AuditSnapshot,
  graphRunIds: ReadonlySet<string>,
  runsById: ReadonlyMap<string, AuditSnapshot["runs"][number]>,
  manifests: ReadonlyMap<string, RunManifest>,
  events: readonly DecodedEvent[],
  addIssue: (code: LineageAuditIssueCode, message: string) => void,
): void {
  for (const run of snapshot.runs.filter((candidate) => graphRunIds.has(candidate.run_id))) {
    const manifest = manifests.get(run.manifest_id);
    if (manifest !== undefined && manifest.projectId !== run.project_id) {
      addIssue("RUN_PROJECT_MISMATCH", `Run ${run.run_id} project does not match manifest ${run.manifest_id}.`);
    }
    if (run.parent_run_id !== null && !runsById.has(run.parent_run_id)) {
      addIssue("RUN_PARENT_MISSING", `Run ${run.run_id} has missing parent ${run.parent_run_id}.`);
    }
  }
  for (const event of events) {
    if (!graphRunIds.has(event.row.run_id) && !graphRunIds.has(event.value.runId)) continue;
    const run = runsById.get(event.value.runId);
    if (run === undefined || !graphRunIds.has(run.run_id)) {
      addIssue("EVENT_RUN_MISSING", `Event ${event.value.eventId} has no graph run ${event.value.runId}.`);
    } else if (event.row.manifest_id !== run.manifest_id || event.value.manifestId !== run.manifest_id) {
      addIssue("EVENT_MANIFEST_MISMATCH", `Event ${event.value.eventId} is not bound to run ${run.run_id}'s manifest.`);
    }
  }
}

function verifyAmendments(
  snapshot: AuditSnapshot,
  graphRunIds: ReadonlySet<string>,
  runsById: ReadonlyMap<string, AuditSnapshot["runs"][number]>,
  manifests: ReadonlyMap<string, RunManifest>,
  versions: ReadonlyMap<string, PersistedVersion>,
  confirmationLookup: PersistedConfirmationLookup,
  events: readonly DecodedEvent[],
  amendments: readonly DecodedAmendment[],
  addIssue: (code: LineageAuditIssueCode, message: string) => void,
): void {
  for (const run of snapshot.runs) {
    if (!graphRunIds.has(run.run_id) || run.parent_run_id === null) continue;
    const matches = amendments.filter(
      ({ row, value, hashValid }) =>
        hashValid &&
        row.child_run_id === run.run_id &&
        row.parent_run_id === run.parent_run_id &&
        value.childRunId === run.run_id &&
        value.parentRunId === run.parent_run_id,
    );
    if (matches.length !== 1) {
      addIssue("AMENDMENT_MISSING", `Run ${run.run_id} does not have exactly one matching amendment.`);
    }
  }

  for (const amendment of amendments) {
    const parent = runsById.get(amendment.value.parentRunId);
    const child = runsById.get(amendment.value.childRunId);
    const childManifest = manifests.get(amendment.value.childManifestId);
    if (
      parent === undefined ||
      child === undefined ||
      child.parent_run_id !== amendment.value.parentRunId ||
      amendment.row.parent_run_id !== child.parent_run_id
    ) {
      addIssue("AMENDMENT_PARENT_MISMATCH", `Amendment ${amendment.value.amendmentId} has the wrong parent edge.`);
    }
    if (
      parent === undefined ||
      child === undefined ||
      parent.manifest_id !== amendment.value.parentManifestId ||
      child.manifest_id !== amendment.value.childManifestId
    ) {
      addIssue("AMENDMENT_MANIFEST_MISMATCH", `Amendment ${amendment.value.amendmentId} has the wrong manifests.`);
    }
    if (
      child !== undefined &&
      (child.created_at !== amendment.value.confirmedAt ||
        (childManifest !== undefined && child.created_at !== childManifest.createdAt))
    ) {
      addIssue("RUN_TIMESTAMP_MISMATCH", `Run ${child.run_id} timestamp does not match its amendment and manifest.`);
    }

    const parentManifest = manifests.get(amendment.value.parentManifestId);
    if (parentManifest !== undefined && childManifest !== undefined) {
      try {
        assertExactManifestDelta(parentManifest, childManifest, amendment.value.changedRefs);
      } catch {
        addIssue(
          "MANIFEST_DELTA_MISMATCH",
          `Amendment ${amendment.value.amendmentId} does not equal the complete Manifest delta.`,
        );
      }
    }
    for (const change of amendment.value.changedRefs) {
      if (parentManifest === undefined || !manifestContains(parentManifest, change.from)) {
        addIssue("CHANGED_REF_PARENT_MISSING", `Amendment ${amendment.value.amendmentId} source is absent.`);
      }
      if (childManifest === undefined || !manifestContains(childManifest, change.to)) {
        addIssue("CHANGED_REF_CHILD_MISSING", `Amendment ${amendment.value.amendmentId} target is absent.`);
      }
      if (change.to.kind === "quality-policy") {
        try {
          const target = versions.get(change.to.id);
          if (target === undefined) throw new Error(`Missing quality-policy target ${change.to.id}.`);
          assertAppliedQualityPolicyEnvelopeWithLookup(
            target,
            confirmationLookup,
            amendment.value.parentRunId,
            amendment.value.confirmedAt,
          );
        } catch {
          addIssue(
            "QUALITY_POLICY_INVALID",
            `Quality policy ${change.to.id} has no valid parent-owned front-loaded confirmation.`,
          );
        }
      }
    }

    const checkpoints = checkpointCandidates(
      events.map(({ value }) => value),
      amendment.value.parentRunId,
      amendment.value.checkpointId,
    );
    if (checkpoints.length !== 1) {
      addIssue("CHECKPOINT_NOT_OWNED", `Checkpoint ${amendment.value.checkpointId} is not uniquely parent-owned.`);
    } else {
      const checkpoint = checkpoints[0];
      if (checkpoint !== undefined) {
        const payload = CheckpointPayloadSchema.safeParse(checkpoint.payload);
        if (!payload.success) {
          addIssue("CHECKPOINT_NOT_OWNED", `Checkpoint ${amendment.value.checkpointId} has an invalid safety payload.`);
        } else if (payload.data.unresolvedSideEffect) {
          addIssue("CHECKPOINT_UNSAFE", `Checkpoint ${amendment.value.checkpointId} has an unresolved side effect.`);
        }
        if (
          payload.success &&
          parent !== undefined &&
          (Date.parse(amendment.value.confirmedAt) <= Date.parse(parent.created_at) ||
            Date.parse(amendment.value.confirmedAt) <= Date.parse(checkpoint.createdAt))
        ) {
          addIssue(
            "RUN_TIMESTAMP_MISMATCH",
            `Run ${amendment.value.childRunId} confirmation is not later than its parent and checkpoint.`,
          );
        }
      }
    }
  }
}

function decodeEvents(
  snapshot: AuditSnapshot,
  graphRunIds: ReadonlySet<string>,
  addIssue: (code: LineageAuditIssueCode, message: string) => void,
): DecodedEvent[] {
  const events: DecodedEvent[] = [];
  for (const row of snapshot.events) {
    const body = parseCanonicalBody(row.canonical_body);
    const parsed = body.success ? RunEventBodySchema.safeParse(body.value) : undefined;
    if (parsed === undefined || !parsed.success) {
      if (graphRunIds.has(row.run_id)) {
        addIssue("EVENT_HASH_MISMATCH", `Event ${row.event_id} has invalid canonical content.`);
      }
      continue;
    }
    const event = { eventId: row.event_id, ...parsed.data };
    if (!graphRunIds.has(row.run_id) && !graphRunIds.has(event.runId)) continue;
    events.push({ row, value: event });
    try {
      readEvent(event);
    } catch {
      addIssue("EVENT_HASH_MISMATCH", `Event ${row.event_id} does not match its content ID.`);
    }
    if (
      event.runId !== row.run_id ||
      event.manifestId !== row.manifest_id ||
      event.sequence !== row.sequence ||
      event.createdAt !== row.created_at
    ) {
      addIssue("EVENT_ROW_MISMATCH", `Event ${row.event_id} columns disagree with its body.`);
    }
  }
  return events;
}

function decodeAmendments(
  snapshot: AuditSnapshot,
  graphRunIds: ReadonlySet<string>,
  addIssue: (code: LineageAuditIssueCode, message: string) => void,
): DecodedAmendment[] {
  const amendments: DecodedAmendment[] = [];
  for (const row of snapshot.amendments) {
    const body = parseCanonicalBody(row.canonical_body);
    const parsed = body.success ? RunAmendmentBodySchema.safeParse(body.value) : undefined;
    if (parsed === undefined || !parsed.success) {
      if (graphRunIds.has(row.parent_run_id) || graphRunIds.has(row.child_run_id)) {
        addIssue("AMENDMENT_HASH_MISMATCH", `Amendment ${row.amendment_id} has invalid canonical content.`);
      }
      continue;
    }
    const amendment = { amendmentId: row.amendment_id, ...parsed.data };
    if (
      !graphRunIds.has(row.parent_run_id) &&
      !graphRunIds.has(row.child_run_id) &&
      !graphRunIds.has(amendment.parentRunId) &&
      !graphRunIds.has(amendment.childRunId)
    ) {
      continue;
    }
    let hashValid = true;
    try {
      readAmendment(amendment);
    } catch {
      hashValid = false;
      addIssue("AMENDMENT_HASH_MISMATCH", `Amendment ${row.amendment_id} does not match its content ID.`);
    }
    amendments.push({ row, value: amendment, hashValid });
    if (
      amendment.idempotencyKey !== row.idempotency_key ||
      amendment.parentRunId !== row.parent_run_id ||
      amendment.childRunId !== row.child_run_id ||
      amendment.confirmedAt !== row.created_at
    ) {
      addIssue("AMENDMENT_ROW_MISMATCH", `Amendment ${row.amendment_id} columns disagree with its body.`);
    }
  }
  return amendments;
}

function parseCanonicalBody(text: string): ParsedBody {
  try {
    const value: unknown = JSON.parse(text);
    return canonicalJson(value) === text ? { success: true, value } : { success: false };
  } catch {
    return { success: false };
  }
}

function decodeManifestRow(row: AuditSnapshot["manifests"][number]): RunManifest {
  const body = parseCanonicalBody(row.canonical_body);
  const parsed = body.success ? RunManifestBodySchema.safeParse(body.value) : undefined;
  if (parsed === undefined || !parsed.success) throw new Error(`Manifest ${row.manifest_id} has invalid canonical content.`);
  const manifest = { manifestId: row.manifest_id, ...parsed.data };
  readManifest(manifest);
  if (manifest.createdAt !== row.created_at) throw new Error(`Manifest ${row.manifest_id} timestamp columns disagree.`);
  return manifest;
}

function createConfirmationLookup(snapshot: AuditSnapshot): PersistedConfirmationLookup {
  const eventRows = new Map(snapshot.events.map((row) => [row.event_id, row]));
  const runs = new Map(snapshot.runs.map((run) => [run.run_id, run]));
  const manifestRows = new Map(snapshot.manifests.map((row) => [row.manifest_id, row]));
  return (eventId) => {
    const eventRow = eventRows.get(eventId);
    if (eventRow === undefined) return undefined;
    const eventBody = parseCanonicalBody(eventRow.canonical_body);
    const parsedEvent = eventBody.success ? RunEventBodySchema.safeParse(eventBody.value) : undefined;
    if (parsedEvent === undefined || !parsedEvent.success) {
      throw new Error(`Confirmation event ${eventId} has invalid canonical content.`);
    }
    const event = { eventId: eventRow.event_id, ...parsedEvent.data };
    readEvent(event);
    if (
      event.runId !== eventRow.run_id ||
      event.manifestId !== eventRow.manifest_id ||
      event.sequence !== eventRow.sequence ||
      event.createdAt !== eventRow.created_at
    ) {
      throw new Error(`Confirmation event ${eventId} columns disagree with its body.`);
    }
    const run = runs.get(event.runId);
    const manifestRow = run === undefined ? undefined : manifestRows.get(run.manifest_id);
    if (run === undefined || manifestRow === undefined) {
      throw new Error(`Confirmation event ${eventId} has no persisted run Manifest.`);
    }
    const manifest = decodeManifestRow(manifestRow);
    return { event, runManifestId: manifest.manifestId };
  };
}

function manifestReferences(manifest: RunManifest): readonly (readonly [VersionRef, VersionKind])[] {
  return [
    [manifest.projectConfig, "project-config"],
    [manifest.executionContract, "execution-contract"],
    [manifest.workflow, "workflow"],
    [manifest.autonomyPolicy, "autonomy-policy"],
    [manifest.qualityPolicy, "quality-policy"],
    ...manifest.engineeringMemory.map((reference) => [reference, "engineering-memory"] as const),
  ];
}

function manifestContains(manifest: RunManifest, reference: VersionRef): boolean {
  return manifestReferences(manifest).some(
    ([candidate]) => candidate.kind === reference.kind && candidate.id === reference.id,
  );
}
