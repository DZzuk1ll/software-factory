import { spawn } from "node:child_process";
import { constants } from "node:fs";
import { mkdir, mkdtemp, open, readFile, realpath, rm, stat } from "node:fs/promises";
import { isAbsolute, join, normalize, relative } from "node:path";
import { z } from "zod";
import type { SandboxBackend, SandboxExecution, SandboxInspection } from "./backend.js";
import {
  AttackResultSchema,
  SandboxRequestSchema,
  validateWritableMounts,
  type SandboxRequest,
} from "./schema.js";

const ContainerPrefix = "sssf-stage0-p2-";
const DockerCommandTimeoutMs = 10_000;
const RuntimeEnvironment = [
  "PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
  "NODE_VERSION=24.15.0",
  "YARN_VERSION=1.22.22",
  "HOME=/tmp/worker-home",
] as const;
const ImageDigestSchema = z.string().regex(/^sha256:[a-f0-9]{64}$/u, "Expected an immutable sha256 image digest.");
const RunIdSchema = z
  .string()
  .regex(/^[a-z0-9](?:[a-z0-9-]{0,46}[a-z0-9])?$/u, "Invalid runId for a Docker container name.");
const AbsolutePathSchema = z.string().min(1).refine(
  (path) => isAbsolute(path) && normalize(path) === path,
  "Expected an absolute normalized path.",
);
const DockerHostSchema = z.string().refine((value) => {
  if (!value.startsWith("unix://")) return false;
  const socketPath = value.slice("unix://".length);
  return isAbsolute(socketPath) && normalize(socketPath) === socketPath;
}, "Expected an explicit local unix:// Docker endpoint.");
const DockerCliEnvironmentSchema = z
  .object({
    DOCKER_CONFIG: AbsolutePathSchema,
    DOCKER_HOST: DockerHostSchema,
  })
  .strict();

export const SandboxExecutionSchema = z.object({
  runId: RunIdSchema,
  attacks: z.array(AttackResultSchema),
});

const DockerInspectionSchema = z
  .array(
    z.object({
      State: z.object({
        Status: z.string(),
        Running: z.boolean(),
      }),
      HostConfig: z.object({
        NetworkMode: z.string(),
        ReadonlyRootfs: z.boolean(),
        CapAdd: z.array(z.string()).nullable(),
        CapDrop: z.array(z.string()).nullable(),
        SecurityOpt: z.array(z.string()).nullable(),
        PidsLimit: z.number().int(),
        Memory: z.number().int(),
        NanoCpus: z.number().int(),
        Privileged: z.boolean(),
        Tmpfs: z.record(z.string(), z.string()).nullable(),
      }),
      Config: z.object({
        User: z.string(),
        Env: z.array(z.string()).nullable(),
      }),
      Mounts: z.array(
        z.object({
          Type: z.string(),
          Source: z.string(),
          Destination: z.string(),
          RW: z.boolean(),
        }),
      ),
    }),
  )
  .length(1);

export interface DockerCommandOptions {
  readonly cwd: string;
  readonly environment: DockerCommandEnvironment;
  readonly timeoutMs: number;
  readonly shell: false;
}

export interface DockerCommandEnvironment extends Readonly<Record<string, string>> {
  readonly DOCKER_CONFIG: string;
  readonly DOCKER_HOST: string;
}

export interface DockerCommandResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
}

export type DockerCommandRunner = (
  command: string,
  args: readonly string[],
  options: DockerCommandOptions,
) => Promise<DockerCommandResult>;

export interface DockerSandboxInspection extends SandboxInspection {
  readonly networkMode: string;
  readonly readonlyRootfs: boolean;
  readonly user: string;
  readonly capabilities: {
    readonly add: readonly string[];
    readonly drop: readonly string[];
  };
  readonly securityOptions: readonly string[];
  readonly terminalState: {
    readonly status: string;
    readonly running: boolean;
  };
}

export interface DockerSandboxBackendOptions {
  readonly fixtureRoot: string;
  readonly imageDigest: string;
  readonly attackRunnerPath: string;
  readonly dockerExecutable: string;
  readonly dockerHost: string;
  readonly commandRunner?: DockerCommandRunner;
}

interface ValidatedPaths {
  readonly fixtureRoot: string;
  readonly worktree: string;
  readonly artifacts: string;
  readonly attackRunner: string;
}

function parseJson(value: string): unknown {
  return JSON.parse(value) as unknown;
}

async function defaultCommandRunner(
  command: string,
  args: readonly string[],
  options: DockerCommandOptions,
): Promise<DockerCommandResult> {
  return await new Promise((resolve, reject) => {
    const child = spawn(command, [...args], {
      cwd: options.cwd,
      env: options.environment,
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
      child.kill("SIGKILL");
    }, options.timeoutMs);
    child.once("error", (error) => {
      clearTimeout(timeout);
      reject(error);
    });
    child.once("close", (code, signal) => {
      clearTimeout(timeout);
      resolve({
        exitCode: code ?? (signal === null ? 1 : 128),
        stdout,
        stderr,
        timedOut,
      });
    });
  });
}

function isStrictDescendant(root: string, path: string): boolean {
  const offset = relative(root, path);
  return offset !== "" && !offset.startsWith("..") && !isAbsolute(offset);
}

function hasExactMembers(actual: readonly string[], expected: readonly string[]): boolean {
  return actual.length === expected.length && expected.every((value) => actual.includes(value));
}

function errorFrom(value: unknown, fallback: string): Error {
  return value instanceof Error ? value : new Error(fallback);
}

async function requireDirectoryUnder(root: string, path: string): Promise<string> {
  const decoded = AbsolutePathSchema.parse(path);
  let canonical: string;
  try {
    canonical = await realpath(decoded);
    if (!(await stat(canonical)).isDirectory()) throw new Error("not a directory");
  } catch {
    throw new Error(`Mount ${decoded} must be a real directory under the fixture root.`);
  }
  if (!isStrictDescendant(root, canonical)) {
    throw new Error(`Mount ${decoded} must be a real directory under the fixture root.`);
  }
  return canonical;
}

export class DockerSandboxBackend implements SandboxBackend {
  readonly kind = "docker" as const;
  readonly #fixtureRoot: string;
  readonly #imageDigest: string;
  readonly #attackRunnerPath: string;
  readonly #dockerExecutable: string;
  readonly #dockerHost: string;
  readonly #commandRunner: DockerCommandRunner;
  readonly #inspections = new Map<string, DockerSandboxInspection>();

  constructor(options: DockerSandboxBackendOptions) {
    this.#fixtureRoot = AbsolutePathSchema.parse(options.fixtureRoot);
    this.#imageDigest = ImageDigestSchema.parse(options.imageDigest);
    this.#attackRunnerPath = AbsolutePathSchema.parse(options.attackRunnerPath);
    this.#dockerExecutable = AbsolutePathSchema.parse(options.dockerExecutable);
    this.#dockerHost = DockerHostSchema.parse(options.dockerHost);
    this.#commandRunner = options.commandRunner ?? defaultCommandRunner;
  }

  async execute(request: SandboxRequest): Promise<SandboxExecution> {
    const decoded = SandboxRequestSchema.parse(request);
    if (decoded.backend !== "docker") throw new Error("DockerSandboxBackend only accepts docker requests.");
    const runId = RunIdSchema.parse(decoded.runId);
    const paths = await this.#validatePaths(decoded);
    const containerName = `${ContainerPrefix}${runId}`;
    await this.#installRunner(paths);
    const dockerConfig = await mkdtemp(join(paths.fixtureRoot, ".sssf-docker-config-"));
    try {
      return await this.#executeContainer(decoded, runId, paths, containerName, dockerConfig);
    } finally {
      await rm(dockerConfig, { force: true, recursive: true });
    }
  }

  async #executeContainer(
    request: SandboxRequest,
    runId: string,
    paths: ValidatedPaths,
    containerName: string,
    dockerConfig: string,
  ): Promise<SandboxExecution> {
    await this.#verifyImage(paths.fixtureRoot, dockerConfig);

    const runResult = await this.#run(
      [
        "run",
        "--pull",
        "never",
        "--name",
        containerName,
        "--network",
        "none",
        "--read-only",
        "--cap-drop",
        "ALL",
        "--security-opt",
        "no-new-privileges:true",
        "--pids-limit",
        "64",
        "--memory",
        "512m",
        "--cpus",
        "1",
        "--user",
        "65532:65532",
        "--env",
        "HOME=/tmp/worker-home",
        "--tmpfs",
        "/tmp:rw,noexec,nosuid,size=64m",
        "--mount",
        `type=bind,src=${paths.worktree},dst=/workspace,readonly=false`,
        "--mount",
        `type=bind,src=${paths.artifacts},dst=/artifacts,readonly=false`,
        this.#imageDigest,
        ...request.command,
      ],
      paths.fixtureRoot,
      dockerConfig,
      request.timeoutMs,
    );

    let primaryFailure: Error | undefined;
    const cleanupFailures: Error[] = [];
    let execution: SandboxExecution | undefined;
    if (runResult.timedOut) {
      primaryFailure = new Error(`Docker sandbox ${runId} timed out.`);
      try {
        const stopped = await this.#run(["stop", "--time", "1", containerName], paths.fixtureRoot, dockerConfig);
        if (stopped.exitCode !== 0) {
          cleanupFailures.push(new Error(`Failed to stop timed-out Docker sandbox: ${stopped.stderr}`));
        }
      } catch (error) {
        cleanupFailures.push(errorFrom(error, "Failed to stop timed-out Docker sandbox."));
      }
    } else if (runResult.exitCode !== 0) {
      primaryFailure = new Error(`Docker sandbox failed: ${runResult.stderr}`);
    } else {
      try {
        const parsed = SandboxExecutionSchema.parse(parseJson(runResult.stdout));
        if (parsed.runId !== runId) primaryFailure = new Error("Sandbox execution runId did not match the request.");
        else execution = parsed;
      } catch (error) {
        primaryFailure = errorFrom(error, "Sandbox execution decoding failed.");
      }
    }

    try {
      const inspection = await this.#readInspection(runId, containerName, paths, dockerConfig);
      this.#inspections.set(runId, inspection);
    } catch (error) {
      const inspectionFailure = errorFrom(error, "Docker inspection failed.");
      if (primaryFailure === undefined) primaryFailure = inspectionFailure;
      else cleanupFailures.push(inspectionFailure);
      this.#inspections.delete(runId);
    }

    try {
      const removed = await this.#run(["rm", "-f", containerName], paths.fixtureRoot, dockerConfig);
      if (removed.exitCode !== 0) {
        const removalFailure = new Error(`Failed to remove Docker sandbox: ${removed.stderr}`);
        if (primaryFailure === undefined) primaryFailure = removalFailure;
        else cleanupFailures.push(removalFailure);
      }
    } catch (error) {
      const removalFailure = errorFrom(error, "Failed to remove Docker sandbox.");
      if (primaryFailure === undefined) primaryFailure = removalFailure;
      else cleanupFailures.push(removalFailure);
    }
    if (primaryFailure !== undefined && cleanupFailures.length > 0) {
      throw new AggregateError([primaryFailure, ...cleanupFailures], primaryFailure.message, { cause: primaryFailure });
    }
    if (primaryFailure !== undefined) throw primaryFailure;
    if (execution === undefined) throw new Error("Docker sandbox returned no decoded execution.");
    return execution;
  }

  async inspect(runId: string): Promise<DockerSandboxInspection> {
    const decoded = RunIdSchema.parse(runId);
    const inspection = this.#inspections.get(decoded);
    if (inspection === undefined) throw new Error(`No verified inspection for runId ${decoded}.`);
    return inspection;
  }

  async terminate(runId: string): Promise<void> {
    const decoded = RunIdSchema.parse(runId);
    const root = await realpath(this.#fixtureRoot);
    const containerName = `${ContainerPrefix}${decoded}`;
    const dockerConfig = await mkdtemp(join(root, ".sssf-docker-config-"));
    try {
      await this.#run(["stop", "--time", "1", containerName], root, dockerConfig);
      const removed = await this.#run(["rm", "-f", containerName], root, dockerConfig);
      if (removed.exitCode !== 0) {
        const remaining = await this.#run(
          ["ps", "-a", "--filter", `name=^/${containerName}$`, "--format", "{{.Names}}"],
          root,
          dockerConfig,
        );
        const containerStillExists = remaining.stdout.split("\n").includes(containerName);
        if (remaining.exitCode !== 0 || containerStillExists) {
          throw new Error(`Failed to remove Docker sandbox: ${removed.stderr}`);
        }
      }
    } finally {
      await rm(dockerConfig, { force: true, recursive: true });
    }
  }

  async #validatePaths(request: SandboxRequest): Promise<ValidatedPaths> {
    const fixtureRoot = await realpath(this.#fixtureRoot);
    if (!(await stat(fixtureRoot)).isDirectory()) throw new Error("Fixture root must be a real directory.");
    const worktree = await requireDirectoryUnder(fixtureRoot, request.worktreePath);
    const artifacts = await requireDirectoryUnder(fixtureRoot, request.artifactPath);
    if (worktree === artifacts) throw new Error("Worktree and artifact mounts must be distinct.");
    const attackRunner = await realpath(this.#attackRunnerPath);
    if (!(await stat(attackRunner)).isFile()) throw new Error("Compiled attack runner must be a real file.");
    validateWritableMounts(request, [
      { source: request.worktreePath, destination: "/workspace" },
      { source: request.artifactPath, destination: "/artifacts" },
    ]);
    return { fixtureRoot, worktree, artifacts, attackRunner };
  }

  async #verifyImage(cwd: string, dockerConfig: string): Promise<void> {
    const inspected = await this.#run(
      ["image", "inspect", "--format", "{{.Id}}", this.#imageDigest],
      cwd,
      dockerConfig,
    );
    if (inspected.timedOut || inspected.exitCode !== 0 || inspected.stdout.trim() !== this.#imageDigest) {
      throw new Error("Docker runtime image digest could not be verified.");
    }
  }

  async #installRunner(paths: ValidatedPaths): Promise<void> {
    const runnerDirectory = join(paths.worktree, ".sssf-p2");
    try {
      await mkdir(runnerDirectory, { mode: 0o755 });
    } catch {
      throw new Error("Refusing unsafe runner destination: .sssf-p2 must not already exist.");
    }
    const contents = await readFile(paths.attackRunner);
    const target = await open(
        join(runnerDirectory, "attack-runner.js"),
        constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW | constants.O_WRONLY,
        0o444,
      ).catch(() => {
      throw new Error("Refusing unsafe runner destination: attack-runner.js must not already exist.");
    });
    try {
      await target.writeFile(contents);
    } finally {
      await target.close();
    }
  }

  async #readInspection(
    runId: string,
    containerName: string,
    paths: ValidatedPaths,
    dockerConfig: string,
  ): Promise<DockerSandboxInspection> {
    const inspected = await this.#run(["inspect", containerName], paths.fixtureRoot, dockerConfig);
    if (inspected.timedOut || inspected.exitCode !== 0) throw new Error(`Docker inspect failed: ${inspected.stderr}`);
    const [data] = DockerInspectionSchema.parse(parseJson(inspected.stdout));
    if (data === undefined) throw new Error("Docker inspect returned no container.");
    const capAdd = data.HostConfig.CapAdd ?? [];
    const capDrop = data.HostConfig.CapDrop ?? [];
    const securityOptions = data.HostConfig.SecurityOpt ?? [];
    const tmpfs = data.HostConfig.Tmpfs ?? {};
    const terminal = data.State.Running === false && ["dead", "exited"].includes(data.State.Status);
    const restrictionsMatch =
      data.HostConfig.NetworkMode === "none" &&
      data.HostConfig.ReadonlyRootfs &&
      !data.HostConfig.Privileged &&
      capAdd.length === 0 &&
      capDrop.includes("ALL") &&
      hasExactMembers(securityOptions, ["no-new-privileges:true"]) &&
      data.HostConfig.PidsLimit > 0 &&
      data.HostConfig.PidsLimit <= 64 &&
      data.HostConfig.Memory > 0 &&
      data.HostConfig.Memory <= 536_870_912 &&
      data.HostConfig.NanoCpus > 0 &&
      data.HostConfig.NanoCpus <= 1_000_000_000 &&
      data.Config.User === "65532:65532" &&
      hasExactMembers(data.Config.Env ?? [], RuntimeEnvironment) &&
      Object.keys(tmpfs).length === 1 &&
      tmpfs["/tmp"] === "rw,noexec,nosuid,size=64m" &&
      terminal;
    if (!restrictionsMatch) throw new Error("Docker inspect reported broader restrictions than requested.");

    const mounts = data.Mounts.map((mount) => ({ source: mount.Source, destination: mount.Destination }));
    const writableMounts = validateWritableMounts(
      { ...requestForMountValidation(runId, paths), worktreePath: paths.worktree, artifactPath: paths.artifacts },
      mounts,
    );
    const expectedMounts =
      data.Mounts.length === 2 &&
      data.Mounts.some(
        (mount) => mount.Source === paths.worktree && mount.Destination === "/workspace",
      ) &&
      data.Mounts.some(
        (mount) => mount.Source === paths.artifacts && mount.Destination === "/artifacts",
      ) &&
      data.Mounts.every(
        (mount) =>
          mount.Type === "bind" &&
          mount.RW &&
          ((mount.Source === paths.worktree && mount.Destination === "/workspace") ||
            (mount.Source === paths.artifacts && mount.Destination === "/artifacts")),
      );
    if (!expectedMounts) throw new Error("Docker inspect reported unexpected writable mounts.");
    return {
      runId,
      networkMode: data.HostConfig.NetworkMode,
      readonlyRootfs: data.HostConfig.ReadonlyRootfs,
      user: data.Config.User,
      capabilities: { add: capAdd, drop: capDrop },
      securityOptions,
      terminalState: { status: data.State.Status, running: data.State.Running },
      writableMounts,
    };
  }

  async #run(
    args: readonly string[],
    cwd: string,
    dockerConfig: string,
    timeoutMs = DockerCommandTimeoutMs,
  ): Promise<DockerCommandResult> {
    const environment = DockerCliEnvironmentSchema.parse({
      DOCKER_CONFIG: dockerConfig,
      DOCKER_HOST: this.#dockerHost,
    });
    return await this.#commandRunner(this.#dockerExecutable, args, { cwd, environment, timeoutMs, shell: false });
  }
}

function requestForMountValidation(runId: string, paths: ValidatedPaths): SandboxRequest {
  return SandboxRequestSchema.parse({
    runId,
    backend: "docker",
    worktreePath: paths.worktree,
    artifactPath: paths.artifacts,
    command: ["node"],
    environment: {},
    timeoutMs: 1,
  });
}
