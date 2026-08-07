import { join } from "node:path";
import { createFixtureRoot } from "../../../packages/prototype-kit/src/index.js";
import { describe, expect, it } from "vitest";
import { OperationStore } from "../src/operation-store.js";

describe("OperationStore", () => {
  it("prepares an idempotent operation before dispatch", () => {
    const store = new OperationStore(join(createFixtureRoot("p1-ledger"), "ledger.db"));
    const input = {
      operationId: "00000000-0000-4000-8000-000000000001",
      idempotencyKey: "task-1:tool-1",
      payload: { action: "increment" },
      contractId: "contract-v1",
      runManifestId: "manifest-v1",
    } as const;
    expect(store.prepare(input)).toMatchObject({ state: "prepared", ...input });
    expect(store.prepare({ ...input, operationId: "00000000-0000-4000-8000-000000000002" }).operationId).toBe(input.operationId);
  });

  it.each([
    ["payload", { payload: { action: "decrement" } }],
    ["contract", { contractId: "contract-v2" }],
    ["run manifest", { runManifestId: "manifest-v2" }],
  ] as const)("rejects idempotency-key reuse with a different %s", (_field, change) => {
    const store = new OperationStore(join(createFixtureRoot("p1-idempotency-conflict"), "ledger.db"));
    const input = {
      operationId: "00000000-0000-4000-8000-000000000010",
      idempotencyKey: "task-conflict:tool-1",
      payload: { action: "increment" },
      contractId: "contract-v1",
      runManifestId: "manifest-v1",
    } as const;
    store.prepare(input);

    expect(() =>
      store.prepare({
        ...input,
        ...change,
        operationId: "00000000-0000-4000-8000-000000000011",
      }),
    ).toThrow(/idempotency key .* is already associated with another operation intent/u);
    expect(store.get(input.operationId)).toMatchObject(input);
    expect(store.events(input.operationId).map((event) => event.state)).toEqual(["prepared"]);
  });

  it("uses compare-and-swap transitions and records one event per transition", () => {
    const store = new OperationStore(join(createFixtureRoot("p1-cas"), "ledger.db"));
    const operation = store.prepare({
      operationId: "00000000-0000-4000-8000-000000000003",
      idempotencyKey: "task-2:tool-1",
      payload: { action: "increment" },
      contractId: "contract-v1",
      runManifestId: "manifest-v1",
    });
    const generation = store.nextGeneration();
    expect(store.markDispatched(operation.operationId, generation).state).toBe("dispatched");
    expect(() => store.markDispatched(operation.operationId, generation)).toThrow(/invalid transition/u);
    expect(store.markUnknown(operation.operationId, "missing receipt").state).toBe("outcome_unknown");
    expect(store.events(operation.operationId).map((event) => event.state)).toEqual(["prepared", "dispatched", "outcome_unknown"]);
  });

  it("rejects an invalid dispatch generation without changing durable intent", () => {
    const store = new OperationStore(join(createFixtureRoot("p1-invalid-generation"), "ledger.db"));
    const operation = store.prepare({
      operationId: "00000000-0000-4000-8000-000000000004",
      idempotencyKey: "task-3:tool-1",
      payload: { action: "increment" },
      contractId: "contract-v1",
      runManifestId: "manifest-v1",
    });

    expect(() => store.markDispatched(operation.operationId, -1)).toThrow(/Too small/u);
    expect(store.get(operation.operationId)).toMatchObject({ state: "prepared", generation: null });
    expect(store.events(operation.operationId).map((event) => event.state)).toEqual(["prepared"]);
  });
});
