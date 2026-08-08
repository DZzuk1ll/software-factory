import {
  CreateProjectRequestSchema,
  CreateTaskRequestSchema,
  CreateWorkflowRequestSchema,
  EntityIdSchema,
  type FactorySnapshot,
  FactorySnapshotSchema,
  SaveWorkflowDraftRequestSchema,
  type SessionMessage,
  SessionMessageSchema,
  StartWorkflowDraftRequestSchema,
  type StepRun,
  TaskActionRequestSchema,
  type TaskRecord,
  type Workflow,
  WorkflowDraftMessageRequestSchema,
  WorkflowExportSchema,
  WorkflowImportRequestSchema,
  type WorkflowStep,
} from "@sssf/shared";
import { ApiResponseError, type PiCapabilities, type ProductApi } from "./api.js";

const SEED_TIME = "2026-08-08T07:30:00.000Z";

export function createPreviewProductApi(): ProductApi {
  let state = seedSnapshot();

  const snapshot = (): FactorySnapshot => FactorySnapshotSchema.parse(state);
  const commit = (next: FactorySnapshot): FactorySnapshot => {
    state = FactorySnapshotSchema.parse(next);
    return snapshot();
  };
  const updateTask = (taskId: string, update: (task: TaskRecord) => TaskRecord): FactorySnapshot => {
    const id = EntityIdSchema.parse(taskId);
    requireTask(state, id);
    return commit({
      ...state,
      tasks: state.tasks.map((task) => task.id === id ? update(task) : task),
    });
  };
  const action = (taskId: string, input: unknown): FactorySnapshot => {
    const request = TaskActionRequestSchema.parse(input);
    switch (request.action) {
      case "approve":
        return updateTask(taskId, (task) => {
          const run = requireActionRun(task);
          const step = requireStep(task, run.stepId);
          if (task.status !== "awaiting_user" || run.status !== "awaiting_user" || !step.requiresApproval) {
            throw previewError("task.not-awaiting-approval", "任务当前没有等待步骤审批。");
          }
          return advance(task, run, "completed");
        });
      case "append":
        return updateTask(taskId, (task) => {
          const run = requireActionRun(task);
          const message = sessionMessage(task.id, run.id, "user", request.message);
          return replaceRun({ ...task, status: "running", updatedAt: instant() }, {
            ...run,
            status: "running",
            blockedReason: null,
            finishedAt: null,
            messages: [...run.messages, message],
          });
        });
      case "pause":
        return updateTask(taskId, (task) => {
          const run = requireActionRun(task);
          if (task.status !== "running" || run.status !== "running") {
            throw previewError("task.not-running", "任务当前没有运行中的步骤。");
          }
          return replaceRun({ ...task, status: "awaiting_user", updatedAt: instant() }, {
            ...run,
            status: "awaiting_user",
            blockedReason: "由用户暂停",
          });
        });
      case "resume":
        return updateTask(taskId, (task) => {
          const run = requireActionRun(task);
          if (task.status !== "awaiting_user" && task.status !== "interrupted") {
            throw previewError("task.not-paused", "任务当前不可恢复。");
          }
          return replaceRun({ ...task, status: "running", updatedAt: instant() }, {
            ...run,
            status: "running",
            blockedReason: null,
            finishedAt: null,
          });
        });
      case "skip":
        return updateTask(taskId, (task) => advance(task, requireActionRun(task), "skipped"));
      case "retry":
        return updateTask(taskId, (task) => {
          const run = requireActionRun(task);
          if (run.status === "running") throw previewError("task.already-running", "当前步骤仍在运行。");
          return replaceRun({
            ...task,
            currentStepId: run.stepId,
            status: "running",
            deliverySummary: null,
            updatedAt: instant(),
          }, {
            ...run,
            status: "running",
            progress: null,
            finalSummary: null,
            result: null,
            artifactPaths: [],
            blockedReason: null,
            finishedAt: null,
          });
        });
      case "reset":
        return updateTask(taskId, (task) => resetRun(task, requireActionRun(task)));
      case "return":
        return updateTask(taskId, (task) => returnToStep(task, request.stepId));
      case "cancel":
        return updateTask(taskId, (task) => {
          const run = requireActionRun(task);
          return replaceRun({ ...task, status: "cancelled", currentStepId: null, updatedAt: instant() }, {
            ...run,
            status: "cancelled",
            finishedAt: instant(),
          });
        });
    }
  };

  return {
    getFactorySnapshot: async () => snapshot(),
    addProject: async (path) => {
      const input = CreateProjectRequestSchema.parse({ path });
      if (state.projects.some((project) => project.canonicalPath === input.path)) {
        throw previewError("project.already-exists", "这个本地项目已经添加。");
      }
      const name = input.path.split(/[\\/]/u).filter((part) => part.length > 0).at(-1) ?? input.path;
      const createdAt = instant();
      return commit({
        ...state,
        projects: [...state.projects, {
          id: newId(),
          name: name.slice(0, 80),
          canonicalPath: input.path,
          status: "active",
          createdAt,
          updatedAt: createdAt,
        }],
      });
    },
    getPiCapabilities: async (projectId) => {
      requireProject(state, EntityIdSchema.parse(projectId));
      return previewCapabilities();
    },
    createWorkflow: async (input) => {
      const request = CreateWorkflowRequestSchema.parse(input);
      if (request.projectId !== null) requireProject(state, request.projectId);
      const createdAt = instant();
      return commit({
        ...state,
        workflows: [...state.workflows, {
          ...request,
          id: newId(),
          version: 1,
          createdAt,
          updatedAt: createdAt,
        }],
      });
    },
    updateWorkflow: async (workflowId, input) => {
      const id = EntityIdSchema.parse(workflowId);
      const request = CreateWorkflowRequestSchema.parse(input);
      const current = requireWorkflow(state, id);
      if (request.projectId !== null) requireProject(state, request.projectId);
      return commit({
        ...state,
        workflows: state.workflows.map((workflow) => workflow.id === id ? {
          ...request,
          id,
          version: current.version + 1,
          createdAt: current.createdAt,
          updatedAt: instant(),
        } : workflow),
      });
    },
    importWorkflow: async (input) => {
      const request = WorkflowImportRequestSchema.parse(input);
      requireProject(state, request.projectId);
      const createdAt = instant();
      return commit({
        ...state,
        workflows: [...state.workflows, {
          id: newId(),
          projectId: request.projectId,
          name: request.workflow.name,
          description: request.workflow.description,
          version: request.workflow.version,
          steps: request.workflow.steps,
          createdAt,
          updatedAt: createdAt,
        }],
      });
    },
    exportWorkflow: async (workflowId) => {
      const workflow = requireWorkflow(state, EntityIdSchema.parse(workflowId));
      return WorkflowExportSchema.parse({
        formatVersion: 1,
        name: workflow.name,
        description: workflow.description,
        version: workflow.version,
        steps: workflow.steps,
      });
    },
    startWorkflowDraft: async (input) => {
      const request = StartWorkflowDraftRequestSchema.parse(input);
      requireProject(state, request.projectId);
      if (state.drafts.some((draft) => draft.projectId === request.projectId)) {
        throw previewError("draft.already-exists", "这个项目已有一份工作流草案。");
      }
      const createdAt = instant();
      const steps = draftSteps();
      return commit({
        ...state,
        drafts: [...state.drafts, {
          id: newId(),
          projectId: request.projectId,
          model: request.model,
          thinking: request.thinking,
          profileCommand: request.profileCommand,
          piSessionId: `preview-draft-${createdAt}`,
          conversation: [
            { role: "user", content: request.prompt, occurredAt: createdAt },
            { role: "assistant", content: "已将目标整理为范围确认、实现和交付验证三个轻量步骤。", occurredAt: createdAt },
          ],
          proposal: {
            name: "项目交付工作流",
            description: request.prompt.slice(0, 500),
            steps,
          },
          proposalError: null,
          createdAt,
          updatedAt: createdAt,
        }],
      });
    },
    continueWorkflowDraft: async (draftId, message) => {
      const id = EntityIdSchema.parse(draftId);
      const request = WorkflowDraftMessageRequestSchema.parse({ message });
      requireDraft(state, id);
      const occurredAt = instant();
      return commit({
        ...state,
        drafts: state.drafts.map((draft) => draft.id === id ? {
          ...draft,
          conversation: [
            ...draft.conversation,
            { role: "user", content: request.message, occurredAt },
            { role: "assistant", content: "提案已吸收这条要求，你仍可直接编辑每个步骤后保存。", occurredAt },
          ],
          updatedAt: occurredAt,
        } : draft),
      });
    },
    saveWorkflowDraft: async (draftId, name) => {
      const id = EntityIdSchema.parse(draftId);
      const request = SaveWorkflowDraftRequestSchema.parse({ name });
      const draft = requireDraft(state, id);
      if (draft.proposal === null) throw previewError("draft.no-proposal", "草案还没有可保存的工作流提案。");
      const createdAt = instant();
      return commit({
        ...state,
        workflows: [...state.workflows, {
          id: newId(),
          projectId: draft.projectId,
          name: request.name,
          description: draft.proposal.description,
          version: 1,
          steps: draft.proposal.steps,
          createdAt,
          updatedAt: createdAt,
        }],
        drafts: state.drafts.filter((candidate) => candidate.id !== id),
      });
    },
    discardWorkflowDraft: async (draftId) => {
      const id = EntityIdSchema.parse(draftId);
      requireDraft(state, id);
      return commit({ ...state, drafts: state.drafts.filter((draft) => draft.id !== id) });
    },
    createTask: async (input) => {
      const request = CreateTaskRequestSchema.parse(input);
      const project = requireProject(state, request.projectId);
      const createdAt = instant();
      const taskId = newId();
      const firstStep = request.workflowSnapshot.steps[0];
      if (firstStep === undefined) throw previewError("workflow.no-steps", "工作流没有可运行步骤。");
      const task: TaskRecord = {
        id: taskId,
        projectId: request.projectId,
        goal: request.goal,
        targetBranch: request.targetBranch,
        taskBranch: `sssf/${branchSlug(request.goal)}-${taskId.slice(0, 8)}`,
        worktreePath: `${project.canonicalPath}/.sssf/worktrees/${taskId.slice(0, 8)}`,
        workflowSnapshot: request.workflowSnapshot,
        currentStepId: firstStep.id,
        status: "running",
        stepRuns: [freshRun(taskId, firstStep, 1)],
        deliverySummary: null,
        createdAt,
        updatedAt: createdAt,
      };
      return commit({ ...state, tasks: [task, ...state.tasks] });
    },
    approveTask: async (taskId) => action(taskId, { action: "approve" }),
    appendInstruction: async (taskId, message) => action(taskId, { action: "append", message }),
    pauseTask: async (taskId) => action(taskId, { action: "pause" }),
    resumeTask: async (taskId) => action(taskId, { action: "resume" }),
    skipTask: async (taskId) => action(taskId, { action: "skip" }),
    retryTask: async (taskId) => action(taskId, { action: "retry" }),
    resetTask: async (taskId) => action(taskId, { action: "reset" }),
    returnTask: async (taskId, stepId) => action(taskId, { action: "return", stepId }),
    cancelTask: async (taskId) => action(taskId, { action: "cancel" }),
    getStepMessages: async (taskId, stepRunId) => {
      const task = requireTask(state, EntityIdSchema.parse(taskId));
      const runId = EntityIdSchema.parse(stepRunId);
      const run = task.stepRuns.find((candidate) => candidate.id === runId);
      if (run === undefined) throw previewError("step-run.not-found", "步骤运行记录不存在。");
      return SessionMessageSchema.array().parse(run.messages);
    },
    mergeTask: async (taskId) => updateTask(taskId, (task) => {
      if (task.status !== "delivery_ready" || task.deliverySummary === null) {
        throw previewError("task.not-deliverable", "任务还没有准备好合并。");
      }
      return {
        ...task,
        status: "merged",
        deliverySummary: { ...task.deliverySummary, mergeStatus: "merged" },
        updatedAt: instant(),
      };
    }),
  };
}

function seedSnapshot(): FactorySnapshot {
  const projects = [
    project(1, "SSSF", "/Users/demo/Projects/sssf"),
    project(2, "Commerce API", "/Users/demo/Projects/commerce-api"),
    project(3, "Admin Web", "/Users/demo/Projects/admin-web"),
    project(4, "Mobile App", "/Users/demo/Projects/mobile-app"),
  ];
  const workflows = [
    workflow(10, null, "标准交付", "适用于任意项目的轻量实现与验证流程。", 20),
    workflow(11, projects[0]?.id ?? seedId(1), "Alpha 前端交付", "先确认范围，再实现交互并完成浏览器验收。", 30),
    workflow(12, projects[1]?.id ?? seedId(2), "API 变更", "实现兼容的服务端变更并验证边界。", 40),
    workflow(13, projects[2]?.id ?? seedId(3), "后台功能", "完成后台能力、权限检查与交付。", 50),
    workflow(14, projects[3]?.id ?? seedId(4), "移动端修复", "定位问题、实施修复并完成回归。", 60),
  ];
  const projectWorkflows = workflows.slice(1);
  const workflowAt = (index: number): Workflow => {
    const selected = projectWorkflows[index];
    if (selected === undefined) throw new Error("Preview workflow seed is incomplete.");
    return selected;
  };
  return FactorySnapshotSchema.parse({
    formatVersion: 1,
    projects,
    workflows,
    tasks: [
      seededTask(0, projects[0]?.id ?? seedId(1), workflowAt(0), "补齐 Alpha 前端页面", "awaiting_user", 72),
      seededTask(1, projects[1]?.id ?? seedId(2), workflowAt(1), "退款状态机幂等保护", "interrupted", 46),
      seededTask(2, projects[3]?.id ?? seedId(4), workflowAt(3), "统一推送通知接入", "failed", 31),
      seededTask(3, projects[2]?.id ?? seedId(3), workflowAt(2), "权限矩阵编辑器", "running", 58),
      seededTask(4, projects[1]?.id ?? seedId(2), workflowAt(1), "订单导出限流", "running", 82),
      seededTask(5, projects[0]?.id ?? seedId(1), workflowAt(0), "会话事件分页读取", "running", 24),
      seededTask(6, projects[1]?.id ?? seedId(2), workflowAt(1), "对账批次重试", "delivery_ready", 100),
      seededTask(7, projects[2]?.id ?? seedId(3), workflowAt(2), "管理员审计日志", "merged", 100),
      seededTask(8, projects[3]?.id ?? seedId(4), workflowAt(3), "旧版登录页迁移", "cancelled", 12),
    ],
    drafts: [],
  });
}

function project(serial: number, name: string, canonicalPath: string) {
  return {
    id: seedId(serial),
    name,
    canonicalPath,
    status: "active" as const,
    createdAt: SEED_TIME,
    updatedAt: SEED_TIME,
  };
}

function workflow(serial: number, projectId: string | null, name: string, description: string, stepOffset: number): Workflow {
  return {
    id: seedId(serial),
    projectId,
    name,
    description,
    version: 1,
    steps: workflowSteps(stepOffset),
    createdAt: SEED_TIME,
    updatedAt: SEED_TIME,
  };
}

function workflowSteps(offset: number): WorkflowStep[] {
  const scopeId = seedId(offset);
  const implementationId = seedId(offset + 1);
  return [
    {
      id: scopeId,
      name: "范围确认",
      purpose: "确认目标、约束和现有实现。",
      profileCommand: "/product",
      model: "inherit",
      thinking: "high",
      prompt: "阅读仓库约束，确认本次交付范围。",
      weight: 20,
      requiresApproval: false,
      handoffStepIds: [],
    },
    {
      id: implementationId,
      name: "实现",
      purpose: "在批准范围内完成真实实现。",
      profileCommand: "/frontend",
      model: "openai/gpt-5",
      thinking: "high",
      prompt: "按已确认范围完成实现并运行局部检查。",
      weight: 55,
      requiresApproval: true,
      handoffStepIds: [scopeId],
    },
    {
      id: seedId(offset + 2),
      name: "验证交付",
      purpose: "运行门禁并整理交付报告。",
      profileCommand: "/verify",
      model: "inherit",
      thinking: "medium",
      prompt: "运行完整验证并报告产物和风险。",
      weight: 25,
      requiresApproval: false,
      handoffStepIds: [scopeId, implementationId],
    },
  ];
}

type PreviewTaskStatus = "running" | "awaiting_user" | "interrupted" | "delivery_ready" | "merged" | "failed" | "cancelled";

function seededTask(
  index: number,
  projectId: string,
  workflowSnapshot: Workflow,
  goal: string,
  status: PreviewTaskStatus,
  percent: number,
): TaskRecord {
  const taskId = seedId(100 + index);
  const steps = workflowSnapshot.steps;
  const completedRuns = status === "delivery_ready" || status === "merged"
    ? steps.map((step, stepIndex) => seededRun(index, taskId, step, stepIndex, "completed", 100))
    : [];
  const currentStep = steps[status === "cancelled" ? 0 : 1];
  if (currentStep === undefined) throw new Error("Preview workflow requires at least two steps.");
  const firstStep = steps[0];
  if (firstStep === undefined) throw new Error("Preview workflow requires a first step.");
  const activeStatus = status === "awaiting_user"
    ? "awaiting_user"
    : status === "interrupted"
      ? "interrupted"
      : status === "failed"
        ? "failed"
        : status === "cancelled"
          ? "cancelled"
          : "running";
  const stepRuns = completedRuns.length > 0
    ? completedRuns
    : status === "cancelled"
      ? [seededRun(index, taskId, firstStep, 0, activeStatus, percent)]
      : [
          seededRun(index, taskId, firstStep, 0, "completed", 100),
          seededRun(index, taskId, currentStep, 1, activeStatus, percent),
        ];
  const taskBranch = `sssf/${branchSlug(goal)}-${String(index + 1)}`;
  const worktreePath = `/Users/demo/.sssf/worktrees/task-${String(index + 1)}`;
  const deliverySummary = status === "delivery_ready" || status === "merged"
    ? delivery(goal, taskBranch, worktreePath, workflowSnapshot, status === "merged" ? "merged" : "not_requested")
    : null;
  return {
    id: taskId,
    projectId,
    goal,
    targetBranch: "main",
    taskBranch,
    worktreePath,
    workflowSnapshot,
    currentStepId: deliverySummary === null && status !== "cancelled" ? currentStep.id : null,
    status,
    stepRuns,
    deliverySummary,
    createdAt: SEED_TIME,
    updatedAt: new Date(Date.parse(SEED_TIME) + index * 60_000).toISOString(),
  };
}

function seededRun(
  taskIndex: number,
  taskId: string,
  step: WorkflowStep,
  stepIndex: number,
  status: StepRun["status"],
  percent: number,
): StepRun {
  const runId = seedId(300 + taskIndex * 4 + stepIndex);
  const complete = status === "completed";
  const awaiting = status === "awaiting_user";
  const failed = status === "failed";
  return {
    id: runId,
    stepId: step.id,
    attempt: 1,
    piSessionId: `preview-${String(taskIndex + 1)}-${String(stepIndex + 1)}`,
    status,
    progress: {
      percent,
      completed: complete ? [`${step.name}已完成`] : ["已读取仓库约束", "已完成主要修改"],
      current: complete ? null : failed ? "局部检查失败" : awaiting ? "等待设计确认" : "正在完成剩余工作",
      next: complete ? null : failed ? "修复失败用例后重试" : awaiting ? "批准后进入验证" : "运行局部检查",
      isBlocked: failed,
      needsUser: awaiting ? "确认当前视觉与交互方向" : null,
    },
    prompt: step.prompt,
    finalSummary: complete || awaiting ? `${step.name}已完成。` : null,
    result: complete || awaiting ? {
      summary: `${step.name}已完成。`,
      artifacts: ["apps/web/src"],
      reportedValidation: ["pnpm --filter @sssf/web test"],
      risks: [],
      nextActions: ["继续下一步骤"],
      structured: true,
    } : null,
    artifactPaths: complete || awaiting ? ["apps/web/src"] : [],
    blockedReason: failed ? "1 个浏览器回归用例失败" : status === "interrupted" ? "Daemon 重启后等待恢复" : null,
    startedAt: SEED_TIME,
    finishedAt: complete || status === "failed" || status === "interrupted" || status === "cancelled" ? SEED_TIME : null,
    messages: [
      sessionMessage(taskId, runId, "user", step.prompt, seedId(500 + taskIndex * 4 + stepIndex)),
      sessionMessage(taskId, runId, "assistant", complete ? `${step.name}已完成，并记录了验证结果。` : "正在处理当前步骤，进度会持续更新。", seedId(600 + taskIndex * 4 + stepIndex)),
    ],
    toolTimeline: [
      { title: "读取仓库上下文", status: "completed", occurredAt: SEED_TIME },
      { title: complete ? "运行局部验证" : "更新实现", status: complete ? "completed" : failed ? "failed" : "running", occurredAt: SEED_TIME },
    ],
  };
}

function freshRun(taskId: string, step: WorkflowStep, attempt: number): StepRun {
  const startedAt = instant();
  const runId = newId();
  return {
    id: runId,
    stepId: step.id,
    attempt,
    piSessionId: `preview-${newId()}`,
    status: "running",
    progress: { percent: 5, completed: ["已创建隔离工作树"], current: "读取仓库上下文", next: "开始实现", isBlocked: false, needsUser: null },
    prompt: step.prompt,
    finalSummary: null,
    result: null,
    artifactPaths: [],
    blockedReason: null,
    startedAt,
    finishedAt: null,
    messages: [sessionMessage(taskId, runId, "user", step.prompt)],
    toolTimeline: [{ title: "创建任务工作树", status: "completed", occurredAt: startedAt }],
  };
}

function sessionMessage(
  taskId: string,
  stepRunId: string,
  role: SessionMessage["role"],
  content: string,
  id = newId(),
): SessionMessage {
  return SessionMessageSchema.parse({ id, taskId, stepRunId, role, content, occurredAt: instant(), piMessageId: null });
}

function advance(task: TaskRecord, run: StepRun, status: "completed" | "skipped"): TaskRecord {
  const stepIndex = task.workflowSnapshot.steps.findIndex((step) => step.id === run.stepId);
  if (stepIndex < 0) throw previewError("workflow.step-not-found", "当前步骤不在任务工作流中。");
  const updated = replaceRun(task, {
    ...run,
    status,
    progress: { percent: 100, completed: [`${requireStep(task, run.stepId).name}已${status === "skipped" ? "跳过" : "完成"}`], current: null, next: null, isBlocked: false, needsUser: null },
    finalSummary: status === "skipped" ? "用户选择跳过此步骤。" : run.finalSummary ?? "步骤已完成。",
    finishedAt: instant(),
  });
  const nextStep = task.workflowSnapshot.steps[stepIndex + 1];
  if (nextStep !== undefined) {
    return {
      ...updated,
      currentStepId: nextStep.id,
      status: "running",
      stepRuns: [...updated.stepRuns, freshRun(task.id, nextStep, nextAttempt(updated, nextStep.id))],
      deliverySummary: null,
      updatedAt: instant(),
    };
  }
  const summary = delivery(task.goal, task.taskBranch, task.worktreePath, task.workflowSnapshot, "not_requested", updated.stepRuns);
  return { ...updated, currentStepId: null, status: "delivery_ready", deliverySummary: summary, updatedAt: instant() };
}

function resetRun(task: TaskRecord, run: StepRun): TaskRecord {
  const step = requireStep(task, run.stepId);
  const cancelled = replaceRun(task, { ...run, status: "cancelled", finishedAt: instant() });
  return {
    ...cancelled,
    currentStepId: step.id,
    status: "running",
    deliverySummary: null,
    stepRuns: [...cancelled.stepRuns, freshRun(task.id, step, nextAttempt(task, step.id))],
    updatedAt: instant(),
  };
}

function returnToStep(task: TaskRecord, stepId: string): TaskRecord {
  const selectedId = EntityIdSchema.parse(stepId);
  const stepIndex = task.workflowSnapshot.steps.findIndex((step) => step.id === selectedId);
  const step = task.workflowSnapshot.steps[stepIndex];
  if (stepIndex < 0 || step === undefined) throw previewError("workflow.step-not-found", "选择的工作流步骤不存在。");
  if (!task.stepRuns.some((run) => run.stepId === selectedId)) {
    throw previewError("task.step-not-run", "不能返回到尚未运行的步骤。");
  }
  const invalidated = new Set(task.workflowSnapshot.steps.slice(stepIndex).map((candidate) => candidate.id));
  const finishedAt = instant();
  const runs = task.stepRuns.map((run) => invalidated.has(run.stepId) ? { ...run, status: "cancelled" as const, finishedAt } : run);
  return {
    ...task,
    currentStepId: selectedId,
    status: "running",
    deliverySummary: null,
    stepRuns: [...runs, freshRun(task.id, step, nextAttempt(task, selectedId))],
    updatedAt: finishedAt,
  };
}

function replaceRun(task: TaskRecord, replacement: StepRun): TaskRecord {
  return {
    ...task,
    stepRuns: task.stepRuns.map((run) => run.id === replacement.id ? replacement : run),
    updatedAt: instant(),
  };
}

function delivery(
  taskGoal: string,
  taskBranch: string,
  worktreePath: string,
  workflowSnapshot: Workflow,
  mergeStatus: "not_requested" | "merged",
  runs?: readonly StepRun[],
) {
  return {
    taskGoal,
    steps: workflowSnapshot.steps.map((step) => {
      const run = runs?.filter((candidate) => candidate.stepId === step.id).sort((left, right) => right.attempt - left.attempt)[0];
      return { stepId: step.id, status: run?.status ?? "completed" as const, summary: run?.finalSummary ?? `${step.name}已完成。` };
    }),
    taskBranch,
    worktreePath,
    agentReportedValidation: ["pnpm --filter @sssf/web test", "pnpm check"],
    artifactPaths: ["apps/web/dist"],
    remainingIssues: [],
    risks: [],
    nextSteps: mergeStatus === "merged" ? ["已合并到目标分支"] : ["复核交付摘要", "合并到目标分支"],
    mergeStatus,
  };
}

function draftSteps(): WorkflowStep[] {
  const steps = workflowSteps(100);
  const ids = new Map(steps.map((step) => [step.id, newId()]));
  return steps.map((step) => ({
    ...step,
    id: ids.get(step.id) ?? step.id,
    handoffStepIds: step.handoffStepIds.map((handoffId) => ids.get(handoffId) ?? handoffId),
  }));
}

function previewCapabilities(): PiCapabilities {
  return {
    commands: [
      { name: "/frontend", description: "前端实现", source: "skill", location: "user" },
      { name: "/verify", description: "交付前验证", source: "prompt", location: "project" },
      { name: "/product", description: "产品范围确认", source: "extension", location: "user" },
    ],
    models: [
      { id: "gpt-5", name: "GPT-5", provider: "openai" },
      { id: "gpt-5-mini", name: "GPT-5 mini", provider: "openai" },
    ],
    thinkingLevels: ["off", "minimal", "low", "medium", "high", "xhigh", "max"],
    currentModel: { provider: "openai", id: "gpt-5" },
    thinking: "high",
    sessionFile: "/Users/demo/.pi/preview-session.jsonl",
  };
}

function requireProject(snapshot: FactorySnapshot, projectId: string) {
  const project = snapshot.projects.find((candidate) => candidate.id === projectId);
  if (project === undefined) throw previewError("project.not-found", "项目不存在。");
  return project;
}

function requireWorkflow(snapshot: FactorySnapshot, workflowId: string): Workflow {
  const workflow = snapshot.workflows.find((candidate) => candidate.id === workflowId);
  if (workflow === undefined) throw previewError("workflow.not-found", "工作流不存在。");
  return workflow;
}

function requireDraft(snapshot: FactorySnapshot, draftId: string) {
  const draft = snapshot.drafts.find((candidate) => candidate.id === draftId);
  if (draft === undefined) throw previewError("draft.not-found", "工作流草案不存在。");
  return draft;
}

function requireTask(snapshot: FactorySnapshot, taskId: string): TaskRecord {
  const task = snapshot.tasks.find((candidate) => candidate.id === taskId);
  if (task === undefined) throw previewError("task.not-found", "任务不存在。");
  return task;
}

function requireStep(task: TaskRecord, stepId: string): WorkflowStep {
  const step = task.workflowSnapshot.steps.find((candidate) => candidate.id === stepId);
  if (step === undefined) throw previewError("workflow.step-not-found", "任务步骤不存在。");
  return step;
}

function requireActionRun(task: TaskRecord): StepRun {
  const run = task.currentStepId === null
    ? task.stepRuns.at(-1)
    : task.stepRuns.filter((candidate) => candidate.stepId === task.currentStepId).sort((left, right) => right.attempt - left.attempt)[0];
  if (run === undefined) throw previewError("step-run.not-found", "任务没有可操作的步骤运行记录。");
  return run;
}

function nextAttempt(task: TaskRecord, stepId: string): number {
  return Math.max(0, ...task.stepRuns.filter((run) => run.stepId === stepId).map((run) => run.attempt)) + 1;
}

function branchSlug(goal: string): string {
  const slug = goal.trim().toLowerCase().replace(/[^a-z0-9\p{L}]+/gu, "-").replace(/^-|-$/gu, "").slice(0, 32);
  return slug.length === 0 ? "task" : slug;
}

function seedId(serial: number): string {
  return EntityIdSchema.parse(`10000000-0000-4000-8000-${String(serial).padStart(12, "0")}`);
}

function newId(): string {
  return EntityIdSchema.parse(crypto.randomUUID());
}

function instant(): string {
  return new Date().toISOString();
}

function previewError(code: string, message: string): ApiResponseError {
  return new ApiResponseError(code, message);
}
