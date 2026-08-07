import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PiProductSession, PiRpcProcess } from "@sssf/pi-runtime";
import { calculateTaskProgress, type ProjectRecord, type TaskRecord, type Workflow } from "@sssf/shared";
import { afterEach, describe, expect, test } from "vitest";
import { FactoryStateStore } from "../../../packages/persistence/src/index.js";
import { TaskRunner, type TaskSessionLaunch } from "../src/task-runner.js";

const roots: string[] = [];
const stores: FactoryStateStore[] = [];

afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  for (const root of roots.splice(0)) rmSync(root, { force: true, recursive: true });
});

describe("TaskRunner", () => {
  test("runs three independent sessions through approval, selected handoff, and durable delivery", async () => {
    const context = createContext(threeStepWorkflow());

    const created = await context.runner.createAndStart(request(context));
    await waitForTask(context.store, created.id, (task) => task.status === "awaiting_user");

    const awaitingApproval = requireTask(context.store, created.id);
    expect(awaitingApproval.currentStepId).toBe(context.workflow.steps[0]?.id);
    expect(calculateTaskProgress(awaitingApproval)).toBe(30);

    await context.runner.approve(created.id);
    const delivered = await waitForTask(context.store, created.id, (task) => task.status === "delivery_ready");

    expect(context.worktrees.created).toHaveLength(1);
    expect(new Set(context.launches.map((launch) => launch.sessionId)).size).toBe(3);
    expect(context.launches[1]?.prompt).toContain("Summary for Plan");
    expect(context.launches[1]?.prompt).not.toContain("Summary for Deliver");
    expect(calculateTaskProgress(delivered)).toBe(100);
    expect(delivered.deliverySummary).toMatchObject({
      taskGoal: "Ship the requested change.",
      taskBranch: created.taskBranch,
      worktreePath: created.worktreePath,
      mergeStatus: "not_requested",
    });
    expect(delivered.deliverySummary?.agentReportedValidation).toEqual(["pnpm test"]);
    expect(delivered.deliverySummary?.artifactPaths).toEqual([
      "artifact-Plan.md",
      "artifact-Implement.md",
      "artifact-Deliver.md",
    ]);

    const firstRun = delivered.stepRuns[0];
    if (firstRun === undefined) throw new Error("Expected a first run.");
    expect(firstRun.messages).toHaveLength(2);
    expect(firstRun.messages.map((message) => message.role)).toEqual(["user", "assistant"]);
    expect(firstRun.toolTimeline).toEqual([
      expect.objectContaining({ title: "read", status: "running" }),
      expect.objectContaining({ title: "read", status: "completed" }),
    ]);
    expect(JSON.stringify(delivered)).not.toContain("raw-secret");

    const databasePath = context.databasePath;
    context.store.close();
    stores.splice(stores.indexOf(context.store), 1);
    const reopened = new FactoryStateStore(databasePath);
    stores.push(reopened);
    expect(requireTask(reopened, created.id)).toEqual(delivered);
  });

  test("steers an active session and pauses only after its current turn settles", async () => {
    const context = createContext(oneStepWorkflow(false), { holdRuns: true });
    const task = await context.runner.createAndStart(request(context));
    const session = requireSession(context, 0);

    await context.runner.appendInstruction(task.id, "Also update the tests.");
    expect(session.steered).toEqual(["Also update the tests."]);

    await context.runner.pause(task.id);
    expect(requireTask(context.store, task.id)).toMatchObject({ status: "awaiting_user" });
    expect(requireCurrentRun(context.store, task.id).status).toBe("running");

    session.settle();
    await waitForTask(context.store, task.id, (candidate) => requireCurrentRunRecord(candidate).status === "awaiting_user");
    const sessionId = requireCurrentRun(context.store, task.id).piSessionId;

    await context.runner.resume(task.id);
    expect(requireCurrentRun(context.store, task.id).piSessionId).toBe(sessionId);
    expect(session.prompts.at(-1)).toContain("Continue the current step");
    session.settle();
    await waitForTask(context.store, task.id, (candidate) => candidate.status === "delivery_ready");
  });

  test("appends the actual instruction in the same session from pause-requested, paused, and blocked states", async () => {
    const pauseRequested = createContext(oneStepWorkflow(false), { holdRuns: true });
    const firstTask = await pauseRequested.runner.createAndStart(request(pauseRequested));
    const firstSession = requireSession(pauseRequested, 0);
    await pauseRequested.runner.pause(firstTask.id);
    await pauseRequested.runner.appendInstruction(firstTask.id, "Steer before the boundary.");
    expect(requireTask(pauseRequested.store, firstTask.id).status).toBe("running");
    expect(firstSession.steered).toEqual(["Steer before the boundary."]);
    firstSession.settle();
    await waitForTask(pauseRequested.store, firstTask.id, (task) => task.status === "delivery_ready");

    const paused = createContext(oneStepWorkflow(false), { holdRuns: true });
    const secondTask = await paused.runner.createAndStart(request(paused));
    const secondSession = requireSession(paused, 0);
    const secondSessionId = requireCurrentRun(paused.store, secondTask.id).piSessionId;
    await paused.runner.pause(secondTask.id);
    secondSession.settle();
    await waitForTask(paused.store, secondTask.id, (task) => requireCurrentRunRecord(task).status === "awaiting_user");
    await paused.runner.appendInstruction(secondTask.id, "Continue with this exact instruction.");
    expect(requireCurrentRun(paused.store, secondTask.id).piSessionId).toBe(secondSessionId);
    expect(secondSession.prompts.at(-1)).toBe("Continue with this exact instruction.");
    secondSession.settle();
    await waitForTask(paused.store, secondTask.id, (task) => task.status === "delivery_ready");

    const blocked = createContext(oneStepWorkflow(false), { blockFirstRun: true });
    const thirdTask = await blocked.runner.createAndStart(request(blocked));
    await waitForTask(blocked.store, thirdTask.id, (task) => requireCurrentRunRecord(task).status === "blocked");
    const thirdSessionId = requireCurrentRun(blocked.store, thirdTask.id).piSessionId;
    await blocked.runner.appendInstruction(thirdTask.id, "Use the approved fallback.");
    await waitForTask(blocked.store, thirdTask.id, (task) => task.status === "delivery_ready");
    expect(requireSession(blocked, 0).prompts.at(-1)).toBe("Use the approved fallback.");
    expect(requireTask(blocked.store, thirdTask.id).stepRuns[0]?.piSessionId).toBe(thirdSessionId);
  });

  test("skips the current run and advances to the next step", async () => {
    const context = createContext(twoStepWorkflow(), { holdRuns: true });
    const task = await context.runner.createAndStart(request(context));
    const first = requireSession(context, 0);

    await context.runner.skip(task.id);

    expect(first.pauseCount).toBe(1);
    await waitForTask(context.store, task.id, (candidate) => candidate.currentStepId === context.workflow.steps[1]?.id);
    const afterSkip = requireTask(context.store, task.id);
    expect(afterSkip.stepRuns[0]?.status).toBe("skipped");
    expect(calculateTaskProgress(afterSkip)).toBeGreaterThanOrEqual(50);
    const beforeLateSkip = requireTask(context.store, task.id);
    first.emitLate("skip");
    expect(requireTask(context.store, task.id)).toEqual(beforeLateSkip);
    requireSession(context, 1).settle();
    await waitForTask(context.store, task.id, (candidate) => candidate.status === "delivery_ready");
  });

  test("retries in the same session and resets into a new attempt and session", async () => {
    const context = createContext(oneStepWorkflow(true));
    const task = await context.runner.createAndStart(request(context));
    await waitForTask(context.store, task.id, (candidate) => candidate.status === "awaiting_user");
    const original = requireCurrentRun(context.store, task.id);

    await context.runner.retry(task.id, false);
    await waitForCondition(() => requireSession(context, 0).prompts.length === 2);
    await waitForTask(context.store, task.id, (candidate) => candidate.status === "awaiting_user");
    const retried = requireCurrentRun(context.store, task.id);
    expect(retried.attempt).toBe(1);
    expect(retried.piSessionId).toBe(original.piSessionId);

    await context.runner.retry(task.id, true);
    await waitForCondition(() => context.launches.length === 2);
    await waitForTask(context.store, task.id, (candidate) => candidate.status === "awaiting_user");
    const reset = requireCurrentRun(context.store, task.id);
    expect(requireSession(context, 0).pauseCount).toBe(1);
    expect(requireSession(context, 0).pauseStatuses).toEqual(["interrupted"]);
    expect(reset.attempt).toBe(2);
    expect(reset.piSessionId).not.toBe(original.piSessionId);
    const beforeLateReset = requireTask(context.store, task.id);
    requireSession(context, 0).emitLate("reset");
    expect(requireTask(context.store, task.id)).toEqual(beforeLateReset);
  });

  test("returns to an earlier step without rolling back worktree files", async () => {
    const context = createContext(threeStepWorkflow());
    const task = await context.runner.createAndStart(request(context));
    await waitForTask(context.store, task.id, (candidate) => candidate.status === "awaiting_user");
    await context.runner.approve(task.id);
    await waitForTask(context.store, task.id, (candidate) => candidate.status === "delivery_ready");
    const sentinel = join(task.worktreePath, "user-change.txt");
    writeFileSync(sentinel, "keep me");

    const returnStep = context.workflow.steps[1];
    if (returnStep === undefined) throw new Error("Expected a return step.");
    await context.runner.returnTo(task.id, returnStep.id);
    await waitForTask(context.store, task.id, (candidate) => candidate.status === "delivery_ready");

    const returned = requireTask(context.store, task.id);
    expect(readFileSync(sentinel, "utf8")).toBe("keep me");
    expect(returned.stepRuns.filter((run) => run.stepId === returnStep.id).map((run) => run.attempt)).toEqual([1, 2]);
    expect(returned.stepRuns.find((run) => run.stepId === returnStep.id && run.attempt === 1)?.status).toBe("cancelled");
    expect(context.worktrees.created).toHaveLength(1);
    expect(requireSession(context, 1).pauseCount).toBe(1);
    expect(requireSession(context, 2).pauseCount).toBe(1);
    const beforeLateReturn = requireTask(context.store, task.id);
    requireSession(context, 1).emitLate("return");
    expect(requireTask(context.store, task.id)).toEqual(beforeLateReturn);
  });

  test("cancels an active session without letting settlement overwrite the terminal state", async () => {
    const context = createContext(oneStepWorkflow(false), { holdRuns: true });
    const task = await context.runner.createAndStart(request(context));

    await context.runner.cancel(task.id);
    await waitForTask(context.store, task.id, (candidate) => candidate.status === "cancelled");

    expect(requireSession(context, 0).pauseCount).toBe(1);
    expect(requireCurrentRun(context.store, task.id).status).toBe("cancelled");
    const cancelledTask = requireTask(context.store, task.id);
    const revision = context.store.load().revision;
    requireSession(context, 0).emitLate("cancel");
    expect(requireTask(context.store, task.id)).toEqual(cancelledTask);
    expect(context.store.load().revision).toBe(revision);
  });

  test("marks stale running state interrupted during startup recovery", async () => {
    const context = createContext(oneStepWorkflow(false), { holdRuns: true });
    const task = await context.runner.createAndStart(request(context));
    const restarted = context.restartRunner();

    await restarted.recoverInterrupted();

    expect(requireTask(context.store, task.id).status).toBe("interrupted");
    expect(requireCurrentRun(context.store, task.id).status).toBe("interrupted");
    expect(requireTask(context.store, task.id).worktreePath).toBe(task.worktreePath);

    const sessionId = requireCurrentRun(context.store, task.id).piSessionId;
    await restarted.resume(task.id);
    expect(requireCurrentRun(context.store, task.id).piSessionId).toBe(sessionId);
    expect(context.launches).toHaveLength(2);
    expect(context.launches[1]?.sessionId).toBe(sessionId);
    requireSession(context, 1).settle();
    await waitForTask(context.store, task.id, (candidate) => candidate.status === "delivery_ready");
  });

  test("preserves the session identifier when a process error interrupts a task", async () => {
    const context = createContext(oneStepWorkflow(false), { failRuns: true });
    const task = await context.runner.createAndStart(request(context));
    const interrupted = await waitForTask(context.store, task.id, (candidate) => candidate.status === "interrupted");

    expect(requireCurrentRunRecord(interrupted)).toMatchObject({ status: "interrupted", piSessionId: expect.any(String) });
    expect(interrupted.worktreePath).toBe(task.worktreePath);

    await context.runner.cancel(task.id);
    expect(requireSession(context, 0).pauseCount).toBe(1);
  });

  test.each(["resolve", "create"] as const)(
    "persists the intended worktree before %s failure and records interruption",
    async (failure) => {
      const context = createContext(oneStepWorkflow(false), { worktreeFailure: failure });

      const task = await context.runner.createAndStart(request(context));

      expect(context.worktrees.sawPersistedDraft).toBe(true);
      expect(task.status).toBe("interrupted");
      expect(requireCurrentRunRecord(task)).toMatchObject({ status: "interrupted", blockedReason: expect.any(String) });
      expect(task.worktreePath).toBe(context.worktrees.pathFor(task.id));
      expect(context.launches).toHaveLength(0);
    },
  );

  test("records interruption when pause fails during skip", async () => {
    const context = createContext(twoStepWorkflow(), { holdRuns: true, failPause: true });
    const task = await context.runner.createAndStart(request(context));

    const interrupted = await context.runner.skip(task.id);

    expect(interrupted.status).toBe("interrupted");
    expect(requireCurrentRunRecord(interrupted)).toMatchObject({ status: "interrupted", blockedReason: "fake pause failed" });
    expect(context.launches).toHaveLength(1);
  });

  test("records interruption and does not launch a replacement when return-to pause fails", async () => {
    const context = createContext(threeStepWorkflow(), { failPause: true });
    const task = await context.runner.createAndStart(request(context));
    await waitForTask(context.store, task.id, (candidate) => candidate.status === "awaiting_user");
    await context.runner.approve(task.id);
    await waitForTask(context.store, task.id, (candidate) => candidate.status === "delivery_ready");
    const returnStep = context.workflow.steps[1];
    if (returnStep === undefined) throw new Error("Expected a return step.");

    const interrupted = await context.runner.returnTo(task.id, returnStep.id);

    expect(interrupted.status).toBe("interrupted");
    expect(requireCurrentRunRecord(interrupted)).toMatchObject({ status: "interrupted", blockedReason: "fake pause failed" });
    expect(interrupted.stepRuns.filter((run) => run.stepId === returnStep.id)).toHaveLength(1);
    expect(context.launches).toHaveLength(3);
  });

  test("leaves the held active run interrupted without creating a replacement when return-to pause fails", async () => {
    const context = createContext(twoStepWorkflow(), { holdRuns: true, failPause: true });
    const task = await context.runner.createAndStart(request(context));
    const active = requireCurrentRun(context.store, task.id);
    const returnStep = context.workflow.steps[0];
    if (returnStep === undefined) throw new Error("Expected a return step.");

    const interrupted = await context.runner.returnTo(task.id, returnStep.id);

    expect(interrupted).toMatchObject({ status: "interrupted", currentStepId: active.stepId });
    expect(requireCurrentRunRecord(interrupted)).toMatchObject({
      id: active.id,
      attempt: 1,
      status: "interrupted",
      blockedReason: "fake pause failed",
    });
    expect(interrupted.stepRuns).toHaveLength(1);
    expect(context.launches).toHaveLength(1);
    expect(requireSession(context, 0).pauseStatuses).toEqual(["interrupted"]);
  });

  test("records interruption when pause fails during cancel", async () => {
    const context = createContext(oneStepWorkflow(false), { holdRuns: true, failPause: true });
    const task = await context.runner.createAndStart(request(context));

    const interrupted = await context.runner.cancel(task.id);

    expect(interrupted.status).toBe("interrupted");
    expect(requireCurrentRunRecord(interrupted)).toMatchObject({ status: "interrupted", blockedReason: "fake pause failed" });
    expect(requireSession(context, 0).pauseStatuses).toEqual(["cancelled"]);
  });

  test("does not create a reset attempt when the retained interrupted session cannot pause", async () => {
    const context = createContext(oneStepWorkflow(false), { failRuns: true, failPause: true });
    const task = await context.runner.createAndStart(request(context));
    await waitForTask(context.store, task.id, (candidate) => candidate.status === "interrupted");

    const interrupted = await context.runner.retry(task.id, true);

    expect(interrupted.status).toBe("interrupted");
    expect(interrupted.stepRuns).toHaveLength(1);
    expect(requireCurrentRunRecord(interrupted)).toMatchObject({
      attempt: 1,
      status: "interrupted",
      blockedReason: "fake pause failed",
    });
    expect(context.launches).toHaveLength(1);
    expect(requireSession(context, 0).pauseStatuses).toEqual(["interrupted"]);
  });
});

interface Context {
  readonly databasePath: string;
  readonly store: FactoryStateStore;
  readonly workflow: Workflow;
  readonly project: ProjectRecord;
  readonly runner: TaskRunner;
  readonly worktrees: FakeWorktrees;
  readonly launches: Array<TaskSessionLaunch & { prompt?: string }>;
  readonly sessions: FakeSession[];
  readonly restartRunner: () => TaskRunner;
}

interface ContextOptions {
  readonly holdRuns?: boolean;
  readonly failRuns?: boolean;
  readonly failPause?: boolean;
  readonly blockFirstRun?: boolean;
  readonly worktreeFailure?: "resolve" | "create";
}

function createContext(workflow: Workflow, options: ContextOptions = {}): Context {
  const root = mkdtempSync(join(tmpdir(), "sssf-task-runner-"));
  roots.push(root);
  const databasePath = join(root, "factory.sqlite");
  const store = new FactoryStateStore(databasePath);
  stores.push(store);
  const project = projectRecord(root);
  store.update((document) => ({ ...document, projects: [project], workflows: [workflow] }));
  const worktrees = new FakeWorktrees(join(root, "worktrees"), store, options);
  const launches: Array<TaskSessionLaunch & { prompt?: string }> = [];
  const sessions: FakeSession[] = [];
  const restartRunner = () =>
    new TaskRunner({
      store,
      sessionRoot: join(root, "sessions"),
      worktreePathFor: (_project, taskId) => worktrees.pathFor(taskId),
      worktreesFor: () => worktrees,
      createSession: async (launch) => {
        const tracked: TaskSessionLaunch & { prompt?: string } = { ...launch };
        launches.push(tracked);
        const session = new FakeSession(launch, options, store);
        const originalRun = session.run.bind(session);
        session.run = async (prompt) => {
          tracked.prompt = prompt;
          await originalRun(prompt);
        };
        sessions.push(session);
        return session;
      },
    });
  const runner = restartRunner();
  return { databasePath, store, workflow, project, runner, worktrees, launches, sessions, restartRunner };
}

function request(context: Context): { projectId: string; goal: string; targetBranch: string; workflowSnapshot: Workflow } {
  return {
    projectId: context.project.id,
    goal: "Ship the requested change.",
    targetBranch: "main",
    workflowSnapshot: context.workflow,
  };
}

class FakeWorktrees {
  readonly #root: string;
  readonly #store: FactoryStateStore;
  readonly #options: ContextOptions;
  readonly created: Array<{ workspaceId: string; branch: string; baseOid: string }> = [];
  sawPersistedDraft = false;

  public constructor(root: string, store: FactoryStateStore, options: ContextOptions) {
    this.#root = root;
    this.#store = store;
    this.#options = options;
    mkdirSync(root, { recursive: true });
  }

  public async resolveBranchOid(): Promise<string> {
    this.#observeDraft();
    if (this.#options.worktreeFailure === "resolve") throw new Error("fake resolve failed");
    return "a".repeat(40);
  }

  public async create(input: { workspaceId: string; branch: string; baseOid: string }) {
    this.#observeDraft();
    if (this.#options.worktreeFailure === "create") throw new Error("fake create failed");
    this.created.push(input);
    const path = this.pathFor(input.workspaceId);
    mkdirSync(path);
    return { ...input, path };
  }

  public pathFor(workspaceId: string): string {
    return join(this.#root, workspaceId);
  }

  #observeDraft(): void {
    this.sawPersistedDraft ||= this.#store.load().document.tasks.some((task) => {
      const run = task.stepRuns[0];
      return task.status === "draft" && run?.status === "pending" && task.worktreePath === this.pathFor(task.id);
    });
  }
}

class FakeSession extends PiProductSession {
  readonly #launch: TaskSessionLaunch;
  readonly #options: ContextOptions;
  readonly #store: FactoryStateStore;
  #settle: (() => void) | undefined;
  readonly prompts: string[] = [];
  readonly steered: string[] = [];
  readonly pauseStatuses: string[] = [];
  pauseCount = 0;

  public constructor(launch: TaskSessionLaunch, options: ContextOptions, store: FactoryStateStore) {
    super(
      new PiRpcProcess({
        executable: "/bin/true",
        cwd: launch.cwd,
        sessionDir: launch.sessionDir,
        sessionId: launch.sessionId,
        name: launch.name,
        model: launch.model,
        thinking: launch.thinking,
      }),
      launch.profileCommand,
    );
    this.#launch = launch;
    this.#options = options;
    this.#store = store;
  }

  public override async run(prompt: string): Promise<void> {
    this.prompts.push(prompt);
    if (this.#options.failRuns === true) throw new Error("fake Pi crashed");
    const now = Date.now();
    const suffix = `${this.#launch.step.name}-${this.prompts.length}`;
    this.#launch.onEvent({
      type: "message_end",
      message: { id: `user-${suffix}`, role: "user", content: prompt, timestamp: now },
    });
    this.#launch.onEvent({
      type: "tool_execution_start",
      toolCallId: `tool-${suffix}`,
      toolName: "read",
      args: { secret: "raw-secret" },
    });
    this.#launch.onEvent({
      type: "tool_execution_end",
      toolCallId: `tool-${suffix}`,
      toolName: "read",
      result: { secret: "raw-secret" },
      isError: false,
    });
    const blocked = this.#options.blockFirstRun === true && this.prompts.length === 1;
    const text = [
      "```SSSF_PROGRESS",
      JSON.stringify({
        percent: blocked ? 40 : 100,
        completed: blocked ? [] : ["Done"],
        current: blocked ? "Waiting" : null,
        next: blocked ? "Use fallback" : null,
        isBlocked: blocked,
        needsUser: blocked ? "Approve fallback" : null,
      }),
      "```",
      "```SSSF_RESULT",
      JSON.stringify({
        summary: `Summary for ${this.#launch.step.name}`,
        artifacts: [`artifact-${this.#launch.step.name}.md`],
        reportedValidation: ["pnpm test"],
        risks: [],
        nextActions: [],
      }),
      "```",
    ].join("\n");
    const event = {
      type: "message_end",
      message: {
        id: `assistant-${suffix}`,
        role: "assistant",
        content: [{ type: "text", text }],
        timestamp: now + 1,
      },
    };
    this.#launch.onEvent(event);
    this.#launch.onEvent(event);
    if (this.#options.holdRuns === true) await new Promise<void>((resolve) => (this.#settle = resolve));
  }

  public override async continue(message: string): Promise<void> {
    this.steered.push(message);
  }

  public override async pause(): Promise<void> {
    this.pauseCount += 1;
    const run = this.#store.load().document.tasks.flatMap((task) => task.stepRuns).find((candidate) =>
      candidate.id === this.#launch.stepRunId
    );
    this.pauseStatuses.push(run?.status ?? "missing");
    if (this.#options.failPause === true) throw new Error("fake pause failed");
    this.settle();
  }

  public emitLate(label: string): void {
    const timestamp = Date.now() + 10_000;
    this.#launch.onEvent({
      type: "tool_execution_end",
      toolCallId: `late-${label}`,
      toolName: "late-tool",
      result: { secret: "raw-secret" },
      isError: false,
    });
    this.#launch.onEvent({
      type: "message_end",
      message: {
        id: `late-${label}`,
        role: "assistant",
        content: [{
          type: "text",
          text: [
            "```SSSF_PROGRESS",
            '{"percent":13,"completed":[],"current":"Late","next":null,"isBlocked":false,"needsUser":null}',
            "```",
            "```SSSF_RESULT",
            JSON.stringify({
              summary: `Late ${label}`,
              artifacts: [`late-${label}.md`],
              reportedValidation: [],
              risks: [],
              nextActions: [],
            }),
            "```",
          ].join("\n"),
        }],
        timestamp,
      },
    });
  }

  public settle(): void {
    const settle = this.#settle;
    this.#settle = undefined;
    settle?.();
  }

  public override async messages(): Promise<readonly unknown[]> {
    return [];
  }
}

function projectRecord(root: string): ProjectRecord {
  const now = new Date().toISOString();
  return { id: randomUUID(), name: "Example", canonicalPath: root, status: "active", createdAt: now, updatedAt: now };
}

function oneStepWorkflow(requiresApproval: boolean): Workflow {
  return workflow([
    step("Implement", 100, requiresApproval, []),
  ]);
}

function twoStepWorkflow(): Workflow {
  const first = step("Plan", 50, false, []);
  return workflow([first, step("Implement", 50, false, [first.id])]);
}

function threeStepWorkflow(): Workflow {
  const first = step("Plan", 30, true, []);
  const second = step("Implement", 50, false, [first.id]);
  return workflow([first, second, step("Deliver", 20, false, [second.id])]);
}

function workflow(steps: Workflow["steps"]): Workflow {
  const now = new Date().toISOString();
  return {
    id: randomUUID(),
    projectId: null,
    name: "Test workflow",
    description: "Deterministic task runner workflow.",
    version: 1,
    steps,
    createdAt: now,
    updatedAt: now,
  };
}

function step(name: string, weight: number, requiresApproval: boolean, handoffStepIds: string[]): Workflow["steps"][number] {
  return {
    id: randomUUID(),
    name,
    purpose: `${name} the task.`,
    profileCommand: null,
    model: "inherit",
    thinking: "medium",
    prompt: `Please ${name.toLowerCase()} the task.`,
    weight,
    requiresApproval,
    handoffStepIds,
  };
}

function requireTask(store: FactoryStateStore, taskId: string): TaskRecord {
  const task = store.load().document.tasks.find((candidate) => candidate.id === taskId);
  if (task === undefined) throw new Error("Expected task state.");
  return task;
}

function requireCurrentRun(store: FactoryStateStore, taskId: string) {
  return requireCurrentRunRecord(requireTask(store, taskId));
}

function requireCurrentRunRecord(task: TaskRecord) {
  const run = task.stepRuns.findLast((candidate) => candidate.stepId === task.currentStepId);
  if (run === undefined) throw new Error("Expected current step run.");
  return run;
}

function requireSession(context: Context, index: number): FakeSession {
  const session = context.sessions[index];
  if (session === undefined) throw new Error(`Expected session ${String(index)}.`);
  return session;
}

async function waitForTask(
  store: FactoryStateStore,
  taskId: string,
  predicate: (task: TaskRecord) => boolean,
): Promise<TaskRecord> {
  await waitForCondition(() => predicate(requireTask(store, taskId)));
  return requireTask(store, taskId);
}

async function waitForCondition(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 2_000;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error("Timed out waiting for task state.");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}
