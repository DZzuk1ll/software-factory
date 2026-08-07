import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { IntentConflictError, PersistenceStore, StaleFencingError } from "../src/index.js";

const roots: string[] = [];
const taskId = "00000000-0000-4000-8000-000000000011";
const runId = "00000000-0000-4000-8000-000000000012";
const phaseId = "00000000-0000-4000-8000-000000000013";
const operationId = "00000000-0000-4000-8000-000000000014";
const attemptId = "00000000-0000-4000-8000-000000000015";
const now = "2026-08-06T00:00:00.000Z";

function openStore(): PersistenceStore {
  const ownedTmp = join(process.cwd(), "tmp", "product");
  mkdirSync(ownedTmp, { recursive: true });
  const root = mkdtempSync(join(ownedTmp, "operations-"));
  roots.push(root);
  const store = new PersistenceStore(join(root, "runtime.sqlite"));
  store.createTaskWithRun({
    task: { id: taskId, goal: "Ship", status: "active", version: 1, createdAt: now, updatedAt: now },
    run: {
      id: runId,
      taskId,
      manifestId: `sha256:${"a".repeat(64)}`,
      status: "running",
      version: 1,
      createdAt: now,
      updatedAt: now,
    },
  });
  store.createPhase({
    id: phaseId,
    runId,
    nodeKey: "implement",
    status: "pending",
    attempt: 1,
    version: 1,
    createdAt: now,
    updatedAt: now,
  });
  return store;
}

function operation(fencingToken = 1) {
  return {
    id: operationId,
    runId,
    phaseId,
    attemptId,
    kind: "tool.write-file",
    idempotencyKey: "write:README.md",
    intentHash: `sha256:${"b".repeat(64)}`,
    status: "prepared",
    fencingToken,
    createdAt: now,
    updatedAt: now,
  } as const;
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { force: true, recursive: true });
});

describe("durable operation ledger", () => {
  test("persists intent, phase CAS and events atomically before dispatch", () => {
    const store = openStore();
    const prepared = store.prepareOperation({
      operation: operation(),
      expectedPhaseVersion: 1,
      phaseStatus: "running",
      updatedAt: "2026-08-06T00:00:01.000Z",
    });

    expect(prepared.status).toBe("prepared");
    expect(store.getPhase(phaseId)).toMatchObject({ status: "running", version: 2 });
    expect(store.eventsFor("operation", operationId).map((event) => event.type)).toEqual(["operation.prepared"]);
    expect(store.eventsFor("phase", phaseId).map((event) => event.sequence)).toEqual([1, 2]);
    store.close();
  });

  test("rejects operation and idempotency-key reuse with different intent", () => {
    const store = openStore();
    store.prepareOperation({ operation: operation(), expectedPhaseVersion: 1, phaseStatus: "running", updatedAt: now });
    expect(() =>
      store.prepareOperation({ operation: { ...operation(), intentHash: `sha256:${"c".repeat(64)}` } }),
    ).toThrow(IntentConflictError);
    expect(() =>
      store.prepareOperation({
        operation: {
          ...operation(),
          id: "00000000-0000-4000-8000-000000000016",
          intentHash: `sha256:${"c".repeat(64)}`,
        },
      }),
    ).toThrow(IntentConflictError);
    expect(store.listRecoverableOperations()).toHaveLength(1);
    store.close();
  });

  test("fences stale dispatch and absorbs a success receipt once", () => {
    const store = openStore();
    store.prepareOperation({ operation: operation(), expectedPhaseVersion: 1, phaseStatus: "running", updatedAt: now });
    expect(() => store.markOperationDispatched(operationId, 2, now)).toThrow(StaleFencingError);
    store.markOperationDispatched(operationId, 1, now);
    const receipt = {
      id: "00000000-0000-4000-8000-000000000017",
      operationId,
      attemptId,
      state: "succeeded",
      resultHash: `sha256:${"d".repeat(64)}`,
      observedAt: "2026-08-06T00:00:02.000Z",
    } as const;
    expect(store.recordReceipt(receipt).status).toBe("succeeded");
    expect(store.recordReceipt(receipt).status).toBe("succeeded");
    expect(store.receiptsFor(operationId)).toHaveLength(1);
    expect(store.eventsFor("operation", operationId).map((event) => event.sequence)).toEqual([1, 2, 3]);
    store.close();
  });

  test("marks an unprovable dispatched outcome unknown without creating a replay", () => {
    const store = openStore();
    store.prepareOperation({ operation: operation(), expectedPhaseVersion: 1, phaseStatus: "running", updatedAt: now });
    store.markOperationDispatched(operationId, 1, now);
    const unknown = store.markOperationOutcomeUnknown(operationId, 1, "2026-08-06T00:00:03.000Z", {
      reason: "supervisor has no receipt",
    });
    expect(unknown.status).toBe("outcome_unknown");
    expect(store.listRecoverableOperations()).toEqual([]);
    expect(store.eventsFor("operation", operationId).at(-1)?.type).toBe("operation.outcome-unknown");
    store.close();
  });
});
