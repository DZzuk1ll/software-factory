import { describe, expect, it } from "vitest";
import { decodeWorkerCommand, decodeWorkerEvent } from "../src/protocol.js";

const context = {
  protocolVersion: 1,
  messageId: "00000000-0000-4000-8000-000000000001",
  occurredAt: "2026-08-06T15:00:00.000Z",
  taskId: "00000000-0000-4000-8000-000000000002",
  runId: "00000000-0000-4000-8000-000000000003",
  workstreamId: "00000000-0000-4000-8000-000000000004",
  sessionId: "00000000-0000-4000-8000-000000000005",
  configSnapshotId: "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  contractId: "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
  generation: 7,
} as const;

describe("Worker IPC protocol", () => {
  it.each([
    ["worker.start-session", { cwd: "/tmp/sssf-worktree", sessionFile: "/tmp/sssf-session/session.jsonl" }],
    ["worker.append-instruction", { instruction: "Run the focused test" }],
    ["worker.pause-at-boundary", {}],
    ["worker.resume-session", {}],
    ["worker.cancel-session", { reason: "user_cancelled" }],
  ] as const)("decodes %s", (type, payload) => {
    expect(decodeWorkerCommand({ ...context, kind: "command", type, payload })).toMatchObject({ type, payload });
  });

  it.each([
    ["worker.ready", { activeTools: ["sssf_read", "sssf_write"] }],
    ["worker.tool-requested", { toolCallId: "call-1", toolName: "sssf_write", input: { path: "a.ts" } }],
    ["worker.tool-completed", { toolCallId: "call-1", outcome: "succeeded", output: { bytes: 4 } }],
    ["worker.agent-event", { eventType: "message_start", data: {} }],
    ["worker.session-completed", { reason: "stop" }],
    ["worker.session-failed", { code: "worker.session-failed", message: "boom" }],
  ] as const)("decodes %s", (type, payload) => {
    expect(decodeWorkerEvent({ ...context, kind: "event", type, payload })).toMatchObject({ type, payload });
  });

  it("rejects unsupported versions, malformed payloads, and unknown messages", () => {
    expect(() => decodeWorkerCommand({ ...context, protocolVersion: 2, kind: "command", type: "worker.resume-session", payload: {} })).toThrow();
    expect(() => decodeWorkerCommand({ ...context, kind: "command", type: "worker.append-instruction", payload: {} })).toThrow();
    expect(() => decodeWorkerEvent({ ...context, kind: "event", type: "worker.surprise", payload: {} })).toThrow();
  });
});
