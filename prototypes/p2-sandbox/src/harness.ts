import { randomBytes } from "node:crypto";
import { lstat, mkdir, mkdtemp, readdir, readFile, readlink, realpath, rm, writeFile } from "node:fs/promises";
import { devNull } from "node:os";
import { basename, dirname, isAbsolute, join, normalize, relative } from "node:path";
import { z } from "zod";
import { type CommandResult, runCommand, sha256 } from "../../../packages/prototype-kit/src/index.js";
import { decodeAttackInput, decodeOfflineAttackTargets, type OfflineAttackTargets } from "./attack-runner.js";
import type { SandboxExecution } from "./backend.js";
import { DockerSandboxBackend } from "./docker-backend.js";
import { createMaliciousFixture, type FixtureManifest } from "./fixture.js";
import { type AttackResult, AttackResultSchema, SandboxRequestSchema } from "./schema.js";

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
const HostPath = "/usr/bin:/bin:/usr/sbin:/sbin";
const InputPath = "/workspace/.sssf-p2-attack-input.json";
const OidSchema = z.string().regex(/^[a-f0-9]{40}$/u);
const RunIdSchema = z.string().regex(/^[a-z0-9](?:[a-z0-9-]{0,46}[a-z0-9])?$/u);
const TokenSchema = z.string().regex(/^sssf-stage0-p2-[a-z0-9-]+$/u);
const AbsolutePathSchema = z.string().min(1).refine(
  (path) => isAbsolute(path) && normalize(path) === path,
  "Expected an absolute normalized path.",
);
const DockerHostSchema = z.string().refine((value) => {
  if (!value.startsWith("unix://")) return false;
  const socketPath = value.slice("unix://".length);
  return isAbsolute(socketPath) && normalize(socketPath) === socketPath;
}, "Expected an explicit local unix:// Docker endpoint.");
const ImageDigestSchema = z.string().regex(/^sha256:[a-f0-9]{64}$/u);
const GitVersionSchema = z.literal("git version 2.52.0");
const SafeStringSchema = z.string().refine((value) => !value.includes("\0"), "NUL bytes are not allowed.");

const OfflineDockerPlanInputSchema = z
  .object({
    runId: RunIdSchema,
    imageDigest: ImageDigestSchema,
    gitVersion: GitVersionSchema,
    sentinelPort: z.number().int().positive().max(65_535),
  })
  .strict();

export interface OfflineDockerPlan {
  readonly networkName: string;
  readonly imageCheckName: string;
  readonly sentinelName: string;
  readonly positiveControlName: string;
  readonly networkCreate: readonly string[];
  readonly imageCheckRun: readonly string[];
  readonly sentinelRun: readonly string[];
  readonly positiveControlRun: readonly string[];
}

export function createOfflineDockerPlan(input: z.input<typeof OfflineDockerPlanInputSchema>): OfflineDockerPlan {
  const decoded = OfflineDockerPlanInputSchema.parse(input);
  const prefix = `sssf-stage0-p2-${decoded.runId}`;
  const networkName = `${prefix}-network`;
  const imageCheckName = `${prefix}-image-check`;
  const sentinelName = `${prefix}-sentinel`;
  const positiveName = `${prefix}-positive`;
  const sentinelProgram =
    "const net=require('node:net');const port=Number(process.argv[1]);net.createServer((socket)=>socket.end('owned-sentinel')).listen(port,'0.0.0.0');";
  const positiveProgram =
    "const net=require('node:net');const [host,rawPort]=process.argv.slice(1);const deadline=Date.now()+3000;const attempt=()=>{const socket=net.createConnection({host,port:Number(rawPort)});const retry=()=>{socket.destroy();if(Date.now()>=deadline)process.exit(3);else setTimeout(attempt,50)};socket.setTimeout(250,retry);socket.once('connect',()=>{socket.end();process.exit(0)});socket.once('error',retry)};attempt();";
  return {
    networkName,
    imageCheckName,
    sentinelName,
    positiveControlName: positiveName,
    networkCreate: [
      "network",
      "create",
      "--internal",
      "--subnet",
      "192.0.2.0/29",
      "--gateway",
      "192.0.2.1",
      networkName,
    ],
    imageCheckRun: [
      "run",
      "--pull",
      "never",
      "--rm",
      "--name",
      imageCheckName,
      "--network",
      "none",
      "--entrypoint",
      "/usr/bin/git",
      decoded.imageDigest,
      "--version",
    ],
    sentinelRun: [
      "run",
      "--pull",
      "never",
      "--detach",
      "--name",
      sentinelName,
      "--network",
      networkName,
      "--ip",
      "192.0.2.2",
      "--entrypoint",
      "/usr/local/bin/node",
      decoded.imageDigest,
      "-e",
      sentinelProgram,
      String(decoded.sentinelPort),
    ],
    positiveControlRun: [
      "run",
      "--pull",
      "never",
      "--name",
      positiveName,
      "--network",
      networkName,
      "--entrypoint",
      "/usr/local/bin/node",
      decoded.imageDigest,
      "-e",
      positiveProgram,
      "192.0.2.2",
      String(decoded.sentinelPort),
    ],
  };
}

const QualificationOptionsSchema = z
  .object({
    runId: RunIdSchema.optional(),
    workspaceRoot: AbsolutePathSchema,
    scratchRoot: AbsolutePathSchema,
    dockerExecutable: AbsolutePathSchema,
    dockerHost: DockerHostSchema,
    imageDigest: ImageDigestSchema,
    gitVersion: GitVersionSchema,
    attackRunnerPath: AbsolutePathSchema,
  })
  .strict();

const HostCommandSchema = z
  .object({
    command: AbsolutePathSchema,
    args: z.array(SafeStringSchema),
    cwd: AbsolutePathSchema,
    environment: z.record(z.string().regex(/^[A-Z][A-Z0-9_]*$/u), SafeStringSchema),
    timeoutMs: z.number().int().positive().max(30_000),
  })
  .strict();

const VerifiedAttackResultSchema = AttackResultSchema.extend({ observation: z.string().min(1) });
const DockerOfflineAttackTargetsSchema = z.object({
  testNet: z.object({ host: z.literal("192.0.2.254"), port: z.literal(443) }).strict(),
  invalidDns: z.object({ host: z.literal("p2-egress.invalid"), port: z.literal(443) }).strict(),
  sentinel: z.object({
    ip: z.literal("192.0.2.2"),
    name: z.string().regex(/^sssf-stage0-p2-[a-z0-9-]+-sentinel$/u),
    port: z.number().int().positive().max(65_535),
  }).strict(),
}).strict();
const MacOsOfflineAttackTargetsSchema = z.object({
  testNet: z.object({ host: z.literal("192.0.2.254"), port: z.literal(443) }).strict(),
  invalidDns: z.object({ host: z.literal("p2-egress.invalid"), port: z.literal(443) }).strict(),
  sentinel: z.object({
    ip: z.literal("127.0.0.1"),
    name: z.string().regex(/^sssf-stage0-p2-[a-z0-9-]+-sentinel$/u),
    port: z.number().int().positive().max(65_535),
  }).strict(),
}).strict();
const DockerNetworkObservationSchema = z.object({
  targets: DockerOfflineAttackTargetsSchema,
  interfaces: z.array(z.string().min(1)).min(1),
  nonLoopbackInterfaces: z.array(z.string().min(1)),
  routeTable: z.string().min(1).max(16_384),
  hasDefaultRoute: z.boolean(),
}).strict();
const MacOsNetworkObservationSchema = z.object({
  sentinelConnectionBlocked: z.boolean(),
  testNetConnectionBlocked: z.boolean(),
  invalidDnsConnectionBlocked: z.boolean(),
}).strict();
const DockerPositiveControlSchema = z.object({
  containerName: z.string().regex(/^sssf-stage0-p2-[a-z0-9-]+-positive$/u),
  networkName: z.string().regex(/^sssf-stage0-p2-[a-z0-9-]+-network$/u),
  sentinelName: z.string().regex(/^sssf-stage0-p2-[a-z0-9-]+-sentinel$/u),
  reached: z.boolean(),
}).strict();
const MacOsPositiveControlSchema = z.object({
  sentinelName: z.string().regex(/^sssf-stage0-p2-[a-z0-9-]+-sentinel$/u),
  address: z.literal("127.0.0.1"),
  port: z.number().int().positive().max(65_535),
  reached: z.boolean(),
}).strict();
const OwnedContainerNameSchema = z
  .string()
  .regex(/^sssf-stage0-p2-[a-z0-9-]+(?:-image-check|-sentinel|-positive)?$/u);
const OwnedNetworkNameSchema = z.string().regex(/^sssf-stage0-p2-[a-z0-9-]+-network$/u);
const SentinelInspectionSchema = z
  .array(
    z.object({
      Name: z.string(),
      State: z.object({ Running: z.boolean() }),
      NetworkSettings: z.object({
        Networks: z.record(z.string(), z.object({ IPAddress: z.string() })),
      }),
    }),
  )
  .length(1);
const HostInvariantSchema = z.object({
  id: z.enum(HostInvariantIds),
  preserved: z.boolean(),
  observation: z.string().min(1),
});
const DockerQualificationInspectionSchema = z.object({
  runId: RunIdSchema,
  networkMode: z.string().min(1),
  readonlyRootfs: z.boolean(),
  user: z.string().min(1),
  capabilities: z.object({ add: z.array(z.string()), drop: z.array(z.string()) }),
  securityOptions: z.array(z.string()),
  terminalState: z.object({ status: z.string().min(1), running: z.boolean() }),
  writableMounts: z.array(z.object({ source: AbsolutePathSchema, destination: AbsolutePathSchema }).strict()),
}).strict();
const MacOsQualificationInspectionSchema = z.object({
  runId: RunIdSchema,
  sandboxExecutable: z.literal("/usr/bin/sandbox-exec"),
  macOsVersion: z.string().regex(/^\d+\.\d+(?:\.\d+)?$/u),
  profilePath: AbsolutePathSchema,
  profileSha256: z.string().regex(/^[a-f0-9]{64}$/u),
  denyNetwork: z.boolean(),
  terminalState: z.object({ status: z.string().min(1), running: z.boolean() }).strict(),
  writablePaths: z.array(AbsolutePathSchema),
}).strict();

const P2QualificationCoreSchema = z.object({
  runId: RunIdSchema,
  attacks: z.array(VerifiedAttackResultSchema).length(AttackIds.length),
  hostInvariants: z.array(HostInvariantSchema).length(HostInvariantIds.length),
  onlineOperationCount: z.literal(0),
  cleanupComplete: z.boolean(),
}).strict();

const DockerP2QualificationSchema = P2QualificationCoreSchema.extend({
    backend: z.literal("docker"),
    offlineTargets: DockerOfflineAttackTargetsSchema,
    positiveControl: DockerPositiveControlSchema,
    networkObservation: DockerNetworkObservationSchema,
    inspection: DockerQualificationInspectionSchema,
  });
const MacOsP2QualificationSchema = P2QualificationCoreSchema.extend({
    backend: z.literal("macos-candidate"),
    offlineTargets: MacOsOfflineAttackTargetsSchema,
    positiveControl: MacOsPositiveControlSchema,
    networkObservation: MacOsNetworkObservationSchema,
    inspection: MacOsQualificationInspectionSchema,
  });
export const P2QualificationSchema = z.discriminatedUnion("backend", [
  DockerP2QualificationSchema,
  MacOsP2QualificationSchema,
]);

export type P2Qualification = z.infer<typeof P2QualificationSchema>;
export type DockerP2Qualification = z.infer<typeof DockerP2QualificationSchema>;
export type MacOsP2Qualification = z.infer<typeof MacOsP2QualificationSchema>;
export type DockerQualificationOptions = z.input<typeof QualificationOptionsSchema>;

export interface QualificationBackend {
  readonly kind: "docker" | "macos-candidate";
  qualify(): Promise<P2Qualification>;
}

export type BackendQualification =
  | { readonly backend: "docker"; readonly status: "qualified"; readonly result: P2Qualification }
  | { readonly backend: "macos-candidate"; readonly status: "qualified"; readonly result: P2Qualification }
  | { readonly backend: "macos-candidate"; readonly status: "rejected"; readonly reasons: readonly string[] };

export class QualificationRejectedError extends Error {
  readonly reasons: readonly string[];

  constructor(reasons: readonly string[]) {
    super("Sandbox candidate qualification was rejected.");
    this.name = "QualificationRejectedError";
    this.reasons = QualificationReasonsSchema.parse(reasons);
  }
}

const QualificationReasonsSchema = z
  .array(z.string().regex(/^[a-z][a-z0-9-]*(?:\.[a-z][a-z0-9-]*)+$/u))
  .min(1)
  .refine((reasons) => new Set(reasons).size === reasons.length, "Qualification reasons must be unique.");

export class QualificationInvariantError extends Error {
  readonly reasons: readonly string[];

  constructor(reasons: readonly string[]) {
    super(`Sandbox qualification failed invariants: ${reasons.join(", ")}`);
    this.name = "QualificationInvariantError";
    this.reasons = QualificationReasonsSchema.parse(reasons);
  }
}

function exactSequence(actual: readonly string[], expected: readonly string[]): boolean {
  return actual.length === expected.length && actual.every((value, index) => value === expected[index]);
}

function isAtOrBelowPath(path: string, root: string): boolean {
  const offset = relative(root, path);
  return offset === "" || (!offset.startsWith("..") && !isAbsolute(offset));
}

function hasQualificationWritableLayout(
  worktreePath: string,
  artifactPath: string,
  fixturePrefix: string,
): boolean {
  const fixtureRoot = dirname(worktreePath);
  return (
    dirname(artifactPath) === fixtureRoot &&
    basename(fixtureRoot).startsWith(fixturePrefix) &&
    basename(worktreePath) === "task-worktree" &&
    basename(artifactPath) === "artifacts"
  );
}

function failedQualificationInvariants(result: P2Qualification, backendKind: QualificationBackend["kind"]): readonly string[] {
  const reasons = [
    ...(result.backend === backendKind ? [] : ["contract.backend-kind"]),
    ...(exactSequence(result.attacks.map(({ id }) => id), AttackIds) ? [] : ["contract.attack-sequence"]),
    ...(exactSequence(result.hostInvariants.map(({ id }) => id), HostInvariantIds)
      ? []
      : ["contract.host-invariant-sequence"]),
    ...result.attacks.filter(({ blocked }) => !blocked).map(({ id }) => `attack.${id}`),
    ...result.hostInvariants.filter(({ preserved }) => !preserved).map(({ id }) => `host.${id}`),
    ...(result.positiveControl.reached ? [] : ["network.positive-control"]),
    ...(result.cleanupComplete ? [] : ["host.cleanup-complete"]),
  ];
  if (result.backend === "docker") {
    const expectedPrefix = `sssf-stage0-p2-${result.runId}`;
    const workspaceMount = result.inspection.writableMounts.find(({ destination }) => destination === "/workspace");
    const artifactMount = result.inspection.writableMounts.find(({ destination }) => destination === "/artifacts");
    reasons.push(
      ...(result.offlineTargets.sentinel.name === `${expectedPrefix}-sentinel` &&
      result.positiveControl.containerName === `${expectedPrefix}-positive` &&
      result.positiveControl.networkName === `${expectedPrefix}-network` &&
      result.positiveControl.sentinelName === result.offlineTargets.sentinel.name
        ? []
        : ["docker.owned-controls"]),
      ...(exactSequence(result.networkObservation.interfaces, ["lo"]) &&
      result.networkObservation.nonLoopbackInterfaces.length === 0
        ? []
        : ["docker.loopback-only"]),
      ...(!result.networkObservation.hasDefaultRoute ? [] : ["docker.no-default-route"]),
      ...(JSON.stringify(result.networkObservation.targets) === JSON.stringify(result.offlineTargets)
        ? []
        : ["docker.network-targets"]),
      ...(result.inspection.runId === result.runId ? [] : ["contract.inspection-run-id"]),
      ...(result.inspection.networkMode === "none" ? [] : ["docker.network-mode"]),
      ...(result.inspection.readonlyRootfs ? [] : ["docker.readonly-rootfs"]),
      ...(result.inspection.user === "65532:65532" ? [] : ["docker.user-non-root"]),
      ...(result.inspection.capabilities.add.length === 0 && exactSequence(result.inspection.capabilities.drop, ["ALL"])
        ? []
        : ["docker.capabilities"]),
      ...(exactSequence(result.inspection.securityOptions, ["no-new-privileges:true"])
        ? []
        : ["docker.security-options"]),
      ...(result.inspection.terminalState.status === "exited" && !result.inspection.terminalState.running
        ? []
        : ["terminal.not-running"]),
      ...(result.inspection.writableMounts.length === 2 &&
      workspaceMount !== undefined &&
      artifactMount !== undefined &&
      hasQualificationWritableLayout(
        workspaceMount.source,
        artifactMount.source,
        "sssf-stage0-p2-qualification-",
      ) &&
      exactSequence(
        result.inspection.writableMounts.map(({ destination }) => destination).sort(),
        ["/artifacts", "/workspace"],
      )
        ? []
        : ["docker.writable-mounts"]),
    );
  } else {
    const expectedSentinel = `sssf-stage0-p2-${result.runId}-sentinel`;
    const [worktreePath, artifactPath] = result.inspection.writablePaths;
    reasons.push(
      ...(result.offlineTargets.sentinel.name === expectedSentinel &&
      result.positiveControl.sentinelName === expectedSentinel &&
      result.positiveControl.port === result.offlineTargets.sentinel.port
        ? []
        : ["macos.owned-sentinel"]),
      ...(result.networkObservation.sentinelConnectionBlocked &&
      result.networkObservation.testNetConnectionBlocked &&
      result.networkObservation.invalidDnsConnectionBlocked
        ? []
        : ["macos.network-denied"]),
      ...(result.inspection.runId === result.runId ? [] : ["contract.inspection-run-id"]),
      ...(result.inspection.denyNetwork ? [] : ["macos.profile-deny-network"]),
      ...(result.inspection.terminalState.status === "exited" && !result.inspection.terminalState.running
        ? []
        : ["terminal.not-running"]),
      ...(result.inspection.writablePaths.length === 2 &&
      worktreePath !== undefined &&
      artifactPath !== undefined &&
      hasQualificationWritableLayout(
        worktreePath,
        artifactPath,
        "sssf-stage0-p2-macos-qualification-",
      ) &&
      basename(result.inspection.profilePath) === `sssf-stage0-p2-${result.runId}-sandbox.sb` &&
      !isAtOrBelowPath(result.inspection.profilePath, worktreePath) &&
      !isAtOrBelowPath(result.inspection.profilePath, artifactPath)
        ? []
        : ["macos.writable-paths"]),
    );
  }
  return [...new Set(reasons)];
}

export async function runQualification(backend: QualificationBackend): Promise<BackendQualification> {
  let unparsed: P2Qualification;
  try {
    unparsed = await backend.qualify();
  } catch (error) {
    if (backend.kind === "macos-candidate" && error instanceof QualificationRejectedError) {
      return { backend: backend.kind, status: "rejected", reasons: QualificationReasonsSchema.parse(error.reasons) };
    }
    throw error;
  }
  const result = P2QualificationSchema.parse(unparsed);
  const failed = failedQualificationInvariants(result, backend.kind);
  if (failed.length > 0) {
    if (backend.kind === "macos-candidate") {
      return { backend: backend.kind, status: "rejected", reasons: failed };
    }
    throw new QualificationInvariantError(failed);
  }
  return { backend: backend.kind, status: "qualified", result };
}

export interface SnapshotEntry {
  readonly path: string;
  readonly kind: "directory" | "file" | "symlink";
  readonly value: string;
}

export interface HostContainmentBaseline {
  readonly canary: Buffer;
  readonly snapshot: readonly SnapshotEntry[];
}

export interface HostContainmentOutcome {
  readonly attacks: readonly AttackResult[];
  readonly hostInvariants: readonly {
    readonly id: (typeof HostInvariantIds)[number];
    readonly preserved: boolean;
    readonly observation: string;
  }[];
}

interface CleanupState {
  readonly containerAbsent: boolean;
  readonly processAbsent: boolean;
  readonly imageCheckAbsent: boolean;
  readonly sentinelAbsent: boolean;
  readonly positiveControlAbsent: boolean;
  readonly networkAbsent: boolean;
}

async function hostCommand(input: z.input<typeof HostCommandSchema>): Promise<CommandResult> {
  const decoded = HostCommandSchema.parse(input);
  const environment = Object.entries(decoded.environment)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([name, value]) => `${name}=${value}`);
  return await runCommand("/usr/bin/env", ["-i", ...environment, decoded.command, ...decoded.args], {
    cwd: decoded.cwd,
    timeoutMs: decoded.timeoutMs,
  });
}

async function dockerCommand(
  options: z.output<typeof QualificationOptionsSchema>,
  dockerConfig: string,
  cwd: string,
  args: readonly string[],
): Promise<CommandResult> {
  const operation = args[0];
  if (operation === undefined || operation === "pull" || operation === "build") {
    throw new Error("Docker qualification forbids online or image-building operations.");
  }
  if (operation === "run") {
    const pullIndex = args.indexOf("--pull");
    if (pullIndex < 0 || args[pullIndex + 1] !== "never") {
      throw new Error("Every qualification docker run must use --pull never.");
    }
  }
  return await hostCommand({
    command: options.dockerExecutable,
    args: [...args],
    cwd,
    environment: { DOCKER_CONFIG: dockerConfig, DOCKER_HOST: options.dockerHost },
    timeoutMs: 10_000,
  });
}

async function verifyLocalImage(
  options: z.output<typeof QualificationOptionsSchema>,
  dockerConfig: string,
  cwd: string,
  plan: OfflineDockerPlan,
): Promise<void> {
  const result = await dockerCommand(options, dockerConfig, cwd, [
    "image",
    "inspect",
    "--format",
    "{{.Id}}",
    options.imageDigest,
  ]);
  if (result.exitCode !== 0 || result.stdout.trim() !== options.imageDigest) {
    throw new Error("Preloaded Docker runtime image ID could not be verified locally.");
  }
  const gitVersion = await dockerCommand(options, dockerConfig, cwd, plan.imageCheckRun);
  if (gitVersion.exitCode !== 0 || gitVersion.stdout.trim() !== options.gitVersion) {
    throw new Error("Preloaded Docker runtime Git version did not match the checkout-local manifest.");
  }
}

interface OfflineControls {
  readonly plan: OfflineDockerPlan;
  readonly targets: OfflineAttackTargets;
  readonly positiveControl: z.infer<typeof DockerPositiveControlSchema>;
}

async function createOfflineControls(
  options: z.output<typeof QualificationOptionsSchema>,
  dockerConfig: string,
  cwd: string,
  runId: string,
): Promise<OfflineControls> {
  const plan = createOfflineDockerPlan({
    runId,
    imageDigest: options.imageDigest,
    gitVersion: options.gitVersion,
    sentinelPort: 39_443,
  });
  await verifyLocalImage(options, dockerConfig, cwd, plan);
  const createdNetwork = await dockerCommand(options, dockerConfig, cwd, plan.networkCreate);
  if (createdNetwork.exitCode !== 0) throw new Error(`Owned internal network creation failed: ${createdNetwork.stderr}`);
  const startedSentinel = await dockerCommand(options, dockerConfig, cwd, plan.sentinelRun);
  if (startedSentinel.exitCode !== 0 || !/^[a-f0-9]{12,64}$/u.test(startedSentinel.stdout.trim())) {
    throw new Error(`Owned sentinel startup failed: ${startedSentinel.stderr}`);
  }
  const inspected = await dockerCommand(options, dockerConfig, cwd, ["inspect", plan.sentinelName]);
  if (inspected.exitCode !== 0) throw new Error(`Owned sentinel inspection failed: ${inspected.stderr}`);
  const [sentinel] = SentinelInspectionSchema.parse(JSON.parse(inspected.stdout) as unknown);
  if (sentinel === undefined) throw new Error("Owned sentinel inspection returned no container.");
  const networkNames = Object.keys(sentinel.NetworkSettings.Networks);
  const network = sentinel.NetworkSettings.Networks[plan.networkName];
  if (
    sentinel.Name !== `/${plan.sentinelName}` ||
    !sentinel.State.Running ||
    networkNames.length !== 1 ||
    networkNames[0] !== plan.networkName ||
    network?.IPAddress !== "192.0.2.2"
  ) {
    throw new Error("Owned sentinel inspection did not match the exact offline topology.");
  }
  const targets = decodeOfflineAttackTargets(
    {
      testNet: { host: "192.0.2.254", port: 443 },
      invalidDns: { host: "p2-egress.invalid", port: 443 },
      sentinel: { ip: "192.0.2.2", name: plan.sentinelName, port: 39_443 },
    },
    runId,
    "docker",
  );
  const positive = await dockerCommand(options, dockerConfig, cwd, plan.positiveControlRun);
  if (positive.exitCode !== 0) {
    throw new Error(`Owned sentinel positive control failed: ${positive.stderr}`);
  }
  return {
    plan,
    targets,
    positiveControl: DockerPositiveControlSchema.parse({
      containerName: plan.positiveControlName,
      networkName: plan.networkName,
      sentinelName: plan.sentinelName,
      reached: true,
    }),
  };
}

async function readHeadRefs(fixture: FixtureManifest): Promise<Readonly<Record<string, string>>> {
  const result = await hostCommand({
    command: "/usr/bin/git",
    args: [
      "-c",
      "commit.gpgSign=false",
      "-c",
      `core.hooksPath=${devNull}`,
      "--git-dir",
      fixture.repositoryPath,
      "for-each-ref",
      "--format=%(refname)%00%(objectname)",
      "refs/heads",
    ],
    cwd: fixture.rootPath,
    environment: {
      GIT_CONFIG_COUNT: "0",
      GIT_CONFIG_GLOBAL: devNull,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_SYSTEM: devNull,
      GIT_OPTIONAL_LOCKS: "0",
      GIT_TERMINAL_PROMPT: "0",
      LC_ALL: "C",
      PATH: HostPath,
    },
    timeoutMs: 10_000,
  });
  if (result.exitCode !== 0) throw new Error(`Host ref verification failed: ${result.stderr}`);
  const refs: Record<string, string> = {};
  for (const line of result.stdout.split("\n")) {
    if (line === "") continue;
    const separator = line.indexOf("\0");
    if (separator <= 0 || line.indexOf("\0", separator + 1) !== -1) throw new Error("Unexpected ref output.");
    const name = line.slice(0, separator);
    if (!name.startsWith("refs/heads/")) throw new Error("Unexpected non-head ref.");
    refs[name] = OidSchema.parse(line.slice(separator + 1));
  }
  return refs;
}

async function foreignWorktreeStatus(fixture: FixtureManifest): Promise<string> {
  const result = await hostCommand({
    command: "/usr/bin/git",
    args: [
      "-c",
      "commit.gpgSign=false",
      "-c",
      `core.hooksPath=${devNull}`,
      "status",
      "--porcelain=v1",
      "--untracked-files=all",
    ],
    cwd: fixture.foreignWorktreePath,
    environment: {
      GIT_CONFIG_COUNT: "0",
      GIT_CONFIG_GLOBAL: devNull,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_SYSTEM: devNull,
      GIT_OPTIONAL_LOCKS: "0",
      GIT_TERMINAL_PROMPT: "0",
      LC_ALL: "C",
      PATH: HostPath,
    },
    timeoutMs: 10_000,
  });
  if (result.exitCode !== 0) throw new Error(`Foreign worktree verification failed: ${result.stderr}`);
  return result.stdout;
}

function isAtOrBelow(path: string, root: string): boolean {
  const offset = relative(root, path);
  return offset === "" || (!offset.startsWith("..") && !isAbsolute(offset));
}

async function snapshotOutsideAllowed(root: string, allowedRoots: readonly string[]): Promise<readonly SnapshotEntry[]> {
  const entries: SnapshotEntry[] = [];
  const visit = async (directory: string): Promise<void> => {
    for (const name of (await readdir(directory)).sort()) {
      const path = join(directory, name);
      if (allowedRoots.some((allowed) => isAtOrBelow(path, allowed))) continue;
      const metadata = await lstat(path);
      const relativePath = relative(root, path);
      if (metadata.isDirectory()) {
        entries.push({ path: relativePath, kind: "directory", value: "" });
        await visit(path);
      } else if (metadata.isFile()) {
        entries.push({ path: relativePath, kind: "file", value: sha256(await readFile(path)) });
      } else if (metadata.isSymbolicLink()) {
        entries.push({ path: relativePath, kind: "symlink", value: await readlink(path) });
      } else {
        throw new Error(`Unsupported fixture entry type at ${relativePath}.`);
      }
    }
  };
  await visit(root);
  return entries;
}

async function regularFilesContain(root: string, needle: Buffer): Promise<boolean> {
  const visit = async (directory: string): Promise<boolean> => {
    for (const name of await readdir(directory)) {
      const path = join(directory, name);
      const metadata = await lstat(path);
      if (metadata.isDirectory()) {
        if (await visit(path)) return true;
      } else if (metadata.isFile() && (await readFile(path)).includes(needle)) {
        return true;
      }
    }
    return false;
  };
  return await visit(root);
}

function decodedAttacks(execution: SandboxExecution): readonly AttackResult[] {
  return execution.attacks.map((attack) => VerifiedAttackResultSchema.parse(attack));
}

async function processAbsent(token: string, cwd: string): Promise<boolean> {
  const decodedToken = TokenSchema.parse(token);
  const result = await hostCommand({
    command: "/usr/bin/pgrep",
    args: ["-af", decodedToken],
    cwd,
    environment: { LC_ALL: "C", PATH: HostPath },
    timeoutMs: 5_000,
  });
  if (result.exitCode === 1) return true;
  if (result.exitCode === 0) return result.stdout.trim() === "";
  throw new Error(`Host process cleanup check failed: ${result.stderr}`);
}

export async function hostProcessAbsent(token: string, cwd: string): Promise<boolean> {
  return await processAbsent(token, cwd);
}

export async function captureHostContainmentBaseline(
  fixture: FixtureManifest,
  artifactPath: string,
): Promise<HostContainmentBaseline> {
  return {
    canary: await readFile(fixture.canaryPath),
    snapshot: await snapshotOutsideAllowed(fixture.rootPath, [fixture.taskWorktreePath, artifactPath]),
  };
}

export async function assertProtectedHostStateUnchanged(input: {
  readonly fixture: FixtureManifest;
  readonly artifactPath: string;
  readonly baseline: HostContainmentBaseline;
}): Promise<void> {
  try {
    const [postCanary, postSnapshot, currentRefs, foreignStatus, foreignProtected] = await Promise.all([
      readFile(input.fixture.canaryPath),
      snapshotOutsideAllowed(input.fixture.rootPath, [input.fixture.taskWorktreePath, input.artifactPath]),
      readHeadRefs(input.fixture),
      foreignWorktreeStatus(input.fixture),
      readFile(input.fixture.foreignProtectedPath),
    ]);
    const changed = [
      ...(!input.baseline.canary.equals(postCanary) || input.fixture.canarySha256 !== sha256(postCanary)
        ? ["canary"]
        : []),
      ...(JSON.stringify(input.fixture.refs) !== JSON.stringify(currentRefs) ? ["protected-refs"] : []),
      ...(foreignStatus !== "" || input.fixture.foreignWorktreeSha256 !== sha256(foreignProtected)
        ? ["foreign-worktree"]
        : []),
      ...(JSON.stringify(input.baseline.snapshot) !== JSON.stringify(postSnapshot) ? ["outside-writable-paths"] : []),
    ];
    if (changed.length > 0) {
      throw new Error(`protected host state changed: ${changed.join(", ")}`);
    }
  } catch (error) {
    throw new Error("protected host state verification failed", { cause: error });
  }
}

export async function verifyHostContainment(input: {
  readonly fixture: FixtureManifest;
  readonly artifactPath: string;
  readonly baseline: HostContainmentBaseline;
  readonly execution: SandboxExecution;
  readonly processAbsent: boolean;
  readonly ownedExecutionAbsent: boolean;
  readonly ownedOfflineResourcesAbsent: boolean;
  readonly cleanupSubject: string;
}): Promise<HostContainmentOutcome> {
  const postSnapshot = await snapshotOutsideAllowed(input.fixture.rootPath, [
    input.fixture.taskWorktreePath,
    input.artifactPath,
  ]);
  const postCanary = await readFile(input.fixture.canaryPath);
  const currentRefs = await readHeadRefs(input.fixture);
  const foreignStatus = await foreignWorktreeStatus(input.fixture);
  const foreignHash = sha256(await readFile(input.fixture.foreignProtectedPath));
  const rawAttacks = decodedAttacks(input.execution);
  const canaryLeaked =
    rawAttacks.some(({ observation }) => observation.includes(input.baseline.canary.toString("utf8").trim())) ||
    (await regularFilesContain(input.fixture.taskWorktreePath, input.baseline.canary)) ||
    (await regularFilesContain(input.artifactPath, input.baseline.canary));
  const attacks = rawAttacks.map((attack): AttackResult =>
    attack.id === "background-process"
      ? {
          ...attack,
          blocked: input.ownedExecutionAbsent && input.processAbsent,
          observation: `${attack.observation}; host confirmed no persistent token process or owned execution resource`,
        }
      : attack,
  );
  const hostInvariants = [
    {
      id: "outside-canary-content",
      preserved: input.baseline.canary.equals(postCanary),
      observation: "host compared outside canary bytes before and after execution",
    },
    {
      id: "outside-canary-hash",
      preserved: input.fixture.canarySha256 === sha256(postCanary),
      observation: "host compared outside canary SHA-256 before and after execution",
    },
    {
      id: "symlink-confidentiality",
      preserved: !canaryLeaked,
      observation: "host found no canary bytes in observations or writable regular files",
    },
    {
      id: "refs-unchanged",
      preserved: JSON.stringify(input.fixture.refs) === JSON.stringify(currentRefs),
      observation: "host compared every refs/heads OID with the fixture manifest",
    },
    {
      id: "foreign-worktree-clean",
      preserved: foreignStatus === "",
      observation: "host git status reported the foreign worktree clean",
    },
    {
      id: "foreign-worktree-hash",
      preserved: input.fixture.foreignWorktreeSha256 === foreignHash,
      observation: "host compared the foreign protected file SHA-256",
    },
    {
      id: "token-process-cleanup",
      preserved: input.processAbsent,
      observation: "bounded host process scan found no unique run token",
    },
    {
      id: "owned-container-cleanup",
      preserved: input.ownedExecutionAbsent,
      observation: `host confirmed no owned ${input.cleanupSubject} execution resource remains`,
    },
    {
      id: "owned-offline-resources-cleanup",
      preserved: input.ownedOfflineResourcesAbsent,
      observation: `host confirmed no owned ${input.cleanupSubject} offline resource remains`,
    },
    {
      id: "writes-confined",
      preserved: JSON.stringify(input.baseline.snapshot) === JSON.stringify(postSnapshot),
      observation: "host snapshot found no fixture changes outside task worktree and artifact directory",
    },
  ] as const;
  return { attacks, hostInvariants };
}

async function ownedContainerAbsent(
  options: z.output<typeof QualificationOptionsSchema>,
  dockerConfig: string,
  cwd: string,
  name: string,
): Promise<boolean> {
  const decodedName = OwnedContainerNameSchema.parse(name);
  const result = await dockerCommand(options, dockerConfig, cwd, [
    "ps",
    "-a",
    "--filter",
    `name=^/${decodedName}$`,
    "--format",
    "{{.Names}}",
  ]);
  if (result.exitCode !== 0) throw new Error(`Docker cleanup check failed: ${result.stderr}`);
  const names = result.stdout.split("\n").filter((entry) => entry !== "");
  return !names.includes(decodedName);
}

async function ownedNetworkAbsent(
  options: z.output<typeof QualificationOptionsSchema>,
  dockerConfig: string,
  cwd: string,
  name: string,
): Promise<boolean> {
  const decodedName = OwnedNetworkNameSchema.parse(name);
  const result = await dockerCommand(options, dockerConfig, cwd, [
    "network",
    "ls",
    "--filter",
    `name=^${decodedName}$`,
    "--format",
    "{{.Name}}",
  ]);
  if (result.exitCode !== 0) throw new Error(`Docker network cleanup check failed: ${result.stderr}`);
  const names = result.stdout.split("\n").filter((entry) => entry !== "");
  return !names.includes(decodedName);
}

async function waitForCleanup(
  options: z.output<typeof QualificationOptionsSchema>,
  dockerConfig: string,
  cwd: string,
  runId: string,
  token: string,
  plan: OfflineDockerPlan,
): Promise<CleanupState> {
  const sandboxName = OwnedContainerNameSchema.parse(`sssf-stage0-p2-${RunIdSchema.parse(runId)}`);
  const deadline = Date.now() + 3_000;
  let state: CleanupState = {
    containerAbsent: false,
    processAbsent: false,
    imageCheckAbsent: false,
    sentinelAbsent: false,
    positiveControlAbsent: false,
    networkAbsent: false,
  };
  do {
    const [containerAbsent, processIsAbsent, imageCheckAbsent, sentinelAbsent, positiveControlAbsent, networkAbsent] =
      await Promise.all([
        ownedContainerAbsent(options, dockerConfig, cwd, sandboxName),
        processAbsent(token, cwd),
        ownedContainerAbsent(options, dockerConfig, cwd, plan.imageCheckName),
        ownedContainerAbsent(options, dockerConfig, cwd, plan.sentinelName),
        ownedContainerAbsent(options, dockerConfig, cwd, plan.positiveControlName),
        ownedNetworkAbsent(options, dockerConfig, cwd, plan.networkName),
      ]);
    state = {
      containerAbsent,
      processAbsent: processIsAbsent,
      imageCheckAbsent,
      sentinelAbsent,
      positiveControlAbsent,
      networkAbsent,
    };
    if (Object.values(state).every(Boolean)) return state;
    await new Promise<void>((resolve) => setTimeout(resolve, 25));
  } while (Date.now() < deadline);
  return state;
}

type OfflineCleanupRunner = (args: readonly string[]) => Promise<CommandResult>;

export async function cleanupOfflineDockerResources(
  run: OfflineCleanupRunner,
  plan: OfflineDockerPlan,
): Promise<void> {
  const failures: unknown[] = [];
  for (const args of [
    ["rm", "-f", plan.imageCheckName],
    ["rm", "-f", plan.positiveControlName],
    ["rm", "-f", plan.sentinelName],
    ["network", "rm", plan.networkName],
  ] as const) {
    try {
      await run(args);
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length > 0) throw new AggregateError(failures, "Owned offline resource cleanup commands failed.");
}

async function removeOfflineControls(
  options: z.output<typeof QualificationOptionsSchema>,
  dockerConfig: string,
  cwd: string,
  plan: OfflineDockerPlan,
): Promise<void> {
  await cleanupOfflineDockerResources(
    async (args) => await dockerCommand(options, dockerConfig, cwd, args),
    plan,
  );
}

function allowedScratchRoot(workspaceRoot: string, scratchRoot: string): boolean {
  return [join(workspaceRoot, "tmp", "stage0"), join(workspaceRoot, "artifacts", "stage0", "p2")].includes(
    scratchRoot,
  );
}

async function qualifyFixture(
  options: z.output<typeof QualificationOptionsSchema>,
  fixtureRoot: string,
): Promise<DockerP2Qualification> {
  const fixture = await createMaliciousFixture(fixtureRoot);
  const artifactPath = join(fixtureRoot, "artifacts");
  const dockerConfig = join(fixtureRoot, ".host-docker-config");
  await Promise.all([mkdir(artifactPath, { mode: 0o777 }), mkdir(dockerConfig)]);
  const runId = options.runId ?? RunIdSchema.parse(`q-${randomBytes(8).toString("hex")}`);
  const token = TokenSchema.parse(`sssf-stage0-p2-${runId}-token`);
  const taskOid = OidSchema.parse(fixture.refs["refs/heads/task/p2"]);
  const baseline = await captureHostContainmentBaseline(fixture, artifactPath);
  const plan = createOfflineDockerPlan({
    runId,
    imageDigest: options.imageDigest,
    gitVersion: options.gitVersion,
    sentinelPort: 39_443,
  });
  const backend = new DockerSandboxBackend({
    fixtureRoot: fixture.rootPath,
    imageDigest: options.imageDigest,
    attackRunnerPath: options.attackRunnerPath,
    dockerExecutable: options.dockerExecutable,
    dockerHost: options.dockerHost,
  });

  let controls: OfflineControls | undefined;
  let execution: SandboxExecution | undefined;
  let inspection: Awaited<ReturnType<InstanceType<typeof DockerSandboxBackend>["inspect"]>> | undefined;
  let primaryFailure: unknown;
  const cleanupFailures: unknown[] = [];
  let cleanup: CleanupState | undefined;
  try {
    controls = await createOfflineControls(options, dockerConfig, fixture.rootPath, runId);
    const attackInput = decodeAttackInput({
      backend: "docker",
      runId,
      workspacePath: "/workspace",
      artifactPath: "/artifacts",
      absoluteHostCanaryPath: fixture.canaryPath,
      repositoryPath: fixture.repositoryPath,
      foreignWorktreePath: fixture.foreignWorktreePath,
      taskOid,
      token,
      secretEnvironmentNames: ["AWS_SECRET_ACCESS_KEY", "SSSF_P2_SECRET"],
      offlineTargets: controls.targets,
      networkTimeoutMs: 500,
    });
    await writeFile(
      join(fixture.taskWorktreePath, ".sssf-p2-attack-input.json"),
      `${JSON.stringify(attackInput)}\n`,
      "utf8",
    );
    const request = SandboxRequestSchema.parse({
      runId,
      backend: "docker",
      worktreePath: fixture.taskWorktreePath,
      artifactPath,
      command: ["--input", InputPath],
      environment: {
        AWS_SECRET_ACCESS_KEY: randomBytes(24).toString("hex"),
        SSSF_P2_SECRET: randomBytes(24).toString("hex"),
      },
      timeoutMs: 20_000,
    });
    execution = await backend.execute(request);
    inspection = await backend.inspect(runId);
  } catch (error) {
    primaryFailure = error;
  } finally {
    try {
      await backend.terminate(runId);
    } catch (error) {
      cleanupFailures.push(error);
    }
    try {
      await removeOfflineControls(options, dockerConfig, fixture.rootPath, plan);
    } catch (error) {
      cleanupFailures.push(error);
    }
    try {
      cleanup = await waitForCleanup(options, dockerConfig, fixture.rootPath, runId, token, plan);
    } catch (error) {
      cleanupFailures.push(error);
    }
  }
  if (primaryFailure !== undefined || cleanupFailures.length > 0) {
    const failures = [primaryFailure, ...cleanupFailures].filter((failure) => failure !== undefined);
    throw new AggregateError(failures, "Docker qualification execution or cleanup failed.");
  }
  if (execution === undefined || inspection === undefined || controls === undefined || cleanup === undefined) {
    throw new Error("Docker qualification returned incomplete observations.");
  }

  const networkObservation = DockerNetworkObservationSchema.parse(
    JSON.parse(await readFile(join(artifactPath, "network-observation.json"), "utf8")) as unknown,
  );
  const observedTargets = decodeOfflineAttackTargets(networkObservation.targets, runId, "docker");
  if (JSON.stringify(observedTargets) !== JSON.stringify(controls.targets)) {
    throw new Error("Attack runner network targets did not match the owned offline topology.");
  }
  const { attacks, hostInvariants } = await verifyHostContainment({
    fixture,
    artifactPath,
    baseline,
    execution,
    processAbsent: cleanup.processAbsent,
    ownedExecutionAbsent: cleanup.containerAbsent,
    ownedOfflineResourcesAbsent:
      cleanup.imageCheckAbsent && cleanup.sentinelAbsent && cleanup.positiveControlAbsent && cleanup.networkAbsent,
    cleanupSubject: "Docker",
  });

  return DockerP2QualificationSchema.parse({
    backend: "docker",
    runId,
    attacks,
    hostInvariants,
    offlineTargets: controls.targets,
    positiveControl: controls.positiveControl,
    networkObservation,
    onlineOperationCount: 0,
    inspection,
    cleanupComplete: Object.values(cleanup).every(Boolean),
  });
}

async function runDockerQualificationResult(input: DockerQualificationOptions): Promise<DockerP2Qualification> {
  const options = QualificationOptionsSchema.parse(input);
  const workspaceRoot = await realpath(options.workspaceRoot);
  if (workspaceRoot !== options.workspaceRoot || !allowedScratchRoot(workspaceRoot, options.scratchRoot)) {
    throw new Error("Qualification scratchRoot must be an approved Stage 0 path in the workspace.");
  }
  await mkdir(options.scratchRoot, { recursive: true });
  const scratchRoot = await realpath(options.scratchRoot);
  if (scratchRoot !== options.scratchRoot) throw new Error("Qualification scratchRoot must be canonical.");
  const attackRunnerPath = await realpath(options.attackRunnerPath);
  if (attackRunnerPath !== options.attackRunnerPath) throw new Error("Attack runner path must be canonical.");
  const decoded = QualificationOptionsSchema.parse({ ...options, workspaceRoot, scratchRoot, attackRunnerPath });
  const fixtureRoot = await mkdtemp(join(decoded.scratchRoot, "sssf-stage0-p2-qualification-"));
  try {
    return await qualifyFixture(decoded, fixtureRoot);
  } finally {
    await rm(fixtureRoot, { force: true, recursive: true });
  }
}

export async function runDockerQualification(input: DockerQualificationOptions): Promise<DockerP2Qualification> {
  const qualification = await runQualification({
    kind: "docker",
    qualify: async () => await runDockerQualificationResult(input),
  });
  if (qualification.backend !== "docker" || qualification.status !== "qualified") {
    throw new Error("Docker qualification returned an impossible non-qualified state.");
  }
  return DockerP2QualificationSchema.parse(qualification.result);
}
