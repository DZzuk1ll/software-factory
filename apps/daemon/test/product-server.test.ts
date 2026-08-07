import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PiProductSession, PiRpcProcess, type PiCapabilities } from "@sssf/pi-runtime";
import {
  FactorySnapshotSchema,
  WorkflowExportSchema,
  type FactorySnapshot,
  type Workflow,
  type WorkflowStep,
} from "@sssf/shared";
import { afterEach, describe, expect, test } from "vitest";
import {
  startProductServer,
  type ProductPiRuntime,
  type StartedProductServer,
} from "../src/product-server.js";
import type { TaskSessionLaunch } from "../src/task-runner.js";
import type { WorkflowDraftSession, WorkflowDraftSessionLaunch } from "../src/workflow-designer.js";

const roots: string[] = [];
const servers: StartedProductServer[] = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map(async (server) => server.close()));
  for (const root of roots.splice(0)) rmSync(root, { force: true, recursive: true });
});

describe("loopback Product API", () => {
  test("persists the project-to-merge workflow across a daemon restart", async () => {
    const paths = repository();
    const firstPi = new FakePiRuntime();
    const first = await start(paths, firstPi);

    const added = await mutate(first.url, "POST", "/api/projects", { path: paths.repository });
    const project = added.projects[0];
    if (project === undefined) throw new Error("Expected an added project.");

    const capabilities = await jsonRequest(first.url, "GET", `/api/projects/${project.id}/pi-capabilities`);
    expect(capabilities).toMatchObject({ currentModel: { provider: "fake", id: "model" }, thinking: "medium" });

    const created = await mutate(first.url, "POST", "/api/workflows", workflowInput(project.id, "API workflow"));
    const workflow = requireWorkflow(created, "API workflow");
    const edited = await mutate(first.url, "PUT", `/api/workflows/${workflow.id}`, {
      ...workflowInput(project.id, "Edited API workflow"),
      description: "Edited through PUT.",
    });
    const selected = requireWorkflow(edited, "Edited API workflow");
    expect(selected).toMatchObject({ id: workflow.id, version: 2 });

    const exported = WorkflowExportSchema.parse(
      await jsonRequest(first.url, "GET", `/api/workflows/${selected.id}/export`),
    );
    const imported = await mutate(first.url, "POST", "/api/workflows/import", { projectId: project.id, workflow: exported });
    expect(imported.workflows.filter((candidate) => candidate.projectId === project.id)).toHaveLength(2);

    const drafted = await mutate(first.url, "POST", "/api/workflow-drafts", {
      projectId: project.id,
      prompt: "Design a workflow for this repository.",
      model: "inherit",
      thinking: "medium",
      profileCommand: null,
    });
    const draft = drafted.drafts[0];
    if (draft === undefined) throw new Error("Expected a workflow draft.");
    expect(draft.proposal).not.toBeNull();
    const continued = await mutate(first.url, "POST", `/api/workflow-drafts/${draft.id}/messages`, {
      message: "Add a final review.",
    });
    expect(continued.drafts[0]?.conversation).toHaveLength(4);
    const savedDraft = await mutate(first.url, "POST", `/api/workflow-drafts/${draft.id}/save`, {
      name: "AI workflow",
    });
    expect(savedDraft.drafts).toEqual([]);
    expect(requireWorkflow(savedDraft, "AI workflow").version).toBe(1);

    const disposable = await mutate(first.url, "POST", "/api/workflow-drafts", {
      projectId: project.id,
      prompt: "Design a disposable workflow.",
      model: "inherit",
      thinking: "medium",
      profileCommand: null,
    });
    const disposableId = disposable.drafts[0]?.id;
    if (disposableId === undefined) throw new Error("Expected a disposable draft.");
    expect((await mutate(first.url, "DELETE", `/api/workflow-drafts/${disposableId}`)).drafts).toEqual([]);

    const started = await mutate(first.url, "POST", "/api/tasks", {
      projectId: project.id,
      goal: "Complete the persistent API flow.",
      targetBranch: "main",
      workflowSnapshot: selected,
    });
    const taskId = started.tasks[0]?.id;
    if (taskId === undefined) throw new Error("Expected a task.");
    const awaiting = await poll(first.url, (snapshot) => snapshot.tasks[0]?.status === "awaiting_user");
    const run = awaiting.tasks[0]?.stepRuns[0];
    if (run === undefined) throw new Error("Expected a step run.");
    const messages = await jsonRequest(first.url, "GET", `/api/tasks/${taskId}/steps/${run.id}/messages`);
    expect(messages).toEqual([
      expect.objectContaining({ role: "user" }),
      expect.objectContaining({ role: "assistant", content: expect.stringContaining("SSSF_RESULT") }),
    ]);

    const delivered = await mutate(first.url, "POST", `/api/tasks/${taskId}/actions`, { action: "approve" });
    expect(delivered.tasks[0]?.status).toBe("delivery_ready");
    await close(first);
    expect(firstPi.closeCount).toBe(1);

    const reopened = await start(paths, new FakePiRuntime());
    expect((await factory(reopened.url)).tasks[0]?.status).toBe("delivery_ready");
    const merged = await mutate(reopened.url, "POST", `/api/tasks/${taskId}/merge`, { taskId });
    expect(merged.tasks[0]).toMatchObject({ status: "merged", deliverySummary: { mergeStatus: "merged" } });
  });

  test("returns 409 and preserves the delivery when Git reports a merge conflict", async () => {
    const paths = repository();
    const server = await start(paths, new FakePiRuntime());
    const added = await mutate(server.url, "POST", "/api/projects", { path: paths.repository });
    const projectId = added.projects[0]?.id;
    if (projectId === undefined) throw new Error("Expected an added project.");
    const workflows = await mutate(server.url, "POST", "/api/workflows", workflowInput(projectId, "Conflict workflow"));
    const workflow = requireWorkflow(workflows, "Conflict workflow");
    const started = await mutate(server.url, "POST", "/api/tasks", {
      projectId,
      goal: "Create a merge conflict.",
      targetBranch: "main",
      workflowSnapshot: workflow,
    });
    const taskId = started.tasks[0]?.id;
    if (taskId === undefined) throw new Error("Expected a task.");
    await poll(server.url, (snapshot) => snapshot.tasks[0]?.status === "awaiting_user");
    const delivered = await mutate(server.url, "POST", `/api/tasks/${taskId}/actions`, { action: "approve" });
    const worktreePath = delivered.tasks[0]?.worktreePath;
    if (worktreePath === undefined) throw new Error("Expected a task worktree.");

    writeFileSync(join(paths.repository, "package.json"), JSON.stringify({ name: "main-change" }));
    git(paths.repository, ["add", "package.json"]);
    git(paths.repository, ["-c", "user.name=SSSF", "-c", "user.email=sssf@example.invalid", "commit", "-m", "main change"]);
    writeFileSync(join(worktreePath, "package.json"), JSON.stringify({ name: "task-change" }));
    git(worktreePath, ["add", "package.json"]);
    git(worktreePath, ["-c", "user.name=SSSF", "-c", "user.email=sssf@example.invalid", "commit", "-m", "task change"]);

    const response = await fetch(`${server.url}/api/tasks/${taskId}/merge`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ taskId }),
    });

    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: "task.merge-conflict" });
    expect((await factory(server.url)).tasks[0]).toMatchObject({
      status: "delivery_ready",
      deliverySummary: { mergeStatus: "conflicted" },
    });
  });

  test("enforces origin, request decoding, size, missing records, and generic server errors", async () => {
    const paths = repository();
    const pi = new FakePiRuntime();
    const server = await start(paths, pi);

    const denied = await fetch(`${server.url}/api/factory`, { headers: { origin: "http://malicious.example" } });
    expect(denied.status).toBe(403);

    const malformed = await fetch(`${server.url}/api/projects`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{",
    });
    expect(malformed.status).toBe(400);

    const invalid = await fetch(`${server.url}/api/projects`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ path: paths.repository, extra: true }),
    });
    expect(invalid.status).toBe(400);

    const oversized = await fetch(`${server.url}/api/projects`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ path: "x".repeat(65 * 1024) }),
    });
    expect(oversized.status).toBe(400);

    const missing = await fetch(`${server.url}/api/workflows/${randomUUID()}/export`);
    expect(missing.status).toBe(404);

    const added = await mutate(server.url, "POST", "/api/projects", { path: paths.repository });
    const projectId = added.projects[0]?.id;
    if (projectId === undefined) throw new Error("Expected an added project.");
    pi.failCapabilities = true;
    const failed = await fetch(`${server.url}/api/projects/${projectId}/pi-capabilities`);
    expect(failed.status).toBe(500);
    const body = await failed.text();
    expect(body).not.toContain("secret fake stack detail");
  });

  test("decodes UTF-8 once after a multibyte character is split across HTTP chunks", async () => {
    const paths = repository();
    const server = await start(paths, new FakePiRuntime());
    const added = await mutate(server.url, "POST", "/api/projects", { path: paths.repository });
    const projectId = added.projects[0]?.id;
    if (projectId === undefined) throw new Error("Expected an added project.");
    const body = Buffer.from(JSON.stringify(workflowInput(projectId, "中文流程")));
    const markerOffset = body.indexOf(Buffer.from("中文流程"));
    if (markerOffset < 0) throw new Error("Expected UTF-8 workflow name bytes.");

    const response = await splitRequest(server.url, "/api/workflows", [
      body.subarray(0, markerOffset + 1),
      body.subarray(markerOffset + 1),
    ]);

    expect(response.status).toBe(200);
    expect(requireWorkflow(FactorySnapshotSchema.parse(response.body), "中文流程").name).toBe("中文流程");
  });
});

interface TestPaths {
  readonly root: string;
  readonly repository: string;
  readonly databasePath: string;
  readonly dataDir: string;
  readonly worktreeRoot: string;
}

class FakePiRuntime implements ProductPiRuntime {
  readonly #drafts = new Map<string, FakeDraftSession>();
  closeCount = 0;
  failCapabilities = false;

  public async capabilities(): Promise<PiCapabilities> {
    if (this.failCapabilities) throw new Error("secret fake stack detail");
    return {
      commands: [],
      models: [{ provider: "fake", id: "model", name: "Fake Model" }],
      thinkingLevels: ["medium"],
      currentModel: { provider: "fake", id: "model" },
      thinking: "medium",
      sessionFile: null,
    };
  }

  public async createTaskSession(launch: TaskSessionLaunch): Promise<PiProductSession> {
    return new FakeTaskSession(launch);
  }

  public async createDraftSession(launch: WorkflowDraftSessionLaunch): Promise<WorkflowDraftSession> {
    const session = new FakeDraftSession();
    this.#drafts.set(launch.sessionId, session);
    return session;
  }

  public async close(): Promise<void> {
    this.closeCount += 1;
    await Promise.all([...this.#drafts.values()].map(async (session) => session.stop()));
  }
}

class FakeTaskSession extends PiProductSession {
  readonly #launch: TaskSessionLaunch;

  public constructor(launch: TaskSessionLaunch) {
    super(new PiRpcProcess({
      executable: "/bin/true",
      cwd: launch.cwd,
      sessionDir: launch.sessionDir,
      sessionId: launch.sessionId,
      name: launch.name,
      model: launch.model,
      thinking: launch.thinking,
    }), launch.profileCommand);
    this.#launch = launch;
  }

  public override async run(prompt: string): Promise<void> {
    const timestamp = Date.now();
    this.#launch.onEvent({
      type: "message_end",
      message: { id: `user-${this.#launch.sessionId}`, role: "user", content: prompt, timestamp },
    });
    this.#launch.onEvent({
      type: "message_end",
      message: {
        id: `assistant-${this.#launch.sessionId}`,
        role: "assistant",
        content: [
          { type: "text", text: resultText(this.#launch.step.name) },
        ],
        timestamp: timestamp + 1,
      },
    });
  }

  public override async messages(): Promise<readonly unknown[]> {
    return [];
  }
}

class FakeDraftSession implements WorkflowDraftSession {
  readonly #messages: unknown[] = [];
  #turn = 0;

  public async run(prompt: string): Promise<void> {
    const turn = this.#turn++;
    const timestamp = Date.now() + turn * 2;
    this.#messages.push(
      { id: `draft-user-${String(turn)}`, role: "user", content: prompt, timestamp },
      {
        id: `draft-assistant-${String(turn)}`,
        role: "assistant",
        content: [{ type: "text", text: draftProposal() }],
        timestamp: timestamp + 1,
      },
    );
  }

  public async messages(): Promise<readonly unknown[]> {
    return this.#messages;
  }

  public async stop(): Promise<void> {}
}

function repository(): TestPaths {
  const root = mkdtempSync(join(tmpdir(), "sssf-product-api-"));
  roots.push(root);
  const repository = join(root, "repository");
  const dataDir = join(root, "data");
  const worktreeRoot = join(root, "worktrees");
  mkdirSync(repository);
  mkdirSync(dataDir);
  mkdirSync(worktreeRoot);
  writeFileSync(join(repository, "package.json"), JSON.stringify({ name: "product-api-fixture" }));
  git(repository, ["init", "-b", "main"]);
  git(repository, ["add", "."]);
  git(repository, ["-c", "user.name=SSSF", "-c", "user.email=sssf@example.invalid", "commit", "-m", "initial"]);
  return { root, repository, databasePath: join(dataDir, "factory.sqlite"), dataDir, worktreeRoot };
}

async function start(paths: TestPaths, piRuntime: ProductPiRuntime): Promise<StartedProductServer> {
  const server = await startProductServer({
    databasePath: paths.databasePath,
    dataDir: paths.dataDir,
    worktreeRoot: paths.worktreeRoot,
    piRuntime,
    port: 0,
  });
  servers.push(server);
  return server;
}

async function close(server: StartedProductServer): Promise<void> {
  servers.splice(servers.indexOf(server), 1);
  await server.close();
}

function workflowInput(projectId: string, name: string) {
  return {
    projectId,
    name,
    description: "A one-step API workflow.",
    steps: [step()],
  };
}

function step(): WorkflowStep {
  return {
    id: randomUUID(),
    name: "Review",
    purpose: "Review the requested work.",
    profileCommand: null,
    model: "inherit",
    thinking: "medium",
    prompt: "Review the work and report the result.",
    weight: 100,
    requiresApproval: true,
    handoffStepIds: [],
  };
}

function resultText(name: string): string {
  return [
    "```SSSF_RESULT",
    JSON.stringify({
      summary: `${name} complete.`,
      artifacts: [],
      reportedValidation: ["fake deterministic validation"],
      risks: [],
      nextActions: [],
    }),
    "```",
  ].join("\n");
}

function draftProposal(): string {
  return [
    "```SSSF_WORKFLOW",
    JSON.stringify({
      name: "Generated",
      description: "Generated by fake Pi.",
      steps: [{ ...step(), id: "generated-step" }],
    }),
    "```",
  ].join("\n");
}

function requireWorkflow(snapshot: FactorySnapshot, name: string): Workflow {
  const workflow = snapshot.workflows.find((candidate) => candidate.name === name);
  if (workflow === undefined) throw new Error(`Expected workflow ${name}.`);
  return workflow;
}

async function mutate(
  baseUrl: string,
  method: "POST" | "PUT" | "DELETE",
  path: string,
  body?: Readonly<Record<string, unknown>>,
): Promise<FactorySnapshot> {
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers: { "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  expect(response.status).toBe(200);
  return FactorySnapshotSchema.parse(await response.json());
}

async function factory(baseUrl: string): Promise<FactorySnapshot> {
  return FactorySnapshotSchema.parse(await jsonRequest(baseUrl, "GET", "/api/factory"));
}

async function poll(baseUrl: string, predicate: (snapshot: FactorySnapshot) => boolean): Promise<FactorySnapshot> {
  const deadline = Date.now() + 2_000;
  let latest: FactorySnapshot | undefined;
  for (;;) {
    const snapshot = await factory(baseUrl);
    latest = snapshot;
    if (predicate(snapshot)) return snapshot;
    if (Date.now() >= deadline) throw new Error(`Timed out polling factory state: ${JSON.stringify(latest.tasks[0])}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

async function jsonRequest(baseUrl: string, method: "GET", path: string): Promise<unknown> {
  const response = await fetch(`${baseUrl}${path}`, { method });
  expect(response.status).toBe(200);
  return await response.json() as unknown;
}

async function splitRequest(
  baseUrl: string,
  path: string,
  chunks: readonly Buffer[],
): Promise<{ readonly status: number; readonly body: unknown }> {
  return await new Promise((resolveResponse, reject) => {
    const request = httpRequest(`${baseUrl}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
    }, (response) => {
      const responseChunks: Buffer[] = [];
      response.on("data", (chunk: Buffer) => responseChunks.push(chunk));
      response.once("error", reject);
      response.once("end", () => {
        resolveResponse({
          status: response.statusCode ?? 0,
          body: JSON.parse(Buffer.concat(responseChunks).toString("utf8")) as unknown,
        });
      });
    });
    request.once("error", reject);
    const first = chunks[0];
    const rest = chunks.slice(1);
    if (first === undefined) throw new Error("Expected request chunks.");
    request.write(first);
    setTimeout(() => {
      for (const chunk of rest) request.write(chunk);
      request.end();
    }, 5);
  });
}

function git(cwd: string, args: readonly string[]): void {
  const { PATH = "/usr/bin:/bin" } = process.env;
  execFileSync("git", ["-c", "core.hooksPath=/dev/null", ...args], {
    cwd,
    env: { PATH, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" },
    stdio: "ignore",
  });
}
