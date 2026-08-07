import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { SingleWorktreeManager } from "../src/index.js";

describe("SingleWorktreeManager", () => {
  it("creates an isolated branch, delegates an approved modification, and checkpoints it", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "sssf-product-pi-workspace-")));
    const repository = join(root, "repository");
    const workspaceRoot = join(root, "owned-workspaces");
    execFileSync("git", ["init", repository]);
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
});
