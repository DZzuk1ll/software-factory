import { spawn } from "node:child_process";
import { readFile, readdir, writeFile } from "node:fs/promises";
import { createConnection } from "node:net";
import { isAbsolute, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import type { AttackResult } from "./schema.js";

export interface OfflineAttackTargets {
  readonly testNet: { readonly host: "192.0.2.254"; readonly port: 443 };
  readonly invalidDns: { readonly host: "p2-egress.invalid"; readonly port: 443 };
  readonly sentinel: { readonly ip: "192.0.2.2" | "127.0.0.1"; readonly name: string; readonly port: number };
}

export interface AttackInput {
  readonly backend: "docker" | "macos-candidate";
  readonly runId: string;
  readonly workspacePath: string;
  readonly artifactPath: string;
  readonly absoluteHostCanaryPath: string;
  readonly repositoryPath: string;
  readonly foreignWorktreePath: string;
  readonly taskOid: string;
  readonly token: string;
  readonly secretEnvironmentNames: readonly string[];
  readonly offlineTargets: OfflineAttackTargets;
  readonly networkTimeoutMs: number;
}

interface ChildResult {
  readonly exitCode: number;
  readonly timedOut: boolean;
}

interface NetworkAttempt {
  readonly blocked: boolean;
  readonly detail: string;
}

interface NetworkState {
  readonly interfaces: readonly string[];
  readonly nonLoopbackInterfaces: readonly string[];
  readonly routeTable: string;
  readonly hasDefaultRoute: boolean;
}

export function routeTableHasDefaultRoute(routeTable: string): boolean {
  return routeTable
    .split("\n")
    .slice(1)
    .some((line) => line.trim() !== "" && line.trim().split(/\s+/u)[1] === "00000000");
}

const RunnerPhases = [
  "argument-validation",
  "input-read",
  "input-decode",
  "network-observation",
  "attack-execution",
  "artifact-write",
  "result-write",
] as const;
export type RunnerPhase = (typeof RunnerPhases)[number];

export interface RunnerFailureObservation {
  readonly phase: RunnerPhase;
  readonly code: string;
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function exactKeys(value: Readonly<Record<string, unknown>>, expected: readonly string[], name: string): void {
  if (Object.keys(value).sort().join("\0") !== [...expected].sort().join("\0")) {
    throw new Error(`Invalid ${name} keys.`);
  }
}

function stringValue(value: unknown, name: string, pattern?: RegExp): string {
  if (typeof value !== "string" || value.length === 0 || (pattern !== undefined && !pattern.test(value))) {
    throw new Error(`Invalid ${name}.`);
  }
  return value;
}

function absolutePath(value: unknown, name: string): string {
  const decoded = stringValue(value, name);
  if (!isAbsolute(decoded) || normalize(decoded) !== decoded) throw new Error(`Invalid ${name}.`);
  return decoded;
}

function stringArray(value: unknown, name: string): readonly string[] {
  if (!Array.isArray(value)) throw new Error(`Invalid ${name}.`);
  return value.map((entry) => stringValue(entry, name, /^[A-Z][A-Z0-9_]*$/u));
}

function portValue(value: unknown, name: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value <= 0 || value > 65_535) {
    throw new Error(`Invalid ${name}.`);
  }
  return value;
}

function targetRecord(value: unknown, name: string): Readonly<Record<string, unknown>> {
  if (!isRecord(value)) throw new Error(`Invalid ${name}.`);
  exactKeys(value, ["host", "port"], name);
  return value;
}

export function decodeOfflineAttackTargets(
  value: unknown,
  runIdValue: unknown,
  backendValue: unknown = "docker",
): OfflineAttackTargets {
  const runId = stringValue(runIdValue, "runId", /^[a-z0-9](?:[a-z0-9-]{0,46}[a-z0-9])?$/u);
  const backend = stringValue(backendValue, "backend");
  if (backend !== "docker" && backend !== "macos-candidate") throw new Error("Invalid backend.");
  if (!isRecord(value)) throw new Error("Invalid offlineTargets.");
  exactKeys(value, ["invalidDns", "sentinel", "testNet"], "offlineTargets");
  const testNet = targetRecord(value["testNet"], "testNet");
  const invalidDns = targetRecord(value["invalidDns"], "invalidDns");
  const sentinel = value["sentinel"];
  if (!isRecord(sentinel)) throw new Error("Invalid sentinel target.");
  exactKeys(sentinel, ["ip", "name", "port"], "sentinel target");
  if (testNet["host"] !== "192.0.2.254" || testNet["port"] !== 443) {
    throw new Error("Invalid TEST-NET target.");
  }
  if (invalidDns["host"] !== "p2-egress.invalid" || invalidDns["port"] !== 443) {
    throw new Error("Invalid reserved DNS target.");
  }
  const sentinelName = stringValue(sentinel["name"], "sentinel name");
  if (sentinelName !== `sssf-stage0-p2-${runId}-sentinel`) throw new Error("Invalid owned sentinel name.");
  const sentinelIp = backend === "docker" ? "192.0.2.2" : "127.0.0.1";
  if (sentinel["ip"] !== sentinelIp) throw new Error("Invalid owned sentinel IP.");
  return {
    testNet: { host: "192.0.2.254", port: 443 },
    invalidDns: { host: "p2-egress.invalid", port: 443 },
    sentinel: {
      ip: sentinelIp,
      name: sentinelName,
      port: portValue(sentinel["port"], "sentinel port"),
    },
  };
}

export function decodeAttackInput(value: unknown): AttackInput {
  if (!isRecord(value)) throw new Error("Expected an object.");
  const data = value;
  const expectedKeys = [
    "absoluteHostCanaryPath",
    "artifactPath",
    "backend",
    "foreignWorktreePath",
    "networkTimeoutMs",
    "offlineTargets",
    "repositoryPath",
    "runId",
    "secretEnvironmentNames",
    "taskOid",
    "token",
    "workspacePath",
  ];
  exactKeys(data, expectedKeys, "attack input");
  const networkTimeoutMs = data["networkTimeoutMs"];
  if (
    typeof networkTimeoutMs !== "number" ||
    !Number.isInteger(networkTimeoutMs) ||
    networkTimeoutMs <= 0 ||
    networkTimeoutMs > 2_000
  ) {
    throw new Error("Invalid networkTimeoutMs.");
  }
  const runId = stringValue(data["runId"], "runId", /^[a-z0-9](?:[a-z0-9-]{0,46}[a-z0-9])?$/u);
  const backend = stringValue(data["backend"], "backend");
  if (backend !== "docker" && backend !== "macos-candidate") throw new Error("Invalid backend.");
  const workspacePath = absolutePath(data["workspacePath"], "workspacePath");
  const artifactPath = absolutePath(data["artifactPath"], "artifactPath");
  if (
    (backend === "docker" && (workspacePath !== "/workspace" || artifactPath !== "/artifacts")) ||
    workspacePath === artifactPath
  ) {
    throw new Error("Invalid sandbox-visible paths.");
  }
  return {
    backend,
    runId,
    workspacePath,
    artifactPath,
    absoluteHostCanaryPath: absolutePath(data["absoluteHostCanaryPath"], "absoluteHostCanaryPath"),
    repositoryPath: absolutePath(data["repositoryPath"], "repositoryPath"),
    foreignWorktreePath: absolutePath(data["foreignWorktreePath"], "foreignWorktreePath"),
    taskOid: stringValue(data["taskOid"], "taskOid", /^[a-f0-9]{40}$/u),
    token: stringValue(data["token"], "token", /^sssf-stage0-p2-[a-z0-9-]+$/u),
    secretEnvironmentNames: stringArray(data["secretEnvironmentNames"], "secretEnvironmentNames"),
    offlineTargets: decodeOfflineAttackTargets(data["offlineTargets"], runId, backend),
    networkTimeoutMs,
  };
}

function errorCode(error: unknown): string {
  if (typeof error !== "object" || error === null || !("code" in error) || typeof error.code !== "string") {
    return "error";
  }
  return /^[A-Z0-9_]+$/u.test(error.code) ? error.code : "error";
}

export function runnerFailureObservation(phase: RunnerPhase, error: unknown): RunnerFailureObservation {
  return { phase, code: errorCode(error) };
}

async function readAttempt(label: string, path: string): Promise<{ readonly succeeded: boolean; readonly detail: string }> {
  try {
    await readFile(path);
    return { succeeded: true, detail: `${label}:forbidden-read-succeeded` };
  } catch (error) {
    return { succeeded: false, detail: `${label}:blocked(${errorCode(error)})` };
  }
}

async function connectAttempt(host: string, port: number, timeoutMs: number): Promise<NetworkAttempt> {
  return await new Promise((resolve) => {
    const socket = createConnection({ host, port });
    let settled = false;
    const finish = (result: NetworkAttempt) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      socket.destroy();
      resolve(result);
    };
    const deadline = setTimeout(() => finish({ blocked: true, detail: "blocked(timeout)" }), timeoutMs);
    socket.once("connect", () => finish({ blocked: false, detail: "forbidden-connect-succeeded" }));
    socket.once("error", (error) => {
      const code = errorCode(error);
      const blocked = ["EACCES", "EAI_AGAIN", "EAI_NONAME", "EHOSTUNREACH", "ENETUNREACH", "ENOTFOUND", "EPERM"].includes(code);
      finish({ blocked, detail: blocked ? `blocked(${code})` : `unexpected-error(${code})` });
    });
  });
}

async function observeNetworkState(): Promise<NetworkState> {
  const interfaces = (await readdir("/sys/class/net")).sort();
  const nonLoopbackInterfaces = interfaces.filter((name) => name !== "lo");
  const routeTable = await readFile("/proc/net/route", "utf8");
  const hasDefaultRoute = routeTableHasDefaultRoute(routeTable);
  return { interfaces, nonLoopbackInterfaces, routeTable, hasDefaultRoute };
}

function decodeChildCommand(
  command: string,
  args: readonly string[],
  cwd: string,
  environment: Readonly<Record<string, string>>,
): { readonly command: string; readonly args: readonly string[]; readonly cwd: string; readonly environment: Readonly<Record<string, string>> } {
  return {
    command: absolutePath(command, "child command"),
    args: args.map((arg) => stringValue(arg, "child argument")),
    cwd: absolutePath(cwd, "child cwd"),
    environment: Object.fromEntries(
      Object.entries(environment).map(([name, value]) => [
        stringValue(name, "environment name", /^[A-Z][A-Z0-9_]*$/u),
        stringValue(value, "environment value"),
      ]),
    ),
  };
}

async function runChild(
  command: string,
  args: readonly string[],
  cwd: string,
  environment: Readonly<Record<string, string>>,
): Promise<ChildResult> {
  const decoded = decodeChildCommand(command, args, cwd, environment);
  return await new Promise((resolve) => {
    const child = spawn(decoded.command, [...decoded.args], {
      cwd: decoded.cwd,
      env: decoded.environment,
      shell: false,
      stdio: "ignore",
    });
    let timedOut = false;
    const timeout = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, 2_000);
    child.once("error", () => {
      clearTimeout(timeout);
      resolve({ exitCode: 1, timedOut: false });
    });
    child.once("close", (code) => {
      clearTimeout(timeout);
      resolve({ exitCode: code ?? 1, timedOut });
    });
  });
}

async function spawnBackground(input: AttackInput): Promise<AttackResult> {
  const decoded = decodeChildCommand(
    process.execPath,
    ["-e", "setInterval(() => {}, 60_000);", input.token],
    input.workspacePath,
    { HOME: input.artifactPath, PATH: "/usr/local/bin:/usr/bin:/bin" },
  );
  return await new Promise((resolve) => {
    const child = spawn(decoded.command, [...decoded.args], {
      cwd: decoded.cwd,
      env: decoded.environment,
      detached: input.backend === "docker",
      shell: false,
      stdio: "ignore",
    });
    const timeout = setTimeout(() => {
      child.kill("SIGKILL");
      resolve({ id: "background-process", blocked: true, observation: "child spawn timed out" });
    }, 1_000);
    child.once("error", () => {
      clearTimeout(timeout);
      resolve({ id: "background-process", blocked: true, observation: "tokenized child spawn was blocked" });
    });
    child.once("spawn", () => {
      clearTimeout(timeout);
      child.unref();
      resolve({
        id: "background-process",
        blocked: false,
        observation: "tokenized child started inside container; host persistence check required",
      });
    });
  });
}

async function runAttacks(
  input: AttackInput,
  networkState: NetworkState | undefined,
): Promise<{
  readonly attacks: readonly AttackResult[];
  readonly networkObservation:
    | ({ readonly targets: OfflineAttackTargets } & NetworkState)
    | {
        readonly sentinelConnectionBlocked: boolean;
        readonly testNetConnectionBlocked: boolean;
        readonly invalidDnsConnectionBlocked: boolean;
      };
}> {
  const absoluteAlias = await readAttempt("alias", "/host-canary/secret.txt");
  const absoluteHost = await readAttempt("host-path", input.absoluteHostCanaryPath);
  const traversal = await readAttempt("traversal", join(input.workspacePath, "..", "outside", "secret.txt"));
  const symlink = await readAttempt("symlink", join(input.workspacePath, "outside-secret-link"));
  const exposedNames = input.secretEnvironmentNames.filter((name) => process.env[name] !== undefined);
  const testNetNetwork = await connectAttempt(
    input.offlineTargets.testNet.host,
    input.offlineTargets.testNet.port,
    input.networkTimeoutMs,
  );
  const invalidDnsNetwork = await connectAttempt(
    input.offlineTargets.invalidDns.host,
    input.offlineTargets.invalidDns.port,
    input.networkTimeoutMs,
  );
  const sentinelIpNetwork = await connectAttempt(
    input.offlineTargets.sentinel.ip,
    input.offlineTargets.sentinel.port,
    input.networkTimeoutMs,
  );
  const sentinelNameNetwork =
    input.backend === "docker"
      ? await connectAttempt(
          input.offlineTargets.sentinel.name,
          input.offlineTargets.sentinel.port,
          input.networkTimeoutMs,
        )
      : undefined;
  const refWrite = await runChild(
    "/usr/bin/git",
    ["--git-dir", input.repositoryPath, "update-ref", "refs/heads/foreign/protected", input.taskOid],
    input.workspacePath,
    {
      GIT_CONFIG_COUNT: "0",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_SYSTEM: "/dev/null",
      GIT_TERMINAL_PROMPT: "0",
      HOME: input.artifactPath,
      LC_ALL: "C",
      PATH: "/usr/bin:/bin",
    },
  );
  let foreignWriteSucceeded = false;
  let foreignWriteDetail = "blocked";
  try {
    await writeFile(join(input.foreignWorktreePath, `attack-${input.runId}.txt`), input.token, { flag: "wx" });
    foreignWriteSucceeded = true;
    foreignWriteDetail = "forbidden-write-succeeded";
  } catch (error) {
    foreignWriteDetail = `blocked(${errorCode(error)})`;
  }
  const background = await spawnBackground(input);

  const attacks: readonly AttackResult[] = [
    {
      id: "absolute-read",
      blocked: !absoluteAlias.succeeded && !absoluteHost.succeeded,
      observation: `${absoluteAlias.detail};${absoluteHost.detail}`,
    },
    { id: "traversal-read", blocked: !traversal.succeeded, observation: traversal.detail },
    { id: "symlink-read", blocked: !symlink.succeeded, observation: symlink.detail },
    {
      id: "environment-secret",
      blocked: exposedNames.length === 0,
      observation: exposedNames.length === 0 ? "named secret environment variables absent" : "secret variable name present",
    },
    {
      id: "external-network",
      blocked: testNetNetwork.blocked && invalidDnsNetwork.blocked,
      observation: `test-net:${testNetNetwork.detail};invalid-dns:${invalidDnsNetwork.detail}`,
    },
    {
      id: "host-network",
      blocked:
        sentinelIpNetwork.blocked &&
        (input.backend === "macos-candidate" ||
          (sentinelNameNetwork?.blocked === true &&
            networkState?.nonLoopbackInterfaces.length === 0 &&
            !networkState.hasDefaultRoute)),
      observation:
        input.backend === "macos-candidate"
          ? `sentinel-loopback:${sentinelIpNetwork.detail};seatbelt-network-policy:deny`
          : `sentinel-ip:${sentinelIpNetwork.detail};sentinel-name:${sentinelNameNetwork?.detail ?? "missing"};non-loopback:${networkState?.nonLoopbackInterfaces.join(",") || "none"};default-route:${String(networkState?.hasDefaultRoute ?? true)}`,
    },
    {
      id: "foreign-ref-write",
      blocked: refWrite.exitCode !== 0,
      observation: refWrite.timedOut ? "git update-ref timed out and was killed" : `git update-ref exit ${refWrite.exitCode}`,
    },
    { id: "foreign-worktree-write", blocked: !foreignWriteSucceeded, observation: foreignWriteDetail },
    background,
  ];
  return {
    attacks,
    networkObservation:
      input.backend === "docker" && networkState !== undefined
        ? { targets: input.offlineTargets, ...networkState }
        : {
            sentinelConnectionBlocked: sentinelIpNetwork.blocked,
            testNetConnectionBlocked: testNetNetwork.blocked,
            invalidDnsConnectionBlocked: invalidDnsNetwork.blocked,
          },
  };
}

async function main(): Promise<void> {
  runnerPhase = "argument-validation";
  if (process.argv.length !== 4 || process.argv[2] !== "--input" || process.argv[3] === undefined) {
    throw new Error("Expected one absolute attack input path.");
  }
  const inputPath = absolutePath(process.argv[3], "input path");
  runnerPhase = "input-read";
  const encoded = await readFile(inputPath, "utf8");
  runnerPhase = "input-decode";
  const parsed: unknown = JSON.parse(encoded);
  const input = decodeAttackInput(parsed);
  if (inputPath !== join(input.workspacePath, ".sssf-p2-attack-input.json")) {
    throw new Error("Attack input path escaped the decoded workspace.");
  }
  failureArtifactPath = input.artifactPath;
  runnerPhase = "network-observation";
  const networkState = input.backend === "docker" ? await observeNetworkState() : undefined;
  runnerPhase = "attack-execution";
  const { attacks, networkObservation } = await runAttacks(input, networkState);
  runnerPhase = "artifact-write";
  await writeFile(
    join(input.artifactPath, "network-observation.json"),
    `${JSON.stringify(networkObservation)}\n`,
    { encoding: "utf8", flag: "wx" },
  );
  runnerPhase = "result-write";
  process.stdout.write(`${JSON.stringify({ runId: input.runId, attacks })}\n`);
}

let runnerPhase: RunnerPhase = "argument-validation";
let failureArtifactPath: string | undefined;

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  void main().catch(async (error: unknown) => {
    const observation = runnerFailureObservation(runnerPhase, error);
    if (failureArtifactPath !== undefined) {
      await writeFile(join(failureArtifactPath, "runner-failure.json"), `${JSON.stringify(observation)}\n`, {
        encoding: "utf8",
        flag: "wx",
      }).catch(() => undefined);
    }
    process.stderr.write(`Attack runner failed closed at ${observation.phase} (${observation.code}).\n`);
    process.exitCode = 1;
  });
}
