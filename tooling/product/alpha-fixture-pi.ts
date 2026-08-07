import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { z } from "zod";

const RequestSchema = z.discriminatedUnion("type", [
  z.object({ id: z.string().min(1), type: z.literal("prompt"), message: z.string().min(1) }).strict(),
  z.object({ id: z.string().min(1), type: z.literal("steer"), message: z.string().min(1) }).strict(),
  z.object({ id: z.string().min(1), type: z.literal("abort") }).strict(),
  z.object({ id: z.string().min(1), type: z.literal("get_state") }).strict(),
  z.object({ id: z.string().min(1), type: z.literal("get_messages") }).strict(),
  z.object({ id: z.string().min(1), type: z.literal("get_last_assistant_text") }).strict(),
  z.object({ id: z.string().min(1), type: z.literal("get_commands") }).strict(),
  z.object({ id: z.string().min(1), type: z.literal("get_available_models") }).strict(),
  z.object({ id: z.string().min(1), type: z.literal("get_available_thinking_levels") }).strict(),
]);
const LaunchSchema = z.object({
  sessionId: z.uuid(),
  sessionDir: z.string().min(1),
  name: z.string().min(1),
  thinking: z.enum(["off", "minimal", "low", "medium", "high", "xhigh", "max"]),
}).strict();
const StepSchema = z.enum(["Plan", "Implement", "Deliver"]);

const options = new Map<string, string>();
for (let index = 2; index < process.argv.length; index += 1) {
  const key = process.argv[index];
  if (key === undefined || !key.startsWith("--") || key === "--approve") continue;
  const value = process.argv[index + 1];
  if (value === undefined || value.startsWith("--")) continue;
  options.set(key, value);
  index += 1;
}
const launch = LaunchSchema.parse({
  sessionId: options.get("--session-id"),
  sessionDir: options.get("--session-dir"),
  name: options.get("--name"),
  thinking: options.get("--thinking"),
});
const messages: unknown[] = [];
let lastAssistantText: string | null = null;
mkdirSync(launch.sessionDir, { recursive: true });

const input = createInterface({ input: process.stdin, crlfDelay: Number.POSITIVE_INFINITY });
for await (const line of input) {
  if (line.trim().length === 0) continue;
  handle(RequestSchema.parse(JSON.parse(line) as unknown));
}

function handle(request: z.infer<typeof RequestSchema>): void {
  switch (request.type) {
    case "prompt": {
      const step = StepSchema.parse(launch.name.split(":").at(-1));
      const promptPath = join(launch.sessionDir, `${launch.sessionId}.prompt.txt`);
      writeFileSync(promptPath, request.message, "utf8");
      if (step === "Plan") {
        writeFileSync(join(process.cwd(), "alpha-plan.md"), `# Alpha plan\n\nCreated by ${launch.sessionId}.\n`, "utf8");
      }
      const assistantText = resultFor(step, launch.sessionId, request.message);
      const user = { id: `user-${launch.sessionId}`, role: "user", content: request.message, timestamp: 1 };
      const assistant = {
        id: `assistant-${launch.sessionId}`,
        role: "assistant",
        content: [{ type: "text", text: assistantText }],
        timestamp: 2,
      };
      messages.push(user, assistant);
      lastAssistantText = assistantText;
      send({ id: request.id, type: "response", command: request.type, success: true });
      send({ type: "message_end", message: user });
      send({ type: "message_end", message: assistant });
      send({ type: "agent_settled" });
      return;
    }
    case "steer":
      messages.push({ id: `steer-${launch.sessionId}`, role: "user", content: request.message, timestamp: 3 });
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
          model: { id: "model", name: "Fixture Model", provider: "fixture" },
          thinkingLevel: launch.thinking,
          isStreaming: false,
          isCompacting: false,
          steeringMode: "one-at-a-time",
          followUpMode: "one-at-a-time",
          sessionFile: join(launch.sessionDir, `${launch.sessionId}.jsonl`),
          sessionId: launch.sessionId,
          sessionName: launch.name,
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
        data: { text: lastAssistantText },
      });
      return;
    case "get_commands":
      send({ id: request.id, type: "response", command: request.type, success: true, data: { commands: [] } });
      return;
    case "get_available_models":
      send({
        id: request.id,
        type: "response",
        command: request.type,
        success: true,
        data: { models: [{ id: "model", name: "Fixture Model", provider: "fixture" }] },
      });
      return;
    case "get_available_thinking_levels":
      send({
        id: request.id,
        type: "response",
        command: request.type,
        success: true,
        data: { levels: ["off", "low", "medium", "high"] },
      });
  }
}

function resultFor(selectedStep: z.infer<typeof StepSchema>, sessionId: string, prompt: string): string {
  const summary = selectedStep === "Plan"
    ? `Plan completed by session ${sessionId}.`
    : selectedStep === "Implement"
      ? prompt.includes("alpha-plan.md")
        ? `Implement session ${sessionId} received alpha-plan.md.`
        : `Implement session ${sessionId} did not receive alpha-plan.md.`
      : `Delivery summary completed by session ${sessionId}.`;
  return [
    "```SSSF_PROGRESS",
    JSON.stringify({
      percent: 100,
      completed: [`${selectedStep} fixture turn completed.`],
      current: null,
      next: selectedStep === "Deliver" ? null : "Continue the workflow.",
      isBlocked: false,
      needsUser: null,
    }),
    "```",
    "```SSSF_RESULT",
    JSON.stringify({
      summary,
      artifacts: selectedStep === "Plan" ? ["alpha-plan.md"] : [],
      reportedValidation: ["fixture: deterministic offline validation"],
      risks: [],
      nextActions: selectedStep === "Deliver" ? ["Merge explicitly when ready."] : [],
    }),
    "```",
  ].join("\n");
}

function send(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value)}\n`);
}
