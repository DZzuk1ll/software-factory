import {
  createAgentSession,
  DefaultResourceLoader,
  defineTool,
  SettingsManager,
  type CreateAgentSessionResult,
  type ModelRuntime,
  type SessionManager,
} from "@earendil-works/pi-coding-agent";
import { Type, type Api, type Model } from "@earendil-works/pi-ai";
import { z } from "zod";

export const ToolProxyRequestSchema = z
  .object({
    toolCallId: z.string().min(1),
    operation: z.enum(["write", "command"]),
    input: z.record(z.string(), z.unknown()),
  })
  .strict();

export const ToolProxyCompletionSchema = z
  .object({
    outcome: z.enum(["succeeded", "failed", "cancelled"]),
    output: z.record(z.string(), z.unknown()),
  })
  .strict();

export type ToolProxyRequest = z.infer<typeof ToolProxyRequestSchema>;
export type ToolProxyCompletion = z.infer<typeof ToolProxyCompletionSchema>;

export interface ControlledPiSessionOptions {
  readonly cwd: string;
  readonly agentDir: string;
  readonly modelRuntime: ModelRuntime;
  readonly model: Model<Api>;
  readonly sessionManager: SessionManager;
  readonly requestTool: (request: ToolProxyRequest, signal: AbortSignal) => Promise<ToolProxyCompletion>;
}

export async function createControlledPiSession(options: ControlledPiSessionOptions): Promise<CreateAgentSessionResult> {
  const settingsManager = SettingsManager.inMemory({
    compaction: { enabled: false },
    retry: { enabled: false },
  });
  const resourceLoader = new DefaultResourceLoader({
    cwd: options.cwd,
    agentDir: options.agentDir,
    settingsManager,
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
    systemPrompt: "You are an SSSF Worker. Use only the enabled SSSF proxy tool for requested effects.",
  });
  await resourceLoader.reload();
  const proxyTool = defineTool({
    name: "sssf_proxy",
    label: "SSSF Proxy",
    description: "Request an authorized write or command through the SSSF control plane.",
    parameters: Type.Object(
      {
        operation: Type.Union([Type.Literal("write"), Type.Literal("command")]),
        input: Type.Record(Type.String(), Type.Unknown()),
      },
      { additionalProperties: false },
    ),
    execute: async (toolCallId, params, signal) => {
      const request = ToolProxyRequestSchema.parse({ toolCallId, ...params });
      const completion = ToolProxyCompletionSchema.parse(
        await options.requestTool(request, signal ?? AbortSignal.abort("tool execution signal unavailable")),
      );
      return {
        content: [{ type: "text", text: JSON.stringify(completion.output) }],
        details: completion,
        isError: completion.outcome !== "succeeded",
      };
    },
  });
  return await createAgentSession({
    cwd: options.cwd,
    agentDir: options.agentDir,
    modelRuntime: options.modelRuntime,
    model: options.model,
    thinkingLevel: "off",
    tools: ["sssf_proxy"],
    noTools: "all",
    customTools: [proxyTool],
    resourceLoader,
    sessionManager: options.sessionManager,
    settingsManager,
  });
}
