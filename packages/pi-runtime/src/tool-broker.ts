import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import {
  ToolProxyCompletionSchema,
  ToolProxyRequestSchema,
  type ToolProxyCompletion,
  type ToolProxyRequest,
} from "./controlled-session.js";

export type ToolDispatcher = (request: ToolProxyRequest, signal: AbortSignal) => Promise<ToolProxyCompletion>;

export class ToolRequestBroker {
  readonly #generation: number;
  readonly #dispatch: ToolDispatcher;
  readonly #requests = new Map<string, { request: ToolProxyRequest; completion: Promise<ToolProxyCompletion> }>();

  constructor(generation: number, dispatch: ToolDispatcher) {
    this.#generation = z.number().int().positive().parse(generation);
    this.#dispatch = dispatch;
  }

  async request(
    generation: number,
    input: unknown,
    signal = new AbortController().signal,
  ): Promise<ToolProxyCompletion> {
    if (z.number().int().positive().parse(generation) !== this.#generation) throw new Error("stale generation");
    const request = ToolProxyRequestSchema.parse(input);
    const existing = this.#requests.get(request.toolCallId);
    if (existing !== undefined) {
      if (!isDeepStrictEqual(existing.request, request)) throw new Error("tool call intent conflict");
      return await existing.completion;
    }
    const completion = this.#run(request, signal);
    this.#requests.set(request.toolCallId, { request: structuredClone(request), completion });
    return await completion;
  }

  async #run(request: ToolProxyRequest, signal: AbortSignal): Promise<ToolProxyCompletion> {
    try {
      signal.throwIfAborted();
      return ToolProxyCompletionSchema.parse(await this.#dispatch(request, signal));
    } catch (error) {
      if (signal.aborted) return { outcome: "cancelled", output: { reason: "cancelled" } };
      return { outcome: "failed", output: { message: error instanceof Error ? error.message : String(error) } };
    }
  }
}
