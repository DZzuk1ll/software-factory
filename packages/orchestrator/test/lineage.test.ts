import { ConfigurationService, InMemoryVersionRepository } from "../../config/src/index.js";
import { ContractService } from "../../policy/src/index.js";
import { describe, expect, it } from "vitest";
import { InMemoryLineageService } from "../src/index.js";

const ids = {
  project: "6f481c97-76e0-438f-b2a4-b75f2af2ce75",
  task: "91b443fe-6c42-43fd-aab2-a687e362069e",
  run: "70f0f449-72cd-493b-908b-e2fc32a4f2f8",
  child: "d58f6428-5ba0-4838-a5a0-7e5cbb28b5de",
};
const startedAt = "2026-08-06T10:02:00.000Z";

function fixture(hasUnresolvedOperations: (runId: string) => boolean = () => false) {
  const versions = new InMemoryVersionRepository();
  const contracts = new ContractService(versions);
  const preflight = contracts.createPreflight({
    taskId: ids.task,
    goal: "实现本地 Alpha",
    scope: ["packages/config"],
    prohibited: ["修改 main"],
    decisions: ["不可变运行输入"],
    unresolvedAmbiguities: [],
    sideEffects: [],
    qualityPolicyChanges: [],
    acceptanceCriteria: ["测试通过"],
    rollback: "保留任务分支",
    autonomy: { mode: "risk-confirmation", retryBudget: 2 },
    allowedOperationKinds: ["file.write"],
    deniedOperationKinds: ["git.push"],
    createdAt: "2026-08-06T10:00:00.000Z",
  });
  const contract = contracts.approve(preflight, {
    actor: "local-user",
    confirmedAt: "2026-08-06T10:01:00.000Z",
  });
  const project = versions.publish({
    kind: "project-config",
    schemaVersion: 1,
    body: { repositoryPath: "/tmp/project", qualityCommands: ["pnpm check"] },
    createdAt: startedAt,
  });
  const workflow = versions.publish({
    kind: "workflow",
    schemaVersion: 1,
    body: { nodes: ["pi.agent", "verify.suite"] },
    createdAt: startedAt,
  });
  const autonomy = versions.publish({
    kind: "autonomy-policy",
    schemaVersion: 1,
    body: { mode: "risk-confirmation", retryBudget: 2 },
    createdAt: startedAt,
  });
  const quality = versions.publish({
    kind: "quality-policy",
    schemaVersion: 1,
    body: { requiredCommands: ["pnpm check"] },
    createdAt: startedAt,
  });
  const configuration = new ConfigurationService(versions);
  const snapshot = configuration.createSnapshot({
    projectConfig: { kind: "project-config", id: project.id },
    executionContract: { kind: "execution-contract", id: contract.id },
    workflow: { kind: "workflow", id: workflow.id },
    autonomyPolicy: { kind: "autonomy-policy", id: autonomy.id },
    qualityPolicy: { kind: "quality-policy", id: quality.id },
    engineeringMemory: [],
    createdAt: startedAt,
  });
  const manifest = configuration.createManifest({
    projectId: ids.project,
    taskId: ids.task,
    configSnapshotId: snapshot.snapshotId,
    sourceCommitOid: "a".repeat(40),
    createdAt: startedAt,
  });
  const lineage = new InMemoryLineageService(configuration, versions, { hasUnresolvedOperations });
  const run = lineage.startRun({ runId: ids.run, manifest, contract, createdAt: startedAt });
  return { versions, configuration, contract, manifest, lineage, run };
}

describe("run input immutability", () => {
  it("rejects starting a run with an unapproved contract body", () => {
    const { versions, configuration, manifest } = fixture();
    const unapproved = versions.publish({
      kind: "execution-contract",
      schemaVersion: 1,
      body: { goal: "not approved" },
      createdAt: startedAt,
    });
    const lineage = new InMemoryLineageService(configuration, versions, {
      hasUnresolvedOperations: () => false,
    });

    expect(() =>
      lineage.startRun({
        runId: "a9e43a8f-f69d-4e07-8a32-b337a9564041",
        manifest,
        contract: unapproved,
        createdAt: startedAt,
      }),
    ).toThrow();
  });

  it("keeps every event bound to the original Manifest after a config edit", () => {
    const { versions, lineage, run, manifest } = fixture();
    const before = lineage.recordEvent(run.id, "run.started", {}, "2026-08-06T10:03:00.000Z");
    versions.publish({
      kind: "project-config",
      schemaVersion: 1,
      body: { repositoryPath: "/tmp/project", qualityCommands: ["pnpm test"] },
      createdAt: "2026-08-06T10:04:00.000Z",
    });
    const after = lineage.recordEvent(run.id, "phase.started", {}, "2026-08-06T10:05:00.000Z");

    expect(before.manifestId).toBe(manifest.manifestId);
    expect(after.manifestId).toBe(manifest.manifestId);
    expect(lineage.getManifestForEvent(after.eventId)).toEqual(manifest);
  });
});

describe("child run amendment", () => {
  it("changes only declared Manifest slots and is idempotent", () => {
    const { versions, lineage, run, manifest } = fixture();
    lineage.recordCheckpoint(run.id, {
      checkpointId: "checkpoint-1",
      unresolvedSideEffect: false,
      createdAt: "2026-08-06T10:03:00.000Z",
    });
    const projectV2 = versions.publish({
      kind: "project-config",
      schemaVersion: 1,
      body: { repositoryPath: "/tmp/project", qualityCommands: ["pnpm test"] },
      createdAt: "2026-08-06T10:04:00.000Z",
    });
    const input = {
      idempotencyKey: "apply-project-v2",
      childRunId: ids.child,
      parentRunId: run.id,
      checkpointId: "checkpoint-1",
      replacements: [
        {
          from: manifest.projectConfig,
          to: { kind: "project-config" as const, id: projectV2.id },
        },
      ],
      reason: "应用新质量命令",
      confirmation: { actor: "local-user" as const, confirmedAt: "2026-08-06T10:05:00.000Z" },
    };

    const first = lineage.createChildRun(input);
    const repeated = lineage.createChildRun(input);

    expect(repeated).toEqual(first);
    expect(first.run.parentRunId).toBe(run.id);
    expect(first.manifest.projectConfig.id).toBe(projectV2.id);
    expect(first.manifest.executionContract).toEqual(manifest.executionContract);
    expect(first.manifest.sourceCommitOid).toBe(manifest.sourceCommitOid);
    expect(first.amendment.changedRefs).toEqual(input.replacements);
    expect(Object.isFrozen(first.amendment)).toBe(true);
    expect(Reflect.set(first.amendment, "reason", "篡改")).toBe(false);
  });

  it("rejects child creation while the parent has an unresolved operation", () => {
    const { versions, lineage, run, manifest } = fixture(() => true);
    lineage.recordCheckpoint(run.id, {
      checkpointId: "checkpoint-unsafe",
      unresolvedSideEffect: false,
      createdAt: "2026-08-06T10:03:00.000Z",
    });
    const projectV2 = versions.publish({
      kind: "project-config",
      schemaVersion: 1,
      body: { repositoryPath: "/tmp/project", qualityCommands: ["pnpm test"] },
      createdAt: "2026-08-06T10:04:00.000Z",
    });

    expect(() =>
      lineage.createChildRun({
        idempotencyKey: "unsafe-apply",
        childRunId: ids.child,
        parentRunId: run.id,
        checkpointId: "checkpoint-unsafe",
        replacements: [
          { from: manifest.projectConfig, to: { kind: "project-config", id: projectV2.id } },
        ],
        reason: "不能安全应用",
        confirmation: { actor: "local-user", confirmedAt: "2026-08-06T10:05:00.000Z" },
      }),
    ).toThrow(/unresolved operation/u);
  });
});
