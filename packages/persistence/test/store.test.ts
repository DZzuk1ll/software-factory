import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { PersistenceStore, StaleProjectionError } from "../src/index.js";

const roots: string[] = [];

function openStore(): PersistenceStore {
  const ownedTmp = join(process.cwd(), "tmp", "product");
  mkdirSync(ownedTmp, { recursive: true });
  const root = mkdtempSync(join(ownedTmp, "persistence-"));
  roots.push(root);
  return new PersistenceStore(join(root, "runtime.sqlite"));
}

const taskId = "00000000-0000-4000-8000-000000000001";
const runId = "00000000-0000-4000-8000-000000000002";
const now = "2026-08-06T00:00:00.000Z";

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { force: true, recursive: true });
});

describe("PersistenceStore", () => {
  test("opens in WAL mode and applies forward-only migrations once", () => {
    const store = openStore();
    expect(store.journalMode()).toBe("wal");
    expect(store.appliedMigrations()).toEqual([1, 2]);
    store.close();
  });

  test("atomically creates Task and Run projections with append-only events", () => {
    const store = openStore();
    const result = store.createTaskWithRun({
      task: { id: taskId, goal: "Ship a prototype", status: "active", version: 1, createdAt: now, updatedAt: now },
      run: {
        id: runId,
        taskId,
        manifestId: `sha256:${"a".repeat(64)}`,
        status: "created",
        version: 1,
        createdAt: now,
        updatedAt: now,
      },
    });

    expect(result.task.id).toBe(taskId);
    expect(result.run.taskId).toBe(taskId);
    expect(store.eventsFor("task", taskId).map((event) => event.sequence)).toEqual([1]);
    expect(store.eventsFor("run", runId).map((event) => event.sequence)).toEqual([1]);
    expect(() => store.unsafeUpdateEventForTest(result.taskEvent.id)).toThrow(/append-only/u);
    store.close();
  });

  test("rolls back the whole creation when a SQLite-bound payload is not JSON-safe", () => {
    const store = openStore();
    expect(() =>
      store.createTaskWithRun({
        task: { id: taskId, goal: "Ship", status: "active", version: 1, createdAt: now, updatedAt: now },
        run: {
          id: runId,
          taskId,
          manifestId: `sha256:${"a".repeat(64)}`,
          status: "created",
          version: 1,
          createdAt: now,
          updatedAt: now,
        },
        eventDetails: { invalid: Number.NaN },
      }),
    ).toThrow(/JSON-safe/u);
    expect(store.getTask(taskId)).toBeUndefined();
    expect(store.getRun(runId)).toBeUndefined();
    store.close();
  });

  test("uses CAS and writes the next Task event in the same transaction", () => {
    const store = openStore();
    store.createTaskWithRun({
      task: { id: taskId, goal: "Ship", status: "active", version: 1, createdAt: now, updatedAt: now },
      run: {
        id: runId,
        taskId,
        manifestId: `sha256:${"a".repeat(64)}`,
        status: "created",
        version: 1,
        createdAt: now,
        updatedAt: now,
      },
    });
    const updated = store.updateTask({ taskId, expectedVersion: 1, status: "paused", updatedAt: "2026-08-06T00:00:01.000Z" });
    expect(updated.version).toBe(2);
    expect(store.eventsFor("task", taskId).map((event) => event.sequence)).toEqual([1, 2]);
    expect(() =>
      store.updateTask({ taskId, expectedVersion: 1, status: "completed", updatedAt: "2026-08-06T00:00:02.000Z" }),
    ).toThrow(StaleProjectionError);
    expect(store.getTask(taskId)?.status).toBe("paused");
    expect(store.eventsFor("task", taskId)).toHaveLength(2);
    store.close();
  });
});
