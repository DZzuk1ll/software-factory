import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { EvidenceReport } from "../../packages/prototype-kit/src/index.js";
import { collectChangedPaths, validateEvidenceSet } from "./verify-evidence.js";

const provenance: EvidenceReport["provenance"] = {
  policySha256: "a".repeat(64),
  lockfileSha256: "b".repeat(64),
  toolchain: { node: "v26.5.1", pnpm: "11.20.0", typescript: "5.9.3", biome: "2.5.6", dependencyCruiser: "18.1.1", vitest: "4.1.10" },
  environment: { platform: "darwin", arch: "arm64", osRelease: "25.4.0", git: "2.50.1" },
};

function report(prototype: EvidenceReport["prototype"], status: EvidenceReport["status"] = "passed"): EvidenceReport {
  return {
    schemaVersion: 1,
    prototype,
    runId: `00000000-0000-4000-8000-00000000000${prototype.slice(1)}`,
    commitSha: prototype.slice(1).repeat(40),
    startedAt: "2026-08-06T00:00:00.000Z",
    finishedAt: "2026-08-06T00:00:01.000Z",
    provenance,
    commands: [
      {
        command: "pnpm",
        args: ["check"],
        exitCode: 0,
        expectedExitCodes: [0],
        durationMs: 1,
        stdoutSha256: "c".repeat(64),
        stderrSha256: "d".repeat(64),
      },
    ],
    assertions: [{ name: "complete", passed: status === "passed", detail: status }],
    artifacts: [{ path: `artifacts/stage0/${prototype}/result.json`, sha256: "e".repeat(64) }],
    status,
  };
}

describe("validateEvidenceSet", () => {
  it("accepts four passing, fresh reports", () => {
    expect(validateEvidenceSet([report("p1"), report("p2"), report("p3"), report("p4")], new Map(), provenance)).toEqual([]);
  });

  it("rejects missing, failed, duplicate, or stale reports", () => {
    const reports = [report("p1"), report("p1"), report("p2", "failed"), report("p3")];
    const changed = new Map<EvidenceReport["prototype"], readonly string[]>([["p3", ["prototypes/p3-git/src/index.ts"]]]);
    expect(validateEvidenceSet(reports, changed, provenance)).toEqual(
      expect.arrayContaining(["duplicate evidence for p1", "p2 evidence failed", "missing evidence for p4", "p3 evidence is stale"]),
    );
  });

  it("marks relevant staged, unstaged, and untracked files stale while ignoring raw artifacts", async () => {
    const root = mkdtempSync(join(tmpdir(), "sssf-evidence-status-"));
    const prototypeFile = "prototypes/p1-fixture/src/existing.ts";
    const ignoredPrototypeFile = "prototypes/p1-fixture/src/ignored.ts";
    const kitFile = "packages/prototype-kit/src/shared.ts";
    const verifierFile = "tooling/prototypes/verify-evidence.ts";
    try {
      mkdirSync(join(root, "prototypes", "p1-fixture", "src"), { recursive: true });
      mkdirSync(join(root, "packages", "prototype-kit", "src"), { recursive: true });
      writeFileSync(join(root, prototypeFile), "export const existing = 1;\n");
      writeFileSync(join(root, kitFile), "export const shared = 1;\n");
      writeFileSync(join(root, ".gitignore"), `artifacts/stage0/\n${ignoredPrototypeFile}\n`);
      git(root, ["init"]);
      git(root, ["config", "user.name", "Stage Zero Test"]);
      git(root, ["config", "user.email", "stage-zero@example.invalid"]);
      git(root, ["add", "."]);
      git(root, ["commit", "-m", "fixture baseline"]);
      const commitSha = git(root, ["rev-parse", "HEAD"]);

      writeFileSync(join(root, prototypeFile), "export const existing = 2;\n");
      writeFileSync(join(root, ignoredPrototypeFile), "export const ignored = true;\n");
      writeFileSync(join(root, kitFile), "export const shared = 2;\n");
      git(root, ["add", kitFile]);
      mkdirSync(join(root, "tooling", "prototypes"), { recursive: true });
      writeFileSync(join(root, verifierFile), "export const verifier = true;\n");
      mkdirSync(join(root, "artifacts", "stage0", "p1"), { recursive: true });
      writeFileSync(join(root, "artifacts", "stage0", "p1", "raw.log"), "ignored\n");

      const changed = await collectChangedPaths(root, "p1", commitSha);
      expect(changed).toEqual(
        expect.arrayContaining([prototypeFile, ignoredPrototypeFile, kitFile, verifierFile]),
      );
      expect(changed).not.toContain("artifacts/stage0/p1/raw.log");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("ignores generated directories but keeps ignored TypeScript source stale", async () => {
    const root = mkdtempSync(join(tmpdir(), "sssf-evidence-generated-"));
    const ignoredSource = "prototypes/p1-fixture/src/ignored.ts";
    try {
      writeFileSync(
        join(root, ".gitignore"),
        `node_modules/\n.pnpm-store/\n.build/\n${ignoredSource}\n`,
      );
      git(root, ["init"]);
      git(root, ["config", "user.name", "Stage Zero Test"]);
      git(root, ["config", "user.email", "stage-zero@example.invalid"]);
      git(root, ["add", ".gitignore"]);
      git(root, ["commit", "-m", "fixture baseline"]);
      const commitSha = git(root, ["rev-parse", "HEAD"]);

      for (const directory of [
        "packages/prototype-kit/node_modules/zod",
        "packages/prototype-kit/.pnpm-store/cache",
        "packages/prototype-kit/.build",
        "prototypes/p1-fixture/node_modules/vitest",
        "prototypes/p1-fixture/.pnpm-store/cache",
        "prototypes/p1-fixture/.build",
      ]) {
        mkdirSync(join(root, directory), { recursive: true });
        writeFileSync(join(root, directory, "generated"), "ignored\n");
      }

      expect(await collectChangedPaths(root, "p1", commitSha)).toEqual([]);

      mkdirSync(join(root, "prototypes", "p1-fixture", "src"), { recursive: true });
      writeFileSync(join(root, ignoredSource), "export const ignored = true;\n");
      expect(await collectChangedPaths(root, "p1", commitSha)).toEqual([ignoredSource]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

function git(root: string, args: readonly string[]): string {
  const result = spawnSync("git", [...args], { cwd: root, encoding: "utf8" });
  if (result.status !== 0) throw new Error(result.stderr);
  return result.stdout.trim();
}
