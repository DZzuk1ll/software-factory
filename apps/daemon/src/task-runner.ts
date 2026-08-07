import { randomUUID } from "node:crypto";
import { join } from "node:path";
import type { PiProductSession } from "@sssf/pi-runtime";
import type { FactoryStateStore } from "@sssf/persistence";
import {
  CreateTaskRequestSchema,
  DeliverySummarySchema,
  EntityIdSchema,
  SessionMessageSchema,
  ToolTimelineEntrySchema,
  type FactoryDocument,
  type ProjectRecord,
  type SessionMessage,
  type StepResult,
  type StepRun,
  type TaskRecord,
  type WorkflowStep,
} from "@sssf/shared";
import type { SingleWorktreeManager } from "@sssf/workspace";
import { z } from "zod";
import { buildStepPrompt } from "./prompt-builder.js";
import { extractProgressReports, extractStepResult } from "./progress-protocol.js";

type TaskWorktreeManager = Pick<SingleWorktreeManager, "create" | "resolveBranchOid">;

export interface TaskSessionLaunch {
  readonly cwd: string;
  readonly sessionDir: string;
  readonly sessionId: string;
  readonly name: string;
  readonly model: WorkflowStep["model"];
  readonly thinking: WorkflowStep["thinking"];
  readonly profileCommand: string | null;
  readonly step: WorkflowStep;
  readonly stepRunId: string;
  readonly onEvent: (event: unknown) => void;
}

export interface TaskRunnerOptions {
  readonly store: FactoryStateStore;
  readonly sessionRoot: string;
  readonly worktreePathFor: (project: ProjectRecord, taskId: string) => string;
  readonly worktreesFor: (project: ProjectRecord) => TaskWorktreeManager;
  readonly createSession: (launch: TaskSessionLaunch) => Promise<PiProductSession>;
}

const PiMessageSchema = z
  .object({
    id: z.string().trim().min(1).max(500).optional(),
    responseId: z.string().trim().min(1).max(500).optional(),
    role: z.enum(["user", "assistant", "system"]),
    content: z.unknown(),
    timestamp: z.number().finite().nonnegative().optional(),
  })
  .loose();
const TextBlockSchema = z.object({ type: z.literal("text"), text: z.string() }).loose();
const MessageEndEventSchema = z.object({ type: z.literal("message_end"), message: z.unknown() }).loose();
const ToolStartEventSchema = z
  .object({ type: z.literal("tool_execution_start"), toolName: z.string().trim().min(1) })
  .loose();
const ToolEndEventSchema = z
  .object({ type: z.literal("tool_execution_end"), toolName: z.string().trim().min(1), isError: z.boolean() })
  .loose();
const EventTypeSchema = z.object({ type: z.string() }).loose();

export class TaskRunner {
  readonly #store: FactoryStateStore;
  readonly #sessionRoot: string;
  readonly #worktreePathFor: TaskRunnerOptions["worktreePathFor"];
  readonly #worktreesFor: TaskRunnerOptions["worktreesFor"];
  readonly #createSession: TaskRunnerOptions["createSession"];
  readonly #sessions = new Map<string, PiProductSession>();
  readonly #taskTails = new Map<string, Promise<void>>();

  public constructor(options: TaskRunnerOptions) {
    this.#store = options.store;
    this.#sessionRoot = z.string().trim().min(1).parse(options.sessionRoot);
    this.#worktreePathFor = options.worktreePathFor;
    this.#worktreesFor = options.worktreesFor;
    this.#createSession = options.createSession;
  }

  public async createAndStart(input: unknown): Promise<TaskRecord> {
    const request = CreateTaskRequestSchema.parse(input);
    const document = this.#store.load().document;
    const project = requireProject(document, request.projectId);
    const manager = this.#worktreesFor(project);
    const taskId = randomUUID();
    const taskBranch = `sssf/${taskId}`;
    const worktreePath = z.string().trim().min(1).max(4_000).parse(this.#worktreePathFor(project, taskId));
    const now = instant();
    const firstStep = request.workflowSnapshot.steps[0];
    if (firstStep === undefined) throw new Error("Workflow must contain a step.");
    const prompt = buildStepPrompt({
      taskGoal: request.goal,
      projectPath: project.canonicalPath,
      taskBranch,
      worktreePath,
      currentStep: firstStep,
      workflowSteps: request.workflowSnapshot.steps,
      priorResults: [],
    });
    const run = newRun(firstStep, prompt, 1);
    const task: TaskRecord = {
      id: taskId,
      projectId: request.projectId,
      goal: request.goal,
      targetBranch: request.targetBranch,
      taskBranch,
      worktreePath,
      workflowSnapshot: request.workflowSnapshot,
      currentStepId: firstStep.id,
      status: "draft",
      stepRuns: [run],
      deliverySummary: null,
      createdAt: now,
      updatedAt: now,
    };
    this.#store.update((current) => ({ ...current, tasks: [...current.tasks, task] }));
    try {
      const baseOid = await manager.resolveBranchOid(request.targetBranch);
      const worktree = await manager.create({ workspaceId: taskId, branch: taskBranch, baseOid });
      if (worktree.path !== worktreePath) throw new Error("Created worktree path does not match its persisted path.");
    } catch (error: unknown) {
      this.#interrupt(taskId, run.id, error, true);
      return requireTask(this.#store.load().document, taskId);
    }
    await this.#enqueue(taskId, async () => this.#launch(taskId, run.id));
    return requireTask(this.#store.load().document, taskId);
  }

  public async approve(taskId: unknown): Promise<TaskRecord> {
    const id = EntityIdSchema.parse(taskId);
    return await this.#enqueue(id, async () => {
      const task = requireTask(this.#store.load().document, id);
      const run = currentRun(task);
      const step = requireStep(task, run.stepId);
      if (task.status !== "awaiting_user" || run.status !== "awaiting_user" || !step.requiresApproval) {
        throw new Error("Task is not waiting for step approval.");
      }
      this.#mutateTask(id, (current) => replaceRun(current, { ...currentRun(current), status: "completed", finishedAt: instant() }));
      await this.#advance(id);
      return requireTask(this.#store.load().document, id);
    });
  }

  public async appendInstruction(taskId: unknown, message: unknown): Promise<TaskRecord> {
    const id = EntityIdSchema.parse(taskId);
    const content = z.string().trim().min(1).max(50_000).parse(message);
    return await this.#enqueue(id, async () => {
      const task = requireTask(this.#store.load().document, id);
      const run = currentRun(task);
      const session = this.#sessions.get(run.id);
      if (run.status === "running") {
        if (session === undefined) throw new Error("Task has no active session to steer.");
        if (task.status === "awaiting_user") {
          this.#mutateTask(id, (current) => ({ ...current, status: "running", updatedAt: instant() }));
        } else if (task.status !== "running") {
          throw new Error("Task has no active session to steer.");
        }
        try {
          await session.continue(content);
        } catch (error: unknown) {
          this.#interrupt(id, run.id, error, true);
        }
        return requireTask(this.#store.load().document, id);
      }
      if (task.status !== "awaiting_user" || (run.status !== "awaiting_user" && run.status !== "blocked")) {
        throw new Error("Task is not paused or blocked.");
      }
      this.#restartRun(id, run.id);
      await this.#continue(id, run.id, content);
      return requireTask(this.#store.load().document, id);
    });
  }

  public async pause(taskId: unknown): Promise<TaskRecord> {
    const id = EntityIdSchema.parse(taskId);
    return await this.#enqueue(id, async () => {
      const task = requireTask(this.#store.load().document, id);
      const run = currentRun(task);
      if (task.status !== "running" || run.status !== "running") throw new Error("Task is not running.");
      return this.#mutateTask(id, (current) => ({ ...current, status: "awaiting_user", updatedAt: instant() }));
    });
  }

  public async resume(taskId: unknown): Promise<TaskRecord> {
    const id = EntityIdSchema.parse(taskId);
    return await this.#enqueue(id, async () => {
      const task = requireTask(this.#store.load().document, id);
      const run = currentRun(task);
      const awaiting = task.status === "awaiting_user" && (run.status === "awaiting_user" || run.status === "blocked");
      const recovered = task.status === "interrupted" && run.status === "interrupted";
      if (!awaiting && !recovered) throw new Error("Task is not paused or interrupted.");
      const step = requireStep(task, run.stepId);
      if (run.status === "awaiting_user" && step.requiresApproval && run.result !== null) {
        throw new Error("Approve this completed step instead of resuming it.");
      }
      this.#restartRun(id, run.id);
      await this.#continue(id, run.id, "Continue the current step.");
      return requireTask(this.#store.load().document, id);
    });
  }

  public async skip(taskId: unknown): Promise<TaskRecord> {
    const id = EntityIdSchema.parse(taskId);
    return await this.#enqueue(id, async () => {
      const task = requireTask(this.#store.load().document, id);
      const run = currentRun(task);
      if (isTerminal(task.status)) throw new Error("Task is already finished.");
      this.#mutateTask(id, (current) => replaceRun(
        { ...current, status: "running", updatedAt: instant() },
        { ...currentRun(current), status: "skipped", finishedAt: instant() },
      ));
      const session = this.#sessions.get(run.id);
      if (session !== undefined) {
        try {
          await session.pause();
        } catch (error: unknown) {
          this.#interrupt(id, run.id, error, true);
          return requireTask(this.#store.load().document, id);
        }
      }
      await this.#advance(id);
      return requireTask(this.#store.load().document, id);
    });
  }

  public async retry(taskId: unknown, resetSession: unknown): Promise<TaskRecord> {
    const id = EntityIdSchema.parse(taskId);
    const reset = z.boolean().parse(resetSession);
    return await this.#enqueue(id, async () => {
      const task = requireTask(this.#store.load().document, id);
      const run = currentRun(task);
      if (run.status === "running") throw new Error("Wait for the current turn before retrying.");
      if (reset) {
        const session = this.#sessions.get(run.id);
        if (session !== undefined) {
          this.#interrupt(id, run.id, new Error("Waiting for the current session to pause before reset."), true);
          try {
            await session.pause();
          } catch (error: unknown) {
            this.#interrupt(id, run.id, error, true);
            return requireTask(this.#store.load().document, id);
          }
        }
        const step = requireStep(task, run.stepId);
        const replacement = newRun(step, this.#prompt(task, step), nextAttempt(task, step.id));
        this.#mutateTask(id, (current) => ({
          ...current,
          status: "running",
          deliverySummary: null,
          stepRuns: [
            ...current.stepRuns.map((candidate) =>
              candidate.id === run.id ? { ...candidate, status: "cancelled" as const, finishedAt: instant() } : candidate,
            ),
            replacement,
          ],
          updatedAt: instant(),
        }));
        await this.#launch(id, replacement.id);
      } else {
        this.#mutateTask(id, (current) => replaceRun(
          { ...current, status: "running", deliverySummary: null, updatedAt: instant() },
          {
            ...currentRun(current),
            status: "running",
            progress: null,
            finalSummary: null,
            result: null,
            artifactPaths: [],
            blockedReason: null,
            finishedAt: null,
          },
        ));
        await this.#continue(id, run.id, "Retry the current step from its existing context.");
      }
      return requireTask(this.#store.load().document, id);
    });
  }

  public async returnTo(taskId: unknown, stepId: unknown): Promise<TaskRecord> {
    const id = EntityIdSchema.parse(taskId);
    const selectedStepId = EntityIdSchema.parse(stepId);
    return await this.#enqueue(id, async () => {
      const task = requireTask(this.#store.load().document, id);
      const stepIndex = task.workflowSnapshot.steps.findIndex((step) => step.id === selectedStepId);
      if (stepIndex < 0) throw new Error("Workflow step does not exist.");
      const invalidatedIds = new Set(task.workflowSnapshot.steps.slice(stepIndex).map((step) => step.id));
      const live = task.stepRuns.flatMap((run) => {
        const session = invalidatedIds.has(run.stepId) ? this.#sessions.get(run.id) : undefined;
        return session === undefined ? [] : [session];
      });
      const step = task.workflowSnapshot.steps[stepIndex];
      if (step === undefined) throw new Error("Workflow step does not exist.");
      const recovery = task.stepRuns.find((run) => invalidatedIds.has(run.stepId) && run.status === "running") ??
        latestRun(task, step.id);
      if (recovery === undefined) throw new Error("Cannot return to a step that has not run.");
      this.#interrupt(id, recovery.id, new Error("Waiting for invalidated sessions to pause."), true);
      for (const session of live) {
        try {
          await session.pause();
        } catch (error: unknown) {
          this.#interrupt(id, recovery.id, error, true);
          return requireTask(this.#store.load().document, id);
        }
      }
      const replacement = newRun(step, this.#prompt(task, step), nextAttempt(task, step.id));
      this.#mutateTask(id, (current) => ({
        ...current,
        currentStepId: step.id,
        status: "running",
        deliverySummary: null,
        stepRuns: [
          ...current.stepRuns.map((run) =>
            invalidatedIds.has(run.stepId) ? { ...run, status: "cancelled" as const, finishedAt: instant() } : run,
          ),
          replacement,
        ],
        updatedAt: instant(),
      }));
      await this.#launch(id, replacement.id);
      return requireTask(this.#store.load().document, id);
    });
  }

  public async cancel(taskId: unknown): Promise<TaskRecord> {
    const id = EntityIdSchema.parse(taskId);
    return await this.#enqueue(id, async () => {
      const task = requireTask(this.#store.load().document, id);
      const run = currentRun(task);
      this.#mutateTask(id, (current) => replaceRun(
        { ...current, status: "cancelled", updatedAt: instant() },
        { ...currentRun(current), status: "cancelled", finishedAt: instant() },
      ));
      const session = this.#sessions.get(run.id);
      if (session !== undefined) {
        try {
          await session.pause();
        } catch (error: unknown) {
          this.#interrupt(id, run.id, error, true);
        }
      }
      return requireTask(this.#store.load().document, id);
    });
  }

  public async messages(taskId: unknown, stepRunId: unknown): Promise<readonly SessionMessage[]> {
    const id = EntityIdSchema.parse(taskId);
    const runId = EntityIdSchema.parse(stepRunId);
    const task = requireTask(this.#store.load().document, id);
    return requireRun(task, runId).messages;
  }

  public async recoverInterrupted(): Promise<void> {
    this.#store.update((document) => ({
      ...document,
      tasks: document.tasks.map((task) => {
        const hasRunningRun = task.stepRuns.some((run) => run.status === "running");
        if (!hasRunningRun && task.status !== "running") return task;
        return {
          ...task,
          status: "interrupted" as const,
          stepRuns: task.stepRuns.map((run) =>
            run.status === "running" ? { ...run, status: "interrupted" as const, finishedAt: instant() } : run,
          ),
          updatedAt: instant(),
        };
      }),
    }));
  }

  #enqueue<T>(taskId: string, operation: () => Promise<T>): Promise<T> {
    const previous = this.#taskTails.get(taskId) ?? Promise.resolve();
    const result = previous.then(operation);
    this.#taskTails.set(taskId, result.then(() => undefined, () => undefined));
    return result;
  }

  async #launch(taskId: string, runId: string): Promise<void> {
    const before = requireTask(this.#store.load().document, taskId);
    const run = requireRun(before, runId);
    const step = requireStep(before, run.stepId);
    this.#mutateTask(taskId, (task) => replaceRun(
      { ...task, status: "running", currentStepId: step.id, updatedAt: instant() },
      { ...requireRun(task, runId), status: "running", startedAt: instant(), finishedAt: null },
    ));
    try {
      const session = await this.#createSession({
        cwd: before.worktreePath,
        sessionDir: join(this.#sessionRoot, taskId),
        sessionId: requireSessionId(run),
        name: `${before.id}:${step.name}`,
        model: step.model,
        thinking: step.thinking,
        profileCommand: step.profileCommand,
        step,
        stepRunId: run.id,
        onEvent: (event) => this.#recordEvent(taskId, run.id, event),
      });
      this.#sessions.set(run.id, session);
      this.#watchRun(taskId, run.id, session.run(run.prompt));
    } catch (error: unknown) {
      this.#interrupt(taskId, run.id, error, true);
    }
  }

  async #continue(taskId: string, runId: string, message: string): Promise<void> {
    let session = this.#sessions.get(runId);
    if (session === undefined) {
      const task = requireTask(this.#store.load().document, taskId);
      const run = requireRun(task, runId);
      const step = requireStep(task, run.stepId);
      try {
        session = await this.#createSession({
          cwd: task.worktreePath,
          sessionDir: join(this.#sessionRoot, taskId),
          sessionId: requireSessionId(run),
          name: `${task.id}:${step.name}`,
          model: step.model,
          thinking: step.thinking,
          profileCommand: step.profileCommand,
          step,
          stepRunId: run.id,
          onEvent: (event) => this.#recordEvent(taskId, run.id, event),
        });
        this.#sessions.set(run.id, session);
      } catch (error: unknown) {
        this.#interrupt(taskId, run.id, error, true);
        return;
      }
    }
    this.#watchRun(taskId, runId, session.run(message));
  }

  #watchRun(taskId: string, runId: string, operation: Promise<void>): void {
    void operation.then(
      () => this.#enqueue(taskId, async () => this.#settled(taskId, runId)),
      (error: unknown) => this.#enqueue(taskId, async () => this.#interrupt(taskId, runId, error, false)),
    ).catch((error: unknown) => this.#interrupt(taskId, runId, error, false));
  }

  async #settled(taskId: string, runId: string): Promise<void> {
    const task = requireTask(this.#store.load().document, taskId);
    const run = requireRun(task, runId);
    if (run.status !== "running") return;
    const session = this.#sessions.get(runId);
    if (session !== undefined) {
      try {
        for (const message of await session.messages()) this.#recordMessage(taskId, runId, message);
      } catch (error: unknown) {
        this.#interrupt(taskId, runId, error, false);
        return;
      }
    }
    const latestTask = requireTask(this.#store.load().document, taskId);
    const latestRun = requireRun(latestTask, runId);
    if (latestRun.status !== "running") return;
    const step = requireStep(latestTask, latestRun.stepId);
    const result = latestRun.result ?? extractStepResult(lastAssistantText(latestRun));
    const completed = {
      ...latestRun,
      progress: latestRun.progress,
      finalSummary: result.summary,
      result,
      artifactPaths: result.artifacts,
      finishedAt: instant(),
    };
    if (latestRun.progress?.isBlocked === true) {
      this.#mutateTask(taskId, (current) => replaceRun(
        { ...current, status: "awaiting_user", updatedAt: instant() },
        { ...completed, status: "blocked", blockedReason: latestRun.progress?.needsUser ?? "Agent reported a blocker." },
      ));
      return;
    }
    if (latestTask.status === "awaiting_user" || step.requiresApproval) {
      this.#mutateTask(taskId, (current) => replaceRun(
        { ...current, status: "awaiting_user", updatedAt: instant() },
        { ...completed, status: "awaiting_user" },
      ));
      return;
    }
    this.#mutateTask(taskId, (current) => replaceRun(current, { ...completed, status: "completed" }));
    await this.#advance(taskId);
  }

  async #advance(taskId: string): Promise<void> {
    const task = requireTask(this.#store.load().document, taskId);
    const currentStepIndex = task.workflowSnapshot.steps.findIndex((step) => step.id === task.currentStepId);
    if (currentStepIndex < 0) throw new Error("Current workflow step does not exist.");
    const nextStep = task.workflowSnapshot.steps[currentStepIndex + 1];
    if (nextStep === undefined) {
      this.#mutateTask(taskId, (current) => ({
        ...current,
        currentStepId: null,
        status: "delivery_ready",
        deliverySummary: delivery(current),
        updatedAt: instant(),
      }));
      return;
    }
    const nextRun = newRun(nextStep, this.#prompt(task, nextStep), nextAttempt(task, nextStep.id));
    this.#mutateTask(taskId, (current) => ({
      ...current,
      currentStepId: nextStep.id,
      status: "running",
      stepRuns: [...current.stepRuns, nextRun],
      updatedAt: instant(),
    }));
    await this.#launch(taskId, nextRun.id);
  }

  #prompt(task: TaskRecord, step: WorkflowStep): string {
    const project = requireProject(this.#store.load().document, task.projectId);
    return buildStepPrompt({
      taskGoal: task.goal,
      projectPath: project.canonicalPath,
      taskBranch: task.taskBranch,
      worktreePath: task.worktreePath,
      currentStep: step,
      workflowSteps: task.workflowSnapshot.steps,
      priorResults: task.workflowSnapshot.steps.flatMap((candidate) => {
        const run = latestRun(task, candidate.id);
        return run?.result === null || run?.result === undefined ? [] : [{ stepId: candidate.id, result: run.result }];
      }),
    });
  }

  #recordEvent(taskId: string, runId: string, input: unknown): void {
    const type = EventTypeSchema.safeParse(input);
    if (!type.success) return;
    if (type.data.type === "message_end") {
      const event = MessageEndEventSchema.safeParse(input);
      if (event.success) this.#recordMessage(taskId, runId, event.data.message);
      return;
    }
    if (type.data.type === "tool_execution_start") {
      const event = ToolStartEventSchema.safeParse(input);
      if (event.success) this.#recordTool(taskId, runId, event.data.toolName, "running");
      return;
    }
    if (type.data.type === "tool_execution_end") {
      const event = ToolEndEventSchema.safeParse(input);
      if (event.success) this.#recordTool(taskId, runId, event.data.toolName, event.data.isError ? "failed" : "completed");
    }
  }

  #recordMessage(taskId: string, runId: string, input: unknown): void {
    const decoded = PiMessageSchema.safeParse(input);
    if (!decoded.success) return;
    const task = this.#store.load().document.tasks.find((candidate) => candidate.id === taskId);
    if (task === undefined || requireRun(task, runId).status !== "running") return;
    const content = messageText(decoded.data.content);
    if (content === null) return;
    const piMessageId = decoded.data.id ?? decoded.data.responseId;
    const occurredAt = timestamp(decoded.data.timestamp);
    this.#store.update((document) => ({
      ...document,
      tasks: document.tasks.map((task) => {
        if (task.id !== taskId) return task;
        if (!task.stepRuns.some((run) => run.id === runId && run.status === "running")) return task;
        return {
          ...task,
          stepRuns: task.stepRuns.map((run) => {
            if (run.id !== runId || run.status !== "running") return run;
            const duplicate = run.messages.some((message) =>
              piMessageId === undefined
                ? message.piMessageId === undefined && message.role === decoded.data.role &&
                  message.content === content && message.occurredAt === occurredAt
                : message.piMessageId === piMessageId,
            );
            if (duplicate) return run;
            const message = SessionMessageSchema.parse({
              id: randomUUID(),
              taskId,
              stepRunId: runId,
              role: decoded.data.role,
              content,
              occurredAt,
              ...(piMessageId === undefined ? {} : { piMessageId }),
            });
            const reports = decoded.data.role === "assistant" ? extractProgressReports(content) : [];
            const progress = reports.at(-1) ?? run.progress;
            const result = decoded.data.role === "assistant" ? extractStepResultIfPresent(content) : undefined;
            return {
              ...run,
              messages: [...run.messages, message],
              progress,
              ...(result === undefined
                ? {}
                : { result, finalSummary: result.summary, artifactPaths: result.artifacts }),
            };
          }),
          updatedAt: instant(),
        };
      }),
    }));
  }

  #recordTool(taskId: string, runId: string, title: string, status: "running" | "completed" | "failed"): void {
    const task = this.#store.load().document.tasks.find((candidate) => candidate.id === taskId);
    if (task === undefined || requireRun(task, runId).status !== "running") return;
    const entry = ToolTimelineEntrySchema.parse({ title: title.slice(0, 500), status, occurredAt: instant() });
    this.#store.update((document) => ({
      ...document,
      tasks: document.tasks.map((task) => {
        if (task.id !== taskId || !task.stepRuns.some((run) => run.id === runId && run.status === "running")) return task;
        return {
          ...task,
          stepRuns: task.stepRuns.map((run) =>
            run.id === runId ? { ...run, toolTimeline: [...run.toolTimeline, entry] } : run,
          ),
          updatedAt: instant(),
        };
      }),
    }));
  }

  #interrupt(taskId: string, runId: string, error: unknown, force: boolean): void {
    const reason = error instanceof Error ? error.message : String(error);
    this.#mutateTask(taskId, (task) => {
      const run = requireRun(task, runId);
      if (!force && run.status !== "running") return task;
      return replaceRun(
        { ...task, currentStepId: run.stepId, status: "interrupted", updatedAt: instant() },
        { ...run, status: "interrupted", blockedReason: reason.slice(0, 500), finishedAt: instant() },
      );
    });
  }

  #restartRun(taskId: string, runId: string): void {
    this.#mutateTask(taskId, (task) => {
      const run = requireRun(task, runId);
      return replaceRun(
        { ...task, status: "running", deliverySummary: null, updatedAt: instant() },
        {
          ...run,
          status: "running",
          progress: null,
          finalSummary: null,
          result: null,
          artifactPaths: [],
          blockedReason: null,
          finishedAt: null,
        },
      );
    });
  }

  #mutateTask(taskId: string, mutate: (task: TaskRecord) => TaskRecord): TaskRecord {
    let saved: TaskRecord | undefined;
    this.#store.update((document) => ({
      ...document,
      tasks: document.tasks.map((task) => {
        if (task.id !== taskId) return task;
        saved = mutate(task);
        return saved;
      }),
    }));
    if (saved === undefined) throw new Error("Task does not exist.");
    return saved;
  }
}

function newRun(step: WorkflowStep, prompt: string, attempt: number): StepRun {
  return {
    id: randomUUID(),
    stepId: step.id,
    attempt,
    piSessionId: randomUUID(),
    status: "pending",
    progress: null,
    prompt,
    finalSummary: null,
    result: null,
    artifactPaths: [],
    blockedReason: null,
    startedAt: null,
    finishedAt: null,
    messages: [],
    toolTimeline: [],
  };
}

function requireProject(document: FactoryDocument, projectId: string): ProjectRecord {
  const project = document.projects.find((candidate) => candidate.id === projectId);
  if (project === undefined) throw new Error("Project does not exist.");
  return project;
}

function requireTask(document: FactoryDocument, taskId: string): TaskRecord {
  const task = document.tasks.find((candidate) => candidate.id === taskId);
  if (task === undefined) throw new Error("Task does not exist.");
  return task;
}

function requireRun(task: TaskRecord, runId: string): StepRun {
  const run = task.stepRuns.find((candidate) => candidate.id === runId);
  if (run === undefined) throw new Error("Step run does not exist.");
  return run;
}

function currentRun(task: TaskRecord): StepRun {
  if (task.currentStepId === null) throw new Error("Task has no current step.");
  const run = latestRun(task, task.currentStepId);
  if (run === undefined) throw new Error("Task has no current step run.");
  return run;
}

function latestRun(task: TaskRecord, stepId: string): StepRun | undefined {
  return task.stepRuns
    .filter((candidate) => candidate.stepId === stepId)
    .sort((left, right) => right.attempt - left.attempt)[0];
}

function requireStep(task: TaskRecord, stepId: string): WorkflowStep {
  const step = task.workflowSnapshot.steps.find((candidate) => candidate.id === stepId);
  if (step === undefined) throw new Error("Workflow step does not exist.");
  return step;
}

function replaceRun(task: TaskRecord, replacement: StepRun): TaskRecord {
  return {
    ...task,
    stepRuns: task.stepRuns.map((run) => (run.id === replacement.id ? replacement : run)),
    updatedAt: instant(),
  };
}

function nextAttempt(task: TaskRecord, stepId: string): number {
  return Math.max(0, ...task.stepRuns.filter((run) => run.stepId === stepId).map((run) => run.attempt)) + 1;
}

function requireSessionId(run: StepRun): string {
  if (run.piSessionId === null) throw new Error("Step run has no Pi session ID.");
  return run.piSessionId;
}

function instant(): string {
  return new Date().toISOString();
}

function timestamp(value: number | undefined): string {
  if (value === undefined) return instant();
  const date = new Date(value);
  return Number.isNaN(date.valueOf()) ? instant() : date.toISOString();
}

function messageText(input: unknown): string | null {
  if (typeof input === "string") return normalizeText(input);
  if (!Array.isArray(input)) return null;
  const text = input.flatMap((block) => {
    const decoded = TextBlockSchema.safeParse(block);
    return decoded.success ? [decoded.data.text] : [];
  }).join("\n");
  return normalizeText(text);
}

function normalizeText(input: string): string | null {
  const text = input.trim().slice(0, 50_000).trim();
  return text.length === 0 ? null : text;
}

function extractStepResultIfPresent(text: string): StepResult | undefined {
  return text.includes("```SSSF_RESULT") ? extractStepResult(text) : undefined;
}

function lastAssistantText(run: StepRun): string {
  return run.messages.findLast((message) => message.role === "assistant")?.content ?? "";
}

function delivery(task: TaskRecord) {
  const runs = task.workflowSnapshot.steps.map((step) => {
    const run = latestRun(task, step.id);
    if (run === undefined) throw new Error("Cannot deliver a task with an unstarted step.");
    return run;
  });
  return DeliverySummarySchema.parse({
    taskGoal: task.goal,
    steps: runs.map((run) => ({ stepId: run.stepId, status: run.status, summary: run.finalSummary })),
    taskBranch: task.taskBranch,
    worktreePath: task.worktreePath,
    agentReportedValidation: unique(runs.flatMap((run) => run.result?.reportedValidation ?? [])),
    artifactPaths: unique(runs.flatMap((run) => run.artifactPaths)),
    remainingIssues: [],
    risks: unique(runs.flatMap((run) => run.result?.risks ?? [])),
    nextSteps: unique(runs.flatMap((run) => run.result?.nextActions ?? [])),
    mergeStatus: "not_requested",
  });
}

function unique(values: readonly string[]): string[] {
  return [...new Set(values)];
}

function isTerminal(status: TaskRecord["status"]): boolean {
  return status === "delivery_ready" || status === "merged" || status === "failed" || status === "cancelled";
}
