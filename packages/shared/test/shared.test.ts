import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  commandEnvelopeSchema,
  ContentIdSchema,
  EntityIdSchema,
  eventEnvelopeSchema,
  ProtocolErrorSchema,
} from "../src/index.js";

const Id = "00000000-0000-4000-8000-000000000001";

describe("shared runtime contracts", () => {
  it("accepts stable entity and content identifiers", () => {
    expect(EntityIdSchema.parse(Id)).toBe(Id);
    expect(ContentIdSchema.parse(`sha256:${"a".repeat(64)}`)).toBe(`sha256:${"a".repeat(64)}`);
  });

  it.each(["", "not-a-uuid", "00000000-0000-0000-0000-000000000001"])(
    "rejects invalid entity id %j",
    (value) => {
      expect(EntityIdSchema.safeParse(value).success).toBe(false);
    },
  );

  it("decodes strict versioned command and event envelopes", () => {
    const payloadSchema = z.object({ taskId: EntityIdSchema }).strict();
    const common = {
      protocolVersion: 1,
      messageId: Id,
      occurredAt: "2026-08-06T00:00:00.000Z",
      payload: { taskId: Id },
    };

    expect(commandEnvelopeSchema("task.create", payloadSchema).parse({ ...common, kind: "command", type: "task.create" })).toEqual({
      ...common,
      kind: "command",
      type: "task.create",
    });
    expect(eventEnvelopeSchema("task.created", payloadSchema).parse({ ...common, kind: "event", type: "task.created" })).toEqual({
      ...common,
      kind: "event",
      type: "task.created",
    });
  });

  it("rejects unsupported versions, malformed payloads and extra fields", () => {
    const schema = commandEnvelopeSchema("task.create", z.object({ taskId: EntityIdSchema }).strict());
    const valid = {
      protocolVersion: 1,
      kind: "command",
      type: "task.create",
      messageId: Id,
      occurredAt: "2026-08-06T00:00:00.000Z",
      payload: { taskId: Id },
    };

    expect(schema.safeParse({ ...valid, protocolVersion: 2 }).success).toBe(false);
    expect(schema.safeParse({ ...valid, payload: { taskId: "bad" } }).success).toBe(false);
    expect(schema.safeParse({ ...valid, extra: true }).success).toBe(false);
  });

  it("requires stable machine-readable error codes", () => {
    expect(ProtocolErrorSchema.parse({ code: "operation.outcome-unknown", message: "Needs review" })).toEqual({
      code: "operation.outcome-unknown",
      message: "Needs review",
    });
    expect(ProtocolErrorSchema.safeParse({ code: "Bad Code", message: "no" }).success).toBe(false);
    expect(() => commandEnvelopeSchema("Bad Code", z.never())).toThrow();
  });
});
