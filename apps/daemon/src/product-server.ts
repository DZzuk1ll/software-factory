import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, realpathSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { dirname, join, resolve } from "node:path";
import { FactoryStateStore } from "@sssf/persistence";
import { PiProductSession, PiRpcProcess, type PiCapabilities, type PiSessionLaunch } from "@sssf/pi-runtime";
import { ProjectScanError } from "@sssf/project-profile";
import {
  CreateProjectRequestSchema,
  CreateTaskRequestSchema,
  CreateWorkflowRequestSchema,
  EntityIdSchema,
  FactorySnapshotSchema,
  MergeTaskRequestSchema,
  SaveWorkflowDraftRequestSchema,
  SessionMessageSchema,
  StartWorkflowDraftRequestSchema,
  TaskActionRequestSchema,
  WorkflowDraftMessageRequestSchema,
  WorkflowImportRequestSchema,
  type FactoryDocument,
  type FactorySnapshot,
  type ProjectRecord,
  type TaskRecord,
} from "@sssf/shared";
import { SingleWorktreeManager, type ManagedWorktree } from "@sssf/workspace";
import { z } from "zod";
import { TaskRunner, type TaskSessionLaunch } from "./task-runner.js";
import {
  WorkflowDesigner,
  type WorkflowDraftSession,
  type WorkflowDraftSessionLaunch,
} from "./workflow-designer.js";
import { WorkflowService } from "./workflow-service.js";

const MAX_REQUEST_BYTES = 64 * 1024;
const DEFAULT_ORIGIN = "http://127.0.0.1:5173";

export interface ProductPiRuntime {
  capabilities(project: ProjectRecord): Promise<PiCapabilities>;
  createTaskSession(launch: TaskSessionLaunch): Promise<PiProductSession>;
  createDraftSession(launch: WorkflowDraftSessionLaunch): Promise<WorkflowDraftSession>;
  close(): Promise<void>;
}

export interface ProductServerOptions {
  readonly databasePath: string;
  readonly dataDir?: string;
  readonly worktreeRoot?: string;
  readonly piPath?: string;
  readonly piRuntime?: ProductPiRuntime;
  readonly port: number;
  readonly allowedOrigin?: string;
}

export interface StartedProductServer {
  readonly url: string;
  close(): Promise<void>;
}

interface RouteContext {
  readonly allowedOrigin: string;
  readonly store: FactoryStateStore;
  readonly workflows: WorkflowService;
  readonly designer: WorkflowDesigner;
  readonly tasks: TaskRunner;
  readonly pi: ProductPiRuntime;
  readonly worktreesFor: (project: ProjectRecord) => SingleWorktreeManager;
}

export async function startProductServer(options: ProductServerOptions): Promise<StartedProductServer> {
  const databasePath = resolve(z.string().trim().min(1).parse(options.databasePath));
  const dataDir = resolve(z.string().trim().min(1).parse(options.dataDir ?? dirname(databasePath)));
  const sessionRoot = join(dataDir, "sessions");
  const configuredWorktreeRoot = resolve(z.string().trim().min(1).parse(options.worktreeRoot ?? join(dataDir, "worktrees")));
  const piPath = z.string().trim().min(1).parse(options.piPath ?? "pi");
  const port = z.number().int().min(0).max(65_535).parse(options.port);
  const allowedOrigin = z.string().url().parse(options.allowedOrigin ?? DEFAULT_ORIGIN);
  mkdirSync(dirname(databasePath), { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(sessionRoot, { recursive: true });
  mkdirSync(configuredWorktreeRoot, { recursive: true });
  const worktreeRoot = realpathSync(configuredWorktreeRoot);

  const store = new FactoryStateStore(databasePath);
  const pi = options.piRuntime ?? new LocalPiRuntime(piPath, sessionRoot);
  const worktreesFor = (project: ProjectRecord) => new SingleWorktreeManager({
    repository: project.canonicalPath,
    workspaceRoot: worktreeRoot,
    executeApproved: async () => {
      throw new Error("Product task execution is owned by Pi sessions.");
    },
  });
  const tasks = new TaskRunner({
    store,
    sessionRoot,
    worktreePathFor: (_project, taskId) => join(worktreeRoot, taskId),
    worktreesFor,
    createSession: async (launch) => pi.createTaskSession(launch),
  });
  const workflows = new WorkflowService(store);
  const designer = new WorkflowDesigner({
    store,
    sessionRoot,
    createSession: async (launch) => pi.createDraftSession(launch),
  });

  try {
    await tasks.recoverInterrupted();
  } catch (error: unknown) {
    await closeResources(pi, store);
    throw error;
  }

  const context: RouteContext = { allowedOrigin, store, workflows, designer, tasks, pi, worktreesFor };
  const server = createServer((request, response) => void route(request, response, context));
  try {
    await listen(server, port);
  } catch (error: unknown) {
    await closeResources(pi, store);
    throw error;
  }
  const address = server.address();
  if (address === null || typeof address === "string") {
    await closeServer(server);
    await closeResources(pi, store);
    throw new Error("Product server did not bind a TCP address.");
  }
  let closed = false;
  return {
    url: `http://127.0.0.1:${String(address.port)}`,
    close: async () => {
      if (closed) return;
      closed = true;
      await closeServer(server);
      await closeResources(pi, store);
    },
  };
}

async function route(request: IncomingMessage, response: ServerResponse, context: RouteContext): Promise<void> {
  if (request.headers.origin !== undefined && request.headers.origin !== context.allowedOrigin) {
    send(response, 403, "request.origin-denied", "Request origin is not allowed.", context.allowedOrigin);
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
      sendJson(response, 200, snapshot(context), context.allowedOrigin);
      return;
    }

    if (request.method === "POST" && url.pathname === "/api/projects") {
      const input = CreateProjectRequestSchema.parse(await readJson(request));
      await context.workflows.addProject(input.path);
      sendSnapshot(response, context);
      return;
    }

    const capabilities = match(url.pathname, /^\/api\/projects\/([^/]+)\/pi-capabilities$/u);
    if (request.method === "GET" && capabilities !== null) {
      const project = requireProject(context.store.load().document, EntityIdSchema.parse(capabilities));
      sendJson(response, 200, await context.pi.capabilities(project), context.allowedOrigin);
      return;
    }

    if (request.method === "POST" && url.pathname === "/api/workflows") {
      const input = CreateWorkflowRequestSchema.parse(await readJson(request));
      if (input.projectId !== null) requireProject(context.store.load().document, input.projectId);
      context.workflows.saveWorkflow(input);
      sendSnapshot(response, context);
      return;
    }

    const workflowEdit = match(url.pathname, /^\/api\/workflows\/([^/]+)$/u);
    if (request.method === "PUT" && workflowEdit !== null) {
      const id = EntityIdSchema.parse(workflowEdit);
      requireWorkflow(context.store.load().document, id);
      const input = CreateWorkflowRequestSchema.parse(await readJson(request));
      if (input.projectId !== null) requireProject(context.store.load().document, input.projectId);
      context.workflows.saveWorkflow({ ...input, id });
      sendSnapshot(response, context);
      return;
    }

    if (request.method === "POST" && url.pathname === "/api/workflows/import") {
      const input = WorkflowImportRequestSchema.parse(await readJson(request));
      requireProject(context.store.load().document, input.projectId);
      context.workflows.importWorkflow(input.projectId, input.workflow);
      sendSnapshot(response, context);
      return;
    }

    const workflowExport = match(url.pathname, /^\/api\/workflows\/([^/]+)\/export$/u);
    if (request.method === "GET" && workflowExport !== null) {
      const id = EntityIdSchema.parse(workflowExport);
      requireWorkflow(context.store.load().document, id);
      sendJson(response, 200, context.workflows.exportWorkflow(id), context.allowedOrigin);
      return;
    }

    if (request.method === "POST" && url.pathname === "/api/workflow-drafts") {
      const input = StartWorkflowDraftRequestSchema.parse(await readJson(request));
      requireProject(context.store.load().document, input.projectId);
      const { projectId, ...requestInput } = input;
      await context.designer.startDraft(projectId, requestInput);
      sendSnapshot(response, context);
      return;
    }

    const draftMessage = match(url.pathname, /^\/api\/workflow-drafts\/([^/]+)\/messages$/u);
    if (request.method === "POST" && draftMessage !== null) {
      const id = EntityIdSchema.parse(draftMessage);
      requireDraft(context.store.load().document, id);
      const input = WorkflowDraftMessageRequestSchema.parse(await readJson(request));
      await context.designer.continueDraft(id, input.message);
      sendSnapshot(response, context);
      return;
    }

    const draftSave = match(url.pathname, /^\/api\/workflow-drafts\/([^/]+)\/save$/u);
    if (request.method === "POST" && draftSave !== null) {
      const id = EntityIdSchema.parse(draftSave);
      requireDraft(context.store.load().document, id);
      const input = SaveWorkflowDraftRequestSchema.parse(await readJson(request));
      await context.designer.saveDraft(id, input.name);
      sendSnapshot(response, context);
      return;
    }

    const draftDelete = match(url.pathname, /^\/api\/workflow-drafts\/([^/]+)$/u);
    if (request.method === "DELETE" && draftDelete !== null) {
      const id = EntityIdSchema.parse(draftDelete);
      requireDraft(context.store.load().document, id);
      await context.designer.discardDraft(id);
      sendSnapshot(response, context);
      return;
    }

    if (request.method === "POST" && url.pathname === "/api/tasks") {
      const input = CreateTaskRequestSchema.parse(await readJson(request));
      requireProject(context.store.load().document, input.projectId);
      await context.tasks.createAndStart(input);
      sendSnapshot(response, context);
      return;
    }

    const taskAction = match(url.pathname, /^\/api\/tasks\/([^/]+)\/actions$/u);
    if (request.method === "POST" && taskAction !== null) {
      const id = EntityIdSchema.parse(taskAction);
      requireTask(context.store.load().document, id);
      const action = TaskActionRequestSchema.parse(await readJson(request));
      await dispatchAction(context.tasks, id, action);
      sendSnapshot(response, context);
      return;
    }

    const taskMessages = /^\/api\/tasks\/([^/]+)\/steps\/([^/]+)\/messages$/u.exec(url.pathname);
    if (request.method === "GET" && taskMessages !== null) {
      const taskId = EntityIdSchema.parse(taskMessages[1]);
      const stepRunId = EntityIdSchema.parse(taskMessages[2]);
      requireTask(context.store.load().document, taskId);
      const messages = await context.tasks.messages(taskId, stepRunId);
      sendJson(response, 200, z.array(SessionMessageSchema).parse(messages), context.allowedOrigin);
      return;
    }

    const taskMerge = match(url.pathname, /^\/api\/tasks\/([^/]+)\/merge$/u);
    if (request.method === "POST" && taskMerge !== null) {
      const id = EntityIdSchema.parse(taskMerge);
      requireTask(context.store.load().document, id);
      const input = MergeTaskRequestSchema.parse(await readJson(request));
      if (input.taskId !== id) throw new RequestError(400, "request.invalid", "Task ID does not match the route.");
      await mergeTask(context, id);
      sendSnapshot(response, context);
      return;
    }

    throw new RequestError(404, "request.not-found", "API route does not exist.");
  } catch (error: unknown) {
    sendError(response, error, context.allowedOrigin);
  }
}

async function dispatchAction(tasks: TaskRunner, taskId: string, action: z.infer<typeof TaskActionRequestSchema>): Promise<void> {
  switch (action.action) {
    case "approve": await tasks.approve(taskId); break;
    case "append": await tasks.appendInstruction(taskId, action.message); break;
    case "pause": await tasks.pause(taskId); break;
    case "resume": await tasks.resume(taskId); break;
    case "skip": await tasks.skip(taskId); break;
    case "retry": await tasks.retry(taskId, false); break;
    case "reset": await tasks.retry(taskId, true); break;
    case "return": await tasks.returnTo(taskId, action.stepId); break;
    case "cancel": await tasks.cancel(taskId); break;
  }
}

async function mergeTask(context: RouteContext, taskId: string): Promise<void> {
  const task = requireTask(context.store.load().document, taskId);
  if (task.status !== "delivery_ready" || task.deliverySummary === null) {
    throw new RequestError(409, "task.not-deliverable", "Task is not ready to merge.");
  }
  const project = requireProject(context.store.load().document, task.projectId);
  const manager = context.worktreesFor(project);
  const workspace: ManagedWorktree = {
    workspaceId: task.id,
    branch: task.taskBranch,
    path: task.worktreePath,
    baseOid: await manager.resolveBranchOid(task.targetBranch),
  };
  try {
    await manager.mergeToTarget(workspace, task.targetBranch);
  } catch (error: unknown) {
    const conflicted = existsSync(join(project.canonicalPath, ".git", "MERGE_HEAD")) ||
      (error instanceof Error && /CONFLICT|Automatic merge failed/iu.test(error.message));
    updateMerge(context.store, taskId, conflicted ? "conflicted" : "failed");
    if (conflicted) throw new RequestError(409, "task.merge-conflict", "Task branch has merge conflicts.");
    throw error;
  }
  updateMerge(context.store, taskId, "merged");
}

function updateMerge(store: FactoryStateStore, taskId: string, status: "merged" | "conflicted" | "failed"): void {
  store.update((document) => ({
    ...document,
    tasks: document.tasks.map((task) => task.id !== taskId || task.deliverySummary === null ? task : {
      ...task,
      status: status === "merged" ? "merged" as const : task.status,
      deliverySummary: { ...task.deliverySummary, mergeStatus: status },
      updatedAt: new Date().toISOString(),
    }),
  }));
}

class LocalPiRuntime implements ProductPiRuntime {
  readonly #piPath: string;
  readonly #sessionRoot: string;
  readonly #processes = new Set<PiRpcProcess>();

  public constructor(piPath: string, sessionRoot: string) {
    this.#piPath = piPath;
    this.#sessionRoot = sessionRoot;
  }

  public async capabilities(project: ProjectRecord): Promise<PiCapabilities> {
    const rpc = await this.#start({
      cwd: project.canonicalPath,
      sessionDir: join(this.#sessionRoot, "capabilities"),
      sessionId: randomUUID(),
      name: `capabilities:${project.id}`,
      model: "inherit",
      thinking: "medium",
    });
    try {
      return await rpc.discoverCapabilities();
    } finally {
      await this.#stop(rpc);
    }
  }

  public async createTaskSession(launch: TaskSessionLaunch): Promise<PiProductSession> {
    const rpc = await this.#start({
      cwd: launch.cwd,
      sessionDir: launch.sessionDir,
      sessionId: launch.sessionId,
      name: launch.name,
      model: launch.model,
      thinking: launch.thinking,
    });
    rpc.onEvent(launch.onEvent);
    return new PiProductSession(rpc, launch.profileCommand);
  }

  public async createDraftSession(launch: WorkflowDraftSessionLaunch): Promise<WorkflowDraftSession> {
    const rpc = await this.#start({
      cwd: launch.cwd,
      sessionDir: launch.sessionDir,
      sessionId: launch.sessionId,
      name: launch.name,
      model: launch.model,
      thinking: launch.thinking,
      tools: launch.tools,
    });
    const session = new PiProductSession(rpc, launch.profileCommand);
    return {
      run: async (prompt) => session.run(prompt),
      messages: async () => session.messages(),
      stop: async () => this.#stop(rpc),
    };
  }

  public async close(): Promise<void> {
    const results = await Promise.allSettled([...this.#processes].map(async (rpc) => this.#stop(rpc)));
    const failures = results.flatMap((result) => result.status === "rejected" ? [result.reason] : []);
    if (failures.length !== 0) throw new AggregateError(failures, "Failed to stop Pi sessions.");
  }

  async #start(launch: Omit<PiSessionLaunch, "executable">): Promise<PiRpcProcess> {
    const rpc = new PiRpcProcess({ executable: this.#piPath, ...launch });
    this.#processes.add(rpc);
    try {
      await rpc.start();
      return rpc;
    } catch (error: unknown) {
      this.#processes.delete(rpc);
      throw error;
    }
  }

  async #stop(rpc: PiRpcProcess): Promise<void> {
    try {
      await rpc.stop();
    } finally {
      this.#processes.delete(rpc);
    }
  }
}

class RequestError extends Error {
  public constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "RequestError";
  }
}

function sendError(response: ServerResponse, error: unknown, allowedOrigin: string): void {
  if (error instanceof RequestError) {
    send(response, error.status, error.code, error.message, allowedOrigin);
  } else if (error instanceof ProjectScanError) {
    send(response, 400, error.code, error.message, allowedOrigin);
  } else if (error instanceof z.ZodError || error instanceof SyntaxError) {
    send(response, 400, "request.invalid", "Request data is invalid.", allowedOrigin);
  } else if (error instanceof Error && /does not exist|not found/iu.test(error.message)) {
    send(response, 404, "resource.not-found", "Requested resource does not exist.", allowedOrigin);
  } else {
    send(response, 500, "server.internal", "Local daemon could not complete the request.", allowedOrigin);
  }
}

function snapshot(context: RouteContext): FactorySnapshot {
  return FactorySnapshotSchema.parse(context.store.load().document);
}

function sendSnapshot(response: ServerResponse, context: RouteContext): void {
  sendJson(response, 200, snapshot(context), context.allowedOrigin);
}

function requireProject(document: FactoryDocument, projectId: string): ProjectRecord {
  const project = document.projects.find((candidate) => candidate.id === projectId);
  if (project === undefined) throw new RequestError(404, "project.not-found", "Project does not exist.");
  return project;
}

function requireWorkflow(document: FactoryDocument, workflowId: string): void {
  if (!document.workflows.some((candidate) => candidate.id === workflowId)) {
    throw new RequestError(404, "workflow.not-found", "Workflow does not exist.");
  }
}

function requireDraft(document: FactoryDocument, draftId: string): void {
  if (!document.drafts.some((candidate) => candidate.id === draftId)) {
    throw new RequestError(404, "workflow-draft.not-found", "Workflow draft does not exist.");
  }
}

function requireTask(document: FactoryDocument, taskId: string): TaskRecord {
  const task = document.tasks.find((candidate) => candidate.id === taskId);
  if (task === undefined) throw new RequestError(404, "task.not-found", "Task does not exist.");
  return task;
}

function match(pathname: string, expression: RegExp): string | null {
  return expression.exec(pathname)?.[1] ?? null;
}

async function readJson(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const bytes = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : Buffer.from(chunk);
    size += bytes.byteLength;
    if (size > MAX_REQUEST_BYTES) throw new SyntaxError("Request body is too large.");
    chunks.push(bytes);
  }
  return JSON.parse(Buffer.concat(chunks, size).toString("utf8")) as unknown;
}

function corsHeaders(allowedOrigin: string): Readonly<Record<string, string>> {
  return {
    "access-control-allow-origin": allowedOrigin,
    "access-control-allow-methods": "GET, POST, PUT, DELETE, OPTIONS",
    "access-control-allow-headers": "content-type",
    "content-type": "application/json; charset=utf-8",
    vary: "origin",
  };
}

function send(response: ServerResponse, status: number, code: string, message: string, allowedOrigin: string): void {
  sendJson(response, status, { code, message }, allowedOrigin);
}

function sendJson(response: ServerResponse, status: number, body: unknown, allowedOrigin: string): void {
  response.writeHead(status, corsHeaders(allowedOrigin));
  response.end(JSON.stringify(body));
}

function listen(server: Server, port: number): Promise<void> {
  return new Promise((resolveListen, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => {
      server.off("error", reject);
      resolveListen();
    });
  });
}

function closeServer(server: Server): Promise<void> {
  return new Promise((resolveClose, reject) => {
    server.close((error) => error === undefined ? resolveClose() : reject(error));
  });
}

async function closeResources(pi: ProductPiRuntime, store: FactoryStateStore): Promise<void> {
  try {
    await pi.close();
  } finally {
    store.close();
  }
}
