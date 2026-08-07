import { randomUUID } from "node:crypto";
import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { afterEach, describe, expect, it } from "vitest";
import { runCommand } from "../../../packages/prototype-kit/src/index.js";
import { createConcurrentGitFixture, type ConcurrentGitFixture } from "./fixture.js";
import { GitRepository } from "./git.js";
import { GitIntegrationPublisher, type PublicationFailpoint } from "./integration.js";
import type { Lease } from "./lease.js";
import { recoverIntegrations } from "./recovery.js";
import { OidSchema, type IntegrationOperation } from "./schema.js";
import { StateStore } from "./state-store.js";

const STAGE_ROOT = resolve(import.meta.dirname, "../../../tmp/stage0");
const NOW = "2026-08-06T00:00:00.000Z";
const AFTER_LEASE_EXPIRY = "2026-08-06T00:00:02.000Z";
const TARGET_REF = "refs/heads/integration/main";
const CHILD_INPUT_ENV = "SSSF_STAGE0_P3_CHILD_INPUT";
const childProcesses = new Set<ChildProcess>();
const roots = new Set<string>();

const ChildCommonInputSchema = z
  .object({
    originPath: z.string().min(1),
    statePath: z.string().min(1),
    worktreesRoot: z.string().min(1),
    operationId: z.string().uuid(),
    taskId: z.string().min(1),
    taskOid: OidSchema,
    fencingToken: z.number().int().positive(),
  })
  .strict();

const ChildInputSchema = z.discriminatedUnion("mode", [
  ChildCommonInputSchema.extend({
    mode: z.literal("race"),
    readyPath: z.string().min(1),
    releasePath: z.string().min(1),
    resultPath: z.string().min(1),
  }).strict(),
  ChildCommonInputSchema.extend({
    mode: z.literal("crash"),
    markerPath: z.string().min(1),
  }).strict(),
  ChildCommonInputSchema.extend({
    mode: z.literal("retained-crash"),
    markerPath: z.string().min(1),
  }).strict(),
]);

const CrashMarkerSchema = z
  .object({
    kind: z.enum(["ref-updated", "retained-ref"]),
    operationId: z.string().uuid(),
    preparedNewOid: OidSchema,
  })
  .strict();

type ChildInput = z.infer<typeof ChildInputSchema>;

class PublishingBarrierStore extends StateStore {
  constructor(
    path: string,
    private readonly readyPath: string,
    private readonly releasePath: string,
  ) {
    super(path);
  }

  override markPublishing(value: unknown): IntegrationOperation {
    const operation = super.markPublishing(value);
    writeFileSync(this.readyPath, operation.operationId);
    const deadline = Date.now() + 10_000;
    const pause = new Int32Array(new SharedArrayBuffer(4));
    while (!existsSync(this.releasePath)) {
      if (Date.now() >= deadline) throw new Error(`Timed out waiting for publication barrier ${this.releasePath}.`);
      Atomics.wait(pause, 0, 0, 10);
    }
    return operation;
  }
}

async function runPublicationChild(rawInput: string): Promise<void> {
  const input = ChildInputSchema.parse(JSON.parse(rawInput));
  process.title = `sssf-stage0-p3-publisher-${input.taskId}`;
  const store =
    input.mode === "race"
      ? new PublishingBarrierStore(input.statePath, input.readyPath, input.releasePath)
      : new StateStore(input.statePath);
  const failpoint: PublicationFailpoint | undefined =
    input.mode === "crash"
      ? {
          async afterRefUpdated(operation) {
            writeFileSync(
              input.markerPath,
              JSON.stringify({
                kind: "ref-updated",
                operationId: operation.operationId,
                preparedNewOid: operation.preparedNewOid,
              }),
            );
            process.kill(process.pid, "SIGKILL");
            await new Promise<void>(() => undefined);
          },
        }
      : input.mode === "retained-crash"
        ? {
            async afterRetainedRef(preparation, preparedNewOid) {
              writeFileSync(
                input.markerPath,
                JSON.stringify({
                  kind: "retained-ref",
                  operationId: preparation.operationId,
                  preparedNewOid,
                }),
              );
              process.kill(process.pid, "SIGKILL");
              await new Promise<void>(() => undefined);
            },
          }
        : undefined;
  try {
    const publisher = new GitIntegrationPublisher({
      repository: new GitRepository(input.originPath),
      store,
      worktreesRoot: input.worktreesRoot,
      ...(failpoint === undefined ? {} : { failpoint }),
      clock: () => NOW,
    });
    const prepared = await publisher.prepare({
      operationId: input.operationId,
      taskId: input.taskId,
      taskOid: input.taskOid,
      targetRef: TARGET_REF,
      fencingToken: input.fencingToken,
      expectedProjectionVersion: 1,
      now: NOW,
    });
    const published = await publisher.publish(prepared.operationId, input.fencingToken);
    if (input.mode === "race") {
      await writeFile(
        input.resultPath,
        JSON.stringify({
          operationId: published.operation.operationId,
          preparedNewOid: published.operation.preparedNewOid,
          state: published.operation.state,
          currentOid: published.currentOid,
        }),
      );
    }
  } finally {
    store.close();
  }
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

async function commitTask(fixture: ConcurrentGitFixture, ref: string, filename: string): Promise<string> {
  const worktreePath = findWorktree(fixture, ref);
  await writeFile(join(worktreePath, filename), `${ref}\n`);
  const committed = await new GitRepository(worktreePath).commitAll(`checkpoint ${ref}`);
  await fixture.repository.pushRef("origin", ref);
  return committed.oid;
}

function initializeTask(
  store: StateStore,
  taskId: string,
  taskOid: string,
  holderId: string,
  ttlMs = 60_000,
): Lease {
  const lease = requireLease(
    store.acquireLease({ resourceId: taskId, holderId, now: NOW, ttlMs }),
  );
  store.compareAndUpdateTask({
    taskId,
    expectedVersion: 0,
    fencingToken: lease.fencingToken,
    state: "pending",
    headOid: taskOid,
    now: NOW,
  });
  return lease;
}

async function waitForFiles(paths: readonly string[], timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  const pause = new Int32Array(new SharedArrayBuffer(4));
  while (!paths.every((path) => existsSync(path))) {
    if (Date.now() >= deadline) throw new Error(`Timed out waiting for ${paths.join(", ")}.`);
    Atomics.wait(pause, 0, 0, 10);
  }
}

function spawnPublisher(input: ChildInput): ChildProcess {
  const child = spawn(process.execPath, ["--import", "tsx", import.meta.filename], {
    cwd: resolve(import.meta.dirname, "../../.."),
    env: {
      ...process.env,
      TMPDIR: STAGE_ROOT,
      TMP: STAGE_ROOT,
      TEMP: STAGE_ROOT,
      [CHILD_INPUT_ENV]: JSON.stringify(input),
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  childProcesses.add(child);
  child.once("exit", () => childProcesses.delete(child));
  return child;
}

interface ChildExit {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly stderr: string;
}

async function waitForChildExit(child: ChildProcess, timeoutMs: number): Promise<ChildExit> {
  let stderr = "";
  child.stderr?.setEncoding("utf8").on("data", (chunk: string) => {
    stderr += chunk;
  });
  return await new Promise<ChildExit>((complete, reject) => {
    const timeout = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`Publisher child timed out after ${timeoutMs}ms.`));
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

async function waitForChild(child: ChildProcess, timeoutMs: number): Promise<void> {
  const exit = await waitForChildExit(child, timeoutMs);
  if (exit.code !== 0) {
    throw new Error(
      `Publisher child exited with code ${String(exit.code)} signal ${String(exit.signal)}: ${exit.stderr}`,
    );
  }
}

async function terminateChild(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = waitForChildExit(child, 2_000);
  child.kill("SIGKILL");
  await exited;
}

async function createFixture(): Promise<ConcurrentGitFixture> {
  await mkdir(STAGE_ROOT, { recursive: true });
  const fixture = await createConcurrentGitFixture(STAGE_ROOT, randomUUID());
  roots.add(fixture.root);
  return fixture;
}

function defineTests(): void {
  afterEach(async () => {
    await Promise.all([...childProcesses].map(async (child) => await terminateChild(child)));
    childProcesses.clear();
    await Promise.all([...roots].map(async (root) => await rm(root, { recursive: true, force: true })));
    roots.clear();
  });

  describe("concurrent Git fixture", () => {
    it("decodes NUL porcelain output for a bare repository", async () => {
      const fixture = await createFixture();

      expect(await fixture.origin.worktreeList()).toEqual({
        worktrees: [{ path: fixture.originPath }],
      });
      expect(fixture.commands.at(-1)).toEqual({
        args: ["worktree", "list", "--porcelain", "-z"],
        cwd: fixture.originPath,
      });
    });

    it("uses separate indexes and refs for each physical worktree", async () => {
      const fixture = await createFixture();

      expect(fixture.worktrees.map((worktree) => worktree.path)).toEqual([
        resolve(fixture.root, "worktrees/task-a"),
        resolve(fixture.root, "worktrees/task-b"),
        resolve(fixture.root, `worktrees/integration-${fixture.operationId}`),
      ]);
      expect(fixture.statePath).toBe(resolve(fixture.root, "state/p3.sqlite"));
      expect(new Set(fixture.worktrees.map((worktree) => worktree.indexPath)).size).toBe(3);
      expect(fixture.worktrees.map((worktree) => worktree.ref)).toEqual([
        "refs/heads/tasks/a",
        "refs/heads/tasks/b",
        TARGET_REF,
      ]);
      expect(new Set(fixture.worktrees.map((worktree) => worktree.ref)).size).toBe(3);
      const attachedBranches = (await fixture.repository.worktreeList()).worktrees
        .filter((worktree) => worktree.path.startsWith(resolve(fixture.root, "worktrees")))
        .map(({ path, branch }) => ({ path, branch }));
      expect(attachedBranches).toHaveLength(3);
      expect(attachedBranches).toEqual(
        expect.arrayContaining([
          { path: resolve(fixture.root, "worktrees/task-a"), branch: "refs/heads/tasks/a" },
          { path: resolve(fixture.root, "worktrees/task-b"), branch: "refs/heads/tasks/b" },
          {
            path: resolve(fixture.root, `worktrees/integration-${fixture.operationId}`),
            branch: TARGET_REF,
          },
        ]),
      );
      expect(fixture.commands).not.toHaveLength(0);
      expect(fixture.commands.every((command) => command.cwd.length > 0)).toBe(true);
      expect(await fixture.origin.fsck()).toEqual({ clean: true });
    });
  });

  describe("integration publisher", () => {
    it("prepares durably, publishes with expected-old CAS, and removes its disposable worktree", async () => {
      const fixture = await createFixture();
      const taskOid = await commitTask(fixture, "refs/heads/tasks/a", "task-a.txt");
      const operationId = randomUUID();
      const disposablePath = resolve(fixture.root, `worktrees/integration-${operationId}`);
      const store = new StateStore(fixture.statePath);
      const lease = initializeTask(store, "task-a", taskOid, "sssf-stage0-p3-lifecycle");
      let preparedSnapshot: unknown;
      let publishingSnapshot: unknown;
      const failpoint: PublicationFailpoint = {
        async afterPrepared(operation) {
          const database = new DatabaseSync(fixture.statePath);
          preparedSnapshot = database
            .prepare(
              "SELECT expected_old_oid AS expectedOldOid, prepared_new_oid AS preparedNewOid, fencing_token AS fencingToken, state FROM integration_operations WHERE operation_id = ?",
            )
            .get(operation.operationId);
          database.close();
        },
        async afterRefUpdated(operation) {
          expect(await fixture.origin.readRef(operation.targetRef)).toEqual({ oid: operation.preparedNewOid });
          const database = new DatabaseSync(fixture.statePath);
          publishingSnapshot = database
            .prepare("SELECT state FROM integration_operations WHERE operation_id = ?")
            .get(operation.operationId);
          database.close();
        },
      };
      const publisher = new GitIntegrationPublisher({
        repository: fixture.origin,
        store,
        worktreesRoot: resolve(fixture.root, "worktrees"),
        failpoint,
        clock: () => NOW,
      });

      try {
        const prepared = await publisher.prepare({
          operationId,
          taskId: "task-a",
          taskOid,
          targetRef: TARGET_REF,
          fencingToken: lease.fencingToken,
          expectedProjectionVersion: 1,
          now: NOW,
        });
        const result = await publisher.publish(operationId, lease.fencingToken);

        expect(preparedSnapshot).toEqual({
          expectedOldOid: prepared.expectedOldOid,
          preparedNewOid: prepared.preparedNewOid,
          fencingToken: lease.fencingToken,
          state: "prepared",
        });
        expect(publishingSnapshot).toEqual({ state: "publishing" });
        expect(await fixture.origin.readRef(`refs/sssf/integration/${operationId}`)).toEqual({
          oid: prepared.preparedNewOid,
        });
        expect(result).toEqual({
          operation: { ...prepared, state: "succeeded", completedAt: NOW },
          currentOid: prepared.preparedNewOid,
        });
        expect((await fixture.repository.worktreeList()).worktrees.map((worktree) => worktree.path)).not.toContain(
          disposablePath,
        );
        expect(existsSync(disposablePath)).toBe(false);

        const update = fixture.commands.findLast(
          (command) => command.args[0] === "update-ref" && command.args[1] === TARGET_REF,
        );
        expect(update?.args).toEqual([
          "update-ref",
          TARGET_REF,
          prepared.preparedNewOid,
          prepared.expectedOldOid,
        ]);
        const database = new DatabaseSync(fixture.statePath);
        expect(
          database
            .prepare("SELECT state, result_oid AS resultOid FROM integration_operations WHERE operation_id = ?")
            .get(operationId),
        ).toEqual({ state: "succeeded", resultOid: prepared.preparedNewOid });
        expect(
          database
            .prepare("SELECT state, head_oid AS headOid FROM task_projections WHERE task_id = ?")
            .get("task-a"),
        ).toEqual({ state: "succeeded", headOid: prepared.preparedNewOid });
        database.close();
      } finally {
        store.close();
      }
    });

    it("revalidates the lease at publication time and leaves an expired operation recoverable", async () => {
      const fixture = await createFixture();
      const targetBefore = await fixture.origin.readRef(TARGET_REF);
      const taskOid = await commitTask(fixture, "refs/heads/tasks/a", "task-a.txt");
      const operationId = randomUUID();
      const worktreePath = resolve(fixture.root, `worktrees/integration-${operationId}`);
      const store = new StateStore(fixture.statePath);
      const lease = initializeTask(store, "task-a", taskOid, "sssf-stage0-p3-expiring", 1_000);
      const publisher = new GitIntegrationPublisher({
        repository: fixture.origin,
        store,
        worktreesRoot: resolve(fixture.root, "worktrees"),
        clock: () => AFTER_LEASE_EXPIRY,
      });

      try {
        const prepared = await publisher.prepare({
          operationId,
          taskId: "task-a",
          taskOid,
          targetRef: TARGET_REF,
          fencingToken: lease.fencingToken,
          expectedProjectionVersion: 1,
          now: NOW,
        });

        await expect(publisher.publish(operationId, lease.fencingToken)).rejects.toThrow(
          "Lease for task-a is no longer current.",
        );
        expect(await fixture.origin.readRef(TARGET_REF)).toEqual(targetBefore);
        expect(store.listRecoverable()).toEqual([prepared]);
        expect(await fixture.origin.readRef(`refs/sssf/integration/${operationId}`)).toEqual({
          oid: prepared.preparedNewOid,
        });
        expect(existsSync(worktreePath)).toBe(true);
      } finally {
        store.close();
      }
    });

    it("preserves an unmerged preparation worktree as diagnostic evidence", async () => {
      const fixture = await createFixture();
      const taskPath = findWorktree(fixture, "refs/heads/tasks/a");
      await writeFile(join(taskPath, "README.md"), "task side\n");
      const taskOid = (await new GitRepository(taskPath).commitAll("conflicting task change")).oid;
      await fixture.repository.pushRef("origin", "refs/heads/tasks/a");
      const integrationPath = findWorktree(fixture, TARGET_REF);
      await writeFile(join(integrationPath, "README.md"), "integration side\n");
      await new GitRepository(integrationPath).commitAll("conflicting integration change");
      await fixture.repository.pushRef("origin", TARGET_REF);
      const operationId = randomUUID();
      const diagnosticPath = resolve(fixture.root, `worktrees/integration-${operationId}`);
      const store = new StateStore(fixture.statePath);
      const lease = initializeTask(store, "task-a", taskOid, "sssf-stage0-p3-conflict-worker");
      const publisher = new GitIntegrationPublisher({
        repository: fixture.origin,
        store,
        worktreesRoot: resolve(fixture.root, "worktrees"),
      });

      try {
        await expect(
          publisher.prepare({
            operationId,
            taskId: "task-a",
            taskOid,
            targetRef: TARGET_REF,
            fencingToken: lease.fencingToken,
            expectedProjectionVersion: 1,
            now: NOW,
          }),
        ).rejects.toThrow(`Task task-a does not merge cleanly into ${TARGET_REF}.`);

        expect(existsSync(diagnosticPath)).toBe(true);
        const database = new DatabaseSync(fixture.statePath);
        expect(
          database
            .prepare(
              "SELECT operation_id AS operationId, task_id AS taskId, target_ref AS targetRef, task_oid AS taskOid, expected_old_oid AS expectedOldOid, fencing_token AS fencingToken, state FROM integration_preparations WHERE operation_id = ?",
            )
            .get(operationId),
        ).toEqual({
          operationId,
          taskId: "task-a",
          targetRef: TARGET_REF,
          taskOid,
          expectedOldOid: expect.stringMatching(/^[0-9a-f]{40,64}$/u),
          fencingToken: lease.fencingToken,
          state: "conflicted",
        });
        database.close();
        const status = await runGit(["status", "--porcelain"], diagnosticPath);
        expect(status).toContain("UU README.md");
        const worktrees = await runGit(["worktree", "list", "--porcelain"], fixture.originPath);
        expect(worktrees).toContain(diagnosticPath);
      } finally {
        store.close();
      }
    });

    it("rejects stale preparation before creating any exact operation artifact", async () => {
      const fixture = await createFixture();
      const taskOid = await commitTask(fixture, "refs/heads/tasks/a", "task-a.txt");
      const operationId = randomUUID();
      const diagnosticPath = resolve(fixture.root, `worktrees/integration-${operationId}`);
      const store = new StateStore(fixture.statePath);
      const lease = initializeTask(store, "task-a", taskOid, "sssf-stage0-p3-stale-prepare", 1_000);
      const publisher = new GitIntegrationPublisher({
        repository: fixture.origin,
        store,
        worktreesRoot: resolve(fixture.root, "worktrees"),
      });

      try {
        await expect(
          publisher.prepare({
            operationId,
            taskId: "task-a",
            taskOid,
            targetRef: TARGET_REF,
            fencingToken: lease.fencingToken,
            expectedProjectionVersion: 1,
            now: AFTER_LEASE_EXPIRY,
          }),
        ).rejects.toThrow("Lease for task-a is no longer current.");

        expect(existsSync(diagnosticPath)).toBe(false);
        expect(await fixture.origin.readRef(`refs/sssf/integration/${operationId}`)).toEqual({ oid: null });
      } finally {
        store.close();
      }
    });

    it("rejects a same-lease projection advance while a preparation owns the task before the next Git write", async () => {
      const fixture = await createFixture();
      const taskOid = await commitTask(fixture, "refs/heads/tasks/a", "task-a.txt");
      const operationId = randomUUID();
      const worktreePath = resolve(fixture.root, `worktrees/integration-${operationId}`);
      const store = new StateStore(fixture.statePath);
      const lease = initializeTask(store, "task-a", taskOid, "sssf-stage0-p3-preparation-owner");
      class ProjectionAdvanceAttemptRepository extends GitRepository {
        override async createWorktree(path: string, ref: string): Promise<{ readonly path: string; readonly indexPath: string }> {
          const created = await super.createWorktree(path, ref);
          store.compareAndUpdateTask({
            taskId: "task-a",
            expectedVersion: 1,
            fencingToken: lease.fencingToken,
            state: "integrating",
            headOid: taskOid,
            now: NOW,
          });
          return created;
        }
      }
      const publisher = new GitIntegrationPublisher({
        repository: new ProjectionAdvanceAttemptRepository(fixture.originPath, fixture.origin.commands),
        store,
        worktreesRoot: resolve(fixture.root, "worktrees"),
      });

      try {
        await expect(
          publisher.prepare({
            operationId,
            taskId: "task-a",
            taskOid,
            targetRef: TARGET_REF,
            fencingToken: lease.fencingToken,
            expectedProjectionVersion: 1,
            now: NOW,
          }),
        ).rejects.toThrow("active preparation");

        expect(fixture.commands.some((command) => command.args[0] === "merge")).toBe(false);
        expect(await fixture.origin.readRef(`refs/sssf/integration/${operationId}`)).toEqual({ oid: null });
        expect(store.findPreparation(operationId)).toMatchObject({
          operationId,
          state: "preparing",
          worktreePath,
        });
      } finally {
        store.close();
      }
    });

    it("lets exactly one of two real publisher processes win the same expected-old CAS", async () => {
      const fixture = await createFixture();
      const [taskAOid, taskBOid] = await Promise.all([
        commitTask(fixture, "refs/heads/tasks/a", "task-a.txt"),
        commitTask(fixture, "refs/heads/tasks/b", "task-b.txt"),
      ]);
      const store = new StateStore(fixture.statePath);
      const taskALease = initializeTask(store, "task-a", taskAOid, "sssf-stage0-p3-worker-a");
      const taskBLease = initializeTask(store, "task-b", taskBOid, "sssf-stage0-p3-worker-b");
      store.close();

      const barrierRoot = resolve(fixture.root, "sssf-stage0-p3-publication-barrier");
      await mkdir(barrierRoot, { recursive: true });
      const releasePath = resolve(barrierRoot, "sssf-stage0-p3-release");
      const inputs = [
        {
          mode: "race",
          originPath: fixture.originPath,
          statePath: fixture.statePath,
          worktreesRoot: resolve(fixture.root, "worktrees"),
          operationId: randomUUID(),
          taskId: "task-a",
          taskOid: taskAOid,
          fencingToken: taskALease.fencingToken,
          readyPath: resolve(barrierRoot, "sssf-stage0-p3-ready-a"),
          releasePath,
          resultPath: resolve(barrierRoot, "sssf-stage0-p3-result-a.json"),
        },
        {
          mode: "race",
          originPath: fixture.originPath,
          statePath: fixture.statePath,
          worktreesRoot: resolve(fixture.root, "worktrees"),
          operationId: randomUUID(),
          taskId: "task-b",
          taskOid: taskBOid,
          fencingToken: taskBLease.fencingToken,
          readyPath: resolve(barrierRoot, "sssf-stage0-p3-ready-b"),
          releasePath,
          resultPath: resolve(barrierRoot, "sssf-stage0-p3-result-b.json"),
        },
      ] as const satisfies readonly ChildInput[];
      const children = inputs.map((input) => spawnPublisher(input));
      const childrenCompleted = Promise.all(children.map((child) => waitForChild(child, 10_000)));
      void childrenCompleted.catch(() => undefined);

      await waitForFiles(
        inputs.map((input) => input.readyPath),
        10_000,
      );
      const barrierDatabase = new DatabaseSync(fixture.statePath);
      expect(
        barrierDatabase
          .prepare("SELECT state FROM integration_operations ORDER BY operation_id")
          .all(),
      ).toEqual([{ state: "publishing" }, { state: "publishing" }]);
      barrierDatabase.close();
      await writeFile(releasePath, "release\n");
      await childrenCompleted;

      const results = await Promise.all(
        inputs.map(async (input) =>
          z
            .object({
              operationId: z.string().uuid(),
              preparedNewOid: OidSchema,
              state: z.enum(["succeeded", "conflicted"]),
              currentOid: OidSchema,
            })
            .strict()
            .parse(JSON.parse(await readFile(input.resultPath, "utf8"))),
        ),
      );
      const winner = results.find((result) => result.state === "succeeded");
      const loser = results.find((result) => result.state === "conflicted");
      if (winner === undefined || loser === undefined) throw new Error("Expected one CAS winner and one conflict.");

      expect(results.map((result) => result.state).sort()).toEqual(["conflicted", "succeeded"]);
      expect(await fixture.origin.readRef(TARGET_REF)).toEqual({ oid: winner.preparedNewOid });
      expect(loser.currentOid).toBe(winner.preparedNewOid);
      expect(await fixture.origin.readRef("refs/heads/tasks/a")).toEqual({ oid: taskAOid });
      expect(await fixture.origin.readRef("refs/heads/tasks/b")).toEqual({ oid: taskBOid });
      expect(await fixture.origin.readRef(`refs/sssf/integration/${winner.operationId}`)).toEqual({
        oid: winner.preparedNewOid,
      });
      expect(await fixture.origin.readRef(`refs/sssf/integration/${loser.operationId}`)).toEqual({
        oid: loser.preparedNewOid,
      });

      const database = new DatabaseSync(fixture.statePath);
      expect(
        database
          .prepare("SELECT state, head_oid AS headOid FROM task_projections ORDER BY task_id")
          .all(),
      ).toEqual([
        results[0]?.state === "succeeded"
          ? { state: "succeeded", headOid: winner.preparedNewOid }
          : { state: "conflicted", headOid: winner.preparedNewOid },
        results[1]?.state === "succeeded"
          ? { state: "succeeded", headOid: winner.preparedNewOid }
          : { state: "conflicted", headOid: winner.preparedNewOid },
      ]);
      expect(
        database
          .prepare("SELECT state FROM integration_operations ORDER BY operation_id")
          .all()
          .map((row) => z.object({ state: z.enum(["succeeded", "conflicted"]) }).parse(row).state)
          .sort(),
      ).toEqual(["conflicted", "succeeded"]);
      database.close();
      expect(await fixture.origin.fsck()).toEqual({ clean: true });
    });

    it("leaves a recoverable publishing row and diagnostic worktree after a real post-CAS SIGKILL", async () => {
      const fixture = await createFixture();
      const taskOid = await commitTask(fixture, "refs/heads/tasks/a", "task-a.txt");
      const operationId = randomUUID();
      const store = new StateStore(fixture.statePath);
      const lease = initializeTask(store, "task-a", taskOid, "sssf-stage0-p3-crash-worker");
      store.close();

      const crashRoot = resolve(fixture.root, "sssf-stage0-p3-crash-window");
      await mkdir(crashRoot, { recursive: true });
      const markerPath = resolve(crashRoot, "sssf-stage0-p3-ref-updated.json");
      const input = {
        mode: "crash",
        originPath: fixture.originPath,
        statePath: fixture.statePath,
        worktreesRoot: resolve(fixture.root, "worktrees"),
        operationId,
        taskId: "task-a",
        taskOid,
        fencingToken: lease.fencingToken,
        markerPath,
      } as const satisfies ChildInput;
      const child = spawnPublisher(input);
      const childExited = waitForChildExit(child, 10_000);
      void childExited.catch(() => undefined);

      await waitForFiles([markerPath], 10_000);
      const marker = CrashMarkerSchema.parse(JSON.parse(await readFile(markerPath, "utf8")));
      const exit = await childExited;

      expect(exit).toMatchObject({ code: null, signal: "SIGKILL" });
      expect(marker).toEqual({ kind: "ref-updated", operationId, preparedNewOid: marker.preparedNewOid });
      expect(await fixture.origin.readRef(TARGET_REF)).toEqual({ oid: marker.preparedNewOid });
      expect(await fixture.origin.readRef(`refs/sssf/integration/${operationId}`)).toEqual({
        oid: marker.preparedNewOid,
      });

      const restartedStore = new StateStore(fixture.statePath);
      try {
        expect(restartedStore.listRecoverable()).toEqual([
          {
            operationId,
            taskId: "task-a",
            targetRef: TARGET_REF,
            expectedOldOid: expect.stringMatching(/^[0-9a-f]{40,64}$/u),
            preparedNewOid: marker.preparedNewOid,
            fencingToken: lease.fencingToken,
            state: "publishing",
            createdAt: NOW,
            completedAt: null,
          },
        ]);
      } finally {
        restartedStore.close();
      }

      const lockProbe = new DatabaseSync(fixture.statePath, { timeout: 1_000 });
      lockProbe.exec("BEGIN IMMEDIATE");
      lockProbe.exec("ROLLBACK");
      lockProbe.close();
      const diagnosticPath = resolve(fixture.root, `worktrees/integration-${operationId}`);
      expect(existsSync(diagnosticPath)).toBe(true);
      expect(await new GitRepository(diagnosticPath).readRef("HEAD")).toEqual({ oid: marker.preparedNewOid });
      expect(childProcesses.has(child)).toBe(false);
    });

    it("recovers a real crash after the retained ref from durable preparation facts", async () => {
      const fixture = await createFixture();
      const taskOid = await commitTask(fixture, "refs/heads/tasks/a", "task-a.txt");
      const operationId = randomUUID();
      const store = new StateStore(fixture.statePath);
      const lease = initializeTask(store, "task-a", taskOid, "sssf-stage0-p3-retained-crash", 1_000);
      store.close();
      const markerPath = resolve(fixture.root, "retained-ref.json");
      const child = spawnPublisher({
        mode: "retained-crash",
        originPath: fixture.originPath,
        statePath: fixture.statePath,
        worktreesRoot: resolve(fixture.root, "worktrees"),
        operationId,
        taskId: "task-a",
        taskOid,
        fencingToken: lease.fencingToken,
        markerPath,
      });
      const exited = waitForChildExit(child, 10_000);
      void exited.catch(() => undefined);

      await waitForFiles([markerPath], 10_000);
      const marker = CrashMarkerSchema.parse(JSON.parse(await readFile(markerPath, "utf8")));
      expect(marker.kind).toBe("retained-ref");
      expect(await exited).toMatchObject({ code: null, signal: "SIGKILL" });
      expect(await fixture.origin.readRef(`refs/sssf/integration/${operationId}`)).toEqual({
        oid: marker.preparedNewOid,
      });

      const restarted = new StateStore(fixture.statePath);
      try {
        expect(restarted.findIntegration(operationId)).toBeUndefined();
        expect(restarted.listPreparations()).toEqual([
          expect.objectContaining({
            operationId,
            taskId: "task-a",
            taskOid,
            expectedProjectionVersion: 1,
            state: "preparing",
          }),
        ]);

        expect(
          await recoverIntegrations({
            repository: fixture.origin,
            store: restarted,
            worktreesRoot: resolve(fixture.root, "worktrees"),
            holderId: "sssf-stage0-p3-retained-recovery",
            now: AFTER_LEASE_EXPIRY,
            leaseTtlMs: 10_000,
          }),
        ).toMatchObject([{ operationId, decision: "already-published", operation: { state: "succeeded" } }]);
        expect(restarted.listPreparations()).toEqual([]);
        expect(existsSync(resolve(fixture.root, `worktrees/integration-${operationId}`))).toBe(false);
      } finally {
        restarted.close();
      }
    });
  });
}

async function runGit(args: readonly string[], cwd: string): Promise<string> {
  const result = await runCommand("git", args, { cwd });
  if (result.exitCode !== 0) throw new Error(result.stderr);
  return result.stdout;
}

const childInput = process.env[CHILD_INPUT_ENV];
if (childInput === undefined) defineTests();
else await runPublicationChild(childInput);
