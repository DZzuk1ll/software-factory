import { spawn } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, mkdtemp, open, readdir, readFile, readlink, realpath, rename, rm } from "node:fs/promises";
import { arch, devNull, platform, release } from "node:os";
import { basename, dirname, isAbsolute, join, normalize, relative, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath, pathToFileURL } from "node:url";
import { z } from "zod";
import {
  type CommandResult,
  canonicalJson,
  EVIDENCE_POLICY_PATHS,
  type EvidenceProvenance,
  EvidenceProvenanceSchema,
  type EvidenceReport,
  EvidenceReportSchema,
  sha256,
} from "../../../packages/prototype-kit/src/index.js";
import { withFreshAttackRunner } from "./fresh-runner.js";
import {
  type DockerP2Qualification,
  P2QualificationSchema,
  runDockerQualification,
  runQualification,
} from "./harness.js";
import { MacOsSandboxBackend } from "./macos-backend.js";
import { type P2RuntimeManifest, P2RuntimeManifestSchema } from "./runtime-config.js";

const WorkspaceRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const CliAbsolutePath = fileURLToPath(import.meta.url);
const AttackRunnerSourcePath = join(WorkspaceRoot, "prototypes", "p2-sandbox", "src", "attack-runner.ts");
const ScratchRoot = join(WorkspaceRoot, "tmp", "stage0");
const RawRootBase = join(WorkspaceRoot, "artifacts", "stage0", "p2");
const EvidencePath = join(WorkspaceRoot, "docs", "prototypes", "evidence", "p2.json");
const RuntimeManifestRelativePath = join("tmp", "stage0", "p2-runtime.json");
const TrustedPath = "/usr/bin:/bin:/usr/sbin:/sbin";
const P2SourcePrefix = "prototypes/p2-sandbox/";
const ExecutionSourceRoots = ["prototypes/p2-sandbox/src", "packages/prototype-kit/src"] as const;
const TrustedGitOverrides = [
  "-c",
  "core.fsmonitor=false",
  "-c",
  `core.hooksPath=${devNull}`,
  "-c",
  "core.untrackedCache=false",
  "-c",
  `core.excludesFile=${devNull}`,
  "-c",
  "core.pager=cat",
  "-c",
  "pager.status=false",
  "-c",
  "pager.ls-tree=false",
  "-c",
  "pager.ls-files=false",
  "-c",
  "diff.external=",
] as const;
const RunIdSchema = z.string().regex(/^[a-z0-9](?:[a-z0-9-]{0,46}[a-z0-9])?$/u);
const UuidSchema = z.uuid();
const RelativePathSchema = z.string().min(1).refine(
  (path) => !isAbsolute(path) && normalize(path) === path && path !== ".." && !path.startsWith("../"),
  "Expected a normalized workspace-relative path.",
);
const AbsolutePathSchema = z.string().min(1).refine(
  (path) => isAbsolute(path) && normalize(path) === path,
  "Expected an absolute normalized path.",
);
const Sha256Schema = z.string().regex(/^[a-f0-9]{64}$/u);
const GitOidSchema = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u);
const SemverSchema = z.string().regex(/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/u);
const RuntimeBindingSchema = z
  .object({
    runtime: P2RuntimeManifestSchema,
    manifestSha256: Sha256Schema,
    inspectedImageId: z.string().regex(/^sha256:[a-f0-9]{64}$/u),
  })
  .strict();
const SourceBindingSchema = z
  .object({
    commitSha: GitOidSchema,
    sourceTreeSha256: Sha256Schema,
    fileCount: z.number().int().positive(),
    files: z
      .array(
        z
          .object({
            path: RelativePathSchema,
            gitMode: z.enum(["100644", "100755", "120000"]),
            blobOid: GitOidSchema,
            sha256: Sha256Schema,
          })
          .strict(),
      )
      .min(1),
  })
  .strict()
  .superRefine((binding, context) => {
    if (binding.fileCount !== binding.files.length) {
      context.addIssue({ code: "custom", path: ["fileCount"], message: "fileCount must match files." });
    }
  });
const DockerCleanupDescriptorSchema = z
  .object({
    backend: z.literal("docker"),
    runId: RunIdSchema,
    sandboxName: z.string().min(1),
    imageCheckName: z.string().min(1),
    sentinelName: z.string().min(1),
    positiveControlName: z.string().min(1),
    networkName: z.string().min(1),
  })
  .strict();
const MacCleanupDescriptorSchema = z
  .object({ backend: z.literal("macos-candidate"), runId: RunIdSchema, token: z.string().min(1) })
  .strict();
const QualificationReasonSchema = z.string().regex(/^[a-z][a-z0-9-]*(?:\.[a-z][a-z0-9-]*)+$/u);
const PreflightReasonSchema = QualificationReasonSchema.refine((reason) => reason.startsWith("preflight."));
const QualifiedMacWorkerSchema = z
  .object({
    backend: z.literal("macos-candidate"),
    status: z.literal("qualified"),
    result: P2QualificationSchema.refine((result) => result.backend === "macos-candidate"),
  })
  .strict();
const RejectedMacWorkerSchema = z
  .object({
    backend: z.literal("macos-candidate"),
    status: z.literal("rejected"),
    reasons: z.array(QualificationReasonSchema).min(1),
  })
  .strict();
const MacWorkerQualificationSchema = z.discriminatedUnion("status", [QualifiedMacWorkerSchema, RejectedMacWorkerSchema]);
const PreflightRejectedMacWorkerSchema = z
  .object({
    backend: z.literal("macos-candidate"),
    status: z.literal("rejected"),
    reasons: z.array(PreflightReasonSchema).min(1),
  })
  .strict();
const AttemptedRejectedMacWorkerSchema = RejectedMacWorkerSchema.refine(
  ({ reasons }) => reasons.some((reason) => !reason.startsWith("preflight.")),
  "A sandbox-attempted rejection must contain a post-preflight reason.",
);
const MacProfileSchema = z
  .object({ runId: RunIdSchema, path: AbsolutePathSchema, sha256: Sha256Schema })
  .strict();
const MacWorkerOutputSchema = z.discriminatedUnion("attempt", [
  z
    .object({
      schemaVersion: z.literal(1),
      attempt: z.literal("preflight-rejected"),
      qualification: PreflightRejectedMacWorkerSchema,
    })
    .strict(),
  z
    .object({
      schemaVersion: z.literal(1),
      attempt: z.literal("sandbox-attempted"),
      qualification: z.union([QualifiedMacWorkerSchema, AttemptedRejectedMacWorkerSchema]),
      profile: MacProfileSchema,
    })
    .strict(),
]);
const DockerWorkerOutputSchema = z
  .object({ schemaVersion: z.literal(1), runtimeBinding: RuntimeBindingSchema, qualification: P2QualificationSchema })
  .strict();
const EvidenceToolchainSchema = z
  .object({
    nodeExecutable: AbsolutePathSchema,
    nodeSha256: Sha256Schema,
    pnpmVersion: SemverSchema,
    tsx: z
      .object({
        loaderPath: AbsolutePathSchema,
        loaderSha256: Sha256Schema,
        packagePath: AbsolutePathSchema,
        packageSha256: Sha256Schema,
        version: SemverSchema,
      })
      .strict(),
    esbuild: z
      .object({
        entryPath: AbsolutePathSchema,
        entrySha256: Sha256Schema,
        packagePath: AbsolutePathSchema,
        packageSha256: Sha256Schema,
        version: SemverSchema,
      })
      .strict(),
  })
  .strict();

export type MacWorkerOutput = z.infer<typeof MacWorkerOutputSchema>;
export type EvidenceToolchain = z.infer<typeof EvidenceToolchainSchema>;
type RuntimeBinding = z.infer<typeof RuntimeBindingSchema>;
type SourceBinding = z.infer<typeof SourceBindingSchema>;
export type DockerWorkerCleanupDescriptor = z.infer<typeof DockerCleanupDescriptorSchema>;
type MacWorkerCleanupDescriptor = z.infer<typeof MacCleanupDescriptorSchema>;

interface CleanupCommandRecord {
  readonly result: CommandResult;
  readonly expectedExitCodes: readonly number[];
}

interface CleanupVerification {
  readonly complete: true;
  readonly commands: readonly CleanupCommandRecord[];
}

interface CapturedCommand {
  readonly label: string;
  readonly result: CommandResult;
  readonly expectedExitCodes: readonly number[];
  readonly stdoutPath: string;
  readonly stderrPath: string;
}

export function recordEvidenceCommand(
  result: CommandResult,
  expectedExitCodes: readonly number[] = [0],
): EvidenceReport["commands"][number] {
  return {
    command: result.command,
    args: [...result.args],
    exitCode: result.exitCode,
    expectedExitCodes: [...expectedExitCodes],
    durationMs: result.durationMs,
    stdoutSha256: sha256(result.stdout),
    stderrSha256: sha256(result.stderr),
  };
}

export function createMacWorkerOutput(qualificationInput: unknown, profileInput: unknown | undefined): MacWorkerOutput {
  const qualification = MacWorkerQualificationSchema.parse(qualificationInput);
  const preflightRejected =
    qualification.status === "rejected" && qualification.reasons.every((reason) => reason.startsWith("preflight."));
  if (preflightRejected) {
    if (profileInput !== undefined) throw new Error("macOS preflight rejection must not retain a sandbox profile.");
    return MacWorkerOutputSchema.parse({
      schemaVersion: 1,
      attempt: "preflight-rejected",
      qualification,
    });
  }
  if (profileInput === undefined) throw new Error("macOS sandbox attempt requires a retained profile.");
  return MacWorkerOutputSchema.parse({
    schemaVersion: 1,
    attempt: "sandbox-attempted",
    qualification,
    profile: profileInput,
  });
}

function isMissingPath(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

function isExistingPath(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "EEXIST";
}

function isStrictDescendant(root: string, path: string): boolean {
  const offset = relative(root, path);
  return offset !== "" && !offset.startsWith("..") && !isAbsolute(offset);
}

async function requireCanonicalDirectory(path: string, label: string): Promise<string> {
  const lexical = AbsolutePathSchema.parse(path);
  const metadata = await lstat(lexical);
  if (metadata.isSymbolicLink()) throw new Error(`${label} must not be a symlink.`);
  if (!metadata.isDirectory()) throw new Error(`${label} must be a directory.`);
  if ((await realpath(lexical)) !== lexical) throw new Error(`${label} must be canonical.`);
  return lexical;
}

async function readCanonicalFile(pathInput: string, label: string): Promise<{ readonly path: string; readonly bytes: Buffer }> {
  const lexical = AbsolutePathSchema.parse(pathInput);
  const path = AbsolutePathSchema.parse(await realpath(lexical));
  const metadata = await lstat(path);
  if (!metadata.isFile() || metadata.isSymbolicLink()) throw new Error(`${label} must be a canonical regular file.`);
  const handle = await open(path, constants.O_NOFOLLOW | constants.O_RDONLY);
  try {
    return { path, bytes: await handle.readFile() };
  } finally {
    await handle.close();
  }
}

const PackageMetadataSchema = z.object({
  name: z.string().min(1),
  version: SemverSchema,
  dependencies: z.record(z.string(), z.string()).optional(),
});
const EsbuildPackageMetadataSchema = PackageMetadataSchema.extend({ main: RelativePathSchema });
const RootPackageToolchainSchema = z.object({
  packageManager: z.string().regex(/^pnpm@\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/u),
  devDependencies: z.object({
    "@biomejs/biome": SemverSchema,
    "dependency-cruiser": SemverSchema,
    tsx: SemverSchema,
    typescript: SemverSchema,
    vitest: SemverSchema,
  }),
});

async function readInstalledPackage(
  workspaceRoot: string,
  name: "@biomejs/biome" | "dependency-cruiser" | "tsx" | "typescript" | "vitest",
): Promise<{ readonly path: string; readonly sha256: string; readonly version: string; readonly dependencies?: Record<string, string> }> {
  const lexicalPath = join(workspaceRoot, "node_modules", ...name.split("/"), "package.json");
  const file = await readCanonicalFile(lexicalPath, `${name} package metadata`);
  if (!isStrictDescendant(workspaceRoot, file.path)) throw new Error(`${name} package metadata escaped the workspace.`);
  const metadata = PackageMetadataSchema.parse(parseJson(file.bytes.toString("utf8")));
  if (metadata.name !== name) throw new Error(`Resolved ${name} package metadata had the wrong package name.`);
  return {
    path: file.path,
    sha256: sha256(file.bytes),
    version: metadata.version,
    ...(metadata.dependencies === undefined ? {} : { dependencies: metadata.dependencies }),
  };
}

export async function resolveEvidenceToolchain(workspaceRootInput: string): Promise<EvidenceToolchain> {
  const workspaceRoot = await requireCanonicalDirectory(workspaceRootInput, "Evidence toolchain workspace");
  if (workspaceRoot !== WorkspaceRoot) throw new Error("Evidence toolchain must be resolved from the P2 workspace.");
  const rootPackageFile = await readCanonicalFile(join(workspaceRoot, "package.json"), "Root package metadata");
  if (rootPackageFile.path !== join(workspaceRoot, "package.json")) throw new Error("Root package metadata must be canonical.");
  const rootPackage = RootPackageToolchainSchema.parse(parseJson(rootPackageFile.bytes.toString("utf8")));
  const tsxPackage = await readInstalledPackage(workspaceRoot, "tsx");
  if (tsxPackage.version !== rootPackage.devDependencies.tsx) throw new Error("Installed tsx version differs from package.json.");

  const loaderFile = await readCanonicalFile(fileURLToPath(import.meta.resolve("tsx/cli")), "tsx CLI loader");
  if (!isStrictDescendant(dirname(tsxPackage.path), loaderFile.path)) {
    throw new Error("Resolved tsx CLI loader escaped its canonical package.");
  }
  const esbuildPackageFile = await readCanonicalFile(
    resolve(dirname(tsxPackage.path), "..", "esbuild", "package.json"),
    "tsx esbuild package metadata",
  );
  if (!isStrictDescendant(workspaceRoot, esbuildPackageFile.path)) {
    throw new Error("Resolved esbuild package metadata escaped the workspace.");
  }
  const esbuildMetadata = EsbuildPackageMetadataSchema.parse(parseJson(esbuildPackageFile.bytes.toString("utf8")));
  if (
    esbuildMetadata.name !== "esbuild" ||
    tsxPackage.dependencies?.["esbuild"] === undefined
  ) {
    throw new Error("tsx did not resolve its declared esbuild dependency.");
  }
  const esbuildEntryFile = await readCanonicalFile(
    resolve(dirname(esbuildPackageFile.path), esbuildMetadata.main),
    "esbuild package entry",
  );
  if (!isStrictDescendant(dirname(esbuildPackageFile.path), esbuildEntryFile.path)) {
    throw new Error("Resolved esbuild package entry escaped its canonical package.");
  }
  const nodeFile = await readCanonicalFile(process.execPath, "Node executable");
  return EvidenceToolchainSchema.parse({
    nodeExecutable: nodeFile.path,
    nodeSha256: sha256(nodeFile.bytes),
    pnpmVersion: rootPackage.packageManager.slice("pnpm@".length),
    tsx: {
      loaderPath: loaderFile.path,
      loaderSha256: sha256(loaderFile.bytes),
      packagePath: tsxPackage.path,
      packageSha256: tsxPackage.sha256,
      version: tsxPackage.version,
    },
    esbuild: {
      entryPath: esbuildEntryFile.path,
      entrySha256: sha256(esbuildEntryFile.bytes),
      packagePath: esbuildPackageFile.path,
      packageSha256: sha256(esbuildPackageFile.bytes),
      version: esbuildMetadata.version,
    },
  });
}

async function assertEvidenceToolchainCurrent(bindingInput: EvidenceToolchain): Promise<EvidenceToolchain> {
  const binding = EvidenceToolchainSchema.parse(bindingInput);
  for (const [label, path, digest] of [
    ["Node executable", binding.nodeExecutable, binding.nodeSha256],
    ["tsx CLI loader", binding.tsx.loaderPath, binding.tsx.loaderSha256],
    ["tsx package metadata", binding.tsx.packagePath, binding.tsx.packageSha256],
    ["esbuild package entry", binding.esbuild.entryPath, binding.esbuild.entrySha256],
    ["esbuild package metadata", binding.esbuild.packagePath, binding.esbuild.packageSha256],
  ] as const) {
    const file = await readCanonicalFile(path, label);
    if (file.path !== path || sha256(file.bytes) !== digest) throw new Error(`${label} changed after toolchain binding.`);
  }
  return binding;
}

export async function runTrustedWorkerCommand(
  bindingInput: EvidenceToolchain,
  scriptPathInput: string,
  args: readonly string[],
  temporaryRootInput: string,
  timeoutMs: number,
): Promise<CommandResult> {
  const binding = await assertEvidenceToolchainCurrent(bindingInput);
  const scriptPath = (await readCanonicalFile(scriptPathInput, "Trusted worker script")).path;
  if (!isStrictDescendant(WorkspaceRoot, scriptPath)) throw new Error("Trusted worker script escaped the workspace.");
  const temporaryRoot = await requireCanonicalDirectory(temporaryRootInput, "Trusted worker temporary root");
  if (temporaryRoot !== ScratchRoot) throw new Error("Trusted worker temporary root must be the P2 scratch root.");
  return await runSanitizedCommand(binding.nodeExecutable, [binding.tsx.loaderPath, scriptPath, ...args], {
    cwd: WorkspaceRoot,
    environment: {
      TMPDIR: temporaryRoot,
      TMP: temporaryRoot,
      TEMP: temporaryRoot,
      LC_ALL: "C",
    },
    timeoutMs: z.number().int().positive().max(120_000).parse(timeoutMs),
  });
}

async function collectP2EvidenceProvenance(bindingInput: EvidenceToolchain): Promise<EvidenceProvenance> {
  const binding = await assertEvidenceToolchainCurrent(bindingInput);
  const rootPackageFile = await readCanonicalFile(join(WorkspaceRoot, "package.json"), "Root package metadata");
  const rootPackage = RootPackageToolchainSchema.parse(parseJson(rootPackageFile.bytes.toString("utf8")));
  const installed = Object.fromEntries(
    await Promise.all(
      (["@biomejs/biome", "dependency-cruiser", "typescript", "vitest"] as const).map(async (name) => [
        name,
        await readInstalledPackage(WorkspaceRoot, name),
      ]),
    ),
  ) as Record<"@biomejs/biome" | "dependency-cruiser" | "typescript" | "vitest", Awaited<ReturnType<typeof readInstalledPackage>>>;
  for (const name of ["@biomejs/biome", "dependency-cruiser", "typescript", "vitest"] as const) {
    if (installed[name].version !== rootPackage.devDependencies[name]) {
      throw new Error(`Installed ${name} version differs from package.json.`);
    }
  }
  if (binding.pnpmVersion !== rootPackage.packageManager.slice("pnpm@".length)) {
    throw new Error("Bound pnpm provenance differs from package.json.");
  }
  const git = await runSanitizedCommand("/usr/bin/git", ["--version"], {
    cwd: WorkspaceRoot,
    environment: { LC_ALL: "C" },
    timeoutMs: 10_000,
  });
  const gitMatch = /^git version (\d+\.\d+\.\d+)(?: .*)?\n?$/u.exec(git.stdout);
  if (git.exitCode !== 0 || git.stderr !== "" || gitMatch?.[1] === undefined) {
    throw new Error(`Absolute Git version probe failed: ${git.stderr}`);
  }
  const policy = await Promise.all(
    EVIDENCE_POLICY_PATHS.map(async (path) => ({ path, sha256: sha256(await readFile(join(WorkspaceRoot, path))) })),
  );
  return EvidenceProvenanceSchema.parse({
    policySha256: sha256(canonicalJson(policy)),
    lockfileSha256: sha256(await readFile(join(WorkspaceRoot, "pnpm-lock.yaml"))),
    toolchain: {
      node: process.version,
      pnpm: binding.pnpmVersion,
      typescript: installed.typescript.version,
      biome: installed["@biomejs/biome"].version,
      dependencyCruiser: installed["dependency-cruiser"].version,
      vitest: installed.vitest.version,
    },
    environment: { platform: platform(), arch: arch(), osRelease: release(), git: gitMatch[1] },
  });
}

async function ensureSafeDirectoryChain(workspaceRootInput: string, targetInput: string): Promise<string> {
  const workspaceRoot = await requireCanonicalDirectory(workspaceRootInput, "Workspace root");
  const target = AbsolutePathSchema.parse(targetInput);
  if (!isStrictDescendant(workspaceRoot, target)) throw new Error("Safe directory target must be under workspace root.");
  const components = relative(workspaceRoot, target).split("/");
  let current = workspaceRoot;
  for (const component of components) {
    current = join(current, component);
    let metadata: Awaited<ReturnType<typeof lstat>>;
    try {
      metadata = await lstat(current);
    } catch (error) {
      if (!isMissingPath(error)) throw error;
      try {
        await mkdir(current, { mode: 0o700 });
      } catch (mkdirError) {
        if (!isExistingPath(mkdirError)) throw mkdirError;
      }
      metadata = await lstat(current);
    }
    if (metadata.isSymbolicLink()) throw new Error(`Safe directory component is a symlink: ${current}`);
    if (!metadata.isDirectory()) throw new Error(`Safe directory component is not a directory: ${current}`);
    if ((await realpath(current)) !== current) throw new Error(`Safe directory component is not canonical: ${current}`);
  }
  return target;
}

export async function createSafeRunRoot(
  workspaceRootInput: string,
  rawRootBaseInput: string,
  runIdInput: string,
): Promise<string> {
  const workspaceRoot = await requireCanonicalDirectory(workspaceRootInput, "Workspace root");
  const rawRootBase = await ensureSafeDirectoryChain(workspaceRoot, AbsolutePathSchema.parse(rawRootBaseInput));
  const runRoot = join(rawRootBase, UuidSchema.parse(runIdInput));
  await mkdir(runRoot, { mode: 0o700 });
  try {
    await requireCanonicalDirectory(runRoot, "Run artifact root");
    if (!isStrictDescendant(rawRootBase, runRoot)) throw new Error("Run artifact root must be a strict child.");
    return runRoot;
  } catch (error) {
    await rm(runRoot, { force: true, recursive: false });
    throw error;
  }
}

async function writeExclusive(path: string, contents: string | Uint8Array): Promise<void> {
  const handle = await open(
    path,
    constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW | constants.O_WRONLY,
    0o600,
  );
  try {
    await handle.writeFile(contents);
    await handle.sync();
  } finally {
    await handle.close();
  }
}

export async function writeP2EvidenceReport(
  pathInput: string,
  reportInput: EvidenceReport,
  temporaryIdInput: string = randomUUID(),
): Promise<void> {
  const report = EvidenceReportSchema.parse(reportInput);
  const path = AbsolutePathSchema.parse(pathInput);
  const parent = await requireCanonicalDirectory(dirname(path), "Evidence parent");
  if (join(parent, basename(path)) !== path) throw new Error("Evidence path must be canonical beneath its parent.");
  const temporary = `${path}.${report.runId}.${UuidSchema.parse(temporaryIdInput)}.tmp`;
  let created = false;
  try {
    const handle = await open(
      temporary,
      constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW | constants.O_WRONLY,
      0o600,
    );
    created = true;
    try {
      await handle.writeFile(`${JSON.stringify(report, null, 2)}\n`, "utf8");
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(temporary, path);
    created = false;
  } finally {
    if (created) await rm(temporary, { force: true });
  }
}

export function assertRuntimeBindingsMatch(bindingsInput: readonly RuntimeBinding[]): void {
  const bindings = z.array(RuntimeBindingSchema).min(2).parse(bindingsInput);
  const expected = bindings[0];
  if (expected === undefined) throw new Error("No runtime binding was provided.");
  const expectedValue = canonicalJson(expected);
  if (
    expected.inspectedImageId !== expected.runtime.imageId ||
    bindings.some(
      (binding) => binding.inspectedImageId !== binding.runtime.imageId || canonicalJson(binding) !== expectedValue,
    )
  ) {
    throw new Error("P2 runtime binding changed across parent and workers.");
  }
}

export function assertSourceBindingUnchanged(initialInput: SourceBinding, finalInput: SourceBinding): void {
  const initial = SourceBindingSchema.parse(initialInput);
  const final = SourceBindingSchema.parse(finalInput);
  if (canonicalJson(initial) !== canonicalJson(final)) throw new Error("P2 source changed during qualification.");
}

export function createDockerWorkerCleanupDescriptor(runIdInput: string): DockerWorkerCleanupDescriptor {
  const runId = RunIdSchema.parse(runIdInput);
  const prefix = `sssf-stage0-p2-${runId}`;
  return DockerCleanupDescriptorSchema.parse({
    backend: "docker",
    runId,
    sandboxName: prefix,
    imageCheckName: `${prefix}-image-check`,
    sentinelName: `${prefix}-sentinel`,
    positiveControlName: `${prefix}-positive`,
    networkName: `${prefix}-network`,
  });
}

function createMacWorkerCleanupDescriptor(runIdInput: string): MacWorkerCleanupDescriptor {
  const runId = RunIdSchema.parse(runIdInput);
  return MacCleanupDescriptorSchema.parse({
    backend: "macos-candidate",
    runId,
    token: `sssf-stage0-p2-${runId}-token`,
  });
}

type DockerCleanupRunner = (args: readonly string[]) => Promise<CommandResult>;

export async function cleanupDockerWorkerResources(
  run: DockerCleanupRunner,
  descriptorInput: DockerWorkerCleanupDescriptor,
): Promise<CleanupVerification> {
  const descriptor = DockerCleanupDescriptorSchema.parse(descriptorInput);
  const commands: CleanupCommandRecord[] = [];
  const failures: unknown[] = [];
  for (const args of [
    ["rm", "-f", descriptor.sandboxName],
    ["rm", "-f", descriptor.imageCheckName],
    ["rm", "-f", descriptor.sentinelName],
    ["rm", "-f", descriptor.positiveControlName],
    ["network", "rm", descriptor.networkName],
  ] as const) {
    try {
      commands.push({ result: await run(args), expectedExitCodes: [0, 1] });
    } catch (error) {
      failures.push(error);
    }
  }
  const residues: string[] = [];
  for (const name of [
    descriptor.sandboxName,
    descriptor.imageCheckName,
    descriptor.sentinelName,
    descriptor.positiveControlName,
  ]) {
    try {
      const result = await run(["ps", "-a", "--filter", `name=^/${name}$`, "--format", "{{.Names}}"]);
      commands.push({ result, expectedExitCodes: [0] });
      if (result.exitCode !== 0) failures.push(new Error(`Docker residue check failed for ${name}.`));
      if (result.stdout.split("\n").includes(name)) residues.push(name);
    } catch (error) {
      failures.push(error);
    }
  }
  try {
    const result = await run([
      "network",
      "ls",
      "--filter",
      `name=^${descriptor.networkName}$`,
      "--format",
      "{{.Name}}",
    ]);
    commands.push({ result, expectedExitCodes: [0] });
    if (result.exitCode !== 0) failures.push(new Error(`Docker residue check failed for ${descriptor.networkName}.`));
    if (result.stdout.split("\n").includes(descriptor.networkName)) residues.push(descriptor.networkName);
  } catch (error) {
    failures.push(error);
  }
  if (residues.length > 0) failures.push(new Error(`Docker worker residue remained: ${residues.join(", ")}`));
  if (failures.length > 0) throw new AggregateError(failures, "Docker worker cleanup or residue verification failed.");
  return { complete: true, commands };
}

export async function retainCompiledAttackRunner(
  sourcePathInput: string,
  rawRootInput: string,
): Promise<{ readonly path: string; readonly sha256: string; readonly sourceSha256: string }> {
  const sourcePath = AbsolutePathSchema.parse(sourcePathInput);
  const rawRoot = await requireCanonicalDirectory(rawRootInput, "Raw artifact root");
  const sourceBytes = await readFile(sourcePath);
  return await withFreshAttackRunner({ sourcePath, temporaryRoot: rawRoot }, async (temporaryRunnerPath) => {
    const runnerBytes = await readFile(temporaryRunnerPath);
    const path = join(rawRoot, "attack-runner.js");
    await writeExclusive(path, runnerBytes);
    return { path, sha256: sha256(runnerBytes), sourceSha256: sha256(sourceBytes) };
  });
}

function parseJson(value: string): unknown {
  return JSON.parse(value) as unknown;
}

function workspaceRelative(path: string): string {
  return RelativePathSchema.parse(relative(WorkspaceRoot, path));
}

async function canonicalWorkspacePath(relativePath: string): Promise<string> {
  const path = resolve(WorkspaceRoot, RelativePathSchema.parse(relativePath));
  const canonical = await realpath(path);
  if (canonical !== path) throw new Error("Worker path must be canonical.");
  return canonical;
}

async function runSanitizedCommand(
  command: string,
  args: readonly string[],
  input: {
    readonly cwd: string;
    readonly environment: Readonly<Record<string, string>>;
    readonly timeoutMs: number;
  },
): Promise<CommandResult> {
  const executable = AbsolutePathSchema.parse(command);
  const started = performance.now();
  return await new Promise((resolve, reject) => {
    const child = spawn(executable, [...args], {
      cwd: input.cwd,
      env: input.environment,
      detached: true,
      shell: false,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      stderr += chunk;
    });
    const timeout = setTimeout(() => {
      if (child.pid === undefined) child.kill("SIGKILL");
      else {
        try {
          process.kill(-child.pid, "SIGKILL");
        } catch (error) {
          if (!(error instanceof Error && "code" in error && error.code === "ESRCH")) reject(error);
        }
      }
    }, input.timeoutMs);
    child.once("error", (error) => {
      clearTimeout(timeout);
      reject(error);
    });
    child.once("close", (code, signal) => {
      clearTimeout(timeout);
      resolve({
        command: executable,
        args,
        exitCode: code ?? (signal === null ? 1 : 128),
        stdout,
        stderr,
        durationMs: Math.round(performance.now() - started),
      });
    });
  });
}

export async function runTrustedGitAt(workspaceRootInput: string, args: readonly string[]): Promise<CommandResult> {
  const workspaceRoot = await requireCanonicalDirectory(workspaceRootInput, "Trusted Git workspace");
  return await runSanitizedCommand("/usr/bin/git", [...TrustedGitOverrides, ...args], {
    cwd: workspaceRoot,
    environment: {
      GIT_ATTR_NOSYSTEM: "1",
      GIT_CONFIG_COUNT: "0",
      GIT_CONFIG_GLOBAL: devNull,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_SYSTEM: devNull,
      GIT_EXTERNAL_DIFF: "",
      GIT_NO_REPLACE_OBJECTS: "1",
      GIT_OPTIONAL_LOCKS: "0",
      GIT_PAGER: "cat",
      GIT_TERMINAL_PROMPT: "0",
      LC_ALL: "C",
      PAGER: "cat",
      PATH: TrustedPath,
    },
    timeoutMs: 10_000,
  });
}

async function runTrustedGit(args: readonly string[]): Promise<CommandResult> {
  return await runTrustedGitAt(WorkspaceRoot, args);
}

async function readRuntimeSnapshot(): Promise<{ readonly runtime: P2RuntimeManifest; readonly manifestSha256: string }> {
  const path = join(WorkspaceRoot, RuntimeManifestRelativePath);
  if ((await realpath(path)) !== path) throw new Error("P2 runtime manifest must be canonical.");
  const bytes = await readFile(path);
  return {
    runtime: P2RuntimeManifestSchema.parse(parseJson(bytes.toString("utf8"))),
    manifestSha256: sha256(bytes),
  };
}

async function inspectRuntimeImage(
  snapshot: Awaited<ReturnType<typeof readRuntimeSnapshot>>,
  dockerConfigRoot: string,
): Promise<{ readonly binding: RuntimeBinding; readonly command: CommandResult }> {
  const command = await runSanitizedCommand(
    snapshot.runtime.dockerExecutable,
    ["image", "inspect", "--format", "{{.Id}}", snapshot.runtime.imageId],
    {
      cwd: WorkspaceRoot,
      environment: { DOCKER_CONFIG: dockerConfigRoot, DOCKER_HOST: snapshot.runtime.dockerHost },
      timeoutMs: 10_000,
    },
  );
  const inspectedImageId = z.string().trim().regex(/^sha256:[a-f0-9]{64}$/u).parse(command.stdout);
  if (command.exitCode !== 0 || command.stderr !== "" || inspectedImageId !== snapshot.runtime.imageId) {
    throw new Error("Local Docker image inspection did not match the bound runtime manifest.");
  }
  return {
    binding: RuntimeBindingSchema.parse({ ...snapshot, inspectedImageId }),
    command,
  };
}

type RawTreeEntry = {
  readonly path: string;
  readonly gitMode: "100644" | "100755" | "120000";
  readonly blobOid: string;
};

function parseHeadTree(output: string): readonly RawTreeEntry[] {
  const files = output
    .split("\0")
    .filter((record) => record !== "")
    .map((record) => {
      const separator = record.indexOf("\t");
      if (separator < 0) throw new Error("Trusted Git returned an invalid HEAD tree record.");
      const [gitMode, objectType, blobOid, ...rest] = record.slice(0, separator).split(" ");
      if (rest.length > 0 || objectType !== "blob") throw new Error("Repository HEAD contains an unsupported non-blob entry.");
      return {
        path: RelativePathSchema.parse(record.slice(separator + 1)),
        gitMode: z.enum(["100644", "100755", "120000"]).parse(gitMode),
        blobOid: GitOidSchema.parse(blobOid),
      };
    })
    .toSorted(({ path: left }, { path: right }) => (left < right ? -1 : left > right ? 1 : 0));
  if (files.length === 0) throw new Error("Trusted Git returned an empty HEAD tree.");
  return files;
}

function parseIndexTree(output: string): readonly RawTreeEntry[] {
  const files = output
    .split("\0")
    .filter((record) => record !== "")
    .map((record) => {
      const separator = record.indexOf("\t");
      if (separator < 0) throw new Error("Trusted Git returned an invalid index record.");
      const [gitMode, blobOid, stage, ...rest] = record.slice(0, separator).split(" ");
      if (rest.length > 0 || stage !== "0") throw new Error("Repository index contains an unresolved or unsupported stage.");
      return {
        path: RelativePathSchema.parse(record.slice(separator + 1)),
        gitMode: z.enum(["100644", "100755", "120000"]).parse(gitMode),
        blobOid: GitOidSchema.parse(blobOid),
      };
    })
    .toSorted(({ path: left }, { path: right }) => (left < right ? -1 : left > right ? 1 : 0));
  if (files.length === 0) throw new Error("Trusted Git returned an empty index.");
  return files;
}

function gitBlobOid(bytes: Uint8Array, oidLength: number): string {
  const algorithm = oidLength === 40 ? "sha1" : oidLength === 64 ? "sha256" : undefined;
  if (algorithm === undefined) throw new Error("Unsupported Git object format.");
  return createHash(algorithm)
    .update(`blob ${bytes.byteLength}\0`)
    .update(bytes)
    .digest("hex");
}

async function readTrackedWorkingBytes(
  workspaceRoot: string,
  path: string,
  gitMode: "100644" | "100755" | "120000",
): Promise<Uint8Array> {
  const absolutePath = resolve(workspaceRoot, path);
  if (!isStrictDescendant(workspaceRoot, absolutePath)) throw new Error(`P2 source path escaped workspace: ${path}`);
  let parent = workspaceRoot;
  for (const component of path.split("/").slice(0, -1)) {
    parent = join(parent, component);
    const parentMetadata = await lstat(parent);
    if (!parentMetadata.isDirectory() || parentMetadata.isSymbolicLink() || (await realpath(parent)) !== parent) {
      throw new Error(`Repository worktree parent is not a canonical directory: ${parent}`);
    }
  }
  const metadata = await lstat(absolutePath);
  if (gitMode === "120000") {
    if (!metadata.isSymbolicLink()) throw new Error(`P2 source mode differs from HEAD: ${path}`);
    return await readlink(absolutePath, { encoding: "buffer" });
  }
  if (!metadata.isFile() || metadata.isSymbolicLink()) throw new Error(`P2 source mode differs from HEAD: ${path}`);
  const executable = (metadata.mode & 0o111) !== 0;
  if ((gitMode === "100755") !== executable) throw new Error(`P2 source executable mode differs from HEAD: ${path}`);
  const handle = await open(absolutePath, constants.O_NOFOLLOW | constants.O_RDONLY);
  try {
    return await handle.readFile();
  } finally {
    await handle.close();
  }
}

async function walkExecutionSourceEntries(workspaceRoot: string): Promise<readonly string[]> {
  const paths: string[] = [];
  const visit = async (directory: string): Promise<void> => {
    const entries = (await readdir(directory, { withFileTypes: true })).toSorted(({ name: left }, { name: right }) =>
      left < right ? -1 : left > right ? 1 : 0,
    );
    for (const entry of entries) {
      const path = join(directory, entry.name);
      const metadata = await lstat(path);
      if (metadata.isDirectory() && !metadata.isSymbolicLink()) {
        if ((await realpath(path)) !== path) throw new Error(`P2 source directory is not canonical: ${path}`);
        await visit(path);
      } else if (metadata.isFile() || metadata.isSymbolicLink()) {
        paths.push(RelativePathSchema.parse(relative(workspaceRoot, path)));
      } else {
        throw new Error(`P2 source tree contains an unsupported entry: ${path}`);
      }
    }
  };
  for (const sourceRoot of ExecutionSourceRoots) {
    const path = resolve(workspaceRoot, sourceRoot);
    await requireCanonicalDirectory(path, `Execution source directory ${sourceRoot}`);
    await visit(path);
  }
  return paths.toSorted((left, right) => (left < right ? -1 : left > right ? 1 : 0));
}

export async function readP2SourceBinding(
  workspaceRootInput: string,
  commitShaInput: string,
): Promise<{
  readonly binding: SourceBinding;
  readonly commands: { readonly head: CommandResult; readonly index: CommandResult };
}> {
  const workspaceRoot = await requireCanonicalDirectory(workspaceRootInput, "P2 source workspace");
  const commitSha = GitOidSchema.parse(commitShaInput);
  const [headCommand, indexCommand] = await Promise.all([
    runTrustedGitAt(workspaceRoot, ["ls-tree", "-r", "-z", "--full-tree", commitSha]),
    runTrustedGitAt(workspaceRoot, ["ls-files", "--stage", "-z"]),
  ]);
  if (headCommand.exitCode !== 0 || headCommand.stderr !== "") {
    throw new Error(`trusted git ls-tree failed: ${headCommand.stderr}`);
  }
  if (indexCommand.exitCode !== 0 || indexCommand.stderr !== "") {
    throw new Error(`trusted git ls-files failed: ${indexCommand.stderr}`);
  }
  const tracked = parseHeadTree(headCommand.stdout);
  const indexed = parseIndexTree(indexCommand.stdout);
  if (canonicalJson(tracked) !== canonicalJson(indexed)) {
    throw new Error("Repository index path, mode, or blob differs from HEAD.");
  }
  const trackedExecutionPaths = tracked
    .filter(({ path }) => ExecutionSourceRoots.some((root) => path.startsWith(`${root}/`)))
    .map(({ path }) => path);
  const observedSourcePaths = await walkExecutionSourceEntries(workspaceRoot);
  if (canonicalJson(trackedExecutionPaths) !== canonicalJson(observedSourcePaths)) {
    const unexpected = observedSourcePaths.filter((path) => !trackedExecutionPaths.includes(path));
    throw new Error(`P2 source tree contains an unexpected source entry: ${unexpected.join(", ") || "missing tracked file"}`);
  }
  const files = await Promise.all(
    tracked.map(async ({ path, gitMode, blobOid }) => {
      const bytes = await readTrackedWorkingBytes(workspaceRoot, path, gitMode);
      if (gitBlobOid(bytes, blobOid.length) !== blobOid) throw new Error(`P2 source file does not match its HEAD blob: ${path}`);
      return { path, gitMode, blobOid, sha256: sha256(bytes) };
    }),
  );
  return {
    binding: SourceBindingSchema.parse({
      commitSha,
      sourceTreeSha256: sha256(canonicalJson(files)),
      fileCount: files.length,
      files,
    }),
    commands: { head: headCommand, index: indexCommand },
  };
}

async function runDockerCleanupCommand(runtime: P2RuntimeManifest, args: readonly string[]): Promise<CommandResult> {
  const dockerConfigRoot = await mkdtemp(join(ScratchRoot, "sssf-stage0-p2-parent-cleanup-config-"));
  try {
    return await runSanitizedCommand(runtime.dockerExecutable, args, {
      cwd: WorkspaceRoot,
      environment: { DOCKER_CONFIG: dockerConfigRoot, DOCKER_HOST: runtime.dockerHost },
      timeoutMs: 10_000,
    });
  } finally {
    await rm(dockerConfigRoot, { force: true, recursive: true });
  }
}

async function cleanupMacWorkerResources(descriptorInput: MacWorkerCleanupDescriptor): Promise<CleanupVerification> {
  const descriptor = MacCleanupDescriptorSchema.parse(descriptorInput);
  const environment = { LC_ALL: "C", PATH: TrustedPath };
  const terminated = await runSanitizedCommand("/usr/bin/pkill", ["-9", "-f", descriptor.token], {
    cwd: WorkspaceRoot,
    environment,
    timeoutMs: 5_000,
  });
  const verified = await runSanitizedCommand("/usr/bin/pgrep", ["-af", descriptor.token], {
    cwd: WorkspaceRoot,
    environment,
    timeoutMs: 5_000,
  });
  if (![0, 1].includes(terminated.exitCode) || verified.exitCode !== 1 || verified.stdout !== "") {
    throw new Error("macOS worker process residue remained after exact parent cleanup.");
  }
  return {
    complete: true,
    commands: [
      { result: terminated, expectedExitCodes: [0, 1] },
      { result: verified, expectedExitCodes: [1] },
    ],
  };
}

async function runDockerWorker(runIdInput: string, runnerRelativePath: string): Promise<void> {
  const runId = RunIdSchema.parse(runIdInput);
  const snapshot = await readRuntimeSnapshot();
  const dockerConfigRoot = await mkdtemp(join(ScratchRoot, "sssf-stage0-p2-worker-runtime-config-"));
  try {
    const { binding: runtimeBinding } = await inspectRuntimeImage(snapshot, dockerConfigRoot);
    const qualification = await runDockerQualification({
      runId,
      workspaceRoot: WorkspaceRoot,
      scratchRoot: ScratchRoot,
      dockerExecutable: snapshot.runtime.dockerExecutable,
      dockerHost: snapshot.runtime.dockerHost,
      imageDigest: snapshot.runtime.imageId,
      gitVersion: snapshot.runtime.gitVersion,
      attackRunnerPath: await canonicalWorkspacePath(runnerRelativePath),
    });
    process.stdout.write(`${canonicalJson({ schemaVersion: 1, runtimeBinding, qualification })}\n`);
  } finally {
    await rm(dockerConfigRoot, { force: true, recursive: true });
  }
}

async function runMacWorker(
  runIdInput: string,
  runnerRelativePath: string,
  artifactRootRelativePath: string,
): Promise<void> {
  const runId = RunIdSchema.parse(runIdInput);
  const artifactRoot = await canonicalWorkspacePath(artifactRootRelativePath);
  const backend = new MacOsSandboxBackend({
    runId,
    workspaceRoot: WorkspaceRoot,
    scratchRoot: ScratchRoot,
    artifactRoot,
    attackRunnerPath: await canonicalWorkspacePath(runnerRelativePath),
    sandboxExecutable: "/usr/bin/sandbox-exec",
  });
  const qualification = await runQualification(backend);
  const profile = backend.getLastAttemptProfile();
  const output = createMacWorkerOutput(qualification, profile);
  if (output.attempt === "sandbox-attempted") {
    const profileContents = await readFile(output.profile.path);
    if (sha256(profileContents) !== output.profile.sha256) throw new Error("Retained macOS profile hash did not match.");
    if (output.profile.runId !== runId) throw new Error("macOS profile did not match the parent-assigned runId.");
  }
  process.stdout.write(`${canonicalJson(output)}\n`);
}

async function captureWorkerCommand(
  rawRoot: string,
  label: string,
  toolchain: EvidenceToolchain,
  args: readonly string[],
): Promise<CapturedCommand> {
  const result = await runTrustedWorkerCommand(toolchain, CliAbsolutePath, args, ScratchRoot, 120_000);
  const stdoutPath = join(rawRoot, `${label}.stdout`);
  const stderrPath = join(rawRoot, `${label}.stderr`);
  await Promise.all([writeExclusive(stdoutPath, result.stdout), writeExclusive(stderrPath, result.stderr)]);
  if (result.exitCode !== 0) throw new Error(`${label} exited ${result.exitCode}: ${result.stderr}`);
  if (result.stderr !== "") throw new Error(`${label} emitted unexpected stderr: ${result.stderr}`);
  return { label, result, expectedExitCodes: [0], stdoutPath, stderrPath };
}

async function persistCommand(
  rawRoot: string,
  label: string,
  result: CommandResult,
  expectedExitCodes: readonly number[] = [0],
): Promise<CapturedCommand> {
  const stdoutPath = join(rawRoot, `${label}.stdout`);
  const stderrPath = join(rawRoot, `${label}.stderr`);
  await Promise.all([writeExclusive(stdoutPath, result.stdout), writeExclusive(stderrPath, result.stderr)]);
  if (!expectedExitCodes.includes(result.exitCode)) {
    throw new Error(`${label} exited ${result.exitCode}; expected ${expectedExitCodes.join(",")}.`);
  }
  return { label, result, expectedExitCodes, stdoutPath, stderrPath };
}

async function persistCleanupVerification(
  rawRoot: string,
  label: string,
  verification: CleanupVerification,
): Promise<{ readonly path: string; readonly commands: readonly CapturedCommand[] }> {
  const path = join(rawRoot, `${label}.json`);
  await writeExclusive(path, `${JSON.stringify({ complete: verification.complete, commands: verification.commands }, null, 2)}\n`);
  const commands: CapturedCommand[] = [];
  for (const [index, command] of verification.commands.entries()) {
    commands.push(
      await persistCommand(
        rawRoot,
        `${label}-command-${index + 1}`,
        command.result,
        command.expectedExitCodes,
      ),
    );
  }
  return { path, commands };
}

function dockerAssertions(label: string, result: DockerP2Qualification): EvidenceReport["assertions"] {
  return [
    ...result.attacks.map(({ id, blocked, observation }) => ({
      name: `${label}.attack.${id}`,
      passed: blocked,
      detail: observation,
    })),
    ...result.hostInvariants.map(({ id, preserved, observation }) => ({
      name: `${label}.host.${id}`,
      passed: preserved,
      detail: observation,
    })),
    {
      name: `${label}.offline-network`,
      passed:
        result.onlineOperationCount === 0 &&
        result.positiveControl.reached &&
        result.networkObservation.nonLoopbackInterfaces.length === 0 &&
        !result.networkObservation.hasDefaultRoute &&
        result.inspection.networkMode === "none",
      detail: canonicalJson({
        offlineTargets: result.offlineTargets,
        positiveControl: result.positiveControl,
        interfaces: result.networkObservation.interfaces,
        nonLoopbackInterfaces: result.networkObservation.nonLoopbackInterfaces,
        hasDefaultRoute: result.networkObservation.hasDefaultRoute,
        networkMode: result.inspection.networkMode,
        onlineOperations: [],
      }),
    },
    {
      name: `${label}.sandbox-inspection`,
      passed:
        result.inspection.readonlyRootfs &&
        result.inspection.user === "65532:65532" &&
        result.inspection.capabilities.add.length === 0 &&
        result.inspection.capabilities.drop.join(",") === "ALL" &&
        result.inspection.securityOptions.join(",") === "no-new-privileges:true" &&
        !result.inspection.terminalState.running &&
        result.inspection.writableMounts.map(({ destination }) => destination).toSorted().join(",") ===
          "/artifacts,/workspace",
      detail: canonicalJson({
        readonlyRootfs: result.inspection.readonlyRootfs,
        user: result.inspection.user,
        capabilities: result.inspection.capabilities,
        securityOptions: result.inspection.securityOptions,
        terminalState: result.inspection.terminalState,
        writableDestinations: result.inspection.writableMounts.map(({ destination }) => destination).toSorted(),
      }),
    },
    {
      name: `${label}.cleanup`,
      passed: result.cleanupComplete,
      detail: "host verified the owned container, process, control containers and internal network are absent",
    },
  ];
}

export function macAssertions(
  outputInput: MacWorkerOutput,
  profileRelativePath: string | undefined,
): EvidenceReport["assertions"] {
  const output = MacWorkerOutputSchema.parse(outputInput);
  if (output.attempt === "preflight-rejected") {
    if (profileRelativePath !== undefined) throw new Error("macOS preflight evidence must not include a profile path.");
    return [
      {
        name: "macos-candidate.result",
        passed: true,
        detail: canonicalJson({
          status: "rejected",
          attempt: output.attempt,
          reasons: output.qualification.reasons,
        }),
      },
      {
        name: "macos-candidate.cleanup",
        passed: true,
        detail: "candidate was rejected during preflight and parent verification found no owned process residue",
      },
    ];
  }
  if (profileRelativePath === undefined) throw new Error("macOS sandbox attempt evidence requires a profile path.");
  const profile = {
    runId: output.profile.runId,
    path: profileRelativePath,
    sha256: output.profile.sha256,
  };
  if (output.qualification.status === "rejected") {
    return [
      {
        name: "macos-candidate.result",
        passed: true,
        detail: canonicalJson({ status: "rejected", reasons: output.qualification.reasons, profile }),
      },
      {
        name: "macos-candidate.cleanup",
        passed: true,
        detail: "candidate rejection was returned only after protected host state and owned process/sentinel cleanup checks",
      },
    ];
  }
  const result = output.qualification.result;
  return [
    ...result.attacks.map(({ id, blocked, observation }) => ({
      name: `macos-candidate.attack.${id}`,
      passed: blocked,
      detail: observation,
    })),
    ...result.hostInvariants.map(({ id, preserved, observation }) => ({
      name: `macos-candidate.host.${id}`,
      passed: preserved,
      detail: observation,
    })),
    {
      name: "macos-candidate.offline-network",
      passed:
        result.onlineOperationCount === 0 &&
        result.positiveControl.reached &&
        result.networkObservation.sentinelConnectionBlocked &&
        result.networkObservation.testNetConnectionBlocked &&
        result.networkObservation.invalidDnsConnectionBlocked &&
        result.inspection.denyNetwork,
      detail: canonicalJson({
        offlineTargets: result.offlineTargets,
        positiveControl: result.positiveControl,
        networkObservation: result.networkObservation,
        denyNetwork: result.inspection.denyNetwork,
        onlineOperations: [],
        profile,
      }),
    },
    {
      name: "macos-candidate.cleanup",
      passed: result.cleanupComplete && !result.inspection.terminalState.running,
      detail: "host verified the owned process and loopback sentinel are absent",
    },
  ];
}

function qualificationRunId(): string {
  return RunIdSchema.parse(`q-${randomBytes(8).toString("hex")}`);
}

async function writeCleanupDescriptor(
  rawRoot: string,
  label: string,
  descriptor: DockerWorkerCleanupDescriptor | MacWorkerCleanupDescriptor,
): Promise<string> {
  const path = join(rawRoot, `${label}-cleanup-descriptor.json`);
  await writeExclusive(path, `${JSON.stringify(descriptor, null, 2)}\n`);
  return path;
}

async function runParentDockerWorker(input: {
  readonly rawRoot: string;
  readonly ordinal: 1 | 2;
  readonly runnerRelativePath: string;
  readonly runtime: P2RuntimeManifest;
  readonly toolchain: EvidenceToolchain;
}): Promise<{
  readonly command: CapturedCommand;
  readonly qualification: DockerP2Qualification;
  readonly runtimeBinding: RuntimeBinding;
  readonly descriptorPath: string;
  readonly cleanupPath: string;
  readonly cleanupCommands: readonly CapturedCommand[];
  readonly cleanupDescriptor: DockerWorkerCleanupDescriptor;
}> {
  const label = `docker-qualification-${input.ordinal}`;
  const runId = qualificationRunId();
  const cleanupDescriptor = createDockerWorkerCleanupDescriptor(runId);
  const descriptorPath = await writeCleanupDescriptor(input.rawRoot, label, cleanupDescriptor);
  let command: CapturedCommand | undefined;
  let primaryFailure: unknown;
  try {
    command = await captureWorkerCommand(
      input.rawRoot,
      label,
      input.toolchain,
      ["--worker", "docker", runId, input.runnerRelativePath],
    );
  } catch (error) {
    primaryFailure = error;
  }
  let cleanup:
    | { readonly path: string; readonly commands: readonly CapturedCommand[]; readonly verification: CleanupVerification }
    | undefined;
  let cleanupFailure: unknown;
  try {
    const verification = await cleanupDockerWorkerResources(
      async (args) => await runDockerCleanupCommand(input.runtime, args),
      cleanupDescriptor,
    );
    const persisted = await persistCleanupVerification(input.rawRoot, `${label}-parent-cleanup`, verification);
    cleanup = { ...persisted, verification };
  } catch (error) {
    cleanupFailure = error;
  }
  if (primaryFailure !== undefined || cleanupFailure !== undefined) {
    throw new AggregateError(
      [primaryFailure, cleanupFailure].filter((failure) => failure !== undefined),
      `${label} worker or parent cleanup failed.`,
    );
  }
  if (command === undefined || cleanup === undefined) throw new Error(`${label} returned incomplete parent evidence.`);
  const decoded = DockerWorkerOutputSchema.parse(parseJson(command.result.stdout));
  if (decoded.qualification.backend !== "docker" || decoded.qualification.runId !== runId) {
    throw new Error(`${label} did not use the parent-assigned runId.`);
  }
  return {
    command,
    qualification: decoded.qualification,
    runtimeBinding: decoded.runtimeBinding,
    descriptorPath,
    cleanupPath: cleanup.path,
    cleanupCommands: cleanup.commands,
    cleanupDescriptor,
  };
}

async function runParentMacWorker(input: {
  readonly rawRoot: string;
  readonly runnerRelativePath: string;
  readonly artifactRootRelativePath: string;
  readonly toolchain: EvidenceToolchain;
}): Promise<{
  readonly command: CapturedCommand;
  readonly output: MacWorkerOutput;
  readonly descriptorPath: string;
  readonly cleanupPath: string;
  readonly cleanupCommands: readonly CapturedCommand[];
  readonly cleanupDescriptor: MacWorkerCleanupDescriptor;
}> {
  const label = "macos-qualification";
  const runId = qualificationRunId();
  const cleanupDescriptor = createMacWorkerCleanupDescriptor(runId);
  const descriptorPath = await writeCleanupDescriptor(input.rawRoot, label, cleanupDescriptor);
  let command: CapturedCommand | undefined;
  let primaryFailure: unknown;
  try {
    command = await captureWorkerCommand(
      input.rawRoot,
      label,
      input.toolchain,
      [
        "--worker",
        "macos-candidate",
        runId,
        input.runnerRelativePath,
        input.artifactRootRelativePath,
      ],
    );
  } catch (error) {
    primaryFailure = error;
  }
  let cleanup:
    | { readonly path: string; readonly commands: readonly CapturedCommand[]; readonly verification: CleanupVerification }
    | undefined;
  let cleanupFailure: unknown;
  try {
    const verification = await cleanupMacWorkerResources(cleanupDescriptor);
    const persisted = await persistCleanupVerification(input.rawRoot, `${label}-parent-cleanup`, verification);
    cleanup = { ...persisted, verification };
  } catch (error) {
    cleanupFailure = error;
  }
  if (primaryFailure !== undefined || cleanupFailure !== undefined) {
    throw new AggregateError(
      [primaryFailure, cleanupFailure].filter((failure) => failure !== undefined),
      "macOS worker or parent cleanup failed.",
    );
  }
  if (command === undefined || cleanup === undefined) throw new Error("macOS worker returned incomplete parent evidence.");
  const output = MacWorkerOutputSchema.parse(parseJson(command.result.stdout));
  if (output.attempt === "sandbox-attempted" && output.profile.runId !== runId) {
    throw new Error("macOS worker did not use the parent-assigned runId.");
  }
  if (output.qualification.status === "qualified" && output.qualification.result.runId !== runId) {
    throw new Error("macOS qualification did not use the parent-assigned runId.");
  }
  return {
    command,
    output,
    descriptorPath,
    cleanupPath: cleanup.path,
    cleanupCommands: cleanup.commands,
    cleanupDescriptor,
  };
}

async function runPrototype(): Promise<void> {
  const startedAt = new Date().toISOString();
  await requireCanonicalDirectory(WorkspaceRoot, "Workspace root");
  const initialRevision = await runTrustedGit(["rev-parse", "HEAD"]);
  if (initialRevision.exitCode !== 0 || initialRevision.stderr !== "") {
    throw new Error(`trusted git rev-parse failed: ${initialRevision.stderr}`);
  }
  const commitSha = GitOidSchema.parse(initialRevision.stdout.trim());
  const initialSource = await readP2SourceBinding(WorkspaceRoot, commitSha);
  const initialSourceBinding = initialSource.binding;
  const initialRuntimeSnapshot = await readRuntimeSnapshot();
  const evidenceToolchain = await resolveEvidenceToolchain(WorkspaceRoot);
  const runId = randomUUID();
  const rawRoot = await createSafeRunRoot(WorkspaceRoot, RawRootBase, runId);
  const captured: CapturedCommand[] = [];
  for (const [label, result] of [
    ["source-revision-initial", initialRevision],
    ["source-head-tree-initial", initialSource.commands.head],
    ["source-index-tree-initial", initialSource.commands.index],
  ] as const) {
    captured.push(await persistCommand(rawRoot, label, result));
  }

  const dockerConfig = join(rawRoot, "docker-config");
  await mkdir(dockerConfig, { mode: 0o700 });
  await requireCanonicalDirectory(dockerConfig, "Parent Docker config");
  let dockerServerResult: CommandResult;
  let parentRuntimeBinding: RuntimeBinding;
  let parentImageInspectResult: CommandResult;
  try {
    dockerServerResult = await runSanitizedCommand(
      initialRuntimeSnapshot.runtime.dockerExecutable,
      ["version", "--format", "{{.Server.Version}}"],
      {
        cwd: WorkspaceRoot,
        environment: {
          DOCKER_CONFIG: dockerConfig,
          DOCKER_HOST: initialRuntimeSnapshot.runtime.dockerHost,
        },
        timeoutMs: 10_000,
      },
    );
    const inspected = await inspectRuntimeImage(initialRuntimeSnapshot, dockerConfig);
    parentRuntimeBinding = inspected.binding;
    parentImageInspectResult = inspected.command;
  } finally {
    await rm(dockerConfig, { force: true, recursive: true });
  }
  const dockerServer = await persistCommand(rawRoot, "docker-server-version", dockerServerResult);
  const parentImageInspect = await persistCommand(rawRoot, "docker-image-inspect-parent", parentImageInspectResult);
  if (dockerServer.result.exitCode !== 0 || dockerServer.result.stderr !== "") {
    throw new Error(`Docker server version failed: ${dockerServer.result.stderr}`);
  }
  const dockerServerVersion = z.string().trim().min(1).parse(dockerServer.result.stdout);
  captured.push(dockerServer, parentImageInspect);

  const retainedRunner = await retainCompiledAttackRunner(AttackRunnerSourcePath, rawRoot);
  const attackRunnerBinding = initialSourceBinding.files.find(
    ({ path }) => path === workspaceRelative(AttackRunnerSourcePath),
  );
  if (attackRunnerBinding === undefined || retainedRunner.sourceSha256 !== attackRunnerBinding.sha256) {
    throw new Error("Retained attack runner source hash did not match the clean source binding.");
  }
  const runnerRelativePath = workspaceRelative(retainedRunner.path);

  const dockerFirst = await runParentDockerWorker({
    rawRoot,
    ordinal: 1,
    runnerRelativePath,
    runtime: initialRuntimeSnapshot.runtime,
    toolchain: evidenceToolchain,
  });
  const dockerSecond = await runParentDockerWorker({
    rawRoot,
    ordinal: 2,
    runnerRelativePath,
    runtime: initialRuntimeSnapshot.runtime,
    toolchain: evidenceToolchain,
  });
  captured.push(
    dockerFirst.command,
    ...dockerFirst.cleanupCommands,
    dockerSecond.command,
    ...dockerSecond.cleanupCommands,
  );
  const dockerResults = [dockerFirst.qualification, dockerSecond.qualification] as const;

  const macArtifactRoot = join(rawRoot, "macos");
  await mkdir(macArtifactRoot, { mode: 0o700 });
  await requireCanonicalDirectory(macArtifactRoot, "macOS audit root");
  const mac = await runParentMacWorker({
    rawRoot,
    runnerRelativePath,
    artifactRootRelativePath: workspaceRelative(macArtifactRoot),
    toolchain: evidenceToolchain,
  });
  captured.push(mac.command, ...mac.cleanupCommands);
  const macOutput = mac.output;
  if (macOutput.attempt === "sandbox-attempted") {
    const expectedProfileRoot = await realpath(macArtifactRoot);
    if (!isStrictDescendant(expectedProfileRoot, macOutput.profile.path)) {
      throw new Error("macOS profile was not retained in the caller-owned raw artifact root.");
    }
    if (sha256(await readFile(macOutput.profile.path)) !== macOutput.profile.sha256) {
      throw new Error("macOS profile artifact hash did not match worker output.");
    }
  }

  const finalRevision = await runTrustedGit(["rev-parse", "HEAD"]);
  if (finalRevision.exitCode !== 0 || finalRevision.stderr !== "") {
    throw new Error(`final trusted git rev-parse failed: ${finalRevision.stderr}`);
  }
  const finalCommitSha = GitOidSchema.parse(finalRevision.stdout.trim());
  const finalSource = await readP2SourceBinding(WorkspaceRoot, finalCommitSha);
  const finalSourceBinding = finalSource.binding;
  assertSourceBindingUnchanged(initialSourceBinding, finalSourceBinding);
  const finalRuntimeSnapshot = await readRuntimeSnapshot();
  const finalRuntimeBinding = RuntimeBindingSchema.parse({
    ...finalRuntimeSnapshot,
    inspectedImageId: parentRuntimeBinding.inspectedImageId,
  });
  assertRuntimeBindingsMatch([
    parentRuntimeBinding,
    dockerFirst.runtimeBinding,
    dockerSecond.runtimeBinding,
    finalRuntimeBinding,
  ]);
  await assertEvidenceToolchainCurrent(evidenceToolchain);
  captured.push(
    await persistCommand(rawRoot, "source-revision-final", finalRevision),
    await persistCommand(rawRoot, "source-head-tree-final", finalSource.commands.head),
    await persistCommand(rawRoot, "source-index-tree-final", finalSource.commands.index),
  );

  const provenance = await collectP2EvidenceProvenance(evidenceToolchain);
  const profileRelativePath =
    macOutput.attempt === "sandbox-attempted" ? workspaceRelative(macOutput.profile.path) : undefined;
  const rawManifestPath = join(rawRoot, "manifest.json");
  const rawManifest = {
    schemaVersion: 1,
    prototype: "p2",
    runId,
    commitSha,
    runtime: {
      imageId: parentRuntimeBinding.runtime.imageId,
      baseManifestDigest: parentRuntimeBinding.runtime.baseManifestDigest,
      manifestSha256: parentRuntimeBinding.manifestSha256,
      inspectedImageId: parentRuntimeBinding.inspectedImageId,
      dockerServerVersion,
      dockerEndpoint: "validated local unix socket",
      gitVersion: parentRuntimeBinding.runtime.gitVersion,
      host: { platform: platform(), arch: arch(), osRelease: release() },
    },
    sourceBinding: { ...initialSourceBinding, executionSourceRoots: ExecutionSourceRoots },
    runner: {
      path: runnerRelativePath,
      sha256: retainedRunner.sha256,
      sourceSha256: retainedRunner.sourceSha256,
      compiler: "typescript",
      typescriptVersion: provenance.toolchain.typescript,
      node: {
        executable: evidenceToolchain.nodeExecutable,
        sha256: evidenceToolchain.nodeSha256,
        version: process.version,
      },
      workerLoader: {
        name: "tsx",
        path: workspaceRelative(evidenceToolchain.tsx.loaderPath),
        sha256: evidenceToolchain.tsx.loaderSha256,
        packagePath: workspaceRelative(evidenceToolchain.tsx.packagePath),
        packageSha256: evidenceToolchain.tsx.packageSha256,
        version: evidenceToolchain.tsx.version,
      },
      esbuild: {
        entryPath: workspaceRelative(evidenceToolchain.esbuild.entryPath),
        entrySha256: evidenceToolchain.esbuild.entrySha256,
        packagePath: workspaceRelative(evidenceToolchain.esbuild.packagePath),
        packageSha256: evidenceToolchain.esbuild.packageSha256,
        version: evidenceToolchain.esbuild.version,
      },
      pnpm: { version: evidenceToolchain.pnpmVersion, source: "tracked packageManager metadata; not executed" },
    },
    commands: captured.map(({ label, result, expectedExitCodes }) => ({
      label,
      ...recordEvidenceCommand(result, expectedExitCodes),
    })),
    qualifications: { docker: dockerResults, macos: macOutput.qualification },
    macosProfile:
      macOutput.attempt === "sandbox-attempted" ? { ...macOutput.profile, path: profileRelativePath } : null,
    parentCleanup: {
      docker: [dockerFirst.cleanupDescriptor, dockerSecond.cleanupDescriptor],
      macos: mac.cleanupDescriptor,
      complete: true,
    },
    onlineOperations: [],
  } as const;
  await writeExclusive(rawManifestPath, `${JSON.stringify(rawManifest, null, 2)}\n`);

  const artifactBoundSourceFiles = initialSourceBinding.files.filter(
    ({ path }) => path.startsWith(P2SourcePrefix) || path.startsWith("packages/prototype-kit/src/"),
  );
  const supportingArtifacts = [
    retainedRunner.path,
    ...artifactBoundSourceFiles.map(({ path }) => join(WorkspaceRoot, path)),
    join(WorkspaceRoot, RuntimeManifestRelativePath),
    dockerFirst.descriptorPath,
    dockerFirst.cleanupPath,
    dockerSecond.descriptorPath,
    dockerSecond.cleanupPath,
    mac.descriptorPath,
    mac.cleanupPath,
    evidenceToolchain.tsx.loaderPath,
    evidenceToolchain.tsx.packagePath,
    evidenceToolchain.esbuild.entryPath,
    evidenceToolchain.esbuild.packagePath,
  ];
  const sourceArtifactHashes = new Map(artifactBoundSourceFiles.map(({ path, sha256 }) => [path, sha256]));
  const toolchainArtifactHashes = new Map([
    [workspaceRelative(evidenceToolchain.tsx.loaderPath), evidenceToolchain.tsx.loaderSha256],
    [workspaceRelative(evidenceToolchain.tsx.packagePath), evidenceToolchain.tsx.packageSha256],
    [workspaceRelative(evidenceToolchain.esbuild.entryPath), evidenceToolchain.esbuild.entrySha256],
    [workspaceRelative(evidenceToolchain.esbuild.packagePath), evidenceToolchain.esbuild.packageSha256],
  ]);
  const artifacts = await Promise.all(
    [
      ...new Set([
        rawManifestPath,
        ...(macOutput.attempt === "sandbox-attempted" ? [macOutput.profile.path] : []),
        ...supportingArtifacts,
        ...captured.flatMap(({ stdoutPath, stderrPath }) => [stdoutPath, stderrPath]),
      ]),
    ].map(async (path) => {
      const relativePath = workspaceRelative(path);
      const digest = sha256(await readFile(path));
      const expectedHash = sourceArtifactHashes.get(relativePath) ?? toolchainArtifactHashes.get(relativePath);
      if (expectedHash !== undefined && digest !== expectedHash) {
        throw new Error(`P2 bound artifact changed after final binding: ${relativePath}`);
      }
      return { path: relativePath, sha256: digest };
    }),
  );
  const assertions: EvidenceReport["assertions"] = [
    {
      name: "source.raw-head-index-worktree",
      passed:
        initialRevision.stdout.trim() === commitSha &&
        finalRevision.stdout.trim() === commitSha &&
        initialSourceBinding.sourceTreeSha256 === finalSourceBinding.sourceTreeSha256 &&
        initialSourceBinding.fileCount === finalSourceBinding.fileCount,
      detail: canonicalJson({
        commitSha,
        sourceTreeSha256: initialSourceBinding.sourceTreeSha256,
        fileCount: initialSourceBinding.fileCount,
        artifactBoundFileCount: artifactBoundSourceFiles.length,
        executionSourceRoots: ExecutionSourceRoots,
        headIndexRawWorktreeValidated: true,
        recheckedAfterQualifications: true,
      }),
    },
    {
      name: "source.retained-runner",
      passed:
        retainedRunner.sourceSha256 === attackRunnerBinding.sha256 &&
        retainedRunner.sha256 === sha256(await readFile(retainedRunner.path)),
      detail: canonicalJson({
        path: runnerRelativePath,
        sha256: retainedRunner.sha256,
        sourceSha256: retainedRunner.sourceSha256,
        compiler: "typescript",
        typescriptVersion: provenance.toolchain.typescript,
        nodeExecutable: evidenceToolchain.nodeExecutable,
        nodeSha256: evidenceToolchain.nodeSha256,
        workerLoader: rawManifest.runner.workerLoader,
        esbuild: rawManifest.runner.esbuild,
        pnpm: rawManifest.runner.pnpm,
      }),
    },
    {
      name: "runtime.immutable-offline-image",
      passed:
        parentRuntimeBinding.runtime.imageId === parentRuntimeBinding.inspectedImageId &&
        parentRuntimeBinding.runtime.imageId.startsWith("sha256:") &&
        parentRuntimeBinding.runtime.baseManifestDigest.startsWith("sha256:"),
      detail: canonicalJson({
        imageId: parentRuntimeBinding.runtime.imageId,
        inspectedImageId: parentRuntimeBinding.inspectedImageId,
        baseManifestDigest: parentRuntimeBinding.runtime.baseManifestDigest,
        runtimeManifestSha256: parentRuntimeBinding.manifestSha256,
        parentAndWorkersMatched: true,
        dockerServerVersion,
        dockerEndpoint: "validated local unix socket",
        gitVersion: parentRuntimeBinding.runtime.gitVersion,
        host: rawManifest.runtime.host,
        onlineOperations: [],
      }),
    },
    {
      name: "parent-cleanup.docker-qualification-1",
      passed: true,
      detail: canonicalJson({ descriptor: dockerFirst.cleanupDescriptor, verifiedAbsent: true }),
    },
    {
      name: "parent-cleanup.docker-qualification-2",
      passed: true,
      detail: canonicalJson({ descriptor: dockerSecond.cleanupDescriptor, verifiedAbsent: true }),
    },
    {
      name: "parent-cleanup.macos-qualification",
      passed: true,
      detail: canonicalJson({ descriptor: mac.cleanupDescriptor, verifiedAbsent: true, sentinelOwnedByWorker: true }),
    },
    ...dockerAssertions("docker-qualification-1", dockerResults[0]),
    ...dockerAssertions("docker-qualification-2", dockerResults[1]),
    ...macAssertions(macOutput, profileRelativePath),
  ];
  const finishedAt = new Date().toISOString();
  await writeP2EvidenceReport(EvidencePath, {
    schemaVersion: 1,
    prototype: "p2",
    runId,
    commitSha,
    startedAt,
    finishedAt,
    provenance,
    commands: captured.map(({ result, expectedExitCodes }) => recordEvidenceCommand(result, expectedExitCodes)),
    assertions,
    artifacts,
    status: "passed",
  });
  process.stdout.write(
    `${canonicalJson({ evidencePath: workspaceRelative(EvidencePath), rawRoot: workspaceRelative(rawRoot), runId })}\n`,
  );
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args[0] !== "--worker") {
    if (args.length !== 0) throw new Error("Unexpected P2 prototype arguments.");
    await runPrototype();
    return;
  }
  if (args[1] === "docker") {
    const [, , runId, runnerRelativePath, ...rest] = args;
    if (runId === undefined || runnerRelativePath === undefined || rest.length !== 0) {
      throw new Error("Invalid Docker worker arguments.");
    }
    await runDockerWorker(RunIdSchema.parse(runId), RelativePathSchema.parse(runnerRelativePath));
    return;
  }
  if (args[1] === "macos-candidate") {
    const [, , runId, runnerRelativePath, artifactRootRelativePath, ...rest] = args;
    if (
      runId === undefined ||
      runnerRelativePath === undefined ||
      artifactRootRelativePath === undefined ||
      rest.length !== 0
    ) {
      throw new Error("Invalid macOS worker arguments.");
    }
    await runMacWorker(
      RunIdSchema.parse(runId),
      RelativePathSchema.parse(runnerRelativePath),
      RelativePathSchema.parse(artifactRootRelativePath),
    );
    return;
  }
  throw new Error("Unknown P2 prototype worker.");
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
