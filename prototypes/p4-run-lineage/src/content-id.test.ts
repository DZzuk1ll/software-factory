import { describe, expect, it } from "vitest";
import { amendmentId, contentId, manifestId, readAmendment, readManifest, readVersion } from "./content-id.js";
import { RunManifestBodySchema, VersionEnvelopeSchema } from "./schema.js";

const envelope = {
  kind: "workflow",
  schemaVersion: 1,
  body: { enabled: true, steps: ["plan", "implement"] },
};

const manifest = {
  projectId: "project",
  sourceCommitOid: "a".repeat(40),
  projectConfig: { kind: "project-config", id: `sha256:${"b".repeat(64)}` },
  executionContract: { kind: "execution-contract", id: `sha256:${"c".repeat(64)}` },
  workflow: { kind: "workflow", id: `sha256:${"d".repeat(64)}` },
  autonomyPolicy: { kind: "autonomy-policy", id: `sha256:${"e".repeat(64)}` },
  qualityPolicy: { kind: "quality-policy", id: `sha256:${"f".repeat(64)}` },
  engineeringMemory: [],
  createdAt: "2026-08-06T00:00:00.000Z",
};

const amendment = {
  idempotencyKey: "apply-workflow",
  parentRunId: "00000000-0000-4000-8000-000000000001",
  childRunId: "00000000-0000-4000-8000-000000000002",
  parentManifestId: `sha256:${"a".repeat(64)}`,
  childManifestId: `sha256:${"b".repeat(64)}`,
  checkpointId: "checkpoint",
  changedRefs: [
    {
      from: { kind: "workflow", id: `sha256:${"c".repeat(64)}` },
      to: { kind: "workflow", id: `sha256:${"d".repeat(64)}` },
    },
  ],
  reason: "new workflow",
  confirmedBy: "local-user",
  confirmedAt: "2026-08-06T00:01:00.000Z",
};

describe("content IDs", () => {
  it("canonicalizes object keys before hashing", () => {
    expect(contentId(envelope)).toBe(
      contentId({ kind: "workflow", schemaVersion: 1, body: { steps: ["plan", "implement"], enabled: true } }),
    );
  });

  it("changes when the envelope semantics change", () => {
    const original = contentId(envelope);
    expect(contentId({ ...envelope, body: { enabled: false, steps: ["plan", "implement"] } })).not.toBe(original);
    expect(contentId({ ...envelope, body: { enabled: true, steps: ["implement", "plan"] } })).not.toBe(original);
    expect(contentId({ ...envelope, kind: "quality-policy" })).not.toBe(original);
    expect(contentId({ ...envelope, schemaVersion: 2 })).not.toBe(original);
  });

  it("rejects non-JSON values and unknown schema fields", () => {
    for (const value of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, undefined, () => undefined]) {
      expect(() => contentId({ ...envelope, body: value })).toThrow();
    }
    expect(() => contentId({ ...envelope, unexpected: true })).toThrow();
    expect(VersionEnvelopeSchema.safeParse({ ...envelope, unexpected: true }).success).toBe(false);
    expect(
      RunManifestBodySchema.safeParse({
        ...manifest,
        unexpected: true,
      }).success,
    ).toBe(false);
  });

  it("recomputes persisted IDs when reading versions", () => {
    const persisted = { id: contentId(envelope), ...envelope };
    expect(readVersion(persisted)).toEqual(persisted);
    expect(() => readVersion({ ...persisted, id: `sha256:${"0".repeat(64)}` })).toThrow();
  });

  it("recomputes persisted manifest IDs when reading", () => {
    const persisted = { manifestId: manifestId(manifest), ...manifest };
    expect(readManifest(persisted)).toEqual(persisted);
    expect(() => readManifest({ ...persisted, manifestId: `sha256:${"0".repeat(64)}` })).toThrow();
  });

  it("recomputes persisted amendment IDs without hashing the ID itself", () => {
    const persisted = { amendmentId: amendmentId(amendment), ...amendment };
    expect(readAmendment(persisted)).toEqual(persisted);
    expect(() => readAmendment({ ...persisted, amendmentId: `sha256:${"0".repeat(64)}` })).toThrow();
  });
});
