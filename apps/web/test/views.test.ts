import { readFileSync } from "node:fs";
import { type FactorySnapshot, FactorySnapshotSchema } from "@sssf/shared";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import * as appModule from "../src/app.js";
import { FactoryBoard } from "../src/factory-board.js";
import { TaskInspector } from "../src/task-inspector.js";
import { WorkflowEditor } from "../src/workflow-editor.js";

const projectId = "11111111-1111-4111-8111-111111111111";
const workflowId = "22222222-2222-4222-8222-222222222222";
const taskId = "33333333-3333-4333-8333-333333333333";
const firstStepId = "44444444-4444-4444-8444-444444444444";
const secondStepId = "55555555-5555-4555-8555-555555555555";
const stepRunId = "66666666-6666-4666-8666-666666666666";
const firstStepRunId = "77777777-7777-4777-8777-777777777777";
const now = "2026-08-07T08:00:00.000Z";

const snapshot: FactorySnapshot = FactorySnapshotSchema.parse({
  formatVersion: 1,
  projects: [{ id: projectId, name: "SSSF", canonicalPath: "/work/sssf", status: "active", createdAt: now, updatedAt: now }],
  workflows: [{
    id: workflowId,
    projectId,
    name: "Alpha 工作流",
    description: "先设计再实现",
    version: 1,
    steps: [
      { id: firstStepId, name: "设计", purpose: "明确交互", profileCommand: "/product", model: "openai/gpt-test", thinking: "high", prompt: "完成设计", weight: 30, requiresApproval: false, handoffStepIds: [] },
      { id: secondStepId, name: "实现", purpose: "完成代码", profileCommand: "/frontend", model: "openai/gpt-test", thinking: "high", prompt: "完成实现", weight: 70, requiresApproval: true, handoffStepIds: [firstStepId] },
    ],
    createdAt: now,
    updatedAt: now,
  }],
  tasks: [{
    id: taskId,
    projectId,
    goal: "交付 Alpha 控制台",
    targetBranch: "main",
    taskBranch: "task/alpha-control-center",
    worktreePath: "/worktrees/alpha-control-center",
    workflowSnapshot: {
      id: workflowId,
      projectId,
      name: "Alpha 工作流",
      description: "先设计再实现",
      version: 1,
      steps: [
        { id: firstStepId, name: "设计", purpose: "明确交互", profileCommand: "/product", model: "openai/gpt-test", thinking: "high", prompt: "完成设计", weight: 30, requiresApproval: false, handoffStepIds: [] },
        { id: secondStepId, name: "实现", purpose: "完成代码", profileCommand: "/frontend", model: "openai/gpt-test", thinking: "high", prompt: "完成实现", weight: 70, requiresApproval: true, handoffStepIds: [firstStepId] },
      ],
      createdAt: now,
      updatedAt: now,
    },
    currentStepId: secondStepId,
    status: "awaiting_user",
    stepRuns: [{
      id: firstStepRunId,
      stepId: firstStepId,
      attempt: 1,
      piSessionId: "pi-design",
      status: "completed",
      progress: { percent: 100, completed: ["完成交互设计"], current: null, next: "进入实现", isBlocked: false, needsUser: null },
      prompt: "完成设计",
      finalSummary: "设计完成",
      result: null,
      artifactPaths: [],
      blockedReason: null,
      startedAt: now,
      finishedAt: now,
      messages: [],
      toolTimeline: [],
    }, {
      id: stepRunId,
      stepId: secondStepId,
      attempt: 1,
      piSessionId: "pi-session",
      status: "awaiting_user",
      progress: { percent: 60, completed: ["完成主要布局"], current: "补齐移动端样式", next: "等待确认", isBlocked: false, needsUser: "确认视觉方向" },
      prompt: "完成实现",
      finalSummary: null,
      result: null,
      artifactPaths: [],
      blockedReason: null,
      startedAt: now,
      finishedAt: null,
      messages: [],
      toolTimeline: [],
    }],
    deliverySummary: {
      taskGoal: "交付 Alpha 控制台",
      steps: [{ stepId: firstStepId, status: "completed", summary: "设计完成" }, { stepId: secondStepId, status: "completed", summary: "实现完成" }],
      taskBranch: "task/alpha-control-center",
      worktreePath: "/worktrees/alpha-control-center",
      agentReportedValidation: ["pnpm check"],
      artifactPaths: ["apps/web/dist"],
      remainingIssues: [],
      risks: [],
      nextSteps: ["合并"],
      mergeStatus: "not_requested",
    },
    createdAt: now,
    updatedAt: now,
  }],
  drafts: [],
});

const asyncNoop = async (): Promise<void> => undefined;

describe("alpha control center views", () => {
  it("renders attention-first factory groups", () => {
    const markup = renderToStaticMarkup(createElement(FactoryBoard, {
      snapshot,
      scope: "all",
      projectId,
      selectedTaskId: taskId,
    }));

    expect(markup).toContain("需要我处理");
    expect(markup).toContain("运行中");
    expect(markup).toContain("待交付");
    expect(markup).toContain("72%");
    expect(markup).toContain("最近完成");
    expect(markup).toContain("项目 · SSSF");
    expect(markup).toContain("Pi · pi-session · Run · awaiting_user");
    expect(markup).toContain("下一步 · 等待确认");
    expect(markup).toContain("Worktree ·");
    expect(markup).toContain("/worktrees/alpha-control-center");
    expect(markup).not.toContain("＋ 新任务");
    expect(markup).toContain('aria-label="生产队列汇总"');

    const scopedMarkup = renderToStaticMarkup(createElement(FactoryBoard, { snapshot, scope: "attention", projectId, selectedTaskId: taskId }));
    expect(scopedMarkup).not.toContain('aria-label="生产队列汇总"');

    const finishedSnapshot = FactorySnapshotSchema.parse({ ...snapshot, tasks: snapshot.tasks.map((task) => ({ ...task, status: "merged", currentStepId: null, stepRuns: task.stepRuns.map((run) => ({ ...run, status: "completed", progress: { ...run.progress, percent: 100, current: null, next: null }, finalSummary: run.stepId === secondStepId ? "实现完成" : run.finalSummary, finishedAt: now })) })) });
    const finishedMarkup = renderToStaticMarkup(createElement(FactoryBoard, { snapshot: finishedSnapshot, scope: "all", projectId, selectedTaskId: taskId }));
    expect(finishedMarkup).toContain("Pi · pi-session · Run · completed");
    expect(finishedMarkup).toContain("最近完成 · 实现完成");
  });

  it("renders the workflow rail, runtime facts, conversation affordance and delivery action", () => {
    const task = snapshot.tasks[0];
    expect(task).toBeDefined();
    if (task === undefined) return;
    const props = {
      task,
      onAction: asyncNoop,
      onMerge: asyncNoop,
      loadMessages: async () => [],
    };
    const markup = renderToStaticMarkup(createElement(TaskInspector, props));

    expect(markup).toContain("Profile");
    expect(markup).toContain("模型");
    expect(markup).toContain("思考等级");
    expect(markup).toContain("Pi Session");
    expect(markup).toContain("展开完整会话");
    expect(markup).not.toContain("工作流进度");
    expect(markup).not.toContain("交付摘要");

    const workflowMarkup = renderToStaticMarkup(createElement(TaskInspector, { ...props, initialTab: "workflow" }));
    expect(workflowMarkup).toContain("工作流进度");
    expect(workflowMarkup).not.toContain("当前步骤");

    const deliveryMarkup = renderToStaticMarkup(createElement(TaskInspector, { ...props, initialTab: "delivery" }));
    expect(deliveryMarkup).toContain("合并到目标分支");
    expect(deliveryMarkup).toContain("每步结果");
    expect(deliveryMarkup).toContain("Agent 报告已验证");
    expect(deliveryMarkup).toContain("下一步");
    expect([...deliveryMarkup.matchAll(/交付 Alpha 控制台/g)]).toHaveLength(1);

    const terminalTask = FactorySnapshotSchema.parse({ ...snapshot, tasks: [{ ...task, status: "delivery_ready", currentStepId: null }] }).tasks[0];
    expect(terminalTask).toBeDefined();
    if (terminalTask === undefined) return;
    const terminalMarkup = renderToStaticMarkup(createElement(TaskInspector, {
      task: terminalTask,
      onAction: asyncNoop,
      onMerge: asyncNoop,
      loadMessages: async () => [],
    }));
    expect(terminalMarkup).not.toContain("当前步骤");
    expect(terminalMarkup).toContain("运行结果");
    expect(terminalMarkup).toContain("待交付");
  });

  it("renders native workflow editing and the explicit AI-save boundary without legacy concepts", () => {
    const workflow = snapshot.workflows[0];
    expect(workflow).toBeDefined();
    if (workflow === undefined) return;
    const markup = [
      renderToStaticMarkup(createElement(WorkflowEditor, {
        projectId,
        workflow,
        draft: null,
        capabilities: null,
        onSave: asyncNoop,
        onImport: asyncNoop,
        onStartDraft: asyncNoop,
        onContinueDraft: asyncNoop,
        onSaveDraft: asyncNoop,
        onDiscardDraft: asyncNoop,
      })),
      renderToStaticMarkup(createElement(FactoryBoard, {
        snapshot,
        scope: "all",
        projectId,
        selectedTaskId: taskId,
      })),
    ].join("");

    expect(markup).toContain("让 AI 帮我设计工作流");
    expect(markup).toContain("保存为项目工作流");
    expect(markup).toContain("上移");
    expect(markup).toContain("下移");
    expect(markup).toContain("当前编辑工作流");
    expect(markup).toContain("新建项目工作流");
    expect(markup).not.toContain("执行合同");
    expect(markup).not.toContain("证据门禁");
    expect(markup).toContain("均未自动合并");
  });

  it("derives project workflow ownership and selection without mutating the global starter", () => {
    const select = Reflect.get(appModule, "selectWorkflowIdForProject");
    const refresh = Reflect.get(appModule, "workflowSelectionAfterRefresh");
    const mode = Reflect.get(appModule, "workflowMutationMode");
    const nextId = Reflect.get(appModule, "newProjectWorkflowId");
    expect(select).toBeTypeOf("function");
    expect(refresh).toBeTypeOf("function");
    expect(mode).toBeTypeOf("function");
    expect(nextId).toBeTypeOf("function");
    if (typeof select !== "function" || typeof refresh !== "function" || typeof mode !== "function" || typeof nextId !== "function") return;

    const global = { ...snapshot.workflows[0], id: "88888888-8888-4888-8888-888888888888", projectId: null };
    const other = { ...snapshot.workflows[0], id: "99999999-9999-4999-8999-999999999999", projectId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" };
    expect(Reflect.apply(mode, undefined, [global, projectId])).toBe("create");
    expect(Reflect.apply(mode, undefined, [snapshot.workflows[0], projectId])).toBe("update");
    expect(Reflect.apply(select, undefined, [[global, other], projectId, other.id])).toBe(global.id);
    expect(Reflect.apply(select, undefined, [[global, other, snapshot.workflows[0]], projectId, global.id])).toBe(workflowId);
    expect(Reflect.apply(refresh, undefined, [snapshot.workflows, projectId, "new"])).toBe("new");
    expect(Reflect.apply(nextId, undefined, [[global], [global, snapshot.workflows[0]], projectId])).toBe(workflowId);

    const newMarkup = renderToStaticMarkup(createElement(WorkflowEditor, { projectId, workflow: undefined, workflows: snapshot.workflows, selectedWorkflowId: "new", draft: null, capabilities: null, onSave: asyncNoop, onImport: asyncNoop, onStartDraft: asyncNoop, onContinueDraft: asyncNoop, onSaveDraft: asyncNoop, onDiscardDraft: asyncNoop }));
    expect(newMarkup).toContain("新工作流");
    expect(newMarkup).toContain('aria-label="当前编辑工作流"');
  });

  it("renders a usable no-project workflow escape path and resets inspectors by task", () => {
    const source = String(Reflect.get(appModule, "NoProjectWorkflowView") ?? "");
    expect(source).toContain("返回项目");
    expect(source).toContain("添加项目");
    expect(readFileSync(new URL("../src/app.tsx", import.meta.url), "utf8")).toContain("key={selectedTask.id}");
  });

  it("shows only task actions accepted by the current run boundary", () => {
    const base = snapshot.tasks[0];
    expect(base).toBeDefined();
    if (base === undefined) return;
    const render = (task: FactorySnapshot["tasks"][number]): string => renderToStaticMarkup(createElement(TaskInspector, { task, onAction: asyncNoop, onMerge: asyncNoop, loadMessages: async () => [] }));

    const unfinished = render(base);
    expect(unfinished).not.toContain("确认并继续");

    const completed = FactorySnapshotSchema.parse({ ...snapshot, tasks: [{ ...base, stepRuns: base.stepRuns.map((run) => run.id !== stepRunId ? run : { ...run, result: { structured: true, summary: "实现完成", artifacts: [], reportedValidation: ["pnpm check"], risks: [], nextActions: ["确认"] }, finalSummary: "实现完成" }) }] }).tasks[0];
    expect(completed).toBeDefined();
    if (completed === undefined) return;
    expect(render(completed)).toContain("确认并继续");
    expect(render(completed)).not.toContain(">恢复<");

    const blocked = FactorySnapshotSchema.parse({ ...snapshot, tasks: [{ ...base, stepRuns: base.stepRuns.map((run) => run.id !== stepRunId ? run : { ...run, status: "blocked", blockedReason: "等待输入" }) }] }).tasks[0];
    expect(blocked).toBeDefined();
    if (blocked === undefined) return;
    expect(render(blocked)).toContain(">恢复<");
    expect(render(blocked)).not.toContain("确认并继续");

    const running = FactorySnapshotSchema.parse({ ...snapshot, tasks: [{ ...base, status: "running", stepRuns: base.stepRuns.map((run) => run.id !== stepRunId ? run : { ...run, status: "running" }) }] }).tasks[0];
    expect(running).toBeDefined();
    if (running === undefined) return;
    const runningMarkup = render(running);
    expect(runningMarkup).toContain(">暂停<");
    expect(runningMarkup).not.toContain(">重跑<");
    expect(runningMarkup).not.toContain("重置步骤");

    const noPriorRun = FactorySnapshotSchema.parse({ ...snapshot, tasks: [{ ...base, stepRuns: base.stepRuns.filter((run) => run.stepId !== firstStepId) }] }).tasks[0];
    expect(noPriorRun).toBeDefined();
    if (noPriorRun === undefined) return;
    expect(render(noPriorRun)).not.toContain("退回 设计");
  });
});
