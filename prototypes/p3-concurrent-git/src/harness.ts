import { randomUUID } from "node:crypto";
import { type ChildProcess, spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync } from "node:fs";
import { mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { basename, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { backup, DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { runCommand } from "../../../packages/prototype-kit/src/index.js";
import { createConcurrentGitFixture, type ConcurrentGitFixture } from "./fixture.js";
import { GitRepository } from "./git.js";
import { GitIntegrationPublisher } from "./integration.js";
import type { Lease } from "./lease.js";
import { recoverIntegrations, type RecoveryResult } from "./recovery.js";
import {
  IntegrationOperationSchema,
  OidSchema,
  PreparationIntentSchema,
  type IntegrationOperation,
} from "./schema.js";
import { StateStore, TaskEventSchema, TaskProjectionSchema } from "./state-store.js";
import {
  WorkerMessageSchema,
  WorkerStartMessageSchema,
  type WorkerStartMessage,
} from "./worker-process.js";

const STAGE_ROOT = resolve(import.meta.dirname, "../../../tmp/stage0");
const P3_ARTIFACTS_ROOT = resolve(STAGE_ROOT, "artifacts/stage0/p3");
const TARGET_REF = "refs/heads/integration/main";
const NOW = "2026-08-06T00:00:00.000Z";
const RECOVERY_NOW = "2026-08-06T00:00:02.000Z";
const CHILD_INPUT_ENV = "SSSF_STAGE0_P3_HARNESS_INPUT";
const tempEnv = { TMPDIR: STAGE_ROOT, TMP: STAGE_ROOT, TEMP: STAGE_ROOT } as const;
const MAX_CHILD_LOG_BYTES = 16 * 1024;
const MAX_ARTIFACT_TEXT_BYTES = 64 * 1024;
const MAX_DATABASE_ARTIFACT_BYTES = 1024 * 1024;

export const FAILURE_SCENARIOS = [
  "retry-after-precommit-failure",
  "publication-race",
  "post-cas-crash",
  "stale-fence-restart",
  "merge-conflict",
  "dual-recovery-restart",
] as const;

const FailureScenarioSchema = z.enum(FAILURE_SCENARIOS);
type FailureScenario = z.infer<typeof FailureScenarioSchema>;

const RefFactSchema = z.object({ ref: z.string().startsWith("refs/"), oid: OidSchema.nullable() }).strict();
const WorktreeFactSchema = z
  .object({ ref: z.string().startsWith("refs/heads/"), path: z.string().min(1), registered: z.boolean() })
  .strict();
const DiagnosticWorktreeFactSchema = z
  .object({ path: z.string().min(1), exists: z.boolean(), registered: z.boolean() })
  .strict();
const OperationRowSchema = IntegrationOperationSchema.extend({
  resultOid: OidSchema.nullable(),
  errorCode: z.string().nullable(),
}).strict();
const ProjectionRebuildFactSchema = z
  .object({
    eventCount: z.number().int().positive(),
    taskCount: z.number().int().positive(),
    appendOnlyUpdateRejected: z.literal(true),
    appendOnlyDeleteRejected: z.literal(true),
    eventContinuityPassed: z.literal(true),
    deletedProjectionCount: z.number().int().positive(),
    rebuiltProjectionCount: z.number().int().positive(),
    projectionRebuildPassed: z.literal(true),
  })
  .strict();
const SnapshotSchema = z
  .object({
    fsck: z.object({ exitCode: z.number().int(), stdout: z.string(), stderr: z.string() }).strict(),
    worktreePorcelain: z.string(),
    worktreeFacts: z.array(WorktreeFactSchema).length(3),
    diagnosticWorktree: DiagnosticWorktreeFactSchema.nullable(),
    initialRefs: z.array(RefFactSchema).length(3),
    taskRefs: z.array(RefFactSchema).length(2),
    targetRef: RefFactSchema,
    retainedRefs: z.array(RefFactSchema),
    preparationRows: z.array(PreparationIntentSchema),
    operationRows: z.array(OperationRowSchema),
    projectionRows: z.array(TaskProjectionSchema),
    taskEventRows: z.array(TaskEventSchema).min(1),
    projectionRebuild: ProjectionRebuildFactSchema,
    indexPaths: z.array(z.string()).length(3),
    indexFacts: z.array(z.object({ path: z.string(), exists: z.boolean() }).strict()).length(3),
    lockFiles: z.array(z.string()),
    processIds: z.array(z.number().int().positive()).min(1),
  })
  .strict();

const OutcomeSchema = z.discriminatedUnion("scenario", [
  z
    .object({
      scenario: z.literal("retry-after-precommit-failure"),
      firstFailure: z.literal("before-commit"),
      operationStates: z.array(z.literal("succeeded")).length(2),
      projectionStates: z.array(z.literal("succeeded")).length(2),
    })
    .strict(),
  z
    .object({
      scenario: z.literal("publication-race"),
      operationStates: z.tuple([z.literal("conflicted"), z.literal("succeeded")]),
      projectionStates: z.tuple([z.literal("conflicted"), z.literal("succeeded")]),
    })
    .strict(),
  z
    .object({
      scenario: z.literal("post-cas-crash"),
      crashSignal: z.literal("SIGKILL"),
      recoveryDecisions: z.tuple([z.literal("already-published")]),
      operationStates: z.tuple([z.literal("succeeded")]),
      projectionStates: z.tuple([z.literal("succeeded")]),
    })
    .strict(),
  z
    .object({
      scenario: z.literal("stale-fence-restart"),
      staleWriterRejected: z.literal(true),
      recoveryDecisions: z.tuple([z.literal("already-published")]),
      operationStates: z.tuple([z.literal("succeeded")]),
      projectionStates: z.tuple([z.literal("succeeded")]),
    })
    .strict(),
  z
    .object({
      scenario: z.literal("merge-conflict"),
      diagnosticPresent: z.literal(true),
      diagnosticRegistered: z.literal(true),
      conflictStatus: z.literal("UU README.md"),
      operationStates: z.tuple([]),
      projectionStates: z.tuple([z.literal("pending")]),
    })
    .strict(),
  z
    .object({
      scenario: z.literal("dual-recovery-restart"),
      recoveryDecisions: z.tuple([z.literal("already-published"), z.literal("conflict")]),
      operationStates: z.tuple([z.literal("conflicted"), z.literal("succeeded")]),
      projectionStates: z.tuple([z.literal("conflicted"), z.literal("succeeded")]),
    })
    .strict(),
]);

const PublicOutcomeSchema = OutcomeSchema.transform(({ scenario: _scenario, ...outcome }) => outcome);

const FailureScenarioResultSchema = z
  .object({
    kind: z.literal("scenario-result"),
    iteration: z.number().int().nonnegative(),
    scenario: FailureScenarioSchema,
    fixtureId: z.string().uuid(),
    root: z.string().min(1),
    manifestPath: z.string().min(1),
    cleaned: z.literal(true),
    snapshot: SnapshotSchema,
    outcome: z.record(z.string(), z.unknown()),
  })
  .strict();

export type FailureScenarioResult = Omit<z.infer<typeof FailureScenarioResultSchema>, "kind"> & {
  readonly outcome: z.output<typeof PublicOutcomeSchema>;
};

const ManifestSchema = z
  .object({
    fixtureId: z.string().uuid(),
    root: z.string().min(1),
    manifestPath: z.string().min(1),
    ownedPaths: z.array(z.string().min(1)).min(1),
  })
  .strict();
type Manifest = z.infer<typeof ManifestSchema>;

const RecoveryResultSchema = z.array(
  z.union([
    z
      .object({
        operationId: z.string().uuid(),
        decision: z.enum(["already-published", "safe-to-retry", "conflict"]),
        currentOid: OidSchema,
        operation: IntegrationOperationSchema,
      })
      .strict(),
    z
      .object({
        operationId: z.string().uuid(),
        decision: z.literal("preparation-conflict"),
        diagnosticPath: z.string().min(1),
        evidence: z.string(),
      })
      .strict(),
    z
      .object({
        operationId: z.string().uuid(),
        decision: z.literal("unknown-repository-state"),
        evidence: z.string(),
      })
      .strict(),
    z
      .object({
        operationId: z.string().uuid(),
        decision: z.literal("lease-unavailable"),
        evidence: z.string(),
      })
      .strict(),
  ]),
);

const ChildInputSchema = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("scenario"),
      iteration: z.number().int().nonnegative(),
      scenario: FailureScenarioSchema,
      deadlineMs: z.number().int().positive(),
      artifactsRoot: z.string().min(1),
    })
    .strict(),
  z
    .object({ kind: z.literal("interrupt"), fixtureId: z.string().uuid(), deadlineMs: z.number().int().positive() })
    .strict(),
  z
    .object({
      kind: z.literal("task-attempt"),
      taskId: z.string().min(1),
      worktreePath: z.string().min(1),
      filename: z.string().min(1),
      failBeforeCommit: z.boolean(),
      releasePath: z.string().min(1).nullable(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("race-publisher"),
      originPath: z.string().min(1),
      statePath: z.string().min(1),
      worktreesRoot: z.string().min(1),
      operationId: z.string().uuid(),
      taskId: z.string().min(1),
      taskOid: OidSchema,
      fencingToken: z.number().int().positive(),
      releasePath: z.string().min(1),
      deadlineMs: z.number().int().positive(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("stale-publisher"),
      statePath: z.string().min(1),
      operationId: z.string().uuid(),
      taskId: z.string().min(1),
      fencingToken: z.number().int().positive(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("recovery"),
      originPath: z.string().min(1),
      statePath: z.string().min(1),
      worktreesRoot: z.string().min(1),
      holderId: z.string().startsWith("sssf-stage0-p3-"),
    })
    .strict(),
]);
type ChildInput = z.infer<typeof ChildInputSchema>;

const HarnessMessageSchema = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("manifest-ready"),
      fixtureId: z.string().uuid(),
      root: z.string().min(1),
      manifestPath: z.string().min(1),
    })
    .strict(),
  FailureScenarioResultSchema,
  z
    .object({
      kind: z.literal("scenario-error"),
      scenario: FailureScenarioSchema,
      fixtureId: z.string().uuid(),
      artifactPath: z.string().min(1),
      error: z.string().min(1),
    })
    .strict(),
  z
    .object({
      kind: z.literal("interrupt-ready"),
      fixtureId: z.string().uuid(),
      root: z.string().min(1),
      manifestPath: z.string().min(1),
    })
    .strict(),
  z
    .object({
      kind: z.literal("task-attempt"),
      taskId: z.string().min(1),
      state: z.enum(["failed-before-commit", "committed"]),
      oid: OidSchema,
    })
    .strict(),
  z
    .object({ kind: z.literal("task-ready"), taskId: z.string().min(1) }).strict(),
  z
    .object({ kind: z.literal("publisher-ready"), operationId: z.string().uuid() }).strict(),
  z
    .object({
      kind: z.literal("publisher-result"),
      operationId: z.string().uuid(),
      preparedNewOid: OidSchema,
      state: z.enum(["succeeded", "conflicted"]),
      currentOid: OidSchema,
    })
    .strict(),
  z
    .object({ kind: z.literal("stale-result"), rejected: z.boolean(), error: z.string() }).strict(),
  z.object({ kind: z.literal("recovery-result"), results: RecoveryResultSchema }).strict(),
]);
type HarnessMessage = z.infer<typeof HarnessMessageSchema>;

interface ChildHandle {
  readonly child: ChildProcess;
  readonly messages: HarnessMessage[];
  readonly events: EventEmitter;
  stdout: string;
  stderr: string;
  outputTruncated: boolean;
  parseError?: Error;
}

interface FixtureContext {
  readonly fixture: ConcurrentGitFixture;
  readonly manifest: Manifest;
  readonly children: Set<ChildHandle>;
  diagnosticWorktreePath?: string;
}

export async function runFailureMatrix(options: {
  readonly iterations: number;
  readonly deadlineMs: number;
  readonly artifactsRoot?: string;
}): Promise<readonly FailureScenarioResult[]> {
  const iterations = z.number().int().positive().parse(options.iterations);
  const deadlineMs = z.number().int().positive().parse(options.deadlineMs);
  const artifactsRoot = requireP3ArtifactsRoot(options.artifactsRoot ?? resolve(P3_ARTIFACTS_ROOT, randomUUID()));
  await mkdir(STAGE_ROOT, { recursive: true });
  const results: FailureScenarioResult[] = [];
  for (let iteration = 0; iteration < iterations; iteration += 1) {
    for (const scenario of FAILURE_SCENARIOS) {
      const handle = spawnHarnessChild({ kind: "scenario", iteration, scenario, deadlineMs, artifactsRoot });
      try {
        const message = await waitForMessage(handle, "scenario-result", deadlineMs);
        const exit = await waitForExit(handle, deadlineMs);
        if (exit.code !== 0 || exit.signal !== null) throw childFailure(handle, exit);
        const parsed = FailureScenarioResultSchema.parse(message);
        const decodedOutcome = OutcomeSchema.parse({ scenario: parsed.scenario, ...parsed.outcome });
        results.push({
          iteration: parsed.iteration,
          scenario: parsed.scenario,
          fixtureId: parsed.fixtureId,
          root: parsed.root,
          manifestPath: parsed.manifestPath,
          cleaned: parsed.cleaned,
          snapshot: parsed.snapshot,
          outcome: PublicOutcomeSchema.parse(decodedOutcome),
        });
      } catch (error: unknown) {
        await terminateHandle(handle, deadlineMs);
        throw error;
      }
    }
  }
  return results;
}

export async function interruptOwnedRun(deadlineMs: number): Promise<{
  readonly root: string;
  readonly manifestPath: string;
  readonly signal: NodeJS.Signals;
  readonly operationId: string;
  readonly operationState: "publishing";
  readonly activeWorktreePath: string;
  readonly activeWorktreeRegistered: true;
}> {
  const timeout = z.number().int().positive().parse(deadlineMs);
  await mkdir(STAGE_ROOT, { recursive: true });
  const handle = spawnHarnessChild({ kind: "interrupt", fixtureId: randomUUID(), deadlineMs: timeout });
  let ready: Extract<HarnessMessage, { kind: "interrupt-ready" }>;
  try {
    ready = await waitForMessage(handle, "interrupt-ready", timeout);
  } catch (error: unknown) {
    await terminateHandle(handle, timeout);
    throw error;
  }
  if (!handle.child.kill("SIGKILL")) throw new Error("Interrupted harness process was not running.");
  const exit = await waitForExit(handle, timeout);
  if (exit.signal !== "SIGKILL") throw childFailure(handle, exit);
  const { operations } = readDatabase(resolve(ready.root, "state", "p3.sqlite"));
  const operation = operations[0];
  if (operations.length !== 1 || operation?.state !== "publishing") {
    throw new Error("Interrupted run did not retain one active publishing operation.");
  }
  const activeWorktreePath = resolve(ready.root, "worktrees", `integration-${operation.operationId}`);
  const worktrees = await runGit(["worktree", "list", "--porcelain"], resolve(ready.root, "origin.git"));
  if (!existsSync(activeWorktreePath) || !worktrees.stdout.includes(`worktree ${activeWorktreePath}\n`)) {
    throw new Error("Interrupted run did not retain its active integration worktree.");
  }
  return {
    root: ready.root,
    manifestPath: ready.manifestPath,
    signal: exit.signal,
    operationId: operation.operationId,
    operationState: "publishing",
    activeWorktreePath,
    activeWorktreeRegistered: true,
  };
}

export async function cleanupOwnedManifest(manifestPath: string): Promise<void> {
  const exactManifestPath = resolve(z.string().min(1).parse(manifestPath));
  requireStagePath(exactManifestPath);
  const manifest = ManifestSchema.parse(JSON.parse(await readFile(exactManifestPath, "utf8")));
  if (resolve(manifest.manifestPath) !== exactManifestPath) throw new Error("Manifest path does not match its payload.");
  if (manifest.ownedPaths.length !== 1 || resolve(manifest.ownedPaths[0] ?? "") !== resolve(manifest.root)) {
    throw new Error("Fixture manifest must own exactly its fixture root.");
  }
  const exactRoot = resolve(manifest.root);
  requireStagePath(exactRoot);
  if (!basename(exactRoot).startsWith("sssf-stage0-p3-")) throw new Error("Refusing non-P3 fixture cleanup.");
  await rm(exactRoot, { recursive: true, force: true });
}

async function runScenario(input: Extract<ChildInput, { kind: "scenario" }>): Promise<void> {
  process.title = `sssf-stage0-p3-scenario-${input.scenario}`;
  const context = await createFixtureContext();
  emitMessage({
    kind: "manifest-ready",
    fixtureId: context.manifest.fixtureId,
    root: context.manifest.root,
    manifestPath: context.manifest.manifestPath,
  });
  try {
    const outcome = await executeScenario(input.scenario, context, input.deadlineMs);
    await terminateChildren(context.children, input.deadlineMs);
    const snapshot = await captureSnapshot(context);
    await cleanupOwnedManifest(context.manifest.manifestPath);
    emitMessage({
      kind: "scenario-result",
      iteration: input.iteration,
      scenario: input.scenario,
      fixtureId: context.manifest.fixtureId,
      root: context.manifest.root,
      manifestPath: context.manifest.manifestPath,
      cleaned: true,
      snapshot,
      outcome: PublicOutcomeSchema.parse(outcome),
    });
  } catch (error: unknown) {
    await terminateChildren(context.children, input.deadlineMs).catch(() => undefined);
    const artifactPath = await preserveFailure(context, input.scenario, error, input.artifactsRoot);
    await cleanupOwnedManifest(context.manifest.manifestPath).catch(() => undefined);
    emitMessage({
      kind: "scenario-error",
      scenario: input.scenario,
      fixtureId: context.manifest.fixtureId,
      artifactPath,
      error: errorMessage(error),
    });
    process.stderr.write(`Preserved P3 failure artifacts at ${artifactPath}.\n`);
    process.exitCode = 1;
  }
}

async function executeScenario(
  scenario: FailureScenario,
  context: FixtureContext,
  deadlineMs: number,
): Promise<z.input<typeof OutcomeSchema>> {
  switch (scenario) {
    case "retry-after-precommit-failure":
      return await retryScenario(context, deadlineMs);
    case "publication-race":
      return await raceScenario(context, deadlineMs);
    case "post-cas-crash":
      return await crashScenario(context, deadlineMs);
    case "stale-fence-restart":
      return await staleScenario(context, deadlineMs);
    case "merge-conflict":
      return await mergeConflictScenario(context);
    case "dual-recovery-restart":
      return await dualRecoveryScenario(context, deadlineMs);
  }
}

async function retryScenario(context: FixtureContext, deadlineMs: number): Promise<z.input<typeof OutcomeSchema>> {
  const taskAPath = findWorktree(context.fixture, "refs/heads/tasks/a");
  const taskBPath = findWorktree(context.fixture, "refs/heads/tasks/b");
  const releasePath = resolve(context.fixture.root, "sssf-stage0-p3-retry-release");
  const taskA = spawnOwned(context, {
    kind: "task-attempt",
    taskId: "task-a",
    worktreePath: taskAPath,
    filename: "task-a.txt",
    failBeforeCommit: false,
    releasePath,
  });
  const firstB = spawnOwned(context, {
    kind: "task-attempt",
    taskId: "task-b",
    worktreePath: taskBPath,
    filename: "task-b.txt",
    failBeforeCommit: true,
    releasePath,
  });
  await Promise.all([
    waitForMessage(taskA, "task-ready", deadlineMs),
    waitForMessage(firstB, "task-ready", deadlineMs),
  ]);
  await writeFile(releasePath, "release\n");
  const taskAResult = await waitForMessage(taskA, "task-attempt", deadlineMs);
  const failed = await waitForMessage(firstB, "task-attempt", deadlineMs);
  await Promise.all([requireExit(taskA, deadlineMs, 0), requireExit(firstB, deadlineMs, 17)]);
  await context.fixture.repository.pushRef("origin", "refs/heads/tasks/a");
  if (failed.state !== "failed-before-commit") throw new Error("Task B did not fail before commit.");
  const retryB = spawnOwned(context, {
    kind: "task-attempt",
    taskId: "task-b",
    worktreePath: taskBPath,
    filename: "task-b.txt",
    failBeforeCommit: false,
    releasePath: null,
  });
  const taskBResult = await waitForMessage(retryB, "task-attempt", deadlineMs);
  await requireExit(retryB, deadlineMs, 0);
  await context.fixture.repository.pushRef("origin", "refs/heads/tasks/b");

  const store = new StateStore(context.fixture.statePath);
  try {
    const leaseA = initializeTask(store, "task-a", taskAResult.oid, "sssf-stage0-p3-retry-a");
    const leaseB = initializeTask(store, "task-b", taskBResult.oid, "sssf-stage0-p3-retry-b");
    await publish(context.fixture, store, "task-a", taskAResult.oid, leaseA, randomUUID());
    await publish(context.fixture, store, "task-b", taskBResult.oid, leaseB, randomUUID());
  } finally {
    store.close();
  }
  return outcomeFromDatabase("retry-after-precommit-failure", context.fixture.statePath, {
    firstFailure: "before-commit",
  });
}

async function raceScenario(context: FixtureContext, deadlineMs: number): Promise<z.input<typeof OutcomeSchema>> {
  const taskAOid = await commitTask(context.fixture, "refs/heads/tasks/a", "task-a.txt");
  const taskBOid = await commitTask(context.fixture, "refs/heads/tasks/b", "task-b.txt");
  const store = new StateStore(context.fixture.statePath);
  const leaseA = initializeTask(store, "task-a", taskAOid, "sssf-stage0-p3-race-a");
  const leaseB = initializeTask(store, "task-b", taskBOid, "sssf-stage0-p3-race-b");
  store.close();
  const releasePath = resolve(context.fixture.root, "sssf-stage0-p3-race-release");
  const common = {
    kind: "race-publisher" as const,
    originPath: context.fixture.originPath,
    statePath: context.fixture.statePath,
    worktreesRoot: resolve(context.fixture.root, "worktrees"),
    releasePath,
    deadlineMs,
  };
  const first = spawnOwned(context, {
    ...common,
    operationId: randomUUID(),
    taskId: "task-a",
    taskOid: taskAOid,
    fencingToken: leaseA.fencingToken,
  });
  await waitForMessage(first, "publisher-ready", deadlineMs);
  const second = spawnOwned(context, {
    ...common,
    operationId: randomUUID(),
    taskId: "task-b",
    taskOid: taskBOid,
    fencingToken: leaseB.fencingToken,
  });
  await waitForMessage(second, "publisher-ready", deadlineMs);
  await writeFile(releasePath, "release\n");
  const [firstResult, secondResult] = await Promise.all([
    waitForMessage(first, "publisher-result", deadlineMs),
    waitForMessage(second, "publisher-result", deadlineMs),
  ]);
  await Promise.all([requireExit(first, deadlineMs, 0), requireExit(second, deadlineMs, 0)]);
  if ([firstResult.state, secondResult.state].sort().join(",") !== "conflicted,succeeded") {
    throw new Error("Publication race did not produce one winner and one loser.");
  }
  return outcomeFromDatabase("publication-race", context.fixture.statePath);
}

async function crashScenario(context: FixtureContext, deadlineMs: number): Promise<z.input<typeof OutcomeSchema>> {
  const taskOid = await commitTask(context.fixture, "refs/heads/tasks/a", "task-a.txt");
  const operationId = randomUUID();
  const store = new StateStore(context.fixture.statePath);
  const lease = initializeTask(store, "task-a", taskOid, "sssf-stage0-p3-crash", 1_000);
  store.close();
  const child = spawnCrashWorker(context);
  const marker = waitForWorkerStdout(child, deadlineMs);
  await sendWorkerStart(child.child, {
    kind: "start",
    originPath: context.fixture.originPath,
    statePath: context.fixture.statePath,
    worktreesRoot: resolve(context.fixture.root, "worktrees"),
    operationId,
    taskId: "task-a",
    taskOid,
    targetRef: TARGET_REF,
    fencingToken: lease.fencingToken,
    expectedProjectionVersion: 1,
    now: NOW,
  });
  await marker;
  if (!child.child.kill("SIGKILL")) throw new Error("Crash worker was not running at the post-CAS failpoint.");
  const crashExit = await waitForExit(child, deadlineMs);
  if (crashExit.signal !== "SIGKILL") throw childFailure(child, crashExit);
  const restarted = new StateStore(context.fixture.statePath);
  let recovered: readonly RecoveryResult[];
  try {
    recovered = await recoverIntegrations({
      repository: context.fixture.origin,
      store: restarted,
      worktreesRoot: resolve(context.fixture.root, "worktrees"),
      holderId: "sssf-stage0-p3-crash-recovery",
      now: RECOVERY_NOW,
      leaseTtlMs: 10_000,
    });
  } finally {
    restarted.close();
  }
  return outcomeFromDatabase("post-cas-crash", context.fixture.statePath, {
    crashSignal: "SIGKILL",
    recoveryDecisions: decisions(recovered),
  });
}

async function staleScenario(context: FixtureContext, deadlineMs: number): Promise<z.input<typeof OutcomeSchema>> {
  const taskOid = await commitTask(context.fixture, "refs/heads/tasks/a", "task-a.txt");
  const operationId = randomUUID();
  const firstStore = new StateStore(context.fixture.statePath);
  const staleLease = initializeTask(firstStore, "task-a", taskOid, "sssf-stage0-p3-stale", 1_000);
  const publisher = new GitIntegrationPublisher({
    repository: context.fixture.origin,
    store: firstStore,
    worktreesRoot: resolve(context.fixture.root, "worktrees"),
    clock: () => NOW,
  });
  await publisher.prepare({
    operationId,
    taskId: "task-a",
    taskOid,
    targetRef: TARGET_REF,
    fencingToken: staleLease.fencingToken,
    expectedProjectionVersion: 1,
    now: NOW,
  });
  firstStore.close();
  const recoveryStore = new StateStore(context.fixture.statePath);
  const recoveryLease = requireLease(
    recoveryStore.acquireLease({
      resourceId: "task-a",
      holderId: "sssf-stage0-p3-stale-recovery",
      now: RECOVERY_NOW,
      ttlMs: 10_000,
    }),
  );
  if (recoveryLease.fencingToken <= staleLease.fencingToken) throw new Error("Recovery fence did not advance.");
  recoveryStore.close();
  const staleChild = spawnOwned(context, {
    kind: "stale-publisher",
    statePath: context.fixture.statePath,
    operationId,
    taskId: "task-a",
    fencingToken: staleLease.fencingToken,
  });
  const staleResult = await waitForMessage(staleChild, "stale-result", deadlineMs);
  await requireExit(staleChild, deadlineMs, 0);
  if (!staleResult.rejected) throw new Error("Stale publisher was accepted.");
  const restarted = new StateStore(context.fixture.statePath);
  let recovered: readonly RecoveryResult[];
  try {
    recovered = await recoverIntegrations({
      repository: context.fixture.origin,
      store: restarted,
      worktreesRoot: resolve(context.fixture.root, "worktrees"),
      holderId: "sssf-stage0-p3-stale-recovery",
      now: RECOVERY_NOW,
      leaseTtlMs: 10_000,
    });
  } finally {
    restarted.close();
  }
  return outcomeFromDatabase("stale-fence-restart", context.fixture.statePath, {
    staleWriterRejected: true,
    recoveryDecisions: decisions(recovered),
  });
}

async function mergeConflictScenario(context: FixtureContext): Promise<z.input<typeof OutcomeSchema>> {
  const taskPath = findWorktree(context.fixture, "refs/heads/tasks/a");
  await writeFile(resolve(taskPath, "README.md"), "task side\n");
  const taskOid = (await new GitRepository(taskPath).commitAll("conflicting task change")).oid;
  await context.fixture.repository.pushRef("origin", "refs/heads/tasks/a");
  const targetPath = findWorktree(context.fixture, TARGET_REF);
  await writeFile(resolve(targetPath, "README.md"), "integration side\n");
  await new GitRepository(targetPath).commitAll("conflicting integration change");
  await context.fixture.repository.pushRef("origin", TARGET_REF);
  const operationId = randomUUID();
  const diagnosticPath = resolve(context.fixture.root, `worktrees/integration-${operationId}`);
  context.diagnosticWorktreePath = diagnosticPath;
  const store = new StateStore(context.fixture.statePath);
  try {
    const lease = initializeTask(store, "task-a", taskOid, "sssf-stage0-p3-merge-conflict");
    const publisher = new GitIntegrationPublisher({
      repository: context.fixture.origin,
      store,
      worktreesRoot: resolve(context.fixture.root, "worktrees"),
    });
    let rejected = false;
    try {
      await publisher.prepare({
        operationId,
        taskId: "task-a",
        taskOid,
        targetRef: TARGET_REF,
        fencingToken: lease.fencingToken,
        expectedProjectionVersion: 1,
        now: NOW,
      });
    } catch (error: unknown) {
      rejected = errorMessage(error).includes("does not merge cleanly");
    }
    if (!rejected) throw new Error("Conflicting preparation did not fail.");
  } finally {
    store.close();
  }
  const status = await runGit(["status", "--porcelain"], diagnosticPath);
  const originWorktrees = await runGit(["worktree", "list", "--porcelain"], context.fixture.originPath);
  return OutcomeSchema.parse({
    scenario: "merge-conflict",
    diagnosticPresent: existsSync(diagnosticPath),
    diagnosticRegistered: originWorktrees.stdout.includes(diagnosticPath),
    conflictStatus: status.stdout.trim(),
    operationStates: [],
    projectionStates: ["pending"],
  });
}

async function dualRecoveryScenario(
  context: FixtureContext,
  deadlineMs: number,
): Promise<z.input<typeof OutcomeSchema>> {
  const taskAOid = await commitTask(context.fixture, "refs/heads/tasks/a", "task-a.txt");
  const taskBOid = await commitTask(context.fixture, "refs/heads/tasks/b", "task-b.txt");
  const store = new StateStore(context.fixture.statePath);
  const leaseA = initializeTask(store, "task-a", taskAOid, "sssf-stage0-p3-dual-a", 1_000);
  const leaseB = initializeTask(store, "task-b", taskBOid, "sssf-stage0-p3-dual-b", 1_000);
  await prepare(context.fixture, store, "task-a", taskAOid, leaseA, randomUUID());
  await prepare(context.fixture, store, "task-b", taskBOid, leaseB, randomUUID());
  store.close();
  const supervisor = spawnOwned(context, {
    kind: "recovery",
    originPath: context.fixture.originPath,
    statePath: context.fixture.statePath,
    worktreesRoot: resolve(context.fixture.root, "worktrees"),
    holderId: "sssf-stage0-p3-dual-supervisor",
  });
  const result = await waitForMessage(supervisor, "recovery-result", deadlineMs);
  await requireExit(supervisor, deadlineMs, 0);
  return outcomeFromDatabase("dual-recovery-restart", context.fixture.statePath, {
    recoveryDecisions: decisions(result.results),
  });
}

function outcomeFromDatabase(
  scenario: Exclude<FailureScenario, "merge-conflict">,
  statePath: string,
  extra: Readonly<Record<string, unknown>> = {},
): z.input<typeof OutcomeSchema> {
  const { operations, projections } = readDatabase(statePath);
  return OutcomeSchema.parse({
    scenario,
    ...extra,
    operationStates: operations.map((row) => row.state).sort(),
    projectionStates: projections.map((row) => row.state).sort(),
  });
}

async function runChildAction(input: Exclude<ChildInput, { kind: "scenario" | "interrupt" }>): Promise<void> {
  process.title = `sssf-stage0-p3-${input.kind}`;
  if (input.kind === "task-attempt") {
    const repository = new GitRepository(input.worktreePath);
    await writeFile(resolve(input.worktreePath, input.filename), `${input.taskId}\n`);
    if (input.releasePath !== null) {
      emitMessage({ kind: "task-ready", taskId: input.taskId });
      waitForRelease(input.releasePath, 30_000, `Task ${input.taskId} release`);
    }
    if (input.failBeforeCommit) {
      const head = await repository.readRef("HEAD");
      if (head.oid === null) throw new Error("Task worktree has no HEAD.");
      emitMessage({ kind: "task-attempt", taskId: input.taskId, state: "failed-before-commit", oid: head.oid });
      process.exitCode = 17;
      return;
    }
    const committed = await repository.commitAll(`checkpoint ${input.taskId}`);
    emitMessage({ kind: "task-attempt", taskId: input.taskId, state: "committed", oid: committed.oid });
    return;
  }
  if (input.kind === "race-publisher") {
    const store = new PublishingBarrierStore(input.statePath, input.operationId, input.releasePath, input.deadlineMs);
    try {
      const publisher = new GitIntegrationPublisher({
        repository: new GitRepository(input.originPath),
        store,
        worktreesRoot: input.worktreesRoot,
        clock: () => NOW,
      });
      const operation = await publisher.prepare({
        operationId: input.operationId,
        taskId: input.taskId,
        taskOid: input.taskOid,
        targetRef: TARGET_REF,
        fencingToken: input.fencingToken,
        expectedProjectionVersion: 1,
        now: NOW,
      });
      const result = await publisher.publish(operation.operationId, input.fencingToken);
      emitMessage({
        kind: "publisher-result",
        operationId: result.operation.operationId,
        preparedNewOid: result.operation.preparedNewOid,
        state: result.operation.state === "succeeded" ? "succeeded" : "conflicted",
        currentOid: result.currentOid,
      });
    } finally {
      store.close();
    }
    return;
  }
  if (input.kind === "stale-publisher") {
    const store = new StateStore(input.statePath);
    try {
      let rejected = false;
      let detail = "";
      try {
        store.markPublishing({
          operationId: input.operationId,
          taskId: input.taskId,
          fencingToken: input.fencingToken,
          expectedProjectionVersion: 1,
          now: RECOVERY_NOW,
        });
      } catch (error: unknown) {
        rejected = true;
        detail = errorMessage(error);
      }
      emitMessage({ kind: "stale-result", rejected, error: detail });
    } finally {
      store.close();
    }
    return;
  }
  const store = new StateStore(input.statePath);
  try {
    const results = await recoverIntegrations({
      repository: new GitRepository(input.originPath),
      store,
      worktreesRoot: input.worktreesRoot,
      holderId: input.holderId,
      now: RECOVERY_NOW,
      leaseTtlMs: 10_000,
    });
    emitMessage({ kind: "recovery-result", results: RecoveryResultSchema.parse(results) });
  } finally {
    store.close();
  }
}

class PublishingBarrierStore extends StateStore {
  constructor(
    path: string,
    private readonly operationId: string,
    private readonly releasePath: string,
    private readonly deadlineMs: number,
    private readonly onPublishing?: () => void,
  ) {
    super(path);
  }

  override markPublishing(value: unknown): IntegrationOperation {
    const operation = super.markPublishing(value);
    this.onPublishing?.();
    emitMessage({ kind: "publisher-ready", operationId: this.operationId });
    waitForRelease(this.releasePath, this.deadlineMs, `Publication barrier ${this.operationId}`);
    return operation;
  }
}

function waitForRelease(releasePath: string, deadlineMs: number, label: string): void {
  const deadline = Date.now() + deadlineMs;
  const pause = new Int32Array(new SharedArrayBuffer(4));
  while (!existsSync(releasePath)) {
    if (Date.now() >= deadline) throw new Error(`${label} timed out.`);
    Atomics.wait(pause, 0, 0, 10);
  }
}

async function runInterruptedChild(input: Extract<ChildInput, { kind: "interrupt" }>): Promise<void> {
  process.title = "sssf-stage0-p3-interrupted-run";
  const fixture = await createConcurrentGitFixture(STAGE_ROOT, input.fixtureId);
  const manifest = await writeManifest(fixture, input.fixtureId);
  const taskOid = await commitTask(fixture, "refs/heads/tasks/a", "interrupted-task-a.txt");
  const operationId = randomUUID();
  const releasePath = resolve(fixture.root, "sssf-stage0-p3-interrupt-release");
  const store = new PublishingBarrierStore(
    fixture.statePath,
    operationId,
    releasePath,
    input.deadlineMs,
    () => {
      emitMessage({
        kind: "interrupt-ready",
        fixtureId: input.fixtureId,
        root: fixture.root,
        manifestPath: manifest.manifestPath,
      });
    },
  );
  try {
    const lease = initializeTask(store, "task-a", taskOid, "sssf-stage0-p3-interrupted", 60_000);
    const publisher = new GitIntegrationPublisher({
      repository: fixture.origin,
      store,
      worktreesRoot: resolve(fixture.root, "worktrees"),
      clock: () => NOW,
    });
    await publisher.prepare({
      operationId,
      taskId: "task-a",
      taskOid,
      targetRef: TARGET_REF,
      fencingToken: lease.fencingToken,
      expectedProjectionVersion: 1,
      now: NOW,
    });
    await publisher.publish(operationId, lease.fencingToken);
  } finally {
    store.close();
  }
}

async function createFixtureContext(): Promise<FixtureContext> {
  await mkdir(STAGE_ROOT, { recursive: true });
  const fixtureId = randomUUID();
  const fixture = await createConcurrentGitFixture(STAGE_ROOT, fixtureId);
  return { fixture, manifest: await writeManifest(fixture, fixtureId), children: new Set() };
}

async function writeManifest(fixture: ConcurrentGitFixture, fixtureId: string): Promise<Manifest> {
  const manifestPath = resolve(fixture.root, "sssf-stage0-p3-manifest.json");
  const manifest = ManifestSchema.parse({
    fixtureId,
    root: fixture.root,
    manifestPath,
    ownedPaths: [fixture.root],
  });
  await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  return manifest;
}

async function captureSnapshot(context: FixtureContext): Promise<z.infer<typeof SnapshotSchema>> {
  const { fixture } = context;
  const [fsck, controlWorktrees, originWorktrees, refs] = await Promise.all([
    runGit(["fsck", "--strict"], fixture.originPath),
    runGit(["worktree", "list", "--porcelain"], fixture.repository.cwd),
    runGit(["worktree", "list", "--porcelain"], fixture.originPath),
    runGit(
      [
        "for-each-ref",
        "--format=%(refname)%09%(objectname)",
        "refs/heads/tasks",
        "refs/heads/integration",
        "refs/sssf/integration",
      ],
      fixture.originPath,
    ),
  ]);
  const refFacts = parseRefs(refs.stdout);
  const projectionRebuild = verifyTaskEventsAndRebuild(fixture.statePath);
  const { operations, preparations, projections, taskEvents } = readDatabase(fixture.statePath);
  const files = await readdir(fixture.root, { recursive: true });
  const worktreePorcelain = `[control]\n${controlWorktrees.stdout}[origin]\n${originWorktrees.stdout}`;
  return SnapshotSchema.parse({
    fsck: { exitCode: fsck.exitCode, stdout: fsck.stdout, stderr: fsck.stderr },
    worktreePorcelain,
    worktreeFacts: fixture.worktrees.map((worktree) => ({
      ref: worktree.ref,
      path: worktree.path,
      registered: isRegisteredWorktree(worktreePorcelain, worktree.path, worktree.ref),
    })),
    diagnosticWorktree:
      context.diagnosticWorktreePath === undefined
        ? null
        : {
            path: context.diagnosticWorktreePath,
            exists: existsSync(context.diagnosticWorktreePath),
            registered: isRegisteredWorktree(worktreePorcelain, context.diagnosticWorktreePath),
          },
    initialRefs: context.fixture.initialRefs,
    taskRefs: [findRef(refFacts, "refs/heads/tasks/a"), findRef(refFacts, "refs/heads/tasks/b")],
    targetRef: findRef(refFacts, TARGET_REF),
    retainedRefs: refFacts.filter((fact) => fact.ref.startsWith("refs/sssf/integration/")),
    preparationRows: preparations,
    operationRows: operations,
    projectionRows: projections,
    taskEventRows: taskEvents,
    projectionRebuild,
    indexPaths: fixture.worktrees.map((worktree) => worktree.indexPath),
    indexFacts: fixture.worktrees.map((worktree) => ({ path: worktree.indexPath, exists: existsSync(worktree.indexPath) })),
    lockFiles: files.filter((path) => path.endsWith(".lock")).sort(),
    processIds: [
      ...new Set([process.pid, ...[...context.children].flatMap((child) => (child.child.pid === undefined ? [] : [child.child.pid]))]),
    ],
  });
}

function isRegisteredWorktree(worktreePorcelain: string, path: string, ref?: string): boolean {
  return worktreePorcelain.split("\n\n").some((entry) => {
    const lines = entry.split("\n");
    if (!lines.includes(`worktree ${path}`)) return false;
    return ref === undefined || lines.includes(`branch ${ref}`);
  });
}

function readDatabase(statePath: string): {
  readonly operations: readonly z.infer<typeof OperationRowSchema>[];
  readonly preparations: readonly z.infer<typeof PreparationIntentSchema>[];
  readonly projections: readonly z.infer<typeof TaskProjectionSchema>[];
  readonly taskEvents: readonly z.infer<typeof TaskEventSchema>[];
} {
  const database = new DatabaseSync(statePath, { timeout: 5_000 });
  try {
    const operations = database
      .prepare(
        `SELECT operation_id AS operationId, task_id AS taskId, target_ref AS targetRef,
                expected_old_oid AS expectedOldOid, prepared_new_oid AS preparedNewOid,
                fencing_token AS fencingToken, state, result_oid AS resultOid,
                error_code AS errorCode, created_at AS createdAt, completed_at AS completedAt
         FROM integration_operations ORDER BY operation_id`,
      )
      .all();
    const preparations = database
      .prepare(
        `SELECT operation_id AS operationId, task_id AS taskId, task_oid AS taskOid,
                target_ref AS targetRef, expected_old_oid AS expectedOldOid, fencing_token AS fencingToken,
                expected_projection_version AS expectedProjectionVersion, worktree_path AS worktreePath,
                retained_ref AS retainedRef, state, created_at AS createdAt
         FROM integration_preparations ORDER BY operation_id`,
      )
      .all();
    const projections = database
      .prepare(
        `SELECT task_id AS taskId, version, state, head_oid AS headOid, updated_at AS updatedAt
         FROM task_projections ORDER BY task_id`,
      )
      .all();
    const taskEvents = database
      .prepare(
        `SELECT sequence, task_id AS taskId, version, state, head_oid AS headOid, occurred_at AS occurredAt
         FROM task_events ORDER BY task_id, version`,
      )
      .all();
    return {
      operations: z.array(OperationRowSchema).parse(operations),
      preparations: z.array(PreparationIntentSchema).parse(preparations),
      projections: z.array(TaskProjectionSchema).parse(projections),
      taskEvents: z.array(TaskEventSchema).parse(taskEvents),
    };
  } finally {
    database.close();
  }
}

function verifyTaskEventsAndRebuild(statePath: string): z.infer<typeof ProjectionRebuildFactSchema> {
  const before = readDatabase(statePath);
  const taskIds = [...new Set(before.taskEvents.map((event) => event.taskId))].sort();
  const eventContinuityPassed =
    taskIds.length === before.projections.length &&
    taskIds.every((taskId) => {
      const projection = before.projections.find((candidate) => candidate.taskId === taskId);
      const events = before.taskEvents.filter((event) => event.taskId === taskId);
      if (projection === undefined) return false;
      return (
        events.length === projection.version &&
        events.every((event, index) => event.version === index + 1) &&
        events.at(-1)?.version === projection.version
      );
    });
  const database = new DatabaseSync(statePath, { timeout: 5_000 });
  let appendOnlyUpdateRejected = false;
  let appendOnlyDeleteRejected = false;
  let deletedProjectionCount = 0;
  try {
    const firstSequence = before.taskEvents[0]?.sequence;
    if (firstSequence === undefined) throw new Error("Task event verification requires at least one event.");
    try {
      database.prepare("UPDATE task_events SET state = state WHERE sequence = ?").run(firstSequence);
    } catch (error: unknown) {
      appendOnlyUpdateRejected = errorMessage(error).includes("append-only");
    }
    try {
      database.prepare("DELETE FROM task_events WHERE sequence = ?").run(firstSequence);
    } catch (error: unknown) {
      appendOnlyDeleteRejected = errorMessage(error).includes("append-only");
    }
    deletedProjectionCount = Number(database.prepare("DELETE FROM task_projections").run().changes);
  } finally {
    database.close();
  }
  const store = new StateStore(statePath);
  const rebuilt = [];
  try {
    for (const taskId of taskIds) {
      const value = store.rebuildTaskProjection(taskId);
      if (value === undefined) throw new Error(`Task ${taskId} could not be rebuilt from events.`);
      rebuilt.push(value);
    }
  } finally {
    store.close();
  }
  const after = readDatabase(statePath);
  const projectionRebuildPassed =
    JSON.stringify(after.projections) === JSON.stringify(before.projections) &&
    JSON.stringify(after.taskEvents) === JSON.stringify(before.taskEvents);
  return ProjectionRebuildFactSchema.parse({
    eventCount: before.taskEvents.length,
    taskCount: taskIds.length,
    appendOnlyUpdateRejected,
    appendOnlyDeleteRejected,
    eventContinuityPassed,
    deletedProjectionCount,
    rebuiltProjectionCount: rebuilt.length,
    projectionRebuildPassed,
  });
}

async function preserveFailure(
  context: FixtureContext,
  scenario: FailureScenario,
  error: unknown,
  artifactsRoot: string,
): Promise<string> {
  const artifactPath = resolve(requireP3ArtifactsRoot(artifactsRoot), context.manifest.fixtureId, scenario);
  await mkdir(artifactPath, { recursive: true });
  const children = [...context.children].map((handle, index) => ({
    index,
    pid: handle.child.pid ?? null,
    stdout: handle.stdout,
    stderr: handle.stderr,
    outputTruncated: handle.outputTruncated,
    parseError: handle.parseError?.message ?? null,
  }));
  const [fsck, worktrees, refs] = await Promise.all([
    runGit(["fsck", "--strict"], context.fixture.originPath),
    runGit(["worktree", "list", "--porcelain"], context.fixture.originPath),
    runGit(["for-each-ref", "--format=%(refname)%09%(objectname)"], context.fixture.originPath),
  ]);
  await Promise.all([
    writeFile(resolve(artifactPath, "error.txt"), `${boundedText(errorMessage(error), MAX_ARTIFACT_TEXT_BYTES)}\n`),
    writeFile(resolve(artifactPath, "manifest.json"), `${JSON.stringify(context.manifest, null, 2)}\n`),
    writeFile(resolve(artifactPath, "children.json"), `${JSON.stringify(children, null, 2)}\n`),
    writeFile(resolve(artifactPath, "fsck.json"), `${boundedText(JSON.stringify(fsck), MAX_ARTIFACT_TEXT_BYTES)}\n`),
    writeFile(resolve(artifactPath, "worktrees.txt"), boundedText(worktrees.stdout + worktrees.stderr, MAX_ARTIFACT_TEXT_BYTES)),
    writeFile(resolve(artifactPath, "refs.txt"), boundedText(refs.stdout + refs.stderr, MAX_ARTIFACT_TEXT_BYTES)),
  ]);
  await captureDatabaseArtifact(context.fixture.statePath, artifactPath);
  return artifactPath;
}

export async function captureFailureArtifactProbe(deadlineMs: number, artifactsRoot?: string): Promise<{
  readonly path: string;
  readonly maxBytes: number;
}> {
  const timeout = z.number().int().positive().parse(deadlineMs);
  const runRoot = requireP3ArtifactsRoot(artifactsRoot ?? resolve(P3_ARTIFACTS_ROOT, randomUUID()));
  const context = await createFixtureContext();
  try {
    const target = await context.fixture.origin.readRef(TARGET_REF);
    if (target.oid === null) throw new Error("Artifact probe target ref is missing.");
    const store = new StateStore(context.fixture.statePath);
    try {
      initializeTask(store, "task-a", target.oid, "sssf-stage0-p3-artifact-probe");
    } finally {
      store.close();
    }
    const child = observeChild(
      spawn(process.execPath, ["-e", `process.stdout.write("x".repeat(${MAX_CHILD_LOG_BYTES * 2}))`], {
        cwd: resolve(import.meta.dirname, "../../.."),
        env: { ...process.env, ...tempEnv },
        shell: false,
        stdio: ["ignore", "pipe", "pipe"],
      }),
    );
    context.children.add(child);
    await requireExit(child, timeout, 0);
    const artifactPath = await preserveFailure(context, "retry-after-precommit-failure", new Error("artifact probe"), runRoot);
    return { path: artifactPath, maxBytes: MAX_CHILD_LOG_BYTES };
  } finally {
    await cleanupOwnedManifest(context.manifest.manifestPath);
  }
}

async function captureDatabaseArtifact(statePath: string, artifactPath: string): Promise<void> {
  const sqlitePath = resolve(artifactPath, "p3.sqlite");
  const source = new DatabaseSync(statePath, { timeout: 5_000 });
  try {
    await backup(source, sqlitePath);
  } finally {
    source.close();
  }
  if ((await stat(sqlitePath)).size <= MAX_DATABASE_ARTIFACT_BYTES) return;
  await rm(sqlitePath, { force: true });
  const snapshot = readDatabase(statePath);
  await writeFile(
    resolve(artifactPath, "database.json"),
    `${boundedText(JSON.stringify(snapshot), MAX_DATABASE_ARTIFACT_BYTES)}\n`,
  );
}

function boundedText(value: string, maxBytes: number): string {
  if (Buffer.byteLength(value) <= maxBytes) return value;
  const suffix = "\n[truncated]";
  const limit = maxBytes - Buffer.byteLength(suffix);
  if (limit <= 0) return suffix.slice(0, maxBytes);
  let end = value.length;
  while (end > 0 && Buffer.byteLength(value.slice(0, end)) > limit) end = Math.floor(end / 2);
  while (end < value.length && Buffer.byteLength(value.slice(0, end + 1)) <= limit) end += 1;
  return `${value.slice(0, end)}${suffix}`;
}

function spawnOwned(context: FixtureContext, input: ChildInput): ChildHandle {
  const handle = spawnHarnessChild(input, resolve(context.fixture.root, "logs"));
  context.children.add(handle);
  return handle;
}

function spawnHarnessChild(input: ChildInput, logsRoot?: string): ChildHandle {
  const child = spawn(process.execPath, ["--import", "tsx", fileURLToPath(import.meta.url)], {
    cwd: resolve(import.meta.dirname, "../../.."),
    env: { ...process.env, ...tempEnv, [CHILD_INPUT_ENV]: JSON.stringify(ChildInputSchema.parse(input)) },
    shell: false,
    stdio: ["ignore", "pipe", "pipe"],
  });
  return observeChild(child, logsRoot);
}

function spawnCrashWorker(context: FixtureContext): ChildHandle {
  const workerPath = fileURLToPath(new URL("./worker-process.ts", import.meta.url));
  const child = spawn(process.execPath, ["--import", "tsx", workerPath], {
    cwd: resolve(import.meta.dirname, "../../.."),
    env: { ...process.env, ...tempEnv },
    shell: false,
    stdio: ["ignore", "pipe", "pipe", "ipc"],
  });
  const handle = observeChild(child, resolve(context.fixture.root, "logs"), true);
  context.children.add(handle);
  return handle;
}

function observeChild(child: ChildProcess, logsRoot?: string, worker = false): ChildHandle {
  const handle: ChildHandle = {
    child,
    messages: [],
    events: new EventEmitter(),
    stdout: "",
    stderr: "",
    outputTruncated: false,
  };
  let buffered = "";
  child.stdout?.setEncoding("utf8").on("data", (chunk: string) => {
    const stdout = appendBounded(handle.stdout, chunk, MAX_CHILD_LOG_BYTES);
    handle.stdout = stdout.value;
    handle.outputTruncated ||= stdout.truncated;
    const parsed = appendBounded(buffered, chunk, MAX_CHILD_LOG_BYTES);
    buffered = parsed.value;
    handle.outputTruncated ||= parsed.truncated;
    const lines = buffered.split("\n");
    buffered = lines.pop() ?? "";
    for (const line of lines.filter((candidate) => candidate.length > 0)) {
      try {
        const raw: unknown = JSON.parse(line);
        if (worker) {
          WorkerMessageSchema.parse(raw);
          handle.events.emit("worker-message", raw);
        } else {
          const message = HarnessMessageSchema.parse(raw);
          handle.messages.push(message);
          handle.events.emit("message", message);
        }
      } catch (error: unknown) {
        handle.parseError = error instanceof Error ? error : new Error(String(error));
        handle.events.emit("parse-error", handle.parseError);
      }
    }
  });
  child.stderr?.setEncoding("utf8").on("data", (chunk: string) => {
    const stderr = appendBounded(handle.stderr, chunk, MAX_CHILD_LOG_BYTES);
    handle.stderr = stderr.value;
    handle.outputTruncated ||= stderr.truncated;
  });
  child.once("close", () => {
    if (logsRoot === undefined) return;
    mkdir(logsRoot, { recursive: true })
      .then(async () => {
        const label = `sssf-stage0-p3-child-${String(child.pid ?? "unknown")}`;
        await Promise.all([
          writeFile(resolve(logsRoot, `${label}.stdout.log`), handle.stdout),
          writeFile(resolve(logsRoot, `${label}.stderr.log`), handle.stderr),
        ]);
      })
      .catch(() => undefined);
  });
  return handle;
}

function appendBounded(current: string, chunk: string, maxBytes: number): { readonly value: string; readonly truncated: boolean } {
  const combined = current + chunk;
  if (Buffer.byteLength(combined) <= maxBytes) return { value: combined, truncated: false };
  return { value: boundedText(combined, maxBytes), truncated: true };
}

async function waitForMessage<K extends HarnessMessage["kind"]>(
  handle: ChildHandle,
  kind: K,
  deadlineMs: number,
): Promise<Extract<HarnessMessage, { kind: K }>> {
  const existing = handle.messages.find((message) => message.kind === kind);
  if (existing !== undefined) return messageOfKind(existing, kind);
  return await new Promise<Extract<HarnessMessage, { kind: K }>>((complete, reject) => {
    const timeout = setTimeout(() => {
      cleanup();
      reject(new Error(`Timed out after ${deadlineMs}ms waiting for child message ${kind}.`));
    }, deadlineMs);
    const onMessage = (value: unknown): void => {
      const message = HarnessMessageSchema.parse(value);
      if (message.kind !== kind) return;
      cleanup();
      complete(messageOfKind(message, kind));
    };
    const onParseError = (error: unknown): void => {
      cleanup();
      reject(error);
    };
    const onExit = (): void => {
      cleanup();
      reject(childFailure(handle, { code: handle.child.exitCode, signal: handle.child.signalCode }));
    };
    const cleanup = (): void => {
      clearTimeout(timeout);
      handle.events.off("message", onMessage);
      handle.events.off("parse-error", onParseError);
      handle.child.off("close", onExit);
    };
    handle.events.on("message", onMessage);
    handle.events.on("parse-error", onParseError);
    handle.child.once("close", onExit);
  });
}

function messageOfKind<K extends HarnessMessage["kind"]>(
  message: HarnessMessage,
  kind: K,
): Extract<HarnessMessage, { kind: K }> {
  if (message.kind !== kind) throw new Error(`Expected ${kind}, received ${message.kind}.`);
  return message as Extract<HarnessMessage, { kind: K }>;
}

async function waitForWorkerStdout(handle: ChildHandle, deadlineMs: number): Promise<void> {
  await new Promise<void>((complete, reject) => {
    const timeout = setTimeout(() => {
      cleanup();
      reject(new Error(`Timed out after ${deadlineMs}ms waiting for worker stdout.`));
    }, deadlineMs);
    const onMessage = (value: unknown): void => {
      WorkerMessageSchema.parse(value);
      cleanup();
      complete();
    };
    const onError = (error: unknown): void => {
      cleanup();
      reject(error);
    };
    const cleanup = (): void => {
      clearTimeout(timeout);
      handle.events.off("worker-message", onMessage);
      handle.events.off("parse-error", onError);
    };
    handle.events.once("worker-message", onMessage);
    handle.events.once("parse-error", onError);
  });
}

async function waitForExit(
  handle: ChildHandle,
  deadlineMs: number,
): Promise<{ readonly code: number | null; readonly signal: NodeJS.Signals | null }> {
  if (handle.child.exitCode !== null || handle.child.signalCode !== null) {
    return { code: handle.child.exitCode, signal: handle.child.signalCode };
  }
  return await new Promise((complete, reject) => {
    const timeout = setTimeout(() => {
      handle.child.kill("SIGKILL");
      reject(new Error(`Timed out after ${deadlineMs}ms waiting for child exit.`));
    }, deadlineMs);
    handle.child.once("error", (error) => {
      clearTimeout(timeout);
      reject(error);
    });
    handle.child.once("close", (code, signal) => {
      clearTimeout(timeout);
      complete({ code, signal });
    });
  });
}

async function requireExit(handle: ChildHandle, deadlineMs: number, expectedCode: number): Promise<void> {
  const exit = await waitForExit(handle, deadlineMs);
  if (exit.code !== expectedCode || exit.signal !== null) throw childFailure(handle, exit);
}

async function terminateChildren(children: Set<ChildHandle>, deadlineMs: number): Promise<void> {
  const active = [...children].filter((handle) => handle.child.exitCode === null && handle.child.signalCode === null);
  for (const handle of active) handle.child.kill("SIGKILL");
  await Promise.all(active.map(async (handle) => await waitForExit(handle, Math.min(deadlineMs, 2_000))));
}

async function terminateHandle(handle: ChildHandle, deadlineMs: number): Promise<void> {
  if (handle.child.exitCode !== null || handle.child.signalCode !== null) return;
  handle.child.kill("SIGKILL");
  await waitForExit(handle, Math.min(deadlineMs, 2_000));
}

async function sendWorkerStart(child: ChildProcess, message: WorkerStartMessage): Promise<void> {
  const validated = WorkerStartMessageSchema.parse(message);
  await new Promise<void>((complete, reject) => {
    const timeout = setTimeout(() => reject(new Error("Timed out sending worker start message.")), 5_000);
    child.send(validated, (error) => {
      clearTimeout(timeout);
      if (error === null) complete();
      else reject(error);
    });
  });
}

async function commitTask(fixture: ConcurrentGitFixture, ref: string, filename: string): Promise<string> {
  const path = findWorktree(fixture, ref);
  await writeFile(resolve(path, filename), `${ref}\n`);
  const committed = await new GitRepository(path).commitAll(`checkpoint ${ref}`);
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
  const lease = requireLease(store.acquireLease({ resourceId: taskId, holderId, now: NOW, ttlMs }));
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

async function prepare(
  fixture: ConcurrentGitFixture,
  store: StateStore,
  taskId: string,
  taskOid: string,
  lease: Lease,
  operationId: string,
): Promise<IntegrationOperation> {
  const publisher = new GitIntegrationPublisher({
    repository: fixture.origin,
    store,
    worktreesRoot: resolve(fixture.root, "worktrees"),
    clock: () => NOW,
  });
  return await publisher.prepare({
    operationId,
    taskId,
    taskOid,
    targetRef: TARGET_REF,
    fencingToken: lease.fencingToken,
    expectedProjectionVersion: 1,
    now: NOW,
  });
}

async function publish(
  fixture: ConcurrentGitFixture,
  store: StateStore,
  taskId: string,
  taskOid: string,
  lease: Lease,
  operationId: string,
): Promise<void> {
  const publisher = new GitIntegrationPublisher({
    repository: fixture.origin,
    store,
    worktreesRoot: resolve(fixture.root, "worktrees"),
    clock: () => NOW,
  });
  await publisher.prepare({
    operationId,
    taskId,
    taskOid,
    targetRef: TARGET_REF,
    fencingToken: lease.fencingToken,
    expectedProjectionVersion: 1,
    now: NOW,
  });
  await publisher.publish(operationId, lease.fencingToken);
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

function decisions(results: readonly RecoveryResult[]): readonly string[] {
  return results.map((result) => result.decision).sort();
}

async function runGit(args: readonly string[], cwd: string) {
  return await runCommand("git", args, { cwd, env: tempEnv, timeoutMs: 30_000 });
}

function parseRefs(output: string): readonly z.infer<typeof RefFactSchema>[] {
  return output
    .trim()
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => {
      const [ref, oid] = line.split("\t");
      return RefFactSchema.parse({ ref, oid });
    });
}

function findRef(refs: readonly z.infer<typeof RefFactSchema>[], ref: string): z.infer<typeof RefFactSchema> {
  return refs.find((fact) => fact.ref === ref) ?? RefFactSchema.parse({ ref, oid: null });
}

function emitMessage(message: HarnessMessage): void {
  const validated = HarnessMessageSchema.parse(message);
  process.stdout.write(`${JSON.stringify(validated)}\n`);
}

function childFailure(
  handle: ChildHandle,
  exit: { readonly code: number | null; readonly signal: NodeJS.Signals | null },
): Error {
  return new Error(
    `P3 child exited code=${String(exit.code)} signal=${String(exit.signal)} parse=${handle.parseError?.message ?? "none"}\n${handle.stderr}`,
  );
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.stack ?? error.message : String(error);
}

function requireStagePath(path: string): void {
  if (!path.startsWith(`${STAGE_ROOT}${sep}`)) throw new Error(`Path is outside the P3 stage root: ${path}`);
}

function requireP3ArtifactsRoot(path: string): string {
  const root = resolve(z.string().min(1).parse(path));
  if (resolve(root, "..") !== P3_ARTIFACTS_ROOT) throw new Error("P3 artifact root must be a UUID directory below artifacts/stage0/p3.");
  z.uuid().parse(basename(root));
  return root;
}

const rawChildInput = process.env[CHILD_INPUT_ENV];
if (rawChildInput !== undefined) {
  const input = ChildInputSchema.parse(JSON.parse(rawChildInput));
  if (input.kind === "scenario") await runScenario(input);
  else if (input.kind === "interrupt") await runInterruptedChild(input);
  else await runChildAction(input);
}
