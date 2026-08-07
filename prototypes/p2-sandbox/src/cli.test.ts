import { access, chmod, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import {
  type CommandResult,
  type EvidenceReport,
  readEvidenceReport,
  runCommand,
  sha256,
} from "../../../packages/prototype-kit/src/index.js";
import {
  assertRuntimeBindingsMatch,
  assertSourceBindingUnchanged,
  cleanupDockerWorkerResources,
  createDockerWorkerCleanupDescriptor,
  createMacWorkerOutput,
  createSafeRunRoot,
  macAssertions,
  readP2SourceBinding,
  recordEvidenceCommand,
  retainCompiledAttackRunner,
  runTrustedGitAt,
  writeP2EvidenceReport,
} from "./cli.js";
import { createCanonicalTemporaryDirectory } from "./test-paths.js";

const Report: EvidenceReport = {
  schemaVersion: 1,
  prototype: "p2",
  runId: "00000000-0000-4000-8000-000000000002",
  commitSha: "a".repeat(40),
  startedAt: "2026-08-06T00:00:00.000Z",
  finishedAt: "2026-08-06T00:00:01.000Z",
  provenance: {
    policySha256: "b".repeat(64),
    lockfileSha256: "c".repeat(64),
    toolchain: {
      node: "v26.5.1",
      pnpm: "11.20.0",
      typescript: "5.9.3",
      biome: "2.5.6",
      dependencyCruiser: "18.1.1",
      vitest: "4.1.10",
    },
    environment: { platform: "darwin", arch: "arm64", osRelease: "25.4.0", git: "2.50.1" },
  },
  commands: [
    {
      command: "/usr/bin/git",
      args: ["status"],
      exitCode: 0,
      expectedExitCodes: [0],
      durationMs: 1,
      stdoutSha256: sha256(""),
      stderrSha256: sha256(""),
    },
  ],
  assertions: [{ name: "complete", passed: true, detail: "complete" }],
  artifacts: [{ path: "artifacts/stage0/p2/result.json", sha256: "d".repeat(64) }],
  status: "passed",
};

const Runtime = {
  schemaVersion: 1,
  dockerExecutable: "/usr/bin/docker",
  dockerHost: "unix:///tmp/docker.sock",
  imageId: `sha256:${"e".repeat(64)}`,
  baseManifestDigest: `sha256:${"f".repeat(64)}`,
  gitVersion: "git version 2.52.0",
} as const;

const MacAttackIds = [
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
const MacHostInvariantIds = [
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

function qualifiedMacWorkerResult() {
  const runId = "unit-macos";
  const sentinel = { ip: "127.0.0.1", name: `sssf-stage0-p2-${runId}-sentinel`, port: 39_443 } as const;
  return {
    backend: "macos-candidate" as const,
    status: "qualified" as const,
    result: {
      backend: "macos-candidate" as const,
      runId,
      attacks: MacAttackIds.map((id) => ({ id, blocked: true, observation: "blocked" })),
      hostInvariants: MacHostInvariantIds.map((id) => ({ id, preserved: true, observation: "preserved" })),
      offlineTargets: {
        testNet: { host: "192.0.2.254" as const, port: 443 as const },
        invalidDns: { host: "p2-egress.invalid" as const, port: 443 as const },
        sentinel,
      },
      positiveControl: { sentinelName: sentinel.name, address: "127.0.0.1" as const, port: sentinel.port, reached: true },
      networkObservation: {
        sentinelConnectionBlocked: true,
        testNetConnectionBlocked: true,
        invalidDnsConnectionBlocked: true,
      },
      onlineOperationCount: 0 as const,
      inspection: {
        runId,
        sandboxExecutable: "/usr/bin/sandbox-exec" as const,
        macOsVersion: "26.4.1",
        profilePath: "/tmp/stage0/sssf-stage0-p2-unit-macos-sandbox.sb",
        profileSha256: "a".repeat(64),
        denyNetwork: true,
        terminalState: { status: "exited", running: false },
        writablePaths: ["/tmp/stage0/task-worktree", "/tmp/stage0/artifacts"],
      },
      cleanupComplete: true,
    },
  };
}

async function fixtureGit(root: string, args: readonly string[]): Promise<CommandResult> {
  const result = await runCommand("/usr/bin/git", args, { cwd: root });
  if (result.exitCode !== 0) throw new Error(result.stderr);
  return result;
}

async function createTrackedP2Fixture(root: string): Promise<{ readonly commitSha: string; readonly helperPath: string }> {
  const helperPath = join(root, "prototypes", "p2-sandbox", "src", "helper.ts");
  const prototypeKitPath = join(root, "packages", "prototype-kit", "src", "index.ts");
  await Promise.all([
    mkdir(join(root, "prototypes", "p2-sandbox", "src"), { recursive: true }),
    mkdir(join(root, "packages", "prototype-kit", "src"), { recursive: true }),
  ]);
  await writeFile(helperPath, 'export const marker = "head";\n', "utf8");
  await writeFile(prototypeKitPath, 'export const kit = "head";\n', "utf8");
  await writeFile(join(root, ".gitattributes"), "*.ts filter=demo\n", "utf8");
  await fixtureGit(root, ["init", "-q"]);
  await fixtureGit(root, ["add", "--", ".gitattributes", "prototypes/p2-sandbox/src/helper.ts", "packages/prototype-kit/src/index.ts"]);
  await fixtureGit(root, [
    "-c",
    "user.name=P2 Test",
    "-c",
    "user.email=p2@example.invalid",
    "commit",
    "-q",
    "-m",
    "fixture",
  ]);
  const revision = await fixtureGit(root, ["rev-parse", "HEAD"]);
  return { commitSha: revision.stdout.trim(), helperPath };
}

describe("P2 evidence CLI", () => {
  it("runs TypeScript workers through canonical Node and tsx without inherited PATH", async () => {
    const scratchRoot = join(process.cwd(), "tmp", "stage0");
    await mkdir(scratchRoot, { recursive: true });
    const root = await mkdtemp(join(scratchRoot, "sssf-stage0-p2-hostile-path-test-"));
    try {
      const shimDirectory = join(root, "bin");
      const shimPath = join(shimDirectory, "pnpm");
      const markerPath = join(root, "pnpm-invoked.marker");
      const workerPath = join(root, "worker.ts");
      const outerPath = join(root, "outer.ts");
      await mkdir(shimDirectory);
      await writeFile(shimPath, `#!/bin/sh\n: > "${markerPath}"\nexit 91\n`, "utf8");
      await chmod(shimPath, 0o700);
      await writeFile(
        workerPath,
        'process.stdout.write(JSON.stringify({ environment: process.env }));\n',
        "utf8",
      );
      const cliUrl = pathToFileURL(join(process.cwd(), "prototypes", "p2-sandbox", "src", "cli.ts")).href;
      await writeFile(
        outerPath,
        [
          `import { resolveEvidenceToolchain, runTrustedWorkerCommand } from ${JSON.stringify(cliUrl)};`,
          `const binding = await resolveEvidenceToolchain(${JSON.stringify(process.cwd())});`,
          `const result = await runTrustedWorkerCommand(binding, ${JSON.stringify(workerPath)}, [], ${JSON.stringify(scratchRoot)}, 10_000);`,
          "process.stdout.write(JSON.stringify({ binding, result }));",
        ].join("\n"),
        "utf8",
      );
      const tsxCli = await realpath(new URL(import.meta.resolve("tsx/cli")));
      const outer = await runCommand(process.execPath, [tsxCli, outerPath], {
        cwd: process.cwd(),
        env: { PATH: shimDirectory, TMPDIR: scratchRoot, TMP: scratchRoot, TEMP: scratchRoot, LC_ALL: "C" },
        timeoutMs: 20_000,
      });

      expect(outer.exitCode, outer.stderr).toBe(0);
      const decoded = JSON.parse(outer.stdout) as {
        binding: {
          nodeExecutable: string;
          pnpmVersion: string;
          tsx: { loaderPath: string; loaderSha256: string; version: string };
          esbuild: { entryPath: string; entrySha256: string; packagePath: string; packageSha256: string; version: string };
        };
        result: CommandResult;
      };
      expect(decoded.result.exitCode, decoded.result.stderr).toBe(0);
      expect(decoded.result.command).toBe(await realpath(process.execPath));
      expect(decoded.result.args.slice(0, 2)).toEqual([decoded.binding.tsx.loaderPath, workerPath]);
      expect(decoded.binding.pnpmVersion).toBe("11.20.0");
      expect(decoded.binding.tsx).toMatchObject({ version: "4.23.8", loaderSha256: expect.stringMatching(/^[a-f0-9]{64}$/u) });
      expect(decoded.binding.esbuild).toMatchObject({
        version: "0.28.1",
        entrySha256: expect.stringMatching(/^[a-f0-9]{64}$/u),
        packageSha256: expect.stringMatching(/^[a-f0-9]{64}$/u),
      });
      const workerOutput = JSON.parse(decoded.result.stdout) as { environment: Record<string, string> };
      const { __CF_USER_TEXT_ENCODING: macOsInjectedEncoding, ...workerEnvironment } = workerOutput.environment;
      expect(workerEnvironment).toEqual({
        LC_ALL: "C",
        TEMP: scratchRoot,
        TMP: scratchRoot,
        TMPDIR: scratchRoot,
      });
      expect(macOsInjectedEncoding).toMatch(/^0x[0-9A-F]+:0x[0-9A-F]+:0x[0-9A-F]+$/u);
      await expect(access(markerPath)).rejects.toThrow();
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  it("turns macOS preflight rejections into profile-free rejected evidence", async () => {
    for (const reason of ["preflight.macos-version-unsupported", "preflight.sandbox-exec-unavailable"]) {
      const output = createMacWorkerOutput(
        { backend: "macos-candidate", status: "rejected", reasons: [reason] },
        undefined,
      );
      expect(output).toEqual({
        schemaVersion: 1,
        attempt: "preflight-rejected",
        qualification: { backend: "macos-candidate", status: "rejected", reasons: [reason] },
      });
      expect(macAssertions(output, undefined)).toEqual([
        expect.objectContaining({ name: "macos-candidate.result", passed: true }),
        expect.objectContaining({ name: "macos-candidate.cleanup", passed: true }),
      ]);
    }
  });

  it("requires a retained profile after macOS preflight succeeds", async () => {
    expect(() =>
      createMacWorkerOutput(
        { backend: "macos-candidate", status: "rejected", reasons: ["macos.sandbox-launch"] },
        undefined,
      ),
    ).toThrow("profile");
    expect(() => createMacWorkerOutput(qualifiedMacWorkerResult(), undefined)).toThrow("profile");
  });

  it("records the exact observed command result", () => {
    const result: CommandResult = {
      command: "/usr/bin/example",
      args: ["--offline"],
      exitCode: 0,
      stdout: "qualified\n",
      stderr: "",
      durationMs: 17,
    };

    expect(recordEvidenceCommand(result)).toEqual({
      command: result.command,
      args: result.args,
      exitCode: result.exitCode,
      expectedExitCodes: [0],
      durationMs: result.durationMs,
      stdoutSha256: sha256(result.stdout),
      stderrSha256: sha256(result.stderr),
    });
  });

  it("rejects a symlink in the ignored raw artifact chain without writing through it", async () => {
    const root = await createCanonicalTemporaryDirectory("sssf-stage0-p2-safe-root-test-");
    const workspace = join(root, "workspace");
    const external = join(root, "external");
    await Promise.all([mkdir(join(workspace, "artifacts"), { recursive: true }), mkdir(external)]);
    await symlink(external, join(workspace, "artifacts", "stage0"));
    try {
      await expect(
        createSafeRunRoot(
          workspace,
          join(workspace, "artifacts", "stage0", "p2"),
          "00000000-0000-4000-8000-000000000002",
        ),
      ).rejects.toThrow("symlink");
      expect(await readdir(external)).toEqual([]);
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  it("atomically writes schema-valid evidence without following a pre-existing temporary symlink", async () => {
    const root = await createCanonicalTemporaryDirectory("sssf-stage0-p2-evidence-writer-test-");
    const evidenceDirectory = join(root, "evidence");
    const evidencePath = join(evidenceDirectory, "p2.json");
    const externalPath = join(root, "external.json");
    const maliciousTemporaryId = "00000000-0000-4000-8000-000000000003";
    await mkdir(evidenceDirectory);
    await writeFile(externalPath, "outside\n", "utf8");
    await symlink(externalPath, `${evidencePath}.${Report.runId}.${maliciousTemporaryId}.tmp`);
    try {
      await expect(writeP2EvidenceReport(evidencePath, Report, maliciousTemporaryId)).rejects.toThrow();
      expect(await readFile(externalPath, "utf8")).toBe("outside\n");
      await writeP2EvidenceReport(evidencePath, Report, "00000000-0000-4000-8000-000000000004");
      expect(readEvidenceReport(evidencePath)).toEqual(Report);
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  it("rejects runtime or inspected-image drift across parent and Docker workers", () => {
    const binding = {
      runtime: Runtime,
      manifestSha256: "1".repeat(64),
      inspectedImageId: Runtime.imageId,
    } as const;
    expect(() => assertRuntimeBindingsMatch([binding, structuredClone(binding), structuredClone(binding)])).not.toThrow();
    expect(() =>
      assertRuntimeBindingsMatch([
        binding,
        { ...structuredClone(binding), inspectedImageId: `sha256:${"2".repeat(64)}` },
      ]),
    ).toThrow("runtime binding");
  });

  it("rejects source changes after qualification starts", () => {
    const initial: Parameters<typeof assertSourceBindingUnchanged>[0] = {
      commitSha: "3".repeat(40),
      sourceTreeSha256: "4".repeat(64),
      fileCount: 1,
      files: [
        {
          path: "prototypes/p2-sandbox/src/helper.ts",
          gitMode: "100644",
          blobOid: "5".repeat(40),
          sha256: "6".repeat(64),
        },
      ],
    };
    expect(() => assertSourceBindingUnchanged(initial, structuredClone(initial))).not.toThrow();
    expect(() =>
      assertSourceBindingUnchanged(initial, { ...initial, sourceTreeSha256: "7".repeat(64) }),
    ).toThrow("source changed");
  });

  it("overrides a malicious repository-local fsmonitor for trusted status", async () => {
    const root = await createCanonicalTemporaryDirectory("sssf-stage0-p2-trusted-git-test-");
    try {
      await createTrackedP2Fixture(root);
      const monitorPath = join(root, "malicious-fsmonitor.sh");
      const markerPath = `${monitorPath}.marker`;
      await writeFile(monitorPath, '#!/bin/sh\n: > "$0.marker"\n', "utf8");
      await chmod(monitorPath, 0o700);
      await fixtureGit(root, ["config", "--local", "core.fsmonitor", monitorPath]);
      await fixtureGit(root, ["status", "--porcelain=v1"]);
      await access(markerPath);
      await rm(markerPath);

      const result = await runTrustedGitAt(root, ["status", "--porcelain=v1", "--untracked-files=all"]);

      expect(result.exitCode).toBe(0);
      for (const override of [
        "core.fsmonitor=false",
        "core.hooksPath=/dev/null",
        "core.untrackedCache=false",
      ]) {
        const index = result.args.indexOf(override);
        expect(result.args[index - 1]).toBe("-c");
      }
      await expect(access(markerPath)).rejects.toThrow();
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  it("rejects helper bytes that differ from HEAD even when trusted status appears clean", async () => {
    const root = await createCanonicalTemporaryDirectory("sssf-stage0-p2-source-tree-test-");
    try {
      const { commitSha, helperPath } = await createTrackedP2Fixture(root);
      await fixtureGit(root, ["update-index", "--assume-unchanged", "prototypes/p2-sandbox/src/helper.ts"]);
      await writeFile(helperPath, 'export const marker = "changed";\n', "utf8");

      const status = await runTrustedGitAt(root, ["status", "--porcelain=v1", "--untracked-files=all"]);
      expect(status.stdout).toBe("");
      await expect(readP2SourceBinding(root, commitSha)).rejects.toThrow("HEAD blob");
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  it("rejects index drift even when working bytes still match HEAD", async () => {
    const root = await createCanonicalTemporaryDirectory("sssf-stage0-p2-index-tree-test-");
    try {
      const { commitSha, helperPath } = await createTrackedP2Fixture(root);
      await writeFile(helperPath, 'export const marker = "staged";\n', "utf8");
      await fixtureGit(root, ["add", "--", "prototypes/p2-sandbox/src/helper.ts"]);
      await writeFile(helperPath, 'export const marker = "head";\n', "utf8");

      await expect(readP2SourceBinding(root, commitSha)).rejects.toThrow("index");
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  it("does not execute repository filters while binding modified raw bytes", async () => {
    const root = await createCanonicalTemporaryDirectory("sssf-stage0-p2-filter-test-");
    try {
      const { commitSha, helperPath } = await createTrackedP2Fixture(root);
      const filterPath = join(root, "malicious-filter.sh");
      const markerPath = `${filterPath}.marker`;
      await writeFile(filterPath, `#!/bin/sh\n: > "${markerPath}"\nexit 1\n`, "utf8");
      await chmod(filterPath, 0o700);
      await fixtureGit(root, ["config", "--local", "filter.demo.clean", filterPath]);
      await fixtureGit(root, ["config", "--local", "filter.demo.process", filterPath]);
      await fixtureGit(root, ["config", "--local", "filter.demo.required", "true"]);
      await writeFile(helperPath, 'export const marker = "changed";\n', "utf8");

      await runCommand("/usr/bin/git", ["-c", "core.fsmonitor=false", "status", "--porcelain=v1"], { cwd: root });
      await access(markerPath);
      await rm(markerPath);
      await expect(readP2SourceBinding(root, commitSha)).rejects.toThrow("HEAD blob");
      await expect(access(markerPath)).rejects.toThrow();
      expect(await readFile(join(process.cwd(), "prototypes", "p2-sandbox", "src", "cli.ts"), "utf8")).not.toContain(
        'runTrustedGit(["status"',
      );
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  it("rejects an ignored shadow module that trusted status does not expose", async () => {
    const root = await createCanonicalTemporaryDirectory("sssf-stage0-p2-shadow-source-test-");
    try {
      const { commitSha } = await createTrackedP2Fixture(root);
      const shadowPath = join(root, "prototypes", "p2-sandbox", "src", "helper.js");
      await writeFile(shadowPath, 'export const marker = "shadow";\n', "utf8");
      await writeFile(join(root, ".git", "info", "exclude"), "prototypes/p2-sandbox/src/helper.js\n", "utf8");

      const status = await runTrustedGitAt(root, ["status", "--porcelain=v1", "--untracked-files=all"]);
      expect(status.stdout).toBe("");
      await expect(readP2SourceBinding(root, commitSha)).rejects.toThrow("unexpected source entry");
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  it("rejects an ignored prototype-kit shadow module outside the P2 source root", async () => {
    const root = await createCanonicalTemporaryDirectory("sssf-stage0-p2-kit-shadow-test-");
    try {
      const { commitSha } = await createTrackedP2Fixture(root);
      const shadowPath = join(root, "packages", "prototype-kit", "src", "index.js");
      await writeFile(shadowPath, 'export const kit = "shadow";\n', "utf8");
      await writeFile(join(root, ".git", "info", "exclude"), "packages/prototype-kit/src/index.js\n", "utf8");

      await expect(readP2SourceBinding(root, commitSha)).rejects.toThrow("unexpected source entry");
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  it("targets every exact Docker worker resource and hard-fails verified residue", async () => {
    const descriptor = createDockerWorkerCleanupDescriptor("q-parent-owned");
    const commands: string[][] = [];
    const runner = async (args: readonly string[]): Promise<CommandResult> => {
      commands.push([...args]);
      const isResidueCheck =
        args[0] === "ps" && args.some((argument) => argument.includes(descriptor.sentinelName));
      return {
        command: "/usr/bin/docker",
        args,
        exitCode: 0,
        stdout: isResidueCheck ? `${descriptor.sentinelName}\n` : "",
        stderr: "",
        durationMs: 1,
      };
    };

    await expect(cleanupDockerWorkerResources(runner, descriptor)).rejects.toThrow("residue");
    expect(commands).toEqual(
      expect.arrayContaining([
        ["rm", "-f", descriptor.sandboxName],
        ["rm", "-f", descriptor.imageCheckName],
        ["rm", "-f", descriptor.sentinelName],
        ["rm", "-f", descriptor.positiveControlName],
        ["network", "rm", descriptor.networkName],
      ]),
    );
  });

  it("retains the exact freshly compiled runner and its hash after temporary compilation cleanup", async () => {
    const root = await createCanonicalTemporaryDirectory("sssf-stage0-p2-retained-runner-test-");
    const sourcePath = join(root, "attack-runner.ts");
    const rawRoot = join(root, "raw");
    await mkdir(rawRoot);
    await writeFile(sourcePath, 'export const marker: string = "retained";\n', "utf8");
    try {
      const retained = await retainCompiledAttackRunner(sourcePath, rawRoot);
      const bytes = await readFile(retained.path);
      expect(await stat(retained.path)).toMatchObject({ mode: expect.any(Number) });
      expect(bytes.toString("utf8")).toContain("retained");
      expect(sha256(bytes)).toBe(retained.sha256);
      expect(retained.sourceSha256).toBe(sha256(await readFile(sourcePath)));
      expect((await readdir(rawRoot)).filter((entry) => entry.startsWith("sssf-stage0-p2-runner-"))).toEqual([]);
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });
});
