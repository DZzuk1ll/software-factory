import { describe, expect, it } from "vitest";
import {
  InMemoryTraceStore,
  InMemoryTraceReferenceCatalog,
  InterventionService,
  TraceEventSchema,
  TraceReconnectSession,
  aggregateMeaningfulEvents,
} from "../src/index.js";

const ids = {
  projectId: "11111111-1111-4111-8111-111111111111",
  taskId: "22222222-2222-4222-8222-222222222222",
  runId: "33333333-3333-4333-8333-333333333333",
  workflowId: "44444444-4444-4444-8444-444444444444",
  phaseId: "55555555-5555-4555-8555-555555555555",
  sessionId: "66666666-6666-4666-8666-666666666666",
  workerId: "77777777-7777-4777-8777-777777777777",
  worktreeId: "88888888-8888-4888-8888-888888888888",
  manifestId: `sha256:${"a".repeat(64)}`,
  contractId: `sha256:${"b".repeat(64)}`,
  configSnapshotId: `sha256:${"c".repeat(64)}`,
} as const;

function event(
  id: string,
  sequence: number,
  type: string,
  visibility: "meaningful" | "raw" = "meaningful",
) {
  return {
    id,
    parentEventId: null,
    sequence,
    occurredAt: `2026-08-06T00:00:0${sequence}.000Z`,
    type,
    visibility,
    ...ids,
    payload: { status: sequence === 3 ? "succeeded" : "running", nested: { ok: true } },
  };
}

function traceStore(): InMemoryTraceStore {
  const references = new InMemoryTraceReferenceCatalog();
  references.register(ids);
  return new InMemoryTraceStore(references);
}

describe("TraceEventSchema", () => {
  it("fails closed for missing trace bindings and non-JSON payloads", () => {
    const valid = event("99999999-9999-4999-8999-999999999999", 1, "tool.started");
    expect(TraceEventSchema.safeParse(valid).success).toBe(true);
    expect(TraceEventSchema.safeParse({ ...valid, sessionId: undefined }).success).toBe(false);
    expect(TraceEventSchema.safeParse({ ...valid, payload: { value: BigInt(1) } }).success).toBe(false);
    expect(TraceEventSchema.safeParse({ ...valid, payload: { value: Number.NaN } }).success).toBe(false);
  });
});

describe("InMemoryTraceStore", () => {
  it("replays after a stable cursor and reconnects without loss or duplicate display", () => {
    const store = traceStore();
    const first = store.append(event("99999999-9999-4999-8999-999999999991", 1, "phase.started"));
    store.append(event("99999999-9999-4999-8999-999999999992", 2, "tool.started", "raw"));

    expect(store.replay(first.cursor).map((entry) => entry.event.sequence)).toEqual([2]);

    const session = new TraceReconnectSession(store);
    expect(session.reconnect().map((entry) => entry.event.sequence)).toEqual([1, 2]);
    store.append(event("99999999-9999-4999-8999-999999999993", 3, "gate.passed"));
    expect(session.reconnect().map((entry) => entry.event.sequence)).toEqual([3]);
    expect(session.reconnect()).toEqual([]);
  });

  it("rejects sequence gaps, duplicate ids, malformed cursors, and unknown future cursors", () => {
    const store = traceStore();
    store.append(event("99999999-9999-4999-8999-999999999991", 1, "phase.started"));
    expect(() => store.append(event("99999999-9999-4999-8999-999999999992", 3, "phase.ended"))).toThrow();
    expect(() => store.append(event("99999999-9999-4999-8999-999999999991", 2, "phase.ended"))).toThrow();
    expect(() =>
      store.append({
        ...event("99999999-9999-4999-8999-999999999992", 2, "phase.ended"),
        phaseId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      }),
    ).toThrow();
    expect(() =>
      store.append({
        ...event("99999999-9999-4999-8999-999999999992", 2, "phase.ended"),
        parentEventId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      }),
    ).toThrow();
    expect(() => store.replay("event:nope")).toThrow();
    expect(() => store.replay("event:00000000000000000009")).toThrow();
  });
});

describe("aggregateMeaningfulEvents", () => {
  it("derives the user view from structured meaningful events only", () => {
    const store = traceStore();
    store.append(event("99999999-9999-4999-8999-999999999991", 1, "phase.started"));
    store.append(event("99999999-9999-4999-8999-999999999992", 2, "agent.message", "raw"));
    store.append(event("99999999-9999-4999-8999-999999999993", 3, "gate.passed"));

    const view = aggregateMeaningfulEvents(store.replay());
    expect(view.eventTypes).toEqual(["phase.started", "gate.passed"]);
    expect(view.latestStatus).toBe("succeeded");
    expect(view.latestCursor).toBe("event:00000000000000000003");
  });
});

describe("InterventionService", () => {
  it("queues instructions and applies pause/terminate only at safe boundaries", () => {
    const service = new InterventionService(ids.runId);
    service.appendInstruction({ text: "先补覆盖测试", requestedBy: "local-user" });
    expect(service.requestPause("local-user").state).toBe("pause_requested");
    expect(service.state).toBe("pause_requested");

    const paused = service.reachSafeBoundary("checkpoint-1");
    expect(paused.state).toBe("paused");
    expect(paused.instructions.map((item) => item.text)).toEqual(["先补覆盖测试"]);
    expect(service.resume("local-user").state).toBe("running");
    expect(service.requestTerminate("local-user").state).toBe("terminate_requested");
    expect(service.reachSafeBoundary("checkpoint-2").state).toBe("terminated");
    expect(() => service.appendInstruction({ text: "不应接受", requestedBy: "local-user" })).toThrow();
    expect(service.auditTrail.map((record) => record.action)).toEqual([
      "instruction.appended",
      "pause.requested",
      "pause.applied",
      "resume.applied",
      "terminate.requested",
      "terminate.applied",
    ]);
  });

  it("rejects resume unless the run is paused", () => {
    expect(() => new InterventionService(ids.runId).resume("local-user")).toThrow();
  });

  it("does not mutate state for an invalid actor and terminates an already paused run immediately", () => {
    const service = new InterventionService(ids.runId);
    expect(() => service.requestPause(" ")).toThrow();
    expect(service.state).toBe("running");
    service.requestPause("local-user");
    service.reachSafeBoundary("checkpoint-1");
    expect(service.requestTerminate("local-user").state).toBe("terminated");
  });
});
