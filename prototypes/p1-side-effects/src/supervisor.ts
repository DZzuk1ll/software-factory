import { z } from "zod";
import type { ReceiptStore, ReceiptStatus } from "./receipt-store.js";

const ExecuteRequestSchema = z.object({
  operationId: z.uuid(),
  idempotencyKey: z.string().min(1),
  generation: z.number().int().nonnegative(),
  payload: z.record(z.string(), z.unknown()),
});
const EffectAppliedEvent = "sssf-stage0-p1-effect-applied";

export interface ExecuteRequest {
  readonly operationId: string;
  readonly idempotencyKey: string;
  readonly generation: number;
  readonly payload: Readonly<Record<string, unknown>>;
}

export class Supervisor {
  readonly #executing = new Map<string, Promise<ReceiptStatus>>();

  public constructor(
    private readonly receipts: ReceiptStore,
    private readonly effectBaseUrl: URL,
  ) {}

  public registerGeneration(generation: number): void {
    this.receipts.registerGeneration(generation);
  }

  public status(operationId: string): ReceiptStatus {
    const status = this.receipts.readStatus(operationId);
    if (status.state === "accepted" && this.#executing.has(operationId)) {
      return { state: "executing", generation: status.generation };
    }
    return status;
  }

  public async execute(request: ExecuteRequest, fault?: "after-effect-before-receipt"): Promise<ReceiptStatus> {
    const value = ExecuteRequestSchema.parse(request);
    const acceptance = this.receipts.accept(value.operationId, value.generation);
    const current = this.status(value.operationId);
    if (current.state === "completed") return current;
    const executing = this.#executing.get(value.operationId);
    if (executing !== undefined) return await executing;
    if (acceptance === "existing") return current;

    const execution = this.#executeAccepted(value, fault);
    this.#executing.set(value.operationId, execution);
    try {
      return await execution;
    } finally {
      this.#executing.delete(value.operationId);
    }
  }

  async #executeAccepted(request: ExecuteRequest, fault?: "after-effect-before-receipt"): Promise<ReceiptStatus> {
    const response = await fetch(new URL(`/effects/${encodeURIComponent(request.idempotencyKey)}`, this.effectBaseUrl), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(request.payload),
    });
    if (!response.ok) throw new Error(`effect service returned ${response.status}`);
    const result = z.record(z.string(), z.unknown()).parse((await response.json()) as unknown);
    process.emit(EffectAppliedEvent);
    if (fault === "after-effect-before-receipt") {
      process.kill(process.pid, "SIGKILL");
      throw new Error("supervisor process survived SIGKILL");
    }
    this.receipts.writeReceipt(request.operationId, request.generation, result);
    return this.status(request.operationId);
  }
}
