import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";
import { PersistenceStore } from "../src/index.js";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { force: true, recursive: true });
});

test("deletes projections and rebuilds Task, Run and Phase exactly from continuous events", () => {
  const ownedTmp = join(process.cwd(), "tmp", "product");
  mkdirSync(ownedTmp, { recursive: true });
  const root = mkdtempSync(join(ownedTmp, "rebuild-"));
  roots.push(root);
  const store = new PersistenceStore(join(root, "runtime.sqlite"));
  const now = "2026-08-06T00:00:00.000Z";
  const taskId = "00000000-0000-4000-8000-000000000031";
  const runId = "00000000-0000-4000-8000-000000000032";
  const phaseId = "00000000-0000-4000-8000-000000000033";
  store.createTaskWithRun({
    task: { id: taskId, goal: "Rebuild", status: "active", version: 1, createdAt: now, updatedAt: now },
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
    nodeKey: "verify",
    status: "pending",
    attempt: 1,
    version: 1,
    createdAt: now,
    updatedAt: now,
  });
  store.updateTask({ taskId, expectedVersion: 1, status: "paused", updatedAt: "2026-08-06T00:00:01.000Z" });
  const before = { task: store.getTask(taskId), run: store.getRun(runId), phase: store.getPhase(phaseId) };

  const report = store.deleteAndRebuildProjections();

  expect(report).toEqual({ tasks: 1, runs: 1, phases: 1 });
  expect({ task: store.getTask(taskId), run: store.getRun(runId), phase: store.getPhase(phaseId) }).toEqual(before);
  store.close();
});
