import { type ChildProcess, fork, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { canonicalJson } from "../../../packages/prototype-kit/src/index.js";
import { auditRunGraph } from "./audit.js";
import { amendmentId, contentId, eventId, manifestId } from "./content-id.js";
import { CrashWorkerCommittedMessageSchema } from "./crash-worker.js";
import { LIVE_EDIT_MATRIX_SCENARIOS, runLiveEditVersionMatrix } from "./harness.js";
import { type CreateChildRunInput, RunService } from "./run-service.js";
import type { RunEvent } from "./schema.js";
import { LineageStore } from "./store.js";
import { VersionService } from "./version-service.js";

const createdAt = "2026-08-06T00:00:00.000Z";
const confirmedAt = "2026-08-06T00:01:00.000Z";
const bootstrapCreatedAt = "2026-08-05T23:59:58.000Z";
const memoryConfirmedAt = "2026-08-05T23:59:59.000Z";
const qualityConfirmedAt = "2026-08-06T00:00:30.000Z";
const bootstrapRunId = "00000000-0000-4000-8000-000000000009";
const parentRunId = "00000000-0000-4000-8000-000000000001";
const otherRootRunId = "00000000-0000-4000-8000-000000000099";
const workerPath = fileURLToPath(new URL("./crash-worker.ts", import.meta.url));
const TemporaryDirectoryEnvironment = "TMPDIR";
const createdDirectories: string[] = [];
const liveWorkers = new Set<ChildProcess>();

function createDatabasePath(prefix = "sssf-stage0-p4-harness-"): string {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  createdDirectories.push(directory);
  expect(resolve(directory).startsWith(`${resolve(tmpdir())}${sep}`)).toBe(true);
  return join(directory, "lineage.sqlite");
}

function defaultMatrixArtifactRoots(root = tmpdir()): readonly string[] {
  return readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && entry.name.startsWith("sssf-stage0-p4-matrix-artifacts-"))
    .map(({ name }) => name)
    .sort();
}

function createParentFixture(databasePath: string) {
  const store = new LineageStore(databasePath);
  try {
    const baseVersions = {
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
    const bootstrapManifest = store.appendManifest({
      projectId: "project",
      sourceCommitOid: "a".repeat(40),
      projectConfig: { kind: "project-config", id: baseVersions.projectConfig.id },
      executionContract: { kind: "execution-contract", id: baseVersions.executionContract.id },
      workflow: { kind: "workflow", id: baseVersions.workflow.id },
      autonomyPolicy: { kind: "autonomy-policy", id: baseVersions.autonomyPolicy.id },
      qualityPolicy: { kind: "quality-policy", id: baseVersions.qualityPolicy.id },
      engineeringMemory: [],
      createdAt: bootstrapCreatedAt,
    });
    store.createRun({
      runId: bootstrapRunId,
      projectId: "project",
      manifestId: bootstrapManifest.manifestId,
      parentRunId: null,
      createdAt: bootstrapCreatedAt,
    });
    const memory = {
      domain: "engineering-integration",
      status: "design-approved",
      subject: "package manager",
      decision: "Use pnpm",
    } as const;
    const memoryConfirmation = store.appendEvent({
      runId: bootstrapRunId,
      manifestId: bootstrapManifest.manifestId,
      sequence: 1,
      type: "engineering-memory-confirmed",
      createdAt: memoryConfirmedAt,
      payload: { actor: "local-user", confirmedAt: memoryConfirmedAt, memory },
    });
    const versions = {
      ...baseVersions,
      engineeringMemory: new VersionService(store).publishDraft({
        kind: "engineering-memory",
        schemaVersion: 1,
        body: { ...memory, confirmationEventId: memoryConfirmation.eventId },
      }),
    };
    const manifest = store.appendManifest({
      projectId: "project",
      sourceCommitOid: "a".repeat(40),
      projectConfig: { kind: "project-config", id: versions.projectConfig.id },
      executionContract: { kind: "execution-contract", id: versions.executionContract.id },
      workflow: { kind: "workflow", id: versions.workflow.id },
      autonomyPolicy: { kind: "autonomy-policy", id: versions.autonomyPolicy.id },
      qualityPolicy: { kind: "quality-policy", id: versions.qualityPolicy.id },
      engineeringMemory: [{ kind: "engineering-memory", id: versions.engineeringMemory.id }],
      createdAt,
    });
    store.createRun({
      runId: parentRunId,
      projectId: "project",
      manifestId: manifest.manifestId,
      parentRunId: null,
      createdAt,
    });
    store.appendEvent({
      runId: parentRunId,
      manifestId: manifest.manifestId,
      sequence: 1,
      type: "work-started",
      createdAt,
      payload: {},
    });
    const checkpoint = store.appendEvent({
      runId: parentRunId,
      manifestId: manifest.manifestId,
      sequence: 2,
      type: "checkpoint",
      createdAt,
      payload: { checkpointId: "checkpoint-1", unresolvedSideEffect: false },
    });
    const replacement = store.appendVersion({
      kind: "project-config",
      schemaVersion: 1,
      body: { domain: "project-config", revision: 1, settings: { name: "project-v2" } },
    });
    const request: CreateChildRunInput = {
      idempotencyKey: "sssf-stage0-p4-apply-config",
      parentRunId,
      checkpointId: "checkpoint-1",
      replacements: [
        {
          from: { kind: "project-config", id: versions.projectConfig.id },
          to: { kind: "project-config", id: replacement.id },
        },
      ],
      reason: "Apply the confirmed configuration",
      confirmation: { actor: "local-user", confirmedAt },
    };
    return { manifest, replacement, checkpoint, request, versions, bootstrapManifest, memoryConfirmation };
  } finally {
    store.close();
  }
}

function createCompleteFixture() {
  const databasePath = createDatabasePath("sssf-stage0-p4-audit-");
  const parent = createParentFixture(databasePath);
  const store = new LineageStore(databasePath);
  try {
    const child = new RunService(store).createChildRun(parent.request);
    const childEvent = store.appendEvent({
      runId: child.run.runId,
      manifestId: child.manifest.manifestId,
      sequence: 1,
      type: "work-started",
      createdAt: confirmedAt,
      payload: {},
    });
    const childCheckpoint = store.appendEvent({
      runId: child.run.runId,
      manifestId: child.manifest.manifestId,
      sequence: 2,
      type: "checkpoint",
      createdAt: confirmedAt,
      payload: { checkpointId: "child-checkpoint", unresolvedSideEffect: false },
    });
    return { databasePath, parent, child, childEvent, childCheckpoint };
  } finally {
    store.close();
  }
}

function createQualityPolicyFixture() {
  const databasePath = createDatabasePath("sssf-stage0-p4-quality-audit-");
  const parent = createParentFixture(databasePath);
  const store = new LineageStore(databasePath);
  try {
    const policy = { domain: "quality-policy", revision: 1, required: ["check", "test"] } as const;
    const confirmation = store.appendEvent({
      runId: parentRunId,
      manifestId: parent.manifest.manifestId,
      sequence: 3,
      type: "quality-policy-confirmed",
      createdAt: qualityConfirmedAt,
      payload: { actor: "local-user", confirmedAt: qualityConfirmedAt, policy },
    });
    const target = new VersionService(store).publishDraft({
      kind: "quality-policy",
      schemaVersion: 1,
      body: { ...policy, confirmationEventId: confirmation.eventId },
    });
    const child = new RunService(store).createChildRun({
      ...parent.request,
      idempotencyKey: "sssf-stage0-p4-apply-quality",
      replacements: [{
        from: parent.manifest.qualityPolicy,
        to: { kind: "quality-policy", id: target.id },
      }],
      reason: "Apply the confirmed quality policy",
    });
    return { databasePath, parent, policy, confirmation, target, child };
  } finally {
    store.close();
  }
}

function dropImmutabilityTriggers(database: DatabaseSync): void {
  for (const table of ["versions", "manifests", "runs", "run_amendments", "run_events"]) {
    database.exec(`DROP TRIGGER IF EXISTS ${table}_reject_identity_conflict`);
    database.exec(`DROP TRIGGER IF EXISTS ${table}_reject_update`);
    database.exec(`DROP TRIGGER IF EXISTS ${table}_reject_delete`);
  }
}

function copyAndTamper(sourcePath: string, tamper: (database: DatabaseSync) => void): string {
  const databasePath = createDatabasePath("sssf-stage0-p4-tamper-");
  copyFileSync(sourcePath, databasePath);
  const database = new DatabaseSync(databasePath);
  try {
    dropImmutabilityTriggers(database);
    tamper(database);
  } finally {
    database.close();
  }
  return databasePath;
}

function insertOtherRoot(database: DatabaseSync, manifestId: string): void {
  database
    .prepare(
      "INSERT INTO runs(run_id, project_id, manifest_id, parent_run_id, created_at) VALUES (?, ?, ?, NULL, ?)",
    )
    .run(otherRootRunId, "project", manifestId, createdAt);
}

function issueCodes(databasePath: string, rootRunId = parentRunId): string[] {
  const before = readFileSync(databasePath);
  const audit = auditRunGraph(databasePath, rootRunId);
  expect(audit.valid).toBe(false);
  expect(readFileSync(databasePath)).toEqual(before);
  return audit.issues.map(({ code }) => code);
}

function withoutEventId(event: RunEvent): Omit<RunEvent, "eventId"> {
  const { eventId: ignored, ...body } = event;
  void ignored;
  return body;
}

function rewriteChildManifest(
  database: DatabaseSync,
  fixture: ReturnType<typeof createCompleteFixture>,
  body: Omit<ReturnType<typeof createCompleteFixture>["child"]["manifest"], "manifestId">,
): void {
  const changedManifestId = manifestId(body);
  database
    .prepare("INSERT INTO manifests(manifest_id, canonical_body, created_at) VALUES (?, ?, ?)")
    .run(changedManifestId, canonicalJson(body), body.createdAt);
  database
    .prepare("UPDATE runs SET manifest_id = ?, created_at = ? WHERE run_id = ?")
    .run(changedManifestId, body.createdAt, fixture.child.run.runId);
  for (const event of [fixture.childEvent, fixture.childCheckpoint]) {
    const changedEventBody = { ...withoutEventId(event), manifestId: changedManifestId };
    database
      .prepare("UPDATE run_events SET event_id = ?, manifest_id = ?, canonical_body = ? WHERE event_id = ?")
      .run(eventId(changedEventBody), changedManifestId, canonicalJson(changedEventBody), event.eventId);
  }
  const { amendmentId: ignored, ...amendmentBody } = fixture.child.amendment;
  void ignored;
  rewriteAmendment(database, fixture, {
    ...amendmentBody,
    childManifestId: changedManifestId,
    confirmedAt: body.createdAt,
  });
}

function rewriteAmendment(
  database: DatabaseSync,
  fixture: ReturnType<typeof createCompleteFixture>,
  body: Omit<ReturnType<typeof createCompleteFixture>["child"]["amendment"], "amendmentId">,
): void {
  database
    .prepare(
      "UPDATE run_amendments SET amendment_id = ?, canonical_body = ?, created_at = ? WHERE amendment_id = ?",
    )
    .run(amendmentId(body), canonicalJson(body), body.confirmedAt, fixture.child.amendment.amendmentId);
}

function rewriteQualityPolicyConfirmation(
  database: DatabaseSync,
  fixture: ReturnType<typeof createQualityPolicyFixture>,
  eventBody: Omit<RunEvent, "eventId">,
): void {
  const changedEventId = eventId(eventBody);
  database
    .prepare(
      `UPDATE run_events
       SET event_id = ?, run_id = ?, manifest_id = ?, sequence = ?, canonical_body = ?, created_at = ?
       WHERE event_id = ?`,
    )
    .run(
      changedEventId,
      eventBody.runId,
      eventBody.manifestId,
      eventBody.sequence,
      canonicalJson(eventBody),
      eventBody.createdAt,
      fixture.confirmation.eventId,
    );
  const envelope = {
    kind: "quality-policy",
    schemaVersion: 1,
    body: { ...fixture.policy, confirmationEventId: changedEventId },
  } as const;
  const changedVersionId = contentId(envelope);
  database
    .prepare(
      `INSERT INTO versions(version_id, kind, schema_version, canonical_body, created_at)
       VALUES (?, ?, ?, ?, ?)`,
    )
    .run(changedVersionId, envelope.kind, envelope.schemaVersion, canonicalJson(envelope.body), eventBody.createdAt);
  const { manifestId: ignoredManifestId, ...childBody } = fixture.child.manifest;
  void ignoredManifestId;
  const changedManifestBody = {
    ...childBody,
    qualityPolicy: { kind: "quality-policy", id: changedVersionId },
  } as const;
  const changedManifestId = manifestId(changedManifestBody);
  database
    .prepare("INSERT INTO manifests(manifest_id, canonical_body, created_at) VALUES (?, ?, ?)")
    .run(changedManifestId, canonicalJson(changedManifestBody), changedManifestBody.createdAt);
  database
    .prepare("UPDATE runs SET manifest_id = ? WHERE run_id = ?")
    .run(changedManifestId, fixture.child.run.runId);
  const { amendmentId: ignoredAmendmentId, ...amendmentBody } = fixture.child.amendment;
  void ignoredAmendmentId;
  const changedAmendmentBody = {
    ...amendmentBody,
    childManifestId: changedManifestId,
    changedRefs: [{
      from: fixture.parent.manifest.qualityPolicy,
      to: { kind: "quality-policy", id: changedVersionId },
    }],
  } as const;
  database
    .prepare("UPDATE run_amendments SET amendment_id = ?, canonical_body = ? WHERE child_run_id = ?")
    .run(amendmentId(changedAmendmentBody), canonicalJson(changedAmendmentBody), fixture.child.run.runId);
}

async function waitForCommitted(worker: ChildProcess): Promise<ReturnType<typeof CrashWorkerCommittedMessageSchema.parse>> {
  return await new Promise((resolvePromise, reject) => {
    const stderr: Buffer[] = [];
    const timeout = setTimeout(() => reject(new Error("Timed out waiting for sssf-stage0-p4 committed IPC.")), 5_000);
    worker.once("error", reject);
    worker.stderr?.on("data", (chunk: Buffer) => stderr.push(chunk));
    worker.once("exit", (code, signal) => {
      clearTimeout(timeout);
      reject(new Error(`sssf-stage0-p4 worker exited before commit IPC: ${String(code)}/${String(signal)} ${Buffer.concat(stderr).toString("utf8")}`));
    });
    worker.on("message", (message: unknown) => {
      const parsed = CrashWorkerCommittedMessageSchema.safeParse(message);
      if (!parsed.success) return;
      clearTimeout(timeout);
      resolvePromise(parsed.data);
    });
  });
}

async function waitForExit(worker: ChildProcess): Promise<{ readonly code: number | null; readonly signal: string | null }> {
  if (worker.exitCode !== null || worker.signalCode !== null) {
    return { code: worker.exitCode, signal: worker.signalCode };
  }
  return await new Promise((resolvePromise, reject) => {
    worker.once("error", reject);
    worker.once("exit", (code, signal) => resolvePromise({ code, signal }));
  });
}

afterEach(async () => {
  for (const worker of liveWorkers) {
    if (worker.exitCode === null && worker.signalCode === null) worker.kill("SIGKILL");
    if (worker.exitCode === null && worker.signalCode === null) await waitForExit(worker);
  }
  liveWorkers.clear();
  for (const directory of createdDirectories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

describe("live-edit version matrix", () => {
  it("preserves immutable manifest inputs through all ten scenarios for ten fresh iterations", async () => {
    const artifactRoot = mkdtempSync(join(tmpdir(), "sssf-stage0-p4-matrix-artifacts-"));
    createdDirectories.push(artifactRoot);

    const result = await runLiveEditVersionMatrix({
      iterations: 10,
      artifactRoot,
    });

    expect(result.iterations).toHaveLength(10);
    const scenarioResults = result.iterations.flatMap(({ scenarioResults: values }) => values);
    expect(scenarioResults).toHaveLength(100);
    expect(new Set(scenarioResults.map(({ databasePath }) => databasePath))).toHaveLength(100);
    expect(new Set(scenarioResults.map(({ fixtureIdentity }) => fixtureIdentity))).toHaveLength(100);
    for (const iteration of result.iterations) {
      expect(iteration.scenarioResults.map(({ name, passed }) => ({ name, passed }))).toEqual(
        LIVE_EDIT_MATRIX_SCENARIOS.map((name) => ({ name, passed: true })),
      );
      for (const scenario of iteration.scenarioResults) {
        expect(scenario.auditAfterRestart).toEqual(scenario.auditBeforeRestart);
        expect(scenario.graphHashAfterRestart).toBe(scenario.graphHashBeforeRestart);
        expect(scenario.contentHashesAfterRestart).toEqual(scenario.contentHashesBeforeRestart);
        expect(scenario.cleaned).toBe(true);
        expect(existsSync(scenario.databasePath)).toBe(false);
      }
      const crashScenario = iteration.scenarioResults.find(({ crash }) => crash !== undefined);
      if (crashScenario?.crash === undefined) throw new Error("Expected crash scenario result.");
      expect(crashScenario.crash.exitSignal).toBe("SIGKILL");
      expect(crashScenario.crash.retryRunId).toBe(crashScenario.crash.committedRunId);
      expect(crashScenario.crash.retryAmendmentId).toBe(crashScenario.crash.committedAmendmentId);
      expect(existsSync(iteration.artifactPath)).toBe(true);
      expect(iteration.artifactSha256).toMatch(/^sha256:[0-9a-f]{64}$/u);

      const persisted: unknown = JSON.parse(readFileSync(iteration.artifactPath, "utf8"));
      expect(persisted).toEqual(iteration.records);
      expect(iteration.records.length).toBeGreaterThanOrEqual(LIVE_EDIT_MATRIX_SCENARIOS.length);
      for (const record of iteration.records) {
        expect(Object.keys(record).sort()).toEqual([
          "eventSequence",
          "manifestId",
          "resolvedVersionIds",
          "runId",
          "sourceOid",
        ]);
      }

      for (const scenario of iteration.scenarioResults) {
        const rootRecords = iteration.records.filter(({ runId }) => runId === scenario.fixture.r1RunId);
        expect(rootRecords.length).toBeGreaterThan(0);
        expect(rootRecords.every(({ manifestId }) => manifestId === scenario.fixture.m1ManifestId)).toBe(true);
        expect(rootRecords.every(({ resolvedVersionIds }) =>
          JSON.stringify(resolvedVersionIds) === JSON.stringify(scenario.fixture.v1VersionIds))).toBe(true);
        expect(rootRecords.every(({ sourceOid }) => sourceOid === scenario.fixture.sourceOid)).toBe(true);
      }
    }
    const sample = result.iterations[0];
    if (sample === undefined) throw new Error("Expected a matrix artifact sample.");
    process.stderr.write(`sssf-stage0-p4-matrix-result ${JSON.stringify({
      iterations: result.iterations.length,
      scenariosPerIteration: LIVE_EDIT_MATRIX_SCENARIOS.length,
      artifactPath: sample.artifactPath,
      artifactSha256: sample.artifactSha256,
      recordSample: sample.records[0],
      crashIds: result.iterations.map(({ scenarioResults }) => {
        const crash = scenarioResults.find((scenario) => scenario.crash !== undefined)?.crash;
        if (crash === undefined) throw new Error("Expected crash result.");
        return {
          workerPid: crash.workerPid,
          runId: crash.committedRunId,
          amendmentId: crash.committedAmendmentId,
        };
      }),
    })}\n`);
  });

  it("does not publish a final or temporary artifact when a scenario fails", async () => {
    const artifactRoot = mkdtempSync(join(tmpdir(), "sssf-stage0-p4-matrix-failure-"));
    createdDirectories.push(artifactRoot);

    await expect(runLiveEditVersionMatrix({
      iterations: 1,
      artifactRoot,
      crashWorkerPath: join(artifactRoot, "missing-crash-worker.js"),
    })).rejects.toThrow();

    expect(existsSync(join(artifactRoot, "iteration-01.json"))).toBe(false);
    expect(readdirSync(artifactRoot).filter((name) => name.endsWith(".tmp"))).toEqual([]);
    expect(existsSync(artifactRoot)).toBe(true);
  });

  it("removes its default artifact root when a scenario fails", async () => {
    const workspace = mkdtempSync(join(tmpdir(), "sssf-stage0-p4-default-failure-"));
    createdDirectories.push(workspace);
    const previousTemporaryRoot = process.env[TemporaryDirectoryEnvironment];
    process.env[TemporaryDirectoryEnvironment] = workspace;
    try {
      expect(tmpdir()).toBe(workspace);
      expect(defaultMatrixArtifactRoots(workspace)).toEqual([]);
      await expect(runLiveEditVersionMatrix({
        iterations: 1,
        crashWorkerPath: join(workspace, "missing-crash-worker.js"),
      })).rejects.toThrow();
      expect(defaultMatrixArtifactRoots(workspace)).toEqual([]);
    } finally {
      if (previousTemporaryRoot === undefined) delete process.env[TemporaryDirectoryEnvironment];
      else process.env[TemporaryDirectoryEnvironment] = previousTemporaryRoot;
    }
  });

  it("uses the sibling crash worker when invoked from built harness output", () => {
    const artifactRoot = mkdtempSync(join(tmpdir(), "sssf-stage0-p4-built-harness-"));
    createdDirectories.push(artifactRoot);
    const build = spawnSync("pnpm", ["--filter", "@sssf/prototype-p4-run-lineage", "build"], {
      cwd: resolve(fileURLToPath(new URL("../../..", import.meta.url))),
      encoding: "utf8",
      env: { ...process.env, TMPDIR: tmpdir(), TMP: tmpdir(), TEMP: tmpdir() },
      timeout: 20_000,
    });
    expect(build.status, build.stderr).toBe(0);
    const builtHarnessPath = fileURLToPath(
      new URL(
        "../../../.build/prototypes/p4-run-lineage/prototypes/p4-run-lineage/src/harness.js",
        import.meta.url,
      ),
    );
    const script = `import { runLiveEditVersionMatrix } from ${JSON.stringify(pathToFileURL(builtHarnessPath).href)};
      const result = await runLiveEditVersionMatrix({ iterations: 1, artifactRoot: ${JSON.stringify(artifactRoot)} });
      process.stdout.write(JSON.stringify({ iterations: result.iterations.length }));`;
    const child = spawnSync(process.execPath, ["--input-type=module", "--eval", script], {
      encoding: "utf8",
      env: { ...process.env, TMPDIR: tmpdir(), TMP: tmpdir(), TEMP: tmpdir() },
      timeout: 20_000,
    });

    expect(child.status, child.stderr).toBe(0);
    expect(JSON.parse(child.stdout)).toEqual({ iterations: 1 });
  });
});

describe("ambiguous child-run response recovery", () => {
  it("kills after commit and retries to exactly one child and amendment", async () => {
    const databasePath = createDatabasePath("sssf-stage0-p4-crash-");
    const fixture = createParentFixture(databasePath);
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    const worker = fork(
      workerPath,
      [
        `--sssf-stage0-p4-database=${databasePath}`,
        `--sssf-stage0-p4-request=${JSON.stringify(fixture.request)}`,
      ],
      {
        env: { ...process.env, TMPDIR: tmpdir(), TMP: tmpdir(), TEMP: tmpdir() },
        execArgv: ["--import", "tsx"],
        silent: true,
      },
    );
    liveWorkers.add(worker);
    worker.stdout?.on("data", (chunk: Buffer) => stdout.push(chunk));
    worker.stderr?.on("data", (chunk: Buffer) => stderr.push(chunk));

    const committed = await waitForCommitted(worker);
    const workerPid = worker.pid;
    expect(workerPid).toBeTypeOf("number");
    expect(worker.kill("SIGKILL")).toBe(true);
    const exit = await waitForExit(worker);
    liveWorkers.delete(worker);

    expect(exit).toEqual({ code: null, signal: "SIGKILL" });
    expect(Buffer.concat(stdout).toString("utf8")).toBe("");
    expect(Buffer.concat(stderr).toString("utf8")).toBe("");
    if (workerPid !== undefined) expect(() => process.kill(workerPid, 0)).toThrow();

    const store = new LineageStore(databasePath);
    const retry = new RunService(store).createChildRun(fixture.request);
    store.appendEvent({
      runId: parentRunId,
      manifestId: fixture.manifest.manifestId,
      sequence: 3,
      type: "work-continued",
      createdAt: confirmedAt,
      payload: {},
    });
    store.appendEvent({
      runId: retry.run.runId,
      manifestId: retry.manifest.manifestId,
      sequence: 1,
      type: "work-started",
      createdAt: confirmedAt,
      payload: {},
    });
    const graph = store.getRunGraph(parentRunId);
    store.close();

    expect(retry.run.runId).toBe(committed.childRunId);
    expect(graph.runs.filter(({ parentRunId: parent }) => parent === parentRunId)).toHaveLength(1);
    expect(graph.amendments.filter(({ idempotencyKey }) => idempotencyKey === fixture.request.idempotencyKey)).toHaveLength(1);
    expect(graph.events.filter(({ runId }) => runId === parentRunId).map(({ manifestId }) => manifestId)).toEqual([
      fixture.manifest.manifestId,
      fixture.manifest.manifestId,
      fixture.manifest.manifestId,
    ]);
    expect(graph.events.filter(({ runId }) => runId === retry.run.runId).map(({ manifestId }) => manifestId)).toEqual([
      retry.manifest.manifestId,
    ]);
    expect(auditRunGraph(databasePath, parentRunId)).toEqual({ rootRunId: parentRunId, valid: true, issues: [] });
    process.stderr.write(
      `sssf-stage0-p4-crash-result ${JSON.stringify({ workerPid, exit, childRunId: retry.run.runId, runs: graph.runs.length, amendments: graph.amendments.length })}\n`,
    );
  });
});

describe("read-only full lineage graph audit", () => {
  it("does not mutate a valid database", () => {
    const fixture = createCompleteFixture();
    const before = readFileSync(fixture.databasePath);
    expect(auditRunGraph(fixture.databasePath, parentRunId)).toEqual({ rootRunId: parentRunId, valid: true, issues: [] });
    expect(readFileSync(fixture.databasePath)).toEqual(before);
  });

  it("accepts a valid child as the root of a descendant subtree", () => {
    const fixture = createCompleteFixture();
    expect(auditRunGraph(fixture.databasePath, fixture.child.run.runId)).toEqual({
      rootRunId: fixture.child.run.runId,
      valid: true,
      issues: [],
    });
  });

  it("accepts a valid applied quality-policy confirmation from both audit roots", () => {
    const fixture = createQualityPolicyFixture();
    for (const rootRunId of [parentRunId, fixture.child.run.runId]) {
      expect(auditRunGraph(fixture.databasePath, rootRunId)).toEqual({ rootRunId, valid: true, issues: [] });
    }
  });

  it.each(["missing", "corrupt", "rebound", "cross-run", "late"] as const)(
    "rejects a %s applied quality-policy confirmation from both audit roots",
    (variant) => {
      const fixture = createQualityPolicyFixture();
      const tampered = copyAndTamper(fixture.databasePath, (database) => {
        if (variant === "missing") {
          database.prepare("DELETE FROM run_events WHERE event_id = ?").run(fixture.confirmation.eventId);
          return;
        }
        if (variant === "corrupt") {
          database
            .prepare("UPDATE run_events SET canonical_body = ? WHERE event_id = ?")
            .run("{}", fixture.confirmation.eventId);
          return;
        }
        if (variant === "rebound") {
          database
            .prepare("UPDATE run_events SET manifest_id = ? WHERE event_id = ?")
            .run(fixture.parent.bootstrapManifest.manifestId, fixture.confirmation.eventId);
          return;
        }
        const original = withoutEventId(fixture.confirmation);
        rewriteQualityPolicyConfirmation(database, fixture, variant === "cross-run"
          ? {
              ...original,
              runId: bootstrapRunId,
              manifestId: fixture.parent.bootstrapManifest.manifestId,
            }
          : {
              ...original,
              createdAt: "2026-08-06T00:02:00.000Z",
              payload: {
                actor: "local-user" as const,
                confirmedAt: "2026-08-06T00:02:00.000Z",
                policy: { ...fixture.policy, required: [...fixture.policy.required] },
              },
            });
      });
      for (const rootRunId of [parentRunId, fixture.child.run.runId]) {
        expect(issueCodes(tampered, rootRunId)).toContain("QUALITY_POLICY_INVALID");
      }
    },
  );

  it("requires a child audit root to retain its incoming amendment", () => {
    const fixture = createCompleteFixture();
    const tampered = copyAndTamper(fixture.databasePath, (database) => {
      database.prepare("DELETE FROM run_amendments WHERE amendment_id = ?").run(fixture.child.amendment.amendmentId);
    });
    expect(issueCodes(tampered, fixture.child.run.runId)).toContain("AMENDMENT_MISSING");
  });

  it("rejects a self-consistent Manifest whose engineering memory has the wrong content domain", () => {
    const fixture = createCompleteFixture();
    const tampered = copyAndTamper(fixture.databasePath, (database) => {
      const envelope = { kind: "engineering-memory", schemaVersion: 1, body: { fact: "Use pnpm" } } as const;
      const versionId = contentId(envelope);
      database
        .prepare(
          `INSERT INTO versions(version_id, kind, schema_version, canonical_body, created_at)
           VALUES (?, ?, ?, ?, ?)`,
        )
        .run(versionId, envelope.kind, envelope.schemaVersion, canonicalJson(envelope.body), createdAt);
      const { manifestId: ignored, ...parentBody } = fixture.parent.manifest;
      void ignored;
      const body = {
        ...parentBody,
        engineeringMemory: [{ kind: "engineering-memory", id: versionId }],
      } as const;
      const changedManifestId = manifestId(body);
      database
        .prepare("INSERT INTO manifests(manifest_id, canonical_body, created_at) VALUES (?, ?, ?)")
        .run(changedManifestId, canonicalJson(body), body.createdAt);
      database
        .prepare("INSERT INTO runs(run_id, project_id, manifest_id, parent_run_id, created_at) VALUES (?, ?, ?, NULL, ?)")
        .run(otherRootRunId, "project", changedManifestId, body.createdAt);
    });
    expect(issueCodes(tampered, otherRootRunId)).toContain("ENGINEERING_MEMORY_INVALID");
  });

  it("rejects a self-consistent Manifest whose engineering memory uses schema version 2", () => {
    const fixture = createCompleteFixture();
    const tampered = copyAndTamper(fixture.databasePath, (database) => {
      const envelope = {
        kind: "engineering-memory",
        schemaVersion: 2,
        body: fixture.parent.versions.engineeringMemory.body,
      } as const;
      const versionId = contentId(envelope);
      database
        .prepare(
          `INSERT INTO versions(version_id, kind, schema_version, canonical_body, created_at)
           VALUES (?, ?, ?, ?, ?)`,
        )
        .run(versionId, envelope.kind, envelope.schemaVersion, canonicalJson(envelope.body), createdAt);
      const { manifestId: ignored, ...parentBody } = fixture.parent.manifest;
      void ignored;
      const body = {
        ...parentBody,
        engineeringMemory: [{ kind: "engineering-memory", id: versionId }],
      } as const;
      const changedManifestId = manifestId(body);
      database
        .prepare("INSERT INTO manifests(manifest_id, canonical_body, created_at) VALUES (?, ?, ?)")
        .run(changedManifestId, canonicalJson(body), body.createdAt);
      insertOtherRoot(database, changedManifestId);
    });
    expect(issueCodes(tampered, otherRootRunId)).toContain("ENGINEERING_MEMORY_INVALID");
  });

  it("rejects a referenced engineering memory whose confirmation event is missing", () => {
    const fixture = createCompleteFixture();
    const tampered = copyAndTamper(fixture.databasePath, (database) => {
      database.prepare("DELETE FROM run_events WHERE event_id = ?").run(fixture.parent.memoryConfirmation.eventId);
    });
    expect(issueCodes(tampered)).toContain("ENGINEERING_MEMORY_INVALID");
  });

  it("rejects an engineering-memory confirmation rebound from its run Manifest", () => {
    const fixture = createCompleteFixture();
    const tampered = copyAndTamper(fixture.databasePath, (database) => {
      database
        .prepare("UPDATE runs SET manifest_id = ? WHERE run_id = ?")
        .run(fixture.parent.manifest.manifestId, bootstrapRunId);
    });
    expect(issueCodes(tampered)).toContain("ENGINEERING_MEMORY_INVALID");
  });

  it("rejects engineering memory confirmed through a corrupt bootstrap Manifest", () => {
    const fixture = createCompleteFixture();
    const tampered = copyAndTamper(fixture.databasePath, (database) => {
      const { manifestId: ignored, ...body } = fixture.parent.bootstrapManifest;
      void ignored;
      database
        .prepare("UPDATE manifests SET canonical_body = ? WHERE manifest_id = ?")
        .run(canonicalJson({ ...body, projectId: "tampered-project" }), fixture.parent.bootstrapManifest.manifestId);
    });
    expect(issueCodes(tampered)).toContain("ENGINEERING_MEMORY_INVALID");
  });

  it("rejects an engineering-memory confirmation whose payload and event timestamp disagree", () => {
    const fixture = createCompleteFixture();
    const tampered = copyAndTamper(fixture.databasePath, (database) => {
      const body = {
        ...withoutEventId(fixture.parent.memoryConfirmation),
        payload: {
          actor: "local-user",
          confirmedAt: createdAt,
          memory: {
            domain: "engineering-integration",
            status: "design-approved",
            subject: "package manager",
            decision: "Use npm",
          },
        },
      } as const;
      database
        .prepare("UPDATE run_events SET canonical_body = ? WHERE event_id = ?")
        .run(canonicalJson(body), fixture.parent.memoryConfirmation.eventId);
    });
    expect(issueCodes(tampered)).toContain("ENGINEERING_MEMORY_INVALID");
  });

  it("does not excuse a corrupt incoming amendment at a subtree boundary", () => {
    const fixture = createCompleteFixture();
    const rowTampered = copyAndTamper(fixture.databasePath, (database) => {
      database
        .prepare("UPDATE run_amendments SET parent_run_id = ? WHERE amendment_id = ?")
        .run(fixture.child.run.runId, fixture.child.amendment.amendmentId);
    });
    const rowIssues = issueCodes(rowTampered, fixture.child.run.runId);
    expect(rowIssues).toContain("AMENDMENT_ROW_MISMATCH");
    expect(rowIssues).toContain("AMENDMENT_MISSING");

    const hashTampered = copyAndTamper(fixture.databasePath, (database) => {
      const { amendmentId: ignored, ...body } = fixture.child.amendment;
      void ignored;
      database
        .prepare("UPDATE run_amendments SET canonical_body = ? WHERE amendment_id = ?")
        .run(canonicalJson({ ...body, reason: "tampered" }), fixture.child.amendment.amendmentId);
    });
    const hashIssues = issueCodes(hashTampered, fixture.child.run.runId);
    expect(hashIssues).toContain("AMENDMENT_HASH_MISMATCH");
    expect(hashIssues).toContain("AMENDMENT_MISSING");
  });

  it("checks incoming amendment targets inside the child subtree", () => {
    const fixture = createCompleteFixture();
    const tampered = copyAndTamper(fixture.databasePath, (database) => {
      const { amendmentId: ignored, ...body } = fixture.child.amendment;
      void ignored;
      const change = body.changedRefs[0];
      if (change === undefined) throw new Error("Expected one changed ref.");
      const changed = { ...body, changedRefs: [{ ...change, to: change.from }] };
      database
        .prepare("UPDATE run_amendments SET amendment_id = ?, canonical_body = ? WHERE amendment_id = ?")
        .run(amendmentId(changed), canonicalJson(changed), fixture.child.amendment.amendmentId);
    });
    expect(issueCodes(tampered, fixture.child.run.runId)).toContain("CHANGED_REF_CHILD_MISSING");
  });

  it("rejects self-consistent child source drift from both lineage and incoming-subtree audit roots", () => {
    for (const root of [parentRunId, "child"] as const) {
      const fixture = createCompleteFixture();
      const tampered = copyAndTamper(fixture.databasePath, (database) => {
        const { manifestId: ignored, ...body } = fixture.child.manifest;
        void ignored;
        rewriteChildManifest(database, fixture, { ...body, sourceCommitOid: "b".repeat(40) });
      });
      expect(issueCodes(tampered, root === "child" ? fixture.child.run.runId : root)).toContain(
        "MANIFEST_DELTA_MISMATCH",
      );
    }
  });

  it("rejects a self-consistent child version change omitted from changedRefs", () => {
    const fixture = createCompleteFixture();
    const tampered = copyAndTamper(fixture.databasePath, (database) => {
      const envelope = {
        kind: "project-config",
        schemaVersion: 1,
        body: { domain: "project-config", revision: 1, settings: { name: "project-v3" } },
      } as const;
      const versionId = contentId(envelope);
      database
        .prepare(
          `INSERT INTO versions(version_id, kind, schema_version, canonical_body, created_at)
           VALUES (?, ?, ?, ?, ?)`,
        )
        .run(versionId, envelope.kind, envelope.schemaVersion, canonicalJson(envelope.body), confirmedAt);
      const { manifestId: ignored, ...body } = fixture.child.manifest;
      void ignored;
      rewriteChildManifest(database, fixture, {
        ...body,
        projectConfig: { kind: "project-config", id: versionId },
      });
    });
    expect(issueCodes(tampered)).toContain("MANIFEST_DELTA_MISMATCH");
  });

  it("rejects self-consistent no-op, duplicate, and wrong-kind changedRefs", () => {
    const cases = [
      (fixture: ReturnType<typeof createCompleteFixture>) => [{
        from: fixture.parent.manifest.workflow,
        to: fixture.parent.manifest.workflow,
      }],
      (fixture: ReturnType<typeof createCompleteFixture>) => {
        const change = fixture.child.amendment.changedRefs[0];
        if (change === undefined) throw new Error("Expected one changed ref.");
        return [change, change];
      },
      (fixture: ReturnType<typeof createCompleteFixture>) => [{
        from: fixture.parent.manifest.projectConfig,
        to: fixture.child.manifest.workflow,
      }],
    ] as const;
    for (const changedRefs of cases) {
      const fixture = createCompleteFixture();
      const tampered = copyAndTamper(fixture.databasePath, (database) => {
        const { amendmentId: ignored, ...body } = fixture.child.amendment;
        void ignored;
        rewriteAmendment(database, fixture, { ...body, changedRefs: changedRefs(fixture) });
      });
      expect(issueCodes(tampered)).toContain("MANIFEST_DELTA_MISMATCH");
    }
  });

  it("reports a stable code for a tampered version body", () => {
    const fixture = createCompleteFixture();
    const tampered = copyAndTamper(fixture.databasePath, (database) => {
      database
        .prepare("UPDATE versions SET canonical_body = ? WHERE version_id = ?")
        .run(
          canonicalJson({ domain: "project-config", revision: 1, settings: { name: "tampered" } }),
          fixture.parent.replacement.id,
        );
    });
    expect(issueCodes(tampered)).toContain("VERSION_HASH_MISMATCH");
  });

  it("reports a stable code for an event rebound to another manifest", () => {
    const fixture = createCompleteFixture();
    const tampered = copyAndTamper(fixture.databasePath, (database) => {
      const body = { ...withoutEventId(fixture.childEvent), manifestId: fixture.parent.manifest.manifestId };
      database
        .prepare("UPDATE run_events SET manifest_id = ?, canonical_body = ? WHERE event_id = ?")
        .run(fixture.parent.manifest.manifestId, canonicalJson(body), fixture.childEvent.eventId);
    });
    expect(issueCodes(tampered)).toContain("EVENT_MANIFEST_MISMATCH");
  });

  it("reports a stable code for a tampered amendment parent", () => {
    const fixture = createCompleteFixture();
    const tampered = copyAndTamper(fixture.databasePath, (database) => {
      const { amendmentId: ignored, ...body } = fixture.child.amendment;
      void ignored;
      const changed = { ...body, parentRunId: fixture.child.run.runId };
      database
        .prepare("UPDATE run_amendments SET parent_run_id = ?, canonical_body = ? WHERE amendment_id = ?")
        .run(fixture.child.run.runId, canonicalJson(changed), fixture.child.amendment.amendmentId);
    });
    expect(issueCodes(tampered)).toContain("AMENDMENT_PARENT_MISMATCH");
  });

  it("requires every descendant child edge to have one amendment", () => {
    const fixture = createCompleteFixture();
    const tampered = copyAndTamper(fixture.databasePath, (database) => {
      database.prepare("DELETE FROM run_amendments WHERE amendment_id = ?").run(fixture.child.amendment.amendmentId);
    });
    expect(issueCodes(tampered)).toContain("AMENDMENT_MISSING");
  });

  it("does not count a hash-invalid amendment as a matching child edge", () => {
    const fixture = createCompleteFixture();
    const tampered = copyAndTamper(fixture.databasePath, (database) => {
      const { amendmentId: ignored, ...body } = fixture.child.amendment;
      void ignored;
      database
        .prepare("UPDATE run_amendments SET canonical_body = ? WHERE amendment_id = ?")
        .run(canonicalJson({ ...body, reason: "tampered" }), fixture.child.amendment.amendmentId);
    });
    expect(issueCodes(tampered)).toContain("AMENDMENT_MISSING");
  });

  it("audits an event whose row endpoint is moved to another root", () => {
    const fixture = createCompleteFixture();
    const tampered = copyAndTamper(fixture.databasePath, (database) => {
      insertOtherRoot(database, fixture.parent.manifest.manifestId);
      database.prepare("UPDATE run_events SET run_id = ? WHERE event_id = ?").run(otherRootRunId, fixture.childEvent.eventId);
    });
    expect(issueCodes(tampered)).toContain("EVENT_ROW_MISMATCH");
  });

  it("audits an amendment whose row endpoints are moved to another root", () => {
    const fixture = createCompleteFixture();
    const tampered = copyAndTamper(fixture.databasePath, (database) => {
      insertOtherRoot(database, fixture.parent.manifest.manifestId);
      database
        .prepare("UPDATE run_amendments SET parent_run_id = ?, child_run_id = ? WHERE amendment_id = ?")
        .run(otherRootRunId, otherRootRunId, fixture.child.amendment.amendmentId);
    });
    expect(issueCodes(tampered)).toContain("AMENDMENT_ROW_MISMATCH");
  });

  it("binds child run time to its amendment and manifest", () => {
    const fixture = createCompleteFixture();
    const tampered = copyAndTamper(fixture.databasePath, (database) => {
      database
        .prepare("UPDATE runs SET created_at = ? WHERE run_id = ?")
        .run("2026-08-06T00:02:00.000Z", fixture.child.run.runId);
    });
    expect(issueCodes(tampered)).toContain("RUN_TIMESTAMP_MISMATCH");
  });

  it("rejects self-consistent child confirmation equal to its parent and checkpoint from both audit roots", () => {
    const fixture = createCompleteFixture();
    const tampered = copyAndTamper(fixture.databasePath, (database) => {
      const { manifestId: ignored, ...body } = fixture.child.manifest;
      void ignored;
      rewriteChildManifest(database, fixture, { ...body, createdAt });
    });
    expect(issueCodes(tampered)).toContain("RUN_TIMESTAMP_MISMATCH");
    expect(issueCodes(tampered, fixture.child.run.runId)).toContain("RUN_TIMESTAMP_MISMATCH");
  });

  it("rejects a self-consistent checkpoint later than child confirmation from both audit roots", () => {
    const fixture = createCompleteFixture();
    const checkpointAt = "2026-08-06T00:02:00.000Z";
    const tampered = copyAndTamper(fixture.databasePath, (database) => {
      const body = { ...withoutEventId(fixture.parent.checkpoint), createdAt: checkpointAt };
      database
        .prepare(
          "UPDATE run_events SET event_id = ?, canonical_body = ?, created_at = ? WHERE event_id = ?",
        )
        .run(eventId(body), canonicalJson(body), checkpointAt, fixture.parent.checkpoint.eventId);
    });
    expect(issueCodes(tampered)).toContain("RUN_TIMESTAMP_MISMATCH");
    expect(issueCodes(tampered, fixture.child.run.runId)).toContain("RUN_TIMESTAMP_MISMATCH");
  });

  it("strictly decodes the persisted version timestamp", () => {
    const fixture = createCompleteFixture();
    const tampered = copyAndTamper(fixture.databasePath, (database) => {
      database.prepare("UPDATE versions SET created_at = ? WHERE version_id = ?").run("invalid", fixture.parent.replacement.id);
    });
    expect(issueCodes(tampered)).toContain("AUDIT_DATA_INVALID");
  });

  it("keeps a graph invalid when issue reporting reaches its cap", () => {
    const fixture = createCompleteFixture();
    const tampered = copyAndTamper(fixture.databasePath, (database) => {
      for (let index = 1; index <= 101; index += 1) {
        database
          .prepare(
            `INSERT INTO run_events(event_id, run_id, manifest_id, sequence, canonical_body, created_at)
             VALUES (?, ?, ?, ?, ?, ?)`,
          )
          .run(
            `sha256:${index.toString(16).padStart(64, "0")}`,
            parentRunId,
            fixture.parent.manifest.manifestId,
            100 + index,
            "{}",
            createdAt,
          );
      }
    });
    const audit = auditRunGraph(tampered, parentRunId);
    expect(audit.valid).toBe(false);
    expect(audit.issues).toHaveLength(100);
  });

  it("detects cycles in descendant run edges", () => {
    const fixture = createCompleteFixture();
    const tampered = copyAndTamper(fixture.databasePath, (database) => {
      database.prepare("UPDATE runs SET parent_run_id = ? WHERE run_id = ?").run(fixture.child.run.runId, parentRunId);
    });
    expect(issueCodes(tampered)).toContain("RUN_GRAPH_CYCLE");
  });

  it("verifies every manifest content hash", () => {
    const fixture = createCompleteFixture();
    const tampered = copyAndTamper(fixture.databasePath, (database) => {
      const { manifestId: ignored, ...body } = fixture.child.manifest;
      void ignored;
      database
        .prepare("UPDATE manifests SET canonical_body = ? WHERE manifest_id = ?")
        .run(canonicalJson({ ...body, sourceCommitOid: "b".repeat(40) }), fixture.child.manifest.manifestId);
    });
    expect(issueCodes(tampered)).toContain("MANIFEST_HASH_MISMATCH");
  });

  it("verifies changed refs occur in their respective manifests", () => {
    const fixture = createCompleteFixture();
    const tampered = copyAndTamper(fixture.databasePath, (database) => {
      const { amendmentId: ignored, ...body } = fixture.child.amendment;
      void ignored;
      const firstChange = body.changedRefs[0];
      if (firstChange === undefined) throw new Error("Expected one changed ref.");
      database
        .prepare("UPDATE run_amendments SET canonical_body = ? WHERE amendment_id = ?")
        .run(canonicalJson({ ...body, changedRefs: [{ ...firstChange, from: firstChange.to }] }), fixture.child.amendment.amendmentId);
    });
    expect(issueCodes(tampered)).toContain("CHANGED_REF_PARENT_MISSING");
  });

  it("requires an amendment checkpoint to belong to its parent", () => {
    const fixture = createCompleteFixture();
    const tampered = copyAndTamper(fixture.databasePath, (database) => {
      const { amendmentId: ignored, ...body } = fixture.child.amendment;
      void ignored;
      database
        .prepare("UPDATE run_amendments SET canonical_body = ? WHERE amendment_id = ?")
        .run(canonicalJson({ ...body, checkpointId: "child-checkpoint" }), fixture.child.amendment.amendmentId);
    });
    expect(issueCodes(tampered)).toContain("CHECKPOINT_NOT_OWNED");
  });

  it("rejects a legal checkpoint plus a malformed same-ID checkpoint from both audit roots", () => {
    const fixture = createCompleteFixture();
    const store = new LineageStore(fixture.databasePath);
    try {
      store.appendEvent({
        runId: parentRunId,
        manifestId: fixture.parent.manifest.manifestId,
        sequence: 3,
        type: "checkpoint",
        createdAt,
        payload: { checkpointId: "checkpoint-1" },
      });
    } finally {
      store.close();
    }

    for (const rootRunId of [parentRunId, fixture.child.run.runId]) {
      expect(issueCodes(fixture.databasePath, rootRunId)).toContain("CHECKPOINT_NOT_OWNED");
    }
  });

  it("rejects a lone malformed same-ID checkpoint from both audit roots", () => {
    const fixture = createCompleteFixture();
    const tampered = copyAndTamper(fixture.databasePath, (database) => {
      const body = {
        ...withoutEventId(fixture.parent.checkpoint),
        payload: { checkpointId: "checkpoint-1", unresolvedSideEffect: false, unexpectedSafety: false },
      };
      database
        .prepare("UPDATE run_events SET event_id = ?, canonical_body = ? WHERE event_id = ?")
        .run(eventId(body), canonicalJson(body), fixture.parent.checkpoint.eventId);
    });

    for (const rootRunId of [parentRunId, fixture.child.run.runId]) {
      expect(issueCodes(tampered, rootRunId)).toContain("CHECKPOINT_NOT_OWNED");
    }
  });

  it("ignores a malformed checkpoint event without a checkpoint ID from both audit roots", () => {
    const fixture = createCompleteFixture();
    const store = new LineageStore(fixture.databasePath);
    try {
      store.appendEvent({
        runId: parentRunId,
        manifestId: fixture.parent.manifest.manifestId,
        sequence: 3,
        type: "checkpoint",
        createdAt,
        payload: { unresolvedSideEffect: false },
      });
    } finally {
      store.close();
    }

    for (const rootRunId of [parentRunId, fixture.child.run.runId]) {
      expect(auditRunGraph(fixture.databasePath, rootRunId)).toEqual({ rootRunId, valid: true, issues: [] });
    }
  });

  it("rejects a checkpoint whose side effect became unsafe", () => {
    const fixture = createCompleteFixture();
    const tampered = copyAndTamper(fixture.databasePath, (database) => {
      const body = {
        ...withoutEventId(fixture.parent.checkpoint),
        payload: { checkpointId: "checkpoint-1", unresolvedSideEffect: true },
      };
      database
        .prepare("UPDATE run_events SET canonical_body = ? WHERE event_id = ?")
        .run(canonicalJson(body), fixture.parent.checkpoint.eventId);
    });
    expect(issueCodes(tampered)).toContain("CHECKPOINT_UNSAFE");
  });
});
