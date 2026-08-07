import { createHash, randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { ProjectScanError, scanProject } from "../../../packages/project-profile/src/index.js";
import { PersistenceStore } from "../../../packages/persistence/src/index.js";
import { z } from "zod";

const MAX_REQUEST_BYTES = 64 * 1024;
const AddProjectSchema = z.object({ path: z.string().trim().min(1) }).strict();
const CreateTaskSchema = z.object({ projectId: z.uuid(), goal: z.string().trim().min(1) }).strict();
const EmptyObjectSchema = z.object({}).strict();

const ProjectSchema = z
  .object({
    id: z.uuid(),
    name: z.string().min(1),
    path: z.string().min(1),
    stack: z.array(z.string()),
    status: z.enum(["ready", "scanning", "attention"]),
  })
  .strict();

const EventViewSchema = z
  .object({
    id: z.string().min(1),
    at: z.string().min(1),
    kind: z.enum(["plan", "agent", "tool", "gate", "delivery"]),
    title: z.string().min(1),
    detail: z.string().min(1),
    status: z.enum(["done", "active", "waiting", "blocked"]),
  })
  .strict();

const TaskViewSchema = z
  .object({
    id: z.uuid(),
    projectId: z.uuid(),
    title: z.string().min(1),
    goal: z.string().min(1),
    status: z.enum(["draft", "awaiting-approval", "running", "review", "done"]),
    updatedAt: z.string().min(1),
    contract: z
      .object({
        status: z.enum(["draft", "pending", "approved"]),
        editableScope: z.array(z.string().min(1)).min(1),
        forbiddenActions: z.array(z.string().min(1)).min(1),
        acceptance: z.array(z.string().min(1)).min(1),
      })
      .strict(),
    run: z
      .object({
        id: z.uuid(),
        phase: z.string().min(1),
        branch: z.string().min(1),
        worktree: z.string().min(1),
        progress: z.number().min(0).max(100),
        events: z.array(EventViewSchema),
      })
      .strict()
      .optional(),
  })
  .strict();

export const ProductSnapshotSchema = z
  .object({ projects: z.array(ProjectSchema), tasks: z.array(TaskViewSchema), generatedAt: z.string().min(1) })
  .strict();
export type ProductSnapshot = z.infer<typeof ProductSnapshotSchema>;
type Project = z.infer<typeof ProjectSchema>;
type TaskView = z.infer<typeof TaskViewSchema>;

export interface ProductServerOptions {
  readonly databasePath: string;
  readonly port: number;
  readonly allowedOrigin?: string;
}

export interface StartedProductServer {
  readonly url: string;
  close(): Promise<void>;
}

export async function startProductServer(options: ProductServerOptions): Promise<StartedProductServer> {
  const databasePath = z.string().min(1).parse(options.databasePath);
  const port = z.number().int().min(0).max(65_535).parse(options.port);
  const allowedOrigin = z.string().url().parse(options.allowedOrigin ?? "http://127.0.0.1:5173");
  const store = new PersistenceStore(databasePath);
  const projects: Project[] = [];
  const tasks: TaskView[] = [];
  const server = createServer((request, response) => {
    void route(request, response, { projects, tasks, store, allowedOrigin });
  });
  try {
    await listen(server, port);
  } catch (error) {
    store.close();
    throw error;
  }
  const address = server.address();
  if (address === null || typeof address === "string") {
    await closeServer(server);
    store.close();
    throw new Error("Product server did not bind a TCP address");
  }
  return {
    url: `http://127.0.0.1:${(address as AddressInfo).port}`,
    close: async () => {
      await closeServer(server);
      store.close();
    },
  };
}

interface RouteContext {
  readonly projects: Project[];
  readonly tasks: TaskView[];
  readonly store: PersistenceStore;
  readonly allowedOrigin: string;
}

async function route(request: IncomingMessage, response: ServerResponse, context: RouteContext): Promise<void> {
  const origin = request.headers.origin;
  if (origin !== undefined && origin !== context.allowedOrigin) {
    send(response, 403, { code: "request.origin-denied", message: "请求来源未获本地 Daemon 授权" }, context.allowedOrigin);
    return;
  }
  if (request.method === "OPTIONS") {
    response.writeHead(204, corsHeaders(context.allowedOrigin));
    response.end();
    return;
  }
  const url = new URL(request.url ?? "/", "http://127.0.0.1");
  try {
    if (request.method === "GET" && url.pathname === "/api/factory") {
      send(response, 200, snapshot(context), context.allowedOrigin);
      return;
    }
    if (request.method === "POST" && url.pathname === "/api/projects") {
      const input = AddProjectSchema.parse(await readJson(request));
      const scan = await scanProject(input.path);
      const existing = context.projects.find((project) => project.path === scan.canonicalPath);
      if (existing === undefined) {
        context.projects.unshift(
          ProjectSchema.parse({
            id: randomUUID(),
            name: scan.displayName,
            path: scan.canonicalPath,
            stack: scan.detectedStack,
            status: "ready",
          }),
        );
      }
      send(response, 200, snapshot(context), context.allowedOrigin);
      return;
    }
    if (request.method === "POST" && url.pathname === "/api/tasks") {
      const input = CreateTaskSchema.parse(await readJson(request));
      if (!context.projects.some((project) => project.id === input.projectId)) {
        send(response, 404, { code: "project.not-found", message: "项目不存在" }, context.allowedOrigin);
        return;
      }
      context.tasks.unshift(
        TaskViewSchema.parse({
          id: randomUUID(),
          projectId: input.projectId,
          title: input.goal,
          goal: input.goal,
          status: "awaiting-approval",
          updatedAt: "刚刚",
          contract: {
            status: "pending",
            editableScope: ["src/**", "test/**"],
            forbiddenActions: ["不写 main", "不执行 Git Hook", "不读取密钥"],
            acceptance: ["运行项目档案门禁", "生成可审查 diff", "保留完整运行轨迹"],
          },
        }),
      );
      send(response, 200, snapshot(context), context.allowedOrigin);
      return;
    }
    const contractMatch = /^\/api\/tasks\/([a-f0-9-]+)\/contract$/u.exec(url.pathname);
    if (request.method === "POST" && contractMatch !== null) {
      EmptyObjectSchema.parse(await readJson(request));
      const taskId = z.uuid().parse(contractMatch[1]);
      const task = context.tasks.find((candidate) => candidate.id === taskId);
      if (task === undefined) {
        send(response, 404, { code: "task.not-found", message: "任务不存在" }, context.allowedOrigin);
        return;
      }
      if (task.run === undefined) approveTask(task, context.store);
      send(response, 200, snapshot(context), context.allowedOrigin);
      return;
    }
    send(response, 404, { code: "request.not-found", message: "接口不存在" }, context.allowedOrigin);
  } catch (error) {
    if (error instanceof ProjectScanError) {
      send(response, 400, { code: error.code, message: error.message }, context.allowedOrigin);
      return;
    }
    if (error instanceof z.ZodError || error instanceof SyntaxError) {
      send(response, 400, { code: "request.invalid", message: "请求数据无效" }, context.allowedOrigin);
      return;
    }
    send(response, 500, { code: "server.internal", message: "本地 Daemon 无法完成请求" }, context.allowedOrigin);
  }
}

function approveTask(task: TaskView, store: PersistenceStore): void {
  const now = new Date().toISOString();
  const runId = randomUUID();
  const manifestId = `sha256:${createHash("sha256").update(`${task.id}\u0000${task.goal}`).digest("hex")}`;
  store.createTaskWithRun({
    task: { id: task.id, goal: task.goal, status: "active", version: 1, createdAt: now, updatedAt: now },
    run: { id: runId, taskId: task.id, manifestId, status: "running", version: 1, createdAt: now, updatedAt: now },
    eventDetails: { source: "product-api" },
  });
  task.status = "running";
  task.contract.status = "approved";
  task.run = {
    id: runId,
    phase: "准备执行",
    branch: `sssf/${task.id.slice(0, 12)}`,
    worktree: `等待 workspace manager 分配 · ${task.id.slice(0, 8)}`,
    progress: 8,
    events: [
      {
        id: randomUUID(),
        at: "刚刚",
        kind: "plan",
        title: "执行合同已冻结",
        detail: "Task、Run 与事件已原子写入 SQLite，等待 Worker 获取租约。",
        status: "active",
      },
    ],
  };
}

function snapshot(context: RouteContext): ProductSnapshot {
  return ProductSnapshotSchema.parse({
    projects: context.projects,
    tasks: context.tasks,
    generatedAt: new Date().toISOString(),
  });
}

async function readJson(request: IncomingMessage): Promise<unknown> {
  let body = "";
  for await (const chunk of request) {
    body += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
    if (Buffer.byteLength(body) > MAX_REQUEST_BYTES) throw new SyntaxError("Request body is too large");
  }
  return JSON.parse(body);
}

function corsHeaders(allowedOrigin: string): Readonly<Record<string, string>> {
  return {
    "access-control-allow-origin": allowedOrigin,
    "access-control-allow-methods": "GET, POST, OPTIONS",
    "access-control-allow-headers": "content-type",
    "content-type": "application/json; charset=utf-8",
    vary: "origin",
  };
}

function send(response: ServerResponse, status: number, body: unknown, allowedOrigin: string): void {
  response.writeHead(status, corsHeaders(allowedOrigin));
  response.end(JSON.stringify(body));
}

function listen(server: Server, port: number): Promise<void> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
}

function closeServer(server: Server): Promise<void> {
  return new Promise((resolve, reject) => {
    server.close((error) => (error === undefined ? resolve() : reject(error)));
  });
}
