import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { readdir, readFile, rm } from "node:fs/promises";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import {
  FAILURE_SCENARIOS,
  captureFailureArtifactProbe,
  cleanupOwnedManifest,
  interruptOwnedRun,
  runFailureMatrix,
  type FailureScenarioResult,
} from "./harness.js";
import { GitRepository } from "./git.js";

const EXPECTED_SCENARIOS = [
  "retry-after-precommit-failure",
  "publication-race",
  "post-cas-crash",
  "stale-fence-restart",
  "merge-conflict",
  "dual-recovery-restart",
] as const;
const STAGE_ROOT = resolve(import.meta.dirname, "../../../tmp/stage0");

describe("complete concurrent failure matrix", () => {
  it("preserves a valid SQLite failure snapshot with bounded child logs", async () => {
    const runRoot = resolve(STAGE_ROOT, "artifacts/stage0/p3", randomUUID());
    const artifact = await captureFailureArtifactProbe(30_000, runRoot);
    try {
      expect(artifact.path.startsWith(`${runRoot}/`)).toBe(true);
      expect(artifact.path).not.toContain("sssf-stage0-p3-artifacts");
      const children = JSON.parse(await readFile(resolve(artifact.path, "children.json"), "utf8")) as unknown;
      expect(children).toEqual([
        expect.objectContaining({ outputTruncated: true }),
      ]);
      expect(Buffer.byteLength(await readFile(resolve(artifact.path, "children.json"), "utf8"))).toBeLessThan(
        artifact.maxBytes * 3,
      );
      expect(existsSync(resolve(artifact.path, "p3.sqlite"))).toBe(true);
      const snapshot = new DatabaseSync(resolve(artifact.path, "p3.sqlite"));
      try {
        expect(snapshot.prepare("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
        expect(snapshot.prepare("SELECT COUNT(*) AS count FROM task_projections").get()).toEqual({ count: 1 });
      } finally {
        snapshot.close();
      }
    } finally {
      await rm(artifact.path, { recursive: true, force: true });
    }
  }, 60_000);

  it("records exact durable Git, worktree, and SQLite relationships for every scenario", async () => {
    const results = await runFailureMatrix({ iterations: 1, deadlineMs: 30_000 });

    expect(results).toHaveLength(6);
    for (const result of results) {
      expect(result.snapshot).toMatchObject({
        worktreeFacts: [
          { ref: "refs/heads/tasks/a", registered: true },
          { ref: "refs/heads/tasks/b", registered: true },
          { ref: "refs/heads/integration/main", registered: true },
        ],
      });
      assertCommonInvariants(result);
      assertScenarioRelationships(result);
    }
  }, 120_000);

  it("runs exactly six fresh real-process scenarios ten consecutive times", async () => {
    expect(FAILURE_SCENARIOS).toEqual(EXPECTED_SCENARIOS);

    const results = await runFailureMatrix({ iterations: 10, deadlineMs: 30_000 });

    expect(results).toHaveLength(60);
    expect(new Set(results.map((result) => result.fixtureId)).size).toBe(60);
    for (let iteration = 0; iteration < 10; iteration += 1) {
      const scenarios = results
        .filter((result) => result.iteration === iteration)
        .map((result) => result.scenario);
      expect(scenarios).toEqual(EXPECTED_SCENARIOS);
    }
    for (const result of results) assertCommonInvariants(result);

    expect(outcomes(results, "retry-after-precommit-failure")).toEqual(
      Array.from({ length: 10 }, () => ({
        firstFailure: "before-commit",
        operationStates: ["succeeded", "succeeded"],
        projectionStates: ["succeeded", "succeeded"],
      })),
    );
    expect(outcomes(results, "publication-race")).toEqual(
      Array.from({ length: 10 }, () => ({
        operationStates: ["conflicted", "succeeded"],
        projectionStates: ["conflicted", "succeeded"],
      })),
    );
    expect(outcomes(results, "post-cas-crash")).toEqual(
      Array.from({ length: 10 }, () => ({
        crashSignal: "SIGKILL",
        recoveryDecisions: ["already-published"],
        operationStates: ["succeeded"],
        projectionStates: ["succeeded"],
      })),
    );
    expect(outcomes(results, "stale-fence-restart")).toEqual(
      Array.from({ length: 10 }, () => ({
        staleWriterRejected: true,
        recoveryDecisions: ["already-published"],
        operationStates: ["succeeded"],
        projectionStates: ["succeeded"],
      })),
    );
    expect(outcomes(results, "merge-conflict")).toEqual(
      Array.from({ length: 10 }, () => ({
        diagnosticPresent: true,
        diagnosticRegistered: true,
        conflictStatus: "UU README.md",
        operationStates: [],
        projectionStates: ["pending"],
      })),
    );
    expect(outcomes(results, "dual-recovery-restart")).toEqual(
      Array.from({ length: 10 }, () => ({
        recoveryDecisions: ["already-published", "conflict"],
        operationStates: ["conflicted", "succeeded"],
        projectionStates: ["conflicted", "succeeded"],
      })),
    );
  }, 600_000);

  it("starts cleanly after an interrupted manifest-owned run", async () => {
    const interrupted = await interruptOwnedRun(30_000);
    try {
      expect(interrupted).toMatchObject({ operationState: "publishing", activeWorktreeRegistered: true });
      expect(existsSync(interrupted.root)).toBe(true);
      expect(existsSync(interrupted.manifestPath)).toBe(true);
      expect(existsSync(interrupted.activeWorktreePath)).toBe(true);
      expect(interrupted.signal).toBe("SIGKILL");

      const rerun = await runFailureMatrix({ iterations: 1, deadlineMs: 30_000 });

      expect(rerun).toHaveLength(6);
      expect(rerun.every((result) => result.manifestPath !== interrupted.manifestPath)).toBe(true);
      expect(existsSync(interrupted.root)).toBe(true);
      expect(existsSync(interrupted.activeWorktreePath)).toBe(true);
      for (const result of rerun) assertCommonInvariants(result);
    } finally {
      await cleanupOwnedManifest(interrupted.manifestPath);
    }
    expect(existsSync(interrupted.root)).toBe(false);
  }, 120_000);

  it("returns test-owned roots and nested worktree registrations to their exact baseline", async () => {
    const before = await ownedResources();
    const results = await runFailureMatrix({ iterations: 1, deadlineMs: 30_000 });
    const after = await ownedResources();

    expect(results).toHaveLength(6);
    expect(after).toEqual(before);
  }, 120_000);
});

async function ownedResources(): Promise<{
  readonly roots: readonly string[];
  readonly registrations: number;
}> {
  const entries = await readdir(STAGE_ROOT, { withFileTypes: true });
  const roots = entries
    .filter((entry) => entry.isDirectory() && entry.name.startsWith("sssf-stage0-p3-"))
    .map((entry) => resolve(STAGE_ROOT, entry.name))
    .sort();
  let registrations = 0;
  for (const root of roots) {
    const originPath = resolve(root, "origin.git");
    if (!existsSync(originPath)) continue;
    const worktrees = await new GitRepository(originPath).worktreeList();
    registrations += worktrees.worktrees.filter((worktree) => worktree.path.startsWith(`${root}/`)).length;
  }
  return { roots, registrations };
}

function outcomes(
  results: readonly FailureScenarioResult[],
  scenario: FailureScenarioResult["scenario"],
): readonly FailureScenarioResult["outcome"][] {
  return results.filter((result) => result.scenario === scenario).map((result) => result.outcome);
}

function assertScenarioRelationships(result: FailureScenarioResult): void {
  const targetOid = result.snapshot.targetRef.oid;
  expect(targetOid).not.toBeNull();
  const projections = new Map(result.snapshot.projectionRows.map((projection) => [projection.taskId, projection]));
  const operations = new Map(result.snapshot.operationRows.map((operation) => [operation.taskId, operation]));

  for (const operation of result.snapshot.operationRows) {
    expect(operation.resultOid === null || operation.resultOid === operation.preparedNewOid).toBe(true);
    const projection = projections.get(operation.taskId);
    expect(projection).toBeDefined();
    expect(projection?.state).toBe(operation.state);
    if (operation.state === "succeeded") expect(projection?.headOid).toBe(operation.resultOid);
    if (operation.state === "conflicted") expect(projection?.headOid).toBe(targetOid);
  }

  for (const projection of result.snapshot.projectionRows) {
    if (operations.has(projection.taskId)) continue;
    const taskRef = projection.taskId === "task-a" ? "refs/heads/tasks/a" : "refs/heads/tasks/b";
    expect(projection.state).toBe("pending");
    expect(projection.headOid).toBe(result.snapshot.taskRefs.find((ref) => ref.ref === taskRef)?.oid);
  }

  switch (result.scenario) {
    case "retry-after-precommit-failure":
      expect(operations.get("task-b")?.preparedNewOid).toBe(targetOid);
      return;
    case "publication-race":
    case "dual-recovery-restart": {
      const succeeded = result.snapshot.operationRows.filter((operation) => operation.state === "succeeded");
      expect(succeeded).toHaveLength(1);
      expect(succeeded[0]?.preparedNewOid).toBe(targetOid);
      return;
    }
    case "post-cas-crash":
    case "stale-fence-restart":
      expect(result.snapshot.operationRows[0]?.preparedNewOid).toBe(targetOid);
      return;
    case "merge-conflict":
      expect(result.snapshot).toMatchObject({
        diagnosticWorktree: { exists: true, registered: true },
        preparationRows: [
          expect.objectContaining({
            state: "conflicted",
            taskId: "task-a",
            targetRef: "refs/heads/integration/main",
          }),
        ],
      });
      return;
  }
}

function assertCommonInvariants(result: FailureScenarioResult): void {
  expect(result.cleaned).toBe(true);
  expect(existsSync(result.root)).toBe(false);
  expect(result.snapshot.fsck).toMatchObject({ exitCode: 0 });
  expect(result.snapshot.worktreePorcelain).toContain("worktree ");
  expect(result.snapshot.taskRefs.map((ref) => ref.ref)).toEqual([
    "refs/heads/tasks/a",
    "refs/heads/tasks/b",
  ]);
  expect(result.snapshot.taskRefs.every((ref) => ref.oid !== null)).toBe(true);
  expect(result.snapshot.targetRef).toMatchObject({ ref: "refs/heads/integration/main" });
  expect(result.snapshot.targetRef.oid).not.toBeNull();
  expect(result.snapshot.indexPaths).toHaveLength(3);
  expect(new Set(result.snapshot.indexPaths).size).toBe(3);
  expect(result.snapshot.indexPaths.every((path) => path.startsWith(result.root))).toBe(true);
  expect(result.snapshot.indexFacts.every((fact) => fact.exists)).toBe(true);
  expect(result.snapshot.lockFiles).toEqual([]);
  expect(result.snapshot.taskEventRows.length).toBeGreaterThanOrEqual(result.snapshot.projectionRows.length);
  expect(result.snapshot.projectionRebuild).toMatchObject({
    appendOnlyUpdateRejected: true,
    appendOnlyDeleteRejected: true,
    eventContinuityPassed: true,
    projectionRebuildPassed: true,
  });
  expect(result.snapshot.operationRows).toHaveLength(result.snapshot.retainedRefs.length);
  for (const operation of result.snapshot.operationRows) {
    expect(result.snapshot.retainedRefs).toContainEqual({
      ref: `refs/sssf/integration/${operation.operationId}`,
      oid: operation.preparedNewOid,
    });
  }
}
