import { randomUUID } from "node:crypto";
import { ContentIdSchema, EntityIdSchema, InstantSchema, MessageTypeSchema } from "../../shared/src/index.js";
import { z } from "zod";

export const JsonObjectSchema = z.record(z.string(), z.json());

const traceBindingFields = {
  projectId: EntityIdSchema,
  taskId: EntityIdSchema,
  runId: EntityIdSchema,
  workflowId: EntityIdSchema,
  phaseId: EntityIdSchema,
  sessionId: EntityIdSchema,
  workerId: EntityIdSchema,
  worktreeId: EntityIdSchema,
  manifestId: ContentIdSchema,
  contractId: ContentIdSchema,
  configSnapshotId: ContentIdSchema,
} as const;

export const TraceBindingSchema = z.object(traceBindingFields).strict();

export const TraceEventSchema = z
  .object({
    id: EntityIdSchema,
    parentEventId: EntityIdSchema.nullable(),
    sequence: z.number().int().positive(),
    occurredAt: InstantSchema,
    type: MessageTypeSchema,
    visibility: z.enum(["meaningful", "raw"]),
    ...traceBindingFields,
    payload: JsonObjectSchema,
  })
  .strict();

export const TraceCursorSchema = z.string().regex(/^event:\d{20}$/u);

export const TraceEntrySchema = z
  .object({
    cursor: TraceCursorSchema,
    event: TraceEventSchema,
  })
  .strict();

export type TraceEvent = z.infer<typeof TraceEventSchema>;
export type TraceBinding = z.infer<typeof TraceBindingSchema>;
export type TraceCursor = z.infer<typeof TraceCursorSchema>;
export type TraceEntry = z.infer<typeof TraceEntrySchema>;

export interface TraceEventPort {
  append(input: unknown): TraceEntry;
  replay(after?: unknown): readonly TraceEntry[];
}

export interface TraceReferencePort {
  contains(binding: TraceBinding): boolean;
}

function bindingKey(binding: TraceBinding): string {
  return [
    binding.projectId,
    binding.taskId,
    binding.runId,
    binding.workflowId,
    binding.phaseId,
    binding.sessionId,
    binding.workerId,
    binding.worktreeId,
    binding.manifestId,
    binding.contractId,
    binding.configSnapshotId,
  ].join("\u0000");
}

export class InMemoryTraceReferenceCatalog implements TraceReferencePort {
  readonly #bindings = new Set<string>();

  public register(input: unknown): TraceBinding {
    const binding = TraceBindingSchema.parse(input);
    this.#bindings.add(bindingKey(binding));
    return binding;
  }

  public contains(input: TraceBinding): boolean {
    return this.#bindings.has(bindingKey(input));
  }
}

function formatCursor(position: number): TraceCursor {
  return TraceCursorSchema.parse(`event:${String(position).padStart(20, "0")}`);
}

function cursorPosition(input: unknown): number {
  const cursor = TraceCursorSchema.parse(input);
  return Number(cursor.slice("event:".length));
}

export class InMemoryTraceStore implements TraceEventPort {
  readonly #entries: TraceEntry[] = [];
  readonly #eventIds = new Set<string>();
  readonly #lastSequenceByRun = new Map<string, number>();

  public constructor(private readonly references: TraceReferencePort) {}

  public append(input: unknown): TraceEntry {
    const event = TraceEventSchema.parse(input);
    if (this.#eventIds.has(event.id)) throw new Error(`Trace event already exists: ${event.id}`);
    if (!this.references.contains(event)) {
      throw new Error("Trace event references are not resolvable");
    }
    if (event.parentEventId !== null && !this.#eventIds.has(event.parentEventId)) {
      throw new Error(`Trace parent event does not exist: ${event.parentEventId}`);
    }

    const expectedSequence = (this.#lastSequenceByRun.get(event.runId) ?? 0) + 1;
    if (event.sequence !== expectedSequence) {
      throw new Error(`Trace sequence ${event.sequence} does not match expected ${expectedSequence}`);
    }

    const entry = TraceEntrySchema.parse({ cursor: formatCursor(this.#entries.length + 1), event });
    this.#entries.push(entry);
    this.#eventIds.add(event.id);
    this.#lastSequenceByRun.set(event.runId, event.sequence);
    return entry;
  }

  public replay(after?: unknown): readonly TraceEntry[] {
    const position = after === undefined ? 0 : cursorPosition(after);
    if (position > this.#entries.length) throw new Error(`Trace cursor is ahead of stream: ${String(after)}`);
    return this.#entries.slice(position);
  }
}

export class TraceReconnectSession {
  #cursor: TraceCursor | undefined;

  public constructor(private readonly port: TraceEventPort) {}

  public reconnect(): readonly TraceEntry[] {
    const entries = this.port.replay(this.#cursor);
    const latest = entries.at(-1);
    if (latest !== undefined) this.#cursor = latest.cursor;
    return entries;
  }
}

export const MeaningfulTraceViewSchema = z
  .object({
    eventTypes: z.array(MessageTypeSchema),
    latestStatus: z.string().nullable(),
    latestCursor: TraceCursorSchema.nullable(),
  })
  .strict();

export type MeaningfulTraceView = z.infer<typeof MeaningfulTraceViewSchema>;

export function aggregateMeaningfulEvents(entries: readonly TraceEntry[]): MeaningfulTraceView {
  const meaningful = entries.filter((entry) => entry.event.visibility === "meaningful");
  const latest = meaningful.at(-1);
  const { status } = latest?.event.payload ?? {};
  return MeaningfulTraceViewSchema.parse({
    eventTypes: meaningful.map((entry) => entry.event.type),
    latestStatus: typeof status === "string" ? status : null,
    latestCursor: latest?.cursor ?? null,
  });
}

export const RunControlStateSchema = z.enum([
  "running",
  "pause_requested",
  "paused",
  "terminate_requested",
  "terminated",
]);

export const InterventionAuditSchema = z
  .object({
    id: EntityIdSchema,
    runId: EntityIdSchema,
    action: z.enum([
      "instruction.appended",
      "pause.requested",
      "pause.applied",
      "resume.applied",
      "terminate.requested",
      "terminate.applied",
    ]),
    actor: z.string().trim().min(1),
    occurredAt: InstantSchema,
    details: JsonObjectSchema,
  })
  .strict();

export const PendingInstructionSchema = z
  .object({
    id: EntityIdSchema,
    text: z.string().trim().min(1),
    requestedBy: z.string().trim().min(1),
  })
  .strict();

export type RunControlState = z.infer<typeof RunControlStateSchema>;
export type InterventionAudit = z.infer<typeof InterventionAuditSchema>;
export type PendingInstruction = z.infer<typeof PendingInstructionSchema>;

export interface BoundaryResult {
  readonly state: RunControlState;
  readonly checkpoint: string;
  readonly instructions: readonly PendingInstruction[];
}

export class InterventionService {
  #state: RunControlState = "running";
  readonly #pendingInstructions: PendingInstruction[] = [];
  readonly #auditTrail: InterventionAudit[] = [];

  public constructor(private readonly runId: string) {
    EntityIdSchema.parse(runId);
  }

  public get state(): RunControlState {
    return this.#state;
  }

  public get auditTrail(): readonly InterventionAudit[] {
    return [...this.#auditTrail];
  }

  public appendInstruction(input: unknown): PendingInstruction {
    if (this.#state === "terminated" || this.#state === "terminate_requested") {
      throw new Error("Cannot append instructions after termination was requested");
    }
    const request = z
      .object({ text: z.string().trim().min(1), requestedBy: z.string().trim().min(1) })
      .strict()
      .parse(input);
    const instruction = PendingInstructionSchema.parse({ id: randomUUID(), ...request });
    this.#pendingInstructions.push(instruction);
    this.#record("instruction.appended", request.requestedBy, { instructionId: instruction.id });
    return instruction;
  }

  public requestPause(actor: string): { readonly state: RunControlState } {
    if (this.#state !== "running") throw new Error(`Cannot request pause from ${this.#state}`);
    const validActor = z.string().trim().min(1).parse(actor);
    this.#state = "pause_requested";
    this.#record("pause.requested", validActor, {});
    return { state: this.#state };
  }

  public resume(actor: string): { readonly state: RunControlState } {
    if (this.#state !== "paused") throw new Error(`Cannot resume from ${this.#state}`);
    const validActor = z.string().trim().min(1).parse(actor);
    this.#state = "running";
    this.#record("resume.applied", validActor, {});
    return { state: this.#state };
  }

  public requestTerminate(actor: string): { readonly state: RunControlState } {
    if (this.#state === "terminated" || this.#state === "terminate_requested") {
      throw new Error(`Cannot request terminate from ${this.#state}`);
    }
    const validActor = z.string().trim().min(1).parse(actor);
    const wasPaused = this.#state === "paused";
    this.#state = "terminate_requested";
    this.#record("terminate.requested", validActor, {});
    if (wasPaused) {
      this.#state = "terminated";
      this.#record("terminate.applied", "system", { checkpoint: "paused" });
    }
    return { state: this.#state };
  }

  public reachSafeBoundary(checkpoint: string): BoundaryResult {
    const validCheckpoint = z.string().trim().min(1).parse(checkpoint);
    const instructions = this.#pendingInstructions.splice(0);
    if (this.#state === "pause_requested") {
      this.#state = "paused";
      this.#record("pause.applied", "system", { checkpoint: validCheckpoint });
    } else if (this.#state === "terminate_requested") {
      this.#state = "terminated";
      this.#record("terminate.applied", "system", { checkpoint: validCheckpoint });
    }
    return { state: this.#state, checkpoint: validCheckpoint, instructions };
  }

  #record(action: InterventionAudit["action"], actor: string, details: z.infer<typeof JsonObjectSchema>): void {
    this.#auditTrail.push(
      InterventionAuditSchema.parse({
        id: randomUUID(),
        runId: this.runId,
        action,
        actor,
        occurredAt: new Date().toISOString(),
        details,
      }),
    );
  }
}
