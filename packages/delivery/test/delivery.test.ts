import { describe, expect, it } from "vitest";
import {
  ArtifactSchema,
  DeliveryService,
  evaluateGateEvidence,
  type DeliveryCandidate,
  type GateContext,
} from "../src/index.js";

const entityIds = {
  taskId: "11111111-1111-4111-8111-111111111111",
  runId: "22222222-2222-4222-8222-222222222222",
};
const commitOid = "a".repeat(40);
const hashes = {
  manifestId: `sha256:${"1".repeat(64)}`,
  policyId: `sha256:${"2".repeat(64)}`,
  lockfileHash: `sha256:${"3".repeat(64)}`,
  typescriptConfigHash: `sha256:${"4".repeat(64)}`,
  lintConfigHash: `sha256:${"5".repeat(64)}`,
  dependencyRulesHash: `sha256:${"6".repeat(64)}`,
  toolchainHash: `sha256:${"7".repeat(64)}`,
  environmentHash: `sha256:${"8".repeat(64)}`,
} as const;

const context: GateContext = { commitOid, ...hashes, requiredCommands: ["pnpm check"] };

function passedGate() {
  return {
    id: "33333333-3333-4333-8333-333333333333",
    ...entityIds,
    ...context,
    status: "passed" as const,
    worktreeClean: true,
    startedAt: "2026-08-06T00:00:00.000Z",
    endedAt: "2026-08-06T00:01:00.000Z",
    commands: [{ command: "pnpm check", exitCode: 0, status: "passed" as const }],
    logHash: `sha256:${"9".repeat(64)}`,
  };
}

function candidate(): DeliveryCandidate {
  return {
    ...entityIds,
    manifestId: hashes.manifestId,
    taskBranch: "task/add-health-check",
    targetBranch: "main",
    commitOid,
    worktreeClean: true,
    diff: {
      commitOid,
      files: [{ path: "src/health.ts", additions: 12, deletions: 0, status: "added" }],
    },
    artifacts: [
      {
        id: "44444444-4444-4444-8444-444444444444",
        ...entityIds,
        manifestId: hashes.manifestId,
        commitOid,
        kind: "diff",
        uri: "artifact://diff/1",
        contentHash: `sha256:${"a".repeat(64)}`,
        metadata: { format: "unified" },
      },
    ],
    gateEvidence: passedGate(),
    reviews: [
      {
        kind: "requirements",
        commitOid,
        status: "passed",
        findings: [],
      },
      {
        kind: "code-quality",
        commitOid,
        status: "passed",
        findings: [],
      },
    ],
  };
}

describe("gate provenance and staleness", () => {
  it("accepts only passed evidence bound to the exact current inputs", () => {
    expect(evaluateGateEvidence(passedGate(), context)).toEqual({ eligible: true, reasons: [] });
    expect(evaluateGateEvidence({ ...passedGate(), status: "skipped" }, context).eligible).toBe(false);
    expect(
      evaluateGateEvidence(passedGate(), { ...context, commitOid: "b".repeat(40) }),
    ).toEqual({ eligible: false, reasons: ["gate.commit-mismatch"] });
    expect(
      evaluateGateEvidence(passedGate(), {
        ...context,
        environmentHash: `sha256:${"f".repeat(64)}`,
      }).reasons,
    ).toContain("gate.environment-stale");
  });

  it("treats failed, timed out, cancelled, skipped, dirty, or partial commands as ineligible", () => {
    for (const status of ["failed", "timed_out", "cancelled", "skipped"] as const) {
      expect(evaluateGateEvidence({ ...passedGate(), status }, context).eligible).toBe(false);
    }
    expect(evaluateGateEvidence({ ...passedGate(), worktreeClean: false }, context).eligible).toBe(false);
    expect(
      evaluateGateEvidence(
        {
          ...passedGate(),
          commands: [{ command: "pnpm check", exitCode: null, status: "timed_out" }],
        },
        context,
      ).eligible,
    ).toBe(false);
    expect(
      evaluateGateEvidence(
        {
          ...passedGate(),
          commands: [{ command: "echo ok", exitCode: 0, status: "passed" }],
        },
        context,
      ).reasons,
    ).toContain("gate.required-command-missing");
  });
});

describe("delivery eligibility", () => {
  it("approves the task branch without authorizing a main merge", () => {
    const decision = new DeliveryService().approve(candidate(), context, "local-user");
    expect(decision).toMatchObject({
      kind: "task-branch-approved",
      branch: "task/add-health-check",
      commitOid,
      mergeAuthorized: false,
    });
  });

  it("blocks mismatched diff/artifacts, stale gates, and missing or unresolved reviews", () => {
    const base = candidate();
    expect(() =>
      new DeliveryService().approve(
        { ...base, diff: { ...base.diff, commitOid: "b".repeat(40) } },
        context,
        "local-user",
      ),
    ).toThrow();
    expect(() =>
      new DeliveryService().approve({ ...base, artifacts: [] }, context, "local-user"),
    ).toThrow();
    expect(() =>
      new DeliveryService().approve(
        {
          ...base,
          reviews: [
            ...base.reviews,
            {
              kind: "code-quality",
              commitOid,
              status: "failed",
              findings: [{ severity: "important", status: "open", message: "真实阻断问题" }],
            },
          ],
        },
        context,
        "local-user",
      ),
    ).toThrow();
    expect(() =>
      new DeliveryService().approve(
        { ...base, gateEvidence: { ...base.gateEvidence, status: "timed_out" } },
        context,
        "local-user",
      ),
    ).toThrow();
  });

  it("never accepts main as the task branch", () => {
    expect(() =>
      new DeliveryService().approve({ ...candidate(), taskBranch: "main" }, context, "local-user"),
    ).toThrow();
  });
});

describe("ArtifactSchema", () => {
  it("rejects non-JSON metadata at the package boundary", () => {
    const artifact = candidate().artifacts[0];
    expect(ArtifactSchema.safeParse(artifact).success).toBe(true);
    expect(ArtifactSchema.safeParse({ ...artifact, metadata: { bad: undefined } }).success).toBe(false);
    expect(ArtifactSchema.safeParse({ ...artifact, metadata: { bad: BigInt(1) } }).success).toBe(false);
  });
});
