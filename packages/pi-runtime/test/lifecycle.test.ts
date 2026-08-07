import { describe, expect, it } from "vitest";
import { normalizeAgentEvent, WorkerLifecycleController } from "../src/index.js";

describe("WorkerLifecycleController", () => {
  it("pauses at a completed turn boundary, resumes queued work, and cancels", async () => {
    let release: (() => void) | undefined;
    const turns: string[] = [];
    let cancellations = 0;
    const controller = new WorkerLifecycleController({
      generation: 9,
      runTurn: async (instruction) => {
        turns.push(instruction);
        await new Promise<void>((resolve) => {
          release = resolve;
        });
      },
      cancel: async () => {
        cancellations += 1;
      },
    });
    const first = controller.append(9, "first");
    await controller.pauseAtBoundary(9);
    const second = controller.append(9, "second");
    release?.();
    await first;
    expect(controller.state).toBe("paused");
    expect(turns).toEqual(["first"]);
    await controller.resume(9);
    await waitFor(() => turns.length === 2);
    release?.();
    await second;
    expect(turns).toEqual(["first", "second"]);
    await controller.cancel(9);
    expect(controller.state).toBe("cancelled");
    expect(cancellations).toBe(1);
    await expect(controller.resume(8)).rejects.toThrow("stale generation");
  });

  it("normalizes decoded Pi events without trusting their shape", () => {
    expect(normalizeAgentEvent({ type: "message_start", message: { role: "assistant" } })).toEqual({
      eventType: "message_start",
      data: { type: "message_start", message: { role: "assistant" } },
    });
    expect(() => normalizeAgentEvent({ message: "missing type" })).toThrow();
  });
});

async function waitFor(condition: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  throw new Error("Timed out waiting for lifecycle state.");
}
