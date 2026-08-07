import { describe, expect, it } from "vitest";
import {
  CreateProjectRequestSchema,
  CreateWorkflowRequestSchema,
  FactoryDocumentSchema,
  ProgressReportSchema,
  SaveWorkflowDraftRequestSchema,
  StartWorkflowDraftRequestSchema,
  StepResultMarkerSchema,
  StepResultSchema,
  StepRunSchema,
  TaskActionRequestSchema,
  TaskRecordSchema,
  WorkflowDraftMessageRequestSchema,
  WorkflowImportRequestSchema,
  WorkflowSchema,
  calculateTaskProgress,
} from "../src/product.js";

const Id = {
  project: "00000000-0000-4000-8000-000000000001",
  workflow: "00000000-0000-4000-8000-000000000002",
  firstStep: "00000000-0000-4000-8000-000000000003",
  secondStep: "00000000-0000-4000-8000-000000000004",
  task: "00000000-0000-4000-8000-000000000005",
  firstRun: "00000000-0000-4000-8000-000000000006",
  secondRun: "00000000-0000-4000-8000-000000000007",
  draft: "00000000-0000-4000-8000-000000000008",
  message: "00000000-0000-4000-8000-000000000009",
} as const;

type WorkflowFixture = {
  id: string;
  projectId: string;
  name: string;
  description: string;
  version: number;
  steps: Array<{
    id: string;
    name: string;
    purpose: string;
    profileCommand: string | null;
    model: string;
    thinking: string;
    prompt: string;
    weight: number;
    requiresApproval: boolean;
    handoffStepIds: string[];
  }>;
  createdAt: string;
  updatedAt: string;
};

function workflowFixture(): WorkflowFixture {
  return {
    id: Id.workflow,
    projectId: Id.project,
    name: "Feature workflow",
    description: "Build and verify a feature.",
    version: 1,
    steps: [
      {
        id: Id.firstStep,
        name: "Build",
        purpose: "Implement the requested change.",
        profileCommand: "/build",
        model: "inherit",
        thinking: "medium",
        prompt: "Implement the requested change.",
        weight: 40,
        requiresApproval: false,
        handoffStepIds: [],
      },
      {
        id: Id.secondStep,
        name: "Verify",
        purpose: "Verify the requested change.",
        profileCommand: "/verify",
        model: "inherit",
        thinking: "medium",
        prompt: "Verify the requested change.",
        weight: 40,
        requiresApproval: false,
        handoffStepIds: [Id.firstStep],
      },
    ],
    createdAt: "2026-08-07T00:00:00.000Z",
    updatedAt: "2026-08-07T00:00:00.000Z",
  };
}

function taskFixture(workflow: unknown, statuses: readonly ["completed", "running"], percents: readonly [number, number]) {
  return {
    id: Id.task,
    projectId: Id.project,
    goal: "Build the feature.",
    targetBranch: "main",
    taskBranch: "sssf/task",
    worktreePath: "/tmp/task",
    workflowSnapshot: workflow,
    currentStepId: Id.secondStep,
    status: "running",
    stepRuns: [
      {
        id: Id.firstRun,
        stepId: Id.firstStep,
        attempt: 1,
        piSessionId: "session-1",
        status: statuses[0],
        progress: { percent: percents[0], completed: [], current: null, next: null, isBlocked: false, needsUser: null },
        prompt: "Implement the requested change.",
        finalSummary: "Implemented.",
        result: null,
        artifactPaths: [],
        blockedReason: null,
        startedAt: "2026-08-07T00:00:00.000Z",
        finishedAt: "2026-08-07T00:01:00.000Z",
        messages: [],
        toolTimeline: [],
      },
      {
        id: Id.secondRun,
        stepId: Id.secondStep,
        attempt: 1,
        piSessionId: "session-2",
        status: statuses[1],
        progress: { percent: percents[1], completed: [], current: "Verifying", next: "Report", isBlocked: false, needsUser: null },
        prompt: "Verify the requested change.",
        finalSummary: null,
        result: null,
        artifactPaths: [],
        blockedReason: null,
        startedAt: "2026-08-07T00:01:00.000Z",
        finishedAt: null,
        messages: [
          {
            id: Id.message,
            taskId: Id.task,
            stepRunId: Id.secondRun,
            role: "assistant",
            content: "I am verifying the change.",
            occurredAt: "2026-08-07T00:01:00.000Z",
            piMessageId: "pi-message-1",
          },
        ],
        toolTimeline: [{ title: "Run tests", status: "completed", occurredAt: "2026-08-07T00:01:01.000Z" }],
      },
    ],
    deliverySummary: null,
    createdAt: "2026-08-07T00:00:00.000Z",
    updatedAt: "2026-08-07T00:01:00.000Z",
  };
}

describe("lightweight Product contract", () => {
  it("decodes a project workflow and calculates weighted task progress", () => {
    const workflow = WorkflowSchema.parse(workflowFixture());
    expect(workflow.steps).toHaveLength(2);
    const task = TaskRecordSchema.parse(taskFixture(workflow, ["completed", "running"], [100, 25]));
    expect(task.workflowSnapshot).toEqual(workflow);
    expect(calculateTaskProgress(task)).toBe(63);
  });

  it("rejects workflow weights of zero", () => {
    const value = workflowFixture();
    const secondStep = value.steps[1];
    if (secondStep === undefined) throw new Error("Workflow fixture must contain a second step.");
    value.steps[1] = { ...secondStep, weight: 0 };
    expect(() => WorkflowSchema.parse(value)).toThrow();
  });

  it("rejects duplicate workflow step IDs", () => {
    const value = workflowFixture();
    const firstStep = value.steps[0];
    if (firstStep === undefined) throw new Error("Workflow fixture must contain a first step.");
    value.steps[1] = { ...firstStep, weight: 40 };
    expect(() => WorkflowSchema.parse(value)).toThrow();
  });

  it("rejects invalid topology in workflow creation requests", () => {
    const value = workflowFixture();
    const secondStep = value.steps[1];
    if (secondStep === undefined) throw new Error("Workflow fixture must contain a second step.");
    value.steps[1] = { ...secondStep, handoffStepIds: [Id.secondStep] };
    expect(() => CreateWorkflowRequestSchema.parse({
      projectId: Id.project,
      name: value.name,
      description: value.description,
      steps: value.steps,
    })).toThrow();
    value.steps[1] = { ...secondStep, handoffStepIds: ["00000000-0000-4000-8000-000000000010"] };
    expect(() => CreateWorkflowRequestSchema.parse({
      projectId: Id.project,
      name: value.name,
      description: value.description,
      steps: value.steps,
    })).toThrow();
  });

  it("rejects progress percentages above 100", () => {
    expect(() => ProgressReportSchema.parse({ percent: 101, completed: [], current: null, next: null, isBlocked: false, needsUser: null })).toThrow();
  });

  it("decodes structured step result markers", () => {
    const marker = {
      summary: "Implemented the requested change.",
      artifacts: ["packages/shared/src/product.ts"],
      reportedValidation: ["pnpm typecheck"],
      risks: [],
      nextActions: ["Review the change."],
    };
    expect(StepResultMarkerSchema.parse(marker)).toEqual(marker);
    expect(StepResultSchema.parse({ ...marker, structured: true })).toMatchObject({ structured: true, summary: marker.summary });
  });

  it("decodes workflow and task-control request bodies", () => {
    const workflow = workflowFixture();
    const workflowExport = {
      formatVersion: 1,
      name: workflow.name,
      description: workflow.description,
      version: workflow.version,
      steps: workflow.steps,
    };
    expect(WorkflowImportRequestSchema.parse({ projectId: Id.project, workflow: workflowExport })).toMatchObject({
      projectId: Id.project,
      workflow: { formatVersion: 1, name: workflow.name },
    });
    const { formatVersion: _, ...workflowWithoutVersion } = workflowExport;
    expect(WorkflowImportRequestSchema.safeParse({ projectId: Id.project, workflow: workflowWithoutVersion }).success).toBe(false);
    expect(WorkflowImportRequestSchema.safeParse({ projectId: Id.project, workflow: { ...workflowExport, formatVersion: 2 } }).success)
      .toBe(false);
    expect(CreateProjectRequestSchema.parse({ path: "/tmp/project" })).toEqual({ path: "/tmp/project" });
    expect(CreateProjectRequestSchema.safeParse({ path: "/tmp/project", name: "Project", canonicalPath: "/tmp/project" }).success).toBe(false);
    expect(StartWorkflowDraftRequestSchema.parse({
      projectId: Id.project,
      prompt: "Design a feature workflow.",
      model: "inherit",
      thinking: "medium",
      profileCommand: "/build",
    })).toMatchObject({ projectId: Id.project });
    expect(WorkflowDraftMessageRequestSchema.parse({ message: "Make the verification step stricter." })).toMatchObject({
      message: "Make the verification step stricter.",
    });
    expect(SaveWorkflowDraftRequestSchema.parse({ name: workflow.name })).toEqual({ name: workflow.name });
    expect(SaveWorkflowDraftRequestSchema.safeParse({
      name: workflow.name,
      proposal: { name: workflow.name, description: workflow.description, steps: workflow.steps },
    }).success).toBe(false);
    expect(TaskActionRequestSchema.parse({ action: "approve" })).toMatchObject({ action: "approve" });
    expect(TaskActionRequestSchema.parse({ action: "append", message: "Continue with the current approach." })).toMatchObject({ action: "append" });
    expect(TaskActionRequestSchema.parse({ action: "return", stepId: Id.firstStep })).toMatchObject({ action: "return" });
    for (const action of ["pause", "resume", "skip", "retry", "reset", "cancel"] as const) {
      expect(TaskActionRequestSchema.parse({ action })).toMatchObject({ action });
    }
  });

  it("starts with an empty, versioned factory document", () => {
    expect(FactoryDocumentSchema.parse({ formatVersion: 1, projects: [], workflows: [], tasks: [], drafts: [] })).toMatchObject({
      formatVersion: 1,
    });
  });

  it("persists workflow draft conversations and step-run session detail", () => {
    const workflow = workflowFixture();
    const stepRun = taskFixture(workflow, ["completed", "running"], [100, 25]).stepRuns[1];
    if (stepRun === undefined) throw new Error("Task fixture must contain a second step run.");
    expect(StepRunSchema.parse(stepRun)).toMatchObject({
      messages: [{ role: "assistant", piMessageId: "pi-message-1" }],
      toolTimeline: [{ title: "Run tests", status: "completed" }],
    });
    expect(FactoryDocumentSchema.parse({
      formatVersion: 1,
      projects: [],
      workflows: [],
      tasks: [],
      drafts: [
        {
          id: Id.draft,
          projectId: Id.project,
          model: "inherit",
          thinking: "medium",
          profileCommand: "/build",
          piSessionId: "draft-session",
          conversation: [{ role: "user", content: "Design a feature workflow.", occurredAt: "2026-08-07T00:00:00.000Z" }],
          proposal: { name: workflow.name, description: workflow.description, steps: workflow.steps },
          proposalError: null,
          createdAt: "2026-08-07T00:00:00.000Z",
          updatedAt: "2026-08-07T00:00:00.000Z",
        },
      ],
    }).drafts).toHaveLength(1);
  });
});
