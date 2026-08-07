import { join, resolve } from "node:path";
import { runCommand } from "../../../packages/prototype-kit/src/index.js";
import { describe, expect, it } from "vitest";
import { resolveP1HarnessInvocation } from "../src/harness.js";

describe("P1 harness CLI", () => {
  it("defaults empty arguments to HEAD and standard publication paths", async () => {
    const repositoryRoot = resolve(import.meta.dirname, "../../..");
    const packageRoot = join(repositoryRoot, "prototypes", "p1-side-effects");
    const head = await runCommand("git", ["rev-parse", "HEAD"], { cwd: packageRoot });
    expect(head.exitCode).toBe(0);

    await expect(resolveP1HarnessInvocation(packageRoot, [])).resolves.toEqual({
      repositoryRoot,
      commitSha: head.stdout.trim(),
      evidencePath: join(repositoryRoot, "docs", "prototypes", "evidence", "p1.json"),
      artifactBase: join(repositoryRoot, "artifacts", "stage0", "p1"),
    });
  });

  it.each([
    ["direct", []],
    ["pnpm passthrough", ["--"]],
  ] as const)("preserves %s explicit arguments", async (_mode, prefix) => {
    const root = resolve(import.meta.dirname, "../../..");
    const commitSha = "a".repeat(40);

    await expect(
      resolveP1HarnessInvocation(root, [
        ...prefix,
        "--commit",
        commitSha,
        "--evidence",
        "tmp/custom-p1.json",
        "--artifacts",
        "artifacts/custom-p1",
      ]),
    ).resolves.toEqual({
      repositoryRoot: root,
      commitSha,
      evidencePath: join(root, "tmp", "custom-p1.json"),
      artifactBase: join(root, "artifacts", "custom-p1"),
    });
  });
});
