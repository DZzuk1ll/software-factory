import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { runCommand } from "../../../packages/prototype-kit/src/index.js";
import { runFailureMatrix } from "./harness.js";
import { collectCleanCommit, summarizeMatrix } from "./cli.js";

describe("P3 evidence CLI", () => {
  it("derives bounded passing facts from one real complete matrix", async () => {
    const results = await runFailureMatrix({ iterations: 1, deadlineMs: 30_000 });
    const summary = summarizeMatrix(results);

    expect(summary.scenarioCount).toBe(6);
    expect(summary.eventContinuityPassed).toBe(true);
    expect(summary.projectionRebuildPassed).toBe(true);
    expect(summary.taskEventCount).toBeGreaterThanOrEqual(6);
    expect(summary.assertions.every((assertion) => assertion.passed)).toBe(true);
    expect(summary.assertions.map((assertion) => assertion.name)).toContain("all scenarios passed fsck");
    expect(summary.assertions.map((assertion) => assertion.name)).toContain(
      "all task event histories are continuous and append-only",
    );
    expect(summary.assertions.map((assertion) => assertion.name)).toContain(
      "all task projections rebuild exactly from events",
    );
    expect(Buffer.byteLength(JSON.stringify(summary))).toBeLessThan(64 * 1024);
  }, 120_000);

  it("rejects a dirty or moved commit before an evidence report can be written", async () => {
    const stageRoot = resolve(import.meta.dirname, "../../../tmp/stage0");
    await mkdir(stageRoot, { recursive: true });
    const root = await mkdtemp(join(stageRoot, "sssf-stage0-p3-cli-"));
    try {
      await git(root, ["init"]);
      await git(root, ["config", "user.name", "Stage Zero Test"]);
      await git(root, ["config", "user.email", "stage-zero@example.invalid"]);
      await writeFile(resolve(root, "README.md"), "base\n");
      await git(root, ["add", "README.md"]);
      await git(root, ["commit", "-m", "base"]);
      const commit = (await git(root, ["rev-parse", "HEAD"])).stdout.trim();

      await writeFile(resolve(root, "README.md"), "changed\n");
      await expect(collectCleanCommit(root, commit)).rejects.toThrow("clean implementation commit");

      await git(root, ["add", "README.md"]);
      await git(root, ["commit", "-m", "moved"]);
      await expect(collectCleanCommit(root, commit)).rejects.toThrow("changed during generation");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

async function git(root: string, args: readonly string[]) {
  const result = await runCommand("git", args, { cwd: root });
  if (result.exitCode !== 0) throw new Error(result.stderr);
  return result;
}
