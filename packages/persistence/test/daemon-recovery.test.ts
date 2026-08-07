import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { spawn, type ChildProcess } from "node:child_process";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { RuntimeDaemon, type OperationDispatcher } from "../../../apps/daemon/src/index.js";
import { PersistenceStore, StaleFencingError } from "../src/index.js";

const roots: string[] = [];
const taskId = "00000000-0000-4000-8000-000000000021";
const runId = "00000000-0000-4000-8000-000000000022";
const operationId = "00000000-0000-4000-8000-000000000023";
const attemptId = "00000000-0000-4000-8000-000000000024";
const now = "2026-08-06T00:00:00.000Z";

function fixture(status: "prepared" | "dispatched") {
  const ownedTmp = join(process.cwd(), "tmp", "product");
  mkdirSync(ownedTmp, { recursive: true });
  const root = mkdtempSync(join(ownedTmp, "daemon-"));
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
  store.prepareOperation({
    operation: {
      id: operationId,
      runId,
      phaseId: null,
      attemptId,
      kind: "tool.write-file",
      idempotencyKey: "write:README.md",
      intentHash: `sha256:${"b".repeat(64)}`,
      status: "prepared",
      fencingToken: 1,
      createdAt: now,
      updatedAt: now,
    },
  });
  if (status === "dispatched") store.markOperationDispatched(operationId, 1, now);
  return store;
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { force: true, recursive: true });
});

describe("RuntimeDaemon recovery", () => {
  test("survives a real daemon SIGKILL and starts with a higher generation", async () => {
    const ownedTmp = join(process.cwd(), "tmp", "product");
    mkdirSync(ownedTmp, { recursive: true });
    const root = mkdtempSync(join(ownedTmp, "daemon-process-"));
    roots.push(root);
    const databasePath = join(root, "runtime.sqlite");
    const readyPath = join(root, "ready.json");

    const first = spawnDaemon(databasePath, readyPath);
    await waitForFile(readyPath);
    expect(JSON.parse(readFileSync(readyPath, "utf8"))).toMatchObject({ generation: 1 });
    first.kill("SIGKILL");
    expect(await waitForExit(first)).toEqual({ signal: "SIGKILL" });

    rmSync(readyPath);
    const second = spawnDaemon(databasePath, readyPath);
    await waitForFile(readyPath);
    expect(JSON.parse(readFileSync(readyPath, "utf8"))).toMatchObject({ generation: 2 });
    second.kill("SIGTERM");
    await waitForExit(second);
  });

  test("does not dispatch a prepared operation during startup recovery", async () => {
    const store = fixture("prepared");
    let inspections = 0;
    const dispatcher: OperationDispatcher = {
      inspect: () => {
        inspections += 1;
        return Promise.resolve({ state: "not_seen" });
      },
    };
    const daemon = new RuntimeDaemon(store, dispatcher);
    const report = await daemon.start(now);
    expect(report).toMatchObject({ prepared: 1, dispatched: 0, outcomeUnknown: 0 });
    expect(inspections).toBe(0);
    expect(store.getOperation(operationId)?.status).toBe("prepared");
    store.close();
  });

  test("absorbs an existing receipt but never replays an unproved dispatch", async () => {
    const receiptStore = fixture("dispatched");
    const receiptDaemon = new RuntimeDaemon(receiptStore, {
      inspect: () =>
        Promise.resolve({
          state: "receipt",
          receipt: {
            id: "00000000-0000-4000-8000-000000000025",
            operationId,
            attemptId,
            state: "succeeded",
            resultHash: `sha256:${"c".repeat(64)}`,
            observedAt: "2026-08-06T00:00:01.000Z",
          },
        }),
    });
    await receiptDaemon.start(now);
    expect(receiptStore.getOperation(operationId)?.status).toBe("succeeded");
    receiptStore.close();

    const unknownStore = fixture("dispatched");
    let dispatchCalls = 0;
    const unknownDaemon = new RuntimeDaemon(unknownStore, {
      inspect: () => Promise.resolve({ state: "not_seen" }),
      dispatch: () => {
        dispatchCalls += 1;
        return Promise.resolve();
      },
    });
    await unknownDaemon.start(now);
    expect(unknownStore.getOperation(operationId)?.status).toBe("outcome_unknown");
    expect(dispatchCalls).toBe(0);
    unknownStore.close();
  });

  test("increments daemon generation and fences the previous holder", async () => {
    const store = fixture("prepared");
    const dispatcher: OperationDispatcher = { inspect: () => Promise.resolve({ state: "not_seen" }) };
    const first = new RuntimeDaemon(store, dispatcher);
    const firstReport = await first.start(now);
    const second = new RuntimeDaemon(store, dispatcher);
    const secondReport = await second.start("2026-08-06T00:00:01.000Z");
    expect(firstReport.generation).toBe(1);
    expect(secondReport.generation).toBe(2);
    expect(() => store.markOperationDispatched(operationId, 1, now)).toThrow(StaleFencingError);
    expect(store.getOperation(operationId)?.fencingToken).toBe(2);
    store.close();
  });
});

function spawnDaemon(databasePath: string, readyPath: string): ChildProcess {
  return spawn(process.execPath, ["--import", "tsx", "apps/daemon/src/process-main.ts"], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      SSSF_DAEMON_DB: databasePath,
      SSSF_DAEMON_READY: readyPath,
      SSSF_PROCESS_PREFIX: "sssf-product-core-daemon",
    },
    stdio: "ignore",
  });
}

async function waitForFile(path: string): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (!existsSync(path)) {
    if (Date.now() >= deadline) throw new Error(`Timed out waiting for ${path}.`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

function waitForExit(child: ChildProcess): Promise<{ signal: NodeJS.Signals | null }> {
  return new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", (_code, signal) => resolve({ signal }));
  });
}
