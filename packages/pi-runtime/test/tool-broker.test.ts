import { describe, expect, it } from "vitest";
import { ToolRequestBroker, type ToolProxyRequest } from "../src/index.js";

const request: ToolProxyRequest = {
  toolCallId: "call-1",
  operation: "write",
  input: { path: "file.ts", content: "value" },
};

describe("ToolRequestBroker", () => {
  it("deduplicates repeated toolCallId and rejects stale generations", async () => {
    let dispatches = 0;
    const broker = new ToolRequestBroker(4, async () => {
      dispatches += 1;
      return { outcome: "succeeded", output: { operationId: "op-1" } };
    });
    expect(await broker.request(4, request)).toEqual(await broker.request(4, request));
    expect(dispatches).toBe(1);
    await expect(broker.request(3, { ...request, toolCallId: "call-2" })).rejects.toThrow("stale generation");
  });

  it("returns cancelled instead of success when a pending tool is aborted", async () => {
    const controller = new AbortController();
    const broker = new ToolRequestBroker(4, async (_request, signal) => {
      await new Promise<void>((_resolve, reject) => {
        if (signal.aborted) reject(signal.reason);
        else signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
      return { outcome: "succeeded", output: {} };
    });
    const pending = broker.request(4, request, controller.signal);
    controller.abort(new Error("cancelled"));
    expect(await pending).toEqual({ outcome: "cancelled", output: { reason: "cancelled" } });
  });
});
