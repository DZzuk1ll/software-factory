import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  createFixtureRoot,
  EvidenceReportSchema,
  runCommand,
} from "../../../packages/prototype-kit/src/index.js";
import { describe, expect, it } from "vitest";
import { runP1Harness, validateP1PublicationSource, waitForFile } from "../src/harness.js";

describe("P1 crash harness", () => {
  it(
    "uses real child processes to prove crash recovery and fencing",
    async () => {
      const root = resolve(import.meta.dirname, "../../..");
      const head = await runCommand("git", ["rev-parse", "HEAD"], { cwd: root });
      expect(head.exitCode).toBe(0);
      const report = EvidenceReportSchema.parse(
        await runP1Harness(root, head.stdout.trim()),
      );
      const artifactRoot = join(root, "artifacts", "stage0", "p1", report.runId);

      await waitForFile(join(artifactRoot, "process-cleanup.json"), 10_000);

      expect(report.assertions).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ name: "daemon-killed-during-tool-effect-count", passed: true }),
          expect.objectContaining({ name: "in-flight-recovery-remains-dispatched", passed: true }),
          expect.objectContaining({ name: "daemon-restart-reconciles-receipt", passed: true }),
          expect.objectContaining({ name: "unknown-effect-is-not-replayed", passed: true }),
          expect.objectContaining({ name: "stale-generation-is-fenced", passed: true }),
        ]),
      );
      expect(report.commands).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ args: expect.arrayContaining([expect.stringContaining("process-main.ts")]) }),
          expect.objectContaining({ exitCode: 137, expectedExitCodes: expect.arrayContaining([137]) }),
        ]),
      );
      expect.soft(report.assertions.find((assertion) => assertion.name === "unknown-effect-is-not-replayed")?.detail).toContain(
        "attempts=1,1",
      );
      expect.soft(report.assertions.find((assertion) => assertion.name === "daemon-killed-during-tool-effect-count")?.detail).toContain(
        "attempts=1",
      );
      expect.soft(report.assertions.find((assertion) => assertion.name === "in-flight-recovery-remains-dispatched")?.detail).toContain(
        "effectQuery=not_found",
      );
      expect(report.commands.flatMap((command) => command.args).some((argument) => argument.includes(root))).toBe(false);
      expect(report.status).toBe("passed");
    },
    30_000,
  );

  it("rejects a requested commit that does not exist", async () => {
    const root = resolve(import.meta.dirname, "../../..");

    await expect(runP1Harness(root, "0000000000000000000000000000000000000000")).rejects.toThrow(
      /commit does not resolve/u,
    );
  });

  it("rejects dirty P1 source at the publication boundary", async () => {
    const root = createFixtureRoot("p1-dirty-publication");
    writeFileSync(join(root, "README.md"), "seed\n");
    expect((await runCommand("git", ["init"], { cwd: root })).exitCode).toBe(0);
    expect((await runCommand("git", ["add", "README.md"], { cwd: root })).exitCode).toBe(0);
    expect(
      (
        await runCommand(
          "git",
          ["-c", "user.name=P1 Test", "-c", "user.email=p1@example.invalid", "commit", "-m", "seed"],
          { cwd: root },
        )
      ).exitCode,
    ).toBe(0);
    const head = await runCommand("git", ["rev-parse", "HEAD"], { cwd: root });
    mkdirSync(join(root, "prototypes", "p1-side-effects", "src"), { recursive: true });
    writeFileSync(join(root, "prototypes", "p1-side-effects", "src", "dirty.ts"), "export {};\n");

    await expect(validateP1PublicationSource(root, head.stdout.trim())).rejects.toThrow(/relevant.*changes/u);
  });
});
