import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ProjectRecord, Workflow, WorkflowDraft, WorkflowDraftMessage } from "@sssf/shared";
import { afterEach, describe, expect, test } from "vitest";
import { FactoryStateStore } from "../../../packages/persistence/src/index.js";
import {
  WorkflowDesigner,
  type WorkflowDraftSessionLaunch,
} from "../src/workflow-designer.js";

const roots: string[] = [];
const stores: FactoryStateStore[] = [];

afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  for (const root of roots.splice(0)) rmSync(root, { force: true, recursive: true });
});

describe("WorkflowDesigner", () => {
  test("runs Pi in the project with read-only tools and saves only after explicit confirmation", async () => {
    const context = createContext([proposal("generated-plan", "generated-build")]);

    const draft = await context.designer.startDraft(context.project.id, request("Design a safe workflow."));

    expect(context.launches[0]).toMatchObject({
      cwd: context.project.canonicalPath,
      sessionId: draft.piSessionId,
      model: "openai/gpt-5.4",
      thinking: "high",
      profileCommand: "/profile:review",
      tools: ["read", "grep", "find", "ls"],
    });
    expect(context.sessions[0]?.prompts[0]).toContain(context.project.canonicalPath);
    expect(context.sessions[0]?.prompts[0]).toContain("AGENTS.md");
    expect(context.sessions[0]?.prompts[0]).toContain("```SSSF_WORKFLOW");
    expect(context.sessions[0]?.prompts[0]).toContain("{ name, description, steps }");
    expect(draft.conversation.map(({ role }) => role)).toEqual(["user", "assistant"]);
    expect(draft.conversation[0]?.content).toContain("Design a safe workflow.");
    expect(draft.proposalError).toBeNull();
    expect(draft.proposal?.steps).toHaveLength(2);
    expect(draft.proposal?.steps.map(({ id }) => id)).not.toContain("generated-plan");
    expect(draft.proposal?.steps[1]?.handoffStepIds).toEqual([draft.proposal?.steps[0]?.id]);
    expect(context.store.load().document.workflows).toEqual([]);

    const databasePath = context.databasePath;
    context.store.close();
    stores.splice(stores.indexOf(context.store), 1);
    const reopened = new FactoryStateStore(databasePath);
    stores.push(reopened);
    expect(reopened.load().document.drafts[0]).toEqual(draft);

    const saved = await new WorkflowDesigner({
      store: reopened,
      sessionRoot: context.sessionRoot,
      createSession: context.createSession,
    }).saveDraft(draft.id, "Confirmed workflow");

    expect(saved).toMatchObject({
      projectId: context.project.id,
      name: "Confirmed workflow",
      description: "A proposed workflow.",
      version: 1,
      steps: draft.proposal?.steps,
    });
    expect(reopened.load().document.workflows).toEqual([saved]);
    expect(reopened.load().document.drafts).toEqual([]);
  });

  test("keeps invalid output as a recoverable conversation and continues the same Pi session", async () => {
    const context = createContext([
      proposal("bad", undefined, { weight: 0 }),
      proposal("fixed"),
    ]);

    const invalid = await context.designer.startDraft(context.project.id, request("Design this workflow."));

    expect(invalid.proposal).toBeNull();
    expect(invalid.proposalError).toContain("Invalid SSSF_WORKFLOW proposal");
    expect(invalid.conversation.map(({ role }) => role)).toEqual(["user", "assistant"]);
    expect(context.store.load().document.workflows).toEqual([]);

    const recovered = await context.designer.continueDraft(invalid.id, "Use a positive weight.");

    expect(context.launches).toHaveLength(1);
    expect(recovered.piSessionId).toBe(invalid.piSessionId);
    expect(recovered.conversation.map(({ role }) => role)).toEqual(["user", "assistant", "user", "assistant"]);
    expect(recovered.proposalError).toBeNull();
    expect(recovered.proposal?.steps[0]?.weight).toBe(50);
    expect(context.store.load().document.workflows).toEqual([]);
  });

  test("persists the draft before Pi work and records operational errors", async () => {
    const context = createContext([], { failRun: true });

    const draft = await context.designer.startDraft(context.project.id, request("Design a workflow."));

    expect(context.sawPersistedDraft).toBe(true);
    expect(draft.piSessionId).toEqual(expect.any(String));
    expect(draft.conversation).toHaveLength(1);
    expect(draft.proposal).toBeNull();
    expect(draft.proposalError).toBe("fake Pi failed");
  });

  test("serializes concurrent turns and creates one resumed session", async () => {
    const context = createContext([proposal("initial")]);
    const draft = await context.designer.startDraft(context.project.id, request("Start the workflow."));
    const resumedSession = new FakeSession(
      [proposal("first"), proposal("second")],
      { rejectConcurrentRun: true, runDelayMs: 10 },
      draft.conversation,
    );
    let resumedCreates = 0;
    const restarted = new WorkflowDesigner({
      store: context.store,
      sessionRoot: context.sessionRoot,
      createSession: async () => {
        resumedCreates += 1;
        await delay(10);
        return resumedSession;
      },
    });

    await Promise.all([
      restarted.continueDraft(draft.id, "Add security review."),
      restarted.continueDraft(draft.id, "Add final verification."),
    ]);

    const persisted = requireDraft(context.store, draft.id);
    expect(resumedCreates).toBe(1);
    expect(resumedSession.maximumConcurrentRuns).toBe(1);
    expect(persisted.conversation.map(({ role }) => role)).toEqual([
      "user",
      "assistant",
      "user",
      "assistant",
      "user",
      "assistant",
    ]);
    expect(persisted.conversation.map(({ content }) => content).join("\n")).toContain("Add security review.");
    expect(persisted.conversation.map(({ content }) => content).join("\n")).toContain("Add final verification.");
  });

  test("queues a polled follow-up behind the initial draft turn", async () => {
    const context = createContext(
      [proposal("initial"), proposal("follow-up")],
      { createDelayMs: 10, holdFirstRun: true, rejectConcurrentRun: true },
    );

    const starting = context.designer.startDraft(context.project.id, request("Start the workflow."));
    await waitForCondition(() => context.store.load().document.drafts.length === 1);
    const draftId = context.store.load().document.drafts[0]?.id;
    if (draftId === undefined) throw new Error("Expected a persisted draft.");
    const continuing = context.designer.continueDraft(draftId, "Add a follow-up review.");
    await waitForCondition(() => context.sessions[0]?.prompts.length === 1);
    context.sessions[0]?.releaseRun();

    await Promise.all([starting, continuing]);

    const persisted = requireDraft(context.store, draftId);
    expect(context.launches).toHaveLength(1);
    expect(context.sessions).toHaveLength(1);
    expect(context.sessions[0]?.maximumConcurrentRuns).toBe(1);
    expect(persisted.piSessionId).toBe(context.launches[0]?.sessionId);
    expect(persisted.conversation.map(({ role }) => role)).toEqual(["user", "assistant", "user", "assistant"]);
    expect(persisted.conversation[0]?.content).toContain("Start the workflow.");
    expect(persisted.conversation[2]?.content).toBe("Add a follow-up review.");
  });

  test("invalidates a proposal before continuing and prevents a queued stale save", async () => {
    const context = createContext([proposal("initial"), proposal("bad", undefined, { weight: 0 })]);
    const draft = await context.designer.startDraft(context.project.id, request("Start the workflow."));
    const session = context.sessions[0];
    if (session === undefined) throw new Error("Expected a fake session.");
    session.holdNextRun();

    const continuation = context.designer.continueDraft(draft.id, "Revise the workflow.");
    await waitForCondition(() => requireDraft(context.store, draft.id).proposal === null);
    const invalidated = requireDraft(context.store, draft.id);
    expect(invalidated.proposalError).toBeNull();
    expect(invalidated.conversation.at(-1)).toMatchObject({ role: "user", content: "Revise the workflow." });
    const save = context.designer.saveDraft(draft.id, "Must not save stale proposal");

    session.releaseRun();
    const revised = await continuation;
    expect(revised.proposal).toBeNull();
    expect(revised.proposalError).toContain("Invalid SSSF_WORKFLOW proposal");
    await expect(save).rejects.toThrow("Draft has no valid proposal to save.");
    expect(context.store.load().document.workflows).toEqual([]);
    expect(context.store.load().document.drafts).toHaveLength(1);
  });

  test("discard removes only the selected draft", async () => {
    const context = createContext([proposal("generated")]);
    const existing = workflow(context.project.id);
    context.store.update((document) => ({ ...document, workflows: [existing] }));
    const draft = await context.designer.startDraft(context.project.id, request("Draft another workflow."));

    await context.designer.discardDraft(draft.id);

    expect(context.store.load().document.drafts).toEqual([]);
    expect(context.store.load().document.workflows).toEqual([existing]);
    expect(context.sessions[0]?.stopCount).toBe(1);
  });

  test("preserves draft and session when stop fails so save can be retried", async () => {
    const context = createContext([proposal("generated")], { failStop: true });
    const draft = await context.designer.startDraft(context.project.id, request("Draft a workflow."));
    const session = context.sessions[0];
    if (session === undefined) throw new Error("Expected a fake session.");

    await expect(context.designer.saveDraft(draft.id, "Retryable workflow")).rejects.toThrow("fake stop failed");

    expect(context.store.load().document.drafts).toEqual([draft]);
    expect(context.store.load().document.workflows).toEqual([]);
    expect(session.stopCount).toBe(1);
    session.allowStop();
    await context.designer.saveDraft(draft.id, "Retryable workflow");
    expect(session.stopCount).toBe(2);
    expect(context.store.load().document.workflows).toHaveLength(1);
  });
});

interface ContextOptions {
  readonly createDelayMs?: number;
  readonly failRun?: boolean;
  readonly failStop?: boolean;
  readonly holdFirstRun?: boolean;
  readonly rejectConcurrentRun?: boolean;
  readonly runDelayMs?: number;
}

interface DraftSession {
  readonly prompts: string[];
  run(prompt: string): Promise<void>;
  messages(): Promise<readonly unknown[]>;
  stop(): Promise<void>;
}

function createContext(answers: readonly string[], options: ContextOptions = {}) {
  const root = mkdtempSync(join(tmpdir(), "sssf-workflow-designer-"));
  roots.push(root);
  const databasePath = join(root, "factory.sqlite");
  const sessionRoot = join(root, "sessions");
  const store = new FactoryStateStore(databasePath);
  stores.push(store);
  const project = projectRecord(join(root, "project"));
  store.update((document) => ({ ...document, projects: [project] }));
  const launches: WorkflowDraftSessionLaunch[] = [];
  const sessions: FakeSession[] = [];
  let sawPersistedDraft = false;
  const createSession = async (launch: WorkflowDraftSessionLaunch): Promise<DraftSession> => {
    sawPersistedDraft ||= store.load().document.drafts.some((draft) => draft.piSessionId === launch.sessionId);
    launches.push(launch);
    if (options.createDelayMs !== undefined) await delay(options.createDelayMs);
    const session = new FakeSession(answers, {
      ...options,
      holdFirstRun: options.holdFirstRun === true && sessions.length === 0,
    });
    sessions.push(session);
    return session;
  };
  const designer = new WorkflowDesigner({ store, sessionRoot, createSession });
  return {
    databasePath,
    sessionRoot,
    store,
    project,
    launches,
    sessions,
    createSession,
    designer,
    get sawPersistedDraft() {
      return sawPersistedDraft;
    },
  };
}

class FakeSession implements DraftSession {
  readonly #answers: readonly string[];
  readonly #options: ContextOptions;
  readonly #messages: unknown[] = [];
  readonly prompts: string[] = [];
  #activeRuns = 0;
  #failStop: boolean;
  #release: (() => void) | undefined;
  #holdNext = false;
  maximumConcurrentRuns = 0;
  stopCount = 0;

  public constructor(answers: readonly string[], options: ContextOptions, conversation: readonly WorkflowDraftMessage[] = []) {
    this.#answers = answers;
    this.#options = options;
    this.#failStop = options.failStop === true;
    this.#holdNext = options.holdFirstRun === true;
    this.#messages.push(...conversation.map((entry, index) => ({
      id: entry.piMessageId ?? `persisted-${String(index)}`,
      role: entry.role,
      content: entry.content,
      timestamp: Date.parse(entry.occurredAt),
    })));
  }

  public async run(prompt: string): Promise<void> {
    if (this.#options.rejectConcurrentRun === true && this.#activeRuns !== 0) throw new Error("concurrent fake run");
    this.#activeRuns += 1;
    this.maximumConcurrentRuns = Math.max(this.maximumConcurrentRuns, this.#activeRuns);
    this.prompts.push(prompt);
    try {
      if (this.#options.failRun === true) throw new Error("fake Pi failed");
      const index = this.prompts.length - 1;
      const answer = this.#answers[index];
      if (answer === undefined) throw new Error("Missing fake answer.");
      if (this.#options.runDelayMs !== undefined) await delay(this.#options.runDelayMs);
      if (this.#holdNext) {
        this.#holdNext = false;
        await new Promise<void>((resolve) => {
          this.#release = resolve;
        });
      }
      const timestamp = Date.parse("2026-08-07T00:00:00.000Z") + index * 2;
      this.#messages.push(
        { id: `user-${String(index)}`, role: "user", content: prompt, timestamp },
        { id: `assistant-${String(index)}`, role: "assistant", content: [{ type: "text", text: answer }], timestamp: timestamp + 1 },
      );
    } finally {
      this.#activeRuns -= 1;
    }
  }

  public async messages(): Promise<readonly unknown[]> {
    return this.#messages;
  }

  public async stop(): Promise<void> {
    this.stopCount += 1;
    if (this.#failStop) throw new Error("fake stop failed");
  }

  public holdNextRun(): void {
    this.#holdNext = true;
  }

  public releaseRun(): void {
    const release = this.#release;
    this.#release = undefined;
    release?.();
  }

  public allowStop(): void {
    this.#failStop = false;
  }
}

function request(prompt: string) {
  return {
    prompt,
    model: "openai/gpt-5.4" as const,
    thinking: "high" as const,
    profileCommand: "/profile:review",
  };
}

function proposal(
  firstId: string,
  secondId?: string,
  override: { readonly weight: number } = { weight: 50 },
): string {
  const first = {
    id: firstId,
    name: "Plan",
    purpose: "Plan the implementation.",
    profileCommand: "/profile:review",
    model: "openai/gpt-5.4",
    thinking: "high",
    prompt: "Inspect the project and write a plan.",
    weight: override.weight,
    requiresApproval: true,
    handoffStepIds: [],
  };
  const steps = secondId === undefined
    ? [first]
    : [
      first,
      {
        ...first,
        id: secondId,
        name: "Build",
        purpose: "Implement the approved plan.",
        prompt: "Implement and verify the plan.",
        requiresApproval: false,
        handoffStepIds: [firstId],
      },
    ];
  return [
    "Here is the proposal.",
    "```SSSF_WORKFLOW",
    JSON.stringify({ name: "AI workflow", description: "A proposed workflow.", steps }),
    "```",
  ].join("\n");
}

function projectRecord(canonicalPath: string): ProjectRecord {
  const now = new Date().toISOString();
  return { id: randomUUID(), name: "Example", canonicalPath, status: "active", createdAt: now, updatedAt: now };
}

function workflow(projectId: string): Workflow {
  const now = new Date().toISOString();
  return {
    id: randomUUID(),
    projectId,
    name: "Existing",
    description: "An existing formal workflow.",
    version: 1,
    steps: [{
      id: randomUUID(),
      name: "Existing step",
      purpose: "Keep this workflow.",
      profileCommand: null,
      model: "inherit",
      thinking: "medium",
      prompt: "Keep it.",
      weight: 100,
      requiresApproval: false,
      handoffStepIds: [],
    }],
    createdAt: now,
    updatedAt: now,
  };
}

function requireDraft(store: FactoryStateStore, draftId: string): WorkflowDraft {
  const draft = store.load().document.drafts.find((candidate) => candidate.id === draftId);
  if (draft === undefined) throw new Error("Expected workflow draft state.");
  return draft;
}

async function waitForCondition(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 2_000;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error("Timed out waiting for draft state.");
    await delay(5);
  }
}

async function delay(milliseconds: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, milliseconds));
}
