import { randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename } from "node:fs/promises";
import { join } from "node:path";
import { ContentIdSchema, EntityIdSchema, PROTOCOL_VERSION } from "../../shared/src/index.js";
import { z } from "zod";

export const ExecutionRequestSchema = z
  .object({
    protocolVersion: z.literal(PROTOCOL_VERSION),
    operationId: EntityIdSchema,
    attemptId: EntityIdSchema,
    generation: z.number().int().positive(),
    intentHash: ContentIdSchema,
    kind: z.string().regex(/^execution\.[a-z][a-z0-9-]*$/u),
    input: z.record(z.string(), z.unknown()),
  })
  .strict();

export const SupervisorReceiptSchema = z
  .object({
    protocolVersion: z.literal(PROTOCOL_VERSION),
    operationId: EntityIdSchema,
    attemptId: EntityIdSchema,
    generation: z.number().int().positive(),
    intentHash: ContentIdSchema,
    state: z.enum(["accepted", "succeeded", "failed", "cancelled", "outcome_unknown"]),
    output: z.record(z.string(), z.unknown()),
    observedAt: z.iso.datetime(),
  })
  .strict();

export const ExecutionResultSchema = z
  .object({
    outcome: z.enum(["succeeded", "failed", "cancelled"]),
    output: z.record(z.string(), z.unknown()),
  })
  .strict();

export type ExecutionRequest = z.infer<typeof ExecutionRequestSchema>;
export type SupervisorReceipt = z.infer<typeof SupervisorReceiptSchema>;
export type ExecutionResult = z.infer<typeof ExecutionResultSchema>;
export type ExecutionAdapter = (request: ExecutionRequest, signal: AbortSignal) => Promise<ExecutionResult>;

export class FileReceiptStore {
  readonly #root: string;

  constructor(root: string) {
    this.#root = root;
  }

  async read(operationId: string): Promise<SupervisorReceipt | undefined> {
    const id = EntityIdSchema.parse(operationId);
    try {
      const value: unknown = JSON.parse(await readFile(join(this.#root, `${id}.json`), "utf8"));
      return SupervisorReceiptSchema.parse(value);
    } catch (error) {
      if (isMissingFile(error)) return undefined;
      throw error;
    }
  }

  async write(receipt: SupervisorReceipt): Promise<void> {
    const decoded = SupervisorReceiptSchema.parse(receipt);
    await mkdir(this.#root, { recursive: true });
    const temporary = join(this.#root, `.${decoded.operationId}.${process.pid}.${randomUUID()}.tmp`);
    const target = join(this.#root, `${decoded.operationId}.json`);
    const file = await open(temporary, "wx", 0o600);
    try {
      await file.writeFile(`${JSON.stringify(decoded)}\n`, "utf8");
      await file.sync();
    } finally {
      await file.close();
    }
    await rename(temporary, target);
    const directory = await open(this.#root, "r");
    try {
      await directory.sync();
    } finally {
      await directory.close();
    }
  }
}

export class ExecutionSupervisor {
  readonly #receipts: FileReceiptStore;
  readonly #generation: number;
  readonly #adapter: ExecutionAdapter;
  readonly #inFlight = new Map<string, { request: ExecutionRequest; receipt: Promise<SupervisorReceipt> }>();

  constructor(receipts: FileReceiptStore, generation: number, adapter: ExecutionAdapter) {
    this.#receipts = receipts;
    this.#generation = z.number().int().positive().parse(generation);
    this.#adapter = adapter;
  }

  async execute(input: unknown, signal = new AbortController().signal): Promise<SupervisorReceipt> {
    const request = ExecutionRequestSchema.parse(input);
    if (request.generation !== this.#generation) throw new Error("stale generation");
    const active = this.#inFlight.get(request.operationId);
    if (active !== undefined) {
      if (active.request.intentHash !== request.intentHash || active.request.attemptId !== request.attemptId) {
        throw new Error("operation intent conflict");
      }
      return await active.receipt;
    }
    const execution = this.#executeOrRecover(request, signal);
    this.#inFlight.set(request.operationId, { request, receipt: execution });
    try {
      return await execution;
    } finally {
      this.#inFlight.delete(request.operationId);
    }
  }

  async #executeOrRecover(request: ExecutionRequest, signal: AbortSignal): Promise<SupervisorReceipt> {
    const existing = await this.#receipts.read(request.operationId);
    return existing === undefined
      ? await this.#executeOnce(request, signal)
      : await this.#resolveExisting(request, existing);
  }

  async #resolveExisting(request: ExecutionRequest, existing: SupervisorReceipt): Promise<SupervisorReceipt> {
    if (existing.intentHash !== request.intentHash || existing.attemptId !== request.attemptId) {
      throw new Error("operation intent conflict");
    }
    if (existing.state !== "accepted") return existing;
    const unknown = receipt(request, "outcome_unknown", { reason: "accepted_without_terminal_receipt" });
    await this.#receipts.write(unknown);
    return unknown;
  }

  async #executeOnce(request: ExecutionRequest, signal: AbortSignal): Promise<SupervisorReceipt> {
    await this.#receipts.write(receipt(request, "accepted", {}));
    try {
      signal.throwIfAborted();
      const result = ExecutionResultSchema.parse(await this.#adapter(request, signal));
      const terminal = receipt(request, result.outcome, result.output);
      await this.#receipts.write(terminal);
      return terminal;
    } catch (error) {
      const state = signal.aborted ? "cancelled" : "failed";
      const failed = receipt(request, state, { message: error instanceof Error ? error.message : String(error) });
      await this.#receipts.write(failed);
      return failed;
    }
  }
}

function receipt(
  request: ExecutionRequest,
  state: SupervisorReceipt["state"],
  output: Readonly<Record<string, unknown>>,
): SupervisorReceipt {
  return SupervisorReceiptSchema.parse({
    protocolVersion: PROTOCOL_VERSION,
    operationId: request.operationId,
    attemptId: request.attemptId,
    generation: request.generation,
    intentHash: request.intentHash,
    state,
    output,
    observedAt: new Date().toISOString(),
  });
}

function isMissingFile(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}
