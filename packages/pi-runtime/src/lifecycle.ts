import { z } from "zod";

export type WorkerLifecycleState = "ready" | "executing" | "paused" | "cancelled";

export interface WorkerLifecycleControllerOptions {
  readonly generation: number;
  readonly runTurn: (instruction: string) => Promise<void>;
  readonly cancel: () => Promise<void>;
}

interface QueuedTurn {
  readonly instruction: string;
  readonly resolve: () => void;
  readonly reject: (error: Error) => void;
}

export class WorkerLifecycleController {
  readonly #generation: number;
  readonly #runTurn: WorkerLifecycleControllerOptions["runTurn"];
  readonly #cancel: WorkerLifecycleControllerOptions["cancel"];
  readonly #queue: QueuedTurn[] = [];
  #state: WorkerLifecycleState = "ready";
  #pauseRequested = false;
  #draining = false;

  constructor(options: WorkerLifecycleControllerOptions) {
    this.#generation = z.number().int().positive().parse(options.generation);
    this.#runTurn = options.runTurn;
    this.#cancel = options.cancel;
  }

  get state(): WorkerLifecycleState {
    return this.#state;
  }

  async append(generation: number, instruction: string): Promise<void> {
    this.#assertGeneration(generation);
    if (this.#state === "cancelled") throw new Error("worker is cancelled");
    const decoded = z.string().trim().min(1).parse(instruction);
    const completed = new Promise<void>((resolve, reject) => {
      this.#queue.push({ instruction: decoded, resolve, reject });
    });
    void this.#drain();
    return await completed;
  }

  async pauseAtBoundary(generation: number): Promise<void> {
    this.#assertGeneration(generation);
    this.#pauseRequested = true;
    if (!this.#draining) this.#state = "paused";
  }

  async resume(generation: number): Promise<void> {
    this.#assertGeneration(generation);
    if (this.#state === "cancelled") throw new Error("worker is cancelled");
    this.#pauseRequested = false;
    this.#state = "ready";
    void this.#drain();
  }

  async cancel(generation: number): Promise<void> {
    this.#assertGeneration(generation);
    this.#state = "cancelled";
    this.#pauseRequested = false;
    const error = new Error("worker cancelled");
    for (const turn of this.#queue.splice(0)) turn.reject(error);
    await this.#cancel();
  }

  async #drain(): Promise<void> {
    if (this.#draining || this.#pauseRequested || this.#state === "cancelled") return;
    this.#draining = true;
    try {
      while (!this.#pauseRequested && !this.#isCancelled()) {
        const turn = this.#queue.shift();
        if (turn === undefined) break;
        this.#state = "executing";
        try {
          await this.#runTurn(turn.instruction);
          turn.resolve();
        } catch (error) {
          turn.reject(error instanceof Error ? error : new Error(String(error)));
        }
      }
    } finally {
      this.#draining = false;
      if (!this.#isCancelled()) this.#state = this.#pauseRequested ? "paused" : "ready";
    }
  }

  #assertGeneration(generation: number): void {
    if (z.number().int().positive().parse(generation) !== this.#generation) throw new Error("stale generation");
  }

  #isCancelled(): boolean {
    return this.#state === "cancelled";
  }
}

const RawAgentEventSchema = z.object({ type: z.string().min(1) }).loose();

export function normalizeAgentEvent(value: unknown): { eventType: string; data: Readonly<Record<string, unknown>> } {
  const decoded = RawAgentEventSchema.parse(value);
  return { eventType: decoded.type, data: decoded };
}
