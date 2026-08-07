import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { StaleLeaseError, type Lease } from "./lease.js";
import { StateStore } from "./state-store.js";

const STAGE_ROOT = resolve(import.meta.dirname, "../../../tmp/stage0");
const OLD_OID = "1111111111111111111111111111111111111111";
const NEW_OID = "2222222222222222222222222222222222222222";
const ANOTHER_OID = "3333333333333333333333333333333333333333";
const OPENED_AT = "2026-08-06T00:00:00.000Z";
const EXPIRED_AT = "2026-08-06T00:00:02.000Z";

const stores: StateStore[] = [];
const roots = new Set<string>();

afterEach(async () => {
  for (const store of stores.splice(0)) store.close();
  await Promise.all([...roots].map(async (root) => await rm(root, { recursive: true, force: true })));
  roots.clear();
});

async function openStore(): Promise<StateStore> {
  const path = await createStatePath("sssf-stage0-p3-state-");
  const store = new StateStore(path);
  stores.push(store);
  return store;
}

async function createStatePath(prefix: string): Promise<string> {
  await mkdir(STAGE_ROOT, { recursive: true });
  const root = await mkdtemp(join(STAGE_ROOT, prefix));
  roots.add(root);
  return join(root, "state.sqlite");
}

function preparedOperation(taskId: string, fencingToken: number, preparedNewOid = NEW_OID) {
  return {
    operationId: randomUUID(),
    taskId,
    targetRef: "refs/heads/integration/main",
    expectedOldOid: OLD_OID,
    preparedNewOid,
    fencingToken,
    state: "prepared",
    createdAt: OPENED_AT,
    completedAt: null,
  };
}

function requireLease(lease: Lease | null): Lease {
  if (lease === null) throw new Error("Expected the task lease to be available.");
  return lease;
}

function initializeTask(store: StateStore, taskId: string, fencingToken: number): void {
  store.compareAndUpdateTask({
    taskId,
    expectedVersion: 0,
    fencingToken,
    state: "pending",
    headOid: OLD_OID,
    now: OPENED_AT,
  });
}

function deferred<T>(): { readonly promise: Promise<T>; readonly resolve: (value: T) => void } {
  let complete: ((value: T) => void) | undefined;
  const promise = new Promise<T>((resolve) => {
    complete = resolve;
  });
  return {
    promise,
    resolve(value: T): void {
      if (complete === undefined) throw new Error("Deferred promise was not initialized.");
      complete(value);
    },
  };
}

describe("durable integration state store", () => {
  it("issues a higher fencing token after a task lease expires", async () => {
    const store = await openStore();

    const first = store.acquireLease({
      resourceId: "task-1",
      holderId: "worker-a",
      now: OPENED_AT,
      ttlMs: 1_000,
    });
    const second = store.acquireLease({
      resourceId: "task-1",
      holderId: "worker-b",
      now: EXPIRED_AT,
      ttlMs: 1_000,
    });

    expect(first?.fencingToken).toBe(1);
    expect(second?.fencingToken).toBe(2);
  });

  it("rejects a writer whose fencing token is no longer current", async () => {
    const store = await openStore();
    const first = store.acquireLease({
      resourceId: "task-1",
      holderId: "worker-a",
      now: OPENED_AT,
      ttlMs: 1_000,
    });
    const firstLease = requireLease(first);
    initializeTask(store, "task-1", firstLease.fencingToken);
    const second = store.acquireLease({
      resourceId: "task-1",
      holderId: "worker-b",
      now: EXPIRED_AT,
      ttlMs: 1_000,
    });
    expect(requireLease(second).fencingToken).toBe(2);

    expect(() =>
      store.compareAndUpdateTask({
        taskId: "task-1",
        expectedVersion: 1,
        fencingToken: firstLease.fencingToken,
        state: "integrating",
        headOid: NEW_OID,
        now: EXPIRED_AT,
      }),
    ).toThrow(StaleLeaseError);
  });

  it("rejects a stale expected projection version", async () => {
    const store = await openStore();
    const lease = store.acquireLease({
      resourceId: "task-1",
      holderId: "worker-a",
      now: OPENED_AT,
      ttlMs: 10_000,
    });
    const fencingToken = requireLease(lease).fencingToken;
    initializeTask(store, "task-1", fencingToken);
    const updated = store.compareAndUpdateTask({
      taskId: "task-1",
      expectedVersion: 1,
      fencingToken,
      state: "integrating",
      headOid: NEW_OID,
      now: OPENED_AT,
    });

    expect(updated.version).toBe(2);
    expect(() =>
      store.compareAndUpdateTask({
        taskId: "task-1",
        expectedVersion: 1,
        fencingToken,
        state: "failed",
        headOid: OLD_OID,
        now: OPENED_AT,
      }),
    ).toThrow("stale projection version");
  });

  it("rebuilds a deleted task projection from append-only events", async () => {
    const path = await createStatePath("sssf-stage0-p3-event-rebuild-");
    const store = new StateStore(path);
    stores.push(store);
    const lease = requireLease(
      store.acquireLease({ resourceId: "task-1", holderId: "worker-a", now: OPENED_AT, ttlMs: 10_000 }),
    );
    initializeTask(store, "task-1", lease.fencingToken);
    const expected = store.compareAndUpdateTask({
      taskId: "task-1",
      expectedVersion: 1,
      fencingToken: lease.fencingToken,
      state: "integrating",
      headOid: NEW_OID,
      now: EXPIRED_AT,
    });
    const database = new DatabaseSync(path);

    expect(
      database
        .prepare(
          `SELECT task_id AS taskId, version, state, head_oid AS headOid, occurred_at AS occurredAt
           FROM task_events ORDER BY version`,
        )
        .all(),
    ).toEqual([
      { taskId: "task-1", version: 1, state: "pending", headOid: OLD_OID, occurredAt: OPENED_AT },
      { taskId: "task-1", version: 2, state: "integrating", headOid: NEW_OID, occurredAt: EXPIRED_AT },
    ]);
    expect(() => database.prepare("UPDATE task_events SET state = 'failed'").run()).toThrow("append-only");
    expect(() => database.prepare("DELETE FROM task_events").run()).toThrow("append-only");
    database.prepare("DELETE FROM task_projections WHERE task_id = ?").run("task-1");
    database.close();

    expect(store.findTaskProjection("task-1")).toBeUndefined();
    expect(store.rebuildTaskProjection("task-1")).toEqual(expected);
    expect(store.findTaskProjection("task-1")).toEqual(expected);
  });

  it("rejects a migrated event history that starts after version one", async () => {
    const path = await createStatePath("sssf-stage0-p3-event-gap-");
    const database = new DatabaseSync(path);
    database.exec(`
      CREATE TABLE task_projections (
        task_id TEXT PRIMARY KEY,
        version INTEGER NOT NULL,
        state TEXT NOT NULL,
        head_oid TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
    `);
    database
      .prepare(
        `INSERT INTO task_projections(task_id, version, state, head_oid, updated_at)
         VALUES (?, 3, 'integrating', ?, ?)`,
      )
      .run("task-1", NEW_OID, EXPIRED_AT);
    database.close();
    const store = new StateStore(path);
    stores.push(store);
    const migrated = new DatabaseSync(path);
    migrated.prepare("DELETE FROM task_projections WHERE task_id = ?").run("task-1");
    migrated.close();

    expect(() => store.rebuildTaskProjection("task-1")).toThrow("non-contiguous event history");
    expect(store.findTaskProjection("task-1")).toBeUndefined();
  });

  it("rolls back a projection update when its event cannot be appended", async () => {
    const path = await createStatePath("sssf-stage0-p3-event-rollback-");
    const store = new StateStore(path);
    stores.push(store);
    const lease = requireLease(
      store.acquireLease({ resourceId: "task-1", holderId: "worker-a", now: OPENED_AT, ttlMs: 10_000 }),
    );
    initializeTask(store, "task-1", lease.fencingToken);
    const database = new DatabaseSync(path);
    database.exec(`
      CREATE TRIGGER reject_second_task_event
      BEFORE INSERT ON task_events WHEN NEW.version = 2
      BEGIN SELECT RAISE(ABORT, 'event write failed'); END;
    `);

    expect(() =>
      store.compareAndUpdateTask({
        taskId: "task-1",
        expectedVersion: 1,
        fencingToken: lease.fencingToken,
        state: "integrating",
        headOid: NEW_OID,
        now: EXPIRED_AT,
      }),
    ).toThrow("event write failed");
    expect(store.findTaskProjection("task-1")).toEqual({
      taskId: "task-1",
      version: 1,
      state: "pending",
      headOid: OLD_OID,
      updatedAt: OPENED_AT,
    });
    expect(database.prepare("SELECT COUNT(*) AS count FROM task_events").get()).toEqual({ count: 1 });
    database.close();
  });

  it("accepts a duplicate prepared operation with the same payload", async () => {
    const store = await openStore();
    const lease = store.acquireLease({
      resourceId: "task-1",
      holderId: "worker-a",
      now: OPENED_AT,
      ttlMs: 10_000,
    });
    const fencingToken = requireLease(lease).fencingToken;
    initializeTask(store, "task-1", fencingToken);
    const operation = preparedOperation("task-1", fencingToken);

    const first = store.prepareIntegration({ operation, expectedProjectionVersion: 1, now: OPENED_AT });
    const second = store.prepareIntegration({ operation, expectedProjectionVersion: 1, now: OPENED_AT });

    expect(second).toEqual(first);
  });

  it("rejects a same-lease projection update while a prepared integration owns the task", async () => {
    const store = await openStore();
    const lease = requireLease(
      store.acquireLease({ resourceId: "task-1", holderId: "worker-a", now: OPENED_AT, ttlMs: 10_000 }),
    );
    initializeTask(store, "task-1", lease.fencingToken);
    store.prepareIntegration({
      operation: preparedOperation("task-1", lease.fencingToken),
      expectedProjectionVersion: 1,
      now: OPENED_AT,
    });

    expect(() =>
      store.compareAndUpdateTask({
        taskId: "task-1",
        expectedVersion: 1,
        fencingToken: lease.fencingToken,
        state: "integrating",
        headOid: NEW_OID,
        now: OPENED_AT,
      }),
    ).toThrow("active integration");
  });

  it("rejects an operation id reused with a different prepared OID", async () => {
    const store = await openStore();
    const lease = store.acquireLease({
      resourceId: "task-1",
      holderId: "worker-a",
      now: OPENED_AT,
      ttlMs: 10_000,
    });
    const fencingToken = requireLease(lease).fencingToken;
    initializeTask(store, "task-1", fencingToken);
    const operation = preparedOperation("task-1", fencingToken);
    store.prepareIntegration({ operation, expectedProjectionVersion: 1, now: OPENED_AT });

    expect(() =>
      store.prepareIntegration({
        operation: { ...operation, preparedNewOid: ANOTHER_OID },
        expectedProjectionVersion: 1,
        now: OPENED_AT,
      }),
    ).toThrow("different payload");
  });

  it("reconstructs pending operations after a process restart", async () => {
    const path = await createStatePath("sssf-stage0-p3-restart-");
    const firstStore = new StateStore(path);
    const lease = firstStore.acquireLease({
      resourceId: "task-1",
      holderId: "worker-a",
      now: OPENED_AT,
      ttlMs: 10_000,
    });
    const fencingToken = requireLease(lease).fencingToken;
    initializeTask(firstStore, "task-1", fencingToken);
    const operation = preparedOperation("task-1", fencingToken);
    firstStore.prepareIntegration({ operation, expectedProjectionVersion: 1, now: OPENED_AT });
    firstStore.close();

    const restartedStore = new StateStore(path);
    stores.push(restartedStore);

    expect(restartedStore.listRecoverable()).toEqual([operation]);
  });

  it("rejects an unknown durable operation state during recovery", async () => {
    const path = await createStatePath("sssf-stage0-p3-invalid-state-");
    const store = new StateStore(path);
    stores.push(store);
    const lease = store.acquireLease({
      resourceId: "task-1",
      holderId: "worker-a",
      now: OPENED_AT,
      ttlMs: 10_000,
    });
    const fencingToken = requireLease(lease).fencingToken;
    initializeTask(store, "task-1", fencingToken);
    const operation = preparedOperation("task-1", fencingToken);
    store.prepareIntegration({ operation, expectedProjectionVersion: 1, now: OPENED_AT });
    const database = new DatabaseSync(path);
    database.prepare("UPDATE integration_operations SET state = 'unknown-state' WHERE operation_id = ?").run(operation.operationId);
    database.close();

    expect(() => store.listRecoverable()).toThrow();
  });

  it("coordinates publication under the immediate transaction lock", async () => {
    const path = await createStatePath("sssf-stage0-p3-publication-");
    const store = new StateStore(path);
    const competingStore = new StateStore(path, 25);
    stores.push(store, competingStore);
    const lease = store.acquireLease({
      resourceId: "task-1",
      holderId: "worker-a",
      now: OPENED_AT,
      ttlMs: 1_000,
    });
    const fencingToken = requireLease(lease).fencingToken;
    initializeTask(store, "task-1", fencingToken);
    const operation = preparedOperation("task-1", fencingToken);
    store.prepareIntegration({ operation, expectedProjectionVersion: 1, now: OPENED_AT });
    store.markPublishing({
      operationId: operation.operationId,
      taskId: operation.taskId,
      fencingToken,
      expectedProjectionVersion: 1,
      now: OPENED_AT,
    });
    const callbackStarted = deferred<void>();
    const callbackResult = deferred<{ readonly state: "succeeded"; readonly currentOid: string }>();
    const coordinated = store.coordinatePublication(
      {
        operationId: operation.operationId,
        taskId: operation.taskId,
        fencingToken,
        expectedProjectionVersion: 1,
        now: OPENED_AT,
      },
      async () => {
        callbackStarted.resolve();
        return await callbackResult.promise;
      },
    );
    await callbackStarted.promise;

    expect(() =>
      competingStore.acquireLease({
        resourceId: "task-1",
        holderId: "worker-b",
        now: EXPIRED_AT,
        ttlMs: 1_000,
      }),
    ).toThrow(/database is locked/u);
    callbackResult.resolve({ state: "succeeded", currentOid: NEW_OID });

    expect(await coordinated).toMatchObject({ state: "succeeded", completedAt: OPENED_AT });
    expect(store.listRecoverable()).toEqual([]);
    const database = new DatabaseSync(path);
    expect(database.prepare("SELECT fencing_token AS fencingToken FROM leases WHERE resource_id = ?").get("task-1")).toEqual({ fencingToken: 1 });
    expect(database.prepare("SELECT state, result_oid AS resultOid, completed_at AS completedAt FROM integration_operations WHERE operation_id = ?").get(operation.operationId)).toEqual({
      state: "succeeded",
      resultOid: NEW_OID,
      completedAt: OPENED_AT,
    });
    expect(database.prepare("SELECT state, version, head_oid AS headOid FROM task_projections WHERE task_id = ?").get("task-1")).toEqual({
      state: "succeeded",
      version: 2,
      headOid: NEW_OID,
    });
    database.close();
  });

  it("keeps the publishing operation recoverable when publication throws", async () => {
    const store = await openStore();
    const lease = store.acquireLease({
      resourceId: "task-1",
      holderId: "worker-a",
      now: OPENED_AT,
      ttlMs: 10_000,
    });
    const fencingToken = requireLease(lease).fencingToken;
    initializeTask(store, "task-1", fencingToken);
    const operation = preparedOperation("task-1", fencingToken);
    store.prepareIntegration({ operation, expectedProjectionVersion: 1, now: OPENED_AT });
    const publishing = store.markPublishing({
      operationId: operation.operationId,
      taskId: operation.taskId,
      fencingToken,
      expectedProjectionVersion: 1,
      now: OPENED_AT,
    });

    await expect(
      store.coordinatePublication(
        {
          operationId: operation.operationId,
          taskId: operation.taskId,
          fencingToken,
          expectedProjectionVersion: 1,
          now: OPENED_AT,
        },
        async () => {
          throw new Error("ref update failpoint");
        },
      ),
    ).rejects.toThrow("ref update failpoint");

    expect(store.listRecoverable()).toEqual([publishing]);
  });

  it("rolls back a prepared recovery claim when publication cannot read fresh repository state", async () => {
    const store = await openStore();
    const lease = requireLease(
      store.acquireLease({ resourceId: "task-1", holderId: "worker-a", now: OPENED_AT, ttlMs: 10_000 }),
    );
    initializeTask(store, "task-1", lease.fencingToken);
    const operation = preparedOperation("task-1", lease.fencingToken);
    store.prepareIntegration({ operation, expectedProjectionVersion: 1, now: OPENED_AT });

    await expect(
      store.coordinatePublication(
        {
          operationId: operation.operationId,
          taskId: operation.taskId,
          fencingToken: lease.fencingToken,
          expectedProjectionVersion: 1,
          now: OPENED_AT,
        },
        async () => {
          throw new Error("fresh target unavailable");
        },
      ),
    ).rejects.toThrow("fresh target unavailable");

    expect(store.findIntegration(operation.operationId)).toEqual(operation);
    expect(store.findTaskProjection("task-1")).toMatchObject({ state: "pending", version: 1, headOid: OLD_OID });
  });

  it("keeps publishing recoverable when a conflict callback reports the expected old OID", async () => {
    const path = await createStatePath("sssf-stage0-p3-safe-retry-");
    const store = new StateStore(path);
    stores.push(store);
    const lease = store.acquireLease({
      resourceId: "task-1",
      holderId: "worker-a",
      now: OPENED_AT,
      ttlMs: 10_000,
    });
    const fencingToken = requireLease(lease).fencingToken;
    initializeTask(store, "task-1", fencingToken);
    const operation = preparedOperation("task-1", fencingToken);
    store.prepareIntegration({ operation, expectedProjectionVersion: 1, now: OPENED_AT });
    const publishing = store.markPublishing({
      operationId: operation.operationId,
      taskId: operation.taskId,
      fencingToken,
      expectedProjectionVersion: 1,
      now: OPENED_AT,
    });

    await expect(
      store.coordinatePublication(
        {
          operationId: operation.operationId,
          taskId: operation.taskId,
          fencingToken,
          expectedProjectionVersion: 1,
          now: OPENED_AT,
        },
        async () => ({ state: "conflicted", currentOid: OLD_OID }),
      ),
    ).rejects.toThrow("expected old OID");

    expect(store.listRecoverable()).toEqual([publishing]);
    const database = new DatabaseSync(path);
    expect(database.prepare("SELECT state, version, head_oid AS headOid FROM task_projections WHERE task_id = ?").get("task-1")).toEqual({
      state: "pending",
      version: 1,
      headOid: OLD_OID,
    });
    database.close();
  });
});
