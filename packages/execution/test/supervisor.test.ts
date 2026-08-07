import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ExecutionSupervisor, FileReceiptStore } from "../src/index.js";

const operation = {
  protocolVersion: 1,
  operationId: "00000000-0000-4000-8000-000000000001",
  attemptId: "00000000-0000-4000-8000-000000000002",
  generation: 2,
  intentHash: "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  kind: "execution.command",
  input: { argv: ["printf", "ok"] },
} as const;

describe("ExecutionSupervisor", () => {
  it("deduplicates concurrent and recovered operation IDs using durable receipts", async () => {
    const root = await mkdtemp(join(tmpdir(), "sssf-product-pi-receipts-"));
    let effects = 0;
    const adapter = async () => {
      effects += 1;
      return { outcome: "succeeded" as const, output: { stdout: "ok" } };
    };
    const first = new ExecutionSupervisor(new FileReceiptStore(root), 2, adapter);
    const [a, b] = await Promise.all([first.execute(operation), first.execute(operation)]);
    expect(a).toEqual(b);
    expect(effects).toBe(1);

    const recovered = new ExecutionSupervisor(new FileReceiptStore(root), 2, adapter);
    expect(await recovered.execute(operation)).toEqual(a);
    expect(effects).toBe(1);
  });

  it("rejects stale generations and conflicting intents", async () => {
    const root = await mkdtemp(join(tmpdir(), "sssf-product-pi-receipts-"));
    const supervisor = new ExecutionSupervisor(
      new FileReceiptStore(root),
      2,
      async () => ({ outcome: "succeeded", output: {} }),
    );
    await supervisor.execute(operation);
    await expect(supervisor.execute({ ...operation, generation: 1 })).rejects.toThrow("stale generation");
    await expect(
      supervisor.execute({
        ...operation,
        intentHash: "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      }),
    ).rejects.toThrow("intent conflict");
  });

  it("does not convert a live duplicate to unknown or execute it twice", async () => {
    const root = await mkdtemp(join(tmpdir(), "sssf-product-pi-receipts-"));
    let release: (() => void) | undefined;
    let effects = 0;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const supervisor = new ExecutionSupervisor(new FileReceiptStore(root), 2, async () => {
      effects += 1;
      await gate;
      return { outcome: "succeeded", output: {} };
    });
    const first = supervisor.execute(operation);
    await waitForAccepted(new FileReceiptStore(root));
    const duplicate = supervisor.execute(operation);
    release?.();
    expect(await duplicate).toEqual(await first);
    expect(effects).toBe(1);
  });

  it("records cancellation rather than success for an aborted execution", async () => {
    const root = await mkdtemp(join(tmpdir(), "sssf-product-pi-receipts-"));
    const controller = new AbortController();
    const supervisor = new ExecutionSupervisor(new FileReceiptStore(root), 2, async (_request, signal) => {
      await new Promise<void>((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
      return { outcome: "succeeded", output: {} };
    });
    const pending = supervisor.execute(operation, controller.signal);
    controller.abort(new Error("cancelled"));
    expect((await pending).state).toBe("cancelled");
  });
});

async function waitForAccepted(store: FileReceiptStore): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if ((await store.read(operation.operationId))?.state === "accepted") return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("Timed out waiting for accepted receipt.");
}
