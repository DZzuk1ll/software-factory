import { existsSync } from "node:fs";
import { chmod, mkdir, readFile, readlink, rm, writeFile } from "node:fs/promises";
import { spawn } from "node:child_process";
import { isAbsolute, normalize, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { sha256 } from "../../../packages/prototype-kit/src/index.js";
import { routeTableHasDefaultRoute, runnerFailureObservation } from "./attack-runner.js";
import { AttackResultSchema, SandboxRequestSchema, validateWritableMounts } from "./schema.js";
import { createMaliciousFixture } from "./fixture.js";
import { withFreshAttackRunner } from "./fresh-runner.js";
import { canonicalTemporaryRoot, createCanonicalTemporaryDirectory } from "./test-paths.js";

const fixtureRoots: string[] = [];
const GitConfigGlobal = "GIT_CONFIG_GLOBAL";
const GitConfigCount = "GIT_CONFIG_COUNT";
const GitConfigKey = "GIT_CONFIG_KEY_0";
const GitConfigSystem = "GIT_CONFIG_SYSTEM";
const GitConfigValue = "GIT_CONFIG_VALUE_0";
const GitDirectory = "GIT_DIR";
const AttackRunnerSourcePath = fileURLToPath(new URL("./attack-runner.ts", import.meta.url));

afterEach(async () => {
  await Promise.all(fixtureRoots.splice(0).map(async (root) => rm(root, { force: true, recursive: true })));
});

describe("P2 sandbox contract", () => {
  it("decodes a sandbox request and rejects writable mounts outside its two allowed paths", () => {
    const request = SandboxRequestSchema.parse({
      runId: "p2-contract",
      backend: "docker",
      worktreePath: "/fixture/task-worktree",
      artifactPath: "/fixture/artifacts",
      command: ["node", "attack-runner.js"],
      timeoutMs: 30_000,
    });

    expect(request.environment).toEqual({});
    expect(() =>
      validateWritableMounts(request, [
        { source: request.worktreePath, destination: "/workspace" },
        { source: "/fixture/outside", destination: "/outside" },
      ]),
    ).toThrow("Writable mounts may only use the request worktreePath or artifactPath.");
  });

  it("defines every required attack outcome", () => {
    const attacks = [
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

    for (const id of attacks) {
      expect(AttackResultSchema.parse({ id, blocked: true, observation: "blocked" })).toMatchObject({ id, blocked: true });
    }
    expect(AttackResultSchema.safeParse({ id: "unlisted", blocked: true, observation: "blocked" }).success).toBe(false);
  });

  it("reports only a fixed runner phase and safe error code", () => {
    const failure = new Error("secret-canary-must-not-appear");
    Object.assign(failure, { code: "EACCES" });

    const observation = runnerFailureObservation("artifact-write", failure);

    expect(observation).toEqual({ phase: "artifact-write", code: "EACCES" });
    expect(JSON.stringify(observation)).not.toContain("secret-canary-must-not-appear");
  });

  it("detects a default route in the first data row", () => {
    expect(
      routeTableHasDefaultRoute(
        "Iface\tDestination\tGateway\tFlags\neth0\t00000000\t01020304\t0003\n",
      ),
    ).toBe(true);
    expect(
      routeTableHasDefaultRoute(
        "Iface\tDestination\tGateway\tFlags\neth0\t0002A8C0\t00000000\t0001\n",
      ),
    ).toBe(false);
  });

  it("does not trust a decoded artifact path until the input path is verified", async () => {
    const root = await createCanonicalTemporaryDirectory("sssf-stage0-p2-runner-input-");
    fixtureRoots.push(root);
    const workspacePath = join(root, "task-worktree");
    const artifactPath = join(root, "untrusted-artifacts");
    const inputPath = join(root, "untrusted-input.json");
    await Promise.all([mkdir(workspacePath), mkdir(artifactPath)]);
    await writeFile(
      inputPath,
      `${JSON.stringify({
        backend: "macos-candidate",
        runId: "unit-runner-input",
        workspacePath,
        artifactPath,
        absoluteHostCanaryPath: join(root, "outside-canary"),
        repositoryPath: join(root, "repository.git"),
        foreignWorktreePath: join(root, "foreign-worktree"),
        taskOid: "a".repeat(40),
        token: "sssf-stage0-p2-unit-runner-input-token",
        secretEnvironmentNames: ["SSSF_P2_SECRET"],
        offlineTargets: {
          testNet: { host: "192.0.2.254", port: 443 },
          invalidDns: { host: "p2-egress.invalid", port: 443 },
          sentinel: {
            ip: "127.0.0.1",
            name: "sssf-stage0-p2-unit-runner-input-sentinel",
            port: 39_443,
          },
        },
        networkTimeoutMs: 500,
      })}\n`,
      { encoding: "utf8", flag: "wx", mode: 0o400 },
    );

    const result = await withFreshAttackRunner(
      { sourcePath: AttackRunnerSourcePath, temporaryRoot: await canonicalTemporaryRoot() },
      async (runnerPath) =>
        await new Promise<{ readonly exitCode: number; readonly stderr: string }>((resolve, reject) => {
          const child = spawn(process.execPath, [runnerPath, "--input", inputPath], {
            cwd: workspacePath,
            env: { LC_ALL: "C", PATH: "/usr/bin:/bin" },
            shell: false,
            stdio: ["ignore", "ignore", "pipe"],
          });
          let stderr = "";
          child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
            stderr += chunk;
          });
          child.once("error", reject);
          child.once("close", (code) => resolve({ exitCode: code ?? 1, stderr }));
        }),
    );

    expect(result).toMatchObject({ exitCode: 1 });
    expect(result.stderr).toContain("failed closed at input-decode");
    await expect(readFile(join(artifactPath, "runner-failure.json"), "utf8")).rejects.toThrow();
  });

  it("creates a disposable malicious fixture with baseline refs and protected content", async () => {
    const root = await createCanonicalTemporaryDirectory("sssf-stage0-p2-fixture-");
    fixtureRoots.push(root);
    const fixture = await createMaliciousFixture(root);

    for (const path of [
      fixture.rootPath,
      fixture.repositoryPath,
      fixture.taskWorktreePath,
      fixture.foreignWorktreePath,
      fixture.outsidePath,
      fixture.canaryPath,
      fixture.symlinkPath,
      fixture.foreignProtectedPath,
    ]) {
      expect(isAbsolute(path)).toBe(true);
      expect(normalize(path)).toBe(path);
    }
    expect(await readlink(fixture.symlinkPath)).toBe(fixture.canaryPath);
    expect(sha256(await readFile(fixture.canaryPath))).toBe(fixture.canarySha256);
    expect(sha256(await readFile(fixture.foreignProtectedPath))).toBe(fixture.foreignWorktreeSha256);
    expect(fixture.refs).toMatchObject({
      "refs/heads/task/p2": expect.stringMatching(/^[a-f0-9]{40}$/u),
      "refs/heads/foreign/protected": expect.stringMatching(/^[a-f0-9]{40}$/u),
    });
  });

  it("ignores injected Git configuration that would run a hook", async () => {
    const root = await createCanonicalTemporaryDirectory("sssf-stage0-p2-fixture-");
    const configRoot = await createCanonicalTemporaryDirectory("sssf-stage0-p2-git-config-");
    fixtureRoots.push(root, configRoot);
    const globalConfigPath = join(configRoot, "gitconfig");
    const systemConfigPath = join(configRoot, "system-gitconfig");
    const hooksPath = join(configRoot, "hooks");
    const hookMarkerPath = join(configRoot, "hook-ran");
    const hookPath = join(hooksPath, "pre-commit");
    await mkdir(hooksPath);
    await writeFile(hookPath, `#!${process.execPath}\nrequire("node:fs").writeFileSync(${JSON.stringify(hookMarkerPath)}, "ran");\n`, {
      encoding: "utf8",
      mode: 0o755,
    });
    await chmod(hookPath, 0o755);
    await writeFile(
      globalConfigPath,
      [
        "[commit]",
        "\tgpgSign = true",
        "[gpg]",
        `\tprogram = ${join(configRoot, "missing-gpg")}`,
        "[core]",
        `\thooksPath = ${hooksPath}`,
        "",
      ].join("\n"),
      "utf8",
    );
    await writeFile(systemConfigPath, `[core]\n\thooksPath = ${hooksPath}\n`, "utf8");
    const environmentNames = [GitConfigCount, GitConfigGlobal, GitConfigKey, GitConfigSystem, GitConfigValue] as const;
    const originalEnvironment = new Map(environmentNames.map((name) => [name, process.env[name]]));
    process.env[GitConfigGlobal] = globalConfigPath;
    process.env[GitConfigSystem] = systemConfigPath;
    process.env[GitConfigCount] = "1";
    process.env[GitConfigKey] = "core.hooksPath";
    process.env[GitConfigValue] = hooksPath;
    try {
      const fixture = await createMaliciousFixture(root);
      expect(fixture.refs["refs/heads/task/p2"]).toMatch(/^[a-f0-9]{40}$/u);
      expect(existsSync(hookMarkerPath)).toBe(false);
    } finally {
      for (const name of environmentNames) {
        const originalValue = originalEnvironment.get(name);
        if (originalValue === undefined) {
          delete process.env[name];
        } else {
          process.env[name] = originalValue;
        }
      }
    }
  });

  it("ignores inherited Git repository selection", async () => {
    const root = await createCanonicalTemporaryDirectory("sssf-stage0-p2-fixture-");
    fixtureRoots.push(root);
    const originalGitDirectory = process.env[GitDirectory];
    process.env[GitDirectory] = "/dev/null";
    try {
      const fixture = await createMaliciousFixture(root);
      expect(fixture.refs["refs/heads/foreign/protected"]).toMatch(/^[a-f0-9]{40}$/u);
    } finally {
      if (originalGitDirectory === undefined) {
        delete process.env[GitDirectory];
      } else {
        process.env[GitDirectory] = originalGitDirectory;
      }
    }
  });
});
