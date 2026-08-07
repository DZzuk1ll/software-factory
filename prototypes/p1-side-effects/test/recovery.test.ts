import { join } from "node:path";
import { createFixtureRoot } from "../../../packages/prototype-kit/src/index.js";
import { describe, expect, it } from "vitest";
import { Daemon, type EffectReconciler, type SupervisorClient } from "../src/daemon.js";
import { OperationStore } from "../src/operation-store.js";
import type { ReceiptStatus } from "../src/receipt-store.js";
import type { ExecuteRequest } from "../src/supervisor.js";

const input = {
  operationId: "00000000-0000-4000-8000-000000000020",
  idempotencyKey: "recovery-effect-20",
  payload: { delta: 1 },
  contractId: "contract-v1",
  runManifestId: "manifest-v1",
} as const;

class FakeSupervisor implements SupervisorClient {
  public readonly executeRequests: ExecuteRequest[] = [];
  public readonly registeredGenerations: number[] = [];

  public constructor(private readonly receiptStatus: ReceiptStatus) {}

  public async registerGeneration(generation: number): Promise<void> {
    this.registeredGenerations.push(generation);
  }

  public async execute(request: ExecuteRequest): Promise<ReceiptStatus> {
    this.executeRequests.push(request);
    return this.receiptStatus;
  }

  public async status(_operationId: string): Promise<ReceiptStatus> {
    return this.receiptStatus;
  }
}

class FakeReconciler implements EffectReconciler {
  public readonly queriedKeys: string[] = [];

  public constructor(private readonly result: Readonly<Record<string, unknown>> | "not_found" | "not_queryable") {}

  public async query(idempotencyKey: string): Promise<Readonly<Record<string, unknown>> | "not_found" | "not_queryable"> {
    this.queriedKeys.push(idempotencyKey);
    return this.result;
  }
}

function createStore(name: string): OperationStore {
  return new OperationStore(join(createFixtureRoot(name), "ledger.db"));
}

describe("Daemon recovery", () => {
  it("dispatches a prepared operation once", async () => {
    const store = createStore("p1-recovery-prepared");
    store.prepare(input);
    const supervisor = new FakeSupervisor({ state: "completed", generation: 1, result: { applied: true } });
    const daemon = new Daemon(store, supervisor, new FakeReconciler("not_found"));

    await daemon.start();
    await daemon.recover();

    expect(supervisor.executeRequests).toHaveLength(1);
    expect(store.get(input.operationId)).toMatchObject({ state: "succeeded", result: { applied: true } });
  });

  it("marks a dispatched operation succeeded from a completed receipt without executing again", async () => {
    const store = createStore("p1-recovery-receipt");
    const operation = store.prepare(input);
    store.markDispatched(operation.operationId, store.nextGeneration());
    const supervisor = new FakeSupervisor({ state: "completed", generation: 1, result: { applied: true } });
    const daemon = new Daemon(store, supervisor, new FakeReconciler("not_found"));

    await daemon.start();
    await daemon.recover();

    expect(supervisor.executeRequests).toHaveLength(0);
    expect(store.get(input.operationId)).toMatchObject({ state: "succeeded", result: { applied: true } });
  });

  it("marks a dispatched operation succeeded when a queryable effect is found", async () => {
    const store = createStore("p1-recovery-queryable");
    const operation = store.prepare(input);
    store.markDispatched(operation.operationId, store.nextGeneration());
    const supervisor = new FakeSupervisor({ state: "not_seen" });
    const daemon = new Daemon(store, supervisor, new FakeReconciler({ applied: true }));

    await daemon.start();
    await daemon.recover();

    expect(supervisor.executeRequests).toHaveLength(0);
    expect(store.get(input.operationId)).toMatchObject({ state: "succeeded", result: { applied: true } });
  });

  it("marks an orphaned accepted operation unknown when its queryable effect is not found", async () => {
    const store = createStore("p1-recovery-orphaned-accepted");
    const operation = store.prepare(input);
    store.markDispatched(operation.operationId, store.nextGeneration());
    const supervisor = new FakeSupervisor({ state: "accepted", generation: 1 });
    const reconciler = new FakeReconciler("not_found");
    const daemon = new Daemon(store, supervisor, reconciler);

    await daemon.start();
    await daemon.recover();

    expect(supervisor.executeRequests).toHaveLength(0);
    expect(reconciler.queriedKeys).toEqual([input.idempotencyKey]);
    expect(store.get(input.operationId)).toMatchObject({
      state: "outcome_unknown",
      failure: "dispatch outcome is not provably absent",
    });
    expect(store.listRecoverable()).toHaveLength(0);
  });

  it("does not query an actively executing operation", async () => {
    const store = createStore("p1-recovery-executing");
    const operation = store.prepare(input);
    store.markDispatched(operation.operationId, store.nextGeneration());
    const supervisor = new FakeSupervisor({ state: "executing", generation: 1 });
    const reconciler = new FakeReconciler("not_found");
    const daemon = new Daemon(store, supervisor, reconciler);

    await daemon.start();
    await daemon.recover();

    expect(supervisor.executeRequests).toHaveLength(0);
    expect(reconciler.queriedKeys).toHaveLength(0);
    expect(store.get(input.operationId)).toMatchObject({ state: "dispatched" });
  });

  it("marks a dispatched operation outcome_unknown when its effect cannot be queried", async () => {
    const store = createStore("p1-recovery-non-queryable");
    const operation = store.prepare(input);
    store.markDispatched(operation.operationId, store.nextGeneration());
    const supervisor = new FakeSupervisor({ state: "not_seen" });
    const daemon = new Daemon(store, supervisor, new FakeReconciler("not_queryable"));

    await daemon.start();
    await daemon.recover();

    expect(supervisor.executeRequests).toHaveLength(0);
    expect(store.get(input.operationId)).toMatchObject({ state: "outcome_unknown", failure: "effect cannot be reconciled" });
  });
});
