import type { StepResult, WorkflowStep } from "@sssf/shared";
import { describe, expect, test } from "vitest";
import { PROGRESS_APPENDIX } from "../src/progress-protocol.js";
import { buildStepPrompt } from "../src/prompt-builder.js";

const firstStep: WorkflowStep = {
  id: "step-plan",
  name: "Plan",
  purpose: "Understand the requested change.",
  profileCommand: null,
  model: "inherit",
  thinking: "medium",
  prompt: "Inspect the repository and describe the implementation plan.",
  weight: 50,
  requiresApproval: false,
  handoffStepIds: [],
};

const unrelatedStep: WorkflowStep = {
  ...firstStep,
  id: "step-unrelated",
  name: "Unrelated",
};

const currentStep: WorkflowStep = {
  ...firstStep,
  id: "step-implement",
  name: "Implement",
  purpose: "Implement the approved plan.",
  prompt: "Make the smallest safe change and validate it.",
  handoffStepIds: [firstStep.id],
};

const planResult: StepResult = {
  summary: "The change belongs in the daemon package.",
  artifacts: ["apps/daemon/src/progress-protocol.ts"],
  reportedValidation: ["pnpm typecheck"],
  risks: [],
  nextActions: ["Implement the parser."],
  structured: true,
};

const unrelatedResult: StepResult = {
  ...planResult,
  summary: "This summary must not be handed off.",
};

describe("step prompt builder", () => {
  test("orders selected handoffs by the workflow and excludes transcripts and unrelated results", () => {
    const prompt = buildStepPrompt({
      taskGoal: "Add deterministic progress handoff.",
      projectPath: "/Projects/example; do-not-run",
      taskBranch: "sssf/progress-handoff",
      worktreePath: "/tmp/example-worktree; do-not-run",
      currentStep,
      workflowSteps: [firstStep, unrelatedStep, currentStep],
      priorResults: [
        { stepId: unrelatedStep.id, result: unrelatedResult },
        { stepId: firstStep.id, result: planResult },
      ],
    });

    expect(prompt).toContain("/Projects/example; do-not-run");
    expect(prompt).toContain("/tmp/example-worktree; do-not-run");
    expect(prompt).toContain(planResult.summary);
    expect(prompt).toContain(planResult.artifacts[0]);
    expect(prompt).not.toContain(unrelatedResult.summary);
    expect(prompt).not.toContain("full conversation transcript");
    expect(prompt.indexOf("## Task goal")).toBeLessThan(prompt.indexOf("## Project and worktree"));
    expect(prompt.indexOf("## Project and worktree")).toBeLessThan(prompt.indexOf("## Current step purpose"));
    expect(prompt.indexOf("## Current step purpose")).toBeLessThan(prompt.indexOf("## User-authored step prompt"));
    expect(prompt.indexOf("## User-authored step prompt")).toBeLessThan(prompt.indexOf("## Selected prior results"));
    expect(prompt.indexOf("## Selected prior results")).toBeLessThan(prompt.indexOf(PROGRESS_APPENDIX));
  });
});
