import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { manifestId, readManifest } from "./content-id.js";
import { RunService, type CreateChildRunInput, type VersionRefReplacement } from "./run-service.js";
import { LineageStore } from "./store.js";
import { VersionService } from "./version-service.js";

const createdAt = "2026-08-06T00:00:00.000Z";
const confirmedAt = "2026-08-06T00:01:00.000Z";
const bootstrapCreatedAt = "2026-08-05T23:59:58.000Z";
const memoryConfirmedAt = "2026-08-05T23:59:59.000Z";
const bootstrapRunId = "00000000-0000-4000-8000-000000000009";
const parentRunId = "00000000-0000-4000-8000-000000000001";
const secondParentRunId = "00000000-0000-4000-8000-000000000099";
const createdDirectories: string[] = [];
const openStores: LineageStore[] = [];

function createStore(): LineageStore {
  const directory = mkdtempSync(join(tmpdir(), "sssf-stage0-p4-run-service-"));
  createdDirectories.push(directory);
  const store = new LineageStore(join(directory, "lineage.sqlite"));
  openStores.push(store);
  return store;
}

function createParent(store: LineageStore) {
  const baseVersions = {
    projectConfig: store.appendVersion({ kind: "project-config", schemaVersion: 1, body: { name: "project-v1" } }),
    executionContract: store.appendVersion({
      kind: "execution-contract",
      schemaVersion: 1,
      body: { command: "pnpm check" },
    }),
    workflow: store.appendVersion({ kind: "workflow", schemaVersion: 1, body: { steps: ["test"] } }),
    autonomyPolicy: store.appendVersion({ kind: "autonomy-policy", schemaVersion: 1, body: { level: "ask" } }),
    qualityPolicy: store.appendVersion({ kind: "quality-policy", schemaVersion: 1, body: { required: ["check"] } }),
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
  const run = store.createRun({
    runId: parentRunId,
    projectId: "project",
    manifestId: manifest.manifestId,
    parentRunId: null,
    createdAt,
  });
  return { manifest, run, versions };
}

function appendCheckpoint(
  store: LineageStore,
  runId: string,
  manifestId: string,
  checkpointId: string,
  unresolvedSideEffect = false,
  sequence = 1,
  timestamp = createdAt,
) {
  return store.appendEvent({
    runId,
    manifestId,
    sequence,
    type: "checkpoint",
    createdAt: timestamp,
    payload: { checkpointId, unresolvedSideEffect },
  });
}

function childInput(
  replacements: readonly VersionRefReplacement[],
  overrides: Partial<CreateChildRunInput> = {},
): CreateChildRunInput {
  return {
    idempotencyKey: "apply-config-and-contract",
    parentRunId,
    checkpointId: "checkpoint-1",
    replacements,
    reason: "Apply the confirmed live edits",
    confirmation: { actor: "local-user", confirmedAt },
    ...overrides,
  };
}

function createCheckpointApplicationFixture() {
  const store = createStore();
  const { manifest, versions } = createParent(store);
  const replacementVersion = store.appendVersion({
    kind: "project-config",
    schemaVersion: 1,
    body: { domain: "project-config", revision: 1, settings: { name: "project-v2" } },
  });
  const replacement = {
    from: { kind: "project-config", id: versions.projectConfig.id },
    to: { kind: "project-config", id: replacementVersion.id },
  } as const;
  return { store, manifest, replacement, service: new RunService(store) };
}

afterEach(() => {
  for (const store of openStores.splice(0)) store.close();
  for (const directory of createdDirectories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

describe("live edits and explicit child runs", () => {
  it("publishes current versions without changing the active run or its event inputs", () => {
    const store = createStore();
    const { manifest, versions } = createParent(store);
    const versionService = new VersionService(store);
    store.appendEvent({
      runId: parentRunId,
      manifestId: manifest.manifestId,
      sequence: 1,
      type: "work-started",
      createdAt,
      payload: {},
    });

    const projectConfigV2 = versionService.publishDraft({
      kind: "project-config",
      schemaVersion: 1,
      body: { domain: "project-config", revision: 1, settings: { name: "project-v2" } },
    });
    const executionContractV2 = versionService.publishDraft({
      kind: "execution-contract",
      schemaVersion: 1,
      body: { domain: "execution-contract", revision: 1, command: "pnpm test" },
    });
    store.appendEvent({
      runId: parentRunId,
      manifestId: manifest.manifestId,
      sequence: 2,
      type: "work-continued",
      createdAt: confirmedAt,
      payload: {},
    });

    const graph = store.getRunGraph(parentRunId);
    expect(versionService.current("project-config")).toEqual({ kind: "project-config", id: projectConfigV2.id });
    expect(versionService.current("execution-contract")).toEqual({
      kind: "execution-contract",
      id: executionContractV2.id,
    });
    expect(graph.runs).toEqual([expect.objectContaining({ runId: parentRunId, manifestId: manifest.manifestId })]);
    expect(graph.amendments).toEqual([]);
    expect(graph.events.map(({ manifestId }) => manifestId)).toEqual([manifest.manifestId, manifest.manifestId]);
    expect(store.getManifest(manifest.manifestId)).toMatchObject({
      projectConfig: { id: versions.projectConfig.id },
      executionContract: { id: versions.executionContract.id },
    });
  });

  it("creates a confirmed child with only the requested refs replaced", () => {
    const store = createStore();
    const { manifest, versions } = createParent(store);
    const versionService = new VersionService(store);
    const runService = new RunService(store);
    appendCheckpoint(store, parentRunId, manifest.manifestId, "checkpoint-1");
    const projectConfigV2 = versionService.publishDraft({
      kind: "project-config",
      schemaVersion: 1,
      body: { domain: "project-config", revision: 1, settings: { name: "project-v2" } },
    });
    const executionContractV2 = versionService.publishDraft({
      kind: "execution-contract",
      schemaVersion: 1,
      body: { domain: "execution-contract", revision: 1, command: "pnpm test" },
    });
    const replacements = [
      {
        from: { kind: "project-config", id: versions.projectConfig.id },
        to: { kind: "project-config", id: projectConfigV2.id },
      },
      {
        from: { kind: "execution-contract", id: versions.executionContract.id },
        to: { kind: "execution-contract", id: executionContractV2.id },
      },
    ] as const;

    const child = runService.createChildRun(childInput(replacements));
    const graph = store.getRunGraph(parentRunId);

    expect(child.run).toMatchObject({ parentRunId, manifestId: child.manifest.manifestId });
    expect(child.run.runId).not.toBe(parentRunId);
    expect(child.amendment).toMatchObject({
      parentRunId,
      childRunId: child.run.runId,
      parentManifestId: manifest.manifestId,
      childManifestId: child.manifest.manifestId,
      checkpointId: "checkpoint-1",
      changedRefs: replacements,
    });
    expect(child.manifest).toEqual({
      ...manifest,
      manifestId: child.manifest.manifestId,
      projectConfig: replacements[0].to,
      executionContract: replacements[1].to,
      createdAt: confirmedAt,
    });
    expect(child.manifest.workflow).toEqual(manifest.workflow);
    expect(child.manifest.autonomyPolicy).toEqual(manifest.autonomyPolicy);
    expect(child.manifest.qualityPolicy).toEqual(manifest.qualityPolicy);
    expect(child.manifest.engineeringMemory).toEqual(manifest.engineeringMemory);
    expect(child.manifest.sourceCommitOid).toBe(manifest.sourceCommitOid);
    expect(graph.runs).toHaveLength(2);
    expect(graph.events).toEqual([expect.objectContaining({ runId: parentRunId, manifestId: manifest.manifestId })]);
  });

  it("requires a persisted parent checkpoint with no unresolved side effect", () => {
    const store = createStore();
    const { manifest, versions } = createParent(store);
    const replacementVersion = store.appendVersion({
      kind: "project-config",
      schemaVersion: 1,
      body: { domain: "project-config", revision: 1, settings: { name: "project-v2" } },
    });
    const replacement = {
      from: { kind: "project-config", id: versions.projectConfig.id },
      to: { kind: "project-config", id: replacementVersion.id },
    } as const;
    const service = new RunService(store);

    expect(() => service.createChildRun(childInput([replacement]))).toThrow(/checkpoint/i);
    appendCheckpoint(store, parentRunId, manifest.manifestId, "unsafe-checkpoint", true);
    expect(() =>
      service.createChildRun(
        childInput([replacement], { idempotencyKey: "unsafe", checkpointId: "unsafe-checkpoint" }),
      ),
    ).toThrow(/unresolved side effect/i);

    const { manifestId: ignoredManifestId, ...manifestBody } = manifest;
    void ignoredManifestId;
    const secondManifest = store.appendManifest({ ...manifestBody, createdAt: confirmedAt });
    store.createRun({
      runId: secondParentRunId,
      projectId: "project",
      manifestId: secondManifest.manifestId,
      parentRunId: null,
      createdAt: confirmedAt,
    });
    appendCheckpoint(store, secondParentRunId, secondManifest.manifestId, "other-run-checkpoint");
    expect(() =>
      service.createChildRun(
        childInput([replacement], { idempotencyKey: "wrong-parent", checkpointId: "other-run-checkpoint" }),
      ),
    ).toThrow(/checkpoint/i);
    expect(store.getRunGraph(parentRunId).runs).toHaveLength(1);
  });

  it("rejects a legal checkpoint when a malformed checkpoint claims the same ID", () => {
    const { store, manifest, replacement, service } = createCheckpointApplicationFixture();
    appendCheckpoint(store, parentRunId, manifest.manifestId, "checkpoint-1");
    store.appendEvent({
      runId: parentRunId,
      manifestId: manifest.manifestId,
      sequence: 2,
      type: "checkpoint",
      createdAt,
      payload: { checkpointId: "checkpoint-1" },
    });

    expect(() => service.createChildRun(childInput([replacement]))).toThrow(/checkpoint/i);
    expect(store.getRunGraph(parentRunId)).toMatchObject({ runs: [{ runId: parentRunId }], amendments: [] });
  });

  it("rejects a lone same-ID checkpoint with an extra safety field", () => {
    const { store, manifest, replacement, service } = createCheckpointApplicationFixture();
    store.appendEvent({
      runId: parentRunId,
      manifestId: manifest.manifestId,
      sequence: 1,
      type: "checkpoint",
      createdAt,
      payload: { checkpointId: "checkpoint-1", unresolvedSideEffect: false, unexpectedSafety: false },
    });

    expect(() => service.createChildRun(childInput([replacement]))).toThrow(/checkpoint/i);
    expect(store.getRunGraph(parentRunId)).toMatchObject({ runs: [{ runId: parentRunId }], amendments: [] });
  });

  it("ignores a malformed checkpoint event that has no checkpoint ID", () => {
    const { store, manifest, replacement, service } = createCheckpointApplicationFixture();
    appendCheckpoint(store, parentRunId, manifest.manifestId, "checkpoint-1");
    store.appendEvent({
      runId: parentRunId,
      manifestId: manifest.manifestId,
      sequence: 2,
      type: "checkpoint",
      createdAt,
      payload: { unresolvedSideEffect: false },
    });

    expect(service.createChildRun(childInput([replacement])).run.parentRunId).toBe(parentRunId);
  });

  it.each([
    {
      name: "equal to the parent",
      checkpointAt: "2026-08-05T23:59:59.000Z",
      confirmationAt: createdAt,
    },
    {
      name: "before the parent",
      checkpointAt: "2026-08-05T23:59:58.000Z",
      confirmationAt: "2026-08-05T23:59:59.000Z",
    },
    {
      name: "equal to the checkpoint",
      checkpointAt: confirmedAt,
      confirmationAt: confirmedAt,
    },
    {
      name: "before the checkpoint",
      checkpointAt: "2026-08-06T00:02:00.000Z",
      confirmationAt: confirmedAt,
    },
  ])("rejects child confirmation $name", ({ checkpointAt, confirmationAt }) => {
    const store = createStore();
    const { manifest, versions } = createParent(store);
    appendCheckpoint(store, parentRunId, manifest.manifestId, "checkpoint-1", false, 1, checkpointAt);
    const projectConfigV2 = store.appendVersion({
      kind: "project-config",
      schemaVersion: 1,
      body: { domain: "project-config", revision: 1, settings: { name: "project-v2" } },
    });

    expect(() => new RunService(store).createChildRun(childInput([
      {
        from: { kind: "project-config", id: versions.projectConfig.id },
        to: { kind: "project-config", id: projectConfigV2.id },
      },
    ], { confirmation: { actor: "local-user", confirmedAt: confirmationAt } }))).toThrow(/chronology|later|time/i);
    expect(store.getRunGraph(parentRunId)).toMatchObject({ runs: [{ runId: parentRunId }], amendments: [] });
  });

  it("accepts child confirmation strictly later than both parent and checkpoint", () => {
    const store = createStore();
    const { manifest, versions } = createParent(store);
    appendCheckpoint(store, parentRunId, manifest.manifestId, "checkpoint-1", false, 1, createdAt);
    const projectConfigV2 = store.appendVersion({
      kind: "project-config",
      schemaVersion: 1,
      body: { domain: "project-config", revision: 1, settings: { name: "project-v2" } },
    });

    expect(new RunService(store).createChildRun(childInput([
      {
        from: { kind: "project-config", id: versions.projectConfig.id },
        to: { kind: "project-config", id: projectConfigV2.id },
      },
    ]))).toMatchObject({ run: { parentRunId, createdAt: confirmedAt } });
  });

  it("requires structured, design-approved and durably confirmed engineering memory", () => {
    const store = createStore();
    const { manifest, versions } = createParent(store);
    const versionService = new VersionService(store);
    const runService = new RunService(store);

    expect(() =>
      versionService.publishDraft({ kind: "engineering-memory", schemaVersion: 1, body: { note: "Use pnpm" } }),
    ).toThrow(/engineering memory/i);
    expect(() =>
      versionService.publishDraft({
        kind: "engineering-memory",
        schemaVersion: 1,
        body: {
          domain: "engineering-integration",
          status: "design-approved",
          subject: "package manager",
          decision: "Use pnpm",
          confirmationEventId: `sha256:${"0".repeat(64)}`,
        },
      }),
    ).toThrow(/confirmation/i);

    const confirmation = store.appendEvent({
      runId: parentRunId,
      manifestId: manifest.manifestId,
      sequence: 1,
      type: "engineering-memory-confirmed",
      createdAt,
      payload: {
        actor: "local-user",
        confirmedAt: createdAt,
        memory: {
          domain: "engineering-integration",
          status: "design-approved",
          subject: "package manager",
          decision: "Use pnpm",
        },
      },
    });
    appendCheckpoint(store, parentRunId, manifest.manifestId, "checkpoint-1", false, 2);
    const confirmedMemory = versionService.publishDraft({
      kind: "engineering-memory",
      schemaVersion: 1,
      body: {
        domain: "engineering-integration",
        status: "design-approved",
        subject: "package manager",
        decision: "Use pnpm",
        confirmationEventId: confirmation.eventId,
      },
    });
    const result = runService.createChildRun(
      childInput([
        {
          from: { kind: "engineering-memory", id: versions.engineeringMemory.id },
          to: { kind: "engineering-memory", id: confirmedMemory.id },
        },
      ]),
    );
    expect(result.manifest.engineeringMemory).toEqual([
      { kind: "engineering-memory", id: confirmedMemory.id },
    ]);

    const unconfirmedMemory = store.appendVersion({
      kind: "engineering-memory",
      schemaVersion: 1,
      body: {
        domain: "engineering-integration",
        status: "design-approved",
        subject: "runtime",
        decision: "Trust mutable notes",
        confirmationEventId: `sha256:${"1".repeat(64)}`,
      },
    });
    expect(() =>
      runService.createChildRun(
        childInput(
          [
            {
              from: { kind: "engineering-memory", id: versions.engineeringMemory.id },
              to: { kind: "engineering-memory", id: unconfirmedMemory.id },
            },
          ],
          { idempotencyKey: "unconfirmed-memory" },
        ),
      ),
    ).toThrow(/confirmation/i);
  });

  it("is idempotent for equivalent requests and creates only explicitly requested siblings", () => {
    const store = createStore();
    const { manifest, versions } = createParent(store);
    appendCheckpoint(store, parentRunId, manifest.manifestId, "checkpoint-1");
    const projectConfigV2 = store.appendVersion({
      kind: "project-config",
      schemaVersion: 1,
      body: { domain: "project-config", revision: 1, settings: { name: "project-v2" } },
    });
    const replacement = {
      from: { kind: "project-config", id: versions.projectConfig.id },
      to: { kind: "project-config", id: projectConfigV2.id },
    } as const;
    const service = new RunService(store);
    const input = childInput([replacement]);

    const first = service.createChildRun(input);
    const retry = service.createChildRun(input);
    expect(retry).toEqual(first);
    expect(() => service.createChildRun({ ...input, reason: "Different request" })).toThrow(/idempotency/i);

    const qualityPolicy = { domain: "quality-policy", revision: 1, required: ["check", "test"] } as const;
    const qualityConfirmation = store.appendEvent({
      runId: parentRunId,
      manifestId: manifest.manifestId,
      sequence: 2,
      type: "quality-policy-confirmed",
      createdAt,
      payload: { actor: "local-user", confirmedAt: createdAt, policy: qualityPolicy },
    });
    const qualityPolicyV2 = store.appendVersion({
      kind: "quality-policy",
      schemaVersion: 1,
      body: { ...qualityPolicy, confirmationEventId: qualityConfirmation.eventId },
    });
    const sibling = service.createChildRun(
      childInput(
        [
          {
            from: { kind: "quality-policy", id: versions.qualityPolicy.id },
            to: { kind: "quality-policy", id: qualityPolicyV2.id },
          },
        ],
        { idempotencyKey: "apply-quality-policy", reason: "Apply quality policy" },
      ),
    );
    expect(sibling.run.parentRunId).toBe(parentRunId);
    expect(sibling.run.runId).not.toBe(first.run.runId);
    expect(store.getRunGraph(parentRunId).runs).toHaveLength(3);
  });
});

const malformedDrafts = [
  { kind: "project-config", body: { domain: "generic-note" } },
  { kind: "execution-contract", body: { domain: "generic-note" } },
  { kind: "workflow", body: { domain: "generic-note" } },
  { kind: "autonomy-policy", body: { domain: "generic-note" } },
  { kind: "quality-policy", body: { domain: "generic-note" } },
] as const;

describe("version domain boundaries", () => {
  it.each(malformedDrafts)("rejects a malformed $kind draft", ({ kind, body }) => {
    const store = createStore();
    const service = new VersionService(store);

    expect(() => service.publishDraft({ kind, schemaVersion: 1, body })).toThrow(/domain|kind|confirmation/i);
  });

  it("rejects a malformed replacement target inserted through the low-level store", () => {
    const store = createStore();
    const { manifest, versions } = createParent(store);
    appendCheckpoint(store, parentRunId, manifest.manifestId, "checkpoint-1");
    const malformedTarget = store.appendVersion({
      kind: "project-config",
      schemaVersion: 1,
      body: { domain: "workflow", revision: 1, steps: ["not a project config"] },
    });

    expect(() =>
      new RunService(store).createChildRun(
        childInput(
          [
            {
              from: { kind: "project-config", id: versions.projectConfig.id },
              to: { kind: "project-config", id: malformedTarget.id },
            },
          ],
          { idempotencyKey: "malformed-target" },
        ),
      ),
    ).toThrow(/project-config|domain/i);
    expect(store.getRunGraph(parentRunId)).toMatchObject({ runs: [{ runId: parentRunId }], amendments: [] });
  });

  it("rejects late and cross-run quality-policy confirmations at application", () => {
    const store = createStore();
    const { manifest, versions } = createParent(store);
    appendCheckpoint(store, parentRunId, manifest.manifestId, "checkpoint-1");
    const { manifestId: ignoredManifestId, ...manifestBody } = manifest;
    void ignoredManifestId;
    const otherManifest = store.appendManifest({ ...manifestBody, createdAt: confirmedAt });
    store.createRun({
      runId: secondParentRunId,
      projectId: "project",
      manifestId: otherManifest.manifestId,
      parentRunId: null,
      createdAt: confirmedAt,
    });
    const policy = { domain: "quality-policy", revision: 1, required: ["check", "test"] } as const;
    const late = store.appendEvent({
      runId: parentRunId,
      manifestId: manifest.manifestId,
      sequence: 2,
      type: "quality-policy-confirmed",
      createdAt: confirmedAt,
      payload: { actor: "local-user", confirmedAt, policy },
    });
    const crossRun = store.appendEvent({
      runId: secondParentRunId,
      manifestId: otherManifest.manifestId,
      sequence: 1,
      type: "quality-policy-confirmed",
      createdAt,
      payload: { actor: "local-user", confirmedAt: createdAt, policy },
    });
    const service = new VersionService(store);
    const runService = new RunService(store);
    for (const [name, confirmationEventId, error] of [
      ["late", late.eventId, /before application/i],
      ["cross-run", crossRun.eventId, /parent run/i],
    ] as const) {
      const target = service.publishDraft({
        kind: "quality-policy",
        schemaVersion: 1,
        body: { ...policy, confirmationEventId },
      });
      expect(() => runService.createChildRun(childInput([
        {
          from: { kind: "quality-policy", id: versions.qualityPolicy.id },
          to: { kind: "quality-policy", id: target.id },
        },
      ], { idempotencyKey: `quality-${name}` }))).toThrow(error);
    }
    expect(store.getRunGraph(parentRunId)).toMatchObject({ runs: [{ runId: parentRunId }], amendments: [] });
  });

  it("rejects late and cross-run engineering-memory confirmations at application", () => {
    const store = createStore();
    const { manifest, versions } = createParent(store);
    appendCheckpoint(store, parentRunId, manifest.manifestId, "checkpoint-1");
    const { manifestId: ignoredManifestId, ...manifestBody } = manifest;
    void ignoredManifestId;
    const otherManifest = store.appendManifest({ ...manifestBody, createdAt: confirmedAt });
    store.createRun({
      runId: secondParentRunId,
      projectId: "project",
      manifestId: otherManifest.manifestId,
      parentRunId: null,
      createdAt: confirmedAt,
    });
    const memory = {
      domain: "engineering-integration",
      status: "design-approved",
      subject: "package manager",
      decision: "Use pnpm",
    } as const;
    const late = store.appendEvent({
      runId: parentRunId,
      manifestId: manifest.manifestId,
      sequence: 2,
      type: "engineering-memory-confirmed",
      createdAt: confirmedAt,
      payload: { actor: "local-user", confirmedAt, memory },
    });
    const crossRun = store.appendEvent({
      runId: secondParentRunId,
      manifestId: otherManifest.manifestId,
      sequence: 1,
      type: "engineering-memory-confirmed",
      createdAt,
      payload: { actor: "local-user", confirmedAt: createdAt, memory },
    });
    const service = new VersionService(store);
    const runService = new RunService(store);
    for (const [name, confirmationEventId, error] of [
      ["late", late.eventId, /before application/i],
      ["cross-run", crossRun.eventId, /parent run/i],
    ] as const) {
      const target = service.publishDraft({
        kind: "engineering-memory",
        schemaVersion: 1,
        body: { ...memory, confirmationEventId },
      });
      expect(() => runService.createChildRun(childInput([
        {
          from: { kind: "engineering-memory", id: versions.engineeringMemory.id },
          to: { kind: "engineering-memory", id: target.id },
        },
      ], { idempotencyKey: `memory-${name}` }))).toThrow(error);
    }
    expect(store.getRunGraph(parentRunId)).toMatchObject({ runs: [{ runId: parentRunId }], amendments: [] });
  });

  it("rejects invalid replacements without creating a run or amendment", () => {
    const store = createStore();
    const { manifest, versions } = createParent(store);
    appendCheckpoint(store, parentRunId, manifest.manifestId, "checkpoint-1");
    const projectConfigV2 = store.appendVersion({
      kind: "project-config",
      schemaVersion: 1,
      body: { domain: "project-config", revision: 1, settings: { name: "project-v2" } },
    });
    const projectConfigV3 = store.appendVersion({
      kind: "project-config",
      schemaVersion: 1,
      body: { domain: "project-config", revision: 1, settings: { name: "project-v3" } },
    });
    const service = new RunService(store);
    const cases: readonly { readonly name: string; readonly replacements: readonly VersionRefReplacement[] }[] = [
      {
        name: "wrong from",
        replacements: [
          {
            from: { kind: "project-config", id: projectConfigV2.id },
            to: { kind: "project-config", id: projectConfigV3.id },
          },
        ],
      },
      {
        name: "no-op",
        replacements: [
          {
            from: { kind: "project-config", id: versions.projectConfig.id },
            to: { kind: "project-config", id: versions.projectConfig.id },
          },
        ],
      },
      {
        name: "kind mismatch",
        replacements: [
          {
            from: { kind: "project-config", id: versions.projectConfig.id },
            to: { kind: "workflow", id: versions.workflow.id },
          },
        ],
      },
      {
        name: "duplicate slot",
        replacements: [
          {
            from: { kind: "project-config", id: versions.projectConfig.id },
            to: { kind: "project-config", id: projectConfigV2.id },
          },
          {
            from: { kind: "project-config", id: versions.projectConfig.id },
            to: { kind: "project-config", id: projectConfigV3.id },
          },
        ],
      },
    ];

    for (const invalid of cases) {
      expect(() =>
        service.createChildRun(
          childInput(invalid.replacements, { idempotencyKey: `invalid-${invalid.name}` }),
        ),
      ).toThrow();
      expect(store.getRunGraph(parentRunId)).toMatchObject({ runs: [{ runId: parentRunId }], amendments: [] });
    }
  });

  it("rolls back a fresh manifest when child validation fails", () => {
    const store = createStore();
    const { manifest, versions } = createParent(store);
    const { manifestId: ignoredManifestId, ...parentBody } = manifest;
    void ignoredManifestId;
    const freshBody = { ...parentBody, createdAt: confirmedAt };
    const freshManifest = readManifest({ manifestId: manifestId(freshBody), ...freshBody });
    const childRunId = "00000000-0000-4000-8000-000000000002";

    expect(() =>
      store.createChildRun({
        manifest: freshManifest,
        run: {
          runId: childRunId,
          projectId: "project",
          manifestId: freshManifest.manifestId,
          parentRunId,
          createdAt: confirmedAt,
        },
        amendment: {
          idempotencyKey: "rollback-fresh-manifest",
          parentRunId,
          childRunId: "00000000-0000-4000-8000-000000000003",
          parentManifestId: manifest.manifestId,
          childManifestId: freshManifest.manifestId,
          checkpointId: "checkpoint-1",
          changedRefs: [
            {
              from: { kind: "workflow", id: versions.workflow.id },
              to: { kind: "workflow", id: versions.workflow.id },
            },
          ],
          reason: "Force child validation failure",
          confirmedBy: "local-user",
          confirmedAt,
        },
      }),
    ).toThrow(/identity/i);
    expect(() => store.getManifest(freshManifest.manifestId)).toThrow(/missing manifest/i);
    expect(store.getRunGraph(parentRunId)).toMatchObject({ runs: [{ runId: parentRunId }], amendments: [] });
  });
});
