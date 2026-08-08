import {
  CreateProjectRequestSchema,
  CreateTaskRequestSchema,
  CreateWorkflowRequestSchema,
  type FactorySnapshot,
  FactorySnapshotSchema,
  SaveWorkflowDraftRequestSchema,
  type SessionMessage,
  SessionMessageSchema,
  StartWorkflowDraftRequestSchema,
  TaskActionRequestSchema,
  ThinkingLevelSchema,
  WorkflowDraftMessageRequestSchema,
  type WorkflowExport,
  WorkflowExportSchema,
  WorkflowImportRequestSchema,
} from "@sssf/shared";
import { z } from "zod";

const PiModelSchema = z.object({ id: z.string().min(1), name: z.string().min(1), provider: z.string().min(1) }).loose();
const PiCommandSchema = z.object({
  name: z.string().min(1),
  description: z.string().optional(),
  source: z.enum(["extension", "prompt", "skill"]),
  location: z.enum(["user", "project", "path"]).optional(),
  path: z.string().optional(),
}).strict();
const PiCapabilitiesSchema = z.object({
  commands: z.array(PiCommandSchema),
  models: z.array(PiModelSchema),
  thinkingLevels: z.array(ThinkingLevelSchema),
  currentModel: z.object({ provider: z.string().min(1), id: z.string().min(1) }).strict().nullable(),
  thinking: ThinkingLevelSchema,
  sessionFile: z.string().nullable(),
}).strict();
const ErrorResponseSchema = z.object({ code: z.string().min(1), message: z.string().min(1) }).strict();
const SessionMessagesSchema = z.array(SessionMessageSchema);

export type PiCapabilities = z.infer<typeof PiCapabilitiesSchema>;
export type WorkflowInput = z.infer<typeof CreateWorkflowRequestSchema>;
export type TaskInput = z.infer<typeof CreateTaskRequestSchema>;
export type WorkflowDraftInput = z.infer<typeof StartWorkflowDraftRequestSchema>;

export interface ProductApi {
  getFactorySnapshot(): Promise<FactorySnapshot>;
  addProject(path: string): Promise<FactorySnapshot>;
  getPiCapabilities(projectId: string): Promise<PiCapabilities>;
  createWorkflow(input: WorkflowInput): Promise<FactorySnapshot>;
  updateWorkflow(workflowId: string, input: WorkflowInput): Promise<FactorySnapshot>;
  importWorkflow(input: { readonly projectId: string; readonly workflow: WorkflowExport }): Promise<FactorySnapshot>;
  exportWorkflow(workflowId: string): Promise<WorkflowExport>;
  startWorkflowDraft(input: WorkflowDraftInput): Promise<FactorySnapshot>;
  continueWorkflowDraft(draftId: string, message: string): Promise<FactorySnapshot>;
  saveWorkflowDraft(draftId: string, name: string): Promise<FactorySnapshot>;
  discardWorkflowDraft(draftId: string): Promise<FactorySnapshot>;
  createTask(input: TaskInput): Promise<FactorySnapshot>;
  approveTask(taskId: string): Promise<FactorySnapshot>;
  appendInstruction(taskId: string, message: string): Promise<FactorySnapshot>;
  pauseTask(taskId: string): Promise<FactorySnapshot>;
  resumeTask(taskId: string): Promise<FactorySnapshot>;
  skipTask(taskId: string): Promise<FactorySnapshot>;
  retryTask(taskId: string): Promise<FactorySnapshot>;
  resetTask(taskId: string): Promise<FactorySnapshot>;
  returnTask(taskId: string, stepId: string): Promise<FactorySnapshot>;
  cancelTask(taskId: string): Promise<FactorySnapshot>;
  getStepMessages(taskId: string, stepRunId: string): Promise<readonly SessionMessage[]>;
  mergeTask(taskId: string): Promise<FactorySnapshot>;
}

export class ApiResponseError extends Error {
  public constructor(readonly code: string, message: string) {
    super(message);
    this.name = "ApiResponseError";
  }
}

type Fetch = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export function createHttpProductApi(baseUrl: string, request: Fetch = fetch): ProductApi {
  const call = async <Output>(path: string, schema: z.ZodType<Output>, init?: RequestInit): Promise<Output> => {
    let response: Response;
    try {
      response = await request(`${baseUrl}${path}`, init);
    } catch {
      throw new ApiResponseError("api.unavailable", "本地守护进程不可用");
    }

    let body: unknown;
    try {
      body = await response.json() as unknown;
    } catch {
      throw new ApiResponseError("api.invalid-response", "本地守护进程返回了无效数据");
    }
    if (!response.ok) {
      const error = ErrorResponseSchema.safeParse(body);
      if (error.success) throw new ApiResponseError(error.data.code, error.data.message);
      throw new ApiResponseError("api.request-failed", `请求失败：HTTP ${String(response.status)}`);
    }
    const decoded = schema.safeParse(body);
    if (!decoded.success) throw new ApiResponseError("api.invalid-response", "本地守护进程返回了无效数据");
    return decoded.data;
  };

  const snapshot = (path: string, init?: RequestInit): Promise<FactorySnapshot> => call(path, FactorySnapshotSchema, init);
  const action = (taskId: string, body: z.infer<typeof TaskActionRequestSchema>): Promise<FactorySnapshot> =>
    snapshot(`/api/tasks/${segment(taskId)}/actions`, jsonRequest("POST", TaskActionRequestSchema.parse(body)));

  return {
    getFactorySnapshot: () => snapshot("/api/factory"),
    addProject: (path) => snapshot("/api/projects", jsonRequest("POST", CreateProjectRequestSchema.parse({ path }))),
    getPiCapabilities: (projectId) => call(`/api/projects/${segment(projectId)}/pi-capabilities`, PiCapabilitiesSchema),
    createWorkflow: (input) => snapshot("/api/workflows", jsonRequest("POST", CreateWorkflowRequestSchema.parse(input))),
    updateWorkflow: (workflowId, input) => snapshot(`/api/workflows/${segment(workflowId)}`, jsonRequest("PUT", CreateWorkflowRequestSchema.parse(input))),
    importWorkflow: (input) => snapshot("/api/workflows/import", jsonRequest("POST", WorkflowImportRequestSchema.parse(input))),
    exportWorkflow: (workflowId) => call(`/api/workflows/${segment(workflowId)}/export`, WorkflowExportSchema),
    startWorkflowDraft: (input) => snapshot("/api/workflow-drafts", jsonRequest("POST", StartWorkflowDraftRequestSchema.parse(input))),
    continueWorkflowDraft: (draftId, message) => snapshot(`/api/workflow-drafts/${segment(draftId)}/messages`, jsonRequest("POST", WorkflowDraftMessageRequestSchema.parse({ message }))),
    saveWorkflowDraft: (draftId, name) => snapshot(`/api/workflow-drafts/${segment(draftId)}/save`, jsonRequest("POST", SaveWorkflowDraftRequestSchema.parse({ name }))),
    discardWorkflowDraft: (draftId) => snapshot(`/api/workflow-drafts/${segment(draftId)}`, { method: "DELETE" }),
    createTask: (input) => snapshot("/api/tasks", jsonRequest("POST", CreateTaskRequestSchema.parse(input))),
    approveTask: (taskId) => action(taskId, { action: "approve" }),
    appendInstruction: (taskId, message) => action(taskId, { action: "append", message }),
    pauseTask: (taskId) => action(taskId, { action: "pause" }),
    resumeTask: (taskId) => action(taskId, { action: "resume" }),
    skipTask: (taskId) => action(taskId, { action: "skip" }),
    retryTask: (taskId) => action(taskId, { action: "retry" }),
    resetTask: (taskId) => action(taskId, { action: "reset" }),
    returnTask: (taskId, stepId) => action(taskId, { action: "return", stepId }),
    cancelTask: (taskId) => action(taskId, { action: "cancel" }),
    getStepMessages: (taskId, stepRunId) => call(`/api/tasks/${segment(taskId)}/steps/${segment(stepRunId)}/messages`, SessionMessagesSchema),
    mergeTask: (taskId) => snapshot(`/api/tasks/${segment(taskId)}/merge`, jsonRequest("POST", { taskId })),
  };
}

function jsonRequest(method: "POST" | "PUT", body: unknown): RequestInit {
  return { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) };
}

function segment(value: string): string {
  return encodeURIComponent(value);
}
