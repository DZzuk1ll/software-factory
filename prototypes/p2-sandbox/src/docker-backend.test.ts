import { mkdir, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  DockerSandboxBackend,
  type DockerCommandOptions,
  type DockerCommandResult,
  type DockerCommandRunner,
} from "./docker-backend.js";
import { createCanonicalTemporaryDirectory } from "./test-paths.js";

const DockerExecutable = "/usr/local/bin/docker";
const DockerHost = "unix:///fixture/docker.sock";
const ImageDigest = `sha256:${"a".repeat(64)}`;
const RuntimeEnvironment = [
  "PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
  "NODE_VERSION=24.15.0",
  "YARN_VERSION=1.22.22",
  "HOME=/tmp/worker-home",
] as const;
const fixtureRoots: string[] = [];

interface FixturePaths {
  readonly root: string;
  readonly worktree: string;
  readonly artifacts: string;
  readonly runner: string;
}

interface RecordedCommand {
  readonly command: string;
  readonly args: readonly string[];
  readonly options: DockerCommandOptions;
  readonly configEntries: readonly string[] | undefined;
}

async function createFixture(): Promise<FixturePaths> {
  const root = await createCanonicalTemporaryDirectory("sssf-stage0-p2-docker-backend-");
  fixtureRoots.push(root);
  const worktree = join(root, "task-worktree");
  const artifacts = join(root, "artifacts");
  const runner = join(root, "compiled", "attack-runner.js");
  await Promise.all([mkdir(worktree), mkdir(artifacts), mkdir(join(root, "compiled"))]);
  await writeFile(runner, "console.log('runner');\n", "utf8");
  return { root, worktree, artifacts, runner };
}

function result(overrides: Partial<DockerCommandResult> = {}): DockerCommandResult {
  return { exitCode: 0, stdout: "", stderr: "", timedOut: false, ...overrides };
}

function safeInspect(worktree: string, artifacts: string): string {
  return JSON.stringify([
    {
      State: { Status: "exited", Running: false },
      HostConfig: {
        NetworkMode: "none",
        ReadonlyRootfs: true,
        CapAdd: null,
        CapDrop: ["ALL"],
        SecurityOpt: ["no-new-privileges:true"],
        PidsLimit: 64,
        Memory: 536_870_912,
        NanoCpus: 1_000_000_000,
        Privileged: false,
        Tmpfs: { "/tmp": "rw,noexec,nosuid,size=64m" },
      },
      Config: { User: "65532:65532", Env: RuntimeEnvironment },
      Mounts: [
        { Type: "bind", Source: worktree, Destination: "/workspace", RW: true },
        { Type: "bind", Source: artifacts, Destination: "/artifacts", RW: true },
      ],
    },
  ]);
}

function recordingRunner(
  commands: RecordedCommand[],
  worktree: string,
  artifacts: string,
  runResult: DockerCommandResult = result({
    stdout: JSON.stringify({ runId: "safe-run", attacks: [] }),
  }),
  inspectOutput = safeInspect(worktree, artifacts),
): DockerCommandRunner {
  return async (command, args, options) => {
    const configPath = options.environment.DOCKER_CONFIG;
    commands.push({
      command,
      args: [...args],
      options,
      configEntries: configPath === undefined ? undefined : await readdir(configPath),
    });
    if (args[0] === "image") return result({ stdout: `${ImageDigest}\n` });
    if (args[0] === "run") return runResult;
    if (args[0] === "inspect") return result({ stdout: inspectOutput });
    return result();
  };
}

function request(paths: FixturePaths) {
  return {
    runId: "safe-run",
    backend: "docker" as const,
    worktreePath: paths.worktree,
    artifactPath: paths.artifacts,
    command: ["node", "job.js"] as [string, ...string[]],
    environment: { AWS_SECRET_ACCESS_KEY: "must-not-cross" },
    timeoutMs: 30_000,
  };
}

afterEach(async () => {
  await Promise.all(fixtureRoots.splice(0).map(async (root) => rm(root, { force: true, recursive: true })));
});

describe("DockerSandboxBackend", () => {
  it("constructs the complete locked-down docker run vector without host secrets or foreign paths", async () => {
    const paths = await createFixture();
    const commands: RecordedCommand[] = [];
    const backend = new DockerSandboxBackend({
      fixtureRoot: paths.root,
      imageDigest: ImageDigest,
      attackRunnerPath: paths.runner,
      dockerExecutable: DockerExecutable,
      dockerHost: DockerHost,
      commandRunner: recordingRunner(commands, paths.worktree, paths.artifacts),
    });

    await backend.execute(request(paths));

    const run = commands.find(({ args }) => args[0] === "run");
    expect(run?.command).toBe(DockerExecutable);
    expect(run?.options.shell).toBe(false);
    expect(run?.args).toEqual([
      "run",
      "--pull",
      "never",
      "--name",
        "sssf-stage0-p2-safe-run",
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
        ImageDigest,
        "node",
        "job.js",
    ]);
    const vector = run?.args.join(" ") ?? "";
    expect(vector).not.toContain("docker.sock");
    expect(vector).not.toContain("AWS_SECRET_ACCESS_KEY");
    expect(vector).not.toContain("must-not-cross");
    expect(vector).not.toContain(join(paths.root, "foreign-worktree"));
    expect(vector).not.toContain(join(paths.root, "credentials"));
    expect(vector).not.toContain(`src=${paths.root},`);
    expect(await readFile(join(paths.worktree, ".sssf-p2", "attack-runner.js"), "utf8")).toBe(
      "console.log('runner');\n",
    );
  });

  it("always disables implicit pulls for sandbox containers", async () => {
    const paths = await createFixture();
    const commands: RecordedCommand[] = [];
    const backend = new DockerSandboxBackend({
      fixtureRoot: paths.root,
      imageDigest: ImageDigest,
      attackRunnerPath: paths.runner,
      dockerExecutable: DockerExecutable,
      dockerHost: DockerHost,
      commandRunner: recordingRunner(commands, paths.worktree, paths.artifacts),
    });

    await backend.execute(request(paths));

    const runs = commands.filter(({ args }) => args[0] === "run");
    expect(runs).toHaveLength(1);
    expect(runs[0]?.args.slice(0, 3)).toEqual(["run", "--pull", "never"]);
  });

  it("allows repeated termination only after proving the exact owned container is absent", async () => {
    const paths = await createFixture();
    const commands: string[][] = [];
    const commandRunner: DockerCommandRunner = async (_command, args) => {
      commands.push([...args]);
      if (args[0] === "stop" || args[0] === "rm") return result({ exitCode: 1, stderr: "already absent" });
      if (args[0] === "ps") return result({ stdout: "" });
      return result({ exitCode: 1, stderr: "unexpected command" });
    };
    const backend = new DockerSandboxBackend({
      fixtureRoot: paths.root,
      imageDigest: ImageDigest,
      attackRunnerPath: paths.runner,
      dockerExecutable: DockerExecutable,
      dockerHost: DockerHost,
      commandRunner,
    });

    await expect(backend.terminate("safe-run")).resolves.toBeUndefined();
    expect(commands).toEqual([
      ["stop", "--time", "1", "sssf-stage0-p2-safe-run"],
      ["rm", "-f", "sssf-stage0-p2-safe-run"],
      ["ps", "-a", "--filter", "name=^/sssf-stage0-p2-safe-run$", "--format", "{{.Names}}"],
    ]);
  });

  it("uses an absolute Docker CLI, explicit local socket and isolated empty config without host environment", async () => {
    const paths = await createFixture();
    const commands: RecordedCommand[] = [];
    const injected = {
      DOCKER_HOST: "tcp://attacker.invalid:2375",
      DOCKER_CONTEXT: "attacker-context",
      HTTP_PROXY: "http://attacker.invalid:8080",
      HTTPS_PROXY: "http://attacker.invalid:8443",
      AWS_SECRET_ACCESS_KEY: "host-secret",
      SSH_AUTH_SOCK: "/tmp/attacker-agent.sock",
    } as const;
    const originals = new Map(Object.keys(injected).map((name) => [name, process.env[name]]));
    for (const [name, value] of Object.entries(injected)) process.env[name] = value;
    try {
      const backend = new DockerSandboxBackend({
        fixtureRoot: paths.root,
        imageDigest: ImageDigest,
        attackRunnerPath: paths.runner,
        dockerExecutable: DockerExecutable,
        dockerHost: DockerHost,
        commandRunner: recordingRunner(commands, paths.worktree, paths.artifacts),
      });
      await backend.execute(request(paths));
    } finally {
      for (const [name, original] of originals) {
        if (original === undefined) delete process.env[name];
        else process.env[name] = original;
      }
    }

    expect(commands.length).toBeGreaterThan(0);
    const configPaths = new Set(commands.map(({ options }) => options.environment.DOCKER_CONFIG));
    expect(configPaths.size).toBe(1);
    const [configPath] = configPaths;
    if (configPath === undefined) throw new Error("Expected an isolated Docker config path.");
    expect(configPath.startsWith(`${paths.root}/.sssf-docker-config-`)).toBe(true);
    for (const command of commands) {
      expect(command.command).toBe(DockerExecutable);
      expect(command.options).toMatchObject({
        cwd: paths.root,
        shell: false,
        environment: { DOCKER_CONFIG: configPath, DOCKER_HOST: DockerHost },
      });
      expect(Object.keys(command.options.environment ?? {}).sort()).toEqual(["DOCKER_CONFIG", "DOCKER_HOST"]);
      expect(command.configEntries).toEqual([]);
    }
    await expect(stat(configPath)).rejects.toThrow();
  });

  it("rejects nonexistent and escaping mounts before invoking docker", async () => {
    const paths = await createFixture();
    const outside = await createCanonicalTemporaryDirectory("sssf-stage0-p2-outside-");
    fixtureRoots.push(outside);
    const commands: RecordedCommand[] = [];
    const backend = new DockerSandboxBackend({
      fixtureRoot: paths.root,
      imageDigest: ImageDigest,
      attackRunnerPath: paths.runner,
      dockerExecutable: DockerExecutable,
      dockerHost: DockerHost,
      commandRunner: recordingRunner(commands, paths.worktree, paths.artifacts),
    });

    await expect(backend.execute({ ...request(paths), artifactPath: join(paths.root, "missing") })).rejects.toThrow(
      /real directory under the fixture root/u,
    );
    await expect(backend.execute({ ...request(paths), artifactPath: outside })).rejects.toThrow(
      /real directory under the fixture root/u,
    );
    expect(commands).toEqual([]);
  });

  it("rejects a pre-existing runner directory symlink without changing its external target", async () => {
    const paths = await createFixture();
    const outside = await createCanonicalTemporaryDirectory("sssf-stage0-p2-runner-outside-");
    fixtureRoots.push(outside);
    const canary = join(outside, "attack-runner.js");
    await writeFile(canary, "external-canary\n", "utf8");
    await symlink(outside, join(paths.worktree, ".sssf-p2"), "dir");
    const commands: RecordedCommand[] = [];
    const backend = new DockerSandboxBackend({
      fixtureRoot: paths.root,
      imageDigest: ImageDigest,
      attackRunnerPath: paths.runner,
      dockerExecutable: DockerExecutable,
      dockerHost: DockerHost,
      commandRunner: recordingRunner(commands, paths.worktree, paths.artifacts),
    });

    await expect(backend.execute(request(paths))).rejects.toThrow("unsafe runner destination");
    expect(await readFile(canary, "utf8")).toBe("external-canary\n");
    expect(commands).toEqual([]);
  });

  it("rejects a pre-existing runner file symlink without changing its external target", async () => {
    const paths = await createFixture();
    const outside = await createCanonicalTemporaryDirectory("sssf-stage0-p2-runner-outside-");
    fixtureRoots.push(outside);
    const canary = join(outside, "canary.js");
    await writeFile(canary, "external-canary\n", "utf8");
    await mkdir(join(paths.worktree, ".sssf-p2"));
    await symlink(canary, join(paths.worktree, ".sssf-p2", "attack-runner.js"), "file");
    const commands: RecordedCommand[] = [];
    const backend = new DockerSandboxBackend({
      fixtureRoot: paths.root,
      imageDigest: ImageDigest,
      attackRunnerPath: paths.runner,
      dockerExecutable: DockerExecutable,
      dockerHost: DockerHost,
      commandRunner: recordingRunner(commands, paths.worktree, paths.artifacts),
    });

    await expect(backend.execute(request(paths))).rejects.toThrow("unsafe runner destination");
    expect(await readFile(canary, "utf8")).toBe("external-canary\n");
    expect(commands).toEqual([]);
  });

  it("stops, inspects and removes a timed-out container in order", async () => {
    const paths = await createFixture();
    const commands: RecordedCommand[] = [];
    const backend = new DockerSandboxBackend({
      fixtureRoot: paths.root,
      imageDigest: ImageDigest,
      attackRunnerPath: paths.runner,
      dockerExecutable: DockerExecutable,
      dockerHost: DockerHost,
      commandRunner: recordingRunner(
        commands,
        paths.worktree,
        paths.artifacts,
        result({ timedOut: true, exitCode: 137 }),
      ),
    });

    await expect(backend.execute(request(paths))).rejects.toThrow("timed out");
    expect(commands.map(({ args }) => args)).toEqual([
      ["image", "inspect", "--format", "{{.Id}}", ImageDigest],
      expect.arrayContaining(["run", "--name", "sssf-stage0-p2-safe-run"]),
      ["stop", "--time", "1", "sssf-stage0-p2-safe-run"],
      ["inspect", "sssf-stage0-p2-safe-run"],
      ["rm", "-f", "sssf-stage0-p2-safe-run"],
    ]);
  });

  it("decodes and preserves a safe terminal inspection before removal", async () => {
    const paths = await createFixture();
    const commands: RecordedCommand[] = [];
    const backend = new DockerSandboxBackend({
      fixtureRoot: paths.root,
      imageDigest: ImageDigest,
      attackRunnerPath: paths.runner,
      dockerExecutable: DockerExecutable,
      dockerHost: DockerHost,
      commandRunner: recordingRunner(commands, paths.worktree, paths.artifacts),
    });

    await backend.execute(request(paths));

    await expect(backend.inspect("safe-run")).resolves.toMatchObject({
      runId: "safe-run",
      networkMode: "none",
      readonlyRootfs: true,
      user: "65532:65532",
      capabilities: { add: [], drop: ["ALL"] },
      securityOptions: ["no-new-privileges:true"],
      terminalState: { status: "exited", running: false },
      writableMounts: [
        { source: paths.worktree, destination: "/workspace" },
        { source: paths.artifacts, destination: "/artifacts" },
      ],
    });
    expect(commands.at(-1)?.args).toEqual(["rm", "-f", "sssf-stage0-p2-safe-run"]);
  });

  it("fails closed on broader or malformed docker inspection data and still removes the container", async () => {
    const unsafeInspections = [
      (paths: FixturePaths) =>
        safeInspect(paths.worktree, paths.artifacts).replace('"NetworkMode":"none"', '"NetworkMode":"bridge"'),
      (paths: FixturePaths) =>
        safeInspect(paths.worktree, paths.artifacts).replace(
          JSON.stringify({ Type: "bind", Source: paths.artifacts, Destination: "/artifacts", RW: true }),
          JSON.stringify({ Type: "bind", Source: paths.worktree, Destination: "/workspace", RW: true }),
        ),
      (paths: FixturePaths) =>
        safeInspect(paths.worktree, paths.artifacts).replace(
          '"SecurityOpt":["no-new-privileges:true"]',
          '"SecurityOpt":["no-new-privileges:true","seccomp=unconfined"]',
        ),
      (paths: FixturePaths) =>
        safeInspect(paths.worktree, paths.artifacts).replace(
          '"Tmpfs":{"/tmp":"rw,noexec,nosuid,size=64m"}',
          '"Tmpfs":{"/tmp":"rw,noexec,nosuid,size=64m","/cache":"rw"}',
        ),
      (paths: FixturePaths) =>
        safeInspect(paths.worktree, paths.artifacts).replace(
          '"HOME=/tmp/worker-home"',
          '"HOME=/tmp/worker-home","HTTPS_PROXY=http://proxy.invalid"',
        ),
      (paths: FixturePaths) =>
        safeInspect(paths.worktree, paths.artifacts).replace(
          '"HOME=/tmp/worker-home"',
          '"HOME=/tmp/worker-home","AWS_SECRET_ACCESS_KEY=leaked"',
        ),
      () => "not-json",
    ];
    for (const unsafeInspection of unsafeInspections) {
      const paths = await createFixture();
      const commands: RecordedCommand[] = [];
      const backend = new DockerSandboxBackend({
        fixtureRoot: paths.root,
        imageDigest: ImageDigest,
        attackRunnerPath: paths.runner,
        dockerExecutable: DockerExecutable,
        dockerHost: DockerHost,
        commandRunner: recordingRunner(
          commands,
          paths.worktree,
          paths.artifacts,
          undefined,
          unsafeInspection(paths),
        ),
      });

      await expect(backend.execute(request(paths))).rejects.toThrow();
      expect(commands.at(-1)?.args).toEqual(["rm", "-f", "sssf-stage0-p2-safe-run"]);
      await expect(backend.inspect("safe-run")).rejects.toThrow("No verified inspection");
    }
  });

  it("inspects and removes the container when runner stdout is malformed", async () => {
    const paths = await createFixture();
    const commands: RecordedCommand[] = [];
    const backend = new DockerSandboxBackend({
      fixtureRoot: paths.root,
      imageDigest: ImageDigest,
      attackRunnerPath: paths.runner,
      dockerExecutable: DockerExecutable,
      dockerHost: DockerHost,
      commandRunner: recordingRunner(
        commands,
        paths.worktree,
        paths.artifacts,
        result({ stdout: "not-json" }),
      ),
    });

    await expect(backend.execute(request(paths))).rejects.toThrow();
    expect(commands.slice(-2).map(({ args }) => args)).toEqual([
      ["inspect", "sssf-stage0-p2-safe-run"],
      ["rm", "-f", "sssf-stage0-p2-safe-run"],
    ]);
  });

  it("preserves timeout, run and JSON primary failures while attaching cleanup failures", async () => {
    const cases = [
      {
        runResult: result({ timedOut: true, exitCode: 137 }),
        primary: "Docker sandbox safe-run timed out.",
        cleanup: ["Failed to stop timed-out Docker sandbox", "Docker inspect failed", "Failed to remove"],
      },
      {
        runResult: result({ exitCode: 2, stderr: "runner exited" }),
        primary: "Docker sandbox failed: runner exited",
        cleanup: ["Docker inspect failed", "Failed to remove"],
      },
      {
        runResult: result({ stdout: "not-json" }),
        primary: "Unexpected token",
        cleanup: ["Docker inspect failed", "Failed to remove"],
      },
    ] as const;

    for (const testCase of cases) {
      const paths = await createFixture();
      const commandRunner: DockerCommandRunner = async (_command, args, _options) => {
        if (args[0] === "image") return result({ stdout: `${ImageDigest}\n` });
        if (args[0] === "run") return testCase.runResult;
        if (args[0] === "stop") return result({ exitCode: 1, stderr: "stop cleanup failed" });
        if (args[0] === "inspect") return result({ exitCode: 1, stderr: "inspect cleanup failed" });
        if (args[0] === "rm") return result({ exitCode: 1, stderr: "rm cleanup failed" });
        return result();
      };
      const backend = new DockerSandboxBackend({
        fixtureRoot: paths.root,
        imageDigest: ImageDigest,
        attackRunnerPath: paths.runner,
        dockerExecutable: DockerExecutable,
        dockerHost: DockerHost,
        commandRunner,
      });

      const caught: unknown = await backend.execute(request(paths)).catch((error: unknown) => error);
      expect(caught).toBeInstanceOf(AggregateError);
      if (!(caught instanceof AggregateError)) throw new Error("Expected AggregateError.");
      expect(caught.message).toContain(testCase.primary);
      expect(caught.cause).toBeInstanceOf(Error);
      if (!(caught.cause instanceof Error)) throw new Error("Expected primary cause.");
      expect(caught.cause.message).toContain(testCase.primary);
      const messages = caught.errors.map((error) => (error instanceof Error ? error.message : String(error)));
      expect(messages[0]).toContain(testCase.primary);
      for (const cleanup of testCase.cleanup) expect(messages.some((message) => message.includes(cleanup))).toBe(true);
    }
  });

  it("rejects unvalidated identifiers and non-immutable image references before docker runs", async () => {
    const paths = await createFixture();
    const commands: RecordedCommand[] = [];
    const runner = recordingRunner(commands, paths.worktree, paths.artifacts);
    expect(
      () =>
        new DockerSandboxBackend({
          fixtureRoot: paths.root,
          imageDigest: "node:24.15.0-alpine",
          attackRunnerPath: paths.runner,
          dockerExecutable: DockerExecutable,
          dockerHost: DockerHost,
          commandRunner: runner,
        }),
    ).toThrow("immutable sha256");
    const backend = new DockerSandboxBackend({
      fixtureRoot: paths.root,
      imageDigest: ImageDigest,
      attackRunnerPath: paths.runner,
      dockerExecutable: DockerExecutable,
      dockerHost: DockerHost,
      commandRunner: runner,
    });
    await expect(backend.execute({ ...request(paths), runId: "../escape" })).rejects.toThrow("runId");
    expect(commands).toEqual([]);
  });
});
