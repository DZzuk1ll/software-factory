import { randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import {
  collectEvidenceProvenance,
  EvidenceReportSchema,
  runCommand,
  sha256,
  writeEvidenceReport,
  type EvidenceReport,
} from "../../../packages/prototype-kit/src/index.js";
import { FAILURE_SCENARIOS, runFailureMatrix, type FailureScenarioResult } from "./harness.js";

const ROOT = resolve(import.meta.dirname, "../../../");
const STAGE_ROOT = resolve(ROOT, "tmp/stage0");
const MAX_MATRIX_BYTES = 2 * 1024 * 1024;
const MAX_SUMMARY_BYTES = 64 * 1024;

type EvidenceAssertion = EvidenceReport["assertions"][number];

export function summarizeMatrix(results: readonly FailureScenarioResult[], expectedIterations = 1): {
  readonly scenarioCount: number;
  readonly fixtureCount: number;
  readonly taskEventCount: number;
  readonly eventContinuityPassed: boolean;
  readonly projectionRebuildPassed: boolean;
  readonly assertions: readonly EvidenceAssertion[];
} {
  const scenariosPerIteration = new Map<number, FailureScenarioResult["scenario"][]>();
  for (const result of results) {
    const scenarios = scenariosPerIteration.get(result.iteration) ?? [];
    scenarios.push(result.scenario);
    scenariosPerIteration.set(result.iteration, scenarios);
  }
  const taskEventCount = results.reduce((count, result) => count + result.snapshot.taskEventRows.length, 0);
  const eventContinuityPassed =
    results.length > 0 &&
    results.every(
      (result) =>
        result.snapshot.projectionRebuild.eventContinuityPassed &&
        result.snapshot.projectionRebuild.appendOnlyUpdateRejected &&
        result.snapshot.projectionRebuild.appendOnlyDeleteRejected,
    );
  const projectionRebuildPassed =
    results.length > 0 &&
    results.every(
      (result) =>
        result.snapshot.projectionRebuild.projectionRebuildPassed &&
        result.snapshot.projectionRebuild.deletedProjectionCount === result.snapshot.projectionRows.length &&
        result.snapshot.projectionRebuild.rebuiltProjectionCount === result.snapshot.projectionRows.length,
    );
  const assertions: readonly EvidenceAssertion[] = [
    assertion(
      "all scenarios passed fsck",
      results.every((result) => result.snapshot.fsck.exitCode === 0),
      "Every captured fixture ran git fsck --strict with exit 0.",
    ),
    assertion(
      "all scenarios isolate worktrees and indexes",
      results.every(
        (result) =>
          result.snapshot.worktreeFacts.every((fact) => fact.registered) &&
          new Set(result.snapshot.indexPaths).size === 3 &&
          result.snapshot.indexFacts.every((fact) => fact.exists),
      ),
      "Every snapshot has three registered worktrees and three distinct existing indexes.",
    ),
    assertion(
      "all scenarios record initial and final refs",
      results.every(
        (result) =>
          result.snapshot.initialRefs.length === 3 &&
          result.snapshot.targetRef.oid !== null &&
          result.snapshot.taskRefs.every((fact) => fact.oid !== null),
      ),
      "Each fixture records its initial refs plus final task and integration refs.",
    ),
    assertion(
      "all scenarios record process ids and fencing tokens",
      results.every(
        (result) =>
          result.snapshot.processIds.length > 0 &&
          result.snapshot.operationRows.every((operation) => operation.fencingToken > 0),
      ),
      "Scenario and owned-child process IDs plus every durable operation fencing token are present.",
    ),
    assertion(
      "merge conflicts retain fenced durable preparation diagnostics",
      results.every(
        (result) =>
          result.scenario !== "merge-conflict" ||
          result.snapshot.preparationRows.length === 1 &&
            result.snapshot.preparationRows[0]?.state === "conflicted" &&
            result.snapshot.preparationRows[0]?.fencingToken > 0,
      ),
      "Every merge-conflict snapshot retains one strict fenced preparation row for restart recovery.",
    ),
    assertion(
      "all scenarios leave no lock files",
      results.every((result) => result.snapshot.lockFiles.length === 0),
      "No captured fixture retained a Git lock file.",
    ),
    assertion(
      "all task event histories are continuous and append-only",
      eventContinuityPassed,
      `${taskEventCount} task events start at version 1, advance without gaps, and reject UPDATE/DELETE.`,
    ),
    assertion(
      "all task projections rebuild exactly from events",
      projectionRebuildPassed,
      "Every scenario deletes all task projections, rebuilds each task from events, and matches the original rows exactly.",
    ),
    assertion(
      "each iteration ran the six required scenarios",
      [...scenariosPerIteration.values()].every(
        (scenarios) =>
          scenarios.length === FAILURE_SCENARIOS.length &&
          scenarios.every((scenario, index) => scenario === FAILURE_SCENARIOS[index]),
      ),
      "Each iteration uses the ordered six-scenario real-process matrix.",
    ),
    assertion(
      "matrix completed the required fresh rounds",
      scenariosPerIteration.size === expectedIterations &&
        results.length === expectedIterations * FAILURE_SCENARIOS.length &&
        new Set(results.map((result) => result.fixtureId)).size === results.length,
      `${expectedIterations} rounds produced ${results.length} distinct fixtures.`,
    ),
    assertion(
      "matrix records CAS winners losers crash and recovery",
      results.some(
        (result) =>
          result.scenario === "publication-race" &&
          result.snapshot.operationRows.some((operation) => operation.state === "conflicted"),
      ) &&
        results.some(
          (result) => result.scenario === "post-cas-crash" && JSON.stringify(result.outcome).includes("already-published"),
        ) &&
        results.some(
          (result) => result.scenario === "stale-fence-restart" && JSON.stringify(result.outcome).includes("staleWriterRejected"),
        ) &&
        results.some(
          (result) =>
            result.scenario === "dual-recovery-restart" &&
            JSON.stringify(result.outcome).includes("already-published") &&
            JSON.stringify(result.outcome).includes("conflict"),
        ),
      "Captured outcomes include a CAS conflict, post-CAS SIGKILL recovery, stale-token rejection, and dual recovery.",
    ),
  ];
  return {
    scenarioCount: results.length,
    fixtureCount: new Set(results.map((result) => result.fixtureId)).size,
    taskEventCount,
    eventContinuityPassed,
    projectionRebuildPassed,
    assertions,
  };
}

function assertion(name: string, passed: boolean, detail: string): EvidenceAssertion {
  return { name, passed, detail };
}

function commandEvidence(result: Awaited<ReturnType<typeof runCommand>>): EvidenceReport["commands"][number] {
  return {
    command: result.command,
    args: [...result.args],
    exitCode: result.exitCode,
    expectedExitCodes: [0],
    durationMs: result.durationMs,
    stdoutSha256: sha256(result.stdout),
    stderrSha256: sha256(result.stderr),
  };
}

export async function collectCleanCommit(root: string, expectedCommitSha?: string): Promise<{
  readonly commitSha: string;
  readonly commands: readonly EvidenceReport["commands"][number][];
}> {
  const [status, revision] = await Promise.all([
    runCommand("git", ["status", "--porcelain=v1", "--untracked-files=all"], { cwd: root }),
    runCommand("git", ["rev-parse", "HEAD"], { cwd: root }),
  ]);
  if (status.exitCode !== 0 || revision.exitCode !== 0) throw new Error(`${status.stderr}${revision.stderr}`);
  if (status.stdout !== "") throw new Error("P3 evidence must be generated from a clean implementation commit.");
  const commitSha = revision.stdout.trim();
  if (!/^[a-f0-9]{40}$/u.test(commitSha)) throw new Error("Could not determine the stable implementation commit.");
  if (expectedCommitSha !== undefined && commitSha !== expectedCommitSha) {
    throw new Error("P3 evidence implementation commit changed during generation.");
  }
  return { commitSha, commands: [commandEvidence(status), commandEvidence(revision)] };
}

export async function main(): Promise<void> {
  process.title = "sssf-stage0-p3-evidence";
  const startedAt = new Date().toISOString();
  const { commitSha, commands: preflightCommands } = await collectCleanCommit(ROOT);
  const runId = randomUUID();
  const rawRoot = resolve(STAGE_ROOT, "artifacts/stage0/p3", runId);
  await mkdir(rawRoot, { recursive: true });
  const results = await runFailureMatrix({ iterations: 10, deadlineMs: 30_000, artifactsRoot: rawRoot });
  const summary = summarizeMatrix(results, 10);
  const matrix = { runId, commitSha, processId: process.pid, summary, results };
  const matrixText = `${JSON.stringify(matrix, null, 2)}\n`;
  const summaryText = `${JSON.stringify(summary, null, 2)}\n`;
  if (Buffer.byteLength(matrixText) > MAX_MATRIX_BYTES || Buffer.byteLength(summaryText) > MAX_SUMMARY_BYTES) {
    throw new Error("P3 evidence artifacts exceeded their bounded size.");
  }
  const matrixPath = resolve(rawRoot, "matrix.json");
  const summaryPath = resolve(rawRoot, "summary.json");
  await Promise.all([writeFile(matrixPath, matrixText, "utf8"), writeFile(summaryPath, summaryText, "utf8")]);
  const { commands: postflightCommands } = await collectCleanCommit(ROOT, commitSha);
  const report: EvidenceReport = {
    schemaVersion: 1,
    prototype: "p3",
    runId,
    commitSha,
    startedAt,
    finishedAt: new Date().toISOString(),
    provenance: await collectEvidenceProvenance(ROOT),
    commands: [...preflightCommands, ...postflightCommands],
    assertions: [...summary.assertions],
    artifacts: [
      { path: `tmp/stage0/artifacts/stage0/p3/${runId}/matrix.json`, sha256: sha256(await readFile(matrixPath)) },
      { path: `tmp/stage0/artifacts/stage0/p3/${runId}/summary.json`, sha256: sha256(await readFile(summaryPath)) },
    ],
    status: summary.assertions.every((item) => item.passed) ? "passed" : "failed",
  };
  EvidenceReportSchema.parse(report);
  writeEvidenceReport(resolve(ROOT, "docs/prototypes/evidence/p3.json"), report);
  process.stdout.write(`P3 evidence written: docs/prototypes/evidence/p3.json\nRaw artifacts: ${rawRoot}\n`);
}

if (import.meta.main) await main();
