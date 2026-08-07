import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { auditRunGraph } from "./audit.js";
import {
  buildEvidenceAssertions,
  collectEvidenceArtifacts,
  runTamperChecks,
} from "./cli.js";
import { runLiveEditVersionMatrix } from "./harness.js";

const createdRoots: string[] = [];

afterEach(() => {
  for (const root of createdRoots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("P4 evidence CLI", () => {
  it("retains auditable databases and full event streams for the real workload", async () => {
    const workspace = mkdtempSync(join(tmpdir(), "sssf-stage0-p4-cli-test-"));
    createdRoots.push(workspace);
    const rawRoot = join(workspace, "artifacts", "stage0", "p4", randomUUID());
    const workload = await runLiveEditVersionMatrix({ iterations: 1, retainedRawRoot: rawRoot });
    createdRoots.push(workload.artifactRoot);

    const iteration = workload.iterations[0];
    const scenario = iteration?.scenarioResults.find(({ name }) => name === "atomic config and contract apply");
    if (scenario?.retainedArtifacts === undefined) throw new Error("Expected retained atomic-apply artifacts.");

    expect(existsSync(scenario.retainedArtifacts.databasePath)).toBe(true);
    expect(auditRunGraph(scenario.retainedArtifacts.databasePath, scenario.fixture.r1RunId)).toEqual({
      rootRunId: scenario.fixture.r1RunId,
      valid: true,
      issues: [],
    });
    const events: unknown = JSON.parse(readFileSync(scenario.retainedArtifacts.eventStreamPath, "utf8"));
    expect(Array.isArray(events)).toBe(true);
    expect(Array.isArray(events) && events.length >= scenario.records.length).toBe(true);
    expect(readFileSync(scenario.retainedArtifacts.eventStreamPath, "utf8")).toContain(
      scenario.fixture.memoryConfirmationEventId,
    );

    const tamperOutcomes = runTamperChecks(
      scenario.retainedArtifacts.databasePath,
      scenario,
      join(rawRoot, "tamper"),
    );
    expect(tamperOutcomes.map(({ code }) => code)).toEqual([
      "VERSION_HASH_MISMATCH",
      "EVENT_MANIFEST_MISMATCH",
      "AMENDMENT_PARENT_MISMATCH",
    ]);

    const assertions = buildEvidenceAssertions(workload, tamperOutcomes);
    expect(assertions.every(({ passed }) => passed)).toBe(true);
    expect(assertions.map(({ name }) => name)).toEqual([
      "immutable V1/V2 version bindings",
      "bootstrap-confirmed V1 engineering memory",
      "persisted applied quality-policy confirmation",
      "M1/M2 and R1/R2 lineage",
      "parent edge checkpoint and changed refs",
      "exact Manifest delta and confirmation chronology",
      "pre/post-edit event bindings",
      "idempotent crash retry",
      "tamper detection outcomes",
      "audit graph and content hashes",
    ]);
    const tamperAssertion = assertions.find(({ name }) => name === "tamper detection outcomes");
    expect(tamperAssertion?.detail).not.toContain(rawRoot);
    const memoryAssertion = assertions.find(({ name }) => name === "bootstrap-confirmed V1 engineering memory");
    expect(memoryAssertion?.detail).toContain("design-approved");
    expect(memoryAssertion?.detail).toContain(scenario.fixture.memoryConfirmationEventId);
    const deltaAssertion = assertions.find(({ name }) => name === "exact Manifest delta and confirmation chronology");
    expect(deltaAssertion?.detail).toContain('"exactDelta":true');

    const artifacts = collectEvidenceArtifacts(rawRoot, workspace);
    expect(artifacts.length).toBeGreaterThan(20);
    expect(artifacts.every(({ path }) => path.startsWith("artifacts/stage0/p4/"))).toBe(true);
    expect(artifacts.every(({ sha256 }) => /^[0-9a-f]{64}$/u.test(sha256))).toBe(true);
    expect(new Set(artifacts.map(({ path }) => path))).toHaveLength(artifacts.length);
    expect(resolve(rawRoot).startsWith(resolve(workspace))).toBe(true);
  });

  it("removes a partial retained raw root when the workload fails", async () => {
    const workspace = mkdtempSync(join(tmpdir(), "sssf-stage0-p4-cli-failure-"));
    createdRoots.push(workspace);
    const rawRoot = join(workspace, "artifacts", "stage0", "p4", randomUUID());
    const artifactRoot = join(workspace, "sssf-stage0-p4-failed-inputs");

    await expect(runLiveEditVersionMatrix({
      iterations: 1,
      artifactRoot,
      retainedRawRoot: rawRoot,
      crashWorkerPath: join(workspace, "missing-worker.js"),
    })).rejects.toThrow();

    expect(existsSync(rawRoot)).toBe(false);
  });
});
