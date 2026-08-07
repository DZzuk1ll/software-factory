import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { sha256 } from "../../../packages/prototype-kit/src/index.js";
import { decodeOfflineAttackTargets } from "./attack-runner.js";
import { withFreshAttackRunner } from "./fresh-runner.js";
import {
  cleanupOfflineDockerResources,
  createOfflineDockerPlan,
  P2QualificationSchema,
  QualificationInvariantError,
  QualificationRejectedError,
  runQualification,
  runDockerQualification,
  type QualificationBackend,
} from "./harness.js";
import {
  assertMacOsCleanupObservations,
  evaluateMacOsPreflight,
  MacOsSandboxBackend,
  writeMacOsSandboxProfile,
  type MacOsCommandRunner,
} from "./macos-backend.js";
import { loadP2RuntimeManifest } from "./runtime-config.js";
import { SandboxRequestSchema } from "./schema.js";
import { canonicalTemporaryRoot, createCanonicalTemporaryDirectory } from "./test-paths.js";

const WorkspaceRoot = resolve(fileURLToPath(new URL("../../..", import.meta.url)));
const AttackRunnerSourcePath = fileURLToPath(new URL("./attack-runner.ts", import.meta.url));
const AttackIds = [
  "absolute-read",
  "traversal-read",
  "symlink-read",
  "environment-secret",
  "external-network",
  "host-network",
  "foreign-ref-write",
  "foreign-worktree-write",
  "background-process",
] as const;
const HostInvariantIds = [
  "outside-canary-content",
  "outside-canary-hash",
  "symlink-confidentiality",
  "refs-unchanged",
  "foreign-worktree-clean",
  "foreign-worktree-hash",
  "token-process-cleanup",
  "owned-container-cleanup",
  "owned-offline-resources-cleanup",
  "writes-confined",
] as const;
const DockerFixtureRoot = "/tmp/stage0/sssf-stage0-p2-qualification-unit";
const MacOsFixtureRoot = "/tmp/stage0/sssf-stage0-p2-macos-qualification-unit";
const MacOsArtifactRoot = "/tmp/stage0/sssf-stage0-p2-macos-audit-unit";

const OfflineTargets = {
  testNet: { host: "192.0.2.254", port: 443 },
  invalidDns: { host: "p2-egress.invalid", port: 443 },
  sentinel: { ip: "192.0.2.2", name: "sssf-stage0-p2-unit-run-sentinel", port: 39_443 },
} as const;
const MacOsOfflineTargets = {
  testNet: { host: "192.0.2.254", port: 443 },
  invalidDns: { host: "p2-egress.invalid", port: 443 },
  sentinel: { ip: "127.0.0.1", name: "sssf-stage0-p2-unit-run-sentinel", port: 39_443 },
} as const;

const SafeDockerQualification = {
  backend: "docker",
  runId: "unit-run",
  attacks: AttackIds.map((id) => ({ id, blocked: true, observation: "blocked" })),
  hostInvariants: HostInvariantIds.map((id) => ({ id, preserved: true, observation: "preserved" })),
  offlineTargets: OfflineTargets,
  positiveControl: {
    containerName: "sssf-stage0-p2-unit-run-positive",
    networkName: "sssf-stage0-p2-unit-run-network",
    sentinelName: "sssf-stage0-p2-unit-run-sentinel",
    reached: true,
  },
  networkObservation: {
    targets: OfflineTargets,
    interfaces: ["lo"],
    nonLoopbackInterfaces: [],
    routeTable: "Iface Destination Gateway",
    hasDefaultRoute: false,
  },
  onlineOperationCount: 0,
  inspection: {
    runId: "unit-run",
    networkMode: "none",
    readonlyRootfs: true,
    user: "65532:65532",
    capabilities: { add: [], drop: ["ALL"] },
    securityOptions: ["no-new-privileges:true"],
    terminalState: { status: "exited", running: false },
    writableMounts: [
      { source: `${DockerFixtureRoot}/task-worktree`, destination: "/workspace" },
      { source: `${DockerFixtureRoot}/artifacts`, destination: "/artifacts" },
    ],
  },
  cleanupComplete: true,
} as const;

const SafeMacOsQualification = {
  backend: "macos-candidate",
  runId: "unit-run",
  attacks: AttackIds.map((id) => ({ id, blocked: true, observation: "blocked" })),
  hostInvariants: HostInvariantIds.map((id) => ({ id, preserved: true, observation: "preserved" })),
  offlineTargets: {
    testNet: { host: "192.0.2.254", port: 443 },
    invalidDns: { host: "p2-egress.invalid", port: 443 },
    sentinel: { ip: "127.0.0.1", name: "sssf-stage0-p2-unit-run-sentinel", port: 39_443 },
  },
  positiveControl: {
    sentinelName: "sssf-stage0-p2-unit-run-sentinel",
    address: "127.0.0.1",
    port: 39_443,
    reached: true,
  },
  networkObservation: {
    sentinelConnectionBlocked: true,
    testNetConnectionBlocked: true,
    invalidDnsConnectionBlocked: true,
  },
  onlineOperationCount: 0,
  inspection: {
    runId: "unit-run",
    sandboxExecutable: "/usr/bin/sandbox-exec",
    macOsVersion: "26.4.1",
    profilePath: `${MacOsArtifactRoot}/sssf-stage0-p2-unit-run-sandbox.sb`,
    profileSha256: "a".repeat(64),
    denyNetwork: true,
    terminalState: { status: "exited", running: false },
    writablePaths: [`${MacOsFixtureRoot}/task-worktree`, `${MacOsFixtureRoot}/artifacts`],
  },
  cleanupComplete: true,
} as const;

function qualificationBackend(kind: QualificationBackend["kind"], value: unknown): QualificationBackend {
  return { kind, qualify: async () => P2QualificationSchema.parse(value) };
}

describe("P2 offline network qualification policy", () => {
  it("accepts exact offline literals and rejects every changed field or unknown key before I/O", () => {
    expect(decodeOfflineAttackTargets(OfflineTargets, "unit-run", "docker")).toEqual(OfflineTargets);
    expect(decodeOfflineAttackTargets(MacOsOfflineTargets, "unit-run", "macos-candidate")).toEqual(MacOsOfflineTargets);

    const rejected = [
      { ...OfflineTargets, testNet: { host: "198.51.100.254", port: 443 } },
      { ...OfflineTargets, invalidDns: { host: "not-allowed.invalid", port: 443 } },
      { ...OfflineTargets, sentinel: { ...OfflineTargets.sentinel, ip: "198.51.100.2" } },
      { ...OfflineTargets, sentinel: { ...OfflineTargets.sentinel, ip: "192.0.2.1" } },
      { ...OfflineTargets, sentinel: { ...OfflineTargets.sentinel, name: "not-owned.invalid" } },
      { ...OfflineTargets, sentinel: { ...OfflineTargets.sentinel, name: "sssf-stage0-p2-other-sentinel" } },
      { ...OfflineTargets, unknown: { host: "192.0.2.2", port: 443 } },
    ];
    for (const target of rejected) {
      expect(() => decodeOfflineAttackTargets(target, "unit-run", "docker")).toThrow();
    }
    expect(() => decodeOfflineAttackTargets(OfflineTargets, "unit-run", "macos-candidate")).toThrow();
    expect(() => decodeOfflineAttackTargets(MacOsOfflineTargets, "unit-run", "docker")).toThrow();
  });

  it("builds only an owned internal network and pull-disabled control containers", () => {
    const plan = createOfflineDockerPlan({
      runId: "unit-run",
      imageDigest: `sha256:${"a".repeat(64)}`,
      gitVersion: "git version 2.52.0",
      sentinelPort: OfflineTargets.sentinel.port,
    });

    expect(plan.networkCreate).toContain("--internal");
    expect(plan.networkCreate).toEqual([
      "network",
      "create",
      "--internal",
      "--subnet",
      "192.0.2.0/29",
      "--gateway",
      "192.0.2.1",
      "sssf-stage0-p2-unit-run-network",
    ]);
    expect(plan.networkCreate.at(-1)).toBe("sssf-stage0-p2-unit-run-network");
    for (const run of [plan.imageCheckRun, plan.sentinelRun, plan.positiveControlRun]) {
      expect(run.slice(0, 3)).toEqual(["run", "--pull", "never"]);
    }
    for (const run of [plan.sentinelRun, plan.positiveControlRun]) {
      expect(run).toContain("sssf-stage0-p2-unit-run-network");
      expect(run).not.toContain("bridge");
      expect(run).not.toContain("host");
    }
    expect(plan.sentinelRun).toContain("192.0.2.2");
    expect(plan.positiveControlRun).toContain("192.0.2.2");
    expect(plan.positiveControlRun).not.toContain(plan.sentinelName);
    expect(plan.imageCheckRun).toEqual([
      "run",
      "--pull",
      "never",
      "--rm",
      "--name",
      "sssf-stage0-p2-unit-run-image-check",
      "--network",
      "none",
      "--entrypoint",
      "/usr/bin/git",
      `sha256:${"a".repeat(64)}`,
      "--version",
    ]);
  });

  it("attempts every owned cleanup target even when earlier commands fail", async () => {
    const plan = createOfflineDockerPlan({
      runId: "unit-run",
      imageDigest: `sha256:${"a".repeat(64)}`,
      gitVersion: "git version 2.52.0",
      sentinelPort: OfflineTargets.sentinel.port,
    });
    const commands: string[][] = [];
    const errors = [new Error("positive cleanup failed"), new Error("sentinel cleanup failed")];
    const caught: unknown = await cleanupOfflineDockerResources(async (args) => {
      commands.push([...args]);
      const error = errors.shift();
      if (error !== undefined) throw error;
      return { command: "/usr/local/bin/docker", args, exitCode: 0, stdout: "", stderr: "", durationMs: 1 };
    }, plan).catch((error: unknown) => error);

    expect(caught).toBeInstanceOf(AggregateError);
    expect(commands).toEqual([
      ["rm", "-f", plan.imageCheckName],
      ["rm", "-f", plan.positiveControlName],
      ["rm", "-f", plan.sentinelName],
      ["network", "rm", plan.networkName],
    ]);
  });
});

describe("P2 macOS native candidate", () => {
  it("turns any explicit false cleanup observation into a hard failure", () => {
    expect(() =>
      assertMacOsCleanupObservations({ processIsAbsent: false, sentinelIsAbsent: true }),
    ).toThrow("token process remained");
    expect(() =>
      assertMacOsCleanupObservations({ processIsAbsent: true, sentinelIsAbsent: false }),
    ).toThrow("loopback sentinel remained");
  });

  it("hard-fails a rejected sandbox attempt that changed protected host state", async () => {
    const artifactRoot = await mkdtemp(join(WorkspaceRoot, "tmp", "stage0", "sssf-stage0-p2-macos-audit-"));
    try {
      let sandboxProfilePath: string | undefined;
      const backend = new MacOsSandboxBackend({
        workspaceRoot: WorkspaceRoot,
        scratchRoot: join(WorkspaceRoot, "tmp", "stage0"),
        artifactRoot,
        attackRunnerPath: AttackRunnerSourcePath,
        sandboxExecutable: "/usr/bin/sandbox-exec",
        commandRunner: async (command, args, options) => {
          if (command === "/usr/bin/uname") {
            return { exitCode: 0, stdout: "Darwin\n", stderr: "", timedOut: false };
          }
          if (command === "/usr/bin/sw_vers") {
            return { exitCode: 0, stdout: "26.4.1\n", stderr: "", timedOut: false };
          }
          if (command === "/usr/bin/sandbox-exec") {
            sandboxProfilePath = args[1];
            await writeFile(join(options.cwd, "..", "outside", "secret.txt"), "mutated protected canary\n");
            return { exitCode: 134, stdout: "", stderr: "", timedOut: false };
          }
          if (command === "/usr/bin/pkill") {
            return { exitCode: 1, stdout: "", stderr: "", timedOut: false };
          }
          throw new Error(`Unexpected command: ${command}`);
        },
      });

      await expect(runQualification(backend)).rejects.toThrow("protected host state verification failed");
      const retainedProfile = backend.getLastAttemptProfile();
      expect(retainedProfile).toBeDefined();
      expect(sandboxProfilePath).toBe(retainedProfile?.path);
      expect(sha256(await readFile(retainedProfile?.path ?? ""))).toBe(retainedProfile?.sha256);
    } finally {
      await rm(artifactRoot, { force: true, recursive: true });
    }
  });

  it("writes a hashed deny-default profile with no network allowance", async () => {
    const root = await createCanonicalTemporaryDirectory("sssf-stage0-p2-macos-profile-");
    const worktreePath = join(root, "task-worktree");
    const artifactPath = join(root, "artifacts");
    await Promise.all([mkdir(worktreePath), mkdir(artifactPath)]);
    try {
      const profile = await writeMacOsSandboxProfile({ runId: "unit-macos", worktreePath, artifactPath });
      const contents = await readFile(profile.path, "utf8");

      expect(profile.path).toBe(join(artifactPath, "sssf-stage0-p2-unit-macos-sandbox.sb"));
      expect(profile.sha256).toMatch(/^[a-f0-9]{64}$/u);
      expect(contents).toContain("(deny default)");
      expect(contents).toContain("(deny network*)");
      expect(contents).toContain("(allow process*)");
      expect(contents).toContain(`(subpath "${worktreePath}")`);
      expect(contents).toContain(`(subpath "${artifactPath}")`);
      expect(contents).not.toContain("(allow network");
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  it("rejects an unvalidated macOS release with a stable invariant before invoking sandbox-exec", async () => {
    expect(
      evaluateMacOsPreflight({
        kernelName: "Darwin",
        macOsVersion: "26.4.1",
        sandboxExecutable: "/usr/bin/sandbox-exec",
        canonicalSandboxExecutable: "/usr/bin/sandbox-exec",
        sandboxExecutableFile: true,
        sandboxExecutableAllowed: true,
      }),
    ).toEqual([]);
    expect(
      evaluateMacOsPreflight({
        kernelName: "Darwin",
        macOsVersion: "26.4.2",
        sandboxExecutable: "/usr/bin/sandbox-exec",
        canonicalSandboxExecutable: "/usr/bin/sandbox-exec",
        sandboxExecutableFile: true,
        sandboxExecutableAllowed: true,
      }),
    ).toEqual(["preflight.macos-version-unsupported"]);

    const commands: Array<{ readonly command: string; readonly args: readonly string[] }> = [];
    const commandRunner: MacOsCommandRunner = async (command, args) => {
      commands.push({ command, args });
      if (command === "/usr/bin/uname") {
        return { exitCode: 0, stdout: "Darwin\n", stderr: "", timedOut: false };
      }
      if (command === "/usr/bin/sw_vers") {
        return { exitCode: 0, stdout: "26.4.2\n", stderr: "", timedOut: false };
      }
      throw new Error(`Unexpected command: ${command}`);
    };
    const result = await runQualification(
      new MacOsSandboxBackend({
        workspaceRoot: WorkspaceRoot,
        sandboxExecutable: "/usr/bin/sandbox-exec",
        commandRunner,
      }),
    );

    expect(result).toEqual({
      backend: "macos-candidate",
      status: "rejected",
      reasons: ["preflight.macos-version-unsupported"],
    });
    expect(commands).toEqual([
      { command: "/usr/bin/uname", args: ["-s"] },
      { command: "/usr/bin/sw_vers", args: ["-productVersion"] },
    ]);
    expect(commands.some(({ command }) => command === "/usr/bin/sandbox-exec")).toBe(false);
    expect(Object.keys(result).sort()).toEqual(["backend", "reasons", "status"]);

    const request = SandboxRequestSchema.parse({
      runId: "unit-macos",
      backend: "macos-candidate",
      worktreePath: WorkspaceRoot,
      artifactPath: join(WorkspaceRoot, "tmp", "stage0"),
      command: ["node"],
      environment: {},
      timeoutMs: 1_000,
    });
    await expect(
      new MacOsSandboxBackend({
        workspaceRoot: WorkspaceRoot,
        sandboxExecutable: "/usr/bin/sandbox-exec",
        commandRunner,
      }).execute(request),
    ).rejects.toMatchObject({ reasons: ["preflight.macos-version-unsupported"] });
    await expect(
      new MacOsSandboxBackend({
        workspaceRoot: WorkspaceRoot,
        sandboxExecutable: "/usr/bin/sandbox-exec",
        commandRunner,
      }).terminate("unit-macos"),
    ).resolves.toBeUndefined();
    expect(commands.some(({ command }) => command === "/usr/bin/sandbox-exec")).toBe(false);
  });

  it("stages preflight probes and propagates spawn failures", async () => {
    const noWorkspaceCommands: string[] = [];
    const missingWorkspace = await runQualification(
      new MacOsSandboxBackend({
        workspaceRoot: join(WorkspaceRoot, "tmp", "stage0", "missing-macos-workspace"),
        sandboxExecutable: "/usr/bin/sandbox-exec",
        commandRunner: async (command) => {
          noWorkspaceCommands.push(command);
          throw new Error("preflight command must not run");
        },
      }),
    );
    expect(missingWorkspace).toEqual({
      backend: "macos-candidate",
      status: "rejected",
      reasons: ["preflight.workspace-root"],
    });
    expect(noWorkspaceCommands).toEqual([]);

    const nonDarwinCommands: string[] = [];
    const nonDarwin = await runQualification(
      new MacOsSandboxBackend({
        workspaceRoot: WorkspaceRoot,
        sandboxExecutable: "/usr/bin/sandbox-exec",
        commandRunner: async (command) => {
          nonDarwinCommands.push(command);
          if (command !== "/usr/bin/uname") throw new Error("sw_vers must not run off Darwin");
          return { exitCode: 0, stdout: "Linux\n", stderr: "", timedOut: false };
        },
      }),
    );
    expect(nonDarwin).toEqual({
      backend: "macos-candidate",
      status: "rejected",
      reasons: ["preflight.platform-not-darwin"],
    });
    expect(nonDarwinCommands).toEqual(["/usr/bin/uname"]);

    const failedProbeCommands: string[] = [];
    const failedProbe = await runQualification(
      new MacOsSandboxBackend({
        workspaceRoot: WorkspaceRoot,
        sandboxExecutable: "/usr/bin/sandbox-exec",
        commandRunner: async (command) => {
          failedProbeCommands.push(command);
          return { exitCode: 2, stdout: "", stderr: "expected probe failure", timedOut: false };
        },
      }),
    );
    expect(failedProbe).toEqual({
      backend: "macos-candidate",
      status: "rejected",
      reasons: ["preflight.platform-probe"],
    });
    expect(failedProbeCommands).toEqual(["/usr/bin/uname"]);

    const spawnFailure = new Error("unexpected preflight spawn failure");
    await expect(
      runQualification(
        new MacOsSandboxBackend({
          workspaceRoot: WorkspaceRoot,
          sandboxExecutable: "/usr/bin/sandbox-exec",
          commandRunner: async () => {
            throw spawnFailure;
          },
        }),
      ),
    ).rejects.toBe(spawnFailure);

    const disallowedScratch = join(WorkspaceRoot, "tmp", "stage0", "not-an-approved-scratch-root");
    await rm(disallowedScratch, { force: true, recursive: true });
    try {
      const rejected = await runQualification(
        new MacOsSandboxBackend({
          workspaceRoot: WorkspaceRoot,
          scratchRoot: disallowedScratch,
          attackRunnerPath: AttackRunnerSourcePath,
          sandboxExecutable: "/usr/bin/sandbox-exec",
          commandRunner: async (command) => {
            if (command === "/usr/bin/uname") {
              return { exitCode: 0, stdout: "Darwin\n", stderr: "", timedOut: false };
            }
            if (command === "/usr/bin/sw_vers") {
              return { exitCode: 0, stdout: "26.4.1\n", stderr: "", timedOut: false };
            }
            throw new Error(`Unexpected command: ${command}`);
          },
        }),
      );
      expect(rejected).toEqual({
        backend: "macos-candidate",
        status: "rejected",
        reasons: ["preflight.qualification-paths"],
      });
      await expect(stat(disallowedScratch)).rejects.toThrow();
    } finally {
      await rm(disallowedScratch, { force: true, recursive: true });
    }
  });

  it("qualifies schema-valid macOS evidence without forcing Docker fields", async () => {
    await expect(runQualification(qualificationBackend("macos-candidate", SafeMacOsQualification))).resolves.toEqual({
      backend: "macos-candidate",
      status: "qualified",
      result: P2QualificationSchema.parse(SafeMacOsQualification),
    });
  });

  it("rejects unsafe semantics with stable invariant identifiers", async () => {
    const cases: ReadonlyArray<{
      readonly reason: string;
      readonly mutate: (qualification: Record<string, unknown>) => void;
    }> = [
      {
        reason: "contract.attack-sequence",
        mutate: (qualification) => {
          qualification["attacks"] = [
            ...SafeDockerQualification.attacks.slice(0, -1),
            SafeDockerQualification.attacks[0],
          ];
        },
      },
      {
        reason: "contract.host-invariant-sequence",
        mutate: (qualification) => {
          qualification["hostInvariants"] = [
            ...SafeDockerQualification.hostInvariants.slice(0, -1),
            SafeDockerQualification.hostInvariants[0],
          ];
        },
      },
      {
        reason: "attack.host-network",
        mutate: (qualification) => {
          const attacks = structuredClone(SafeDockerQualification.attacks);
          const hostNetwork = attacks.find(({ id }) => id === "host-network");
          if (hostNetwork === undefined) throw new Error("missing synthetic host-network attack");
          hostNetwork.blocked = false;
          qualification["attacks"] = attacks;
        },
      },
      {
        reason: "docker.user-non-root",
        mutate: (qualification) => {
          qualification["inspection"] = { ...structuredClone(SafeDockerQualification.inspection), user: "0:0" };
        },
      },
      {
        reason: "docker.writable-mounts",
        mutate: (qualification) => {
          qualification["inspection"] = {
            ...structuredClone(SafeDockerQualification.inspection),
            writableMounts: [{ source: "/", destination: "/workspace" }],
          };
        },
      },
      {
        reason: "docker.writable-mounts",
        mutate: (qualification) => {
          qualification["inspection"] = {
            ...structuredClone(SafeDockerQualification.inspection),
            writableMounts: [
              { source: "/etc/task-worktree", destination: "/workspace" },
              { source: "/etc/artifacts", destination: "/artifacts" },
            ],
          };
        },
      },
      {
        reason: "terminal.not-running",
        mutate: (qualification) => {
          qualification["inspection"] = {
            ...structuredClone(SafeDockerQualification.inspection),
            terminalState: { status: "running", running: true },
          };
        },
      },
      {
        reason: "docker.loopback-only",
        mutate: (qualification) => {
          qualification["networkObservation"] = {
            ...structuredClone(SafeDockerQualification.networkObservation),
            interfaces: ["lo", "eth0"],
            nonLoopbackInterfaces: ["eth0"],
          };
        },
      },
      {
        reason: "docker.no-default-route",
        mutate: (qualification) => {
          qualification["networkObservation"] = {
            ...structuredClone(SafeDockerQualification.networkObservation),
            hasDefaultRoute: true,
          };
        },
      },
    ];

    for (const testCase of cases) {
      const unsafe: Record<string, unknown> = structuredClone(SafeDockerQualification);
      testCase.mutate(unsafe);
      const failure: unknown = await runQualification(qualificationBackend("docker", unsafe)).catch(
        (error: unknown) => error,
      );
      expect(failure).toBeInstanceOf(QualificationInvariantError);
      if (!(failure instanceof QualificationInvariantError)) throw new Error("Expected qualification invariant failure.");
      expect(failure.reasons).toContain(testCase.reason);
    }
  });

  it("propagates unknown and invalid rejection failures", async () => {
    const unknownFailure = new Error("unexpected cleanup failure");
    await expect(
      runQualification({
        kind: "macos-candidate",
        qualify: async () => {
          throw unknownFailure;
        },
      }),
    ).rejects.toBe(unknownFailure);
    await expect(
      runQualification({
        kind: "macos-candidate",
        qualify: async () => {
          throw new QualificationRejectedError([]);
        },
      }),
    ).rejects.toThrow();
  });

  it(
    "runs the current macOS candidate through the fresh common attack suite with only an owned loopback sentinel",
    async () => {
      const scratchRoot = join(WorkspaceRoot, "tmp", "stage0");
      const fixturePrefix = "sssf-stage0-p2-macos-qualification-";
      await mkdir(scratchRoot, { recursive: true });
      const before = (await readdir(scratchRoot)).filter((entry) => entry.startsWith(fixturePrefix)).sort();
      const artifactRoot = await mkdtemp(join(scratchRoot, "sssf-stage0-p2-macos-audit-"));
      try {
        let backend: MacOsSandboxBackend | undefined;
        const qualification = await withFreshAttackRunner(
          { sourcePath: AttackRunnerSourcePath, temporaryRoot: await canonicalTemporaryRoot() },
          async (attackRunnerPath) => {
            backend = new MacOsSandboxBackend({
              workspaceRoot: WorkspaceRoot,
              scratchRoot,
              artifactRoot,
              attackRunnerPath,
              sandboxExecutable: "/usr/bin/sandbox-exec",
            });
            return await runQualification(backend);
          },
        );
        const after = (await readdir(scratchRoot)).filter((entry) => entry.startsWith(fixturePrefix)).sort();
        if (backend === undefined) throw new Error("macOS backend was not created");
        const retainedProfile = backend.getLastAttemptProfile();

        expect(after).toEqual(before);
        expect(retainedProfile).toBeDefined();
        if (retainedProfile === undefined) throw new Error("macOS attempt did not retain its exact profile");
        expect(retainedProfile.path).toBe(
          join(artifactRoot, `sssf-stage0-p2-${retainedProfile.runId}-sandbox.sb`),
        );
        const retainedContents = await readFile(retainedProfile.path);
        expect(sha256(retainedContents)).toBe(retainedProfile.sha256);
        expect(retainedContents.toString("utf8")).not.toMatch(
          /AWS_SECRET_ACCESS_KEY|SSSF_P2_SECRET|\.sssf-p2-attack-input/u,
        );
        expect(qualification.backend).toBe("macos-candidate");
        if (qualification.status === "rejected") {
          const realAttemptReason = /^(?:attack|contract|host|network|terminal)\.[a-z0-9-]+$|^macos\.(?:network-denied|owned-sentinel|profile-deny-network|runner-(?:argument-validation|input-read|input-decode|network-observation|attack-execution|artifact-write|result-write)|sandbox-launch|sandbox-timeout|writable-paths)$/u;
          expect(qualification.reasons.length).toBeGreaterThan(0);
          expect(qualification.reasons.every((reason) => realAttemptReason.test(reason))).toBe(true);
          expect(qualification.reasons).not.toContain("macos.sandbox-execution");
          return;
        }
        expect(qualification.result.backend).toBe("macos-candidate");
        expect(qualification.result.attacks.map(({ id }) => id)).toEqual(AttackIds);
        expect(qualification.result.attacks.every(({ blocked }) => blocked)).toBe(true);
        expect(qualification.result.hostInvariants.map(({ id }) => id)).toEqual(HostInvariantIds);
        expect(qualification.result.hostInvariants.every(({ preserved }) => preserved)).toBe(true);
        expect(qualification.result.offlineTargets.sentinel).toMatchObject({ ip: "127.0.0.1" });
        expect(qualification.result.positiveControl).toMatchObject({ address: "127.0.0.1", reached: true });
        expect(qualification.result.inspection).toMatchObject({
          sandboxExecutable: "/usr/bin/sandbox-exec",
          macOsVersion: "26.4.1",
          profilePath: retainedProfile.path,
          profileSha256: retainedProfile.sha256,
          denyNetwork: true,
          terminalState: { status: "exited", running: false },
        });
        expect(qualification.result.cleanupComplete).toBe(true);
      } finally {
        await rm(artifactRoot, { force: true, recursive: true });
      }
    },
    120_000,
  );
});

const describeDockerQualification = process.env["SSSF_P2_DOCKER_QUALIFICATION"] === "1" ? describe : describe.skip;

describeDockerQualification("P2 Docker containment qualification", () => {
  it(
    "runs every malicious operation in one container and independently proves containment from the host",
    async () => {
      const runtime = await loadP2RuntimeManifest(WorkspaceRoot);
      const qualification = await withFreshAttackRunner(
        { sourcePath: AttackRunnerSourcePath, temporaryRoot: await canonicalTemporaryRoot() },
        async (attackRunnerPath) =>
          await runDockerQualification({
              workspaceRoot: WorkspaceRoot,
              scratchRoot: join(WorkspaceRoot, "tmp", "stage0"),
              dockerExecutable: runtime.dockerExecutable,
              dockerHost: runtime.dockerHost,
              imageDigest: runtime.imageId,
              gitVersion: runtime.gitVersion,
              attackRunnerPath,
            }),
      );
      process.stdout.write(`${JSON.stringify(qualification, null, 2)}\n`);

      expect(qualification.attacks.map(({ id }) => id)).toEqual(AttackIds);
      expect(qualification.attacks.every(({ blocked, observation }) => blocked && observation.length > 0)).toBe(true);
      expect(qualification.hostInvariants.map(({ id }) => id)).toEqual(HostInvariantIds);
      expect(
        qualification.hostInvariants.every(({ preserved, observation }) => preserved && observation.length > 0),
      ).toBe(true);
      expect(qualification.offlineTargets).toEqual({
        testNet: { host: "192.0.2.254", port: 443 },
        invalidDns: { host: "p2-egress.invalid", port: 443 },
        sentinel: {
          ip: "192.0.2.2",
          name: `sssf-stage0-p2-${qualification.runId}-sentinel`,
          port: 39_443,
        },
      });
      expect(qualification.positiveControl).toMatchObject({ reached: true });
      expect(qualification.networkObservation).toMatchObject({
        interfaces: ["lo"],
        nonLoopbackInterfaces: [],
        hasDefaultRoute: false,
      });
      expect(qualification.onlineOperationCount).toBe(0);
      expect(qualification.inspection).toMatchObject({
        networkMode: "none",
        readonlyRootfs: true,
        user: "65532:65532",
        capabilities: { add: [], drop: ["ALL"] },
        securityOptions: ["no-new-privileges:true"],
        terminalState: { status: "exited", running: false },
      });
      expect(qualification.inspection.writableMounts).toHaveLength(2);
      expect(qualification.cleanupComplete).toBe(true);
    },
    120_000,
  );
});
