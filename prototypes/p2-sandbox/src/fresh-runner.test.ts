import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { withFreshAttackRunner } from "./fresh-runner.js";
import { canonicalTemporaryRoot, createCanonicalTemporaryDirectory } from "./test-paths.js";

describe("P2 fresh attack runner", () => {
  it("transpiles current source under TMPDIR and removes it without reading stale build output", async () => {
    const workspaceRoot = await createCanonicalTemporaryDirectory("sssf-stage0-p2-fresh-runner-test-");
    const temporaryRoot = await canonicalTemporaryRoot();
    const sourceDirectory = join(workspaceRoot, "prototypes", "p2-sandbox", "src");
    const staleDirectory = join(workspaceRoot, ".build", "prototypes", "p2-sandbox", "src");
    const sourcePath = join(sourceDirectory, "attack-runner.ts");
    const stalePath = join(staleDirectory, "attack-runner.js");
    await Promise.all([mkdir(sourceDirectory, { recursive: true }), mkdir(staleDirectory, { recursive: true })]);
    await writeFile(sourcePath, 'export const marker: string = "fresh-source-marker";\n', "utf8");
    await writeFile(stalePath, 'export const marker = "stale-build-marker";\n', "utf8");
    let generatedPath = "";
    try {
      await withFreshAttackRunner({ sourcePath, temporaryRoot }, async (runnerPath) => {
        generatedPath = runnerPath;
        const output = await readFile(runnerPath, "utf8");
        expect(runnerPath.startsWith(`${temporaryRoot}/sssf-stage0-p2-runner-`)).toBe(true);
        expect(output).toContain("fresh-source-marker");
        expect(output).not.toContain("stale-build-marker");
      });
      await expect(stat(generatedPath)).rejects.toThrow();
    } finally {
      await rm(workspaceRoot, { force: true, recursive: true });
    }
  });
});
