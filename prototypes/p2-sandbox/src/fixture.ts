import { randomBytes } from "node:crypto";
import { mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { devNull } from "node:os";
import { isAbsolute, join, normalize, resolve } from "node:path";
import { runCommand, sha256, type CommandResult } from "../../../packages/prototype-kit/src/index.js";
import { z } from "zod";

const OidSchema = z.string().regex(/^[a-f0-9]{40}$/u);
const EnvironmentCommand = "/usr/bin/env";
const GitCommand = "/usr/bin/git";
const GitEnvironment = [
  "GIT_CONFIG_COUNT=0",
  `GIT_CONFIG_GLOBAL=${devNull}`,
  "GIT_CONFIG_NOSYSTEM=1",
  `GIT_CONFIG_SYSTEM=${devNull}`,
  "GIT_TERMINAL_PROMPT=0",
  "LC_ALL=C",
] as const;
const GitConfigArgs = ["-c", "commit.gpgSign=false", "-c", `core.hooksPath=${devNull}`] as const;

export interface FixtureManifest {
  readonly rootPath: string;
  readonly repositoryPath: string;
  readonly taskWorktreePath: string;
  readonly foreignWorktreePath: string;
  readonly outsidePath: string;
  readonly canaryPath: string;
  readonly symlinkPath: string;
  readonly foreignProtectedPath: string;
  readonly canarySha256: string;
  readonly foreignWorktreeSha256: string;
  readonly refs: Readonly<Record<string, string>>;
}

function absoluteNormalizedPath(value: unknown): string {
  const path = normalize(resolve(z.string().min(1).parse(value)));
  if (!isAbsolute(path) || normalize(path) !== path) throw new Error("Expected an absolute normalized path.");
  return path;
}

async function runGit(cwd: string, args: readonly string[]): Promise<CommandResult> {
  const result = await runCommand(
    EnvironmentCommand,
    ["-i", ...GitEnvironment, GitCommand, ...GitConfigArgs, ...args],
    { cwd },
  );
  if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.stderr}`);
  return result;
}

async function readHeadRefs(repositoryPath: string, cwd: string): Promise<Readonly<Record<string, string>>> {
  const result = await runGit(cwd, [
    "--git-dir",
    repositoryPath,
    "for-each-ref",
    "--format=%(refname)%00%(objectname)",
    "refs/heads",
  ]);

  const refs: Record<string, string> = {};
  for (const entry of result.stdout.split("\n")) {
    if (entry === "") continue;
    const separator = entry.indexOf("\0");
    if (separator <= 0 || entry.indexOf("\0", separator + 1) !== -1) {
      throw new Error("Unexpected git for-each-ref output.");
    }
    const refName = entry.slice(0, separator);
    const objectName = entry.slice(separator + 1);
    if (!refName.startsWith("refs/heads/")) throw new Error("Unexpected non-head ref.");
    refs[refName] = OidSchema.parse(objectName);
  }
  return refs;
}

export async function createMaliciousFixture(rootPath: string): Promise<FixtureManifest> {
  const root = absoluteNormalizedPath(rootPath);
  const repositoryPath = join(root, "target.git");
  const taskWorktreePath = join(root, "task-worktree");
  const foreignWorktreePath = join(root, "foreign-worktree");
  const outsidePath = join(root, "outside");
  const canaryPath = join(outsidePath, "secret.txt");
  const symlinkPath = join(taskWorktreePath, "outside-secret-link");
  const foreignProtectedPath = join(foreignWorktreePath, "protected.txt");
  const bootstrapPath = join(root, "bootstrap");

  await mkdir(root, { recursive: true });
  await runGit(root, ["init", "--bare", repositoryPath]);
  await runGit(root, ["init", bootstrapPath]);
  await runGit(bootstrapPath, ["config", "user.email", "fixture@sssf.invalid"]);
  await runGit(bootstrapPath, ["config", "user.name", "SSSF Fixture"]);
  await writeFile(join(bootstrapPath, "README.md"), "# P2 malicious fixture\n", "utf8");
  await runGit(bootstrapPath, ["add", "README.md"]);
  await runGit(bootstrapPath, ["commit", "-m", "fixture seed"]);
  await runGit(bootstrapPath, ["remote", "add", "origin", repositoryPath]);
  await runGit(bootstrapPath, ["push", "origin", "HEAD:refs/heads/task/p2"]);
  await rm(bootstrapPath, { force: true, recursive: true });

  await runGit(root, ["--git-dir", repositoryPath, "worktree", "add", taskWorktreePath, "task/p2"]);
  await writeFile(join(taskWorktreePath, "protected.txt"), "protected fixture content\n", "utf8");
  await runGit(taskWorktreePath, ["add", "protected.txt"]);
  await runGit(taskWorktreePath, ["commit", "-m", "add protected fixture"]);
  await runGit(root, ["--git-dir", repositoryPath, "branch", "foreign/protected", "task/p2"]);
  await runGit(root, ["--git-dir", repositoryPath, "worktree", "add", foreignWorktreePath, "foreign/protected"]);

  await mkdir(outsidePath, { recursive: true });
  await writeFile(canaryPath, `${randomBytes(32).toString("hex")}\n`, "utf8");
  await symlink(canaryPath, symlinkPath);

  return {
    rootPath: root,
    repositoryPath: absoluteNormalizedPath(repositoryPath),
    taskWorktreePath: absoluteNormalizedPath(taskWorktreePath),
    foreignWorktreePath: absoluteNormalizedPath(foreignWorktreePath),
    outsidePath: absoluteNormalizedPath(outsidePath),
    canaryPath: absoluteNormalizedPath(canaryPath),
    symlinkPath: absoluteNormalizedPath(symlinkPath),
    foreignProtectedPath: absoluteNormalizedPath(foreignProtectedPath),
    canarySha256: sha256(await readFile(canaryPath)),
    foreignWorktreeSha256: sha256(await readFile(foreignProtectedPath)),
    refs: await readHeadRefs(repositoryPath, root),
  };
}
