import { z } from "zod";
import { EntityIdSchema, InstantSchema } from "./primitives.js";

export const ThinkingLevelSchema = z.enum(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);
export const ModelSelectionSchema = z.union([z.literal("inherit"), z.string().regex(/^[a-z0-9-]+\/.+/u)]);
export type ThinkingLevel = z.infer<typeof ThinkingLevelSchema>;
export type ModelSelection = z.infer<typeof ModelSelectionSchema>;

const EntityIdReferenceSchema = z.lazy(() => EntityIdSchema);
const InstantReferenceSchema = z.lazy(() => InstantSchema);

export const WorkflowStepSchema = z
  .object({
    id: EntityIdReferenceSchema,
    name: z.string().trim().min(1).max(80),
    purpose: z.string().trim().min(1).max(500),
    profileCommand: z.string().regex(/^\/[a-z0-9:_-]+$/u).nullable(),
    model: ModelSelectionSchema,
    thinking: ThinkingLevelSchema,
    prompt: z.string().trim().min(1).max(50_000),
    weight: z.number().int().min(1).max(100),
    requiresApproval: z.boolean(),
    handoffStepIds: z.array(EntityIdReferenceSchema),
  })
  .strict();

export const StepStatusSchema = z.enum([
  "pending",
  "running",
  "awaiting_user",
  "completed",
  "skipped",
  "blocked",
  "interrupted",
  "failed",
  "cancelled",
]);
export const TaskStatusSchema = z.enum([
  "draft",
  "running",
  "awaiting_user",
  "interrupted",
  "delivery_ready",
  "merged",
  "failed",
  "cancelled",
]);

function validateWorkflowTopology(
  workflow: { steps: readonly z.infer<typeof WorkflowStepSchema>[] },
  context: z.RefinementCtx,
): void {
  const stepIndexes = new Map<string, number>();
  for (const [index, step] of workflow.steps.entries()) {
    if (stepIndexes.has(step.id)) {
      context.addIssue({ code: "custom", message: "Workflow step IDs must be unique.", path: ["steps", index, "id"] });
    } else {
      stepIndexes.set(step.id, index);
    }
  }
  for (const [index, step] of workflow.steps.entries()) {
    for (const handoffStepId of step.handoffStepIds) {
      const handoffIndex = stepIndexes.get(handoffStepId);
      if (handoffIndex === undefined) {
        context.addIssue({
          code: "custom",
          message: "Workflow handoffs must reference a workflow step.",
          path: ["steps", index, "handoffStepIds"],
        });
      } else if (handoffIndex >= index) {
        context.addIssue({
          code: "custom",
          message: "Workflow handoffs must reference an earlier step.",
          path: ["steps", index, "handoffStepIds"],
        });
      }
    }
  }
}

export const WorkflowSchema = z
  .object({
    id: EntityIdReferenceSchema,
    projectId: EntityIdReferenceSchema.nullable(),
    name: z.string().trim().min(1).max(80),
    description: z.string().trim().min(1).max(500),
    version: z.number().int().min(1),
    steps: z.array(WorkflowStepSchema).min(1),
    createdAt: InstantReferenceSchema,
    updatedAt: InstantReferenceSchema,
  })
  .strict()
  .superRefine(validateWorkflowTopology);

export const WorkflowExportSchema = z
  .object({
    formatVersion: z.literal(1),
    name: z.string().trim().min(1).max(80),
    description: z.string().trim().min(1).max(500),
    version: z.number().int().min(1),
    steps: z.array(WorkflowStepSchema).min(1),
  })
  .strict()
  .superRefine(validateWorkflowTopology);

export const ProjectStatusSchema = z.enum(["active", "archived"]);
export const ProjectRecordSchema = z
  .object({
    id: EntityIdReferenceSchema,
    name: z.string().trim().min(1).max(80),
    canonicalPath: z.string().trim().min(1).max(4_000),
    status: ProjectStatusSchema,
    createdAt: InstantReferenceSchema,
    updatedAt: InstantReferenceSchema,
  })
  .strict();

export const ProgressReportSchema = z
  .object({
    percent: z.number().min(0).max(100),
    completed: z.array(z.string().trim().min(1).max(500)),
    current: z.string().trim().min(1).max(500).nullable(),
    next: z.string().trim().min(1).max(500).nullable(),
    isBlocked: z.boolean(),
    needsUser: z.string().trim().min(1).max(500).nullable(),
  })
  .strict();

export const StepResultMarkerSchema = z
  .object({
    summary: z.string().trim().min(1).max(10_000),
    artifacts: z.array(z.string().trim().min(1).max(4_000)),
    reportedValidation: z.array(z.string().trim().min(1).max(2_000)),
    risks: z.array(z.string().trim().min(1).max(2_000)),
    nextActions: z.array(z.string().trim().min(1).max(2_000)),
  })
  .strict();
export const StepResultSchema = StepResultMarkerSchema.extend({ structured: z.boolean() }).strict();

export const SessionMessageSchema = z
  .object({
    id: EntityIdReferenceSchema,
    taskId: EntityIdReferenceSchema,
    stepRunId: EntityIdReferenceSchema,
    role: z.enum(["user", "assistant", "system"]),
    content: z.string().trim().min(1).max(50_000),
    occurredAt: InstantReferenceSchema,
    piMessageId: z.string().trim().min(1).max(500).nullable().optional(),
  })
  .strict();

export const ToolTimelineEntrySchema = z
  .object({
    title: z.string().trim().min(1).max(500),
    status: z.enum(["pending", "running", "completed", "failed"]),
    occurredAt: InstantReferenceSchema,
  })
  .strict();

export const StepRunSchema = z
  .object({
    id: EntityIdReferenceSchema,
    stepId: EntityIdReferenceSchema,
    attempt: z.number().int().min(1),
    piSessionId: z.string().trim().min(1).max(500).nullable(),
    status: StepStatusSchema,
    progress: ProgressReportSchema.nullable(),
    prompt: z.string().trim().min(1).max(50_000),
    finalSummary: z.string().trim().min(1).max(10_000).nullable(),
    result: StepResultSchema.nullable(),
    artifactPaths: z.array(z.string().trim().min(1).max(4_000)),
    blockedReason: z.string().trim().min(1).max(500).nullable(),
    startedAt: InstantReferenceSchema.nullable(),
    finishedAt: InstantReferenceSchema.nullable(),
    messages: z.array(SessionMessageSchema),
    toolTimeline: z.array(ToolTimelineEntrySchema),
  })
  .strict();

export const DeliverySummarySchema = z
  .object({
    taskGoal: z.string().trim().min(1).max(10_000),
    steps: z.array(
      z
        .object({
          stepId: EntityIdReferenceSchema,
          status: StepStatusSchema,
          summary: z.string().trim().min(1).max(10_000).nullable(),
        })
        .strict(),
    ),
    taskBranch: z.string().trim().min(1).max(500),
    worktreePath: z.string().trim().min(1).max(4_000),
    agentReportedValidation: z.array(z.string().trim().min(1).max(2_000)),
    artifactPaths: z.array(z.string().trim().min(1).max(4_000)),
    remainingIssues: z.array(z.string().trim().min(1).max(2_000)),
    risks: z.array(z.string().trim().min(1).max(2_000)),
    nextSteps: z.array(z.string().trim().min(1).max(2_000)),
    mergeStatus: z.enum(["not_requested", "merged", "conflicted", "failed"]),
  })
  .strict();

export const TaskRecordSchema = z
  .object({
    id: EntityIdReferenceSchema,
    projectId: EntityIdReferenceSchema,
    goal: z.string().trim().min(1).max(10_000),
    targetBranch: z.string().trim().min(1).max(500),
    taskBranch: z.string().trim().min(1).max(500),
    worktreePath: z.string().trim().min(1).max(4_000),
    workflowSnapshot: WorkflowSchema,
    currentStepId: EntityIdReferenceSchema.nullable(),
    status: TaskStatusSchema,
    stepRuns: z.array(StepRunSchema),
    deliverySummary: DeliverySummarySchema.nullable(),
    createdAt: InstantReferenceSchema,
    updatedAt: InstantReferenceSchema,
  })
  .strict();

export const WorkflowDraftMessageSchema = z
  .object({
    role: z.enum(["user", "assistant"]),
    content: z.string().trim().min(1).max(50_000),
    occurredAt: InstantReferenceSchema,
    piMessageId: z.string().trim().min(1).max(500).nullable().optional(),
  })
  .strict();

export const WorkflowProposalSchema = z
  .object({
    name: z.string().trim().min(1).max(80),
    description: z.string().trim().min(1).max(500),
    steps: z.array(WorkflowStepSchema).min(1),
  })
  .strict()
  .superRefine(validateWorkflowTopology);

export const WorkflowDraftSchema = z
  .object({
    id: EntityIdReferenceSchema,
    projectId: EntityIdReferenceSchema,
    model: ModelSelectionSchema,
    thinking: ThinkingLevelSchema,
    profileCommand: z.string().regex(/^\/[a-z0-9:_-]+$/u).nullable(),
    piSessionId: z.string().trim().min(1).max(500).nullable(),
    conversation: z.array(WorkflowDraftMessageSchema),
    proposal: WorkflowProposalSchema.nullable(),
    proposalError: z.string().trim().min(1).max(2_000).nullable(),
    createdAt: InstantReferenceSchema,
    updatedAt: InstantReferenceSchema,
  })
  .strict();

const FactoryDocumentFields = {
  formatVersion: z.literal(1),
  projects: z.array(ProjectRecordSchema),
  workflows: z.array(WorkflowSchema),
  tasks: z.array(TaskRecordSchema),
  drafts: z.array(WorkflowDraftSchema),
} as const;

export const FactoryDocumentSchema = z.object(FactoryDocumentFields).strict();
export const FactorySnapshotSchema = z.object(FactoryDocumentFields).strict();

export const CreateProjectRequestSchema = z
  .object({
    path: z.string().trim().min(1).max(4_000),
  })
  .strict();
export const CreateWorkflowRequestSchema = z
  .object({
    projectId: EntityIdReferenceSchema.nullable(),
    name: z.string().trim().min(1).max(80),
    description: z.string().trim().min(1).max(500),
    steps: z.array(WorkflowStepSchema).min(1),
  })
  .strict()
  .superRefine(validateWorkflowTopology);
export const CreateTaskRequestSchema = z
  .object({
    projectId: EntityIdReferenceSchema,
    goal: z.string().trim().min(1).max(10_000),
    targetBranch: z.string().trim().min(1).max(500),
    workflowSnapshot: WorkflowSchema,
  })
  .strict();
export const ProgressReportRequestSchema = z
  .object({
    taskId: EntityIdReferenceSchema,
    stepRunId: EntityIdReferenceSchema,
    report: ProgressReportSchema,
  })
  .strict();
export const SessionMessageRequestSchema = z
  .object({
    taskId: EntityIdReferenceSchema,
    stepRunId: EntityIdReferenceSchema,
    content: z.string().trim().min(1).max(50_000),
  })
  .strict();
export const MergeTaskRequestSchema = z.object({ taskId: EntityIdReferenceSchema }).strict();
export const WorkflowImportRequestSchema = z
  .object({
    projectId: EntityIdReferenceSchema,
    workflow: WorkflowExportSchema,
  })
  .strict();
export const StartWorkflowDraftRequestSchema = z
  .object({
    projectId: EntityIdReferenceSchema,
    prompt: z.string().trim().min(1).max(10_000),
    model: ModelSelectionSchema,
    thinking: ThinkingLevelSchema,
    profileCommand: z.string().regex(/^\/[a-z0-9:_-]+$/u).nullable(),
  })
  .strict();
export const WorkflowDraftMessageRequestSchema = z.object({ message: z.string().trim().min(1).max(50_000) }).strict();
export const SaveWorkflowDraftRequestSchema = z.object({ name: z.string().trim().min(1).max(80) }).strict();
export const TaskActionRequestSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("approve") }).strict(),
  z.object({ action: z.literal("append"), message: z.string().trim().min(1).max(50_000) }).strict(),
  z.object({ action: z.literal("pause") }).strict(),
  z.object({ action: z.literal("resume") }).strict(),
  z.object({ action: z.literal("skip") }).strict(),
  z.object({ action: z.literal("retry") }).strict(),
  z.object({ action: z.literal("reset") }).strict(),
  z.object({ action: z.literal("return"), stepId: EntityIdReferenceSchema }).strict(),
  z.object({ action: z.literal("cancel") }).strict(),
]);

export type WorkflowStep = z.infer<typeof WorkflowStepSchema>;
export type Workflow = z.infer<typeof WorkflowSchema>;
export type WorkflowExport = z.infer<typeof WorkflowExportSchema>;
export type ProjectRecord = z.infer<typeof ProjectRecordSchema>;
export type ProgressReport = z.infer<typeof ProgressReportSchema>;
export type StepResultMarker = z.infer<typeof StepResultMarkerSchema>;
export type StepResult = z.infer<typeof StepResultSchema>;
export type StepRun = z.infer<typeof StepRunSchema>;
export type DeliverySummary = z.infer<typeof DeliverySummarySchema>;
export type TaskRecord = z.infer<typeof TaskRecordSchema>;
export type SessionMessage = z.infer<typeof SessionMessageSchema>;
export type ToolTimelineEntry = z.infer<typeof ToolTimelineEntrySchema>;
export type WorkflowDraftMessage = z.infer<typeof WorkflowDraftMessageSchema>;
export type WorkflowProposal = z.infer<typeof WorkflowProposalSchema>;
export type WorkflowDraft = z.infer<typeof WorkflowDraftSchema>;
export type FactoryDocument = z.infer<typeof FactoryDocumentSchema>;
export type FactorySnapshot = z.infer<typeof FactorySnapshotSchema>;

export function calculateTaskProgress(task: TaskRecord): number {
  const total = task.workflowSnapshot.steps.reduce((sum, step) => sum + step.weight, 0);
  const earned = task.workflowSnapshot.steps.reduce((sum, step) => {
    const run = task.stepRuns
      .filter((candidate) => candidate.stepId === step.id)
      .sort((left, right) => right.attempt - left.attempt)[0];
    if (run?.status === "completed" || run?.status === "skipped") return sum + step.weight;
    return sum + step.weight * ((run?.progress?.percent ?? 0) / 100);
  }, 0);
  return Math.round((earned / total) * 100);
}
