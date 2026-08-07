import type { StepResult, WorkflowStep } from "@sssf/shared";
import { PROGRESS_APPENDIX } from "./progress-protocol.js";

export interface BuildStepPromptInput {
  readonly taskGoal: string;
  readonly projectPath: string;
  readonly taskBranch: string;
  readonly worktreePath: string;
  readonly currentStep: WorkflowStep;
  readonly workflowSteps: readonly WorkflowStep[];
  readonly priorResults: readonly PriorStepResult[];
}

export interface PriorStepResult {
  readonly stepId: string;
  readonly result: StepResult;
}

export function buildStepPrompt(input: BuildStepPromptInput): string {
  const selectedResults = input.workflowSteps.flatMap((step) => {
    if (!input.currentStep.handoffStepIds.includes(step.id)) return [];
    const prior = input.priorResults.find((candidate) => candidate.stepId === step.id);
    return prior === undefined ? [] : [{ step, result: prior.result }];
  });
  const handoff = selectedResults.length === 0
    ? "None."
    : selectedResults.map(({ step, result }) => formatHandoff(step, result)).join("\n\n");

  return [
    "## Task goal",
    input.taskGoal,
    "## Project and worktree",
    `Project path: ${input.projectPath}`,
    `Task branch: ${input.taskBranch}`,
    `Worktree path: ${input.worktreePath}`,
    "## Current step purpose",
    input.currentStep.purpose,
    "## User-authored step prompt",
    input.currentStep.prompt,
    "## Selected prior results",
    handoff,
    PROGRESS_APPENDIX,
  ].join("\n\n");
}

function formatHandoff(step: WorkflowStep, result: StepResult): string {
  const artifacts = result.artifacts.length === 0 ? "Artifacts: none." : `Artifacts:\n${result.artifacts.map((path) => `- ${path}`).join("\n")}`;
  return [`### ${step.name}`, `Summary: ${result.summary}`, artifacts].join("\n");
}
