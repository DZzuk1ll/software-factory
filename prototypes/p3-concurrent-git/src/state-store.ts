import { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { LeaseSchema, StaleLeaseError, type Lease } from "./lease.js";
import {
  IntegrationOperationSchema,
  OidSchema,
  PreparationIntentSchema,
  type IntegrationOperation,
  type PreparationIntent,
} from "./schema.js";

const SCHEMA_MIGRATION: string = `
CREATE TABLE IF NOT EXISTS leases (
  resource_id TEXT PRIMARY KEY,
  holder_id TEXT NOT NULL,
  fencing_token INTEGER NOT NULL,
  expires_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS integration_operations (
  operation_id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL,
  target_ref TEXT NOT NULL,
  expected_old_oid TEXT NOT NULL,
  prepared_new_oid TEXT NOT NULL,
  fencing_token INTEGER NOT NULL,
  state TEXT NOT NULL,
  result_oid TEXT,
  error_code TEXT,
  created_at TEXT NOT NULL,
  completed_at TEXT
);
CREATE TABLE IF NOT EXISTS integration_preparations (
  operation_id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL,
  task_oid TEXT NOT NULL,
  target_ref TEXT NOT NULL,
  expected_old_oid TEXT NOT NULL,
  fencing_token INTEGER NOT NULL,
  expected_projection_version INTEGER NOT NULL,
  worktree_path TEXT NOT NULL,
  retained_ref TEXT NOT NULL,
  state TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS task_projections (
  task_id TEXT PRIMARY KEY,
  version INTEGER NOT NULL,
  state TEXT NOT NULL,
  head_oid TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS task_events (
  sequence INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  state TEXT NOT NULL,
  head_oid TEXT NOT NULL,
  occurred_at TEXT NOT NULL,
  UNIQUE(task_id, version)
);
CREATE TRIGGER IF NOT EXISTS task_events_reject_update
BEFORE UPDATE ON task_events
BEGIN SELECT RAISE(ABORT, 'task_events are append-only'); END;
CREATE TRIGGER IF NOT EXISTS task_events_reject_delete
BEFORE DELETE ON task_events
BEGIN SELECT RAISE(ABORT, 'task_events are append-only'); END;
INSERT OR IGNORE INTO task_events(task_id, version, state, head_oid, occurred_at)
SELECT task_id, version, state, head_oid, updated_at FROM task_projections;
`;

const InstantSchema = z.string().datetime();
const FencingTokenSchema = z.number().int().positive();
const ExpectedVersionSchema = z.number().int().nonnegative();
const TaskStateSchema = z.enum(["pending", "integrating", "succeeded", "conflicted", "failed"]);

export const TaskProjectionSchema = z
  .object({
    taskId: z.string().min(1),
    version: z.number().int().positive(),
    state: TaskStateSchema,
    headOid: OidSchema,
    updatedAt: InstantSchema,
  })
  .strict();

export type TaskProjection = z.infer<typeof TaskProjectionSchema>;

export const TaskEventSchema = TaskProjectionSchema.omit({ updatedAt: true })
  .extend({ sequence: z.number().int().positive(), occurredAt: InstantSchema })
  .strict();

export type TaskEvent = z.infer<typeof TaskEventSchema>;

const StoredOperationSchema = IntegrationOperationSchema.extend({
  resultOid: OidSchema.nullable(),
  errorCode: z.string().min(1).nullable(),
}).strict();

const AcquireLeaseInputSchema = z
  .object({
    resourceId: z.string().min(1),
    holderId: z.string().min(1),
    now: InstantSchema,
    ttlMs: z.number().int().positive(),
  })
  .strict();

const RenewLeaseInputSchema = z
  .object({
    resourceId: z.string().min(1),
    holderId: z.string().min(1),
    fencingToken: FencingTokenSchema,
    now: InstantSchema,
    ttlMs: z.number().int().positive(),
  })
  .strict();

const CompareAndUpdateTaskInputSchema = z
  .object({
    taskId: z.string().min(1),
    expectedVersion: ExpectedVersionSchema,
    fencingToken: FencingTokenSchema,
    state: TaskStateSchema,
    headOid: OidSchema,
    now: InstantSchema,
  })
  .strict();

const PrepareIntegrationInputSchema = z
  .object({
    operation: IntegrationOperationSchema,
    expectedProjectionVersion: ExpectedVersionSchema,
    now: InstantSchema,
  })
  .strict();

const StartPreparationInputSchema = z
  .object({
    preparation: PreparationIntentSchema,
    now: InstantSchema,
  })
  .strict();

const PreparationLeaseInputSchema = z
  .object({
    operationId: z.string().uuid(),
    taskId: z.string().min(1),
    fencingToken: FencingTokenSchema,
    expectedProjectionVersion: ExpectedVersionSchema,
    now: InstantSchema,
  })
  .strict();

const CompletePreparationInputSchema = z
  .object({
    operation: IntegrationOperationSchema,
    expectedProjectionVersion: ExpectedVersionSchema,
    now: InstantSchema,
  })
  .strict();

const PublishInputSchema = z
  .object({
    operationId: z.string().uuid(),
    taskId: z.string().min(1),
    fencingToken: FencingTokenSchema,
    expectedProjectionVersion: ExpectedVersionSchema,
    now: InstantSchema,
  })
  .strict();

const CompleteInputSchema = z
  .object({
    operationId: z.string().uuid(),
    taskId: z.string().min(1),
    fencingToken: FencingTokenSchema,
    expectedProjectionVersion: ExpectedVersionSchema,
    resultOid: OidSchema,
    headOid: OidSchema,
    now: InstantSchema,
  })
  .strict();

const ConflictInputSchema = z
  .object({
    operationId: z.string().uuid(),
    taskId: z.string().min(1),
    fencingToken: FencingTokenSchema,
    expectedProjectionVersion: ExpectedVersionSchema,
    headOid: OidSchema,
    now: InstantSchema,
  })
  .strict();

export const PublicationOutcomeSchema = z.discriminatedUnion("state", [
  z.object({ state: z.literal("succeeded"), currentOid: OidSchema }).strict(),
  z.object({ state: z.literal("conflicted"), currentOid: OidSchema }).strict(),
]);

export type PublicationOutcome = z.infer<typeof PublicationOutcomeSchema>;

export class StateStore {
  private readonly database: DatabaseSync;

  constructor(path: string, busyTimeoutMs = 5_000) {
    const timeout = z.number().int().positive().parse(busyTimeoutMs);
    this.database = new DatabaseSync(path, { enableForeignKeyConstraints: true, timeout });
    this.database.exec(`PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA synchronous = FULL; PRAGMA busy_timeout = ${timeout};`);
    this.database.exec(SCHEMA_MIGRATION);
  }

  close(): void {
    this.database.close();
  }

  acquireLease(value: unknown): Lease | null {
    const input = AcquireLeaseInputSchema.parse(value);
    return this.acquireLeaseWithPolicy(input, false);
  }

  acquireOrReuseLease(value: unknown): Lease | null {
    const input = AcquireLeaseInputSchema.parse(value);
    return this.acquireLeaseWithPolicy(input, true);
  }

  renewLease(value: unknown): Lease {
    const input = RenewLeaseInputSchema.parse(value);
    return this.transaction(() => {
      const expiresAt = leaseExpiry(input.now, input.ttlMs);
      const current = this.requireCurrentLease(input.resourceId, input.fencingToken, input.now);
      if (current.holderId !== input.holderId) throw new StaleLeaseError(input.resourceId);
      const result = this.database
        .prepare(
          `UPDATE leases SET expires_at = ?
           WHERE resource_id = ? AND holder_id = ? AND fencing_token = ?`,
        )
        .run(expiresAt, input.resourceId, input.holderId, input.fencingToken);
      if (result.changes !== 1) throw new StaleLeaseError(input.resourceId);
      return LeaseSchema.parse({
        resourceId: input.resourceId,
        holderId: input.holderId,
        fencingToken: input.fencingToken,
        expiresAt,
      });
    });
  }

  assertCurrentLease(value: unknown): Lease {
    const input = z
      .object({ resourceId: z.string().min(1), fencingToken: FencingTokenSchema, now: InstantSchema })
      .strict()
      .parse(value);
    return this.transaction(() => this.requireCurrentLease(input.resourceId, input.fencingToken, input.now));
  }

  compareAndUpdateTask(value: unknown): TaskProjection {
    const input = CompareAndUpdateTaskInputSchema.parse(value);
    return this.transaction(() => {
      this.requireCurrentLease(input.taskId, input.fencingToken, input.now);
      this.assertNoActiveTaskOwner(input.taskId);
      const result = this.database
        .prepare(
          `INSERT INTO task_projections (task_id, version, state, head_oid, updated_at)
           VALUES (?, 1, ?, ?, ?)
           ON CONFLICT(task_id) DO UPDATE SET
             version = task_projections.version + 1,
             state = excluded.state,
             head_oid = excluded.head_oid,
             updated_at = excluded.updated_at
           WHERE task_projections.version = ?`,
      )
        .run(input.taskId, input.state, input.headOid, input.now, input.expectedVersion);
      if (result.changes !== 1) throw new Error(`Task ${input.taskId} has a stale projection version.`);
      const projection = this.requireProjection(input.taskId, input.expectedVersion + 1);
      this.appendTaskEvent(projection);
      return projection;
    });
  }

  prepareIntegration(value: unknown): IntegrationOperation {
    const input = PrepareIntegrationInputSchema.parse(value);
    if (input.operation.state !== "prepared" || input.operation.completedAt !== null) {
      throw new Error("Only an incomplete prepared operation can be stored.");
    }
    return this.transaction(() => {
      this.requireCurrentLease(input.operation.taskId, input.operation.fencingToken, input.now);
      this.requireProjection(input.operation.taskId, input.expectedProjectionVersion);
      const existing = this.readOperation(input.operation.operationId);
      if (existing !== undefined) {
        if (samePreparedOperation(existing, input.operation)) return existing;
        throw new Error(`Operation ${input.operation.operationId} was reused with a different payload.`);
      }
      this.assertNoActiveTaskOwner(input.operation.taskId);
      this.database
        .prepare(
          `INSERT INTO integration_operations (
             operation_id, task_id, target_ref, expected_old_oid, prepared_new_oid,
             fencing_token, state, result_oid, error_code, created_at, completed_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, NULL)`,
        )
        .run(
          input.operation.operationId,
          input.operation.taskId,
          input.operation.targetRef,
          input.operation.expectedOldOid,
          input.operation.preparedNewOid,
          input.operation.fencingToken,
          input.operation.state,
          input.operation.createdAt,
        );
      return this.requireOperation(input.operation.operationId);
    });
  }

  startPreparation(value: unknown): PreparationIntent {
    const input = StartPreparationInputSchema.parse(value);
    if (input.preparation.state !== "preparing") throw new Error("Only a new preparing intent can be stored.");
    return this.transaction(() => {
      this.requireCurrentLease(input.preparation.taskId, input.preparation.fencingToken, input.now);
      this.requireProjection(input.preparation.taskId, input.preparation.expectedProjectionVersion);
      const existing = this.readPreparation(input.preparation.operationId);
      if (existing !== undefined) {
        if (samePreparation(existing, input.preparation)) return existing;
        throw new Error(`Preparation ${input.preparation.operationId} was reused with a different payload.`);
      }
      this.assertNoActiveTaskOwner(input.preparation.taskId);
      this.database
        .prepare(
          `INSERT INTO integration_preparations (
             operation_id, task_id, task_oid, target_ref, expected_old_oid, fencing_token,
             expected_projection_version, worktree_path, retained_ref, state, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          input.preparation.operationId,
          input.preparation.taskId,
          input.preparation.taskOid,
          input.preparation.targetRef,
          input.preparation.expectedOldOid,
          input.preparation.fencingToken,
          input.preparation.expectedProjectionVersion,
          input.preparation.worktreePath,
          input.preparation.retainedRef,
          input.preparation.state,
          input.preparation.createdAt,
        );
      return this.requirePreparation(input.preparation.operationId);
    });
  }

  reclaimPreparation(value: unknown): PreparationIntent {
    const input = PreparationLeaseInputSchema.parse(value);
    return this.transaction(() => {
      this.requireCurrentLease(input.taskId, input.fencingToken, input.now);
      this.requireProjection(input.taskId, input.expectedProjectionVersion);
      const preparation = this.requirePreparation(input.operationId);
      if (
        preparation.taskId !== input.taskId ||
        preparation.expectedProjectionVersion !== input.expectedProjectionVersion ||
        preparation.state === "stale" ||
        input.fencingToken < preparation.fencingToken
      ) {
        throw new StaleLeaseError(input.taskId);
      }
      const result = this.database
        .prepare(
          `UPDATE integration_preparations SET fencing_token = ?
           WHERE operation_id = ? AND task_id = ? AND fencing_token <= ?`,
        )
        .run(input.fencingToken, input.operationId, input.taskId, input.fencingToken);
      if (result.changes !== 1) throw new StaleLeaseError(input.taskId);
      return this.requirePreparation(input.operationId);
    });
  }

  markPreparationConflicted(value: unknown): PreparationIntent {
    const input = PreparationLeaseInputSchema.parse(value);
    return this.transaction(() => {
      this.requireCurrentLease(input.taskId, input.fencingToken, input.now);
      this.requireProjection(input.taskId, input.expectedProjectionVersion);
      this.requireMatchingPreparation(input, false);
      const result = this.database
        .prepare(
          `UPDATE integration_preparations SET state = 'conflicted'
           WHERE operation_id = ? AND task_id = ? AND fencing_token = ? AND state = 'preparing'`,
        )
        .run(input.operationId, input.taskId, input.fencingToken);
      if (result.changes !== 1) throw new Error(`Preparation ${input.operationId} cannot be marked conflicted.`);
      return this.requirePreparation(input.operationId);
    });
  }

  assertCurrentPreparation(value: unknown): PreparationIntent {
    const input = PreparationLeaseInputSchema.parse(value);
    return this.transaction(() => {
      this.requireCurrentLease(input.taskId, input.fencingToken, input.now);
      this.requireProjection(input.taskId, input.expectedProjectionVersion);
      return this.requireMatchingPreparation(input, false);
    });
  }

  assertCurrentPreparationLease(value: unknown): PreparationIntent {
    const input = PreparationLeaseInputSchema.parse(value);
    return this.transaction(() => {
      this.requireCurrentLease(input.taskId, input.fencingToken, input.now);
      return this.requireMatchingPreparation(input, true);
    });
  }

  markPreparationStale(value: unknown): PreparationIntent {
    const input = PreparationLeaseInputSchema.parse(value);
    return this.transaction(() => {
      this.requireCurrentLease(input.taskId, input.fencingToken, input.now);
      const preparation = this.requirePreparation(input.operationId);
      if (
        preparation.taskId !== input.taskId ||
        preparation.expectedProjectionVersion !== input.expectedProjectionVersion ||
        input.fencingToken < preparation.fencingToken
      ) {
        throw new StaleLeaseError(input.taskId);
      }
      const result = this.database
        .prepare(
          `UPDATE integration_preparations SET fencing_token = ?, state = 'stale'
           WHERE operation_id = ? AND task_id = ? AND fencing_token <= ?`,
        )
        .run(input.fencingToken, input.operationId, input.taskId, input.fencingToken);
      if (result.changes !== 1) throw new StaleLeaseError(input.taskId);
      return this.requirePreparation(input.operationId);
    });
  }

  completePreparation(value: unknown): IntegrationOperation {
    return this.completePreparationWithState(value, "preparing");
  }

  completeResolvedPreparation(value: unknown): IntegrationOperation {
    return this.completePreparationWithState(value, "conflicted");
  }

  private completePreparationWithState(
    value: unknown,
    expectedPreparationState: "preparing" | "conflicted",
  ): IntegrationOperation {
    const input = CompletePreparationInputSchema.parse(value);
    if (input.operation.state !== "prepared" || input.operation.completedAt !== null) {
      throw new Error("Only an incomplete prepared operation can complete a preparation.");
    }
    return this.transaction(() => {
      this.requireCurrentLease(input.operation.taskId, input.operation.fencingToken, input.now);
      this.requireProjection(input.operation.taskId, input.expectedProjectionVersion);
      const preparation = this.readPreparation(input.operation.operationId);
      const existing = this.readOperation(input.operation.operationId);
      if (existing !== undefined) {
        if (!samePreparedOperation(existing, input.operation)) {
          throw new Error(`Operation ${input.operation.operationId} was reused with a different payload.`);
        }
        if (preparation !== undefined) {
          if (
            preparation.expectedProjectionVersion !== input.expectedProjectionVersion ||
            preparation.state !== expectedPreparationState ||
            !matchesPreparation(preparation, input.operation)
          ) {
            throw new Error(`Preparation ${input.operation.operationId} does not match its prepared operation.`);
          }
          this.deletePreparation(preparation, input.operation.fencingToken);
        }
        return existing;
      }
      if (
        preparation === undefined ||
        preparation.expectedProjectionVersion !== input.expectedProjectionVersion ||
        preparation.state !== expectedPreparationState ||
        !matchesPreparation(preparation, input.operation)
      ) {
        throw new Error(`Preparation ${input.operation.operationId} does not match its prepared operation.`);
      }
      this.database
        .prepare(
          `INSERT INTO integration_operations (
             operation_id, task_id, target_ref, expected_old_oid, prepared_new_oid,
             fencing_token, state, result_oid, error_code, created_at, completed_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, NULL)`,
        )
        .run(
          input.operation.operationId,
          input.operation.taskId,
          input.operation.targetRef,
          input.operation.expectedOldOid,
          input.operation.preparedNewOid,
          input.operation.fencingToken,
          input.operation.state,
          input.operation.createdAt,
        );
      this.deletePreparation(preparation, input.operation.fencingToken);
      return this.requireOperation(input.operation.operationId);
    });
  }

  discardPreparation(value: unknown): void {
    const input = PreparationLeaseInputSchema.parse(value);
    this.transaction(() => {
      this.requireCurrentLease(input.taskId, input.fencingToken, input.now);
      this.requireProjection(input.taskId, input.expectedProjectionVersion);
      const preparation = this.requirePreparation(input.operationId);
      if (
        preparation.taskId !== input.taskId ||
        preparation.fencingToken !== input.fencingToken ||
        preparation.expectedProjectionVersion !== input.expectedProjectionVersion ||
        preparation.state === "stale"
      ) {
        throw new StaleLeaseError(input.taskId);
      }
      this.deletePreparation(preparation, input.fencingToken);
    });
  }

  markPublishing(value: unknown): IntegrationOperation {
    const input = PublishInputSchema.parse(value);
    return this.transaction(() => {
      this.requireCurrentLease(input.taskId, input.fencingToken, input.now);
      this.requireProjection(input.taskId, input.expectedProjectionVersion);
      const result = this.database
        .prepare(
          `UPDATE integration_operations SET state = 'publishing', fencing_token = ?
           WHERE operation_id = ? AND task_id = ? AND state IN ('prepared', 'publishing')`,
        )
        .run(input.fencingToken, input.operationId, input.taskId);
      if (result.changes !== 1) throw new Error(`Operation ${input.operationId} cannot be marked publishing.`);
      return this.requireOperation(input.operationId);
    });
  }

  completeIntegration(value: unknown): IntegrationOperation {
    const input = CompleteInputSchema.parse(value);
    return this.transaction(() => {
      this.requireCurrentLease(input.taskId, input.fencingToken, input.now);
      this.requireProjection(input.taskId, input.expectedProjectionVersion);
      this.updateOperation(input.operationId, input.taskId, input.fencingToken, "succeeded", input.resultOid, input.now);
      this.advanceProjection(input.taskId, input.expectedProjectionVersion, "succeeded", input.headOid, input.now);
      return this.requireOperation(input.operationId);
    });
  }

  markConflict(value: unknown): IntegrationOperation {
    const input = ConflictInputSchema.parse(value);
    return this.transaction(() => {
      this.requireCurrentLease(input.taskId, input.fencingToken, input.now);
      this.requireProjection(input.taskId, input.expectedProjectionVersion);
      this.updateOperation(input.operationId, input.taskId, input.fencingToken, "conflicted", null, input.now);
      this.advanceProjection(input.taskId, input.expectedProjectionVersion, "conflicted", input.headOid, input.now);
      return this.requireOperation(input.operationId);
    });
  }

  async coordinatePublication(
    value: unknown,
    publish: () => Promise<PublicationOutcome>,
  ): Promise<IntegrationOperation> {
    const input = PublishInputSchema.parse(value);
    return await this.asyncTransaction(async () => {
      this.requireCurrentLease(input.taskId, input.fencingToken, input.now);
      this.requireProjection(input.taskId, input.expectedProjectionVersion);
      const existing = this.requireOperation(input.operationId);
      if (existing.taskId !== input.taskId || !["prepared", "publishing"].includes(existing.state)) {
        throw new Error(`Operation ${input.operationId} is not ready for publication.`);
      }
      const claimed = this.database
        .prepare(
          `UPDATE integration_operations SET state = 'publishing', fencing_token = ?
           WHERE operation_id = ? AND task_id = ? AND state IN ('prepared', 'publishing')`,
        )
        .run(input.fencingToken, input.operationId, input.taskId);
      if (claimed.changes !== 1) throw new Error(`Operation ${input.operationId} is not ready for publication.`);
      const operation = this.requireOperation(input.operationId);
      if (operation.fencingToken !== input.fencingToken || operation.state !== "publishing") {
        throw new Error(`Operation ${input.operationId} is not ready for publication.`);
      }
      const outcome = PublicationOutcomeSchema.parse(await publish());
      if (outcome.state === "succeeded" && outcome.currentOid !== operation.preparedNewOid) {
        throw new Error(`Published OID for ${input.operationId} does not match the prepared OID.`);
      }
      if (outcome.state === "conflicted" && outcome.currentOid === operation.expectedOldOid) {
        throw new Error(`Conflicted OID for ${input.operationId} is still the expected old OID.`);
      }
      if (outcome.state === "conflicted" && outcome.currentOid === operation.preparedNewOid) {
        throw new Error(`Conflicted OID for ${input.operationId} is already the prepared OID.`);
      }
      this.updateOperation(
        input.operationId,
        input.taskId,
        input.fencingToken,
        outcome.state,
        outcome.state === "succeeded" ? outcome.currentOid : null,
        input.now,
      );
      this.advanceProjection(input.taskId, input.expectedProjectionVersion, outcome.state, outcome.currentOid, input.now);
      return this.requireOperation(input.operationId);
    });
  }

  listRecoverable(): readonly IntegrationOperation[] {
    return this.listIntegrations().filter(
      (operation) => operation.state === "prepared" || operation.state === "publishing",
    );
  }

  listPreparations(): readonly PreparationIntent[] {
    const rows = this.database
      .prepare(
        `SELECT operation_id AS operationId, task_id AS taskId, task_oid AS taskOid,
                target_ref AS targetRef, expected_old_oid AS expectedOldOid, fencing_token AS fencingToken,
                expected_projection_version AS expectedProjectionVersion, worktree_path AS worktreePath,
                retained_ref AS retainedRef, state, created_at AS createdAt
         FROM integration_preparations ORDER BY created_at, operation_id`,
      )
      .all();
    return rows.map((row) => PreparationIntentSchema.parse(row));
  }

  listCompletedIntegrations(): readonly IntegrationOperation[] {
    return this.listIntegrations().filter(
      (operation) => operation.state === "succeeded" || operation.state === "conflicted",
    );
  }

  private listIntegrations(): readonly IntegrationOperation[] {
    const rows = this.database
      .prepare(
        `SELECT operation_id AS operationId, task_id AS taskId, target_ref AS targetRef,
                expected_old_oid AS expectedOldOid, prepared_new_oid AS preparedNewOid,
                fencing_token AS fencingToken, state, result_oid AS resultOid,
                error_code AS errorCode, created_at AS createdAt, completed_at AS completedAt
         FROM integration_operations ORDER BY created_at, operation_id`,
      )
      .all();
    return rows.map((row) => decodeOperation(row));
  }

  findIntegration(operationId: unknown): IntegrationOperation | undefined {
    return this.readOperation(z.string().uuid().parse(operationId));
  }

  findPreparation(operationId: unknown): PreparationIntent | undefined {
    return this.readPreparation(z.string().uuid().parse(operationId));
  }

  findTaskProjection(taskId: unknown): TaskProjection | undefined {
    const row = this.database
      .prepare(
        `SELECT task_id AS taskId, version, state, head_oid AS headOid, updated_at AS updatedAt
         FROM task_projections WHERE task_id = ?`,
      )
      .get(z.string().min(1).parse(taskId));
    return row === undefined ? undefined : TaskProjectionSchema.parse(row);
  }

  rebuildTaskProjection(taskId: unknown): TaskProjection | undefined {
    const id = z.string().min(1).parse(taskId);
    return this.transaction(() => {
      const events = this.readTaskEvents(id);
      const latest = events.at(-1);
      if (latest === undefined) return undefined;
      if (events[0]?.version !== 1) throw new Error(`Task ${id} has a non-contiguous event history.`);
      for (let index = 1; index < events.length; index += 1) {
        const previous = events[index - 1];
        const current = events[index];
        if (previous === undefined || current === undefined || current.version !== previous.version + 1) {
          throw new Error(`Task ${id} has a non-contiguous event history.`);
        }
      }
      const projection = TaskProjectionSchema.parse({
        taskId: latest.taskId,
        version: latest.version,
        state: latest.state,
        headOid: latest.headOid,
        updatedAt: latest.occurredAt,
      });
      this.database
        .prepare(
          `INSERT INTO task_projections(task_id, version, state, head_oid, updated_at)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(task_id) DO UPDATE SET
             version = excluded.version,
             state = excluded.state,
             head_oid = excluded.head_oid,
             updated_at = excluded.updated_at`,
        )
        .run(projection.taskId, projection.version, projection.state, projection.headOid, projection.updatedAt);
      return projection;
    });
  }

  private updateOperation(
    operationId: string,
    taskId: string,
    fencingToken: number,
    state: "succeeded" | "conflicted",
    resultOid: string | null,
    now: string,
  ): void {
    const result = this.database
      .prepare(
        `UPDATE integration_operations
         SET state = ?, fencing_token = ?, result_oid = ?, completed_at = ?
         WHERE operation_id = ? AND task_id = ? AND state = 'publishing'`,
      )
      .run(state, fencingToken, resultOid, now, operationId, taskId);
    if (result.changes !== 1) throw new Error(`Operation ${operationId} cannot be completed.`);
  }

  private advanceProjection(
    taskId: string,
    expectedVersion: number,
    state: z.infer<typeof TaskStateSchema>,
    headOid: string,
    now: string,
  ): void {
    const result = this.database
      .prepare(
        `UPDATE task_projections
         SET version = version + 1, state = ?, head_oid = ?, updated_at = ?
         WHERE task_id = ? AND version = ?`,
      )
      .run(state, headOid, now, taskId, expectedVersion);
    if (result.changes !== 1) throw new Error(`Task ${taskId} has a stale projection version.`);
    this.appendTaskEvent(this.requireProjection(taskId, expectedVersion + 1));
  }

  private appendTaskEvent(projection: TaskProjection): void {
    this.database
      .prepare(
        `INSERT INTO task_events(task_id, version, state, head_oid, occurred_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(projection.taskId, projection.version, projection.state, projection.headOid, projection.updatedAt);
  }

  private readTaskEvents(taskId: string): readonly TaskEvent[] {
    return this.database
      .prepare(
        `SELECT sequence, task_id AS taskId, version, state, head_oid AS headOid, occurred_at AS occurredAt
         FROM task_events WHERE task_id = ? ORDER BY version`,
      )
      .all(taskId)
      .map((row) => TaskEventSchema.parse(row));
  }

  private requireCurrentLease(resourceId: string, fencingToken: number, now: string): Lease {
    const row = this.database
      .prepare(
        `SELECT resource_id AS resourceId, holder_id AS holderId, fencing_token AS fencingToken, expires_at AS expiresAt
         FROM leases WHERE resource_id = ? AND fencing_token = ?`,
      )
      .get(resourceId, fencingToken);
    if (row === undefined) throw new StaleLeaseError(resourceId);
    const lease = LeaseSchema.parse(row);
    if (!leaseIsCurrent(lease, now)) throw new StaleLeaseError(resourceId);
    return lease;
  }

  private readLease(resourceId: string): Lease | undefined {
    const row = this.database
      .prepare(
        `SELECT resource_id AS resourceId, holder_id AS holderId, fencing_token AS fencingToken, expires_at AS expiresAt
         FROM leases WHERE resource_id = ?`,
      )
      .get(resourceId);
    return row === undefined ? undefined : LeaseSchema.parse(row);
  }

  private requireProjection(taskId: string, expectedVersion: number): TaskProjection {
    const row = this.database
      .prepare(
        `SELECT task_id AS taskId, version, state, head_oid AS headOid, updated_at AS updatedAt
         FROM task_projections WHERE task_id = ? AND version = ?`,
      )
      .get(taskId, expectedVersion);
    if (row === undefined) throw new Error(`Task ${taskId} has a stale projection version.`);
    return TaskProjectionSchema.parse(row);
  }

  private assertNoActiveTaskOwner(taskId: string): void {
    const preparation = this.database
      .prepare(
        `SELECT operation_id FROM integration_preparations
         WHERE task_id = ? AND state IN ('preparing', 'conflicted') LIMIT 1`,
      )
      .get(taskId);
    if (preparation !== undefined) throw new Error(`Task ${taskId} has an active preparation.`);
    const operation = this.database
      .prepare(
        `SELECT operation_id FROM integration_operations
         WHERE task_id = ? AND state IN ('prepared', 'publishing') LIMIT 1`,
      )
      .get(taskId);
    if (operation !== undefined) throw new Error(`Task ${taskId} has an active integration.`);
  }

  private readPreparation(operationId: string): PreparationIntent | undefined {
    const row = this.database
      .prepare(
        `SELECT operation_id AS operationId, task_id AS taskId, task_oid AS taskOid,
                target_ref AS targetRef, expected_old_oid AS expectedOldOid, fencing_token AS fencingToken,
                expected_projection_version AS expectedProjectionVersion, worktree_path AS worktreePath,
                retained_ref AS retainedRef, state, created_at AS createdAt
         FROM integration_preparations WHERE operation_id = ?`,
      )
      .get(operationId);
    return row === undefined ? undefined : PreparationIntentSchema.parse(row);
  }

  private requirePreparation(operationId: string): PreparationIntent {
    const preparation = this.readPreparation(operationId);
    if (preparation === undefined) throw new Error(`Preparation ${operationId} was not found.`);
    return preparation;
  }

  private requireMatchingPreparation(
    input: z.infer<typeof PreparationLeaseInputSchema>,
    allowStale: boolean,
  ): PreparationIntent {
    const preparation = this.requirePreparation(input.operationId);
    if (
      preparation.taskId !== input.taskId ||
      preparation.fencingToken !== input.fencingToken ||
      preparation.expectedProjectionVersion !== input.expectedProjectionVersion ||
      (!allowStale && preparation.state === "stale")
    ) {
      throw new StaleLeaseError(input.taskId);
    }
    return preparation;
  }

  private deletePreparation(preparation: PreparationIntent, fencingToken: number): void {
    const result = this.database
      .prepare(
        "DELETE FROM integration_preparations WHERE operation_id = ? AND task_id = ? AND fencing_token = ?",
      )
      .run(preparation.operationId, preparation.taskId, fencingToken);
    if (result.changes !== 1) throw new StaleLeaseError(preparation.taskId);
  }

  private readOperation(operationId: string): IntegrationOperation | undefined {
    const row = this.database
      .prepare(
        `SELECT operation_id AS operationId, task_id AS taskId, target_ref AS targetRef,
                expected_old_oid AS expectedOldOid, prepared_new_oid AS preparedNewOid,
                fencing_token AS fencingToken, state, result_oid AS resultOid,
                error_code AS errorCode, created_at AS createdAt, completed_at AS completedAt
         FROM integration_operations WHERE operation_id = ?`,
      )
      .get(operationId);
    return row === undefined ? undefined : decodeOperation(row);
  }

  private requireOperation(operationId: string): IntegrationOperation {
    const operation = this.readOperation(operationId);
    if (operation === undefined) throw new Error(`Operation ${operationId} was not found.`);
    return operation;
  }

  private acquireLeaseWithPolicy(
    input: z.infer<typeof AcquireLeaseInputSchema>,
    reuseForHolder: boolean,
  ): Lease | null {
    return this.transaction(() => {
      const existing = this.readLease(input.resourceId);
      if (existing !== undefined && leaseIsCurrent(existing, input.now)) {
        return reuseForHolder && existing.holderId === input.holderId ? existing : null;
      }
      const fencingToken = (existing?.fencingToken ?? 0) + 1;
      const expiresAt = leaseExpiry(input.now, input.ttlMs);
      this.database
        .prepare(
          `INSERT INTO leases (resource_id, holder_id, fencing_token, expires_at)
           VALUES (?, ?, ?, ?)
           ON CONFLICT(resource_id) DO UPDATE SET
             holder_id = excluded.holder_id,
             fencing_token = excluded.fencing_token,
             expires_at = excluded.expires_at`,
        )
        .run(input.resourceId, input.holderId, fencingToken, expiresAt);
      return LeaseSchema.parse({
        resourceId: input.resourceId,
        holderId: input.holderId,
        fencingToken,
        expiresAt,
      });
    });
  }

  private transaction<T>(work: () => T): T {
    this.database.exec("BEGIN IMMEDIATE");
    try {
      const result = work();
      this.database.exec("COMMIT");
      return result;
    } catch (error: unknown) {
      this.database.exec("ROLLBACK");
      throw error;
    }
  }

  private async asyncTransaction<T>(work: () => Promise<T>): Promise<T> {
    this.database.exec("BEGIN IMMEDIATE");
    try {
      const result = await work();
      this.database.exec("COMMIT");
      return result;
    } catch (error: unknown) {
      this.database.exec("ROLLBACK");
      throw error;
    }
  }
}

function leaseExpiry(now: string, ttlMs: number): string {
  return new Date(Date.parse(now) + ttlMs).toISOString();
}

function leaseIsCurrent(lease: Lease, now: string): boolean {
  return Date.parse(lease.expiresAt) > Date.parse(now);
}

function decodeOperation(row: unknown): IntegrationOperation {
  const { errorCode: _errorCode, resultOid: _resultOid, ...operation } = StoredOperationSchema.parse(row);
  return IntegrationOperationSchema.parse(operation);
}

function samePreparedOperation(existing: IntegrationOperation, requested: IntegrationOperation): boolean {
  return (
    existing.taskId === requested.taskId &&
    existing.targetRef === requested.targetRef &&
    existing.expectedOldOid === requested.expectedOldOid &&
    existing.preparedNewOid === requested.preparedNewOid &&
    existing.fencingToken === requested.fencingToken &&
    existing.createdAt === requested.createdAt
  );
}

function samePreparation(existing: PreparationIntent, requested: PreparationIntent): boolean {
  return (
    existing.taskId === requested.taskId &&
    existing.taskOid === requested.taskOid &&
    existing.targetRef === requested.targetRef &&
    existing.expectedOldOid === requested.expectedOldOid &&
    existing.fencingToken === requested.fencingToken &&
    existing.expectedProjectionVersion === requested.expectedProjectionVersion &&
    existing.worktreePath === requested.worktreePath &&
    existing.retainedRef === requested.retainedRef &&
    existing.createdAt === requested.createdAt
  );
}

function matchesPreparation(preparation: PreparationIntent, operation: IntegrationOperation): boolean {
  return (
    preparation.operationId === operation.operationId &&
    preparation.taskId === operation.taskId &&
    preparation.targetRef === operation.targetRef &&
    preparation.expectedOldOid === operation.expectedOldOid &&
    preparation.fencingToken === operation.fencingToken
  );
}
