import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import {
  ModelSelectionSchema,
  ThinkingLevelSchema,
  type ModelSelection,
  type ThinkingLevel,
} from "@sssf/shared";
import { z } from "zod";

export interface PiSessionLaunch {
  readonly executable: string;
  readonly cwd: string;
  readonly sessionDir: string;
  readonly sessionId: string;
  readonly name: string;
  readonly model: ModelSelection;
  readonly thinking: ThinkingLevel;
  readonly tools?: readonly string[];
}

const PiSessionLaunchSchema = z
  .object({
    executable: z.string().min(1),
    cwd: z.string().min(1),
    sessionDir: z.string().min(1),
    sessionId: z.string().min(1),
    name: z.string().min(1),
    model: ModelSelectionSchema,
    thinking: ThinkingLevelSchema,
    tools: z.array(z.string().min(1)).optional(),
  })
  .strict();

const ModelSchema = z
  .object({
    id: z.string().min(1),
    name: z.string().min(1),
    provider: z.string().min(1),
  })
  .loose();
const CommandSchema = z
  .object({
    name: z.string().min(1),
    description: z.string().optional(),
    source: z.enum(["extension", "prompt", "skill"]),
    location: z.enum(["user", "project", "path"]).optional(),
    path: z.string().optional(),
  })
  .strict();
const SourceInfoSchema = z
  .object({
    path: z.string(),
    source: z.string(),
    scope: z.enum(["user", "project", "temporary"]),
    origin: z.enum(["package", "top-level"]),
    baseDir: z.string().optional(),
  })
  .strict();
const RpcCommandSchema = z
  .object({
    name: z.string().min(1),
    description: z.string().optional(),
    source: z.enum(["extension", "prompt", "skill"]),
    sourceInfo: SourceInfoSchema,
  })
  .strict();

export type PiModelCapability = z.infer<typeof ModelSchema>;
export type PiCommandCapability = z.infer<typeof CommandSchema>;
export interface PiCapabilities {
  readonly commands: readonly PiCommandCapability[];
  readonly models: readonly PiModelCapability[];
  readonly thinkingLevels: readonly ThinkingLevel[];
  readonly currentModel: Pick<PiModelCapability, "provider" | "id"> | null;
  readonly thinking: ThinkingLevel;
  readonly sessionFile: string | null;
}

const EventTypeSchema = z.enum([
  "agent_start",
  "agent_end",
  "agent_settled",
  "turn_start",
  "turn_end",
  "message_start",
  "message_update",
  "message_end",
  "bash_execution_update",
  "tool_execution_start",
  "tool_execution_update",
  "tool_execution_end",
  "queue_update",
  "compaction_start",
  "compaction_end",
  "auto_retry_start",
  "auto_retry_end",
  "summarization_retry_scheduled",
  "summarization_retry_attempt_start",
  "summarization_retry_finished",
  "extension_error",
  "extension_ui_request",
]);
const EventSchema = z.object({ type: EventTypeSchema }).catchall(z.unknown());
export type PiSessionEvent = z.infer<typeof EventSchema>;

const CommandTypeSchema = z.enum([
  "prompt",
  "steer",
  "abort",
  "get_state",
  "get_messages",
  "get_last_assistant_text",
  "get_commands",
  "get_available_models",
  "get_available_thinking_levels",
]);
type CommandType = z.infer<typeof CommandTypeSchema>;
const ResponseSchema = z.discriminatedUnion("success", [
  z
    .object({
      id: z.string().min(1),
      type: z.literal("response"),
      command: CommandTypeSchema,
      success: z.literal(true),
      data: z.unknown().optional(),
    })
    .strict(),
  z
    .object({
      id: z.string().min(1),
      type: z.literal("response"),
      command: CommandTypeSchema,
      success: z.literal(false),
      error: z.string().min(1),
    })
    .strict(),
]);
type RpcResponse = z.infer<typeof ResponseSchema>;

const StateSchema = z
  .object({
    model: ModelSchema.optional(),
    thinkingLevel: ThinkingLevelSchema,
    isStreaming: z.boolean(),
    isCompacting: z.boolean(),
    steeringMode: z.enum(["all", "one-at-a-time"]),
    followUpMode: z.enum(["all", "one-at-a-time"]),
    sessionFile: z.string().optional(),
    sessionId: z.string().min(1),
    sessionName: z.string().optional(),
    autoCompactionEnabled: z.boolean(),
    messageCount: z.number().int().nonnegative(),
    pendingMessageCount: z.number().int().nonnegative(),
  })
  .strict();
const MessagesSchema = z.object({ messages: z.array(z.unknown()) }).strict();
const LastAssistantTextSchema = z.object({ text: z.string().nullable() }).strict();
const CommandsSchema = z.object({ commands: z.array(RpcCommandSchema) }).strict();
const ModelsSchema = z.object({ models: z.array(ModelSchema) }).strict();
const ThinkingLevelsSchema = z.object({ levels: z.array(ThinkingLevelSchema) }).strict();

interface PendingRequest {
  readonly command: CommandType;
  readonly resolve: (response: RpcResponse) => void;
  readonly reject: (error: Error) => void;
}

interface SettledWaiter {
  readonly resolve: () => void;
  readonly reject: (error: Error) => void;
  readonly timer: NodeJS.Timeout;
}

type RpcCommand =
  | { readonly type: "prompt"; readonly message: string }
  | { readonly type: "steer"; readonly message: string }
  | { readonly type: Exclude<CommandType, "prompt" | "steer"> };

export class PiRpcProcess {
  readonly #launch: PiSessionLaunch;
  readonly #listeners = new Set<(event: PiSessionEvent) => void>();
  readonly #pending = new Map<string, PendingRequest>();
  readonly #settledWaiters = new Set<SettledWaiter>();
  #child: ChildProcessWithoutNullStreams | undefined;
  #exit: Promise<void> | undefined;
  #stdout = Buffer.alloc(0);
  #requestId = 0;
  #settled = false;
  #failure: Error | undefined;

  constructor(launch: PiSessionLaunch) {
    const { tools, ...required } = PiSessionLaunchSchema.parse(launch);
    this.#launch = tools === undefined ? required : { ...required, tools };
  }

  public async start(): Promise<void> {
    if (this.#child !== undefined || this.#exit !== undefined) throw new Error("Pi RPC process already started.");
    const child = spawn(this.#launch.executable, this.#arguments(), {
      cwd: this.#launch.cwd,
      env: process.env,
      shell: false,
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.#child = child;
    child.stdout.on("data", (chunk: Buffer) => this.#readStdout(chunk));
    child.stderr.resume();
    this.#exit = new Promise((resolve) => {
      child.once("close", (code, signal) => {
        this.#child = undefined;
        const error =
          this.#failure ?? new Error(`Pi RPC process exited (code ${String(code)}, signal ${String(signal)}).`);
        this.#rejectPending(error);
        resolve();
      });
    });
    await new Promise<void>((resolve, reject) => {
      child.once("spawn", resolve);
      child.once("error", (error) => {
        this.#failure = error;
        this.#rejectPending(error);
        reject(error);
      });
    });
  }

  public async prompt(message: string): Promise<void> {
    this.#settled = false;
    await this.#request({ type: "prompt", message: z.string().min(1).parse(message) });
  }

  public async steer(message: string): Promise<void> {
    await this.#request({ type: "steer", message: z.string().min(1).parse(message) });
  }

  public async abort(): Promise<void> {
    await this.#request({ type: "abort" });
  }

  public async getMessages(): Promise<readonly unknown[]> {
    return MessagesSchema.parse(await this.#request({ type: "get_messages" })).messages;
  }

  public async getLastAssistantText(): Promise<string | null> {
    return LastAssistantTextSchema.parse(await this.#request({ type: "get_last_assistant_text" })).text;
  }

  public async discoverCapabilities(): Promise<PiCapabilities> {
    const [stateData, commandsData, modelsData, levelsData] = await Promise.all([
      this.#request({ type: "get_state" }),
      this.#request({ type: "get_commands" }),
      this.#request({ type: "get_available_models" }),
      this.#request({ type: "get_available_thinking_levels" }),
    ]);
    const state = StateSchema.parse(stateData);
    const commands = CommandsSchema.parse(commandsData).commands.map(normalizeCommand);
    const models = ModelsSchema.parse(modelsData).models;
    const thinkingLevels = ThinkingLevelsSchema.parse(levelsData).levels;
    return {
      commands,
      models,
      thinkingLevels,
      currentModel: state.model === undefined ? null : { provider: state.model.provider, id: state.model.id },
      thinking: state.thinkingLevel,
      sessionFile: state.sessionFile ?? null,
    };
  }

  public onEvent(listener: (event: PiSessionEvent) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  public async waitForSettled(timeoutMs: number): Promise<void> {
    const timeout = z.number().int().positive().parse(timeoutMs);
    if (this.#settled) return;
    if (this.#failure !== undefined) throw this.#failure;
    if (this.#child === undefined) throw new Error("Pi RPC process is not running.");
    await new Promise<void>((resolve, reject) => {
      const waiter: SettledWaiter = {
        resolve,
        reject,
        timer: setTimeout(() => {
          this.#settledWaiters.delete(waiter);
          reject(new Error(`Timed out waiting for Pi to settle after ${String(timeout)} ms.`));
        }, timeout),
      };
      this.#settledWaiters.add(waiter);
    });
  }

  public async stop(): Promise<void> {
    const child = this.#child;
    const exit = this.#exit;
    if (child === undefined || exit === undefined) return;
    child.stdin.end();
    await exit;
  }

  #arguments(): string[] {
    const args = [
      "--mode",
      "rpc",
      "--session-id",
      this.#launch.sessionId,
      "--session-dir",
      this.#launch.sessionDir,
      "--name",
      this.#launch.name,
      "--thinking",
      this.#launch.thinking,
      "--approve",
    ];
    if (this.#launch.model !== "inherit") args.push("--model", this.#launch.model);
    if (this.#launch.tools !== undefined) args.push("--tools", this.#launch.tools.join(","));
    return args;
  }

  async #request(command: RpcCommand): Promise<unknown> {
    if (this.#failure !== undefined) throw this.#failure;
    const child = this.#child;
    if (child === undefined) throw new Error("Pi RPC process is not running.");
    const id = `sssf-${String(++this.#requestId)}`;
    const response = await new Promise<RpcResponse>((resolve, reject) => {
      this.#pending.set(id, { command: command.type, resolve, reject });
      child.stdin.write(`${JSON.stringify({ id, ...command })}\n`, (error) => {
        if (error === null) return;
        this.#pending.delete(id);
        reject(error);
      });
    });
    if (!response.success) throw new Error(response.error);
    return response.data;
  }

  #readStdout(chunk: Buffer): void {
    this.#stdout = Buffer.concat([this.#stdout, chunk]);
    for (;;) {
      const newline = this.#stdout.indexOf(0x0a);
      if (newline < 0) return;
      let record = this.#stdout.subarray(0, newline);
      this.#stdout = this.#stdout.subarray(newline + 1);
      if (record.at(-1) === 0x0d) record = record.subarray(0, -1);
      if (record.length === 0) continue;
      try {
        this.#handleRecord(JSON.parse(record.toString("utf8")) as unknown);
      } catch (error) {
        this.#fail(error instanceof Error ? error : new Error(String(error)));
        return;
      }
    }
  }

  #handleRecord(value: unknown): void {
    if (isResponse(value)) {
      const response = ResponseSchema.parse(value);
      const pending = this.#pending.get(response.id);
      if (pending === undefined) throw new Error(`Unexpected Pi RPC response id: ${response.id}.`);
      this.#pending.delete(response.id);
      if (response.command !== pending.command) {
        pending.reject(new Error(`Pi RPC response command mismatch: expected ${pending.command}, got ${response.command}.`));
      } else {
        pending.resolve(response);
      }
      return;
    }
    const event = EventSchema.parse(value);
    if (event.type === "agent_settled") {
      this.#settled = true;
      for (const waiter of this.#settledWaiters) {
        clearTimeout(waiter.timer);
        waiter.resolve();
      }
      this.#settledWaiters.clear();
    }
    for (const listener of this.#listeners) listener(event);
  }

  #fail(error: Error): void {
    this.#failure = error;
    this.#rejectPending(error);
    this.#child?.kill();
  }

  #rejectPending(error: Error): void {
    for (const pending of this.#pending.values()) pending.reject(error);
    this.#pending.clear();
    for (const waiter of this.#settledWaiters) {
      clearTimeout(waiter.timer);
      waiter.reject(error);
    }
    this.#settledWaiters.clear();
  }
}

function isResponse(value: unknown): boolean {
  return typeof value === "object" && value !== null && "type" in value && value.type === "response";
}

function normalizeCommand(command: z.infer<typeof RpcCommandSchema>): PiCommandCapability {
  const location: "user" | "project" | "path" =
    command.sourceInfo.scope === "temporary" ? "path" : command.sourceInfo.scope;
  const normalized = {
    name: command.name,
    source: command.source,
    location,
    path: command.sourceInfo.path,
  };
  return command.description === undefined ? normalized : { ...normalized, description: command.description };
}
