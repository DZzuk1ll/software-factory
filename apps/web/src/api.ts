import { z } from "zod";

const EventSchema = z
  .object({
    id: z.string().min(1),
    at: z.string().min(1),
    kind: z.enum(["plan", "agent", "tool", "gate", "delivery"]),
    title: z.string().min(1),
    detail: z.string().min(1),
    status: z.enum(["done", "active", "waiting", "blocked"]),
  })
  .strict();

const ProjectSchema = z
  .object({
    id: z.string().min(1),
    name: z.string().min(1),
    path: z.string().min(1),
    stack: z.array(z.string()),
    status: z.enum(["ready", "scanning", "attention"]),
  })
  .strict();

const TaskSchema = z
  .object({
    id: z.string().min(1),
    projectId: z.string().min(1),
    title: z.string().min(1),
    goal: z.string().min(1),
    status: z.enum(["draft", "awaiting-approval", "running", "review", "done"]),
    updatedAt: z.string().min(1),
    contract: z
      .object({
        status: z.enum(["draft", "pending", "approved"]),
        editableScope: z.array(z.string()),
        forbiddenActions: z.array(z.string()),
        acceptance: z.array(z.string()),
      })
      .strict(),
    run: z
      .object({
        id: z.string().min(1),
        phase: z.string().min(1),
        branch: z.string().min(1),
        worktree: z.string().min(1),
        progress: z.number().min(0).max(100),
        events: z.array(EventSchema),
      })
      .strict()
      .optional(),
  })
  .strict();

const FactorySnapshotSchema = z
  .object({
    projects: z.array(ProjectSchema),
    tasks: z.array(TaskSchema),
    generatedAt: z.string().min(1),
  })
  .strict();

export type FactorySnapshot = z.infer<typeof FactorySnapshotSchema>;
export type FactoryTask = z.infer<typeof TaskSchema>;

export interface ProductApi {
  getFactorySnapshot(): Promise<FactorySnapshot>;
  addProject(path: string): Promise<FactorySnapshot>;
  createTask(projectId: string, goal: string): Promise<FactorySnapshot>;
  approveContract(taskId: string): Promise<FactorySnapshot>;
}

export class ApiResponseError extends Error {
  readonly code: "api.invalid-response" | "api.unavailable" | "api.request-failed";

  constructor(code: ApiResponseError["code"], message: string) {
    super(message);
    this.name = "ApiResponseError";
    this.code = code;
  }
}

type Fetch = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export function createHttpProductApi(baseUrl: string, request: Fetch = fetch): ProductApi {
  const call = async (path: string, init?: RequestInit): Promise<FactorySnapshot> => {
    let response: Response;
    try {
      response = await request(`${baseUrl}${path}`, init);
    } catch {
      throw new ApiResponseError("api.unavailable", "本地守护进程不可用");
    }
    if (!response.ok) throw new ApiResponseError("api.request-failed", `请求失败：HTTP ${response.status}`);
    try {
      return FactorySnapshotSchema.parse(await response.json());
    } catch {
      throw new ApiResponseError("api.invalid-response", "本地守护进程返回了无效数据");
    }
  };

  return {
    getFactorySnapshot: () => call("/api/factory"),
    addProject: (path) => call("/api/projects", jsonRequest("POST", { path })),
    createTask: (projectId, goal) => call("/api/tasks", jsonRequest("POST", { projectId, goal })),
    approveContract: (taskId) => call(`/api/tasks/${encodeURIComponent(taskId)}/contract`, jsonRequest("POST", {})),
  };
}

function jsonRequest(method: "POST", body: Readonly<Record<string, string>>): RequestInit {
  return { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) };
}

const initialSnapshot: FactorySnapshot = FactorySnapshotSchema.parse({
  generatedAt: "刚刚",
  projects: [
    {
      id: "project-sssf",
      name: "SSSF 本地工厂",
      path: "/Users/demo/Projects/sssf",
      stack: ["TypeScript", "React", "SQLite"],
      status: "ready",
    },
  ],
  tasks: [
    {
      id: "task-alpha",
      projectId: "project-sssf",
      title: "打通首个端到端开发任务",
      goal: "从已批准合同启动 Pi Worker，在隔离 worktree 修改代码并完成门禁。",
      status: "running",
      updatedAt: "17 秒前",
      contract: {
        status: "approved",
        editableScope: ["apps/web/**", "packages/project-profile/**"],
        forbiddenActions: ["不写 main", "不执行仓库 Hook", "不读取密钥"],
        acceptance: ["pnpm check 通过", "生成可审查 diff", "保留完整运行轨迹"],
      },
      run: {
        id: "run-0806-a1",
        phase: "实现",
        branch: "task/alpha-prototype",
        worktree: "/tmp/sssf/tasks/alpha-prototype",
        progress: 64,
        events: [
          { id: "e1", at: "22:41:08", kind: "plan", title: "执行合同已冻结", detail: "范围、门禁与副作用边界已绑定到本次运行。", status: "done" },
          { id: "e2", at: "22:41:11", kind: "agent", title: "Pi Worker 已启动", detail: "会话上下文只包含批准的项目档案和任务合同。", status: "done" },
          { id: "e3", at: "22:41:14", kind: "tool", title: "隔离 worktree 就绪", detail: "task/alpha-prototype · fencing token 12", status: "done" },
          { id: "e4", at: "22:43:27", kind: "agent", title: "正在实现项目接入", detail: "已完成 7 个文件，当前补充失败路径测试。", status: "active" },
          { id: "e5", at: "待执行", kind: "gate", title: "质量门禁", detail: "typecheck · lint · tests · build", status: "waiting" },
        ],
      },
    },
    {
      id: "task-review",
      projectId: "project-sssf",
      title: "恢复语义审查",
      goal: "确认未知副作用不会自动重放。",
      status: "review",
      updatedAt: "12 分钟前",
      contract: { status: "approved", editableScope: ["packages/persistence/**"], forbiddenActions: ["不自动重放未知结果"], acceptance: ["恢复矩阵通过"] },
    },
  ],
});

export function createMockProductApi(): ProductApi {
  const snapshot = structuredClone(initialSnapshot);
  const stamp = (): FactorySnapshot => FactorySnapshotSchema.parse(structuredClone(snapshot));
  return {
    getFactorySnapshot: async () => stamp(),
    addProject: async (path) => {
      const cleanPath = path.trim();
      if (cleanPath.length === 0) throw new ApiResponseError("api.request-failed", "请输入本地 Git 仓库路径");
      snapshot.projects.push({ id: `project-${snapshot.projects.length + 1}`, name: cleanPath.split("/").at(-1) ?? cleanPath, path: cleanPath, stack: [], status: "scanning" });
      return stamp();
    },
    createTask: async (projectId, goal) => {
      const cleanGoal = goal.trim();
      if (cleanGoal.length === 0) throw new ApiResponseError("api.request-failed", "请输入任务目标");
      snapshot.tasks.unshift({ id: `task-${snapshot.tasks.length + 1}`, projectId, title: cleanGoal, goal: cleanGoal, status: "awaiting-approval", updatedAt: "刚刚", contract: { status: "pending", editableScope: ["待确认"], forbiddenActions: ["不写 main"], acceptance: ["待确认"] } });
      return stamp();
    },
    approveContract: async (taskId) => {
      const task = snapshot.tasks.find((candidate) => candidate.id === taskId);
      if (task === undefined) throw new ApiResponseError("api.request-failed", "任务不存在");
      task.contract.status = "approved";
      task.status = "running";
      task.run = { id: `run-${taskId}`, phase: "准备执行", branch: `task/${taskId}`, worktree: `/tmp/sssf/tasks/${taskId}`, progress: 8, events: [{ id: `event-${taskId}`, at: "刚刚", kind: "plan", title: "执行合同已冻结", detail: "等待 Worker 获取租约。", status: "active" }] };
      return stamp();
    },
  };
}
