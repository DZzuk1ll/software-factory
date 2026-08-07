#!/usr/bin/env node

import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";

const RequestSchema = z.discriminatedUnion("type", [
  z.object({ id: z.string().min(1), type: z.literal("prompt"), message: z.string() }).strict(),
  z.object({ id: z.string().min(1), type: z.literal("steer"), message: z.string() }).strict(),
  z.object({ id: z.string().min(1), type: z.literal("abort") }).strict(),
  z.object({ id: z.string().min(1), type: z.literal("get_state") }).strict(),
  z.object({ id: z.string().min(1), type: z.literal("get_messages") }).strict(),
  z.object({ id: z.string().min(1), type: z.literal("get_last_assistant_text") }).strict(),
  z.object({ id: z.string().min(1), type: z.literal("get_commands") }).strict(),
  z.object({ id: z.string().min(1), type: z.literal("get_available_models") }).strict(),
  z.object({ id: z.string().min(1), type: z.literal("get_available_thinking_levels") }).strict(),
]);

const messages: unknown[] = [];
let input = Buffer.alloc(0);
let deferredCommands: (() => void) | undefined;
writeFileSync(join(process.cwd(), "rpc-launch.json"), JSON.stringify(process.argv.slice(2)), "utf8");

process.stdin.on("data", (chunk: Buffer) => {
  input = Buffer.concat([input, chunk]);
  for (;;) {
    const newline = input.indexOf(0x0a);
    if (newline < 0) return;
    let record = input.subarray(0, newline);
    input = input.subarray(newline + 1);
    if (record.at(-1) === 0x0d) record = record.subarray(0, -1);
    if (record.length > 0) handle(RequestSchema.parse(JSON.parse(record.toString("utf8")) as unknown));
  }
});

function handle(request: z.infer<typeof RequestSchema>): void {
  switch (request.type) {
    case "prompt": {
      if (request.message === "__exit_before_response__") {
        process.exitCode = 7;
        process.stdin.destroy();
        return;
      }
      if (request.message === "__command_mismatch__") {
        send({ id: request.id, type: "response", command: "steer", success: true });
        return;
      }
      if (request.message === "__malformed_record__") {
        process.stdout.write("{not-json}\n");
        return;
      }
      if (request.message === "__cr_response__") {
        process.stdout.write(`${JSON.stringify({ id: request.id, type: "response", command: "prompt", success: true })}\r\n`);
        return;
      }
      const assistant = {
        role: "assistant",
        content: [{ type: "text", text: `answer\u2028for: ${request.message}` }],
        api: "fixture",
        provider: "fixture",
        model: "fixture-model",
        usage: {
          input: 1,
          output: 1,
          cacheRead: 0,
          cacheWrite: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason: "stop",
        timestamp: 1,
      };
      messages.push({ role: "user", content: request.message, timestamp: 0 }, assistant);
      send({ id: request.id, type: "response", command: request.type, success: true });
      send({ type: "agent_start" });
      send({ type: "message_end", message: assistant });
      send({ type: "agent_settled" });
      return;
    }
    case "steer":
      messages.push({ role: "user", content: request.message, timestamp: 2 });
      send({ id: request.id, type: "response", command: request.type, success: true });
      return;
    case "abort":
      send({ id: request.id, type: "response", command: request.type, success: true });
      return;
    case "get_state":
      send({
        id: request.id,
        type: "response",
        command: request.type,
        success: true,
        data: {
          thinkingLevel: "high",
          isStreaming: false,
          isCompacting: false,
          steeringMode: "one-at-a-time",
          followUpMode: "one-at-a-time",
          sessionId: "fixture-session",
          sessionName: "Fixture session",
          autoCompactionEnabled: true,
          messageCount: messages.length,
          pendingMessageCount: 0,
        },
      });
      return;
    case "get_messages":
      send({ id: request.id, type: "response", command: request.type, success: true, data: { messages } });
      return;
    case "get_last_assistant_text":
      send({
        id: request.id,
        type: "response",
        command: request.type,
        success: true,
        data: { text: messages.length === 0 ? null : "answer\u2028for: latest" },
      });
      return;
    case "get_commands":
      deferredCommands = () =>
        send({
          id: request.id,
          type: "response",
          command: request.type,
          success: true,
          data: {
            commands: [
              {
                name: "skill:planner",
                description: "Plan the work",
                source: "skill",
                sourceInfo: {
                  path: "/fixture/skills/planner/SKILL.md",
                  source: "planner-package",
                  scope: "user",
                  origin: "package",
                  baseDir: "/fixture/skills/planner",
                },
              },
            ],
          },
        });
      return;
    case "get_available_models":
      send({
        id: request.id,
        type: "response",
        command: request.type,
        success: true,
        data: {
          models: [model("model-one", "Model One", true), model("model-two", "Model Two", false)],
        },
      });
      deferredCommands?.();
      deferredCommands = undefined;
      return;
    case "get_available_thinking_levels":
      send({
        id: request.id,
        type: "response",
        command: request.type,
        success: true,
        data: { levels: ["off", "low", "high"] },
      });
  }
}

function model(id: string, name: string, reasoning: boolean): Readonly<Record<string, unknown>> {
  return {
    id,
    name,
    api: "fixture-api",
    provider: "fixture",
    baseUrl: "https://fixture.invalid",
    reasoning,
    input: ["text"],
    contextWindow: 10_000,
    maxTokens: 1_000,
    cost: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      tiers: [{ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, inputTokensAbove: 8_000 }],
    },
    thinkingLevelMap: { off: null, high: "high" },
    headers: { "x-fixture": "enabled" },
    compat: { supportsStore: false },
  };
}

function send(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value)}\n`);
}
