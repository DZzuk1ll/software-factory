import { resolve } from "node:path";
import { runCommand, type CommandResult } from "../../../packages/prototype-kit/src/index.js";
import { OidSchema } from "./schema.js";

const IDENTITY_ARGS = ["-c", "user.name=sssf-stage0-p3", "-c", "user.email=sssf-stage0-p3@example.test"] as const;

export interface GitCommand {
  readonly args: readonly string[];
  readonly cwd: string;
}

export interface GitWorktree {
  readonly path: string;
  readonly head: string;
  readonly branch?: string;
}

export class GitRepository {
  readonly cwd: string;
  readonly commands: GitCommand[];

  constructor(cwd: string, commands: GitCommand[] = []) {
    this.cwd = resolve(cwd);
    this.commands = commands;
  }

  async initialize(path: string, bare = false): Promise<{ readonly path: string }> {
    await this.execute(["init", ...(bare ? ["--bare"] : ["--initial-branch=main"]), path]);
    return { path: resolve(path) };
  }

  async addRemote(name: string, url: string): Promise<{ readonly name: string }> {
    await this.execute(["remote", "add", name, url]);
    return { name };
  }

  async pushRef(remote: string, ref: string): Promise<{ readonly ref: string }> {
    await this.execute(["push", remote, `${ref}:${ref}`]);
    return { ref };
  }

  async readRef(ref: string): Promise<{ readonly oid: string | null }> {
    const result = await this.executeResult(["rev-parse", "--verify", "--quiet", ref]);
    if (result.exitCode === 1) return { oid: null };
    this.requireSuccess(result);
    return { oid: OidSchema.parse(result.stdout.trim()) };
  }

  async updateRefCas(ref: string, newOid: string, expectedOldOid: string): Promise<{ readonly updated: boolean }> {
    OidSchema.parse(newOid);
    OidSchema.parse(expectedOldOid);
    const result = await this.executeResult(["update-ref", ref, newOid, expectedOldOid]);
    return { updated: result.exitCode === 0 };
  }

  async createWorktree(path: string, ref: string): Promise<{ readonly path: string; readonly indexPath: string }> {
    const branch = ref.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) : ref;
    await this.execute(["worktree", "add", path, branch]);
    const repository = new GitRepository(path, this.commands);
    const indexPath = await repository.indexPath();
    return { path: resolve(path), indexPath: indexPath.path };
  }

  async removeWorktree(path: string): Promise<{ readonly path: string; readonly removed: true }> {
    await this.execute(["worktree", "remove", path]);
    return { path: resolve(path), removed: true };
  }

  async commitAll(message: string): Promise<{ readonly oid: string }> {
    await this.execute(["add", "--all"]);
    await this.execute([...IDENTITY_ARGS, "commit", "--no-gpg-sign", "-m", message]);
    const head = await this.readRef("HEAD");
    if (head.oid === null) throw new Error("Git commit did not produce HEAD.");
    return { oid: head.oid };
  }

  async mergeNoCommit(ref: string): Promise<{ readonly merged: boolean; readonly headOid: string }> {
    const result = await this.executeResult(["merge", "--no-commit", "--no-ff", ref]);
    const head = await this.readRef("HEAD");
    if (head.oid === null) throw new Error("Git merge did not retain HEAD.");
    return { merged: result.exitCode === 0, headOid: head.oid };
  }

  async fsck(): Promise<{ readonly clean: boolean }> {
    const result = await this.executeResult(["fsck", "--strict"]);
    return { clean: result.exitCode === 0 };
  }

  async worktreeList(): Promise<{ readonly worktrees: readonly GitWorktree[] }> {
    const output = await this.execute(["worktree", "list", "--porcelain"]);
    const worktrees = output
      .trim()
      .split("\n\n")
      .filter((entry) => entry.length > 0)
      .map((entry) => this.decodeWorktree(entry));
    return { worktrees };
  }

  async worktreeStatus(): Promise<{ readonly status: string }> {
    const output = await this.execute(["status", "--porcelain"]);
    return { status: output };
  }

  async indexPath(): Promise<{ readonly path: string }> {
    const output = await this.execute(["rev-parse", "--git-path", "index"]);
    return { path: resolve(this.cwd, output.trim()) };
  }

  private decodeWorktree(entry: string): GitWorktree {
    const lines = entry.split("\n");
    const path = lines.find((line) => line.startsWith("worktree "))?.slice("worktree ".length);
    const head = lines.find((line) => line.startsWith("HEAD "))?.slice("HEAD ".length);
    const branch = lines.find((line) => line.startsWith("branch "))?.slice("branch ".length);
    if (path === undefined || head === undefined) throw new Error("Invalid git worktree list output.");
    return branch === undefined
      ? { path: resolve(path), head: OidSchema.parse(head) }
      : { path: resolve(path), head: OidSchema.parse(head), branch };
  }

  private async execute(args: readonly string[]): Promise<string> {
    const result = await this.executeResult(args);
    this.requireSuccess(result);
    return result.stdout;
  }

  private async executeResult(args: readonly string[]): Promise<CommandResult> {
    this.commands.push({ args, cwd: this.cwd });
    return await runCommand("git", args, { cwd: this.cwd });
  }

  private requireSuccess(result: CommandResult): void {
    if (result.exitCode === 0) return;
    const detail = (result.stderr || result.stdout).trim().slice(0, 500);
    throw new Error(`git ${result.args.join(" ")} failed with ${result.exitCode}: ${detail}`);
  }
}
