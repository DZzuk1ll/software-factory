import { mkdtemp, mkdir, realpath, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ProjectScanError, scanProject } from "../src/index.js";

describe("read-only project scanner", () => {
  it("recognizes a Git worktree and bounded package metadata without running it", async () => {
    const root = await mkdtemp(join(tmpdir(), "sssf-project-profile-"));
    await mkdir(join(root, ".git"));
    await writeFile(join(root, "package.json"), JSON.stringify({ name: "sample-app", scripts: { postinstall: "exit 99" } }));
    await writeFile(join(root, ".env"), "SECRET=must-not-be-read");

    await expect(scanProject(root)).resolves.toMatchObject({
      canonicalPath: await realpath(root),
      displayName: "sample-app",
      repositoryKind: "git",
      detectedStack: ["Node.js"],
    });
  });

  it("canonicalizes the selected path and supports linked worktrees", async () => {
    const root = await mkdtemp(join(tmpdir(), "sssf-project-profile-"));
    const link = `${root}-link`;
    await writeFile(join(root, ".git"), "gitdir: /private/example/.git/worktrees/task");
    await symlink(root, link);

    await expect(scanProject(link)).resolves.toMatchObject({
      canonicalPath: await realpath(root),
      repositoryKind: "git",
    });
  });

  it.each([
    ["missing", "/definitely/missing/sssf-project"],
    ["not-git", undefined],
  ])("rejects %s paths explicitly", async (_case, selectedPath) => {
    const path = selectedPath ?? (await mkdtemp(join(tmpdir(), "sssf-project-profile-")));
    await expect(scanProject(path)).rejects.toBeInstanceOf(ProjectScanError);
  });
});
