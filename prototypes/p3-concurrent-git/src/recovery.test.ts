import { randomUUID } from "node:crypto";
import { type ChildProcess, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readdir, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { runCommand } from "../../../packages/prototype-kit/src/index.js";
import { createConcurrentGitFixture, type ConcurrentGitFixture } from "./fixture.js";
import { GitRepository } from "./git.js";
import { GitIntegrationPublisher } from "./integration.js";
import type { Lease } from "./lease.js";
import { recoverIntegrations } from "./recovery.js";
import { type IntegrationOperation, OidSchema } from "./schema.js";
import { StateStore } from "./state-store.js";
import {
  WorkerMessageSchema,
  WorkerStartMessageSchema,
  type WorkerMessage,
  type WorkerStartMessage,
} from "./worker-process.js";

const STAGE_ROOT = resolve(import.meta.dirname, "../../../tmp/stage0");
const NOW = "2026-08-06T00:00:00.000Z";
const RECOVERY_NOW = "2026-08-06T00:00:02.000Z";
const TARGET_REF = "refs/heads/integration/main";
const ZERO_OID = "0000000000000000000000000000000000000000";
const roots = new Set<string>();
const children = new Set<ChildProcess>();

interface PublishingHarness {
  readonly fixture: ConcurrentGitFixture;
  readonly store: StateStore;
  readonly lease: Lease;
  readonly operation: IntegrationOperation;
  readonly worktreePath: string;
}

afterEach(async () => {
  const activeChildren = [...children];
  await Promise.all(activeChildren.map(async (child) => await terminateChild(child)));
  children.clear();
  await Promise.all([...roots].map(async (root) => await rm(root, { recursive: true, force: true })));
  roots.clear();
});

async function terminateChild(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  await new Promise<void>((complete, reject) => {
    const timeout = setTimeout(() => reject(new Error(`Child ${String(child.pid)} did not exit after SIGKILL.`)), 1_000);
    child.once("exit", () => {
      clearTimeout(timeout);
      complete();
    });
    child.kill("SIGKILL");
  });
}

function requireLease(lease: Lease | null): Lease {
  if (lease === null) throw new Error("Expected task lease.");
  return lease;
}

function findWorktree(fixture: ConcurrentGitFixture, ref: string): string {
  const worktree = fixture.worktrees.find((candidate) => candidate.ref === ref);
  if (worktree === undefined) throw new Error(`Fixture worktree ${ref} was not found.`);
  return worktree.path;
}

async function commitTask(fixture: ConcurrentGitFixture): Promise<string> {
  const worktreePath = findWorktree(fixture, "refs/heads/tasks/a");
  await writeFile(join(worktreePath, "task-a.txt"), "task-a\n");
  const committed = await new GitRepository(worktreePath).commitAll("checkpoint task-a");
  await fixture.repository.pushRef("origin", "refs/heads/tasks/a");
  return committed.oid;
}

async function preparePublishing(markPublishing = true): Promise<PublishingHarness> {
  await mkdir(STAGE_ROOT, { recursive: true });
  const fixture = await createConcurrentGitFixture(STAGE_ROOT, randomUUID());
  roots.add(fixture.root);
  const taskOid = await commitTask(fixture);
  const operationId = randomUUID();
  const store = new StateStore(fixture.statePath);
  const lease = requireLease(
    store.acquireLease({
      resourceId: "task-a",
      holderId: "sssf-stage0-p3-original",
      now: NOW,
      ttlMs: 1_000,
    }),
  );
  store.compareAndUpdateTask({
    taskId: "task-a",
    expectedVersion: 0,
    fencingToken: lease.fencingToken,
    state: "pending",
    headOid: taskOid,
    now: NOW,
  });
  const publisher = new GitIntegrationPublisher({
    repository: fixture.origin,
    store,
    worktreesRoot: resolve(fixture.root, "worktrees"),
    clock: () => NOW,
  });
  const prepared = await publisher.prepare({
    operationId,
    taskId: "task-a",
    taskOid,
    targetRef: TARGET_REF,
    fencingToken: lease.fencingToken,
    expectedProjectionVersion: 1,
    now: NOW,
  });
  const operation = markPublishing
    ? store.markPublishing({
        operationId,
        taskId: "task-a",
        fencingToken: lease.fencingToken,
        expectedProjectionVersion: 1,
        now: NOW,
      })
    : prepared;
  return {
    fixture,
    store,
    lease,
    operation,
    worktreePath: resolve(fixture.root, `worktrees/integration-${operationId}`),
  };
}

function recoveryOptions(harness: PublishingHarness, repository = harness.fixture.origin) {
  return {
    repository,
    store: harness.store,
    worktreesRoot: resolve(harness.fixture.root, "worktrees"),
    holderId: "sssf-stage0-p3-recovery",
    now: RECOVERY_NOW,
    leaseTtlMs: 10_000,
  };
}

function targetUpdates(fixture: ConcurrentGitFixture): number {
  return fixture.commands.filter(
    (command) => command.args[0] === "update-ref" && command.args[1] === TARGET_REF,
  ).length;
}

function readRows(path: string): {
  readonly operation: unknown;
  readonly projection: unknown;
} {
  const database = new DatabaseSync(path);
  try {
    return {
      operation: database
        .prepare("SELECT state, fencing_token AS fencingToken, result_oid AS resultOid FROM integration_operations")
        .get(),
      projection: database
        .prepare("SELECT state, version, head_oid AS headOid FROM task_projections")
        .get(),
    };
  } finally {
    database.close();
  }
}

class TargetChangesAfterOuterReadRepository extends GitRepository {
  private targetReads = 0;

  constructor(path: string, private readonly nextOid: string) {
    super(path);
  }

  override async readRef(ref: string): Promise<{ readonly oid: string | null }> {
    const current = await super.readRef(ref);
    if (ref === TARGET_REF && this.targetReads++ === 0) {
      if (current.oid === null) throw new Error("Expected a target OID before the injected change.");
      const changed = await super.updateRefCas(TARGET_REF, this.nextOid, current.oid);
      if (!changed.updated) throw new Error("Injected target change did not apply.");
    }
    return current;
  }
}

class ConcurrentOwnerPublishesAfterOuterReadRepository extends GitRepository {
  private targetReads = 0;

  constructor(
    path: string,
    private readonly store: StateStore,
    private readonly operation: IntegrationOperation,
    commands: GitRepository["commands"],
  ) {
    super(path, commands);
  }

  override async readRef(ref: string): Promise<{ readonly oid: string | null }> {
    const current = await super.readRef(ref);
    if (ref === TARGET_REF && this.targetReads++ === 0) {
      if (current.oid === null) throw new Error("Expected a target OID before the concurrent publication.");
      const lease = this.store.acquireLease({
        resourceId: this.operation.taskId,
        holderId: "sssf-stage0-p3-concurrent-owner",
        now: RECOVERY_NOW,
        ttlMs: 10_000,
      });
      if (lease === null) throw new Error("Concurrent owner did not acquire the expired lease.");
      const changed = await super.updateRefCas(TARGET_REF, this.operation.preparedNewOid, current.oid);
      if (!changed.updated) throw new Error("Concurrent publication did not apply.");
    }
    return current;
  }
}

interface ConflictedPreparationFixture {
  readonly fixture: ConcurrentGitFixture;
  readonly operationId: string;
  readonly diagnosticPath: string;
  readonly store: StateStore;
}

async function createConflictedPreparation(holderId: string): Promise<ConflictedPreparationFixture> {
  await mkdir(STAGE_ROOT, { recursive: true });
  const fixture = await createConcurrentGitFixture(STAGE_ROOT, randomUUID());
  roots.add(fixture.root);
  const taskPath = findWorktree(fixture, "refs/heads/tasks/a");
  await writeFile(join(taskPath, "README.md"), "task side\n");
  const taskOid = (await new GitRepository(taskPath).commitAll("conflicting task change")).oid;
  await fixture.repository.pushRef("origin", "refs/heads/tasks/a");
  const targetPath = findWorktree(fixture, TARGET_REF);
  await writeFile(join(targetPath, "README.md"), "integration side\n");
  await new GitRepository(targetPath).commitAll("conflicting integration change");
  await fixture.repository.pushRef("origin", TARGET_REF);
  const operationId = randomUUID();
  const diagnosticPath = resolve(fixture.root, `worktrees/integration-${operationId}`);
  const store = new StateStore(fixture.statePath);
  const lease = requireLease(
    store.acquireLease({ resourceId: "task-a", holderId, now: NOW, ttlMs: 1_000 }),
  );
  store.compareAndUpdateTask({
    taskId: "task-a",
    expectedVersion: 0,
    fencingToken: lease.fencingToken,
    state: "pending",
    headOid: taskOid,
    now: NOW,
  });
  const publisher = new GitIntegrationPublisher({
    repository: fixture.origin,
    store,
    worktreesRoot: resolve(fixture.root, "worktrees"),
  });
  await expect(publisher.prepare({
    operationId,
    taskId: "task-a",
    taskOid,
    targetRef: TARGET_REF,
    fencingToken: lease.fencingToken,
    expectedProjectionVersion: 1,
    now: NOW,
  })).rejects.toThrow("does not merge cleanly");
  return { fixture, operationId, diagnosticPath, store };
}

async function resolveConflict(diagnosticPath: string): Promise<string> {
  await writeFile(join(diagnosticPath, "README.md"), "resolved integration\n");
  return (await new GitRepository(diagnosticPath).commitAll("resolve integration conflict")).oid;
}

describe("recovery decision table", () => {
  it("leaves a current-lease-owned preparing intent untouched before worktree creation", async () => {
    await mkdir(STAGE_ROOT, { recursive: true });
    const fixture = await createConcurrentGitFixture(STAGE_ROOT, randomUUID());
    roots.add(fixture.root);
    const taskOid = await commitTask(fixture);
    const store = new StateStore(fixture.statePath);
    const lease = requireLease(
      store.acquireLease({ resourceId: "task-a", holderId: "sssf-stage0-p3-preparing-owner", now: NOW, ttlMs: 10_000 }),
    );
    store.compareAndUpdateTask({
      taskId: "task-a",
      expectedVersion: 0,
      fencingToken: lease.fencingToken,
      state: "pending",
      headOid: taskOid,
      now: NOW,
    });
    const operationId = randomUUID();
    const expectedOldOid = OidSchema.parse((await fixture.origin.readRef(TARGET_REF)).oid);
    const worktreePath = resolve(fixture.root, `worktrees/integration-${operationId}`);
    const retainedRef = `refs/sssf/integration/${operationId}`;
    const preparation = store.startPreparation({
      preparation: {
        operationId,
        taskId: "task-a",
        taskOid,
        targetRef: TARGET_REF,
        expectedOldOid,
        fencingToken: lease.fencingToken,
        expectedProjectionVersion: 1,
        worktreePath,
        retainedRef,
        state: "preparing",
        createdAt: NOW,
      },
      now: NOW,
    });
    const projection = store.findTaskProjection("task-a");
    const updatesBefore = targetUpdates(fixture);

    try {
      expect(await recoverIntegrations({
        repository: fixture.origin,
        store,
        worktreesRoot: resolve(fixture.root, "worktrees"),
        holderId: "sssf-stage0-p3-preparing-recovery",
        now: NOW,
        leaseTtlMs: 10_000,
      })).toEqual([
        {
          operationId,
          decision: "lease-unavailable",
          evidence: "Recovery lease for task-a is held by another worker.",
        },
      ]);
      expect(store.findPreparation(operationId)).toEqual(preparation);
      expect(store.findTaskProjection("task-a")).toEqual(projection);
      expect(store.findIntegration(operationId)).toBeUndefined();
      expect(await fixture.origin.readRef(TARGET_REF)).toEqual({ oid: expectedOldOid });
      expect(await fixture.origin.readRef(retainedRef)).toEqual({ oid: null });
      expect(existsSync(worktreePath)).toBe(false);
      expect(targetUpdates(fixture)).toBe(updatesBefore);
    } finally {
      store.close();
    }
  });

  it("leaves a current-lease-owned conflicted diagnostic untouched", async () => {
    const conflicted = await createConflictedPreparation("sssf-stage0-p3-conflict-owner");
    const preparation = conflicted.store.findPreparation(conflicted.operationId);
    const projection = conflicted.store.findTaskProjection("task-a");
    const retainedRef = `refs/sssf/integration/${conflicted.operationId}`;
    const targetBefore = await conflicted.fixture.origin.readRef(TARGET_REF);
    const retainedBefore = await conflicted.fixture.origin.readRef(retainedRef);
    const updatesBefore = targetUpdates(conflicted.fixture);
    try {
      expect(await recoverIntegrations({
        repository: conflicted.fixture.origin,
        store: conflicted.store,
        worktreesRoot: resolve(conflicted.fixture.root, "worktrees"),
        holderId: "sssf-stage0-p3-conflict-recovery",
        now: NOW,
        leaseTtlMs: 10_000,
      })).toEqual([
        {
          operationId: conflicted.operationId,
          decision: "lease-unavailable",
          evidence: "Recovery lease for task-a is held by another worker.",
        },
      ]);
      expect(conflicted.store.findPreparation(conflicted.operationId)).toEqual(preparation);
      expect(conflicted.store.findTaskProjection("task-a")).toEqual(projection);
      expect(conflicted.store.findIntegration(conflicted.operationId)).toBeUndefined();
      expect(await conflicted.fixture.origin.readRef(TARGET_REF)).toEqual(targetBefore);
      expect(await conflicted.fixture.origin.readRef(retainedRef)).toEqual(retainedBefore);
      expect(existsSync(conflicted.diagnosticPath)).toBe(true);
      expect(await new GitRepository(conflicted.diagnosticPath).worktreeStatus()).toEqual({ status: "UU README.md\n" });
      expect(targetUpdates(conflicted.fixture)).toBe(updatesBefore);
    } finally {
      conflicted.store.close();
    }
  });

  it("discards a fenced preparation intent when a crash happens before worktree creation", async () => {
    await mkdir(STAGE_ROOT, { recursive: true });
    const fixture = await createConcurrentGitFixture(STAGE_ROOT, randomUUID());
    roots.add(fixture.root);
    const taskOid = await commitTask(fixture);
    const store = new StateStore(fixture.statePath);
    const lease = requireLease(
      store.acquireLease({ resourceId: "task-a", holderId: "sssf-stage0-p3-pre-worktree", now: NOW, ttlMs: 1_000 }),
    );
    store.compareAndUpdateTask({
      taskId: "task-a",
      expectedVersion: 0,
      fencingToken: lease.fencingToken,
      state: "pending",
      headOid: taskOid,
      now: NOW,
    });
    const operationId = randomUUID();
    const target = await fixture.origin.readRef(TARGET_REF);
    const expectedOldOid = OidSchema.parse(target.oid);
    const worktreePath = resolve(fixture.root, `worktrees/integration-${operationId}`);
    store.startPreparation({
      preparation: {
        operationId,
        taskId: "task-a",
        taskOid,
        targetRef: TARGET_REF,
        expectedOldOid,
        fencingToken: lease.fencingToken,
        expectedProjectionVersion: 1,
        worktreePath,
        retainedRef: `refs/sssf/integration/${operationId}`,
        state: "preparing",
        createdAt: NOW,
      },
      now: NOW,
    });
    try {
      expect(await recoverIntegrations({
        repository: fixture.origin,
        store,
        worktreesRoot: resolve(fixture.root, "worktrees"),
        holderId: "sssf-stage0-p3-pre-worktree-recovery",
        now: RECOVERY_NOW,
        leaseTtlMs: 10_000,
      })).toEqual([]);
      expect(store.listPreparations()).toEqual([]);
      expect(existsSync(worktreePath)).toBe(false);
      expect(await fixture.origin.readRef(`refs/sssf/integration/${operationId}`)).toEqual({ oid: null });
    } finally {
      store.close();
    }
  });

  it("removes the exact clean worktree when a preparation crashes immediately after creation", async () => {
    await mkdir(STAGE_ROOT, { recursive: true });
    const fixture = await createConcurrentGitFixture(STAGE_ROOT, randomUUID());
    roots.add(fixture.root);
    const taskOid = await commitTask(fixture);
    const store = new StateStore(fixture.statePath);
    const lease = requireLease(
      store.acquireLease({ resourceId: "task-a", holderId: "sssf-stage0-p3-post-worktree", now: NOW, ttlMs: 1_000 }),
    );
    store.compareAndUpdateTask({
      taskId: "task-a",
      expectedVersion: 0,
      fencingToken: lease.fencingToken,
      state: "pending",
      headOid: taskOid,
      now: NOW,
    });
    const operationId = randomUUID();
    const expectedOldOid = OidSchema.parse((await fixture.origin.readRef(TARGET_REF)).oid);
    const worktreePath = resolve(fixture.root, `worktrees/integration-${operationId}`);
    store.startPreparation({
      preparation: {
        operationId,
        taskId: "task-a",
        taskOid,
        targetRef: TARGET_REF,
        expectedOldOid,
        fencingToken: lease.fencingToken,
        expectedProjectionVersion: 1,
        worktreePath,
        retainedRef: `refs/sssf/integration/${operationId}`,
        state: "preparing",
        createdAt: NOW,
      },
      now: NOW,
    });
    await fixture.origin.createWorktree(worktreePath, expectedOldOid);
    try {
      expect(await recoverIntegrations({
        repository: fixture.origin,
        store,
        worktreesRoot: resolve(fixture.root, "worktrees"),
        holderId: "sssf-stage0-p3-post-worktree-recovery",
        now: RECOVERY_NOW,
        leaseTtlMs: 10_000,
      })).toEqual([]);
      expect(store.listPreparations()).toEqual([]);
      expect(existsSync(worktreePath)).toBe(false);
      expect(await fixture.origin.readRef(`refs/sssf/integration/${operationId}`)).toEqual({ oid: null });
    } finally {
      store.close();
    }
  });

  it("retains an unreachable clean preparation commit before converting it after restart", async () => {
    await mkdir(STAGE_ROOT, { recursive: true });
    const fixture = await createConcurrentGitFixture(STAGE_ROOT, randomUUID());
    roots.add(fixture.root);
    const taskOid = await commitTask(fixture);
    const store = new StateStore(fixture.statePath);
    const lease = requireLease(
      store.acquireLease({ resourceId: "task-a", holderId: "sssf-stage0-p3-pre-ref", now: NOW, ttlMs: 1_000 }),
    );
    store.compareAndUpdateTask({
      taskId: "task-a",
      expectedVersion: 0,
      fencingToken: lease.fencingToken,
      state: "pending",
      headOid: taskOid,
      now: NOW,
    });
    const operationId = randomUUID();
    const expectedOldOid = OidSchema.parse((await fixture.origin.readRef(TARGET_REF)).oid);
    const worktreePath = resolve(fixture.root, `worktrees/integration-${operationId}`);
    store.startPreparation({
      preparation: {
        operationId,
        taskId: "task-a",
        taskOid,
        targetRef: TARGET_REF,
        expectedOldOid,
        fencingToken: lease.fencingToken,
        expectedProjectionVersion: 1,
        worktreePath,
        retainedRef: `refs/sssf/integration/${operationId}`,
        state: "preparing",
        createdAt: NOW,
      },
      now: NOW,
    });
    await fixture.origin.createWorktree(worktreePath, expectedOldOid);
    const worktree = new GitRepository(worktreePath);
    expect(await worktree.mergeNoCommit(taskOid)).toMatchObject({ merged: true });
    const prepared = await worktree.commitAll("prepare before retained ref");
    try {
      expect(await fixture.origin.readRef(`refs/sssf/integration/${operationId}`)).toEqual({ oid: null });
      expect(await recoverIntegrations({
        repository: fixture.origin,
        store,
        worktreesRoot: resolve(fixture.root, "worktrees"),
        holderId: "sssf-stage0-p3-pre-ref-recovery",
        now: RECOVERY_NOW,
        leaseTtlMs: 10_000,
      })).toMatchObject([{ operationId, decision: "already-published", operation: { preparedNewOid: prepared.oid } }]);
      expect(await fixture.origin.readRef(`refs/sssf/integration/${operationId}`)).toEqual({ oid: prepared.oid });
      expect(store.listPreparations()).toEqual([]);
      expect(existsSync(worktreePath)).toBe(false);
    } finally {
      store.close();
    }
  });

  it("retains a stale-version preparation commit and marks its intent terminal without publishing", async () => {
    await mkdir(STAGE_ROOT, { recursive: true });
    const fixture = await createConcurrentGitFixture(STAGE_ROOT, randomUUID());
    roots.add(fixture.root);
    const taskOid = await commitTask(fixture);
    const store = new StateStore(fixture.statePath);
    const lease = requireLease(
      store.acquireLease({ resourceId: "task-a", holderId: "sssf-stage0-p3-stale-preparation", now: NOW, ttlMs: 1_000 }),
    );
    store.compareAndUpdateTask({
      taskId: "task-a",
      expectedVersion: 0,
      fencingToken: lease.fencingToken,
      state: "pending",
      headOid: taskOid,
      now: NOW,
    });
    const operationId = randomUUID();
    const expectedOldOid = OidSchema.parse((await fixture.origin.readRef(TARGET_REF)).oid);
    const worktreePath = resolve(fixture.root, `worktrees/integration-${operationId}`);
    const retainedRef = `refs/sssf/integration/${operationId}`;
    store.startPreparation({
      preparation: {
        operationId,
        taskId: "task-a",
        taskOid,
        targetRef: TARGET_REF,
        expectedOldOid,
        fencingToken: lease.fencingToken,
        expectedProjectionVersion: 1,
        worktreePath,
        retainedRef,
        state: "preparing",
        createdAt: NOW,
      },
      now: NOW,
    });
    await fixture.origin.createWorktree(worktreePath, expectedOldOid);
    const worktree = new GitRepository(worktreePath);
    expect(await worktree.mergeNoCommit(taskOid)).toMatchObject({ merged: true });
    const prepared = await worktree.commitAll("stale-version preparation");
    const database = new DatabaseSync(fixture.statePath);
    database
      .prepare("UPDATE task_projections SET version = 2, state = 'integrating', updated_at = ? WHERE task_id = ?")
      .run(RECOVERY_NOW, "task-a");
    database.close();

    try {
      expect(await recoverIntegrations({
        repository: fixture.origin,
        store,
        worktreesRoot: resolve(fixture.root, "worktrees"),
        holderId: "sssf-stage0-p3-stale-preparation-recovery",
        now: RECOVERY_NOW,
        leaseTtlMs: 10_000,
      })).toEqual([
        {
          operationId,
          decision: "preparation-conflict",
          diagnosticPath: worktreePath,
          evidence: "Preparation task-a has a stale projection version.",
        },
      ]);
      expect(await fixture.origin.readRef(TARGET_REF)).toEqual({ oid: expectedOldOid });
      expect(await fixture.origin.readRef(retainedRef)).toEqual({ oid: prepared.oid });
      expect(existsSync(worktreePath)).toBe(false);
      expect(store.findPreparation(operationId)).toMatchObject({
        operationId,
        fencingToken: 2,
        state: "stale",
      });
      expect(store.findIntegration(operationId)).toBeUndefined();
      expect(store.findTaskProjection("task-a")).toMatchObject({ version: 2, state: "integrating" });
    } finally {
      store.close();
    }
  });

  it("surfaces a conflicted preparation after restart and replays cleanup after an external abort", async () => {
    await mkdir(STAGE_ROOT, { recursive: true });
    const fixture = await createConcurrentGitFixture(STAGE_ROOT, randomUUID());
    roots.add(fixture.root);
    const taskPath = findWorktree(fixture, "refs/heads/tasks/a");
    await writeFile(join(taskPath, "README.md"), "task side\n");
    const taskOid = (await new GitRepository(taskPath).commitAll("conflicting task change")).oid;
    await fixture.repository.pushRef("origin", "refs/heads/tasks/a");
    const targetPath = findWorktree(fixture, TARGET_REF);
    await writeFile(join(targetPath, "README.md"), "integration side\n");
    await new GitRepository(targetPath).commitAll("conflicting integration change");
    await fixture.repository.pushRef("origin", TARGET_REF);
    const operationId = randomUUID();
    const diagnosticPath = resolve(fixture.root, `worktrees/integration-${operationId}`);
    const store = new StateStore(fixture.statePath);
    const lease = requireLease(
      store.acquireLease({ resourceId: "task-a", holderId: "sssf-stage0-p3-conflict", now: NOW, ttlMs: 1_000 }),
    );
    store.compareAndUpdateTask({
      taskId: "task-a",
      expectedVersion: 0,
      fencingToken: lease.fencingToken,
      state: "pending",
      headOid: taskOid,
      now: NOW,
    });
    const publisher = new GitIntegrationPublisher({
      repository: fixture.origin,
      store,
      worktreesRoot: resolve(fixture.root, "worktrees"),
    });
    await expect(publisher.prepare({
      operationId,
      taskId: "task-a",
      taskOid,
      targetRef: TARGET_REF,
      fencingToken: lease.fencingToken,
      expectedProjectionVersion: 1,
      now: NOW,
    })).rejects.toThrow("does not merge cleanly");
    store.close();

    const restarted = new StateStore(fixture.statePath);
    try {
      expect(await recoverIntegrations({
        repository: fixture.origin,
        store: restarted,
        worktreesRoot: resolve(fixture.root, "worktrees"),
        holderId: "sssf-stage0-p3-conflict-recovery",
        now: RECOVERY_NOW,
        leaseTtlMs: 10_000,
      })).toMatchObject([{ operationId, decision: "preparation-conflict", diagnosticPath, evidence: "UU README.md" }]);
      expect(existsSync(diagnosticPath)).toBe(true);
      const aborted = await runCommand("git", ["merge", "--abort"], { cwd: diagnosticPath });
      expect(aborted.exitCode).toBe(0);
      expect(await recoverIntegrations({
        repository: fixture.origin,
        store: restarted,
        worktreesRoot: resolve(fixture.root, "worktrees"),
        holderId: "sssf-stage0-p3-conflict-recovery",
        now: RECOVERY_NOW,
        leaseTtlMs: 10_000,
      })).toEqual([]);
      expect(restarted.listPreparations()).toEqual([]);
      expect(existsSync(diagnosticPath)).toBe(false);
    } finally {
      restarted.close();
    }
  });

  it("converts a clean manually resolved conflicted preparation after restart", async () => {
    const conflicted = await createConflictedPreparation("sssf-stage0-p3-resolve-normal");
    conflicted.store.close();
    const resolvedOid = await resolveConflict(conflicted.diagnosticPath);
    const restarted = new StateStore(conflicted.fixture.statePath);
    try {
      const recovered = await recoverIntegrations({
        repository: conflicted.fixture.origin,
        store: restarted,
        worktreesRoot: resolve(conflicted.fixture.root, "worktrees"),
        holderId: "sssf-stage0-p3-resolve-normal-recovery",
        now: RECOVERY_NOW,
        leaseTtlMs: 10_000,
      });

      expect(recovered).toMatchObject([
        {
          operationId: conflicted.operationId,
          decision: "already-published",
          currentOid: resolvedOid,
          operation: { state: "succeeded", preparedNewOid: resolvedOid, fencingToken: 2 },
        },
      ]);
      expect(restarted.findPreparation(conflicted.operationId)).toBeUndefined();
      expect(restarted.findIntegration(conflicted.operationId)).toMatchObject({
        state: "succeeded",
        preparedNewOid: resolvedOid,
        fencingToken: 2,
      });
      expect(await conflicted.fixture.origin.readRef(TARGET_REF)).toEqual({ oid: resolvedOid });
      expect(await conflicted.fixture.origin.readRef(`refs/sssf/integration/${conflicted.operationId}`)).toEqual({ oid: resolvedOid });
      expect(existsSync(conflicted.diagnosticPath)).toBe(false);
      expect(restarted.compareAndUpdateTask({
        taskId: "task-a",
        expectedVersion: 2,
        fencingToken: 2,
        state: "succeeded",
        headOid: resolvedOid,
        now: RECOVERY_NOW,
      })).toMatchObject({ version: 3 });
    } finally {
      restarted.close();
    }
  });

  it("replays a retained resolved conflicted preparation after restart", async () => {
    const conflicted = await createConflictedPreparation("sssf-stage0-p3-resolve-retained");
    conflicted.store.close();
    const resolvedOid = await resolveConflict(conflicted.diagnosticPath);
    expect(
      await conflicted.fixture.origin.updateRefCas(
        `refs/sssf/integration/${conflicted.operationId}`,
        resolvedOid,
        ZERO_OID,
      ),
    ).toEqual({ updated: true });
    const restarted = new StateStore(conflicted.fixture.statePath);
    try {
      expect(await recoverIntegrations({
        repository: conflicted.fixture.origin,
        store: restarted,
        worktreesRoot: resolve(conflicted.fixture.root, "worktrees"),
        holderId: "sssf-stage0-p3-resolve-retained-recovery",
        now: RECOVERY_NOW,
        leaseTtlMs: 10_000,
      })).toMatchObject([
        {
          operationId: conflicted.operationId,
          decision: "already-published",
          currentOid: resolvedOid,
          operation: { state: "succeeded", preparedNewOid: resolvedOid, fencingToken: 2 },
        },
      ]);
      expect(restarted.findPreparation(conflicted.operationId)).toBeUndefined();
      expect(restarted.findIntegration(conflicted.operationId)).toMatchObject({
        state: "succeeded",
        preparedNewOid: resolvedOid,
        fencingToken: 2,
      });
      expect(existsSync(conflicted.diagnosticPath)).toBe(false);
    } finally {
      restarted.close();
    }
  });

  it("reconciles an already-published target exactly once without another ref update", async () => {
    const harness = await preparePublishing();
    try {
      expect(
        await harness.fixture.origin.updateRefCas(
          TARGET_REF,
          harness.operation.preparedNewOid,
          harness.operation.expectedOldOid,
        ),
      ).toEqual({ updated: true });
      const updatesBefore = targetUpdates(harness.fixture);

      const first = await recoverIntegrations(recoveryOptions(harness));
      const second = await recoverIntegrations(recoveryOptions(harness));

      expect(first).toMatchObject([
        {
          operationId: harness.operation.operationId,
          decision: "already-published",
          operation: {
            state: "succeeded",
            preparedNewOid: harness.operation.preparedNewOid,
          },
        },
      ]);
      expect(second).toEqual([]);
      expect(targetUpdates(harness.fixture)).toBe(updatesBefore);
      expect(readRows(harness.fixture.statePath)).toEqual({
        operation: {
          state: "succeeded",
          fencingToken: 2,
          resultOid: harness.operation.preparedNewOid,
        },
        projection: {
          state: "succeeded",
          version: 2,
          headOid: harness.operation.preparedNewOid,
        },
      });
      expect(existsSync(harness.worktreePath)).toBe(false);
    } finally {
      harness.store.close();
    }
  });

  it("retries only after acquiring a strictly higher fencing token", async () => {
    const harness = await preparePublishing();
    try {
      await expect(
        harness.store.coordinatePublication(
          {
            operationId: harness.operation.operationId,
            taskId: harness.operation.taskId,
            fencingToken: harness.lease.fencingToken,
            expectedProjectionVersion: 1,
            now: RECOVERY_NOW,
          },
          async () => ({ state: "succeeded", currentOid: harness.operation.preparedNewOid }),
        ),
      ).rejects.toThrow("Lease for task-a is no longer current.");
      const updatesBefore = targetUpdates(harness.fixture);

      const recovered = await recoverIntegrations(recoveryOptions(harness));

      expect(recovered).toMatchObject([
        {
          operationId: harness.operation.operationId,
          decision: "already-published",
          operation: { state: "succeeded", fencingToken: 2 },
        },
      ]);
      expect(targetUpdates(harness.fixture)).toBe(updatesBefore + 1);
      expect(await harness.fixture.origin.readRef(TARGET_REF)).toEqual({
        oid: harness.operation.preparedNewOid,
      });
      expect(harness.store.listRecoverable()).toEqual([]);
      expect(existsSync(harness.worktreePath)).toBe(false);
    } finally {
      harness.store.close();
    }
  });

  it("reuses only the current lease acquired by the same recovery holder after a restart", async () => {
    const harness = await preparePublishing();
    try {
      const recoveryLease = requireLease(
        harness.store.acquireLease({
          resourceId: harness.operation.taskId,
          holderId: "sssf-stage0-p3-recovery",
          now: RECOVERY_NOW,
          ttlMs: 10_000,
        }),
      );
      expect(recoveryLease.fencingToken).toBeGreaterThan(harness.operation.fencingToken);

      const recovered = await recoverIntegrations(recoveryOptions(harness));

      expect(recovered).toMatchObject([
        {
          decision: "already-published",
          operation: { state: "succeeded", fencingToken: recoveryLease.fencingToken },
        },
      ]);
    } finally {
      harness.store.close();
    }
  });

  it("returns a non-final result when a concurrent owner changes the target before recovery can acquire the lease", async () => {
    const harness = await preparePublishing();
    const repository = new ConcurrentOwnerPublishesAfterOuterReadRepository(
      harness.fixture.originPath,
      harness.store,
      harness.operation,
      harness.fixture.origin.commands,
    );
    try {
      const recovered = await recoverIntegrations(recoveryOptions(harness, repository));

      expect(recovered).toEqual([
        {
          operationId: harness.operation.operationId,
          decision: "lease-unavailable",
          evidence: "Recovery lease for task-a is held by another worker.",
        },
      ]);
      expect(await harness.fixture.origin.readRef(TARGET_REF)).toEqual({ oid: harness.operation.preparedNewOid });
      expect(readRows(harness.fixture.statePath)).toMatchObject({
        operation: { state: "publishing", fencingToken: 1, resultOid: null },
        projection: { state: "pending", version: 1 },
      });
    } finally {
      harness.store.close();
    }
  });

  it("reuses the higher recovery token after a crash between mark-publishing and coordination", async () => {
    const harness = await preparePublishing(false);
    try {
      const recoveryLease = requireLease(
        harness.store.acquireOrReuseLease({
          resourceId: harness.operation.taskId,
          holderId: "sssf-stage0-p3-recovery",
          now: RECOVERY_NOW,
          ttlMs: 10_000,
        }),
      );
      const publishing = harness.store.markPublishing({
        operationId: harness.operation.operationId,
        taskId: harness.operation.taskId,
        fencingToken: recoveryLease.fencingToken,
        expectedProjectionVersion: 1,
        now: RECOVERY_NOW,
      });
      expect(publishing.fencingToken).toBeGreaterThan(harness.operation.fencingToken);

      const recovered = await recoverIntegrations(recoveryOptions({ ...harness, operation: publishing }));

      expect(recovered).toMatchObject([
        {
          decision: "already-published",
          operation: { state: "succeeded", fencingToken: recoveryLease.fencingToken },
        },
      ]);
    } finally {
      harness.store.close();
    }
  });

  it("reapplies the decision table when another publisher wins the retry CAS", async () => {
    const harness = await preparePublishing();
    class ConcurrentWinnerRepository extends GitRepository {
      override async updateRefCas(
        ref: string,
        newOid: string,
        expectedOldOid: string,
      ): Promise<{ readonly updated: boolean }> {
        const concurrent = await super.updateRefCas(ref, newOid, expectedOldOid);
        if (!concurrent.updated) throw new Error("Concurrent publisher did not win the expected-old CAS.");
        return { updated: false };
      }
    }
    try {
      const repository = new ConcurrentWinnerRepository(harness.fixture.originPath);

      const recovered = await recoverIntegrations(recoveryOptions(harness, repository));

      expect(recovered).toMatchObject([
        {
          decision: "already-published",
          currentOid: harness.operation.preparedNewOid,
          operation: { state: "succeeded" },
        },
      ]);
      expect(await harness.fixture.origin.readRef(TARGET_REF)).toEqual({
        oid: harness.operation.preparedNewOid,
      });
    } finally {
      harness.store.close();
    }
  });

  it("records a third valid target OID as conflict without overwriting Git", async () => {
    const harness = await preparePublishing();
    try {
      const thirdOid = await harness.fixture.origin.readRef("refs/heads/tasks/a");
      const validThirdOid = OidSchema.parse(thirdOid.oid);
      expect(
        await harness.fixture.origin.updateRefCas(
          TARGET_REF,
          validThirdOid,
          harness.operation.expectedOldOid,
        ),
      ).toEqual({ updated: true });
      const updatesBefore = targetUpdates(harness.fixture);

      const recovered = await recoverIntegrations(recoveryOptions(harness));

      expect(recovered).toMatchObject([
        {
          operationId: harness.operation.operationId,
          decision: "conflict",
          operation: { state: "conflicted", fencingToken: 2 },
        },
      ]);
      expect(targetUpdates(harness.fixture)).toBe(updatesBefore);
      expect(await harness.fixture.origin.readRef(TARGET_REF)).toEqual({ oid: validThirdOid });
      expect(readRows(harness.fixture.statePath).projection).toEqual({
        state: "conflicted",
        version: 2,
        headOid: validThirdOid,
      });
      expect(existsSync(harness.worktreePath)).toBe(false);
    } finally {
      harness.store.close();
    }
  });

  it("classifies a target changed from prepared to third OID after the outer recovery read", async () => {
    const harness = await preparePublishing();
    try {
      const thirdOid = OidSchema.parse((await harness.fixture.origin.readRef("refs/heads/tasks/a")).oid);
      expect(
        await harness.fixture.origin.updateRefCas(
          TARGET_REF,
          harness.operation.preparedNewOid,
          harness.operation.expectedOldOid,
        ),
      ).toEqual({ updated: true });

      const recovered = await recoverIntegrations(
        recoveryOptions(harness, new TargetChangesAfterOuterReadRepository(harness.fixture.originPath, thirdOid)),
      );

      expect(recovered).toMatchObject([
        {
          operationId: harness.operation.operationId,
          decision: "conflict",
          currentOid: thirdOid,
          operation: { state: "conflicted", fencingToken: 2, completedAt: RECOVERY_NOW },
        },
      ]);
      expect(readRows(harness.fixture.statePath)).toEqual({
        operation: { state: "conflicted", fencingToken: 2, resultOid: null },
        projection: { state: "conflicted", version: 2, headOid: thirdOid },
      });
      expect(await harness.fixture.origin.readRef(TARGET_REF)).toEqual({ oid: thirdOid });
    } finally {
      harness.store.close();
    }
  });

  it("classifies a target changed from third OID to prepared after the outer recovery read", async () => {
    const harness = await preparePublishing();
    try {
      const thirdOid = OidSchema.parse((await harness.fixture.origin.readRef("refs/heads/tasks/a")).oid);
      expect(
        await harness.fixture.origin.updateRefCas(TARGET_REF, thirdOid, harness.operation.expectedOldOid),
      ).toEqual({ updated: true });

      const recovered = await recoverIntegrations(
        recoveryOptions(
          harness,
          new TargetChangesAfterOuterReadRepository(harness.fixture.originPath, harness.operation.preparedNewOid),
        ),
      );

      expect(recovered).toMatchObject([
        {
          operationId: harness.operation.operationId,
          decision: "already-published",
          currentOid: harness.operation.preparedNewOid,
          operation: { state: "succeeded", fencingToken: 2, completedAt: RECOVERY_NOW },
        },
      ]);
      expect(readRows(harness.fixture.statePath)).toEqual({
        operation: { state: "succeeded", fencingToken: 2, resultOid: harness.operation.preparedNewOid },
        projection: { state: "succeeded", version: 2, headOid: harness.operation.preparedNewOid },
      });
      expect(await harness.fixture.origin.readRef(TARGET_REF)).toEqual({ oid: harness.operation.preparedNewOid });
    } finally {
      harness.store.close();
    }
  });

  it("surfaces a missing target as unknown repository state without any write", async () => {
    const harness = await preparePublishing();
    try {
      expect(
        await harness.fixture.origin.updateRefCas(TARGET_REF, ZERO_OID, harness.operation.expectedOldOid),
      ).toEqual({ updated: true });
      const updatesBefore = targetUpdates(harness.fixture);
      const rowsBefore = readRows(harness.fixture.statePath);

      const recovered = await recoverIntegrations(recoveryOptions(harness));

      expect(recovered).toEqual([
        {
          operationId: harness.operation.operationId,
          decision: "unknown-repository-state",
          evidence: `Target ref ${TARGET_REF} is missing.`,
        },
      ]);
      expect(targetUpdates(harness.fixture)).toBe(updatesBefore);
      expect(readRows(harness.fixture.statePath)).toEqual(rowsBefore);
      expect(harness.store.listRecoverable()).toEqual([harness.operation]);
      expect(existsSync(harness.worktreePath)).toBe(true);
    } finally {
      harness.store.close();
    }
  });

  it("surfaces an unreadable target without changing durable state", async () => {
    const harness = await preparePublishing();
    class UnreadableRepository extends GitRepository {
      override async readRef(ref: string): Promise<{ readonly oid: string | null }> {
        if (ref === TARGET_REF) throw new Error("simulated unreadable repository");
        return await super.readRef(ref);
      }
    }
    try {
      const rowsBefore = readRows(harness.fixture.statePath);
      const repository = new UnreadableRepository(harness.fixture.originPath);

      const recovered = await recoverIntegrations(recoveryOptions(harness, repository));

      expect(recovered).toEqual([
        {
          operationId: harness.operation.operationId,
          decision: "unknown-repository-state",
          evidence: "simulated unreadable repository",
        },
      ]);
      expect(readRows(harness.fixture.statePath)).toEqual(rowsBefore);
      expect(harness.store.listRecoverable()).toEqual([harness.operation]);
      expect(existsSync(harness.worktreePath)).toBe(true);
    } finally {
      harness.store.close();
    }
  });

  it("retains a diagnostic worktree when no durable ref proves the prepared OID reachable", async () => {
    const harness = await preparePublishing();
    try {
      const third = OidSchema.parse((await harness.fixture.origin.readRef("refs/heads/tasks/a")).oid);
      expect(
        await harness.fixture.origin.updateRefCas(TARGET_REF, third, harness.operation.expectedOldOid),
      ).toEqual({ updated: true });
      expect(
        await harness.fixture.origin.updateRefCas(
          `refs/sssf/integration/${harness.operation.operationId}`,
          ZERO_OID,
          harness.operation.preparedNewOid,
        ),
      ).toEqual({ updated: true });

      const recovered = await recoverIntegrations(recoveryOptions(harness));

      expect(recovered).toMatchObject([{ decision: "conflict", operation: { state: "conflicted" } }]);
      expect(existsSync(harness.worktreePath)).toBe(true);
      expect(await new GitRepository(harness.worktreePath).readRef("HEAD")).toEqual({
        oid: harness.operation.preparedNewOid,
      });
    } finally {
      harness.store.close();
    }
  });

  it("repeats terminal cleanup after a crash between reconciliation and worktree removal", async () => {
    const harness = await preparePublishing();
    try {
      expect(
        await harness.fixture.origin.updateRefCas(
          TARGET_REF,
          harness.operation.preparedNewOid,
          harness.operation.expectedOldOid,
        ),
      ).toEqual({ updated: true });
      await harness.store.coordinatePublication(
        {
          operationId: harness.operation.operationId,
          taskId: harness.operation.taskId,
          fencingToken: harness.lease.fencingToken,
          expectedProjectionVersion: 1,
          now: NOW,
        },
        async () => ({ state: "succeeded", currentOid: harness.operation.preparedNewOid }),
      );
      expect(existsSync(harness.worktreePath)).toBe(true);

      expect(await recoverIntegrations(recoveryOptions(harness))).toEqual([]);

      expect(existsSync(harness.worktreePath)).toBe(false);
    } finally {
      harness.store.close();
    }
  });

  it("preserves dirty diagnostic evidence and visibly replays terminal cleanup", async () => {
    const harness = await preparePublishing();
    const diagnosticPath = join(harness.worktreePath, "recovery-diagnostic.txt");
    try {
      expect(
        await harness.fixture.origin.updateRefCas(
          TARGET_REF,
          harness.operation.preparedNewOid,
          harness.operation.expectedOldOid,
        ),
      ).toEqual({ updated: true });
      await writeFile(diagnosticPath, "preserve this crash evidence\n");

      await expect(recoverIntegrations(recoveryOptions(harness))).rejects.toThrow(
        /modified or untracked files/u,
      );

      expect(readRows(harness.fixture.statePath).operation).toEqual({
        state: "succeeded",
        fencingToken: 2,
        resultOid: harness.operation.preparedNewOid,
      });
      expect(existsSync(harness.worktreePath)).toBe(true);
      expect(existsSync(diagnosticPath)).toBe(true);
      await expect(recoverIntegrations(recoveryOptions(harness))).rejects.toThrow(
        /modified or untracked files/u,
      );
      expect(existsSync(diagnosticPath)).toBe(true);

      await rm(diagnosticPath);
      expect(await recoverIntegrations(recoveryOptions(harness))).toEqual([]);
      expect(existsSync(harness.worktreePath)).toBe(false);
    } finally {
      harness.store.close();
    }
  });
});

interface ChildExit {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly stderr: string;
}

function spawnWorker(): ChildProcess {
  const workerPath = fileURLToPath(new URL("./worker-process.ts", import.meta.url));
  const child = spawn(process.execPath, ["--import", "tsx", workerPath], {
    cwd: resolve(import.meta.dirname, "../../.."),
    env: {
      ...process.env,
      TMPDIR: STAGE_ROOT,
      TMP: STAGE_ROOT,
      TEMP: STAGE_ROOT,
    },
    stdio: ["ignore", "pipe", "pipe", "ipc"],
  });
  children.add(child);
  child.once("exit", () => children.delete(child));
  return child;
}

async function waitForWorkerMessage(child: ChildProcess, timeoutMs: number): Promise<WorkerMessage> {
  return await new Promise<WorkerMessage>((complete, reject) => {
    const timeout = setTimeout(() => reject(new Error(`Worker IPC timed out after ${timeoutMs}ms.`)), timeoutMs);
    child.once("message", (value: unknown) => {
      clearTimeout(timeout);
      try {
        complete(WorkerMessageSchema.parse(value));
      } catch (error: unknown) {
        reject(error);
      }
    });
    child.once("error", (error) => {
      clearTimeout(timeout);
      reject(error);
    });
  });
}

async function waitForExit(child: ChildProcess, timeoutMs: number): Promise<ChildExit> {
  let stderr = "";
  child.stderr?.setEncoding("utf8").on("data", (chunk: string) => {
    stderr += chunk;
  });
  return await new Promise<ChildExit>((complete, reject) => {
    const timeout = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`Worker exit timed out after ${timeoutMs}ms.`));
    }, timeoutMs);
    child.once("error", (error) => {
      clearTimeout(timeout);
      reject(error);
    });
    child.once("exit", (code, signal) => {
      clearTimeout(timeout);
      complete({ code, signal, stderr });
    });
  });
}

async function sendStart(child: ChildProcess, message: WorkerStartMessage): Promise<void> {
  const validated = WorkerStartMessageSchema.parse(message);
  await new Promise<void>((complete, reject) => {
    child.send(validated, (error) => {
      if (error === null) complete();
      else reject(error);
    });
  });
}

async function reflogEntries(repositoryPath: string): Promise<readonly string[]> {
  const result = await runCommand(
    "git",
    ["reflog", "show", "--format=%H", TARGET_REF],
    { cwd: repositoryPath },
  );
  if (result.exitCode !== 0) throw new Error(result.stderr);
  return result.stdout.trim().split("\n").filter((entry) => entry.length > 0);
}

describe("real publisher crash recovery", () => {
  it("kills the publisher after CAS, reopens SQLite, and returns the original result idempotently", async () => {
    await mkdir(STAGE_ROOT, { recursive: true });
    const fixture = await createConcurrentGitFixture(STAGE_ROOT, randomUUID());
    roots.add(fixture.root);
    const configured = await runCommand(
      "git",
      ["config", "core.logAllRefUpdates", "true"],
      { cwd: fixture.originPath },
    );
    expect(configured.exitCode).toBe(0);
    const taskOid = await commitTask(fixture);
    const operationId = randomUUID();
    const store = new StateStore(fixture.statePath);
    const lease = requireLease(
      store.acquireLease({
        resourceId: "task-a",
        holderId: "sssf-stage0-p3-crash-publisher",
        now: NOW,
        ttlMs: 1_000,
      }),
    );
    store.compareAndUpdateTask({
      taskId: "task-a",
      expectedVersion: 0,
      fencingToken: lease.fencingToken,
      state: "pending",
      headOid: taskOid,
      now: NOW,
    });
    store.close();
    const child = spawnWorker();
    const messagePromise = waitForWorkerMessage(child, 10_000);
    const exitPromise = waitForExit(child, 10_000);
    void exitPromise.catch(() => undefined);
    await sendStart(child, {
      kind: "start",
      originPath: fixture.originPath,
      statePath: fixture.statePath,
      worktreesRoot: resolve(fixture.root, "worktrees"),
      operationId,
      taskId: "task-a",
      taskOid,
      targetRef: TARGET_REF,
      fencingToken: lease.fencingToken,
      expectedProjectionVersion: 1,
      now: NOW,
    });

    const marker = await messagePromise;
    expect(marker).toMatchObject({ kind: "ref-updated", operationId });
    expect(await fixture.origin.readRef(TARGET_REF)).toEqual({ oid: marker.preparedNewOid });
    expect(child.kill("SIGKILL")).toBe(true);
    expect(await exitPromise).toMatchObject({ code: null, signal: "SIGKILL", stderr: "" });
    expect(await reflogEntries(fixture.originPath)).toEqual([marker.preparedNewOid]);

    const restartedStore = new StateStore(fixture.statePath);
    try {
      const recovered = await recoverIntegrations({
        repository: fixture.origin,
        store: restartedStore,
        worktreesRoot: resolve(fixture.root, "worktrees"),
        holderId: "sssf-stage0-p3-crash-recovery",
        now: RECOVERY_NOW,
        leaseTtlMs: 10_000,
      });
      expect(recovered).toMatchObject([
        {
          operationId,
          decision: "already-published",
          operation: { state: "succeeded", preparedNewOid: marker.preparedNewOid },
        },
      ]);
      expect(await reflogEntries(fixture.originPath)).toEqual([marker.preparedNewOid]);
      expect(await fixture.origin.readRef(`refs/sssf/integration/${operationId}`)).toEqual({
        oid: marker.preparedNewOid,
      });
      expect(await fixture.origin.fsck()).toEqual({ clean: true });
      expect(await recoverIntegrations({
        repository: fixture.origin,
        store: restartedStore,
        worktreesRoot: resolve(fixture.root, "worktrees"),
        holderId: "sssf-stage0-p3-crash-recovery",
        now: RECOVERY_NOW,
        leaseTtlMs: 10_000,
      })).toEqual([]);

      const freshPublisher = new GitIntegrationPublisher({
        repository: fixture.origin,
        store: restartedStore,
        worktreesRoot: resolve(fixture.root, "worktrees"),
      });
      const original = await freshPublisher.publish(operationId, lease.fencingToken);
      expect(original).toMatchObject({
        operation: { operationId, state: "succeeded", preparedNewOid: marker.preparedNewOid },
        currentOid: marker.preparedNewOid,
      });
      expect(await reflogEntries(fixture.originPath)).toEqual([marker.preparedNewOid]);

      const integrationPath = resolve(fixture.root, `worktrees/integration-${operationId}`);
      expect(existsSync(integrationPath)).toBe(false);
      const worktreeList = await runCommand(
        "git",
        ["worktree", "list", "--porcelain"],
        { cwd: fixture.originPath },
      );
      expect(worktreeList.exitCode).toBe(0);
      expect(worktreeList.stdout).not.toContain(integrationPath);
      const files = await readdir(fixture.root, { recursive: true });
      expect(files.filter((file) => file.endsWith(".lock"))).toEqual([]);
      expect(children.has(child)).toBe(false);
    } finally {
      restartedStore.close();
    }
  });
});
