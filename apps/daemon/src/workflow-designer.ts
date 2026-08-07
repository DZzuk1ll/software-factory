import { randomUUID } from "node:crypto";
import { join } from "node:path";
import type { FactoryStateStore } from "@sssf/persistence";
import type { PiProductSession } from "@sssf/pi-runtime";
import {
  EntityIdSchema,
  SaveWorkflowDraftRequestSchema,
  StartWorkflowDraftRequestSchema,
  WorkflowDraftMessageRequestSchema,
  WorkflowDraftMessageSchema,
  WorkflowDraftSchema,
  WorkflowProposalSchema,
  WorkflowSchema,
  WorkflowStepSchema,
  type FactoryDocument,
  type ProjectRecord,
  type Workflow,
  type WorkflowDraft,
  type WorkflowDraftMessage,
  type WorkflowProposal,
} from "@sssf/shared";
import { z } from "zod";

const StartDraftInputSchema = StartWorkflowDraftRequestSchema.omit({ projectId: true });
const DraftStepSchema = WorkflowStepSchema.omit({ id: true, handoffStepIds: true }).extend({
  id: z.unknown().optional(),
  handoffStepIds: z.array(z.string().trim().min(1)),
}).strict();
const DraftProposalSchema = z.object({
  name: z.string().trim().min(1).max(80),
  description: z.string().trim().min(1).max(500),
  steps: z.array(DraftStepSchema).min(1),
}).strict();
const PiMessageSchema = z.object({
  id: z.string().trim().min(1).max(500).optional(),
  responseId: z.string().trim().min(1).max(500).optional(),
  role: z.enum(["user", "assistant"]),
  content: z.unknown(),
  timestamp: z.number().finite().nonnegative().optional(),
}).loose();
const TextBlockSchema = z.object({ type: z.literal("text"), text: z.string() }).loose();
const READ_ONLY_TOOLS = ["read", "grep", "find", "ls"] as const;

export type WorkflowDraftSession = Pick<PiProductSession, "messages" | "run"> & {
  stop(): Promise<void>;
};

export interface WorkflowDraftSessionLaunch {
  readonly cwd: string;
  readonly sessionDir: string;
  readonly sessionId: string;
  readonly name: string;
  readonly model: WorkflowDraft["model"];
  readonly thinking: WorkflowDraft["thinking"];
  readonly profileCommand: string | null;
  readonly tools: readonly string[];
}

export interface WorkflowDesignerOptions {
  readonly store: FactoryStateStore;
  readonly sessionRoot: string;
  readonly createSession: (launch: WorkflowDraftSessionLaunch) => Promise<WorkflowDraftSession>;
}

export class WorkflowDesigner {
  readonly #store: FactoryStateStore;
  readonly #sessionRoot: string;
  readonly #createSession: WorkflowDesignerOptions["createSession"];
  readonly #sessions = new Map<string, WorkflowDraftSession>();
  readonly #draftTails = new Map<string, Promise<void>>();

  public constructor(options: WorkflowDesignerOptions) {
    this.#store = options.store;
    this.#sessionRoot = z.string().trim().min(1).parse(options.sessionRoot);
    this.#createSession = options.createSession;
  }

  public async startDraft(projectId: unknown, input: unknown): Promise<WorkflowDraft> {
    const selectedProjectId = EntityIdSchema.parse(projectId);
    const request = StartDraftInputSchema.parse(input);
    const project = requireProject(this.#store.load().document, selectedProjectId);
    const now = instant();
    const draft = WorkflowDraftSchema.parse({
      id: randomUUID(),
      projectId: selectedProjectId,
      model: request.model,
      thinking: request.thinking,
      profileCommand: request.profileCommand,
      piSessionId: randomUUID(),
      conversation: [message("user", request.prompt, now)],
      proposal: null,
      proposalError: null,
      createdAt: now,
      updatedAt: now,
    });
    this.#store.update((document) => ({ ...document, drafts: [...document.drafts, draft] }));
    return await this.#enqueue(draft.id, async () => this.#runTurn(draft.id, project, buildPrompt(project, request.prompt)));
  }

  public async continueDraft(draftId: unknown, input: unknown): Promise<WorkflowDraft> {
    const id = EntityIdSchema.parse(draftId);
    const { message: content } = WorkflowDraftMessageRequestSchema.parse({ message: input });
    return await this.#enqueue(id, async () => {
      let draft = requireDraft(this.#store.load().document, id);
      const project = requireProject(this.#store.load().document, draft.projectId);
      draft = this.#replaceDraft(id, (current) => ({
        ...current,
        conversation: [...current.conversation, message("user", content)],
        proposal: null,
        proposalError: null,
        updatedAt: instant(),
      }));
      return await this.#runTurn(draft.id, project, content);
    });
  }

  public async saveDraft(draftId: unknown, input: unknown): Promise<Workflow> {
    const id = EntityIdSchema.parse(draftId);
    const { name } = SaveWorkflowDraftRequestSchema.parse({ name: input });
    return await this.#enqueue(id, async () => {
      const draft = requireDraft(this.#store.load().document, id);
      if (draft.proposal === null || draft.proposalError !== null) {
        throw new Error("Draft has no valid proposal to save.");
      }
      const session = this.#sessions.get(id);
      if (session !== undefined) await session.stop();
      let saved: Workflow | undefined;
      this.#store.update((document) => {
        const current = requireDraft(document, id);
        requireProject(document, current.projectId);
        if (current.proposal === null || current.proposalError !== null) {
          throw new Error("Draft has no valid proposal to save.");
        }
        const now = instant();
        saved = WorkflowSchema.parse({
          id: randomUUID(),
          projectId: current.projectId,
          name,
          description: current.proposal.description,
          version: 1,
          steps: current.proposal.steps,
          createdAt: now,
          updatedAt: now,
        });
        return {
          ...document,
          workflows: [...document.workflows, saved],
          drafts: document.drafts.filter((candidate) => candidate.id !== id),
        };
      });
      this.#sessions.delete(id);
      if (saved === undefined) throw new Error("Workflow could not be saved.");
      return saved;
    });
  }

  public async discardDraft(draftId: unknown): Promise<void> {
    const id = EntityIdSchema.parse(draftId);
    await this.#enqueue(id, async () => {
      requireDraft(this.#store.load().document, id);
      const session = this.#sessions.get(id);
      if (session !== undefined) await session.stop();
      this.#store.update((document) => {
        requireDraft(document, id);
        return { ...document, drafts: document.drafts.filter((draft) => draft.id !== id) };
      });
      this.#sessions.delete(id);
    });
  }

  async #runTurn(draftId: string, project: ProjectRecord, prompt: string): Promise<WorkflowDraft> {
    try {
      const draft = requireDraft(this.#store.load().document, draftId);
      const session = await this.#session(draft, project);
      await session.run(prompt);
      const conversation = decodeConversation(await session.messages());
      this.#replaceDraft(draftId, (current) => ({
        ...current,
        conversation: conversation.length === 0 ? current.conversation : conversation,
        updatedAt: instant(),
      }));
      const proposal = parseProposal(lastAssistantText(conversation));
      return this.#replaceDraft(draftId, (current) => ({
        ...current,
        proposal,
        proposalError: null,
        updatedAt: instant(),
      }));
    } catch (error: unknown) {
      return this.#replaceDraft(draftId, (current) => ({
        ...current,
        proposal: null,
        proposalError: errorMessage(error),
        updatedAt: instant(),
      }));
    }
  }

  async #session(draft: WorkflowDraft, project: ProjectRecord): Promise<WorkflowDraftSession> {
    const existing = this.#sessions.get(draft.id);
    if (existing !== undefined) return existing;
    if (draft.piSessionId === null) throw new Error("Draft has no Pi session ID.");
    const session = await this.#createSession({
      cwd: project.canonicalPath,
      sessionDir: join(this.#sessionRoot, draft.id),
      sessionId: draft.piSessionId,
      name: `workflow-draft:${draft.id}`,
      model: draft.model,
      thinking: draft.thinking,
      profileCommand: draft.profileCommand,
      tools: READ_ONLY_TOOLS,
    });
    this.#sessions.set(draft.id, session);
    return session;
  }

  #enqueue<T>(draftId: string, operation: () => Promise<T>): Promise<T> {
    const previous = this.#draftTails.get(draftId) ?? Promise.resolve();
    const result = previous.then(operation);
    const tail = result.then(() => undefined, () => undefined);
    this.#draftTails.set(draftId, tail);
    void tail.then(() => {
      if (this.#draftTails.get(draftId) === tail) this.#draftTails.delete(draftId);
    });
    return result;
  }

  #replaceDraft(draftId: string, replace: (draft: WorkflowDraft) => WorkflowDraft): WorkflowDraft {
    let saved: WorkflowDraft | undefined;
    this.#store.update((document) => ({
      ...document,
      drafts: document.drafts.map((draft) => {
        if (draft.id !== draftId) return draft;
        saved = WorkflowDraftSchema.parse(replace(draft));
        return saved;
      }),
    }));
    if (saved === undefined) throw new Error("Workflow draft does not exist.");
    return saved;
  }
}

function buildPrompt(project: ProjectRecord, request: string): string {
  return [
    request,
    "",
    `Project path: ${project.canonicalPath}`,
    "Inspect the project's AGENTS.md before proposing the workflow.",
    "Use the available read-only project tools to understand the repository.",
    "End the response with exactly one fenced JSON object using this protocol:",
    "```SSSF_WORKFLOW",
    "{ name, description, steps }",
    "```",
    "Each step must include name, purpose, profileCommand, model, thinking, prompt, weight, requiresApproval, and handoffStepIds.",
    "IDs are only temporary labels for handoffStepIds; SSSF assigns the saved step IDs.",
  ].join("\n");
}

function parseProposal(text: string): WorkflowProposal {
  const blocks = [...text.matchAll(/```SSSF_WORKFLOW[\t ]*\r?\n([\s\S]*?)\r?\n```/gu)];
  if (blocks.length !== 1) throw new Error("Expected exactly one SSSF_WORKFLOW fenced JSON object.");
  const json = blocks[0]?.[1];
  if (json === undefined) throw new Error("Expected an SSSF_WORKFLOW fenced JSON object.");
  try {
    const generated = DraftProposalSchema.parse(JSON.parse(json) as unknown);
    const ids = generated.steps.map(() => randomUUID());
    const generatedIds = new Map<string, string>();
    for (const [index, step] of generated.steps.entries()) {
      if (typeof step.id !== "string") continue;
      if (generatedIds.has(step.id)) throw new Error("Generated workflow step IDs must be unique.");
      const id = ids[index];
      if (id === undefined) throw new Error("Workflow step ID could not be assigned.");
      generatedIds.set(step.id, id);
    }
    const steps = generated.steps.map((step, index) => {
      const id = ids[index];
      if (id === undefined) throw new Error("Workflow step ID could not be assigned.");
      const handoffStepIds = step.handoffStepIds.map((generatedId) => {
        const mapped = generatedIds.get(generatedId);
        if (mapped === undefined) throw new Error(`Unknown generated handoff step ID: ${generatedId}.`);
        return mapped;
      });
      const { id: _generatedId, handoffStepIds: _generatedHandoffs, ...fields } = step;
      return WorkflowStepSchema.parse({ ...fields, id, handoffStepIds });
    });
    return WorkflowProposalSchema.parse({ name: generated.name, description: generated.description, steps });
  } catch (error: unknown) {
    throw new Error(`Invalid SSSF_WORKFLOW proposal: ${errorMessage(error)}`);
  }
}

function decodeConversation(input: readonly unknown[]): WorkflowDraftMessage[] {
  return input.flatMap((value) => {
    const decoded = PiMessageSchema.safeParse(value);
    if (!decoded.success) return [];
    const content = messageText(decoded.data.content);
    if (content === null) return [];
    return [message(
      decoded.data.role,
      content,
      timestamp(decoded.data.timestamp),
      decoded.data.id ?? decoded.data.responseId,
    )];
  });
}

function message(
  role: WorkflowDraftMessage["role"],
  content: string,
  occurredAt = instant(),
  piMessageId?: string,
): WorkflowDraftMessage {
  return WorkflowDraftMessageSchema.parse({ role, content, occurredAt, ...(piMessageId === undefined ? {} : { piMessageId }) });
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

function lastAssistantText(conversation: readonly WorkflowDraftMessage[]): string {
  const text = conversation.findLast((entry) => entry.role === "assistant")?.content;
  if (text === undefined) throw new Error("Pi returned no assistant workflow proposal.");
  return text;
}

function requireProject(document: FactoryDocument, projectId: string): ProjectRecord {
  const project = document.projects.find((candidate) => candidate.id === projectId);
  if (project === undefined) throw new Error("Project does not exist.");
  return project;
}

function requireDraft(document: FactoryDocument, draftId: string): WorkflowDraft {
  const draft = document.drafts.find((candidate) => candidate.id === draftId);
  if (draft === undefined) throw new Error("Workflow draft does not exist.");
  return draft;
}

function instant(): string {
  return new Date().toISOString();
}

function timestamp(value: number | undefined): string {
  if (value === undefined) return instant();
  const date = new Date(value);
  return Number.isNaN(date.valueOf()) ? instant() : date.toISOString();
}

function errorMessage(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).slice(0, 2_000) || "Unknown Pi error.";
}
