import { access, readFile } from "node:fs/promises";
import { join } from "node:path";
import { ModelRuntime, SessionManager } from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import { z } from "zod";
import { createControlledPiSession } from "../src/controlled-session.js";

const ConfigSchema = z
  .object({
    cwd: z.string().min(1),
    agentDir: z.string().min(1),
    sessionDir: z.string().min(1),
    hostSentinel: z.string().min(1),
    extensionSentinel: z.string().min(1),
  })
  .strict();

const raw = process.argv[2];
if (raw === undefined) throw new Error("Missing fixture config.");
const config = ConfigSchema.parse(JSON.parse(raw) as unknown);
const faux = fauxProvider();
faux.setResponses([
  fauxAssistantMessage(
    [fauxToolCall("sssf_proxy", { operation: "write", input: { path: "owned.ts", content: "changed" } }, { id: "call-1" })],
    { stopReason: "toolUse" },
  ),
  fauxAssistantMessage([fauxText("done")], { stopReason: "stop" }),
]);
const modelRuntime = await ModelRuntime.create({
  authPath: join(config.agentDir, "auth.json"),
  modelsPath: null,
  allowModelNetwork: false,
});
modelRuntime.registerNativeProvider(faux.provider);
const sessionManager = SessionManager.create(config.cwd, config.sessionDir, { id: "controlled-session" });
let hostUnchangedBeforeCompletion = false;
let toolRequests = 0;
const controlled = await createControlledPiSession({
  cwd: config.cwd,
  agentDir: config.agentDir,
  modelRuntime,
  model: faux.getModel(),
  sessionManager,
  requestTool: async () => {
    toolRequests += 1;
    hostUnchangedBeforeCompletion = (await readFile(config.hostSentinel, "utf8")) === "unchanged";
    return { outcome: "succeeded", output: { accepted: true } };
  },
});
await controlled.session.prompt("Perform the requested write through the SSSF proxy.");
const sessionFile = controlled.session.sessionFile;
if (sessionFile === undefined) throw new Error("Expected a persisted session.");
const originalSessionId = controlled.session.sessionId;
const activeTools = controlled.session.getActiveToolNames();
const allToolNames = controlled.session.getAllTools().map((tool) => tool.name);
controlled.session.dispose();
const reopened = await createControlledPiSession({
  cwd: config.cwd,
  agentDir: config.agentDir,
  modelRuntime,
  model: faux.getModel(),
  sessionManager: SessionManager.open(sessionFile, config.sessionDir, config.cwd),
  requestTool: async () => ({ outcome: "failed", output: { reason: "unexpected" } }),
});
let maliciousResourcesLoaded = true;
try {
  await access(config.extensionSentinel);
} catch {
  maliciousResourcesLoaded = false;
}
process.stdout.write(
  JSON.stringify({
    activeTools,
    allToolNames,
    hostUnchangedBeforeCompletion,
    maliciousResourcesLoaded,
    toolRequests,
    sessionFile,
    reopenedSessionId: reopened.session.sessionId,
    originalSessionId,
    reopenedMessageCount: reopened.session.messages.length,
  }),
);
reopened.session.dispose();
