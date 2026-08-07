import { describe, expect, it } from "vitest";
import {
  DurableOperationSchema,
  EffectReceiptSchema,
  EventSchema,
  LeaseSchema,
  PhaseSchema,
  RunSchema,
  TaskSchema,
  WorkerStatusSchema,
} from "../src/index.js";

const ids = {
  task: "00000000-0000-4000-8000-000000000001",
  run: "00000000-0000-4000-8000-000000000002",
  phase: "00000000-0000-4000-8000-000000000003",
  operation: "00000000-0000-4000-8000-000000000004",
  attempt: "00000000-0000-4000-8000-000000000005",
  receipt: "00000000-0000-4000-8000-000000000006",
  lease: "00000000-0000-4000-8000-000000000007",
  owner: "00000000-0000-4000-8000-000000000008",
  event: "00000000-0000-4000-8000-000000000009",
} as const;
const createdAt = "2026-08-06T00:00:00.000Z";
const updatedAt = "2026-08-06T00:00:01.000Z";
const contentId = `sha256:${"a".repeat(64)}`;

describe("domain runtime schemas", () => {
  it("decodes the minimum Task, Run and Phase projections", () => {
    expect(
      TaskSchema.parse({ id: ids.task, goal: "Ship an alpha", status: "active", version: 1, createdAt, updatedAt }),
    ).toMatchObject({ id: ids.task, status: "active" });
    expect(
      RunSchema.parse({
        id: ids.run,
        taskId: ids.task,
        manifestId: contentId,
        status: "running",
        version: 1,
        createdAt,
        updatedAt,
      }),
    ).toMatchObject({ id: ids.run, manifestId: contentId });
    expect(
      PhaseSchema.parse({
        id: ids.phase,
        runId: ids.run,
        nodeKey: "implementation",
        status: "running",
        attempt: 1,
        version: 1,
        createdAt,
        updatedAt,
      }),
    ).toMatchObject({ nodeKey: "implementation", attempt: 1 });
  });

  it("decodes durable intent, terminal receipt, fencing lease and append-only event", () => {
    expect(WorkerStatusSchema.parse("executing")).toBe("executing");
    expect(
      DurableOperationSchema.parse({
        id: ids.operation,
        runId: ids.run,
        phaseId: ids.phase,
        attemptId: ids.attempt,
        kind: "file.write",
        idempotencyKey: "run-2:phase-3:file-write",
        intentHash: contentId,
        status: "outcome_unknown",
        fencingToken: 7,
        createdAt,
        updatedAt,
      }),
    ).toMatchObject({ status: "outcome_unknown", fencingToken: 7 });
    expect(
      EffectReceiptSchema.parse({
        id: ids.receipt,
        operationId: ids.operation,
        attemptId: ids.attempt,
        state: "succeeded",
        resultHash: contentId,
        observedAt: updatedAt,
      }),
    ).toMatchObject({ state: "succeeded", resultHash: contentId });
    expect(
      LeaseSchema.parse({
        id: ids.lease,
        resourceType: "run",
        resourceId: ids.run,
        ownerId: ids.owner,
        fencingToken: 7,
        expiresAt: updatedAt,
        updatedAt: createdAt,
      }),
    ).toMatchObject({ fencingToken: 7 });
    expect(
      EventSchema.parse({
        id: ids.event,
        aggregateType: "run",
        aggregateId: ids.run,
        sequence: 1,
        type: "run.started",
        occurredAt: createdAt,
        payload: { taskId: ids.task },
      }),
    ).toMatchObject({ sequence: 1, type: "run.started" });
  });

  it.each([
    ["zero projection version", TaskSchema, { id: ids.task, goal: "x", status: "queued", version: 0, createdAt, updatedAt }],
    ["negative projection version", TaskSchema, { id: ids.task, goal: "x", status: "queued", version: -1, createdAt, updatedAt }],
    [
      "unknown operation state",
      DurableOperationSchema,
      {
        id: ids.operation,
        runId: ids.run,
        phaseId: ids.phase,
        attemptId: ids.attempt,
        kind: "file.write",
        idempotencyKey: "key",
        intentHash: contentId,
        status: "retrying",
        fencingToken: 1,
        createdAt,
        updatedAt,
      },
    ],
    [
      "zero fencing token",
      LeaseSchema,
      {
        id: ids.lease,
        resourceType: "run",
        resourceId: ids.run,
        ownerId: ids.owner,
        fencingToken: 0,
        expiresAt: updatedAt,
        updatedAt: createdAt,
      },
    ],
    [
      "zero event sequence",
      EventSchema,
      {
        id: ids.event,
        aggregateType: "run",
        aggregateId: ids.run,
        sequence: 0,
        type: "run.started",
        occurredAt: createdAt,
        payload: {},
      },
    ],
  ])("rejects %s", (_name, schema, value) => {
    expect(schema.safeParse(value).success).toBe(false);
  });

  it("rejects unknown Worker status", () => {
    expect(WorkerStatusSchema.safeParse("lost-but-running").success).toBe(false);
  });

  it("rejects receipt shapes that contradict their state", () => {
    expect(
      EffectReceiptSchema.safeParse({
        id: ids.receipt,
        operationId: ids.operation,
        attemptId: ids.attempt,
        state: "accepted",
        resultHash: contentId,
        observedAt: updatedAt,
      }).success,
    ).toBe(false);
    expect(
      EffectReceiptSchema.safeParse({
        id: ids.receipt,
        operationId: ids.operation,
        attemptId: ids.attempt,
        state: "succeeded",
        observedAt: updatedAt,
      }).success,
    ).toBe(false);
  });
});
