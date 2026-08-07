import { spawn } from "node:child_process";
import { mkdtemp, realpath, rm, stat } from "node:fs/promises";
import { isAbsolute, join, normalize } from "node:path";
import { z } from "zod";

const AbsolutePathSchema = z.string().refine((value) => isAbsolute(value) && normalize(value) === value);
const DigestSchema = z.string().regex(/^sha256:[a-f0-9]{64}$/u);
const DockerHostSchema = z.string().refine((value) => value.startsWith("unix://") && isAbsolute(value.slice(7)));
const RunIdSchema = z.string().regex(/^[a-z0-9](?:[a-z0-9-]{0,46}[a-z0-9])?$/u);
const ExecuteSchema = z
  .object({
    runId: RunIdSchema,
    command: z.array(z.string()).min(1),
    timeoutMs: z.number().int().positive().max(3_600_000),
  })
  .strict();
const InspectionSchema = z
  .array(
    z.object({
      HostConfig: z.object({
        NetworkMode: z.literal("none"),
        ReadonlyRootfs: z.literal(true),
        Privileged: z.literal(false),
      }),
    }),
  )
  .length(1);

export interface DockerCommandResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
}

export interface DockerCommandOptions {
  readonly cwd: string;
  readonly environment: Readonly<Record<string, string>>;
  readonly timeoutMs: number;
}

export type DockerCommandRunner = (
  command: string,
  args: readonly string[],
  options: DockerCommandOptions,
) => Promise<DockerCommandResult>;

export interface DockerStrictExecutorOptions {
  readonly worktree: string;
  readonly artifacts: string;
  readonly tempRoot: string;
  readonly dockerExecutable: string;
  readonly dockerHost: string;
  readonly imageDigest: string;
  readonly runner?: DockerCommandRunner;
}

export interface DockerExecutionResult {
  readonly runId: string;
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number;
}

export class DockerStrictExecutor {
  readonly #options: DockerStrictExecutorOptions;
  readonly #runner: DockerCommandRunner;

  constructor(options: DockerStrictExecutorOptions) {
    this.#options = {
      ...options,
      dockerExecutable: AbsolutePathSchema.parse(options.dockerExecutable),
      dockerHost: DockerHostSchema.parse(options.dockerHost),
      imageDigest: DigestSchema.parse(options.imageDigest),
    };
    this.#runner = options.runner ?? runDockerCommand;
  }

  async execute(input: unknown): Promise<DockerExecutionResult> {
    const request = ExecuteSchema.parse(input);
    const [worktree, artifacts, tempRoot] = await Promise.all([
      requireDirectory(this.#options.worktree),
      requireDirectory(this.#options.artifacts),
      requireDirectory(this.#options.tempRoot),
    ]);
    const dockerConfig = await mkdtemp(join(tempRoot, "docker-config-"));
    const environment = {
      DOCKER_CONFIG: dockerConfig,
      DOCKER_HOST: this.#options.dockerHost,
      PATH: "/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin",
    };
    const name = `sssf-product-pi-${request.runId}`;
    try {
      const qualified = await this.#run(
        ["image", "inspect", "--format", "{{.Id}}", this.#options.imageDigest],
        tempRoot,
        environment,
        10_000,
      );
      if (qualified.exitCode !== 0 || qualified.stdout.trim() !== this.#options.imageDigest) {
        throw new Error("Docker image qualification failed closed.");
      }
      let runResult: DockerCommandResult | undefined;
      try {
        runResult = await this.#run(
          [
            "run",
            "--pull",
            "never",
            "--name",
            name,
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
            `type=bind,src=${worktree},dst=/workspace,readonly=false`,
            "--mount",
            `type=bind,src=${artifacts},dst=/artifacts,readonly=false`,
            "--workdir",
            "/workspace",
            "--entrypoint",
            request.command[0] ?? "",
            this.#options.imageDigest,
            ...request.command.slice(1),
          ],
          tempRoot,
          environment,
          request.timeoutMs,
        );
        const inspected = await this.#run(["inspect", name], tempRoot, environment, 10_000);
        if (inspected.exitCode !== 0) throw new Error(`Docker boundary inspection failed: ${inspected.stderr}`);
        InspectionSchema.parse(JSON.parse(inspected.stdout) as unknown);
        if (runResult.timedOut) throw new Error("Docker execution timed out.");
        if (runResult.exitCode !== 0) throw new Error(`Docker execution failed: ${runResult.stderr}`);
        return { runId: request.runId, stdout: runResult.stdout, stderr: runResult.stderr, exitCode: runResult.exitCode };
      } finally {
        await this.#run(["rm", "-f", name], tempRoot, environment, 10_000);
      }
    } finally {
      await rm(dockerConfig, { recursive: true, force: true });
    }
  }

  async #run(
    args: readonly string[],
    cwd: string,
    environment: Readonly<Record<string, string>>,
    timeoutMs: number,
  ): Promise<DockerCommandResult> {
    return await this.#runner(this.#options.dockerExecutable, args, { cwd, environment, timeoutMs });
  }
}

async function requireDirectory(path: string): Promise<string> {
  const decoded = AbsolutePathSchema.parse(path);
  const canonical = await realpath(decoded);
  if (canonical !== decoded || !(await stat(canonical)).isDirectory()) throw new Error(`Expected canonical directory: ${decoded}`);
  return canonical;
}

async function runDockerCommand(
  command: string,
  args: readonly string[],
  options: DockerCommandOptions,
): Promise<DockerCommandResult> {
  return await new Promise((resolve, reject) => {
    const child = spawn(command, [...args], {
      cwd: options.cwd,
      env: options.environment,
      shell: false,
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
      resolve({ exitCode: code ?? (signal === null ? 1 : 128), stdout, stderr, timedOut });
    });
  });
}
