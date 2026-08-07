import { DatabaseSync } from "node:sqlite";
import { canonicalJson } from "../../../packages/prototype-kit/src/index.js";
import { z } from "zod";
import {
  amendmentId,
  contentId,
  eventId,
  manifestId,
  readAmendment,
  readEvent,
  readManifest,
  readVersion,
} from "./content-id.js";
import { assertExactManifestDelta } from "./manifest-delta.js";
import {
  ContentIdSchema,
  PersistedVersionSchema,
  RunAmendmentBodySchema,
  RunEventBodySchema,
  RunEventSchema,
  RunManifestBodySchema,
  RunManifestSchema,
  VersionEnvelopeSchema,
  VersionKindSchema,
  type ContentId,
  type PersistedVersion,
  type RunAmendment,
  type RunEvent,
  type RunManifest,
  type VersionKind,
  type VersionRef,
} from "./schema.js";
import {
  assertAppliedQualityPolicyEnvelope,
  assertConfirmedEngineeringMemoryEnvelope,
} from "./version-service.js";

const TimestampSchema = z.string().datetime();

export const StoredRunSchema = z
  .object({
    runId: z.string().uuid(),
    projectId: z.string().min(1),
    manifestId: ContentIdSchema,
    parentRunId: z.string().uuid().nullable(),
    createdAt: TimestampSchema,
  })
  .strict();

const CreateChildRunInputSchema = z
  .object({
    manifest: RunManifestSchema.optional(),
    run: StoredRunSchema,
    amendment: RunAmendmentBodySchema,
  })
  .strict();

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
  .object({
    manifest_id: ContentIdSchema,
    canonical_body: z.string(),
    created_at: TimestampSchema,
  })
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

export type StoredRun = z.infer<typeof StoredRunSchema>;
export type CreateChildRunInput = z.infer<typeof CreateChildRunInputSchema>;

export interface RunGraph {
  readonly runs: readonly StoredRun[];
  readonly amendments: readonly RunAmendment[];
  readonly events: readonly RunEvent[];
}

const migration = `
CREATE TABLE IF NOT EXISTS versions (
  version_id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  schema_version INTEGER NOT NULL,
  canonical_body TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS manifests (
  manifest_id TEXT PRIMARY KEY,
  canonical_body TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS runs (
  run_id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  manifest_id TEXT NOT NULL REFERENCES manifests(manifest_id),
  parent_run_id TEXT REFERENCES runs(run_id),
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS run_amendments (
  amendment_id TEXT PRIMARY KEY,
  idempotency_key TEXT NOT NULL UNIQUE,
  parent_run_id TEXT NOT NULL REFERENCES runs(run_id),
  child_run_id TEXT NOT NULL UNIQUE REFERENCES runs(run_id),
  canonical_body TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS run_events (
  event_id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(run_id),
  manifest_id TEXT NOT NULL REFERENCES manifests(manifest_id),
  sequence INTEGER NOT NULL,
  canonical_body TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE(run_id, sequence)
);
CREATE TRIGGER IF NOT EXISTS versions_reject_identity_conflict
BEFORE INSERT ON versions
WHEN EXISTS (SELECT 1 FROM versions WHERE version_id = NEW.version_id)
BEGIN SELECT RAISE(ABORT, 'versions identity is immutable'); END;
CREATE TRIGGER IF NOT EXISTS manifests_reject_identity_conflict
BEFORE INSERT ON manifests
WHEN EXISTS (SELECT 1 FROM manifests WHERE manifest_id = NEW.manifest_id)
BEGIN SELECT RAISE(ABORT, 'manifests identity is immutable'); END;
CREATE TRIGGER IF NOT EXISTS runs_reject_identity_conflict
BEFORE INSERT ON runs
WHEN EXISTS (SELECT 1 FROM runs WHERE run_id = NEW.run_id)
BEGIN SELECT RAISE(ABORT, 'runs identity is immutable'); END;
CREATE TRIGGER IF NOT EXISTS run_amendments_reject_identity_conflict
BEFORE INSERT ON run_amendments
WHEN EXISTS (
  SELECT 1 FROM run_amendments
  WHERE amendment_id = NEW.amendment_id
     OR idempotency_key = NEW.idempotency_key
     OR child_run_id = NEW.child_run_id
)
BEGIN SELECT RAISE(ABORT, 'run_amendments identity is immutable'); END;
CREATE TRIGGER IF NOT EXISTS run_events_reject_identity_conflict
BEFORE INSERT ON run_events
WHEN EXISTS (
  SELECT 1 FROM run_events
  WHERE event_id = NEW.event_id
     OR (run_id = NEW.run_id AND sequence = NEW.sequence)
)
BEGIN SELECT RAISE(ABORT, 'run_events identity is immutable'); END;
`;

const immutableTables = ["versions", "manifests", "runs", "run_amendments", "run_events"] as const;

export class LineageStore {
  readonly #database: DatabaseSync;

  constructor(path: string) {
    this.#database = new DatabaseSync(path);
    this.#database.exec("PRAGMA foreign_keys = ON");
    this.#database.exec(migration);
    for (const table of immutableTables) {
      this.#database.exec(`
        CREATE TRIGGER IF NOT EXISTS ${table}_reject_update
        BEFORE UPDATE ON ${table}
        BEGIN SELECT RAISE(ABORT, '${table} is immutable'); END;
        CREATE TRIGGER IF NOT EXISTS ${table}_reject_delete
        BEFORE DELETE ON ${table}
        BEGIN SELECT RAISE(ABORT, '${table} is immutable'); END;
      `);
    }
  }

  close(): void {
    this.#database.close();
  }

  appendVersion(value: unknown): PersistedVersion {
    const persisted = PersistedVersionSchema.safeParse(value);
    const version = persisted.success
      ? readVersion(persisted.data)
      : (() => {
          const envelope = VersionEnvelopeSchema.parse(value);
          return readVersion({ id: contentId(envelope), ...envelope });
        })();
    const existing = this.#getVersion(version.id);
    if (existing !== undefined) {
      if (canonicalJson(existing) !== canonicalJson(version)) {
        throw new Error(`Version content ID ${version.id} is already associated with different content.`);
      }
      return existing;
    }
    const body = canonicalJson(version.body);
    this.#database
      .prepare(
        `INSERT INTO versions(version_id, kind, schema_version, canonical_body, created_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(version.id, version.kind, version.schemaVersion, body, new Date().toISOString());
    const stored = this.#getVersion(version.id);
    if (stored === undefined || canonicalJson(stored) !== canonicalJson(version)) {
      throw new Error(`Version content ID ${version.id} is already associated with different content.`);
    }
    return stored;
  }

  appendManifest(value: unknown): RunManifest {
    return this.#appendManifest(value);
  }

  getVersion(id: unknown): PersistedVersion {
    const parsedId = ContentIdSchema.parse(id);
    const version = this.#getVersion(parsedId);
    if (version === undefined) throw new Error(`Missing version ${parsedId}.`);
    return version;
  }

  getManifest(id: unknown): RunManifest {
    return this.#requireManifest(ContentIdSchema.parse(id));
  }

  getRun(id: unknown): StoredRun {
    return this.#requireRun(z.string().uuid().parse(id));
  }

  getEvent(id: unknown): RunEvent | undefined {
    return this.#getEvent(ContentIdSchema.parse(id));
  }

  getChildRunByIdempotencyKey(
    key: unknown,
  ): { readonly run: StoredRun; readonly amendment: RunAmendment } | undefined {
    const parsedKey = z.string().min(1).parse(key);
    const amendment = this.#getAmendmentByIdempotencyKey(parsedKey);
    return amendment === undefined ? undefined : { run: this.#requireRun(amendment.childRunId), amendment };
  }

  #appendManifest(value: unknown): RunManifest {
    const persisted = RunManifestSchema.safeParse(value);
    const manifest = persisted.success
      ? readManifest(persisted.data)
      : (() => {
          const body = RunManifestBodySchema.parse(value);
          return readManifest({ manifestId: manifestId(body), ...body });
        })();
    this.#validateManifestReferences(manifest);
    const existing = this.#getManifest(manifest.manifestId);
    if (existing !== undefined) {
      if (canonicalJson(existing) !== canonicalJson(manifest)) {
        throw new Error(`Manifest ID ${manifest.manifestId} is already associated with different content.`);
      }
      return existing;
    }
    this.#database
      .prepare(
        `INSERT INTO manifests(manifest_id, canonical_body, created_at)
         VALUES (?, ?, ?)`,
      )
      .run(manifest.manifestId, canonicalJson(withoutManifestId(manifest)), manifest.createdAt);
    const stored = this.#getManifest(manifest.manifestId);
    if (stored === undefined || canonicalJson(stored) !== canonicalJson(manifest)) {
      throw new Error(`Manifest ID ${manifest.manifestId} is already associated with different content.`);
    }
    return stored;
  }

  createRun(value: unknown): StoredRun {
    const run = StoredRunSchema.parse(value);
    this.#insertRun(run);
    return this.#requireRun(run.runId);
  }

  appendEvent(value: unknown): RunEvent {
    const persisted = RunEventSchema.safeParse(value);
    const event = persisted.success
      ? readEvent(persisted.data)
      : (() => {
          const body = RunEventBodySchema.parse(value);
          return readEvent({ eventId: eventId(body), ...body });
        })();
    const run = this.#requireRun(event.runId);
    if (run.manifestId !== event.manifestId) {
      throw new Error(`Event manifest ${event.manifestId} does not match run manifest ${run.manifestId}.`);
    }
    this.#database
      .prepare(
        `INSERT INTO run_events(event_id, run_id, manifest_id, sequence, canonical_body, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(
        event.eventId,
        event.runId,
        event.manifestId,
        event.sequence,
        canonicalJson(withoutEventId(event)),
        event.createdAt,
      );
    return event;
  }

  createChildRun(value: unknown): { readonly run: StoredRun; readonly amendment: RunAmendment } {
    const input = CreateChildRunInputSchema.parse(value);
    const amendment = readAmendment({ amendmentId: amendmentId(input.amendment), ...input.amendment });
    const existing = this.#getAmendmentByIdempotencyKey(amendment.idempotencyKey);
    if (existing !== undefined) {
      const existingRun = this.#requireRun(existing.childRunId);
      if (
        canonicalJson(existing) !== canonicalJson(amendment) ||
        canonicalJson(existingRun) !== canonicalJson(input.run) ||
        (input.manifest !== undefined && input.manifest.manifestId !== existing.childManifestId)
      ) {
        throw new Error(`Idempotency key ${amendment.idempotencyKey} is already associated with another child run.`);
      }
      return { run: existingRun, amendment: existing };
    }

    return this.#transaction(() => {
      if (input.manifest !== undefined) this.#appendManifest(input.manifest);
      this.#validateChildRun(input.run, amendment);
      this.#insertRun(input.run);
      this.#database
        .prepare(
          `INSERT INTO run_amendments(
             amendment_id, idempotency_key, parent_run_id, child_run_id, canonical_body, created_at
           ) VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run(
          amendment.amendmentId,
          amendment.idempotencyKey,
          amendment.parentRunId,
          amendment.childRunId,
          canonicalJson(withoutAmendmentId(amendment)),
          amendment.confirmedAt,
        );
      return { run: this.#requireRun(input.run.runId), amendment };
    });
  }

  getRunGraph(rootRunId: string): RunGraph {
    const root = z.string().uuid().parse(rootRunId);
    this.#requireRun(root);
    const allRuns = this.#allRuns();
    const runIds = new Set<string>([root]);
    let added = true;
    while (added) {
      added = false;
      for (const run of allRuns) {
        if (run.parentRunId !== null && runIds.has(run.parentRunId) && !runIds.has(run.runId)) {
          runIds.add(run.runId);
          added = true;
        }
      }
    }
    return {
      runs: allRuns.filter((run) => runIds.has(run.runId)),
      amendments: this.#allAmendments().filter(
        (amendment) => runIds.has(amendment.parentRunId) && runIds.has(amendment.childRunId),
      ),
      events: this.#allEvents().filter((event) => runIds.has(event.runId)),
    };
  }

  auditAll(): void {
    const versions = this.#allVersions();
    const manifests = this.#allManifests();
    const runs = this.#allRuns();
    const amendments = this.#allAmendments();
    const events = this.#allEvents();
    for (const manifest of manifests) this.#validateManifestReferences(manifest);
    for (const run of runs) {
      const manifest = this.#requireManifest(run.manifestId);
      if (manifest.projectId !== run.projectId) throw new Error(`Run ${run.runId} project does not match its manifest.`);
      if (run.parentRunId !== null) this.#requireRun(run.parentRunId);
    }
    for (const amendment of amendments) {
      this.#validateChildRun(this.#requireRun(amendment.childRunId), amendment);
    }
    for (const event of events) {
      const run = this.#requireRun(event.runId);
      if (run.manifestId !== event.manifestId) throw new Error(`Event ${event.eventId} has the wrong manifest.`);
    }
    void versions;
  }

  #insertRun(run: StoredRun): void {
    const manifest = this.#requireManifest(run.manifestId);
    if (manifest.projectId !== run.projectId) throw new Error(`Run ${run.runId} project does not match its manifest.`);
    if (run.parentRunId !== null) this.#requireRun(run.parentRunId);
    this.#database
      .prepare("INSERT INTO runs(run_id, project_id, manifest_id, parent_run_id, created_at) VALUES (?, ?, ?, ?, ?)")
      .run(run.runId, run.projectId, run.manifestId, run.parentRunId, run.createdAt);
  }

  #validateChildRun(run: StoredRun, amendment: RunAmendment): void {
    if (run.runId !== amendment.childRunId || run.parentRunId !== amendment.parentRunId) {
      throw new Error("Child run identity or parent does not match its amendment.");
    }
    const parent = this.#requireRun(amendment.parentRunId);
    if (parent.manifestId !== amendment.parentManifestId || run.manifestId !== amendment.childManifestId) {
      throw new Error("Child run manifests do not match its amendment.");
    }
    assertExactManifestDelta(
      this.#requireManifest(amendment.parentManifestId),
      this.#requireManifest(amendment.childManifestId),
      amendment.changedRefs,
    );
    for (const change of amendment.changedRefs) {
      this.#validateVersionRef(change.from, change.from.kind);
      const target = this.#validateVersionRef(change.to, change.to.kind);
      if (change.to.kind === "quality-policy") {
        assertAppliedQualityPolicyEnvelope(this, target, amendment.parentRunId, amendment.confirmedAt);
      }
    }
  }

  #validateManifestReferences(manifest: RunManifest): void {
    this.#validateVersionRef(manifest.projectConfig, "project-config");
    this.#validateVersionRef(manifest.executionContract, "execution-contract");
    this.#validateVersionRef(manifest.workflow, "workflow");
    this.#validateVersionRef(manifest.autonomyPolicy, "autonomy-policy");
    this.#validateVersionRef(manifest.qualityPolicy, "quality-policy");
    for (const reference of manifest.engineeringMemory) {
      const version = this.#validateVersionRef(reference, "engineering-memory");
      assertConfirmedEngineeringMemoryEnvelope(this, version);
    }
  }

  #validateVersionRef(reference: VersionRef, expectedKind: VersionKind): PersistedVersion {
    if (reference.kind !== expectedKind) {
      throw new Error(`Version reference kind ${reference.kind} does not match expected kind ${expectedKind}.`);
    }
    const version = this.#getVersion(reference.id);
    if (version === undefined) throw new Error(`Manifest references missing version ${reference.id}.`);
    if (version.kind !== expectedKind) {
      throw new Error(`Stored version ${reference.id} has kind ${version.kind}, expected ${expectedKind}.`);
    }
    return version;
  }

  #getVersion(id: ContentId): PersistedVersion | undefined {
    const row = this.#database
      .prepare("SELECT version_id, kind, schema_version, canonical_body, created_at FROM versions WHERE version_id = ?")
      .get(id);
    return row === undefined ? undefined : decodeVersionRow(row);
  }

  #getManifest(id: ContentId): RunManifest | undefined {
    const row = this.#database
      .prepare("SELECT manifest_id, canonical_body, created_at FROM manifests WHERE manifest_id = ?")
      .get(id);
    return row === undefined ? undefined : decodeManifestRow(row);
  }

  #requireManifest(id: ContentId): RunManifest {
    const manifest = this.#getManifest(id);
    if (manifest === undefined) throw new Error(`Missing manifest ${id}.`);
    return manifest;
  }

  #getRun(id: string): StoredRun | undefined {
    const row = this.#database
      .prepare("SELECT run_id, project_id, manifest_id, parent_run_id, created_at FROM runs WHERE run_id = ?")
      .get(id);
    return row === undefined ? undefined : decodeRunRow(row);
  }

  #requireRun(id: string): StoredRun {
    const run = this.#getRun(id);
    if (run === undefined) throw new Error(`Missing run ${id}.`);
    return run;
  }

  #getAmendmentByIdempotencyKey(key: string): RunAmendment | undefined {
    const row = this.#database
      .prepare(
        `SELECT amendment_id, idempotency_key, parent_run_id, child_run_id, canonical_body, created_at
         FROM run_amendments WHERE idempotency_key = ?`,
      )
      .get(key);
    return row === undefined ? undefined : decodeAmendmentRow(row);
  }

  #getEvent(id: ContentId): RunEvent | undefined {
    const row = this.#database
      .prepare(
        `SELECT event_id, run_id, manifest_id, sequence, canonical_body, created_at
         FROM run_events WHERE event_id = ?`,
      )
      .get(id);
    return row === undefined ? undefined : decodeEventRow(row);
  }

  #allVersions(): PersistedVersion[] {
    return this.#database
      .prepare("SELECT version_id, kind, schema_version, canonical_body, created_at FROM versions ORDER BY version_id")
      .all()
      .map(decodeVersionRow);
  }

  #allManifests(): RunManifest[] {
    return this.#database
      .prepare("SELECT manifest_id, canonical_body, created_at FROM manifests ORDER BY manifest_id")
      .all()
      .map(decodeManifestRow);
  }

  #allRuns(): StoredRun[] {
    return this.#database
      .prepare("SELECT run_id, project_id, manifest_id, parent_run_id, created_at FROM runs ORDER BY created_at, run_id")
      .all()
      .map(decodeRunRow);
  }

  #allAmendments(): RunAmendment[] {
    return this.#database
      .prepare(
        `SELECT amendment_id, idempotency_key, parent_run_id, child_run_id, canonical_body, created_at
         FROM run_amendments ORDER BY created_at, amendment_id`,
      )
      .all()
      .map(decodeAmendmentRow);
  }

  #allEvents(): RunEvent[] {
    return this.#database
      .prepare(
        `SELECT event_id, run_id, manifest_id, sequence, canonical_body, created_at
         FROM run_events ORDER BY run_id, sequence`,
      )
      .all()
      .map(decodeEventRow);
  }

  #transaction<T>(operation: () => T): T {
    this.#database.exec("BEGIN IMMEDIATE");
    try {
      const result = operation();
      this.#database.exec("COMMIT");
      return result;
    } catch (error) {
      this.#database.exec("ROLLBACK");
      throw error;
    }
  }
}

function decodeVersionRow(value: unknown): PersistedVersion {
  const row = VersionRowSchema.parse(value);
  return readVersion({
    id: row.version_id,
    kind: row.kind,
    schemaVersion: row.schema_version,
    body: parseCanonicalBody(row.canonical_body),
  });
}

function decodeManifestRow(value: unknown): RunManifest {
  const row = ManifestRowSchema.parse(value);
  const body = RunManifestBodySchema.parse(parseCanonicalBody(row.canonical_body));
  if (body.createdAt !== row.created_at) throw new Error(`Manifest ${row.manifest_id} timestamp columns disagree.`);
  return readManifest({ manifestId: row.manifest_id, ...body });
}

function decodeRunRow(value: unknown): StoredRun {
  const row = RunRowSchema.parse(value);
  return StoredRunSchema.parse({
    runId: row.run_id,
    projectId: row.project_id,
    manifestId: row.manifest_id,
    parentRunId: row.parent_run_id,
    createdAt: row.created_at,
  });
}

function decodeAmendmentRow(value: unknown): RunAmendment {
  const row = AmendmentRowSchema.parse(value);
  const body = RunAmendmentBodySchema.parse(parseCanonicalBody(row.canonical_body));
  if (
    body.idempotencyKey !== row.idempotency_key ||
    body.parentRunId !== row.parent_run_id ||
    body.childRunId !== row.child_run_id ||
    body.confirmedAt !== row.created_at
  ) {
    throw new Error(`Amendment ${row.amendment_id} columns disagree with its canonical body.`);
  }
  return readAmendment({ amendmentId: row.amendment_id, ...body });
}

function decodeEventRow(value: unknown): RunEvent {
  const row = EventRowSchema.parse(value);
  const body = RunEventBodySchema.parse(parseCanonicalBody(row.canonical_body));
  if (
    body.runId !== row.run_id ||
    body.manifestId !== row.manifest_id ||
    body.sequence !== row.sequence ||
    body.createdAt !== row.created_at
  ) {
    throw new Error(`Event ${row.event_id} columns disagree with its canonical body.`);
  }
  return readEvent({ eventId: row.event_id, ...body });
}

function parseCanonicalBody(text: string): unknown {
  const value: unknown = JSON.parse(text);
  if (canonicalJson(value) !== text) throw new Error("Stored JSON is not canonical.");
  return value;
}

function withoutManifestId(manifest: RunManifest): z.infer<typeof RunManifestBodySchema> {
  const { manifestId: ignored, ...body } = manifest;
  void ignored;
  return body;
}

function withoutAmendmentId(amendment: RunAmendment): z.infer<typeof RunAmendmentBodySchema> {
  const { amendmentId: ignored, ...body } = amendment;
  void ignored;
  return body;
}

function withoutEventId(event: RunEvent): z.infer<typeof RunEventBodySchema> {
  const { eventId: ignored, ...body } = event;
  void ignored;
  return body;
}
