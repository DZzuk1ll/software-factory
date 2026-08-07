import { ContentIdSchema, EntityIdSchema, InstantSchema } from "../../shared/src/index.js";
import { z } from "zod";

const GitOidSchema = z.string().regex(/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/u);
const JsonObjectSchema = z.record(z.string(), z.json());
const BranchNameSchema = z.string().trim().min(1).regex(/^(?!.*\.\.)(?!.*(?:^|\/)\.)(?!.*\.lock$)[^\s~^:?*[\\]+$/u);

export const ArtifactSchema = z
  .object({
    id: EntityIdSchema,
    taskId: EntityIdSchema,
    runId: EntityIdSchema,
    manifestId: ContentIdSchema,
    commitOid: GitOidSchema,
    kind: z.enum(["diff", "test", "quality-gate", "review", "log", "build"]),
    uri: z.string().trim().min(1),
    contentHash: ContentIdSchema,
    metadata: JsonObjectSchema,
  })
  .strict();

const GateCommandSchema = z
  .object({
    command: z.string().trim().min(1),
    exitCode: z.number().int().nullable(),
    status: z.enum(["passed", "failed", "timed_out", "cancelled", "skipped"]),
  })
  .strict();

export const QualityGateEvidenceSchema = z
  .object({
    id: EntityIdSchema,
    taskId: EntityIdSchema,
    runId: EntityIdSchema,
    manifestId: ContentIdSchema,
    policyId: ContentIdSchema,
    commitOid: GitOidSchema,
    lockfileHash: ContentIdSchema,
    typescriptConfigHash: ContentIdSchema,
    lintConfigHash: ContentIdSchema,
    dependencyRulesHash: ContentIdSchema,
    toolchainHash: ContentIdSchema,
    environmentHash: ContentIdSchema,
    requiredCommands: z.array(z.string().trim().min(1)).min(1),
    status: z.enum(["passed", "failed", "timed_out", "cancelled", "skipped"]),
    worktreeClean: z.boolean(),
    startedAt: InstantSchema,
    endedAt: InstantSchema,
    commands: z.array(GateCommandSchema).min(1),
    logHash: ContentIdSchema,
  })
  .strict()
  .refine((evidence) => evidence.endedAt >= evidence.startedAt, { message: "Gate end precedes start" });

export const GateContextSchema = z
  .object({
    commitOid: GitOidSchema,
    manifestId: ContentIdSchema,
    policyId: ContentIdSchema,
    lockfileHash: ContentIdSchema,
    typescriptConfigHash: ContentIdSchema,
    lintConfigHash: ContentIdSchema,
    dependencyRulesHash: ContentIdSchema,
    toolchainHash: ContentIdSchema,
    environmentHash: ContentIdSchema,
    requiredCommands: z.array(z.string().trim().min(1)).min(1),
  })
  .strict();

export const DiffSummarySchema = z
  .object({
    commitOid: GitOidSchema,
    files: z
      .array(
        z
          .object({
            path: z.string().trim().min(1),
            additions: z.number().int().nonnegative(),
            deletions: z.number().int().nonnegative(),
            status: z.enum(["added", "modified", "deleted", "renamed"]),
          })
          .strict(),
      )
      .min(1),
  })
  .strict();

const ReviewFindingSchema = z
  .object({
    severity: z.enum(["critical", "important", "minor"]),
    status: z.enum(["open", "resolved", "accepted"]),
    message: z.string().trim().min(1),
  })
  .strict();

export const ReviewReportSchema = z
  .object({
    kind: z.enum(["requirements", "code-quality"]),
    commitOid: GitOidSchema,
    status: z.enum(["passed", "failed"]),
    findings: z.array(ReviewFindingSchema),
  })
  .strict();

export const DeliveryCandidateSchema = z
  .object({
    taskId: EntityIdSchema,
    runId: EntityIdSchema,
    manifestId: ContentIdSchema,
    taskBranch: BranchNameSchema,
    targetBranch: BranchNameSchema,
    commitOid: GitOidSchema,
    worktreeClean: z.boolean(),
    diff: DiffSummarySchema,
    artifacts: z.array(ArtifactSchema).min(1),
    gateEvidence: QualityGateEvidenceSchema,
    reviews: z.array(ReviewReportSchema).min(2),
  })
  .strict();

export type Artifact = z.infer<typeof ArtifactSchema>;
export type QualityGateEvidence = z.infer<typeof QualityGateEvidenceSchema>;
export type GateContext = z.infer<typeof GateContextSchema>;
export type DiffSummary = z.infer<typeof DiffSummarySchema>;
export type ReviewReport = z.infer<typeof ReviewReportSchema>;
export type DeliveryCandidate = z.infer<typeof DeliveryCandidateSchema>;

export interface EligibilityResult {
  readonly eligible: boolean;
  readonly reasons: readonly string[];
}

const provenanceFields = [
  ["manifestId", "gate.manifest-stale"],
  ["policyId", "gate.policy-stale"],
  ["lockfileHash", "gate.lockfile-stale"],
  ["typescriptConfigHash", "gate.typescript-config-stale"],
  ["lintConfigHash", "gate.lint-config-stale"],
  ["dependencyRulesHash", "gate.dependency-rules-stale"],
  ["toolchainHash", "gate.toolchain-stale"],
  ["environmentHash", "gate.environment-stale"],
] as const;

export function evaluateGateEvidence(evidenceInput: unknown, contextInput: unknown): EligibilityResult {
  const evidence = QualityGateEvidenceSchema.parse(evidenceInput);
  const context = GateContextSchema.parse(contextInput);
  const reasons: string[] = [];

  if (evidence.status !== "passed") reasons.push(`gate.${evidence.status}`);
  if (!evidence.worktreeClean) reasons.push("gate.dirty-worktree");
  if (evidence.commitOid !== context.commitOid) reasons.push("gate.commit-mismatch");
  for (const [field, reason] of provenanceFields) {
    if (evidence[field] !== context[field]) reasons.push(reason);
  }
  if (
    evidence.requiredCommands.length !== context.requiredCommands.length ||
    evidence.requiredCommands.some((command, index) => command !== context.requiredCommands[index])
  ) {
    reasons.push("gate.commands-stale");
  }
  if (evidence.commands.some((command) => command.status !== "passed" || command.exitCode !== 0)) {
    reasons.push("gate.command-incomplete");
  }
  if (
    context.requiredCommands.some(
      (required) =>
        !evidence.commands.some(
          (command) => command.command === required && command.status === "passed" && command.exitCode === 0,
        ),
    )
  ) {
    reasons.push("gate.required-command-missing");
  }
  return { eligible: reasons.length === 0, reasons };
}

export const DeliveryApprovalSchema = z
  .object({
    kind: z.literal("task-branch-approved"),
    taskId: EntityIdSchema,
    runId: EntityIdSchema,
    branch: BranchNameSchema,
    commitOid: GitOidSchema,
    approvedBy: z.string().trim().min(1),
    approvedAt: InstantSchema,
    mergeAuthorized: z.literal(false),
  })
  .strict();

export type DeliveryApproval = z.infer<typeof DeliveryApprovalSchema>;

function branchLeaf(branch: string): string {
  return branch.startsWith("refs/heads/") ? branch.slice("refs/heads/".length) : branch;
}

export class DeliveryService {
  public approve(candidateInput: unknown, contextInput: unknown, actorInput: unknown): DeliveryApproval {
    const candidate = DeliveryCandidateSchema.parse(candidateInput);
    const context = GateContextSchema.parse(contextInput);
    const actor = z.string().trim().min(1).parse(actorInput);
    const reasons: string[] = [];

    const branch = branchLeaf(candidate.taskBranch);
    if (branch === "main" || branch === "master" || candidate.taskBranch === candidate.targetBranch) {
      reasons.push("delivery.task-branch-required");
    }
    if (!candidate.worktreeClean) reasons.push("delivery.dirty-worktree");
    if (candidate.commitOid !== context.commitOid) reasons.push("delivery.context-commit-mismatch");
    if (candidate.diff.commitOid !== candidate.commitOid) reasons.push("delivery.diff-commit-mismatch");
    if (
      candidate.gateEvidence.taskId !== candidate.taskId ||
      candidate.gateEvidence.runId !== candidate.runId ||
      candidate.gateEvidence.manifestId !== candidate.manifestId ||
      candidate.gateEvidence.commitOid !== candidate.commitOid
    ) {
      reasons.push("delivery.gate-binding-mismatch");
    }

    const gate = evaluateGateEvidence(candidate.gateEvidence, context);
    reasons.push(...gate.reasons);

    if (!candidate.artifacts.some((artifact) => artifact.kind === "diff")) {
      reasons.push("delivery.diff-artifact-missing");
    }
    if (
      candidate.artifacts.some(
        (artifact) =>
          artifact.taskId !== candidate.taskId ||
          artifact.runId !== candidate.runId ||
          artifact.manifestId !== candidate.manifestId ||
          artifact.commitOid !== candidate.commitOid,
      )
    ) {
      reasons.push("delivery.artifact-binding-mismatch");
    }

    for (const kind of ["requirements", "code-quality"] as const) {
      if (!candidate.reviews.some((review) => review.kind === kind && review.status === "passed")) {
        reasons.push(`delivery.${kind}-review-missing`);
      }
    }
    if (candidate.reviews.some((review) => review.commitOid !== candidate.commitOid)) {
      reasons.push("delivery.review-commit-mismatch");
    }
    if (
      candidate.reviews.some(
        (review) =>
          review.status === "failed" ||
          review.findings.some(
            (finding) =>
              (finding.severity === "critical" || finding.severity === "important") &&
              finding.status === "open",
          ),
      )
    ) {
      reasons.push("delivery.review-blocked");
    }

    if (reasons.length > 0) throw new Error(`Delivery blocked: ${reasons.join(", ")}`);
    return DeliveryApprovalSchema.parse({
      kind: "task-branch-approved",
      taskId: candidate.taskId,
      runId: candidate.runId,
      branch: candidate.taskBranch,
      commitOid: candidate.commitOid,
      approvedBy: actor,
      approvedAt: new Date().toISOString(),
      mergeAuthorized: false,
    });
  }
}
