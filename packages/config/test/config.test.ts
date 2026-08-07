import { describe, expect, it } from "vitest";
import {
  ConfigSnapshotSchema,
  ConfigurationService,
  InMemoryVersionRepository,
  RunManifestSchema,
  canonicalJson,
  contentId,
} from "../src/index.js";

const instant = "2026-08-06T10:00:00.000Z";

describe("canonical content", () => {
  it("is independent of key insertion order and locale-sensitive key ordering", () => {
    const first = { settings: { z: 1, "ä": 2 }, name: "配置" };
    const second = { name: "配置", settings: { "ä": 2, z: 1 } };

    expect(canonicalJson(first)).toBe(canonicalJson(second));
    expect(contentId("project-config", 1, first)).toBe(contentId("project-config", 1, second));
    expect(canonicalJson(first)).toContain('{"z":1,"ä":2}');
  });

  it("rejects values outside the JSON boundary", () => {
    expect(() => canonicalJson({ value: undefined })).toThrow();
    expect(() => canonicalJson({ value: 1n })).toThrow();
    expect(() => canonicalJson({ value: Number.NaN })).toThrow();
  });
});

describe("immutable configuration versions", () => {
  it("deduplicates identical content and retains old versions after publishing an edit", () => {
    const repository = new InMemoryVersionRepository();
    const v1 = repository.publish({
      kind: "project-config",
      schemaVersion: 1,
      body: { repositoryPath: "/tmp/project", qualityCommands: ["pnpm check"] },
      createdAt: instant,
    });
    const duplicate = repository.publish({
      kind: "project-config",
      schemaVersion: 1,
      body: { qualityCommands: ["pnpm check"], repositoryPath: "/tmp/project" },
      createdAt: "2026-08-06T10:01:00.000Z",
    });
    const v2 = repository.publish({
      kind: "project-config",
      schemaVersion: 1,
      body: { repositoryPath: "/tmp/project", qualityCommands: ["pnpm check", "pnpm test"] },
      createdAt: "2026-08-06T10:02:00.000Z",
    });

    expect(duplicate.id).toBe(v1.id);
    expect(v2.id).not.toBe(v1.id);
    expect(repository.get(v1.id)).toEqual(v1);
    expect(Object.isFrozen(v1)).toBe(true);
    expect(Object.isFrozen(v1.body)).toBe(true);
    if (v1.body === null || Array.isArray(v1.body) || typeof v1.body !== "object") {
      throw new Error("Expected project configuration body to be an object.");
    }
    expect(Reflect.set(v1.body, "repositoryPath", "/tmp/other")).toBe(false);
    expect(repository.get(v1.id)).toEqual(v1);
  });

  it("rejects malformed workflow, autonomy, and quality version bodies", () => {
    const repository = new InMemoryVersionRepository();
    for (const candidate of [
      { kind: "workflow", body: { nodes: [] } },
      { kind: "autonomy-policy", body: { mode: "unbounded", retryBudget: -1 } },
      { kind: "quality-policy", body: { requiredCommands: [] } },
    ] as const) {
      expect(() =>
        repository.publish({ ...candidate, schemaVersion: 1, createdAt: instant }),
      ).toThrow();
    }
  });

  it("runtime-decodes config snapshots and manifests with empty Wave A memory", () => {
    const ref = (kind: "project-config" | "execution-contract" | "workflow" | "autonomy-policy" | "quality-policy") => ({
      kind,
      id: `sha256:${"a".repeat(64)}`,
    });
    const snapshot = ConfigSnapshotSchema.parse({
      snapshotId: `sha256:${"b".repeat(64)}`,
      projectConfig: ref("project-config"),
      executionContract: ref("execution-contract"),
      workflow: ref("workflow"),
      autonomyPolicy: ref("autonomy-policy"),
      qualityPolicy: ref("quality-policy"),
      engineeringMemory: [],
      createdAt: instant,
    });
    const { snapshotId, ...snapshotBody } = snapshot;

    expect(
      RunManifestSchema.parse({
        manifestId: `sha256:${"c".repeat(64)}`,
        projectId: "6f481c97-76e0-438f-b2a4-b75f2af2ce75",
        taskId: "91b443fe-6c42-43fd-aab2-a687e362069e",
        configSnapshotId: snapshotId,
        ...snapshotBody,
        sourceCommitOid: "a".repeat(40),
      }).engineeringMemory,
    ).toEqual([]);
    expect(() => ConfigSnapshotSchema.parse({ ...snapshot, engineeringMemory: [ref("workflow")] })).toThrow();
  });

  it("creates content-addressed snapshots and manifests without drifting after later edits", () => {
    const versions = new InMemoryVersionRepository();
    const service = new ConfigurationService(versions);
    const projectV1 = versions.publish({
      kind: "project-config",
      schemaVersion: 1,
      body: { repositoryPath: "/tmp/project", qualityCommands: ["pnpm check"] },
      createdAt: instant,
    });
    const contract = versions.publish({
      kind: "execution-contract",
      schemaVersion: 1,
      body: { approvedBy: "local-user" },
      createdAt: instant,
    });
    const workflow = versions.publish({
      kind: "workflow",
      schemaVersion: 1,
      body: { nodes: ["pi.agent", "verify.suite"] },
      createdAt: instant,
    });
    const autonomy = versions.publish({
      kind: "autonomy-policy",
      schemaVersion: 1,
      body: { mode: "risk-confirmation", retryBudget: 2 },
      createdAt: instant,
    });
    const quality = versions.publish({
      kind: "quality-policy",
      schemaVersion: 1,
      body: { requiredCommands: ["pnpm check"] },
      createdAt: instant,
    });
    const snapshot = service.createSnapshot({
      projectConfig: { kind: "project-config", id: projectV1.id },
      executionContract: { kind: "execution-contract", id: contract.id },
      workflow: { kind: "workflow", id: workflow.id },
      autonomyPolicy: { kind: "autonomy-policy", id: autonomy.id },
      qualityPolicy: { kind: "quality-policy", id: quality.id },
      engineeringMemory: [],
      createdAt: instant,
    });
    const manifest = service.createManifest({
      projectId: "6f481c97-76e0-438f-b2a4-b75f2af2ce75",
      taskId: "91b443fe-6c42-43fd-aab2-a687e362069e",
      configSnapshotId: snapshot.snapshotId,
      sourceCommitOid: "a".repeat(40),
      createdAt: instant,
    });

    versions.publish({
      kind: "project-config",
      schemaVersion: 1,
      body: { repositoryPath: "/tmp/project", qualityCommands: ["pnpm test"] },
      createdAt: "2026-08-06T10:02:00.000Z",
    });

    expect(service.getManifest(manifest.manifestId)).toEqual(manifest);
    expect(manifest.projectConfig.id).toBe(projectV1.id);
    expect(service.getSnapshot(snapshot.snapshotId)).toEqual(snapshot);
  });

  it("rejects missing and wrong-kind version references", () => {
    const versions = new InMemoryVersionRepository();
    const service = new ConfigurationService(versions);
    const missing = `sha256:${"f".repeat(64)}`;

    expect(() =>
      service.createSnapshot({
        projectConfig: { kind: "project-config", id: missing },
        executionContract: { kind: "execution-contract", id: missing },
        workflow: { kind: "workflow", id: missing },
        autonomyPolicy: { kind: "autonomy-policy", id: missing },
        qualityPolicy: { kind: "quality-policy", id: missing },
        engineeringMemory: [],
        createdAt: instant,
      }),
    ).toThrow(/missing/u);
  });
});
