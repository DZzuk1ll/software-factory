import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import {
  DurableOperationSchema,
  EffectReceiptSchema,
  EventSchema,
  LeaseSchema,
  PhaseSchema,
  RunSchema,
  TaskSchema,
  type DurableOperation,
  type EffectReceipt,
  type Event,
  type Lease,
  type Phase,
  type Run,
  type Task,
} from "../../domain/src/index.js";
import { z } from "zod";
import { decodeJsonSafe, parseJsonSafe, stringifyJsonSafe } from "./json.js";
import { migrate } from "./migrations.js";

const CreateTaskWithRunSchema = z
  .object({ task: TaskSchema, run: RunSchema, eventDetails: z.unknown().optional() })
  .strict()
  .superRefine((value, context) => {
    if (value.task.version !== 1) context.addIssue({ code: "custom", message: "A new Task must start at version 1." });
    if (value.run.version !== 1) context.addIssue({ code: "custom", message: "A new Run must start at version 1." });
    if (value.run.taskId !== value.task.id) context.addIssue({ code: "custom", message: "Run must belong to Task." });
  });

const UpdateTaskSchema = z
  .object({
    taskId: z.uuid(),
    expectedVersion: z.number().int().positive(),
    status: TaskSchema.shape.status,
    updatedAt: TaskSchema.shape.updatedAt,
    eventDetails: z.unknown().optional(),
  })
  .strict();

const PrepareOperationSchema = z
  .object({
    operation: DurableOperationSchema,
    expectedPhaseVersion: z.number().int().positive().optional(),
    phaseStatus: PhaseSchema.shape.status.optional(),
    updatedAt: PhaseSchema.shape.updatedAt.optional(),
  })
  .strict()
  .superRefine((value, context) => {
    if (value.operation.status !== "prepared") {
      context.addIssue({ code: "custom", message: "A new operation must be prepared." });
    }
    const phaseUpdateFields = [value.expectedPhaseVersion, value.phaseStatus, value.updatedAt];
    if (phaseUpdateFields.some((entry) => entry !== undefined) && phaseUpdateFields.some((entry) => entry === undefined)) {
      context.addIssue({ code: "custom", message: "Phase CAS fields must be supplied together." });
    }
  });

const AcquireDaemonLeaseSchema = z
  .object({
    resourceId: z.uuid(),
    ownerId: z.uuid(),
    now: z.iso.datetime(),
    ttlMs: z.number().int().positive(),
  })
  .strict();

const TaskRowSchema = z.object({
  id: z.string(),
  goal: z.string(),
  status: z.string(),
  version: z.number(),
  created_at: z.string(),
  updated_at: z.string(),
});

const RunRowSchema = z.object({
  id: z.string(),
  task_id: z.string(),
  manifest_id: z.string(),
  parent_run_id: z.string().nullable(),
  status: z.string(),
  version: z.number(),
  created_at: z.string(),
  updated_at: z.string(),
});

const EventRowSchema = z.object({
  id: z.string(),
  aggregate_type: z.string(),
  aggregate_id: z.string(),
  sequence: z.number(),
  type: z.string(),
  occurred_at: z.string(),
  payload_json: z.string(),
});

const PhaseRowSchema = z.object({
  id: z.string(),
  run_id: z.string(),
  node_key: z.string(),
  status: z.string(),
  attempt: z.number(),
  version: z.number(),
  created_at: z.string(),
  updated_at: z.string(),
});

const OperationRowSchema = z.object({
  id: z.string(),
  run_id: z.string(),
  phase_id: z.string().nullable(),
  attempt_id: z.string(),
  kind: z.string(),
  idempotency_key: z.string(),
  intent_hash: z.string(),
  status: z.string(),
  fencing_token: z.number(),
  created_at: z.string(),
  updated_at: z.string(),
});

const ReceiptRowSchema = z.object({
  id: z.string(),
  operation_id: z.string(),
  attempt_id: z.string(),
  state: z.string(),
  result_hash: z.string().nullable(),
  error_json: z.string().nullable(),
  observed_at: z.string(),
});

const LeaseRowSchema = z.object({
  id: z.string(),
  resource_type: z.string(),
  resource_id: z.string(),
  owner_id: z.string(),
  fencing_token: z.number(),
  expires_at: z.string(),
  updated_at: z.string(),
});

const JournalModeRowSchema = z.object({ journal_mode: z.string() });
const MigrationRowSchema = z.object({ version: z.number().int().positive() });

export class StaleProjectionError extends Error {
  public constructor(aggregateType: string, aggregateId: string, expectedVersion: number) {
    super(`${aggregateType} ${aggregateId} is not at expected version ${expectedVersion}.`);
    this.name = "StaleProjectionError";
  }
}

export class IntentConflictError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "IntentConflictError";
  }
}

export class StaleFencingError extends Error {
  public constructor(operationId: string) {
    super(`Operation ${operationId} rejected a stale fencing token.`);
    this.name = "StaleFencingError";
  }
}

export interface CreatedTaskWithRun {
  readonly task: Task;
  readonly run: Run;
  readonly taskEvent: Event;
  readonly runEvent: Event;
}

export interface ProjectionRebuildReport {
  readonly tasks: number;
  readonly runs: number;
  readonly phases: number;
}

export class PersistenceStore {
  readonly #database: DatabaseSync;
  public readonly databasePath: string;

  public constructor(path: string, busyTimeoutMs = 5_000) {
    const timeout = z.number().int().positive().parse(busyTimeoutMs);
    this.databasePath = path;
    this.#database = new DatabaseSync(path, { enableForeignKeyConstraints: true, timeout });
    this.#database.exec(`PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA synchronous = FULL; PRAGMA busy_timeout = ${timeout};`);
    migrate(this.#database);
  }

  public close(): void {
    this.#database.close();
  }

  public journalMode(): string {
    const row = this.#database.prepare("PRAGMA journal_mode").get();
    return JournalModeRowSchema.parse(row).journal_mode;
  }

  public appliedMigrations(): readonly number[] {
    return this.#database
      .prepare("SELECT version FROM schema_migrations ORDER BY version")
      .all()
      .map((row) => MigrationRowSchema.parse(row).version);
  }

  public createTaskWithRun(value: unknown): CreatedTaskWithRun {
    const input = CreateTaskWithRunSchema.parse(value);
    const details = decodeJsonSafe(input.eventDetails ?? {});
    return this.#transaction(() => {
      this.#database
        .prepare("INSERT INTO tasks(id, goal, status, version, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)")
        .run(input.task.id, input.task.goal, input.task.status, input.task.version, input.task.createdAt, input.task.updatedAt);
      this.#database
        .prepare(
          `INSERT INTO runs(id, task_id, manifest_id, parent_run_id, status, version, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          input.run.id,
          input.run.taskId,
          input.run.manifestId,
          input.run.parentRunId ?? null,
          input.run.status,
          input.run.version,
          input.run.createdAt,
          input.run.updatedAt,
        );
      const taskEvent = this.#appendEvent("task", input.task.id, 1, "task.created", input.task.createdAt, {
        projection: input.task,
        details,
      });
      const runEvent = this.#appendEvent("run", input.run.id, 1, "run.created", input.run.createdAt, {
        projection: input.run,
        details,
      });
      return { task: input.task, run: input.run, taskEvent, runEvent };
    });
  }

  public updateTask(value: unknown): Task {
    const input = UpdateTaskSchema.parse(value);
    const details = decodeJsonSafe(input.eventDetails ?? {});
    return this.#transaction(() => {
      const result = this.#database
        .prepare(
          `UPDATE tasks SET status = ?, version = version + 1, updated_at = ?
           WHERE id = ? AND version = ?`,
        )
        .run(input.status, input.updatedAt, input.taskId, input.expectedVersion);
      if (result.changes !== 1) throw new StaleProjectionError("Task", input.taskId, input.expectedVersion);
      const task = this.#requireTask(input.taskId);
      this.#appendEvent("task", task.id, task.version, "task.status-changed", input.updatedAt, { projection: task, details });
      return task;
    });
  }

  public createPhase(value: unknown): Phase {
    const phase = PhaseSchema.parse(value);
    if (phase.version !== 1) throw new Error("A new Phase must start at version 1.");
    return this.#transaction(() => {
      this.#database
        .prepare(
          `INSERT INTO phases(id, run_id, node_key, status, attempt, version, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          phase.id,
          phase.runId,
          phase.nodeKey,
          phase.status,
          phase.attempt,
          phase.version,
          phase.createdAt,
          phase.updatedAt,
        );
      this.#appendEvent("phase", phase.id, 1, "phase.created", phase.createdAt, { projection: phase });
      return phase;
    });
  }

  public acquireDaemonLease(value: unknown): Lease {
    const input = AcquireDaemonLeaseSchema.parse(value);
    return this.#transaction(() => {
      const currentRow = this.#database.prepare("SELECT * FROM leases WHERE resource_id = ?").get(input.resourceId);
      const fencingToken = currentRow === undefined ? 1 : parseLeaseRow(currentRow).fencingToken + 1;
      const expiresAt = new Date(Date.parse(input.now) + input.ttlMs).toISOString();
      if (currentRow === undefined) {
        this.#database
          .prepare(
            `INSERT INTO leases(id, resource_type, resource_id, owner_id, fencing_token, expires_at, updated_at)
             VALUES (?, 'daemon', ?, ?, ?, ?, ?)`,
          )
          .run(randomUUID(), input.resourceId, input.ownerId, fencingToken, expiresAt, input.now);
      } else {
        this.#database
          .prepare(
            `UPDATE leases SET owner_id = ?, fencing_token = ?, expires_at = ?, updated_at = ?
             WHERE resource_id = ?`,
          )
          .run(input.ownerId, fencingToken, expiresAt, input.now, input.resourceId);
      }
      return this.#requireLease(input.resourceId);
    });
  }

  public adoptOperation(operationId: string, authority: unknown, updatedAt: string): DurableOperation {
    const lease = LeaseSchema.parse(authority);
    z.iso.datetime().parse(updatedAt);
    return this.#transaction(() => {
      const currentLease = this.#requireLease(lease.resourceId);
      if (
        currentLease.id !== lease.id ||
        currentLease.ownerId !== lease.ownerId ||
        currentLease.fencingToken !== lease.fencingToken ||
        Date.parse(currentLease.expiresAt) <= Date.parse(updatedAt)
      ) {
        throw new StaleFencingError(operationId);
      }
      const result = this.#database
        .prepare(
          `UPDATE durable_operations SET fencing_token = ?, updated_at = ?
           WHERE id = ? AND status IN ('prepared', 'dispatched')`,
        )
        .run(lease.fencingToken, updatedAt, operationId);
      if (result.changes !== 1) throw new Error(`Operation ${operationId} is not recoverable.`);
      return this.#requireOperation(operationId);
    });
  }

  public prepareOperation(value: unknown): DurableOperation {
    const input = PrepareOperationSchema.parse(value);
    return this.#transaction(() => {
      const existingById = this.getOperation(input.operation.id);
      if (existingById !== undefined) {
        if (sameOperationIntent(existingById, input.operation)) return existingById;
        throw new IntentConflictError(`Operation ${input.operation.id} was reused with a different intent.`);
      }
      const existingByKey = this.#operationByIdempotencyKey(input.operation.idempotencyKey);
      if (existingByKey !== undefined) {
        throw new IntentConflictError(`Idempotency key ${input.operation.idempotencyKey} was reused with a different operation.`);
      }
      if (
        input.expectedPhaseVersion !== undefined &&
        input.phaseStatus !== undefined &&
        input.updatedAt !== undefined &&
        input.operation.phaseId !== null
      ) {
        const result = this.#database
          .prepare(
            `UPDATE phases SET status = ?, version = version + 1, updated_at = ?
             WHERE id = ? AND version = ? AND run_id = ?`,
          )
          .run(
            input.phaseStatus,
            input.updatedAt,
            input.operation.phaseId,
            input.expectedPhaseVersion,
            input.operation.runId,
          );
        if (result.changes !== 1) {
          throw new StaleProjectionError("Phase", input.operation.phaseId, input.expectedPhaseVersion);
        }
        const phase = this.#requirePhase(input.operation.phaseId);
        this.#appendEvent("phase", phase.id, phase.version, "phase.status-changed", input.updatedAt, { projection: phase });
      }
      this.#database
        .prepare(
          `INSERT INTO durable_operations(
             id, run_id, phase_id, attempt_id, kind, idempotency_key, intent_hash,
             status, fencing_token, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          input.operation.id,
          input.operation.runId,
          input.operation.phaseId,
          input.operation.attemptId,
          input.operation.kind,
          input.operation.idempotencyKey,
          input.operation.intentHash,
          input.operation.status,
          input.operation.fencingToken,
          input.operation.createdAt,
          input.operation.updatedAt,
        );
      this.#appendEvent("operation", input.operation.id, 1, "operation.prepared", input.operation.createdAt, {
        projection: input.operation,
      });
      return input.operation;
    });
  }

  public markOperationDispatched(operationId: string, fencingToken: number, updatedAt: string): DurableOperation {
    return this.#transitionOperation(operationId, fencingToken, "prepared", "dispatched", updatedAt, "operation.dispatched", {});
  }

  public markOperationOutcomeUnknown(
    operationId: string,
    fencingToken: number,
    updatedAt: string,
    details: unknown,
  ): DurableOperation {
    return this.#transitionOperation(
      operationId,
      fencingToken,
      "dispatched",
      "outcome_unknown",
      updatedAt,
      "operation.outcome-unknown",
      decodeJsonSafe(details),
    );
  }

  public recordReceipt(value: unknown): DurableOperation {
    const receipt = EffectReceiptSchema.parse(value);
    return this.#transaction(() => {
      const existingReceipt = this.#database.prepare("SELECT * FROM effect_receipts WHERE id = ?").get(receipt.id);
      if (existingReceipt !== undefined) {
        EffectReceiptSchema.parse(parseReceiptRow(existingReceipt));
        return this.#requireOperation(receipt.operationId);
      }
      const operation = this.#requireOperation(receipt.operationId);
      if (operation.attemptId !== receipt.attemptId) throw new IntentConflictError("Receipt attempt does not match operation.");
      this.#database
        .prepare(
          `INSERT INTO effect_receipts(id, operation_id, attempt_id, state, result_hash, error_json, observed_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          receipt.id,
          receipt.operationId,
          receipt.attemptId,
          receipt.state,
          receipt.state === "succeeded" ? receipt.resultHash : null,
          receipt.state === "failed" ? stringifyJsonSafe(receipt.error) : null,
          receipt.observedAt,
        );
      if (receipt.state !== "succeeded" && receipt.state !== "failed") return operation;
      const nextStatus = receipt.state === "succeeded" ? "succeeded" : "failed";
      const result = this.#database
        .prepare("UPDATE durable_operations SET status = ?, updated_at = ? WHERE id = ? AND status = 'dispatched'")
        .run(nextStatus, receipt.observedAt, receipt.operationId);
      if (result.changes !== 1) throw new Error(`Operation ${receipt.operationId} cannot accept a terminal receipt.`);
      const updated = this.#requireOperation(receipt.operationId);
      const sequence = this.eventsFor("operation", receipt.operationId).length + 1;
      this.#appendEvent(
        "operation",
        receipt.operationId,
        sequence,
        receipt.state === "succeeded" ? "operation.succeeded" : "operation.failed",
        receipt.observedAt,
        { projection: updated, receipt },
      );
      return updated;
    });
  }

  public getPhase(phaseId: string): Phase | undefined {
    const row = this.#database.prepare("SELECT * FROM phases WHERE id = ?").get(phaseId);
    return row === undefined ? undefined : parsePhaseRow(row);
  }

  public getOperation(operationId: string): DurableOperation | undefined {
    const row = this.#database.prepare("SELECT * FROM durable_operations WHERE id = ?").get(operationId);
    return row === undefined ? undefined : parseOperationRow(row);
  }

  public listRecoverableOperations(): readonly DurableOperation[] {
    return this.#database
      .prepare("SELECT * FROM durable_operations WHERE status IN ('prepared', 'dispatched') ORDER BY created_at, id")
      .all()
      .map(parseOperationRow);
  }

  public receiptsFor(operationId: string): readonly EffectReceipt[] {
    return this.#database
      .prepare("SELECT * FROM effect_receipts WHERE operation_id = ? ORDER BY observed_at, id")
      .all(operationId)
      .map(parseReceiptRow);
  }

  public getTask(taskId: string): Task | undefined {
    const row = this.#database.prepare("SELECT * FROM tasks WHERE id = ?").get(taskId);
    return row === undefined ? undefined : parseTaskRow(row);
  }

  public getRun(runId: string): Run | undefined {
    const row = this.#database.prepare("SELECT * FROM runs WHERE id = ?").get(runId);
    return row === undefined ? undefined : parseRunRow(row);
  }

  public eventsFor(aggregateType: string, aggregateId: string): readonly Event[] {
    return this.#database
      .prepare("SELECT * FROM events WHERE aggregate_type = ? AND aggregate_id = ? ORDER BY sequence")
      .all(aggregateType, aggregateId)
      .map(parseEventRow);
  }

  public deleteAndRebuildProjections(): ProjectionRebuildReport {
    return this.#transaction(() => {
      const events = this.#database
        .prepare(
          `SELECT * FROM events WHERE aggregate_type IN ('task', 'run', 'phase')
           ORDER BY aggregate_type, aggregate_id, sequence`,
        )
        .all()
        .map(parseEventRow);
      const latest = new Map<string, Event>();
      for (const event of events) {
        const key = `${event.aggregateType}:${event.aggregateId}`;
        const previous = latest.get(key);
        const expected = previous === undefined ? 1 : previous.sequence + 1;
        if (event.sequence !== expected) throw new Error(`Event history for ${key} is not continuous at ${expected}.`);
        latest.set(key, event);
      }

      const tasks: Task[] = [];
      const runs: Run[] = [];
      const phases: Phase[] = [];
      for (const event of latest.values()) {
        const projection = z.object({ projection: z.unknown() }).parse(event.payload).projection;
        if (event.aggregateType === "task") tasks.push(TaskSchema.parse(projection));
        if (event.aggregateType === "run") runs.push(RunSchema.parse(projection));
        if (event.aggregateType === "phase") phases.push(PhaseSchema.parse(projection));
      }

      this.#database.exec("DELETE FROM phases; DELETE FROM runs; DELETE FROM tasks;");
      const insertTask = this.#database.prepare(
        "INSERT INTO tasks(id, goal, status, version, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
      );
      for (const task of tasks) {
        insertTask.run(task.id, task.goal, task.status, task.version, task.createdAt, task.updatedAt);
      }
      const insertRun = this.#database.prepare(
        `INSERT INTO runs(id, task_id, manifest_id, parent_run_id, status, version, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const run of runs) {
        insertRun.run(
          run.id,
          run.taskId,
          run.manifestId,
          run.parentRunId ?? null,
          run.status,
          run.version,
          run.createdAt,
          run.updatedAt,
        );
      }
      const insertPhase = this.#database.prepare(
        `INSERT INTO phases(id, run_id, node_key, status, attempt, version, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const phase of phases) {
        insertPhase.run(
          phase.id,
          phase.runId,
          phase.nodeKey,
          phase.status,
          phase.attempt,
          phase.version,
          phase.createdAt,
          phase.updatedAt,
        );
      }
      return { tasks: tasks.length, runs: runs.length, phases: phases.length };
    });
  }

  public unsafeUpdateEventForTest(eventId: string): void {
    this.#database.prepare("UPDATE events SET type = type WHERE id = ?").run(eventId);
  }

  #requireTask(taskId: string): Task {
    const task = this.getTask(taskId);
    if (task === undefined) throw new Error(`Task ${taskId} does not exist.`);
    return task;
  }

  #requirePhase(phaseId: string): Phase {
    const phase = this.getPhase(phaseId);
    if (phase === undefined) throw new Error(`Phase ${phaseId} does not exist.`);
    return phase;
  }

  #requireOperation(operationId: string): DurableOperation {
    const operation = this.getOperation(operationId);
    if (operation === undefined) throw new Error(`Operation ${operationId} does not exist.`);
    return operation;
  }

  #requireLease(resourceId: string): Lease {
    const row = this.#database.prepare("SELECT * FROM leases WHERE resource_id = ?").get(resourceId);
    if (row === undefined) throw new Error(`Lease ${resourceId} does not exist.`);
    return parseLeaseRow(row);
  }

  #operationByIdempotencyKey(idempotencyKey: string): DurableOperation | undefined {
    const row = this.#database.prepare("SELECT * FROM durable_operations WHERE idempotency_key = ?").get(idempotencyKey);
    return row === undefined ? undefined : parseOperationRow(row);
  }

  #transitionOperation(
    operationId: string,
    fencingToken: number,
    expectedStatus: string,
    nextStatus: string,
    updatedAt: string,
    eventType: string,
    details: unknown,
  ): DurableOperation {
    z.uuid().parse(operationId);
    z.number().int().positive().parse(fencingToken);
    PhaseSchema.shape.updatedAt.parse(updatedAt);
    const safeDetails = decodeJsonSafe(details);
    return this.#transaction(() => {
      const current = this.#requireOperation(operationId);
      if (current.fencingToken !== fencingToken) throw new StaleFencingError(operationId);
      const result = this.#database
        .prepare("UPDATE durable_operations SET status = ?, updated_at = ? WHERE id = ? AND status = ? AND fencing_token = ?")
        .run(nextStatus, updatedAt, operationId, expectedStatus, fencingToken);
      if (result.changes !== 1) throw new Error(`Operation ${operationId} cannot transition from ${current.status}.`);
      const updated = this.#requireOperation(operationId);
      const sequence = this.eventsFor("operation", operationId).length + 1;
      this.#appendEvent("operation", operationId, sequence, eventType, updatedAt, { projection: updated, details: safeDetails });
      return updated;
    });
  }

  #appendEvent(
    aggregateType: string,
    aggregateId: string,
    sequence: number,
    type: string,
    occurredAt: string,
    payload: unknown,
  ): Event {
    const event = EventSchema.parse({
      id: randomUUID(),
      aggregateType,
      aggregateId,
      sequence,
      type,
      occurredAt,
      payload: decodeJsonSafe(payload),
    });
    this.#database
      .prepare(
        `INSERT INTO events(id, aggregate_type, aggregate_id, sequence, type, occurred_at, payload_json)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(event.id, event.aggregateType, event.aggregateId, event.sequence, event.type, event.occurredAt, stringifyJsonSafe(event.payload));
    return event;
  }

  #transaction<T>(callback: () => T): T {
    this.#database.exec("BEGIN IMMEDIATE");
    try {
      const result = callback();
      this.#database.exec("COMMIT");
      return result;
    } catch (error) {
      this.#database.exec("ROLLBACK");
      throw error;
    }
  }
}

function parseTaskRow(row: unknown): Task {
  const value = TaskRowSchema.parse(row);
  return TaskSchema.parse({
    id: value.id,
    goal: value.goal,
    status: value.status,
    version: value.version,
    createdAt: value.created_at,
    updatedAt: value.updated_at,
  });
}

function parseRunRow(row: unknown): Run {
  const value = RunRowSchema.parse(row);
  return RunSchema.parse({
    id: value.id,
    taskId: value.task_id,
    manifestId: value.manifest_id,
    ...(value.parent_run_id === null ? {} : { parentRunId: value.parent_run_id }),
    status: value.status,
    version: value.version,
    createdAt: value.created_at,
    updatedAt: value.updated_at,
  });
}

function parseEventRow(row: unknown): Event {
  const value = EventRowSchema.parse(row);
  const payload = parseJsonSafe(value.payload_json);
  if (payload === null || Array.isArray(payload) || typeof payload !== "object") {
    throw new Error("Stored event payload must be a JSON object.");
  }
  return EventSchema.parse({
    id: value.id,
    aggregateType: value.aggregate_type,
    aggregateId: value.aggregate_id,
    sequence: value.sequence,
    type: value.type,
    occurredAt: value.occurred_at,
    payload,
  });
}

function parsePhaseRow(row: unknown): Phase {
  const value = PhaseRowSchema.parse(row);
  return PhaseSchema.parse({
    id: value.id,
    runId: value.run_id,
    nodeKey: value.node_key,
    status: value.status,
    attempt: value.attempt,
    version: value.version,
    createdAt: value.created_at,
    updatedAt: value.updated_at,
  });
}

function parseOperationRow(row: unknown): DurableOperation {
  const value = OperationRowSchema.parse(row);
  return DurableOperationSchema.parse({
    id: value.id,
    runId: value.run_id,
    phaseId: value.phase_id,
    attemptId: value.attempt_id,
    kind: value.kind,
    idempotencyKey: value.idempotency_key,
    intentHash: value.intent_hash,
    status: value.status,
    fencingToken: value.fencing_token,
    createdAt: value.created_at,
    updatedAt: value.updated_at,
  });
}

function parseReceiptRow(row: unknown): EffectReceipt {
  const value = ReceiptRowSchema.parse(row);
  const common = {
    id: value.id,
    operationId: value.operation_id,
    attemptId: value.attempt_id,
    observedAt: value.observed_at,
  };
  if (value.state === "succeeded") return EffectReceiptSchema.parse({ ...common, state: value.state, resultHash: value.result_hash });
  if (value.state === "failed") {
    return EffectReceiptSchema.parse({
      ...common,
      state: value.state,
      error: value.error_json === null ? null : parseJsonSafe(value.error_json),
    });
  }
  return EffectReceiptSchema.parse({ ...common, state: value.state });
}

function parseLeaseRow(row: unknown): Lease {
  const value = LeaseRowSchema.parse(row);
  return LeaseSchema.parse({
    id: value.id,
    resourceType: value.resource_type,
    resourceId: value.resource_id,
    ownerId: value.owner_id,
    fencingToken: value.fencing_token,
    expiresAt: value.expires_at,
    updatedAt: value.updated_at,
  });
}

function sameOperationIntent(left: DurableOperation, right: DurableOperation): boolean {
  return (
    left.id === right.id &&
    left.runId === right.runId &&
    left.phaseId === right.phaseId &&
    left.attemptId === right.attemptId &&
    left.kind === right.kind &&
    left.idempotencyKey === right.idempotencyKey &&
    left.intentHash === right.intentHash &&
    left.fencingToken === right.fencingToken
  );
}
