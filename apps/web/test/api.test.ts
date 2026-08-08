import {
  type CreateTaskRequestSchema,
  type CreateWorkflowRequestSchema,
  type FactorySnapshot,
  FactorySnapshotSchema,
  type Workflow,
  type WorkflowExport,
  type WorkflowStep,
} from "@sssf/shared";
import { describe, expect, it } from "vitest";
import type { z } from "zod";
import { createHttpProductApi } from "../src/api.js";

const projectId = "11111111-1111-4111-8111-111111111111";
const workflowId = "22222222-2222-4222-8222-222222222222";
const taskId = "33333333-3333-4333-8333-333333333333";
const stepId = "44444444-4444-4444-8444-444444444444";
const stepRunId = "55555555-5555-4555-8555-555555555555";
const draftId = "66666666-6666-4666-8666-666666666666";
const now = "2026-08-07T08:00:00.000Z";

const step: WorkflowStep = {
  id: stepId,
  name: "实现",
  purpose: "完成批准的实现",
  profileCommand: "/frontend",
  model: "openai/gpt-test",
  thinking: "high",
  prompt: "实现任务并报告进度",
  weight: 100,
  requiresApproval: true,
  handoffStepIds: [],
};

const workflow: Workflow = {
  id: workflowId,
  projectId,
  name: "Alpha 工作流",
  description: "端到端开发工作流",
  version: 1,
  steps: [step],
  createdAt: now,
  updatedAt: now,
};

const snapshot: FactorySnapshot = FactorySnapshotSchema.parse({
  formatVersion: 1,
  projects: [{ id: projectId, name: "SSSF", canonicalPath: "/work/sssf", status: "active", createdAt: now, updatedAt: now }],
  workflows: [workflow],
  tasks: [],
  drafts: [],
});

const exportedWorkflow: WorkflowExport = {
  formatVersion: 1,
  name: workflow.name,
  description: workflow.description,
  version: workflow.version,
  steps: workflow.steps,
};

const workflowInput: z.infer<typeof CreateWorkflowRequestSchema> = {
  projectId,
  name: workflow.name,
  description: workflow.description,
  steps: workflow.steps,
};

const taskInput: z.infer<typeof CreateTaskRequestSchema> = {
  projectId,
  goal: "交付 Alpha 控制台",
  targetBranch: "main",
  workflowSnapshot: workflow,
};

describe("product API boundary", () => {
  it("calls every alpha endpoint with the exact method and request body", async () => {
    const calls: Array<{ path: string; method: string; body: unknown }> = [];
    const request = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const path = new URL(String(input)).pathname;
      const method = init?.method ?? "GET";
      const body = typeof init?.body === "string" ? JSON.parse(init.body) as unknown : undefined;
      calls.push({ path, method, body });

      if (path.endsWith("/pi-capabilities")) {
        return json({
          commands: [{ name: "frontend", description: "Build UI", source: "skill", location: "project", path: "/work/.pi/frontend.md" }],
          models: [{ id: "gpt-test", name: "GPT Test", provider: "openai" }],
          thinkingLevels: ["off", "high"],
          currentModel: { provider: "openai", id: "gpt-test" },
          thinking: "high",
          sessionFile: null,
        });
      }
      if (path.endsWith("/export")) return json(exportedWorkflow);
      if (path.endsWith("/messages") && method === "GET") {
        return json([{ id: draftId, taskId, stepRunId, role: "assistant", content: "已完成", occurredAt: now }]);
      }
      return json(snapshot);
    };
    const api = createHttpProductApi("http://127.0.0.1:4777", request);

    await api.getFactorySnapshot();
    await api.addProject("/work/sssf");
    await api.getPiCapabilities(projectId);
    await api.createWorkflow(workflowInput);
    await api.updateWorkflow(workflowId, workflowInput);
    await api.importWorkflow({ projectId, workflow: exportedWorkflow });
    await api.exportWorkflow(workflowId);
    await api.startWorkflowDraft({ projectId, prompt: "帮我设计", model: "inherit", thinking: "high", profileCommand: "/frontend" });
    await api.continueWorkflowDraft(draftId, "增加验收步骤");
    await api.saveWorkflowDraft(draftId, "项目工作流");
    await api.discardWorkflowDraft(draftId);
    await api.createTask(taskInput);
    await api.approveTask(taskId);
    await api.appendInstruction(taskId, "补充移动端适配");
    await api.pauseTask(taskId);
    await api.resumeTask(taskId);
    await api.skipTask(taskId);
    await api.retryTask(taskId);
    await api.resetTask(taskId);
    await api.returnTask(taskId, stepId);
    await api.cancelTask(taskId);
    await api.getStepMessages(taskId, stepRunId);
    await api.mergeTask(taskId);

    expect(calls).toEqual([
      { path: "/api/factory", method: "GET", body: undefined },
      { path: "/api/projects", method: "POST", body: { path: "/work/sssf" } },
      { path: `/api/projects/${projectId}/pi-capabilities`, method: "GET", body: undefined },
      { path: "/api/workflows", method: "POST", body: workflowInput },
      { path: `/api/workflows/${workflowId}`, method: "PUT", body: workflowInput },
      { path: "/api/workflows/import", method: "POST", body: { projectId, workflow: exportedWorkflow } },
      { path: `/api/workflows/${workflowId}/export`, method: "GET", body: undefined },
      { path: "/api/workflow-drafts", method: "POST", body: { projectId, prompt: "帮我设计", model: "inherit", thinking: "high", profileCommand: "/frontend" } },
      { path: `/api/workflow-drafts/${draftId}/messages`, method: "POST", body: { message: "增加验收步骤" } },
      { path: `/api/workflow-drafts/${draftId}/save`, method: "POST", body: { name: "项目工作流" } },
      { path: `/api/workflow-drafts/${draftId}`, method: "DELETE", body: undefined },
      { path: "/api/tasks", method: "POST", body: taskInput },
      { path: `/api/tasks/${taskId}/actions`, method: "POST", body: { action: "approve" } },
      { path: `/api/tasks/${taskId}/actions`, method: "POST", body: { action: "append", message: "补充移动端适配" } },
      { path: `/api/tasks/${taskId}/actions`, method: "POST", body: { action: "pause" } },
      { path: `/api/tasks/${taskId}/actions`, method: "POST", body: { action: "resume" } },
      { path: `/api/tasks/${taskId}/actions`, method: "POST", body: { action: "skip" } },
      { path: `/api/tasks/${taskId}/actions`, method: "POST", body: { action: "retry" } },
      { path: `/api/tasks/${taskId}/actions`, method: "POST", body: { action: "reset" } },
      { path: `/api/tasks/${taskId}/actions`, method: "POST", body: { action: "return", stepId } },
      { path: `/api/tasks/${taskId}/actions`, method: "POST", body: { action: "cancel" } },
      { path: `/api/tasks/${taskId}/steps/${stepRunId}/messages`, method: "GET", body: undefined },
      { path: `/api/tasks/${taskId}/merge`, method: "POST", body: { taskId } },
    ]);
  });

  it("strictly rejects malformed success responses", async () => {
    const api = createHttpProductApi("http://127.0.0.1:4777", async () => json({ ...snapshot, unexpected: true }));

    await expect(api.getFactorySnapshot()).rejects.toMatchObject({ code: "api.invalid-response" });

    const malformedCapabilities = createHttpProductApi("http://127.0.0.1:4777", async () => json({ models: [] }));
    await expect(malformedCapabilities.getPiCapabilities(projectId)).rejects.toMatchObject({ code: "api.invalid-response" });

    const malformedExport = createHttpProductApi("http://127.0.0.1:4777", async () => json({ ...exportedWorkflow, extra: true }));
    await expect(malformedExport.exportWorkflow(workflowId)).rejects.toMatchObject({ code: "api.invalid-response" });

    const malformedMessages = createHttpProductApi("http://127.0.0.1:4777", async () => json([{ role: "assistant", content: "缺少 ID" }]));
    await expect(malformedMessages.getStepMessages(taskId, stepRunId)).rejects.toMatchObject({ code: "api.invalid-response" });
  });

  it("preserves daemon errors and reports an unavailable daemon", async () => {
    const failed = createHttpProductApi("http://127.0.0.1:4777", async () => json({ code: "task.not-deliverable", message: "Task is not ready to merge." }, 409));
    await expect(failed.mergeTask(taskId)).rejects.toMatchObject({ code: "task.not-deliverable" });

    const unavailable = createHttpProductApi("http://127.0.0.1:4777", async () => {
      throw new TypeError("connection refused");
    });
    await expect(unavailable.getFactorySnapshot()).rejects.toMatchObject({ code: "api.unavailable" });
  });
});

function json(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
}
