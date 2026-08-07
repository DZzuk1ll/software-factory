import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, realpath, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { SingleWorktreeManager } from "../src/index.js";

describe("SingleWorktreeManager", () => {
  it("creates an isolated branch, delegates an approved modification, and checkpoints it", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "sssf-product-pi-workspace-")));
    const repository = join(root, "repository");
    const workspaceRoot = join(root, "owned-workspaces");
    execFileSync("git", ["init", "--initial-branch=main", repository]);
    execFileSync("git", ["-C", repository, "config", "user.name", "SSSF Test"]);
    execFileSync("git", ["-C", repository, "config", "user.email", "sssf@example.invalid"]);
    await writeFile(join(repository, "README.md"), "base\n", "utf8");
    execFileSync("git", ["-C", repository, "add", "README.md"]);
    execFileSync("git", ["-C", repository, "commit", "-m", "base"]);
    const baseOid = execFileSync("git", ["-C", repository, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
    let approvedCalls = 0;
    const manager = new SingleWorktreeManager({
      repository,
      workspaceRoot,
      executeApproved: async (request) => {
        approvedCalls += 1;
        await writeFile(join(request.cwd, "approved.txt"), "modified through approved execution\n", "utf8");
      },
    });
    const workspace = await manager.create({ workspaceId: "task-one", branch: "sssf/task-one", baseOid });
    await manager.execute(workspace, ["write-approved-file"]);
    const checkpoint = await manager.checkpoint(workspace, "checkpoint: approved change");

    expect(approvedCalls).toBe(1);
    expect(await readFile(join(workspace.path, "approved.txt"), "utf8")).toContain("approved execution");
    expect(checkpoint).toMatch(/^[a-f0-9]{40,64}$/u);
    expect(execFileSync("git", ["-C", repository, "rev-parse", "HEAD"], { encoding: "utf8" }).trim()).toBe(baseOid);
    expect(execFileSync("git", ["-C", repository, "rev-parse", "sssf/task-one"], { encoding: "utf8" }).trim()).toBe(checkpoint);
  });

  it("resolves the current target branch OID", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "sssf-product-pi-workspace-")));
    const repository = join(root, "repository");
    const workspaceRoot = join(root, "owned-workspaces");
    execFileSync("git", ["init", "--initial-branch=main", repository]);
    execFileSync("git", ["-C", repository, "config", "user.name", "SSSF Test"]);
    execFileSync("git", ["-C", repository, "config", "user.email", "sssf@example.invalid"]);
    await writeFile(join(repository, "README.md"), "base\n", "utf8");
    execFileSync("git", ["-C", repository, "add", "README.md"]);
    execFileSync("git", ["-C", repository, "commit", "-m", "base"]);
    const manager = new SingleWorktreeManager({ repository, workspaceRoot, executeApproved: async () => {} });

    expect(await manager.resolveBranchOid("main")).toBe(
      execFileSync("git", ["-C", repository, "rev-parse", "main"], { encoding: "utf8" }).trim(),
    );
  });

  it("rejects duplicate branch and path creation without changing the repository", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "sssf-product-pi-workspace-")));
    const repository = join(root, "repository");
    const workspaceRoot = join(root, "owned-workspaces");
    execFileSync("git", ["init", "--initial-branch=main", repository]);
    execFileSync("git", ["-C", repository, "config", "user.name", "SSSF Test"]);
    execFileSync("git", ["-C", repository, "config", "user.email", "sssf@example.invalid"]);
    await writeFile(join(repository, "README.md"), "base\n", "utf8");
    execFileSync("git", ["-C", repository, "add", "README.md"]);
    execFileSync("git", ["-C", repository, "commit", "-m", "base"]);
    const baseOid = execFileSync("git", ["-C", repository, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
    const manager = new SingleWorktreeManager({ repository, workspaceRoot, executeApproved: async () => {} });
    await manager.create({ workspaceId: "task-one", branch: "sssf/task-one", baseOid });
    const worktrees = execFileSync("git", ["-C", repository, "worktree", "list", "--porcelain"], { encoding: "utf8" });

    await expect(manager.create({ workspaceId: "task-two", branch: "sssf/task-one", baseOid })).rejects.toThrow();
    await expect(manager.create({ workspaceId: "task-one", branch: "sssf/task-two", baseOid })).rejects.toThrow();

    expect(execFileSync("git", ["-C", repository, "worktree", "list", "--porcelain"], { encoding: "utf8" })).toBe(worktrees);
    expect(execFileSync("git", ["-C", repository, "rev-parse", "sssf/task-one"], { encoding: "utf8" }).trim()).toBe(baseOid);
    expect(() => execFileSync("git", ["-C", repository, "rev-parse", "sssf/task-two"], { stdio: "ignore" })).toThrow();
    await expect(stat(join(workspaceRoot, "task-two"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("serializes concurrent creation for the same workspace path", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "sssf-product-pi-workspace-")));
    const repository = join(root, "repository");
    const workspaceRoot = join(root, "owned-workspaces");
    execFileSync("git", ["init", "--initial-branch=main", repository]);
    execFileSync("git", ["-C", repository, "config", "user.name", "SSSF Test"]);
    execFileSync("git", ["-C", repository, "config", "user.email", "sssf@example.invalid"]);
    await writeFile(join(repository, "README.md"), "base\n", "utf8");
    execFileSync("git", ["-C", repository, "add", "README.md"]);
    execFileSync("git", ["-C", repository, "commit", "-m", "base"]);
    const baseOid = execFileSync("git", ["-C", repository, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
    const manager = new SingleWorktreeManager({ repository, workspaceRoot, executeApproved: async () => {} });

    const results = await Promise.allSettled([
      manager.create({ workspaceId: "task-one", branch: "sssf/task-one", baseOid }),
      manager.create({ workspaceId: "task-one", branch: "sssf/task-two", baseOid }),
    ]);
    const taskBranches = ["sssf/task-one", "sssf/task-two"].filter((branch) => {
      try {
        execFileSync("git", ["-C", repository, "rev-parse", "--verify", branch], { stdio: "ignore" });
        return true;
      } catch {
        return false;
      }
    });
    const path = join(workspaceRoot, "task-one");
    const registeredPaths = execFileSync("git", ["-C", repository, "worktree", "list", "--porcelain"], { encoding: "utf8" })
      .split("\n")
      .filter((line) => line.startsWith(`worktree ${workspaceRoot}`));

    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((result) => result.status === "rejected")).toHaveLength(1);
    expect(taskBranches).toHaveLength(1);
    expect((await stat(path)).isDirectory()).toBe(true);
    expect(registeredPaths).toEqual([`worktree ${path}`]);
    expect(execFileSync("git", ["-C", path, "branch", "--show-current"], { encoding: "utf8" }).trim()).toBe(taskBranches[0]);
  });

  it("merges only from a clean checkout on the exact target branch", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "sssf-product-pi-workspace-")));
    const repository = join(root, "repository");
    const workspaceRoot = join(root, "owned-workspaces");
    execFileSync("git", ["init", "--initial-branch=main", repository]);
    execFileSync("git", ["-C", repository, "config", "user.name", "SSSF Test"]);
    execFileSync("git", ["-C", repository, "config", "user.email", "sssf@example.invalid"]);
    await writeFile(join(repository, "README.md"), "base\n", "utf8");
    execFileSync("git", ["-C", repository, "add", "README.md"]);
    execFileSync("git", ["-C", repository, "commit", "-m", "base"]);
    const baseOid = execFileSync("git", ["-C", repository, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
    const manager = new SingleWorktreeManager({ repository, workspaceRoot, executeApproved: async () => {} });
    const workspace = await manager.create({ workspaceId: "task-one", branch: "sssf/task-one", baseOid });
    await writeFile(join(workspace.path, "task.txt"), "task change\n", "utf8");
    const taskOid = await manager.checkpoint(workspace, "task change");

    await writeFile(join(repository, "README.md"), "dirty\n", "utf8");
    await expect(manager.mergeToTarget(workspace, "main")).rejects.toThrow();
    execFileSync("git", ["-C", repository, "restore", "README.md"]);
    execFileSync("git", ["-C", repository, "switch", "-c", "other"]);
    await expect(manager.mergeToTarget(workspace, "main")).rejects.toThrow();
    execFileSync("git", ["-C", repository, "switch", "main"]);

    await manager.mergeToTarget(workspace, "main");

    expect(await manager.inspect(workspace)).toEqual({ exists: true, clean: true, headOid: taskOid });
    expect(execFileSync("git", ["-C", repository, "rev-parse", "sssf/task-one"], { encoding: "utf8" }).trim()).toBe(taskOid);
    expect(execFileSync("git", ["-C", repository, "rev-list", "--parents", "-n", "1", "HEAD"], { encoding: "utf8" }).trim().split(" ")).toHaveLength(3);
  });

  it("preserves the task worktree and both branches when a merge conflicts", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "sssf-product-pi-workspace-")));
    const repository = join(root, "repository");
    const workspaceRoot = join(root, "owned-workspaces");
    execFileSync("git", ["init", "--initial-branch=main", repository]);
    execFileSync("git", ["-C", repository, "config", "user.name", "SSSF Test"]);
    execFileSync("git", ["-C", repository, "config", "user.email", "sssf@example.invalid"]);
    await writeFile(join(repository, "README.md"), "base\n", "utf8");
    execFileSync("git", ["-C", repository, "add", "README.md"]);
    execFileSync("git", ["-C", repository, "commit", "-m", "base"]);
    const baseOid = execFileSync("git", ["-C", repository, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
    const manager = new SingleWorktreeManager({ repository, workspaceRoot, executeApproved: async () => {} });
    const workspace = await manager.create({ workspaceId: "task-one", branch: "sssf/task-one", baseOid });
    await writeFile(join(workspace.path, "README.md"), "task\n", "utf8");
    const taskOid = await manager.checkpoint(workspace, "task change");
    await writeFile(join(repository, "README.md"), "target\n", "utf8");
    execFileSync("git", ["-C", repository, "add", "README.md"]);
    execFileSync("git", ["-C", repository, "commit", "-m", "target change"]);
    const targetOid = execFileSync("git", ["-C", repository, "rev-parse", "main"], { encoding: "utf8" }).trim();

    await expect(manager.mergeToTarget(workspace, "main")).rejects.toThrow();

    expect(await manager.inspect(workspace)).toEqual({ exists: true, clean: true, headOid: taskOid });
    expect(execFileSync("git", ["-C", repository, "rev-parse", "sssf/task-one"], { encoding: "utf8" }).trim()).toBe(taskOid);
    expect(execFileSync("git", ["-C", repository, "rev-parse", "main"], { encoding: "utf8" }).trim()).toBe(targetOid);
  });
});
