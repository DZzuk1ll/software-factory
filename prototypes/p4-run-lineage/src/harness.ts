import { createHash, randomUUID } from "node:crypto";
import { fork, type ChildProcess } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { canonicalJson } from "../../../packages/prototype-kit/src/index.js";
import { auditRunGraph } from "./audit.js";
import { CrashWorkerCommittedMessageSchema } from "./crash-worker.js";
import {
  RunService,
  type CreatedChildRun,
  type CreateChildRunInput,
  type VersionRefReplacement,
} from "./run-service.js";
import type { ContentId, LineageAudit, PersistedVersion, RunEvent, RunManifest, VersionRef } from "./schema.js";
import { LineageStore, type RunGraph, type StoredRun } from "./store.js";
import { VersionService } from "./version-service.js";

export const LIVE_EDIT_MATRIX_SCENARIOS = [
  "config edit without apply",
  "contract edit without apply",
  "apply config only",
  "atomic config and contract apply",
  "quality policy requires new confirmation",
  "confirmed engineering memory replacement",
  "generic and unconfirmed memory rejection",
  "post-commit crash and same-key retry",
  "unresolved-side-effect checkpoint rejection",
  "second descendant complete-chain audit",
] as const;

export type LiveEditMatrixScenario = (typeof LIVE_EDIT_MATRIX_SCENARIOS)[number];

export interface ResolvedVersionIds {
  readonly projectConfig: ContentId;
  readonly executionContract: ContentId;
  readonly workflow: ContentId;
  readonly autonomyPolicy: ContentId;
  readonly qualityPolicy: ContentId;
  readonly engineeringMemory: readonly ContentId[];
}

export interface RawExecutionArtifactRecord {
  readonly runId: string;
  readonly manifestId: ContentId;
  readonly resolvedVersionIds: ResolvedVersionIds;
  readonly sourceOid: string;
  readonly eventSequence: number;
}

export interface MatrixRunVersionResult {
  readonly runId: string;
  readonly manifestId: ContentId;
  readonly versionIds: ResolvedVersionIds;
  readonly checkpointId: string;
  readonly changedRefs: readonly VersionRefReplacement[];
}

export interface LiveEditMatrixScenarioResult {
  readonly name: LiveEditMatrixScenario;
  readonly passed: true;
  readonly databasePath: string;
  readonly fixtureIdentity: string;
  readonly fixture: {
    readonly bootstrapRunId: string;
    readonly bootstrapManifestId: ContentId;
    readonly memoryConfirmationEventId: ContentId;
    readonly r1RunId: string;
    readonly m1ManifestId: ContentId;
    readonly v1VersionIds: ResolvedVersionIds;
    readonly sourceOid: string;
  };
  readonly publishedVersionIds: readonly ContentId[];
  readonly applied?: MatrixRunVersionResult;
  readonly descendants: readonly MatrixRunVersionResult[];
  readonly records: readonly RawExecutionArtifactRecord[];
  readonly auditBeforeRestart: LineageAudit;
  readonly auditAfterRestart: LineageAudit;
  readonly graphHashBeforeRestart: ContentId;
  readonly graphHashAfterRestart: ContentId;
  readonly contentHashesBeforeRestart: readonly ContentId[];
  readonly contentHashesAfterRestart: readonly ContentId[];
  readonly crash?: CrashResult;
  readonly retainedArtifacts?: RetainedScenarioArtifacts;
  readonly cleaned: boolean;
}

export interface RetainedScenarioArtifacts {
  readonly databasePath: string;
  readonly eventStreamPath: string;
}

export interface LiveEditMatrixIterationResult {
  readonly iteration: number;
  readonly artifactPath: string;
  readonly artifactSha256: ContentId;
  readonly records: readonly RawExecutionArtifactRecord[];
  readonly scenarioResults: readonly LiveEditMatrixScenarioResult[];
}

export interface LiveEditVersionMatrixResult {
  readonly artifactRoot: string;
  readonly iterations: readonly LiveEditMatrixIterationResult[];
}

export interface LiveEditVersionMatrixOptions {
  readonly iterations?: number;
  readonly artifactRoot?: string;
  readonly crashWorkerPath?: string;
  readonly retainedRawRoot?: string;
}

interface CrashResult {
  readonly workerPid: number;
  readonly exitSignal: "SIGKILL";
  readonly committedRunId: string;
  readonly committedAmendmentId: ContentId;
  readonly retryRunId: string;
  readonly retryAmendmentId: ContentId;
}

interface ScenarioFixture {
  readonly store: LineageStore;
  readonly bootstrap: StoredRun;
  readonly memoryConfirmation: RunEvent;
  readonly root: StoredRun;
  readonly manifest: RunManifest;
  readonly versions: {
    readonly projectConfig: PersistedVersion;
    readonly executionContract: PersistedVersion;
    readonly workflow: PersistedVersion;
    readonly autonomyPolicy: PersistedVersion;
    readonly qualityPolicy: PersistedVersion;
    readonly engineeringMemory: PersistedVersion;
  };
  readonly v1VersionIds: ResolvedVersionIds;
  readonly versionService: VersionService;
  readonly runService: RunService;
  readonly record: (runId: string, eventSequence: number) => RawExecutionArtifactRecord;
}

interface ScenarioActionResult {
  readonly publishedVersionIds: readonly ContentId[];
  readonly applied?: MatrixRunVersionResult;
  readonly descendants?: readonly MatrixRunVersionResult[];
  readonly crash?: CrashResult;
}

const baseTime = Date.parse("2026-08-06T00:00:00.000Z");
const sourceOid = "a".repeat(40);

export async function runLiveEditVersionMatrix(
  options: LiveEditVersionMatrixOptions = {},
): Promise<LiveEditVersionMatrixResult> {
  const iterations = options.iterations ?? 10;
  if (!Number.isInteger(iterations) || iterations < 1) throw new Error("Matrix iterations must be a positive integer.");
  const ownsArtifactRoot = options.artifactRoot === undefined;
  let artifactRoot: string | undefined;
  let retainedRawRoot: string | undefined;
  const results: LiveEditMatrixIterationResult[] = [];
  try {
    artifactRoot = prepareArtifactRoot(options.artifactRoot);
    retainedRawRoot = options.retainedRawRoot === undefined
      ? undefined
      : prepareRetainedRawRoot(options.retainedRawRoot);
    const crashWorkerPath = options.crashWorkerPath ?? resolveDefaultCrashWorkerPath();
    for (let iteration = 1; iteration <= iterations; iteration += 1) {
      results.push(await runIteration(iteration, artifactRoot, crashWorkerPath, retainedRawRoot));
    }
    return { artifactRoot, iterations: results };
  } catch (error) {
    if (retainedRawRoot !== undefined) rmSync(retainedRawRoot, { recursive: true, force: true });
    if (ownsArtifactRoot && artifactRoot !== undefined) rmSync(artifactRoot, { recursive: true, force: true });
    throw error;
  }
}

function resolveDefaultCrashWorkerPath(): string {
  const sibling = fileURLToPath(new URL("./crash-worker.js", import.meta.url));
  if (existsSync(sibling)) return sibling;
  const sourceFallback = fileURLToPath(new URL("./crash-worker.ts", import.meta.url));
  if (existsSync(sourceFallback)) return sourceFallback;
  throw new Error("Missing sssf-stage0-p4 crash worker.");
}

function crashWorkerExecArgv(crashWorkerPath: string): string[] {
  return crashWorkerPath.endsWith(".ts") ? ["--import", "tsx"] : [];
}

async function runIteration(
  iteration: number,
  artifactRoot: string,
  crashWorkerPath: string,
  retainedRawRoot: string | undefined,
): Promise<LiveEditMatrixIterationResult> {
  const artifactPath = join(artifactRoot, `iteration-${String(iteration).padStart(2, "0")}.json`);
  const temporaryPath = `${artifactPath}.${process.pid}-${randomUUID()}.tmp`;
  if (existsSync(artifactPath)) throw new Error(`Matrix artifact already exists: ${artifactPath}`);
  try {
    const scenarioResults: LiveEditMatrixScenarioResult[] = [];
    for (const [scenarioIndex, name] of LIVE_EDIT_MATRIX_SCENARIOS.entries()) {
      scenarioResults.push(
        await runScenario(iteration, scenarioIndex + 1, name, crashWorkerPath, retainedRawRoot),
      );
    }
    const records = scenarioResults.flatMap(({ records: scenarioRecords }) => scenarioRecords);
    writeFileSync(temporaryPath, canonicalJson(records), { encoding: "utf8", flag: "wx", mode: 0o600 });
    chmodSync(temporaryPath, 0o600);
    renameSync(temporaryPath, artifactPath);
    if (retainedRawRoot !== undefined) {
      const retainedInputs = join(retainedRawRoot, "execution-inputs");
      mkdirSync(retainedInputs, { recursive: true });
      copyFileSync(artifactPath, join(retainedInputs, `iteration-${String(iteration).padStart(2, "0")}.json`));
    }
    return {
      iteration,
      artifactPath,
      artifactSha256: hash(readFileSync(artifactPath)),
      records,
      scenarioResults,
    };
  } catch (error) {
    rmSync(artifactPath, { force: true });
    throw error;
  } finally {
    rmSync(temporaryPath, { force: true });
  }
}

async function runScenario(
  iteration: number,
  scenarioIndex: number,
  name: LiveEditMatrixScenario,
  crashWorkerPath: string,
  retainedRawRoot: string | undefined,
): Promise<LiveEditMatrixScenarioResult> {
  const directory = mkdtempSync(join(tmpdir(), "sssf-stage0-p4-matrix-"));
  const databasePath = join(directory, "lineage.sqlite");
  const records: RawExecutionArtifactRecord[] = [];
  let store: LineageStore | undefined = new LineageStore(databasePath);
  let result: Omit<LiveEditMatrixScenarioResult, "cleaned"> | undefined;
  try {
    const fixture = createFixture(requireStore(store), iteration, scenarioIndex, records);
    const action = await runScenarioAction(name, fixture, iteration, scenarioIndex, databasePath, crashWorkerPath);
    for (const rootRecord of records.filter(({ runId }) => runId === fixture.root.runId)) {
      requireEqual(rootRecord.resolvedVersionIds, fixture.v1VersionIds, `${name} changed R1 inputs.`);
      require(rootRecord.manifestId === fixture.manifest.manifestId, `${name} changed M1.`);
      require(rootRecord.sourceOid === sourceOid, `${name} changed the source OID.`);
    }
    const before = graphSnapshot(fixture.store, fixture.root.runId);
    const auditBeforeRestart = auditRunGraph(databasePath, fixture.root.runId);
    require(auditBeforeRestart.valid, `${name} audit failed before restart.`);
    fixture.store.close();
    store = undefined;
    const restarted = new LineageStore(databasePath);
    store = restarted;
    const after = graphSnapshot(restarted, fixture.root.runId);
    const graph = restarted.getRunGraph(fixture.root.runId);
    const completeEvents = [...restarted.getRunGraph(fixture.bootstrap.runId).events, ...graph.events].sort(
      (left, right) => (left.runId < right.runId ? -1 : left.runId > right.runId ? 1 : left.sequence - right.sequence),
    );
    const auditAfterRestart = auditRunGraph(databasePath, fixture.root.runId);
    require(auditAfterRestart.valid, `${name} audit failed after restart.`);
    requireEqual(auditAfterRestart, auditBeforeRestart, `${name} audit changed after restart.`);
    require(after.graphHash === before.graphHash, `${name} graph hash changed after restart.`);
    requireEqual(after.contentHashes, before.contentHashes, `${name} content IDs changed after restart.`);
    restarted.close();
    store = undefined;
    const retainedArtifacts = retainedRawRoot === undefined
      ? undefined
      : retainScenarioArtifacts(databasePath, retainedRawRoot, iteration, scenarioIndex, name, completeEvents);
    result = {
      name,
      passed: true,
      databasePath,
      fixtureIdentity: `${fixture.root.runId}:${databasePath}`,
      fixture: {
        bootstrapRunId: fixture.bootstrap.runId,
        bootstrapManifestId: fixture.bootstrap.manifestId,
        memoryConfirmationEventId: fixture.memoryConfirmation.eventId,
        r1RunId: fixture.root.runId,
        m1ManifestId: fixture.manifest.manifestId,
        v1VersionIds: fixture.v1VersionIds,
        sourceOid,
      },
      publishedVersionIds: action.publishedVersionIds,
      ...(action.applied === undefined ? {} : { applied: action.applied }),
      descendants: action.descendants ?? (action.applied === undefined ? [] : [action.applied]),
      records,
      auditBeforeRestart,
      auditAfterRestart,
      graphHashBeforeRestart: before.graphHash,
      graphHashAfterRestart: after.graphHash,
      contentHashesBeforeRestart: before.contentHashes,
      contentHashesAfterRestart: after.contentHashes,
      ...(action.crash === undefined ? {} : { crash: action.crash }),
      ...(retainedArtifacts === undefined ? {} : { retainedArtifacts }),
    };
  } finally {
    store?.close();
    rmSync(directory, { recursive: true, force: true });
  }
  if (result === undefined) throw new Error(`${name} did not produce a scenario result.`);
  return { ...result, cleaned: !existsSync(directory) };
}

function createFixture(
  store: LineageStore,
  iteration: number,
  scenarioIndex: number,
  records: RawExecutionArtifactRecord[],
): ScenarioFixture {
  const baseVersions = appendV1(store);
  const bootstrapManifest = store.appendManifest({
    projectId: "project",
    sourceCommitOid: sourceOid,
    projectConfig: ref("project-config", baseVersions.projectConfig.id),
    executionContract: ref("execution-contract", baseVersions.executionContract.id),
    workflow: ref("workflow", baseVersions.workflow.id),
    autonomyPolicy: ref("autonomy-policy", baseVersions.autonomyPolicy.id),
    qualityPolicy: ref("quality-policy", baseVersions.qualityPolicy.id),
    engineeringMemory: [],
    createdAt: at(iteration, scenarioIndex, -2),
  });
  const bootstrap = store.createRun({
    runId: matrixBootstrapRunId(iteration, scenarioIndex),
    projectId: "project",
    manifestId: bootstrapManifest.manifestId,
    parentRunId: null,
    createdAt: bootstrapManifest.createdAt,
  });
  const memory = memoryKnowledge();
  const memoryConfirmation = store.appendEvent({
    runId: bootstrap.runId,
    manifestId: bootstrap.manifestId,
    sequence: 1,
    type: "engineering-memory-confirmed",
    createdAt: at(iteration, scenarioIndex, -1),
    payload: { actor: "local-user", confirmedAt: at(iteration, scenarioIndex, -1), memory },
  });
  const versionService = new VersionService(store);
  const versions = {
    ...baseVersions,
    engineeringMemory: versionService.publishDraft({
      kind: "engineering-memory",
      schemaVersion: 1,
      body: { ...memory, confirmationEventId: memoryConfirmation.eventId },
    }),
  };
  const manifest = store.appendManifest({
    projectId: "project",
    sourceCommitOid: sourceOid,
    projectConfig: ref("project-config", versions.projectConfig.id),
    executionContract: ref("execution-contract", versions.executionContract.id),
    workflow: ref("workflow", versions.workflow.id),
    autonomyPolicy: ref("autonomy-policy", versions.autonomyPolicy.id),
    qualityPolicy: ref("quality-policy", versions.qualityPolicy.id),
    engineeringMemory: [ref("engineering-memory", versions.engineeringMemory.id)],
    createdAt: at(iteration, scenarioIndex, 0),
  });
  const root = store.createRun({
    runId: matrixRunId(iteration, scenarioIndex),
    projectId: "project",
    manifestId: manifest.manifestId,
    parentRunId: null,
    createdAt: manifest.createdAt,
  });
  store.appendEvent({
    runId: root.runId,
    manifestId: manifest.manifestId,
    sequence: 1,
    type: "work-started",
    createdAt: at(iteration, scenarioIndex, 1),
    payload: {},
  });
  const record = (runId: string, eventSequence: number): RawExecutionArtifactRecord => {
    const run = store.getRun(runId);
    const runManifest = store.getManifest(run.manifestId);
    const events = store
      .getRunGraph(runId)
      .events.filter((event) => event.runId === runId && event.sequence === eventSequence);
    require(events.length === 1 && events[0]?.manifestId === runManifest.manifestId, "Execution step is not manifest-bound.");
    const value = {
      runId: run.runId,
      manifestId: runManifest.manifestId,
      resolvedVersionIds: resolveVersionIds(store, runManifest),
      sourceOid: runManifest.sourceCommitOid,
      eventSequence,
    };
    records.push(value);
    return value;
  };
  const v1VersionIds = resolveVersionIds(store, manifest);
  record(root.runId, 1);
  return {
    store,
    bootstrap,
    memoryConfirmation,
    root,
    manifest,
    versions,
    v1VersionIds,
    versionService,
    runService: new RunService(store),
    record,
  };
}

async function runScenarioAction(
  name: LiveEditMatrixScenario,
  fixture: ScenarioFixture,
  iteration: number,
  scenarioIndex: number,
  databasePath: string,
  crashWorkerPath: string,
): Promise<ScenarioActionResult> {
  switch (name) {
    case "config edit without apply":
      return editWithoutApply(fixture, iteration, scenarioIndex, "project-config");
    case "contract edit without apply":
      return editWithoutApply(fixture, iteration, scenarioIndex, "execution-contract");
    case "apply config only":
      return applyConfigOnly(fixture, iteration, scenarioIndex);
    case "atomic config and contract apply":
      return applyConfigAndContract(fixture, iteration, scenarioIndex);
    case "quality policy requires new confirmation":
      return applyConfirmedQuality(fixture, iteration, scenarioIndex);
    case "confirmed engineering memory replacement":
      return applyConfirmedMemory(fixture, iteration, scenarioIndex);
    case "generic and unconfirmed memory rejection":
      return rejectInvalidMemory(fixture, iteration, scenarioIndex);
    case "post-commit crash and same-key retry":
      return await recoverPostCommitCrash(fixture, iteration, scenarioIndex, databasePath, crashWorkerPath);
    case "unresolved-side-effect checkpoint rejection":
      return rejectUnsafeCheckpoint(fixture, iteration, scenarioIndex);
    case "second descendant complete-chain audit":
      return createSecondDescendant(fixture, iteration, scenarioIndex);
  }
}

function editWithoutApply(
  fixture: ScenarioFixture,
  iteration: number,
  scenarioIndex: number,
  kind: "project-config" | "execution-contract",
): ScenarioActionResult {
  const version = kind === "project-config"
    ? publishConfig(fixture)
    : publishContract(fixture);
  appendRootEvent(fixture, 2, "work-continued", iteration, scenarioIndex, 2);
  fixture.record(fixture.root.runId, 2);
  require(fixture.store.getRunGraph(fixture.root.runId).runs.length === 1, "Saving a draft created a run.");
  return { publishedVersionIds: [version.id], descendants: [] };
}

function applyConfigOnly(fixture: ScenarioFixture, iteration: number, scenarioIndex: number): ScenarioActionResult {
  checkpoint(fixture, "checkpoint-1", false, iteration, scenarioIndex, 2, 2);
  const config = publishConfig(fixture);
  const applied = apply(
    fixture,
    iteration,
    scenarioIndex,
    "config-only",
    "checkpoint-1",
    [replacement(fixture.manifest.projectConfig, config)],
    3,
    4,
  );
  return { publishedVersionIds: [config.id], applied, descendants: [applied] };
}

function applyConfigAndContract(
  fixture: ScenarioFixture,
  iteration: number,
  scenarioIndex: number,
): ScenarioActionResult {
  checkpoint(fixture, "checkpoint-1", false, iteration, scenarioIndex, 2, 2);
  const config = publishConfig(fixture);
  const contract = publishContract(fixture);
  const applied = apply(
    fixture,
    iteration,
    scenarioIndex,
    "config-contract",
    "checkpoint-1",
    [replacement(fixture.manifest.projectConfig, config), replacement(fixture.manifest.executionContract, contract)],
    3,
    4,
  );
  return { publishedVersionIds: [config.id, contract.id], applied, descendants: [applied] };
}

function applyConfirmedQuality(
  fixture: ScenarioFixture,
  iteration: number,
  scenarioIndex: number,
): ScenarioActionResult {
  checkpoint(fixture, "checkpoint-1", false, iteration, scenarioIndex, 2, 2);
  const unconfirmed = fixture.store.appendVersion({
    kind: "quality-policy",
    schemaVersion: 1,
    body: {
      domain: "quality-policy",
      revision: 1,
      required: ["check", "test"],
      confirmationEventId: `sha256:${"0".repeat(64)}`,
    },
  });
  requireThrows(() => fixture.runService.createChildRun(childInput(
    iteration,
    scenarioIndex,
    "unconfirmed-quality",
    fixture.root.runId,
    "checkpoint-1",
    [replacement(fixture.manifest.qualityPolicy, unconfirmed)],
    at(iteration, scenarioIndex, 4),
  )), /confirmation/iu);
  const policy = { domain: "quality-policy", revision: 1, required: ["check", "test"] } as const;
  const confirmation = fixture.store.appendEvent({
    runId: fixture.root.runId,
    manifestId: fixture.manifest.manifestId,
    sequence: 3,
    type: "quality-policy-confirmed",
    createdAt: at(iteration, scenarioIndex, 3),
    payload: { actor: "local-user", confirmedAt: at(iteration, scenarioIndex, 3), policy },
  });
  fixture.record(fixture.root.runId, 3);
  const quality = fixture.versionService.publishDraft({
    kind: "quality-policy",
    schemaVersion: 1,
    body: { ...policy, confirmationEventId: confirmation.eventId },
  });
  const applied = apply(
    fixture,
    iteration,
    scenarioIndex,
    "quality",
    "checkpoint-1",
    [replacement(fixture.manifest.qualityPolicy, quality)],
    4,
    5,
  );
  return { publishedVersionIds: [quality.id], applied, descendants: [applied] };
}

function applyConfirmedMemory(
  fixture: ScenarioFixture,
  iteration: number,
  scenarioIndex: number,
): ScenarioActionResult {
  checkpoint(fixture, "checkpoint-1", false, iteration, scenarioIndex, 2, 2);
  const memory = memoryKnowledge();
  const confirmation = fixture.store.appendEvent({
    runId: fixture.root.runId,
    manifestId: fixture.manifest.manifestId,
    sequence: 3,
    type: "engineering-memory-confirmed",
    createdAt: at(iteration, scenarioIndex, 3),
    payload: { actor: "local-user", confirmedAt: at(iteration, scenarioIndex, 3), memory },
  });
  fixture.record(fixture.root.runId, 3);
  const version = fixture.versionService.publishDraft({
    kind: "engineering-memory",
    schemaVersion: 1,
    body: { ...memory, confirmationEventId: confirmation.eventId },
  });
  const applied = apply(
    fixture,
    iteration,
    scenarioIndex,
    "memory",
    "checkpoint-1",
    [replacement(fixture.manifest.engineeringMemory[0] ?? fail("Missing V1 memory."), version)],
    4,
    5,
  );
  return { publishedVersionIds: [version.id], applied, descendants: [applied] };
}

function rejectInvalidMemory(
  fixture: ScenarioFixture,
  iteration: number,
  scenarioIndex: number,
): ScenarioActionResult {
  checkpoint(fixture, "checkpoint-1", false, iteration, scenarioIndex, 2, 2);
  const memory = memoryKnowledge();
  requireThrows(
    () => fixture.versionService.publishDraft({ kind: "engineering-memory", schemaVersion: 1, body: { note: "Use pnpm" } }),
    /engineering memory/iu,
  );
  requireThrows(() => fixture.versionService.publishDraft({
    kind: "engineering-memory",
    schemaVersion: 1,
    body: { ...memory, confirmationEventId: `sha256:${"1".repeat(64)}` },
  }), /confirmation/iu);
  const bypassed = fixture.store.appendVersion({
    kind: "engineering-memory",
    schemaVersion: 1,
    body: { ...memory, confirmationEventId: `sha256:${"2".repeat(64)}` },
  });
  requireThrows(() => fixture.runService.createChildRun(childInput(
    iteration,
    scenarioIndex,
    "bypassed-memory",
    fixture.root.runId,
    "checkpoint-1",
    [replacement(fixture.manifest.engineeringMemory[0] ?? fail("Missing V1 memory."), bypassed)],
    at(iteration, scenarioIndex, 3),
  )), /confirmation/iu);
  appendRootEvent(fixture, 3, "work-continued", iteration, scenarioIndex, 3);
  fixture.record(fixture.root.runId, 3);
  return { publishedVersionIds: [], descendants: [] };
}

async function recoverPostCommitCrash(
  fixture: ScenarioFixture,
  iteration: number,
  scenarioIndex: number,
  databasePath: string,
  crashWorkerPath: string,
): Promise<ScenarioActionResult> {
  checkpoint(fixture, "checkpoint-1", false, iteration, scenarioIndex, 2, 2);
  const workflow = fixture.versionService.publishDraft({
    kind: "workflow",
    schemaVersion: 1,
    body: { domain: "workflow", revision: 1, steps: ["test", "check"] },
  });
  const changes = [replacement(fixture.manifest.workflow, workflow)];
  const input = childInput(
    iteration,
    scenarioIndex,
    "crash-retry",
    fixture.root.runId,
    "checkpoint-1",
    changes,
    at(iteration, scenarioIndex, 3),
  );
  const crash = await commitKillAndRetry(fixture.store, databasePath, crashWorkerPath, input);
  const run = fixture.store.getRun(crash.retryRunId);
  const manifest = fixture.store.getManifest(run.manifestId);
  fixture.store.appendEvent({
    runId: run.runId,
    manifestId: manifest.manifestId,
    sequence: 1,
    type: "work-started",
    createdAt: at(iteration, scenarioIndex, 4),
    payload: {},
  });
  const record = fixture.record(run.runId, 1);
  const applied = matrixRunResult(run, manifest, "checkpoint-1", changes, record.resolvedVersionIds);
  requireEqual(
    record.resolvedVersionIds,
    expectedReplacementIds(fixture.v1VersionIds, changes),
    "Crash retry changed an unselected ref.",
  );
  return { publishedVersionIds: [workflow.id], applied, descendants: [applied], crash };
}

function rejectUnsafeCheckpoint(
  fixture: ScenarioFixture,
  iteration: number,
  scenarioIndex: number,
): ScenarioActionResult {
  checkpoint(fixture, "unsafe-checkpoint", true, iteration, scenarioIndex, 2, 2);
  const autonomy = fixture.versionService.publishDraft({
    kind: "autonomy-policy",
    schemaVersion: 1,
    body: { domain: "autonomy-policy", revision: 1, level: "deny" },
  });
  requireThrows(() => fixture.runService.createChildRun(childInput(
    iteration,
    scenarioIndex,
    "unsafe",
    fixture.root.runId,
    "unsafe-checkpoint",
    [replacement(fixture.manifest.autonomyPolicy, autonomy)],
    at(iteration, scenarioIndex, 3),
  )), /unresolved side effect/iu);
  fixture.record(fixture.root.runId, 2);
  return { publishedVersionIds: [autonomy.id], descendants: [] };
}

function createSecondDescendant(
  fixture: ScenarioFixture,
  iteration: number,
  scenarioIndex: number,
): ScenarioActionResult {
  checkpoint(fixture, "checkpoint-1", false, iteration, scenarioIndex, 2, 2);
  const config = publishConfig(fixture);
  const contract = publishContract(fixture);
  const firstChanges = [
    replacement(fixture.manifest.projectConfig, config),
    replacement(fixture.manifest.executionContract, contract),
  ];
  const first = apply(
    fixture,
    iteration,
    scenarioIndex,
    "first-descendant",
    "checkpoint-1",
    firstChanges,
    3,
    4,
  );
  fixture.store.appendEvent({
    runId: first.runId,
    manifestId: first.manifestId,
    sequence: 2,
    type: "checkpoint",
    createdAt: at(iteration, scenarioIndex, 5),
    payload: { checkpointId: "descendant-checkpoint", unresolvedSideEffect: false },
  });
  fixture.record(first.runId, 2);
  const autonomy = fixture.versionService.publishDraft({
    kind: "autonomy-policy",
    schemaVersion: 1,
    body: { domain: "autonomy-policy", revision: 1, level: "deny" },
  });
  const firstManifest = fixture.store.getManifest(first.manifestId);
  const secondChanges = [replacement(firstManifest.autonomyPolicy, autonomy)];
  const child = fixture.runService.createChildRun(childInput(
    iteration,
    scenarioIndex,
    "second-descendant",
    first.runId,
    "descendant-checkpoint",
    secondChanges,
    at(iteration, scenarioIndex, 6),
  ));
  const second = startAndResolve(fixture, child, "descendant-checkpoint", secondChanges, 7);
  requireEqual(
    second.versionIds,
    expectedReplacementIds(first.versionIds, secondChanges),
    "Second descendant changed an unselected ref.",
  );
  return {
    publishedVersionIds: [config.id, contract.id, autonomy.id],
    applied: first,
    descendants: [first, second],
  };
}

function apply(
  fixture: ScenarioFixture,
  iteration: number,
  scenarioIndex: number,
  suffix: string,
  checkpointId: string,
  changes: readonly VersionRefReplacement[],
  confirmedStep: number,
  startStep: number,
): MatrixRunVersionResult {
  const child = fixture.runService.createChildRun(childInput(
    iteration,
    scenarioIndex,
    suffix,
    fixture.root.runId,
    checkpointId,
    changes,
    at(iteration, scenarioIndex, confirmedStep),
  ));
  const result = startAndResolve(fixture, child, checkpointId, changes, startStep);
  requireEqual(result.versionIds, expectedReplacementIds(fixture.v1VersionIds, changes), `${suffix} changed an unselected ref.`);
  return result;
}

function startAndResolve(
  fixture: ScenarioFixture,
  child: CreatedChildRun,
  checkpointId: string,
  changes: readonly VersionRefReplacement[],
  startStep: number,
): MatrixRunVersionResult {
  fixture.store.appendEvent({
    runId: child.run.runId,
    manifestId: child.manifest.manifestId,
    sequence: 1,
    type: "work-started",
    createdAt: new Date(Date.parse(child.run.createdAt) + Math.max(1, startStep) * 100).toISOString(),
    payload: {},
  });
  const record = fixture.record(child.run.runId, 1);
  return matrixRunResult(child.run, child.manifest, checkpointId, changes, record.resolvedVersionIds);
}

function matrixRunResult(
  run: StoredRun,
  manifest: RunManifest,
  checkpointId: string,
  changedRefs: readonly VersionRefReplacement[],
  versionIds: ResolvedVersionIds,
): MatrixRunVersionResult {
  return { runId: run.runId, manifestId: manifest.manifestId, versionIds, checkpointId, changedRefs };
}

function checkpoint(
  fixture: ScenarioFixture,
  checkpointId: string,
  unresolvedSideEffect: boolean,
  iteration: number,
  scenarioIndex: number,
  sequence: number,
  step: number,
): void {
  appendRootEvent(fixture, sequence, "checkpoint", iteration, scenarioIndex, step, {
    checkpointId,
    unresolvedSideEffect,
  });
}

function appendRootEvent(
  fixture: ScenarioFixture,
  sequence: number,
  type: string,
  iteration: number,
  scenarioIndex: number,
  step: number,
  payload: Record<string, string | boolean> = {},
): void {
  fixture.store.appendEvent({
    runId: fixture.root.runId,
    manifestId: fixture.manifest.manifestId,
    sequence,
    type,
    createdAt: at(iteration, scenarioIndex, step),
    payload,
  });
}

function publishConfig(fixture: ScenarioFixture): PersistedVersion {
  return fixture.versionService.publishDraft({
    kind: "project-config",
    schemaVersion: 1,
    body: { domain: "project-config", revision: 1, settings: { name: "project-v2" } },
  });
}

function publishContract(fixture: ScenarioFixture): PersistedVersion {
  return fixture.versionService.publishDraft({
    kind: "execution-contract",
    schemaVersion: 1,
    body: { domain: "execution-contract", revision: 1, command: "pnpm test" },
  });
}

function memoryKnowledge() {
  return {
    domain: "engineering-integration",
    status: "design-approved",
    subject: "package manager",
    decision: "Use pnpm",
  } as const;
}

function appendV1(store: LineageStore): Omit<ScenarioFixture["versions"], "engineeringMemory"> {
  return {
    projectConfig: store.appendVersion({
      kind: "project-config",
      schemaVersion: 1,
      body: { domain: "project-config", revision: 1, settings: { name: "project-v1" } },
    }),
    executionContract: store.appendVersion({
      kind: "execution-contract",
      schemaVersion: 1,
      body: { domain: "execution-contract", revision: 1, command: "pnpm check" },
    }),
    workflow: store.appendVersion({
      kind: "workflow",
      schemaVersion: 1,
      body: { domain: "workflow", revision: 1, steps: ["test"] },
    }),
    autonomyPolicy: store.appendVersion({
      kind: "autonomy-policy",
      schemaVersion: 1,
      body: { domain: "autonomy-policy", revision: 1, level: "ask" },
    }),
    qualityPolicy: store.appendVersion({
      kind: "quality-policy",
      schemaVersion: 1,
      body: { domain: "quality-policy", revision: 1, required: ["check"] },
    }),
  };
}

function resolveVersionIds(store: LineageStore, manifest: RunManifest): ResolvedVersionIds {
  const resolveRef = (reference: VersionRef): ContentId => store.getVersion(reference.id).id;
  return {
    projectConfig: resolveRef(manifest.projectConfig),
    executionContract: resolveRef(manifest.executionContract),
    workflow: resolveRef(manifest.workflow),
    autonomyPolicy: resolveRef(manifest.autonomyPolicy),
    qualityPolicy: resolveRef(manifest.qualityPolicy),
    engineeringMemory: manifest.engineeringMemory.map(resolveRef),
  };
}

function expectedReplacementIds(
  parent: ResolvedVersionIds,
  changes: readonly VersionRefReplacement[],
): ResolvedVersionIds {
  const next = { ...parent, engineeringMemory: [...parent.engineeringMemory] };
  for (const change of changes) {
    switch (change.from.kind) {
      case "project-config":
        next.projectConfig = change.to.id;
        break;
      case "execution-contract":
        next.executionContract = change.to.id;
        break;
      case "workflow":
        next.workflow = change.to.id;
        break;
      case "autonomy-policy":
        next.autonomyPolicy = change.to.id;
        break;
      case "quality-policy":
        next.qualityPolicy = change.to.id;
        break;
      case "engineering-memory": {
        const index = next.engineeringMemory.indexOf(change.from.id);
        require(index >= 0, "Engineering-memory source is absent from resolved inputs.");
        next.engineeringMemory[index] = change.to.id;
        break;
      }
    }
  }
  return next;
}

function childInput(
  iteration: number,
  scenarioIndex: number,
  suffix: string,
  parentRunId: string,
  checkpointId: string,
  replacements: readonly VersionRefReplacement[],
  confirmedAt: string,
): CreateChildRunInput {
  return {
    idempotencyKey: `sssf-stage0-p4-${iteration}-${scenarioIndex}-${suffix}`,
    parentRunId,
    checkpointId,
    replacements,
    reason: `Apply ${suffix}`,
    confirmation: { actor: "local-user", confirmedAt },
  };
}

function replacement(from: VersionRef, to: PersistedVersion): VersionRefReplacement {
  return { from, to: { kind: to.kind, id: to.id } };
}

async function commitKillAndRetry(
  store: LineageStore,
  databasePath: string,
  crashWorkerPath: string,
  request: CreateChildRunInput,
): Promise<CrashResult> {
  const worker = fork(
    crashWorkerPath,
    [`--sssf-stage0-p4-database=${databasePath}`, `--sssf-stage0-p4-request=${JSON.stringify(request)}`],
    {
      env: { ...process.env, TMPDIR: tmpdir(), TMP: tmpdir(), TEMP: tmpdir() },
      execArgv: crashWorkerExecArgv(crashWorkerPath),
      silent: true,
    },
  );
  try {
    const committed = await waitForCommitted(worker);
    const workerPid = worker.pid ?? fail("Crash worker did not expose a PID.");
    require(worker.kill("SIGKILL"), "Crash worker could not be killed after commit.");
    const exit = await waitForExit(worker);
    require(exit.signal === "SIGKILL", `Crash worker exited with ${String(exit.code)}/${String(exit.signal)}.`);
    require(!processExists(workerPid), "Crash worker remained alive after SIGKILL.");
    const retry = new RunService(store).createChildRun(request);
    require(retry.run.runId === committed.childRunId, "Crash retry created a second child run.");
    require(retry.amendment.amendmentId === committed.amendmentId, "Crash retry created a second amendment.");
    return {
      workerPid,
      exitSignal: "SIGKILL",
      committedRunId: committed.childRunId,
      committedAmendmentId: committed.amendmentId,
      retryRunId: retry.run.runId,
      retryAmendmentId: retry.amendment.amendmentId,
    };
  } finally {
    if (worker.exitCode === null && worker.signalCode === null) {
      worker.kill("SIGKILL");
      await waitForExit(worker);
    }
  }
}

async function waitForCommitted(worker: ChildProcess) {
  return await new Promise<ReturnType<typeof CrashWorkerCommittedMessageSchema.parse>>((resolvePromise, reject) => {
    const stderr: Buffer[] = [];
    const timeout = setTimeout(() => reject(new Error("Timed out waiting for sssf-stage0-p4 matrix worker.")), 5_000);
    worker.once("error", reject);
    worker.stderr?.on("data", (chunk: Buffer) => stderr.push(chunk));
    worker.once("exit", (code, signal) => {
      clearTimeout(timeout);
      reject(new Error(
        `sssf-stage0-p4 matrix worker exited before commit: ${String(code)}/${String(signal)} ${Buffer.concat(stderr).toString("utf8")}`,
      ));
    });
    worker.on("message", (message: unknown) => {
      const parsed = CrashWorkerCommittedMessageSchema.safeParse(message);
      if (!parsed.success) return;
      clearTimeout(timeout);
      resolvePromise(parsed.data);
    });
  });
}

async function waitForExit(worker: ChildProcess): Promise<{ readonly code: number | null; readonly signal: NodeJS.Signals | null }> {
  if (worker.exitCode !== null || worker.signalCode !== null) {
    return { code: worker.exitCode, signal: worker.signalCode };
  }
  return await new Promise((resolvePromise, reject) => {
    worker.once("error", reject);
    worker.once("exit", (code, signal) => resolvePromise({ code, signal }));
  });
}

function graphSnapshot(store: LineageStore, rootRunId: string): {
  readonly graphHash: ContentId;
  readonly contentHashes: readonly ContentId[];
} {
  const graph = store.getRunGraph(rootRunId);
  const manifests = graph.runs.map(({ manifestId }) => store.getManifest(manifestId));
  const versionIds = new Set<ContentId>();
  for (const manifest of manifests) {
    for (const reference of manifestRefs(manifest)) versionIds.add(store.getVersion(reference.id).id);
  }
  const versions = [...versionIds].sort().map((id) => store.getVersion(id));
  const snapshot = { graph, manifests, versions } satisfies {
    readonly graph: RunGraph;
    readonly manifests: readonly RunManifest[];
    readonly versions: readonly PersistedVersion[];
  };
  const contentHashes = [
    ...versionIds,
    ...manifests.map(({ manifestId }) => manifestId),
    ...graph.amendments.map(({ amendmentId }) => amendmentId),
    ...graph.events.map(({ eventId }) => eventId),
  ].sort();
  return { graphHash: hash(canonicalJson(snapshot)), contentHashes };
}

function manifestRefs(manifest: RunManifest): readonly VersionRef[] {
  return [
    manifest.projectConfig,
    manifest.executionContract,
    manifest.workflow,
    manifest.autonomyPolicy,
    manifest.qualityPolicy,
    ...manifest.engineeringMemory,
  ];
}

function prepareArtifactRoot(value: string | undefined): string {
  if (value === undefined) return mkdtempSync(join(tmpdir(), "sssf-stage0-p4-matrix-artifacts-"));
  const root = resolve(value);
  if (!basename(root).startsWith("sssf-stage0-p4-")) {
    throw new Error("The artifact root must be dedicated to sssf-stage0-p4-*.");
  }
  const temporaryRoot = resolve(tmpdir());
  if (!root.startsWith(`${temporaryRoot}${sep}`)) throw new Error("The artifact root must remain below TMPDIR.");
  mkdirSync(root, { recursive: true });
  return root;
}

function prepareRetainedRawRoot(value: string): string {
  const root = resolve(value);
  if (existsSync(root)) throw new Error(`Retained raw root already exists: ${root}`);
  const marker = `${sep}artifacts${sep}stage0${sep}p4${sep}`;
  if (!root.includes(marker) || !/^[0-9a-f]{8}-[0-9a-f-]{27}$/u.test(basename(root))) {
    throw new Error("Retained raw evidence must use artifacts/stage0/p4/<runId>.");
  }
  mkdirSync(root, { recursive: true });
  return root;
}

function retainScenarioArtifacts(
  databasePath: string,
  rawRoot: string,
  iteration: number,
  scenarioIndex: number,
  name: LiveEditMatrixScenario,
  events: RunGraph["events"],
): RetainedScenarioArtifacts {
  const stem = `${String(scenarioIndex).padStart(2, "0")}-${name.replaceAll(/[^a-z0-9]+/giu, "-")}`;
  const databaseDirectory = join(rawRoot, "databases", `iteration-${String(iteration).padStart(2, "0")}`);
  const eventDirectory = join(rawRoot, "events", `iteration-${String(iteration).padStart(2, "0")}`);
  mkdirSync(databaseDirectory, { recursive: true });
  mkdirSync(eventDirectory, { recursive: true });
  const retainedDatabasePath = join(databaseDirectory, `${stem}.sqlite`);
  const eventStreamPath = join(eventDirectory, `${stem}.json`);
  copyFileSync(databasePath, retainedDatabasePath);
  writeFileSync(eventStreamPath, `${canonicalJson(events)}\n`, { encoding: "utf8", flag: "wx", mode: 0o600 });
  return { databasePath: retainedDatabasePath, eventStreamPath };
}

function requireThrows(operation: () => unknown, pattern: RegExp): void {
  try {
    operation();
  } catch (error) {
    require(error instanceof Error && pattern.test(error.message), `Unexpected rejection: ${String(error)}`);
    return;
  }
  throw new Error("Expected operation to be rejected.");
}

function requireEqual(actual: unknown, expected: unknown, message: string): void {
  require(canonicalJson(actual) === canonicalJson(expected), message);
}

function require(condition: boolean, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function requireStore(store: LineageStore | undefined): LineageStore {
  return store ?? fail("Lineage store is closed.");
}

function fail(message: string): never {
  throw new Error(message);
}

function ref(kind: VersionRef["kind"], id: ContentId): VersionRef {
  return { kind, id };
}

function at(iteration: number, scenarioIndex: number, step: number): string {
  return new Date(baseTime + iteration * 1_000_000 + scenarioIndex * 10_000 + step * 1_000).toISOString();
}

function matrixRunId(iteration: number, scenarioIndex: number): string {
  return `00000000-0000-4000-8000-${String(iteration * 100 + scenarioIndex).padStart(12, "0")}`;
}

function matrixBootstrapRunId(iteration: number, scenarioIndex: number): string {
  return `00000000-0000-4000-8000-${String(900_000_000_000 + iteration * 100 + scenarioIndex)}`;
}

function hash(value: string | NodeJS.ArrayBufferView): ContentId {
  return `sha256:${createHash("sha256").update(value).digest("hex")}`;
}

function processExists(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
