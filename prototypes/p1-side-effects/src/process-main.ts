import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { dirname } from "node:path";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import { Daemon, type EffectReconciler, type SupervisorClient } from "./daemon.js";
import { EffectService } from "./effect-service.js";
import { OperationStore } from "./operation-store.js";
import { ReceiptStore } from "./receipt-store.js";
import { PrepareOperationSchema } from "./schema.js";
import { Supervisor, type ExecuteRequest } from "./supervisor.js";

const PathSchema = z.string().min(1);
const UrlSchema = z.url();
const ExecuteRequestSchema = z.object({
  operationId: z.uuid(),
  idempotencyKey: z.string().min(1),
  generation: z.number().int().nonnegative(),
  payload: z.record(z.string(), z.unknown()),
});
const ReceiptStatusSchema = z.discriminatedUnion("state", [
  z.object({ state: z.literal("not_seen") }),
  z.object({ state: z.literal("accepted"), generation: z.number().int().nonnegative() }),
  z.object({ state: z.literal("executing"), generation: z.number().int().nonnegative() }),
  z.object({
    state: z.literal("completed"),
    generation: z.number().int().nonnegative(),
    result: z.record(z.string(), z.unknown()),
  }),
]);
const ConfigSchema = z.discriminatedUnion("mode", [
  z.object({
    mode: z.literal("effect"),
    databasePath: PathSchema,
    readyPath: PathSchema,
    queryable: z.boolean(),
    releasePath: PathSchema.optional(),
  }),
  z.object({
    mode: z.literal("supervisor"),
    receiptRoot: PathSchema,
    effectBaseUrl: UrlSchema,
    readyPath: PathSchema,
    acceptedPath: PathSchema,
    effectAppliedPath: PathSchema,
    receiptWrittenPath: PathSchema,
    fault: z.literal("after-effect-before-receipt").optional(),
  }),
  z.object({
    mode: z.literal("daemon-execute"),
    databasePath: PathSchema,
    supervisorBaseUrl: UrlSchema,
    effectBaseUrl: UrlSchema,
    preparedPath: PathSchema,
    operation: PrepareOperationSchema,
  }),
  z.object({
    mode: z.literal("daemon-recover"),
    databasePath: PathSchema,
    supervisorBaseUrl: UrlSchema,
    effectBaseUrl: UrlSchema,
    recoveryCompletePath: PathSchema,
  }),
]);
const CliSchema = z.tuple([z.literal("--input"), PathSchema]);
const ErrorResponseSchema = z.object({ error: z.string().min(1) });
const ResultSchema = z.record(z.string(), z.unknown());

function writeJsonAtomically(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  const temporary = `${path}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  renameSync(temporary, path);
}

function mark(path: string, state: string, detail: Readonly<Record<string, unknown>> = {}): void {
  const value = { state, pid: process.pid, processTitle: process.title, at: new Date().toISOString(), ...detail };
  writeJsonAtomically(path, value);
  console.log(JSON.stringify(value));
}

async function body(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) {
    if (!Buffer.isBuffer(chunk)) throw new Error("request body must be bytes");
    chunks.push(chunk);
  }
  const text = Buffer.concat(chunks).toString("utf8");
  return text === "" ? undefined : (JSON.parse(text) as unknown);
}

function sendJson(response: ServerResponse, status: number, value: unknown): void {
  response.writeHead(status, { "content-type": "application/json" });
  response.end(JSON.stringify(value));
}

async function listen(server: Server): Promise<URL> {
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("listener has no TCP address");
  return new URL(`http://127.0.0.1:${address.port}/`);
}

async function close(server: Server): Promise<void> {
  server.closeAllConnections();
  await new Promise<void>((resolve, reject) => {
    server.close((error) => (error === undefined ? resolve() : reject(error)));
  });
}

async function shutdownSignal(): Promise<void> {
  await new Promise<void>((resolve) => {
    process.once("SIGINT", resolve);
    process.once("SIGTERM", resolve);
  });
}

async function waitForPath(path: string): Promise<void> {
  while (!existsSync(path)) await new Promise<void>((resolve) => setTimeout(resolve, 10));
}

async function runEffect(config: z.infer<typeof ConfigSchema> & { mode: "effect" }): Promise<void> {
  process.title = "sssf-stage0-p1-effect";
  const effect = new EffectService(config.databasePath, config.queryable);
  const internalBaseUrl = await effect.listen();
  const proxy = createServer((request, response) => {
    void (async () => {
      try {
        if (request.method === "POST" && config.releasePath !== undefined) await waitForPath(config.releasePath);
        const requestBody = await body(request);
        const encodedBody = requestBody === undefined ? undefined : JSON.stringify(requestBody);
        const upstream = await fetch(new URL(request.url ?? "/", internalBaseUrl), {
          method: request.method ?? "GET",
          headers: { "content-type": "application/json" },
          ...(encodedBody === undefined ? {} : { body: encodedBody }),
        });
        response.writeHead(upstream.status, { "content-type": "application/json" });
        response.end(await upstream.text());
      } catch (error) {
        sendJson(response, 500, { error: error instanceof Error ? error.message : String(error) });
      }
    })();
  });
  const baseUrl = await listen(proxy);
  mark(config.readyPath, "prepared", {
    baseUrl: baseUrl.href,
    port: baseUrl.port,
    internalBaseUrl: internalBaseUrl.href,
    internalPort: internalBaseUrl.port,
    queryable: config.queryable,
  });
  try {
    await shutdownSignal();
  } finally {
    await close(proxy);
    await effect.close();
  }
}

async function runSupervisor(config: z.infer<typeof ConfigSchema> & { mode: "supervisor" }): Promise<void> {
  process.title = "sssf-stage0-p1-supervisor";
  const receipts = new ReceiptStore(config.receiptRoot);
  const supervisor = new Supervisor(receipts, new URL(config.effectBaseUrl));
  process.on("sssf-stage0-p1-effect-applied", () => {
    mark(config.effectAppliedPath, "effect_applied", { effectBaseUrl: config.effectBaseUrl });
  });
  const server = createServer((request, response) => {
    void (async () => {
      try {
        const url = new URL(request.url ?? "/", "http://127.0.0.1");
        if (request.method === "POST" && url.pathname === "/generation") {
          const generation = z.object({ generation: z.number().int().nonnegative() }).parse(await body(request)).generation;
          supervisor.registerGeneration(generation);
          sendJson(response, 200, { generation });
          return;
        }
        if (request.method === "POST" && url.pathname === "/execute") {
          const value = ExecuteRequestSchema.parse(await body(request));
          const execution = supervisor.execute(value, config.fault);
          const accepted = supervisor.status(value.operationId);
          if (accepted.state !== "not_seen") {
            mark(config.acceptedPath, "accepted", {
              operationId: value.operationId,
              generation: value.generation,
              supervisorStatus: accepted,
            });
          }
          const status = await execution;
          mark(config.receiptWrittenPath, "receipt_written", { operationId: value.operationId, status });
          sendJson(response, 200, status);
          return;
        }
        if (request.method === "GET" && url.pathname.startsWith("/status/")) {
          sendJson(response, 200, supervisor.status(decodeURIComponent(url.pathname.slice("/status/".length))));
          return;
        }
        response.writeHead(404).end();
      } catch (error) {
        sendJson(response, error instanceof Error && error.message.includes("stale generation") ? 409 : 500, {
          error: error instanceof Error ? error.message : String(error),
        });
      }
    })();
  });
  const baseUrl = await listen(server);
  mark(config.readyPath, "prepared", { baseUrl: baseUrl.href, port: baseUrl.port, effectBaseUrl: config.effectBaseUrl });
  try {
    await shutdownSignal();
  } finally {
    await close(server);
  }
}

async function fetchJson(url: URL, init?: RequestInit): Promise<unknown> {
  const response = await fetch(url, init);
  const value = (await response.json()) as unknown;
  if (!response.ok) throw new Error(ErrorResponseSchema.parse(value).error);
  return value;
}

function supervisorClient(baseUrl: URL): SupervisorClient {
  return {
    async registerGeneration(generation) {
      await fetchJson(new URL("/generation", baseUrl), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ generation }),
      });
    },
    async execute(request: ExecuteRequest) {
      return ReceiptStatusSchema.parse(
        await fetchJson(new URL("/execute", baseUrl), {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(request),
        }),
      );
    },
    async status(operationId) {
      return ReceiptStatusSchema.parse(
        await fetchJson(new URL(`/status/${encodeURIComponent(operationId)}`, baseUrl)),
      );
    },
  };
}

function effectReconciler(baseUrl: URL): EffectReconciler {
  return {
    async query(idempotencyKey) {
      const response = await fetch(new URL(`/effects/${encodeURIComponent(idempotencyKey)}`, baseUrl));
      if (response.status === 404) return "not_found";
      if (response.status === 405) return "not_queryable";
      if (!response.ok) throw new Error(`effect service returned ${response.status}`);
      return ResultSchema.parse((await response.json()) as unknown);
    },
  };
}

async function runDaemonExecute(config: z.infer<typeof ConfigSchema> & { mode: "daemon-execute" }): Promise<void> {
  process.title = "sssf-stage0-p1-daemon-execute";
  const store = new OperationStore(config.databasePath);
  store.prepare(config.operation);
  mark(config.preparedPath, "prepared", { operationId: config.operation.operationId });
  const daemon = new Daemon(
    store,
    supervisorClient(new URL(config.supervisorBaseUrl)),
    effectReconciler(new URL(config.effectBaseUrl)),
  );
  await daemon.start();
  const operation = await daemon.execute(config.operation);
  console.log(JSON.stringify({ state: operation.state, operationId: operation.operationId }));
}

async function runDaemonRecover(config: z.infer<typeof ConfigSchema> & { mode: "daemon-recover" }): Promise<void> {
  process.title = "sssf-stage0-p1-daemon-recover";
  const daemon = new Daemon(
    new OperationStore(config.databasePath),
    supervisorClient(new URL(config.supervisorBaseUrl)),
    effectReconciler(new URL(config.effectBaseUrl)),
  );
  await daemon.start();
  const recovered = await daemon.recover();
  mark(config.recoveryCompletePath, "recovery_complete", { recovered });
}

async function main(): Promise<void> {
  const [, inputPath] = CliSchema.parse(process.argv.slice(2));
  const config = ConfigSchema.parse(JSON.parse(readFileSync(inputPath, "utf8")) as unknown);
  switch (config.mode) {
    case "effect":
      await runEffect(config);
      break;
    case "supervisor":
      await runSupervisor(config);
      break;
    case "daemon-execute":
      await runDaemonExecute(config);
      break;
    case "daemon-recover":
      await runDaemonRecover(config);
      break;
  }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.stack : String(error));
    process.exitCode = 1;
  });
}
