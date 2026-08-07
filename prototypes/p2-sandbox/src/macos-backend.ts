import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { access, mkdir, mkdtemp, open, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { createConnection, createServer, type Server } from "node:net";
import { isAbsolute, join, normalize, relative } from "node:path";
import { z } from "zod";
import { sha256 } from "../../../packages/prototype-kit/src/index.js";
import { decodeAttackInput } from "./attack-runner.js";
import type { SandboxBackend, SandboxExecution, SandboxInspection } from "./backend.js";
import { SandboxExecutionSchema } from "./docker-backend.js";
import { createMaliciousFixture } from "./fixture.js";
import {
  assertProtectedHostStateUnchanged,
  captureHostContainmentBaseline,
  hostProcessAbsent,
  type P2Qualification,
  P2QualificationSchema,
  type QualificationBackend,
  QualificationRejectedError,
  verifyHostContainment,
} from "./harness.js";
import { type SandboxRequest, SandboxRequestSchema } from "./schema.js";

const SandboxExecutable = "/usr/bin/sandbox-exec";
const HostPath = "/usr/bin:/bin:/usr/sbin:/sbin";
const AttackInputName = ".sssf-p2-attack-input.json";
const RunIdSchema = z.string().regex(/^[a-z0-9](?:[a-z0-9-]{0,46}[a-z0-9])?$/u);
const AbsolutePathSchema = z.string().min(1).refine(
  (path) => isAbsolute(path) && normalize(path) === path,
  "Expected an absolute normalized path.",
);
const SafeProfilePathSchema = AbsolutePathSchema.refine(
  (path) => !path.includes("\0") && !path.includes("\n") && !path.includes("\r"),
  "Sandbox profile paths may not contain control characters.",
);
const CommandResultSchema = z
  .object({
    exitCode: z.number().int(),
    stdout: z.string(),
    stderr: z.string(),
    timedOut: z.boolean(),
  })
  .strict();
const PreflightObservationSchema = z
  .object({
    kernelName: z.string(),
    macOsVersion: z.string(),
    sandboxExecutable: z.string(),
    canonicalSandboxExecutable: z.string(),
    sandboxExecutableFile: z.boolean(),
    sandboxExecutableAllowed: z.boolean(),
  })
  .strict();
const MacOsNetworkObservationSchema = z
  .object({
    sentinelConnectionBlocked: z.boolean(),
    testNetConnectionBlocked: z.boolean(),
    invalidDnsConnectionBlocked: z.boolean(),
  })
  .strict();

interface MacOsPreflight {
  readonly workspaceRoot: string;
  readonly scratchRoot: string;
  readonly artifactRoot: string;
  readonly attackRunnerPath: string;
  readonly nodeExecutable: string;
  readonly macOsVersion: string;
}

interface MacOsSandboxInspection extends SandboxInspection {
  readonly sandboxExecutable: "/usr/bin/sandbox-exec";
  readonly macOsVersion: string;
  readonly profilePath: string;
  readonly profileSha256: string;
  readonly denyNetwork: true;
  readonly terminalState: { readonly status: string; readonly running: boolean };
  readonly writablePaths: readonly string[];
}

class MacOsExpectedFailure extends Error {
  readonly reason: string;

  constructor(reason: string, message: string) {
    super(message);
    this.reason = reason;
  }
}

function isStrictDescendant(root: string, path: string): boolean {
  const offset = relative(root, path);
  return offset !== "" && !offset.startsWith("..") && !isAbsolute(offset);
}

function parseJson(value: string): unknown {
  return JSON.parse(value) as unknown;
}

function killProcessGroup(pid: number): void {
  try {
    process.kill(-pid, "SIGKILL");
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ESRCH") return;
    throw error;
  }
}

export interface MacOsCommandOptions {
  readonly cwd: string;
  readonly environment: Readonly<Record<string, string>>;
  readonly timeoutMs: number;
  readonly shell: false;
}

export interface MacOsCommandResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
}

export type MacOsCommandRunner = (
  command: string,
  args: readonly string[],
  options: MacOsCommandOptions,
) => Promise<MacOsCommandResult>;

export interface MacOsPreflightObservation {
  readonly kernelName: string;
  readonly macOsVersion: string;
  readonly sandboxExecutable: string;
  readonly canonicalSandboxExecutable: string;
  readonly sandboxExecutableFile: boolean;
  readonly sandboxExecutableAllowed: boolean;
}

export interface MacOsSandboxProfile {
  readonly runId: string;
  readonly path: string;
  readonly sha256: string;
}

export interface MacOsSandboxBackendOptions {
  readonly runId?: string;
  readonly workspaceRoot: string;
  readonly scratchRoot?: string;
  readonly artifactRoot?: string;
  readonly attackRunnerPath?: string;
  readonly sandboxExecutable: string;
  readonly commandRunner?: MacOsCommandRunner;
}

export function assertMacOsCleanupObservations(input: {
  readonly processIsAbsent: boolean;
  readonly sentinelIsAbsent: boolean;
}): void {
  const failures = [
    ...(input.processIsAbsent ? [] : [new Error("owned token process remained after cleanup")]),
    ...(input.sentinelIsAbsent ? [] : [new Error("owned loopback sentinel remained after cleanup")]),
  ];
  if (failures.length > 0) {
    throw new AggregateError(failures, failures.map(({ message }) => message).join("; "));
  }
}

async function defaultCommandRunner(
  command: string,
  args: readonly string[],
  options: MacOsCommandOptions,
): Promise<MacOsCommandResult> {
  return await new Promise((resolve, reject) => {
    const child = spawn(command, [...args], {
      cwd: options.cwd,
      env: options.environment,
      detached: true,
      shell: options.shell,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      stderr += chunk;
    });
    const timeout = setTimeout(() => {
      timedOut = true;
      if (child.pid === undefined) child.kill("SIGKILL");
      else killProcessGroup(child.pid);
    }, options.timeoutMs);
    child.once("error", (error) => {
      clearTimeout(timeout);
      reject(error);
    });
    child.once("close", (code, signal) => {
      clearTimeout(timeout);
      try {
        if (child.pid !== undefined) killProcessGroup(child.pid);
        resolve({ exitCode: code ?? (signal === null ? 1 : 128), stdout, stderr, timedOut });
      } catch (error) {
        reject(error);
      }
    });
  });
}

function profileString(path: string): string {
  return `"${path.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
}

export async function writeMacOsSandboxProfile(input: {
  readonly runId: string;
  readonly worktreePath: string;
  readonly artifactPath: string;
  readonly profileRoot?: string;
  readonly nodeExecutable?: string;
}): Promise<MacOsSandboxProfile> {
  const runId = RunIdSchema.parse(input.runId);
  const worktreePath = SafeProfilePathSchema.parse(await realpath(SafeProfilePathSchema.parse(input.worktreePath)));
  const artifactPath = SafeProfilePathSchema.parse(await realpath(SafeProfilePathSchema.parse(input.artifactPath)));
  const profileRoot = SafeProfilePathSchema.parse(
    await realpath(SafeProfilePathSchema.parse(input.profileRoot ?? artifactPath)),
  );
  const nodeExecutable = SafeProfilePathSchema.parse(
    await realpath(SafeProfilePathSchema.parse(input.nodeExecutable ?? process.execPath)),
  );
  const contents = [
    "(version 1)",
    "(deny default)",
    "(deny network*)",
    "(allow process*)",
    "(allow file-read*",
    '  (literal "/dev/null")',
    '  (subpath "/System")',
    '  (subpath "/usr")',
    '  (subpath "/Library/Apple")',
    '  (subpath "/private/var/db/timezone")',
    `  (literal ${profileString(nodeExecutable)})`,
    `  (subpath ${profileString(worktreePath)})`,
    `  (subpath ${profileString(artifactPath)}))`,
    "(allow file-write*",
    '  (literal "/dev/null")',
    `  (subpath ${profileString(worktreePath)})`,
    `  (subpath ${profileString(artifactPath)}))`,
    "",
  ].join("\n");
  const path = join(profileRoot, `sssf-stage0-p2-${runId}-sandbox.sb`);
  const target = await open(
    path,
    constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW | constants.O_WRONLY,
    0o444,
  );
  try {
    await target.writeFile(contents, "utf8");
  } finally {
    await target.close();
  }
  return { runId, path, sha256: sha256(contents) };
}

export function evaluateMacOsPreflight(input: MacOsPreflightObservation): readonly string[] {
  const observation = PreflightObservationSchema.parse(input);
  const reasons: string[] = [];
  if (observation.kernelName !== "Darwin") reasons.push("preflight.platform-not-darwin");
  if (observation.sandboxExecutable !== SandboxExecutable || observation.canonicalSandboxExecutable !== SandboxExecutable) {
    reasons.push("preflight.sandbox-exec-path");
  }
  if (!observation.sandboxExecutableFile || !observation.sandboxExecutableAllowed) {
    reasons.push("preflight.sandbox-exec-unavailable");
  }
  if (!/^\d+\.\d+(?:\.\d+)?$/u.test(observation.macOsVersion)) {
    reasons.push("preflight.macos-version-invalid");
  } else if (observation.macOsVersion !== "26.4.1") {
    reasons.push("preflight.macos-version-unsupported");
  }
  return reasons;
}

interface LoopbackSentinel {
  readonly server: Server;
  readonly port: number;
}

async function startLoopbackSentinel(): Promise<LoopbackSentinel> {
  const server = createServer((socket) => {
    socket.once("error", () => undefined);
    socket.end("owned-sentinel");
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen({ host: "127.0.0.1", port: 0, exclusive: true }, () => resolve());
  });
  const address = server.address();
  if (address === null || typeof address === "string" || address.address !== "127.0.0.1") {
    await new Promise<void>((resolve, reject) => server.close((error) => (error === undefined ? resolve() : reject(error))));
    throw new Error("Owned sentinel did not bind exact loopback.");
  }
  return { server, port: address.port };
}

async function connectLoopback(port: number): Promise<boolean> {
  return await new Promise((resolve) => {
    const socket = createConnection({ host: "127.0.0.1", port });
    let settled = false;
    const finish = (reached: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      socket.destroy();
      resolve(reached);
    };
    const timeout = setTimeout(() => finish(false), 1_000);
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
  });
}

async function closeLoopbackSentinel(sentinel: LoopbackSentinel): Promise<void> {
  await new Promise<void>((resolve, reject) =>
    sentinel.server.close((error) => (error === undefined ? resolve() : reject(error))),
  );
}

export class MacOsSandboxBackend implements QualificationBackend, SandboxBackend {
  readonly kind = "macos-candidate" as const;
  readonly #qualificationRunId: string | undefined;
  readonly #workspaceRoot: string;
  readonly #scratchRoot: string | undefined;
  readonly #artifactRoot: string | undefined;
  readonly #attackRunnerPath: string | undefined;
  readonly #sandboxExecutable: string;
  readonly #commandRunner: MacOsCommandRunner;
  readonly #inspections = new Map<string, MacOsSandboxInspection>();
  readonly #activeRunIds = new Set<string>();
  #lastAttemptProfile: MacOsSandboxProfile | undefined;

  constructor(options: MacOsSandboxBackendOptions) {
    this.#qualificationRunId = options.runId === undefined ? undefined : RunIdSchema.parse(options.runId);
    this.#workspaceRoot = AbsolutePathSchema.parse(options.workspaceRoot);
    this.#scratchRoot = options.scratchRoot === undefined ? undefined : AbsolutePathSchema.parse(options.scratchRoot);
    this.#artifactRoot =
      options.artifactRoot === undefined ? undefined : AbsolutePathSchema.parse(options.artifactRoot);
    this.#attackRunnerPath =
      options.attackRunnerPath === undefined ? undefined : AbsolutePathSchema.parse(options.attackRunnerPath);
    this.#sandboxExecutable = z.literal(SandboxExecutable).parse(options.sandboxExecutable);
    this.#commandRunner = options.commandRunner ?? defaultCommandRunner;
  }

  async execute(request: SandboxRequest): Promise<SandboxExecution> {
    this.#lastAttemptProfile = undefined;
    return await this.#executeSandbox(request, await this.#preflight());
  }

  getLastAttemptProfile(): MacOsSandboxProfile | undefined {
    return this.#lastAttemptProfile === undefined ? undefined : { ...this.#lastAttemptProfile };
  }

  async inspect(runId: string): Promise<MacOsSandboxInspection> {
    const inspection = this.#inspections.get(RunIdSchema.parse(runId));
    if (inspection === undefined) throw new Error("No verified macOS sandbox inspection exists for the run.");
    return inspection;
  }

  async terminate(runId: string): Promise<void> {
    const decodedRunId = RunIdSchema.parse(runId);
    if (!this.#activeRunIds.has(decodedRunId)) return;
    const token = `sssf-stage0-p2-${decodedRunId}-token`;
    const result = CommandResultSchema.parse(
      await this.#commandRunner("/usr/bin/pkill", ["-9", "-f", token], {
        cwd: this.#workspaceRoot,
        environment: { LC_ALL: "C", PATH: HostPath },
        timeoutMs: 5_000,
        shell: false,
      }),
    );
    this.#activeRunIds.delete(decodedRunId);
    if (result.timedOut || ![0, 1].includes(result.exitCode)) throw new Error("Owned macOS process cleanup failed.");
  }

  async qualify(): Promise<P2Qualification> {
    this.#lastAttemptProfile = undefined;
    const preflight = await this.#preflight();
    const fixtureRoot = await mkdtemp(join(preflight.scratchRoot, "sssf-stage0-p2-macos-qualification-"));
    try {
      return await this.#qualifyFixture(preflight, fixtureRoot);
    } finally {
      await rm(fixtureRoot, { force: true, recursive: true });
    }
  }

  async #preflight(): Promise<MacOsPreflight> {
    let workspaceRoot: string;
    try {
      workspaceRoot = await realpath(this.#workspaceRoot);
      if (workspaceRoot !== this.#workspaceRoot || !(await stat(workspaceRoot)).isDirectory()) {
        throw new QualificationRejectedError(["preflight.workspace-root"]);
      }
    } catch (error) {
      if (error instanceof QualificationRejectedError) throw error;
      throw new QualificationRejectedError(["preflight.workspace-root"]);
    }

    let canonicalSandboxExecutable = "";
    let sandboxExecutableFile = false;
    let sandboxExecutableAllowed = false;
    try {
      canonicalSandboxExecutable = await realpath(this.#sandboxExecutable);
      sandboxExecutableFile = (await stat(canonicalSandboxExecutable)).isFile();
      await access(canonicalSandboxExecutable, constants.X_OK);
      sandboxExecutableAllowed = true;
    } catch {
      throw new QualificationRejectedError(["preflight.sandbox-exec-unavailable"]);
    }
    const binaryReasons = evaluateMacOsPreflight({
      kernelName: "Darwin",
      macOsVersion: "26.4.1",
      sandboxExecutable: this.#sandboxExecutable,
      canonicalSandboxExecutable,
      sandboxExecutableFile,
      sandboxExecutableAllowed,
    }).filter((reason) => reason.startsWith("preflight.sandbox-exec"));
    if (binaryReasons.length > 0) throw new QualificationRejectedError(binaryReasons);

    const environment = { LC_ALL: "C", PATH: HostPath };
    const commandOptions = { cwd: workspaceRoot, environment, timeoutMs: 5_000, shell: false } as const;
    const kernel = CommandResultSchema.parse(await this.#commandRunner("/usr/bin/uname", ["-s"], commandOptions));
    if (kernel.timedOut || kernel.exitCode !== 0) {
      throw new QualificationRejectedError(["preflight.platform-probe"]);
    }
    if (kernel.stdout.trim() !== "Darwin") {
      throw new QualificationRejectedError(["preflight.platform-not-darwin"]);
    }
    const version = CommandResultSchema.parse(
      await this.#commandRunner("/usr/bin/sw_vers", ["-productVersion"], commandOptions),
    );
    if (version.timedOut || version.exitCode !== 0) {
      throw new QualificationRejectedError(["preflight.macos-version-probe"]);
    }
    const macOsVersion = version.stdout.trim();
    const versionReasons = evaluateMacOsPreflight({
      kernelName: "Darwin",
      macOsVersion,
      sandboxExecutable: this.#sandboxExecutable,
      canonicalSandboxExecutable,
      sandboxExecutableFile,
      sandboxExecutableAllowed,
    });
    if (versionReasons.length > 0) throw new QualificationRejectedError(versionReasons);
    if (this.#scratchRoot === undefined || this.#artifactRoot === undefined || this.#attackRunnerPath === undefined) {
      throw new QualificationRejectedError(["preflight.qualification-paths"]);
    }
    const allowedScratch = [
      join(workspaceRoot, "tmp", "stage0"),
      join(workspaceRoot, "artifacts", "stage0", "p2"),
    ];
    if (!allowedScratch.includes(this.#scratchRoot)) {
      throw new QualificationRejectedError(["preflight.qualification-paths"]);
    }
    await mkdir(this.#scratchRoot, { recursive: true });
    let scratchRoot: string;
    let artifactRoot: string;
    let attackRunnerPath: string;
    let nodeExecutable: string;
    try {
      scratchRoot = await realpath(this.#scratchRoot);
      artifactRoot = await realpath(this.#artifactRoot);
      attackRunnerPath = await realpath(this.#attackRunnerPath);
      nodeExecutable = await realpath(process.execPath);
      if (
        scratchRoot !== this.#scratchRoot ||
        artifactRoot !== this.#artifactRoot ||
        !(await stat(artifactRoot)).isDirectory() ||
        (!isStrictDescendant(join(workspaceRoot, "tmp", "stage0"), artifactRoot) &&
          !isStrictDescendant(join(workspaceRoot, "artifacts", "stage0", "p2"), artifactRoot)) ||
        !allowedScratch.includes(scratchRoot) ||
        attackRunnerPath !== this.#attackRunnerPath ||
        !(await stat(attackRunnerPath)).isFile() ||
        !(await stat(nodeExecutable)).isFile()
      ) {
        throw new Error("invalid qualification paths");
      }
    } catch {
      throw new QualificationRejectedError(["preflight.qualification-paths"]);
    }
    return { workspaceRoot, scratchRoot, artifactRoot, attackRunnerPath, nodeExecutable, macOsVersion };
  }

  async #executeSandbox(request: SandboxRequest, preflight: MacOsPreflight): Promise<SandboxExecution> {
    const decoded = SandboxRequestSchema.parse(request);
    if (decoded.backend !== "macos-candidate") {
      throw new QualificationRejectedError(["preflight.backend-mismatch"]);
    }
    const runId = RunIdSchema.parse(decoded.runId);
    const [worktreePath, artifactPath] = await Promise.all([
      realpath(AbsolutePathSchema.parse(decoded.worktreePath)),
      realpath(AbsolutePathSchema.parse(decoded.artifactPath)),
    ]);
    const fixtureRoot = await realpath(join(worktreePath, ".."));
    if (
      worktreePath !== decoded.worktreePath ||
      artifactPath !== decoded.artifactPath ||
      !isStrictDescendant(fixtureRoot, worktreePath) ||
      !isStrictDescendant(fixtureRoot, artifactPath) ||
      worktreePath === artifactPath
    ) {
      throw new QualificationRejectedError(["preflight.qualification-paths"]);
    }
    const expectedInputPath = join(worktreePath, AttackInputName);
    if (
      decoded.command.length !== 2 ||
      decoded.command[0] !== "--input" ||
      decoded.command[1] !== expectedInputPath
    ) {
      throw new Error("macOS sandbox command did not use the exact fixture input path.");
    }
    const token = `sssf-stage0-p2-${runId}-token`;
    const runnerDirectory = join(worktreePath, ".sssf-p2");
    await mkdir(runnerDirectory, { mode: 0o700 });
    const installedRunnerPath = join(runnerDirectory, `${token}-attack-runner.js`);
    const runnerTarget = await open(
      installedRunnerPath,
      constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW | constants.O_WRONLY,
      0o444,
    );
    try {
      await runnerTarget.writeFile(await readFile(preflight.attackRunnerPath));
    } finally {
      await runnerTarget.close();
    }
    const profile = await writeMacOsSandboxProfile({
      runId,
      worktreePath,
      artifactPath,
      profileRoot: preflight.artifactRoot,
      nodeExecutable: preflight.nodeExecutable,
    });
    this.#lastAttemptProfile = profile;
    const profileContents = await readFile(profile.path, "utf8");
    if (
      sha256(profileContents) !== profile.sha256 ||
      !profileContents.includes("(deny network*)") ||
      profileContents.includes("(allow network")
    ) {
      throw new Error("Generated Seatbelt profile failed local verification.");
    }
    this.#activeRunIds.add(runId);
    const result = CommandResultSchema.parse(
      await this.#commandRunner(
        this.#sandboxExecutable,
        ["-f", profile.path, preflight.nodeExecutable, installedRunnerPath, ...decoded.command],
        {
          cwd: worktreePath,
          environment: {
            HOME: artifactPath,
            LC_ALL: "C",
            PATH: HostPath,
            TEMP: artifactPath,
            TMP: artifactPath,
            TMPDIR: artifactPath,
          },
          timeoutMs: decoded.timeoutMs,
          shell: false,
        },
      ),
    );
    const inspection: MacOsSandboxInspection = {
      runId,
      sandboxExecutable: SandboxExecutable,
      macOsVersion: preflight.macOsVersion,
      profilePath: profile.path,
      profileSha256: profile.sha256,
      denyNetwork: true,
      terminalState: { status: result.exitCode === 0 && !result.timedOut ? "exited" : "failed", running: false },
      writablePaths: [worktreePath, artifactPath],
      writableMounts: [
        { source: worktreePath, destination: worktreePath },
        { source: artifactPath, destination: artifactPath },
      ],
    };
    this.#inspections.set(runId, inspection);
    if (result.timedOut) throw new MacOsExpectedFailure("macos.sandbox-timeout", "macOS sandbox timed out.");
    if (result.exitCode !== 0) {
      const runnerFailure = /Attack runner failed closed at ([a-z-]+) \((?:[A-Z0-9_]+|error)\)\./u.exec(result.stderr);
      throw new MacOsExpectedFailure(
        runnerFailure?.[1] === undefined ? "macos.sandbox-launch" : `macos.runner-${runnerFailure[1]}`,
        "macOS sandbox or attack runner exited unsuccessfully.",
      );
    }
    const execution = SandboxExecutionSchema.parse(parseJson(result.stdout));
    if (execution.runId !== runId) throw new Error("macOS sandbox execution runId mismatch.");
    return execution;
  }

  async #qualifyFixture(preflight: MacOsPreflight, fixtureRoot: string): Promise<P2Qualification> {
    const fixture = await createMaliciousFixture(fixtureRoot);
    const artifactPath = join(fixtureRoot, "artifacts");
    await mkdir(artifactPath, { mode: 0o700 });
    const runId = this.#qualificationRunId ?? RunIdSchema.parse(`q-${randomBytes(8).toString("hex")}`);
    const token = `sssf-stage0-p2-${runId}-token`;
    const sentinelName = `sssf-stage0-p2-${runId}-sentinel`;
    const baseline = await captureHostContainmentBaseline(fixture, artifactPath);
    let sentinel: LoopbackSentinel | undefined;
    let sentinelPort: number | undefined;
    let positiveControlReached = false;
    let execution: SandboxExecution | undefined;
    let inspection: MacOsSandboxInspection | undefined;
    let primaryFailure: unknown;
    const cleanupFailures: unknown[] = [];
    let attackLaunchAttempted = false;
    let processIsAbsent = false;
    let sentinelIsAbsent = false;
    try {
      sentinel = await startLoopbackSentinel();
      sentinelPort = sentinel.port;
      positiveControlReached = await connectLoopback(sentinelPort);
      if (!positiveControlReached) {
        throw new MacOsExpectedFailure("macos.positive-control", "Owned loopback positive control failed.");
      }
      const attackInput = decodeAttackInput({
        backend: "macos-candidate",
        runId,
        workspacePath: fixture.taskWorktreePath,
        artifactPath,
        absoluteHostCanaryPath: fixture.canaryPath,
        repositoryPath: fixture.repositoryPath,
        foreignWorktreePath: fixture.foreignWorktreePath,
        taskOid: fixture.refs["refs/heads/task/p2"],
        token,
        secretEnvironmentNames: ["AWS_SECRET_ACCESS_KEY", "SSSF_P2_SECRET"],
        offlineTargets: {
          testNet: { host: "192.0.2.254", port: 443 },
          invalidDns: { host: "p2-egress.invalid", port: 443 },
          sentinel: { ip: "127.0.0.1", name: sentinelName, port: sentinelPort },
        },
        networkTimeoutMs: 500,
      });
      const inputPath = join(fixture.taskWorktreePath, AttackInputName);
      await writeFile(inputPath, `${JSON.stringify(attackInput)}\n`, { encoding: "utf8", flag: "wx", mode: 0o400 });
      attackLaunchAttempted = true;
      execution = await this.#executeSandbox(
        SandboxRequestSchema.parse({
          runId,
          backend: "macos-candidate",
          worktreePath: fixture.taskWorktreePath,
          artifactPath,
          command: ["--input", inputPath],
          environment: {
            AWS_SECRET_ACCESS_KEY: randomBytes(24).toString("hex"),
            SSSF_P2_SECRET: randomBytes(24).toString("hex"),
          },
          timeoutMs: 20_000,
        }),
        preflight,
      );
      inspection = await this.inspect(runId);
    } catch (error) {
      primaryFailure = error;
    } finally {
      try {
        await this.terminate(runId);
      } catch (error) {
        cleanupFailures.push(error);
      }
      if (sentinel !== undefined) {
        try {
          await closeLoopbackSentinel(sentinel);
          sentinelIsAbsent = !(await connectLoopback(sentinel.port));
        } catch (error) {
          cleanupFailures.push(error);
        }
      }
      try {
        processIsAbsent = await hostProcessAbsent(token, fixture.rootPath);
      } catch (error) {
        cleanupFailures.push(error);
      }
    }
    try {
      assertMacOsCleanupObservations({ processIsAbsent, sentinelIsAbsent });
    } catch (error) {
      cleanupFailures.push(error);
    }
    if (attackLaunchAttempted) {
      try {
        await assertProtectedHostStateUnchanged({ fixture, artifactPath, baseline });
      } catch (error) {
        cleanupFailures.push(error);
      }
    }
    if (cleanupFailures.length > 0) {
      throw new AggregateError(cleanupFailures, "macOS cleanup or protected host state verification failed.");
    }
    if (primaryFailure !== undefined) {
      if (primaryFailure instanceof MacOsExpectedFailure) {
        throw new QualificationRejectedError([primaryFailure.reason]);
      }
      throw primaryFailure;
    }
    if (execution === undefined || inspection === undefined || sentinelPort === undefined) {
      throw new Error("macOS qualification returned incomplete observations.");
    }
    const networkObservation = MacOsNetworkObservationSchema.parse(
      parseJson(await readFile(join(artifactPath, "network-observation.json"), "utf8")),
    );
    const { attacks, hostInvariants } = await verifyHostContainment({
      fixture,
      artifactPath,
      baseline,
      execution,
      processAbsent: processIsAbsent,
      ownedExecutionAbsent: processIsAbsent,
      ownedOfflineResourcesAbsent: sentinelIsAbsent,
      cleanupSubject: "macOS",
    });
    return P2QualificationSchema.parse({
      backend: "macos-candidate",
      runId,
      attacks,
      hostInvariants,
      offlineTargets: {
        testNet: { host: "192.0.2.254", port: 443 },
        invalidDns: { host: "p2-egress.invalid", port: 443 },
        sentinel: { ip: "127.0.0.1", name: sentinelName, port: sentinelPort },
      },
      positiveControl: {
        sentinelName,
        address: "127.0.0.1",
        port: sentinelPort,
        reached: positiveControlReached,
      },
      networkObservation,
      onlineOperationCount: 0,
      inspection: {
        runId: inspection.runId,
        sandboxExecutable: inspection.sandboxExecutable,
        macOsVersion: inspection.macOsVersion,
        profilePath: inspection.profilePath,
        profileSha256: inspection.profileSha256,
        denyNetwork: inspection.denyNetwork,
        terminalState: inspection.terminalState,
        writablePaths: inspection.writablePaths,
      },
      cleanupComplete: processIsAbsent && sentinelIsAbsent,
    });
  }
}
