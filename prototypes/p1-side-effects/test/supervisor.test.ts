import { createServer } from "node:http";
import { join } from "node:path";
import { createFixtureRoot } from "../../../packages/prototype-kit/src/index.js";
import { describe, expect, it } from "vitest";
import { EffectService } from "../src/effect-service.js";
import { ReceiptStore, type ReceiptStatus } from "../src/receipt-store.js";
import { Supervisor } from "../src/supervisor.js";

const request = {
  operationId: "00000000-0000-4000-8000-000000000010",
  idempotencyKey: "effect-10",
  generation: 2,
  payload: { delta: 1 },
} as const;

describe("Supervisor", () => {
  it("executes an effect once for repeated operation IDs", async () => {
    const root = createFixtureRoot("p1-supervisor-once");
    const effectService = new EffectService(join(root, "effects.db"), true);
    const effectBaseUrl = await effectService.listen();
    try {
      const supervisor = new Supervisor(new ReceiptStore(join(root, "spool")), effectBaseUrl);
      supervisor.registerGeneration(request.generation);

      await supervisor.execute(request);
      await supervisor.execute(request);

      expect(effectService.count(request.idempotencyKey)).toBe(1);
    } finally {
      await effectService.close();
    }
  });

  it("reports executing after the effect and before receipt completion", async () => {
    const root = createFixtureRoot("p1-supervisor-effect-boundary");
    const effectService = new EffectService(join(root, "effects.db"), true);
    const effectBaseUrl = await effectService.listen();
    try {
      const receipts = new ReceiptStore(join(root, "spool"));
      const statuses: ReceiptStatus[] = [];
      process.once("sssf-stage0-p1-effect-applied", () => {
        expect(effectService.count(request.idempotencyKey)).toBe(1);
        statuses.push(supervisor.status(request.operationId));
      });
      const supervisor = new Supervisor(receipts, effectBaseUrl);
      supervisor.registerGeneration(request.generation);

      await supervisor.execute(request);

      expect(effectService.count(request.idempotencyKey)).toBe(1);
      expect(statuses).toEqual([{ state: "executing", generation: request.generation }]);
      expect(supervisor.status(request.operationId)).toMatchObject({ state: "completed" });
    } finally {
      await effectService.close();
    }
  });

  it("returns to durable accepted after an effect fails before application", async () => {
    const root = createFixtureRoot("p1-supervisor-effect-failure");
    const requestStarted = Promise.withResolvers<void>();
    const releaseEffect = Promise.withResolvers<void>();
    const effectServer = createServer((_incoming, response) => {
      requestStarted.resolve();
      void releaseEffect.promise.then(() => response.writeHead(503).end());
    });
    await new Promise<void>((resolve, reject) => {
      effectServer.once("error", reject);
      effectServer.listen(0, "127.0.0.1", resolve);
    });
    const address = effectServer.address();
    if (address === null || typeof address === "string") throw new Error("effect listener has no TCP address");
    try {
      const supervisor = new Supervisor(
        new ReceiptStore(join(root, "spool")),
        new URL(`http://127.0.0.1:${address.port}/`),
      );
      supervisor.registerGeneration(request.generation);

      const execution = supervisor.execute(request);
      await requestStarted.promise;
      expect(supervisor.status(request.operationId)).toEqual({ state: "executing", generation: request.generation });
      releaseEffect.resolve();

      await expect(execution).rejects.toThrow("effect service returned 503");
      expect(supervisor.status(request.operationId)).toEqual({ state: "accepted", generation: request.generation });
    } finally {
      releaseEffect.resolve();
      effectServer.closeAllConnections();
      await new Promise<void>((resolve, reject) => {
        effectServer.close((error) => (error === undefined ? resolve() : reject(error)));
      });
    }
  });

  it("preserves the generation fence across a supervisor restart", async () => {
    const root = createFixtureRoot("p1-supervisor-fence");
    const effectService = new EffectService(join(root, "effects.db"), true);
    const effectBaseUrl = await effectService.listen();
    try {
      const spool = join(root, "spool");
      new Supervisor(new ReceiptStore(spool), effectBaseUrl).registerGeneration(2);
      const restarted = new Supervisor(new ReceiptStore(spool), effectBaseUrl);

      await expect(restarted.execute({ ...request, generation: 1 })).rejects.toThrow("stale generation");
    } finally {
      await effectService.close();
    }
  });
});
