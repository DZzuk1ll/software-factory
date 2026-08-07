import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { manifestId, readManifest } from "./content-id.js";
import type { RunAmendmentBody, RunManifestBody } from "./schema.js";
import { LineageStore } from "./store.js";

const createdDirectories: string[] = [];
const createdAt = "2026-08-06T00:00:00.000Z";
const bootstrapCreatedAt = "2026-08-05T23:59:58.000Z";
const confirmationCreatedAt = "2026-08-05T23:59:59.000Z";
const bootstrapRunId = "00000000-0000-4000-8000-000000000009";
const parentRunId = "00000000-0000-4000-8000-000000000001";
const childRunId = "00000000-0000-4000-8000-000000000002";
const childCreatedAt = "2026-08-06T00:01:00.000Z";
const qualityConfirmedAt = "2026-08-06T00:00:30.000Z";
const memoryKnowledge = {
  domain: "engineering-integration",
  status: "design-approved",
  subject: "package manager",
  decision: "Use pnpm",
} as const;

function createDatabasePath(): string {
  const directory = mkdtempSync(join(tmpdir(), "sssf-stage0-p4-store-"));
  createdDirectories.push(directory);
  return join(directory, "lineage.sqlite");
}

function appendVersionSet(store: LineageStore) {
  const versions = {
    projectConfig: store.appendVersion({ kind: "project-config", schemaVersion: 1, body: { name: "project" } }),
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
    ...manifestBody(versions, [], bootstrapCreatedAt),
  });
  store.createRun({
    runId: bootstrapRunId,
    projectId: "project",
    manifestId: bootstrapManifest.manifestId,
    parentRunId: null,
    createdAt: bootstrapCreatedAt,
  });
  const confirmation = store.appendEvent({
    runId: bootstrapRunId,
    manifestId: bootstrapManifest.manifestId,
    sequence: 1,
    type: "engineering-memory-confirmed",
    createdAt: confirmationCreatedAt,
    payload: { actor: "local-user", confirmedAt: confirmationCreatedAt, memory: memoryKnowledge },
  });
  const engineeringMemory = store.appendVersion({
    kind: "engineering-memory",
    schemaVersion: 1,
    body: { ...memoryKnowledge, confirmationEventId: confirmation.eventId },
  });
  return { ...versions, engineeringMemory, bootstrapManifest, confirmation };
}

function manifestBody(
  versions: {
    readonly projectConfig: { readonly id: string };
    readonly executionContract: { readonly id: string };
    readonly workflow: { readonly id: string };
    readonly autonomyPolicy: { readonly id: string };
    readonly qualityPolicy: { readonly id: string };
  },
  engineeringMemory: readonly { readonly kind: "engineering-memory"; readonly id: string }[],
  timestamp = createdAt,
) {
  return {
    projectId: "project",
    sourceCommitOid: "a".repeat(40),
    projectConfig: { kind: "project-config", id: versions.projectConfig.id },
    executionContract: { kind: "execution-contract", id: versions.executionContract.id },
    workflow: { kind: "workflow", id: versions.workflow.id },
    autonomyPolicy: { kind: "autonomy-policy", id: versions.autonomyPolicy.id },
    qualityPolicy: { kind: "quality-policy", id: versions.qualityPolicy.id },
    engineeringMemory,
    createdAt: timestamp,
  } as const;
}

function appendManifest(store: LineageStore, versions: ReturnType<typeof appendVersionSet>, timestamp = createdAt) {
  return store.appendManifest(
    manifestBody(versions, [{ kind: "engineering-memory", id: versions.engineeringMemory.id }], timestamp),
  );
}

function appendWorkflowDelta(
  store: LineageStore,
  versions: ReturnType<typeof appendVersionSet>,
  timestamp = childCreatedAt,
) {
  const workflowV2 = store.appendVersion({
    kind: "workflow",
    schemaVersion: 1,
    body: { steps: ["test", "check"] },
  });
  const childManifest = store.appendManifest({
    ...manifestBody(versions, [{ kind: "engineering-memory", id: versions.engineeringMemory.id }], timestamp),
    workflow: { kind: "workflow", id: workflowV2.id },
  });
  return {
    childManifest,
    changedRefs: [
      {
        from: { kind: "workflow" as const, id: versions.workflow.id },
        to: { kind: "workflow" as const, id: workflowV2.id },
      },
    ],
  };
}

function createDeltaFixture() {
  const store = new LineageStore(createDatabasePath());
  const versions = appendVersionSet(store);
  const parentManifest = appendManifest(store, versions);
  store.createRun({
    runId: parentRunId,
    projectId: "project",
    manifestId: parentManifest.manifestId,
    parentRunId: null,
    createdAt,
  });
  const projectConfigV2 = store.appendVersion({
    kind: "project-config",
    schemaVersion: 1,
    body: { name: "project-v2" },
  });
  const workflowV2 = store.appendVersion({
    kind: "workflow",
    schemaVersion: 1,
    body: { steps: ["test", "check"] },
  });
  const memoryV2Knowledge = { ...memoryKnowledge, decision: "Use pnpm workspaces" } as const;
  const memoryV2ConfirmedAt = "2026-08-05T23:59:59.500Z";
  const memoryV2Confirmation = store.appendEvent({
    runId: bootstrapRunId,
    manifestId: versions.bootstrapManifest.manifestId,
    sequence: 2,
    type: "engineering-memory-confirmed",
    createdAt: memoryV2ConfirmedAt,
    payload: { actor: "local-user", confirmedAt: memoryV2ConfirmedAt, memory: memoryV2Knowledge },
  });
  const engineeringMemoryV2 = store.appendVersion({
    kind: "engineering-memory",
    schemaVersion: 1,
    body: { ...memoryV2Knowledge, confirmationEventId: memoryV2Confirmation.eventId },
  });
  return { store, versions, parentManifest, projectConfigV2, workflowV2, engineeringMemoryV2 };
}

function childBody(
  fixture: ReturnType<typeof createDeltaFixture>,
  overrides: Partial<RunManifestBody> = {},
): RunManifestBody {
  const { manifestId: ignored, ...parentBody } = fixture.parentManifest;
  void ignored;
  return { ...parentBody, createdAt: childCreatedAt, ...overrides };
}

function directChildInput(
  fixture: ReturnType<typeof createDeltaFixture>,
  body: RunManifestBody,
  changedRefs: RunAmendmentBody["changedRefs"],
) {
  const manifest = readManifest({ manifestId: manifestId(body), ...body });
  return {
    manifest,
    run: {
      runId: childRunId,
      projectId: "project",
      manifestId: manifest.manifestId,
      parentRunId,
      createdAt: childCreatedAt,
    },
    amendment: {
      idempotencyKey: "exact-delta",
      parentRunId,
      childRunId,
      parentManifestId: fixture.parentManifest.manifestId,
      childManifestId: manifest.manifestId,
      checkpointId: "checkpoint-1",
      changedRefs,
      reason: "Apply exact delta",
      confirmedBy: "local-user" as const,
      confirmedAt: childCreatedAt,
    },
  };
}

function expectAtomicDeltaRejection(
  fixture: ReturnType<typeof createDeltaFixture>,
  body: RunManifestBody,
  changedRefs: RunAmendmentBody["changedRefs"],
): void {
  const input = directChildInput(fixture, body, changedRefs);
  expect(() => fixture.store.createChildRun(input)).toThrow(/manifest|delta|change|reference|kind|source/i);
  expect(() => fixture.store.getManifest(input.manifest.manifestId)).toThrow(/missing manifest/i);
  expect(() => fixture.store.getRun(childRunId)).toThrow(/missing run/i);
  expect(fixture.store.getRunGraph(parentRunId).amendments).toEqual([]);
  fixture.store.close();
}

function qualityPolicyTarget(
  fixture: ReturnType<typeof createDeltaFixture>,
  variant: "schema-v2" | "generic" | "missing-confirmation" | "valid",
) {
  const policy = { domain: "quality-policy", revision: 1, required: ["check", "test"] } as const;
  const confirmation = fixture.store.appendEvent({
    runId: parentRunId,
    manifestId: fixture.parentManifest.manifestId,
    sequence: 1,
    type: "quality-policy-confirmed",
    createdAt: qualityConfirmedAt,
    payload: { actor: "local-user", confirmedAt: qualityConfirmedAt, policy },
  });
  return fixture.store.appendVersion({
    kind: "quality-policy",
    schemaVersion: variant === "schema-v2" ? 2 : 1,
    body: variant === "generic"
      ? { domain: "generic-note", text: "unconfirmed" }
      : {
          ...policy,
          confirmationEventId: variant === "missing-confirmation"
            ? `sha256:${"0".repeat(64)}`
            : confirmation.eventId,
        },
  });
}

afterEach(() => {
  for (const directory of createdDirectories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

describe("LineageStore", () => {
  it("creates test databases beneath the active TMPDIR", () => {
    const isolatedRoot = mkdtempSync(join(tmpdir(), "sssf-stage0-p4-tmpdir-"));
    const { TMPDIR: previousRoot } = process.env;
    Object.assign(process.env, { TMPDIR: isolatedRoot });
    try {
      const path = createDatabasePath();
      const store = new LineageStore(path);
      store.close();
      expect(path.startsWith(`${isolatedRoot}/`)).toBe(true);
    } finally {
      if (previousRoot === undefined) Reflect.deleteProperty(process.env, "TMPDIR");
      else Object.assign(process.env, { TMPDIR: previousRoot });
      rmSync(isolatedRoot, { recursive: true, force: true });
    }
  });

  it("returns the same content ID when identical version content is appended twice", () => {
    const store = new LineageStore(createDatabasePath());
    const envelope = { kind: "workflow", schemaVersion: 1, body: { enabled: true } } as const;

    expect(store.appendVersion(envelope).id).toBe(store.appendVersion(envelope).id);
    store.close();
  });

  it("rejects a claimed version ID that belongs to different content", () => {
    const store = new LineageStore(createDatabasePath());
    const first = store.appendVersion({ kind: "workflow", schemaVersion: 1, body: { enabled: true } });

    expect(() =>
      store.appendVersion({ id: first.id, kind: "workflow", schemaVersion: 1, body: { enabled: false } }),
    ).toThrow(/content ID/i);
    store.close();
  });

  it("rejects direct SQL mutations and identity replacements on every immutable table", () => {
    const path = createDatabasePath();
    const store = new LineageStore(path);
    const versions = appendVersionSet(store);
    const parentManifest = appendManifest(store, versions);
    const { childManifest, changedRefs } = appendWorkflowDelta(store, versions);
    store.createRun({
      runId: parentRunId,
      projectId: "project",
      manifestId: parentManifest.manifestId,
      parentRunId: null,
      createdAt,
    });
    store.appendEvent({
      runId: parentRunId,
      manifestId: parentManifest.manifestId,
      sequence: 1,
      type: "checkpoint",
      createdAt,
      payload: { checkpointId: "checkpoint-1" },
    });
    store.createChildRun({
      run: {
        runId: childRunId,
        projectId: "project",
        manifestId: childManifest.manifestId,
        parentRunId,
        createdAt: "2026-08-06T00:01:00.000Z",
      },
      amendment: {
        idempotencyKey: "amend-1",
        parentRunId,
        childRunId,
        parentManifestId: parentManifest.manifestId,
        childManifestId: childManifest.manifestId,
        checkpointId: "checkpoint-1",
        changedRefs,
        reason: "continue from checkpoint",
        confirmedBy: "local-user",
        confirmedAt: "2026-08-06T00:01:00.000Z",
      },
    });
    store.close();

    const database = new DatabaseSync(path);
    for (const table of ["versions", "manifests", "runs", "run_amendments", "run_events"]) {
      expect(() =>
        database.exec(`UPDATE ${table} SET created_at = created_at WHERE rowid = (SELECT rowid FROM ${table} LIMIT 1)`),
      ).toThrow(/immutable/i);
      expect(() => database.exec(`DELETE FROM ${table} WHERE rowid = (SELECT rowid FROM ${table} LIMIT 1)`)).toThrow(
        /immutable/i,
      );
    }
    const replacementStatements = [
      `INSERT OR REPLACE INTO versions
       SELECT version_id, kind, schema_version, '{}', created_at FROM versions LIMIT 1`,
      `INSERT OR REPLACE INTO manifests
       SELECT manifest_id, '{}', created_at FROM manifests LIMIT 1`,
      `INSERT OR REPLACE INTO runs
       SELECT run_id, project_id, manifest_id, parent_run_id, '2026-08-06T00:02:00.000Z' FROM runs LIMIT 1`,
      `INSERT OR REPLACE INTO run_amendments
       SELECT amendment_id, idempotency_key, parent_run_id, child_run_id, '{}', created_at
       FROM run_amendments LIMIT 1`,
      `INSERT OR REPLACE INTO run_amendments
       SELECT 'sha256:${"9".repeat(64)}', idempotency_key, parent_run_id, parent_run_id, canonical_body, created_at
       FROM run_amendments LIMIT 1`,
      `INSERT OR REPLACE INTO run_amendments
       SELECT 'sha256:${"8".repeat(64)}', 'different-key', parent_run_id, child_run_id, canonical_body, created_at
       FROM run_amendments LIMIT 1`,
      `INSERT OR REPLACE INTO run_events
       SELECT event_id, run_id, manifest_id, sequence, '{}', created_at FROM run_events LIMIT 1`,
      `INSERT OR REPLACE INTO run_events
       SELECT 'sha256:${"7".repeat(64)}', run_id, manifest_id, sequence, canonical_body, created_at
       FROM run_events LIMIT 1`,
    ];
    for (const statement of replacementStatements) {
      expect(() => database.exec(statement)).toThrow(/immutable/i);
    }
    database.close();
  });

  it("rejects manifests that reference missing or wrong-kind versions", () => {
    const store = new LineageStore(createDatabasePath());
    const versions = appendVersionSet(store);
    const valid = {
      projectId: "project",
      sourceCommitOid: "a".repeat(40),
      projectConfig: { kind: "project-config", id: versions.projectConfig.id },
      executionContract: { kind: "execution-contract", id: versions.executionContract.id },
      workflow: { kind: "workflow", id: versions.workflow.id },
      autonomyPolicy: { kind: "autonomy-policy", id: versions.autonomyPolicy.id },
      qualityPolicy: { kind: "quality-policy", id: versions.qualityPolicy.id },
      engineeringMemory: [{ kind: "engineering-memory", id: versions.engineeringMemory.id }],
      createdAt,
    } as const;

    expect(() =>
      store.appendManifest({ ...valid, workflow: { kind: "workflow", id: `sha256:${"0".repeat(64)}` } }),
    ).toThrow(/missing/i);
    expect(() =>
      store.appendManifest({
        ...valid,
        workflow: { kind: "project-config", id: versions.projectConfig.id },
      }),
    ).toThrow(/kind/i);
    store.close();
  });

  it("rejects generic engineering memory at the manifest storage boundary without persisting the manifest", () => {
    const store = new LineageStore(createDatabasePath());
    const versions = appendVersionSet(store);
    const generic = store.appendVersion({
      kind: "engineering-memory",
      schemaVersion: 1,
      body: { fact: "Use pnpm" },
    });
    const body = manifestBody(versions, [{ kind: "engineering-memory", id: generic.id }]);

    expect(() => store.appendManifest(body)).toThrow(/engineering memory/i);
    expect(() => store.getManifest(manifestId(body))).toThrow(/missing manifest/i);
    store.close();
  });

  it("rejects schema-V2 engineering memory at the manifest storage boundary without persisting the manifest", () => {
    const store = new LineageStore(createDatabasePath());
    const versions = appendVersionSet(store);
    const schemaV2 = store.appendVersion({
      kind: "engineering-memory",
      schemaVersion: 2,
      body: versions.engineeringMemory.body,
    });
    const body = manifestBody(versions, [{ kind: "engineering-memory", id: schemaV2.id }]);

    expect(() => store.appendManifest(body)).toThrow(/schema version/i);
    expect(() => store.getManifest(manifestId(body))).toThrow(/missing manifest/i);
    store.close();
  });

  it("rejects missing, wrong-type, and mismatched engineering-memory confirmations without persisting manifests", () => {
    const store = new LineageStore(createDatabasePath());
    const versions = appendVersionSet(store);
    const wrongType = store.appendEvent({
      runId: bootstrapRunId,
      manifestId: versions.bootstrapManifest.manifestId,
      sequence: 2,
      type: "work-started",
      createdAt,
      payload: { actor: "local-user", confirmedAt: createdAt, memory: memoryKnowledge },
    });
    const mismatched = store.appendEvent({
      runId: bootstrapRunId,
      manifestId: versions.bootstrapManifest.manifestId,
      sequence: 3,
      type: "engineering-memory-confirmed",
      createdAt,
      payload: {
        actor: "local-user",
        confirmedAt: confirmationCreatedAt,
        memory: { ...memoryKnowledge, decision: "Use npm" },
      },
    });
    const cases = [
      { name: "missing", confirmationEventId: `sha256:${"0".repeat(64)}` },
      { name: "wrong type", confirmationEventId: wrongType.eventId },
      { name: "mismatched payload and timestamp", confirmationEventId: mismatched.eventId },
    ] as const;

    for (const invalid of cases) {
      const memory = store.appendVersion({
        kind: "engineering-memory",
        schemaVersion: 1,
        body: { ...memoryKnowledge, confirmationEventId: invalid.confirmationEventId },
      });
      const body = manifestBody(versions, [{ kind: "engineering-memory", id: memory.id }]);
      expect(() => store.appendManifest(body), invalid.name).toThrow(/confirmation/i);
      expect(() => store.getManifest(manifestId(body)), invalid.name).toThrow(/missing manifest/i);
    }
    store.close();
  });

  it("rejects a confirmation event whose persisted row is rebound from its run manifest", () => {
    const path = createDatabasePath();
    const store = new LineageStore(path);
    const versions = appendVersionSet(store);
    const body = manifestBody(versions, [{ kind: "engineering-memory", id: versions.engineeringMemory.id }]);
    const reboundManifest = store.appendManifest(manifestBody(versions, [], createdAt));
    store.close();

    const database = new DatabaseSync(path);
    database.exec("DROP TRIGGER run_events_reject_update");
    database
      .prepare("UPDATE run_events SET manifest_id = ? WHERE event_id = ?")
      .run(reboundManifest.manifestId, versions.confirmation.eventId);
    database.close();

    const reopened = new LineageStore(path);
    expect(() => reopened.appendManifest(body)).toThrow(/event|manifest|confirmation/i);
    expect(() => reopened.getManifest(manifestId(body))).toThrow(/missing manifest/i);
    reopened.close();
  });

  it("binds bootstrap-confirmed memory to M1 without making the bootstrap run R1's parent", () => {
    const store = new LineageStore(createDatabasePath());
    const versions = appendVersionSet(store);
    const manifest = appendManifest(store, versions);
    const run = store.createRun({
      runId: parentRunId,
      projectId: "project",
      manifestId: manifest.manifestId,
      parentRunId: null,
      createdAt,
    });

    expect(manifest.engineeringMemory).toEqual([{ kind: "engineering-memory", id: versions.engineeringMemory.id }]);
    expect(run.parentRunId).toBeNull();
    expect(run.runId).not.toBe(bootstrapRunId);
    expect(store.getRunGraph(parentRunId).runs.map(({ runId }) => runId)).toEqual([parentRunId]);
    store.close();
  });

  it.each(["schema-v2", "generic", "missing-confirmation"] as const)(
    "atomically rejects an applied %s quality-policy target",
    (variant) => {
      const fixture = createDeltaFixture();
      const target = qualityPolicyTarget(fixture, variant);
      const body = childBody(fixture, { qualityPolicy: { kind: "quality-policy", id: target.id } });
      const input = directChildInput(fixture, body, [{
        from: fixture.parentManifest.qualityPolicy,
        to: { kind: "quality-policy", id: target.id },
      }]);

      expect(() => fixture.store.createChildRun(input)).toThrow(/quality|confirmation|schema/i);
      expect(() => fixture.store.getManifest(input.manifest.manifestId)).toThrow(/missing manifest/i);
      expect(() => fixture.store.getRun(childRunId)).toThrow(/missing run/i);
      expect(fixture.store.getRunGraph(parentRunId).amendments).toEqual([]);
      fixture.store.close();
    },
  );

  it("accepts an applied schema-V1 quality policy with a persisted parent confirmation", () => {
    const fixture = createDeltaFixture();
    const target = qualityPolicyTarget(fixture, "valid");
    const body = childBody(fixture, { qualityPolicy: { kind: "quality-policy", id: target.id } });
    const input = directChildInput(fixture, body, [{
      from: fixture.parentManifest.qualityPolicy,
      to: { kind: "quality-policy", id: target.id },
    }]);

    expect(fixture.store.createChildRun(input).run.runId).toBe(childRunId);
    fixture.store.close();
  });

  it("atomically rejects source drift and unreported scalar or engineering-memory Manifest changes", () => {
    {
      const fixture = createDeltaFixture();
      expectAtomicDeltaRejection(
        fixture,
        childBody(fixture, {
          sourceCommitOid: "b".repeat(40),
          workflow: { kind: "workflow", id: fixture.workflowV2.id },
        }),
        [{ from: fixture.parentManifest.workflow, to: { kind: "workflow", id: fixture.workflowV2.id } }],
      );
    }
    {
      const fixture = createDeltaFixture();
      expectAtomicDeltaRejection(
        fixture,
        childBody(fixture, {
          projectConfig: { kind: "project-config", id: fixture.projectConfigV2.id },
          workflow: { kind: "workflow", id: fixture.workflowV2.id },
        }),
        [{ from: fixture.parentManifest.workflow, to: { kind: "workflow", id: fixture.workflowV2.id } }],
      );
    }
    {
      const fixture = createDeltaFixture();
      expectAtomicDeltaRejection(
        fixture,
        childBody(fixture, {
          engineeringMemory: [{ kind: "engineering-memory", id: fixture.engineeringMemoryV2.id }],
          workflow: { kind: "workflow", id: fixture.workflowV2.id },
        }),
        [{ from: fixture.parentManifest.workflow, to: { kind: "workflow", id: fixture.workflowV2.id } }],
      );
    }
    {
      const fixture = createDeltaFixture();
      expectAtomicDeltaRejection(
        fixture,
        childBody(fixture, {
          engineeringMemory: [
            fixture.parentManifest.engineeringMemory[0] ?? (() => { throw new Error("Missing memory."); })(),
            { kind: "engineering-memory", id: fixture.engineeringMemoryV2.id },
          ],
          workflow: { kind: "workflow", id: fixture.workflowV2.id },
        }),
        [{ from: fixture.parentManifest.workflow, to: { kind: "workflow", id: fixture.workflowV2.id } }],
      );
    }
  });

  it("atomically rejects no-op, wrong-kind, duplicate-entry, and duplicate-slot changedRefs", () => {
    {
      const fixture = createDeltaFixture();
      expectAtomicDeltaRejection(
        fixture,
        childBody(fixture, { workflow: { kind: "workflow", id: fixture.workflowV2.id } }),
        [{ from: fixture.parentManifest.workflow, to: fixture.parentManifest.workflow }],
      );
    }
    {
      const fixture = createDeltaFixture();
      expectAtomicDeltaRejection(
        fixture,
        childBody(fixture, { workflow: { kind: "workflow", id: fixture.workflowV2.id } }),
        [{ from: fixture.parentManifest.projectConfig, to: { kind: "workflow", id: fixture.workflowV2.id } }],
      );
    }
    {
      const fixture = createDeltaFixture();
      const change = { from: fixture.parentManifest.workflow, to: { kind: "workflow" as const, id: fixture.workflowV2.id } };
      expectAtomicDeltaRejection(
        fixture,
        childBody(fixture, { workflow: change.to }),
        [change, change],
      );
    }
    {
      const fixture = createDeltaFixture();
      const workflowV3 = fixture.store.appendVersion({
        kind: "workflow",
        schemaVersion: 1,
        body: { steps: ["test", "check", "build"] },
      });
      expectAtomicDeltaRejection(
        fixture,
        childBody(fixture, { workflow: { kind: "workflow", id: fixture.workflowV2.id } }),
        [
          { from: fixture.parentManifest.workflow, to: { kind: "workflow", id: fixture.workflowV2.id } },
          { from: fixture.parentManifest.workflow, to: { kind: "workflow", id: workflowV3.id } },
        ],
      );
    }
  });

  it("accepts exact one-slot scalar and engineering-memory Manifest deltas", () => {
    {
      const fixture = createDeltaFixture();
      const changed = { from: fixture.parentManifest.workflow, to: { kind: "workflow" as const, id: fixture.workflowV2.id } };
      expect(fixture.store.createChildRun(directChildInput(
        fixture,
        childBody(fixture, { workflow: changed.to }),
        [changed],
      ))).toMatchObject({ run: { runId: childRunId }, amendment: { changedRefs: [changed] } });
      fixture.store.close();
    }
    {
      const fixture = createDeltaFixture();
      const from = fixture.parentManifest.engineeringMemory[0];
      if (from === undefined) throw new Error("Missing memory.");
      const changed = {
        from,
        to: { kind: "engineering-memory" as const, id: fixture.engineeringMemoryV2.id },
      };
      expect(fixture.store.createChildRun(directChildInput(
        fixture,
        childBody(fixture, { engineeringMemory: [changed.to] }),
        [changed],
      ))).toMatchObject({ run: { runId: childRunId }, amendment: { changedRefs: [changed] } });
      fixture.store.close();
    }
  });

  it("prevents a run manifest from being changed after insertion", () => {
    const path = createDatabasePath();
    const store = new LineageStore(path);
    const versions = appendVersionSet(store);
    const first = appendManifest(store, versions);
    const second = appendManifest(store, versions, "2026-08-06T00:01:00.000Z");
    store.createRun({ runId: parentRunId, projectId: "project", manifestId: first.manifestId, parentRunId: null, createdAt });
    store.close();

    const database = new DatabaseSync(path);
    expect(() =>
      database.prepare("UPDATE runs SET manifest_id = ? WHERE run_id = ?").run(second.manifestId, parentRunId),
    ).toThrow(/immutable/i);
    database.close();
  });

  it("rejects events whose manifest differs from their run manifest", () => {
    const store = new LineageStore(createDatabasePath());
    const versions = appendVersionSet(store);
    const first = appendManifest(store, versions);
    const second = appendManifest(store, versions, "2026-08-06T00:01:00.000Z");
    store.createRun({ runId: parentRunId, projectId: "project", manifestId: first.manifestId, parentRunId: null, createdAt });

    expect(() =>
      store.appendEvent({
        runId: parentRunId,
        manifestId: second.manifestId,
        sequence: 1,
        type: "started",
        createdAt,
        payload: {},
      }),
    ).toThrow(/manifest/i);
    store.close();
  });

  it("rejects an idempotent child-run retry when any run field differs", () => {
    const store = new LineageStore(createDatabasePath());
    const versions = appendVersionSet(store);
    const parentManifest = appendManifest(store, versions);
    const { childManifest, changedRefs } = appendWorkflowDelta(store, versions);
    store.createRun({
      runId: parentRunId,
      projectId: "project",
      manifestId: parentManifest.manifestId,
      parentRunId: null,
      createdAt,
    });
    const run = {
      runId: childRunId,
      projectId: "project",
      manifestId: childManifest.manifestId,
      parentRunId,
      createdAt: "2026-08-06T00:01:00.000Z",
    };
    const amendment = {
      idempotencyKey: "amend-1",
      parentRunId,
      childRunId,
      parentManifestId: parentManifest.manifestId,
      childManifestId: childManifest.manifestId,
      checkpointId: "checkpoint-1",
      changedRefs,
      reason: "continue from checkpoint",
      confirmedBy: "local-user",
      confirmedAt: "2026-08-06T00:01:00.000Z",
    } as const;
    store.createChildRun({ run, amendment });

    const rejected = [
      { ...run, projectId: "different-project" },
      { ...run, createdAt: "2026-08-06T00:02:00.000Z" },
    ].map((changedRun) => {
      try {
        store.createChildRun({ run: changedRun, amendment });
        return false;
      } catch {
        return true;
      }
    });
    expect(rejected).toEqual([true, true]);
    store.close();
  });

  it("reopens the database, verifies every hash, and reads the child graph", () => {
    const path = createDatabasePath();
    const store = new LineageStore(path);
    const versions = appendVersionSet(store);
    const parentManifest = appendManifest(store, versions);
    const { childManifest, changedRefs } = appendWorkflowDelta(store, versions);
    store.createRun({
      runId: parentRunId,
      projectId: "project",
      manifestId: parentManifest.manifestId,
      parentRunId: null,
      createdAt,
    });
    store.appendEvent({
      runId: parentRunId,
      manifestId: parentManifest.manifestId,
      sequence: 1,
      type: "checkpoint",
      createdAt,
      payload: { checkpointId: "checkpoint-1" },
    });
    store.createChildRun({
      run: {
        runId: childRunId,
        projectId: "project",
        manifestId: childManifest.manifestId,
        parentRunId,
        createdAt: "2026-08-06T00:01:00.000Z",
      },
      amendment: {
        idempotencyKey: "amend-1",
        parentRunId,
        childRunId,
        parentManifestId: parentManifest.manifestId,
        childManifestId: childManifest.manifestId,
        checkpointId: "checkpoint-1",
        changedRefs,
        reason: "continue from checkpoint",
        confirmedBy: "local-user",
        confirmedAt: "2026-08-06T00:01:00.000Z",
      },
    });
    store.close();

    const reopened = new LineageStore(path);
    expect(() => reopened.auditAll()).not.toThrow();
    expect(reopened.getRunGraph(parentRunId)).toMatchObject({
      runs: [{ runId: parentRunId }, { runId: childRunId, parentRunId }],
      amendments: [{ parentRunId, childRunId }],
      events: [{ runId: parentRunId, manifestId: parentManifest.manifestId, sequence: 1 }],
    });
    reopened.close();
  });
});
