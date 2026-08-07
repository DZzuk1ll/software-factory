import { randomUUID } from "node:crypto";
import {
  copyFileSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import {
  canonicalJson,
  collectEvidenceProvenance,
  type CommandResult,
  type EvidenceReport,
  runCommand,
  sha256,
  writeEvidenceReport,
} from "../../../packages/prototype-kit/src/index.js";
import { z } from "zod";
import { auditRunGraph } from "./audit.js";
import { readEvent, readManifest, readVersion } from "./content-id.js";
import {
  type LiveEditMatrixScenarioResult,
  type LiveEditVersionMatrixResult,
  runLiveEditVersionMatrix,
} from "./harness.js";
import { assertExactManifestDelta } from "./manifest-delta.js";
import { CheckpointPayloadSchema } from "./run-service.js";
import {
  ContentIdSchema,
  RunAmendmentBodySchema,
  RunEventBodySchema,
  RunManifestBodySchema,
  VersionKindSchema,
  type LineageAuditIssueCode,
  type RunAmendmentBody,
} from "./schema.js";
import {
  assertAppliedQualityPolicyEnvelopeWithLookup,
  assertConfirmedEngineeringMemoryEnvelopeWithLookup,
  EngineeringMemoryBodySchema,
  QualityPolicyBodySchema,
} from "./version-service.js";

type EvidenceAssertion = EvidenceReport["assertions"][number];
type EvidenceArtifact = EvidenceReport["artifacts"][number];

interface AppliedLineageEvidence {
  readonly iteration: number;
  readonly scenario: LiveEditMatrixScenarioResult["name"];
  readonly runId: string;
  readonly passed: boolean;
  readonly exactDelta?: boolean;
  readonly chronology?: boolean;
  readonly childRootAuditValid?: boolean;
  readonly changedRefs?: RunAmendmentBody["changedRefs"];
  readonly parentCreatedAt?: string;
  readonly checkpointCreatedAt?: string;
  readonly confirmedAt?: string;
  readonly error?: string;
}

export interface TamperOutcome {
  readonly name: "version body" | "event manifest" | "amendment parent";
  readonly code: LineageAuditIssueCode;
  readonly databasePath: string;
  readonly auditSha256: string;
}

const packageName = "@sssf/prototype-p4-run-lineage";
const CanonicalBodyRowSchema = z.object({ canonical_body: z.string() }).strict();
const VersionEvidenceRowSchema = z
  .object({
    version_id: ContentIdSchema,
    kind: VersionKindSchema,
    schema_version: z.number().int().positive(),
    canonical_body: z.string(),
  })
  .strict();
const RunEvidenceRowSchema = z
  .object({ manifest_id: ContentIdSchema, parent_run_id: z.string().uuid().nullable(), created_at: z.string().datetime() })
  .strict();
const EventEvidenceRowSchema = z
  .object({
    event_id: ContentIdSchema,
    run_id: z.string().uuid(),
    manifest_id: ContentIdSchema,
    sequence: z.number().int().positive(),
    canonical_body: z.string(),
    created_at: z.string().datetime(),
  })
  .strict();

export function runTamperChecks(
  sourceDatabasePath: string,
  scenario: LiveEditMatrixScenarioResult,
  outputDirectory: string,
): readonly TamperOutcome[] {
  const applied = scenario.applied;
  if (applied === undefined) throw new Error("Tamper checks require an applied child run.");
  const changedRef = applied.changedRefs[0];
  if (changedRef === undefined) throw new Error("Tamper checks require a changed version reference.");
  mkdirSync(outputDirectory, { recursive: true });

  return [
    tamperCopy(
      sourceDatabasePath,
      resolve(outputDirectory, "version-body.sqlite"),
      scenario.fixture.r1RunId,
      "version body",
      "VERSION_HASH_MISMATCH",
      (database) => {
        database
          .prepare("UPDATE versions SET canonical_body = ? WHERE version_id = ?")
          .run(canonicalJson({ tampered: true }), changedRef.to.id);
      },
    ),
    tamperCopy(
      sourceDatabasePath,
      resolve(outputDirectory, "event-manifest.sqlite"),
      scenario.fixture.r1RunId,
      "event manifest",
      "EVENT_MANIFEST_MISMATCH",
      (database) => {
        const row = z.object({ canonical_body: z.string() }).strict().parse(
          database
            .prepare("SELECT canonical_body FROM run_events WHERE run_id = ? AND sequence = 1")
            .get(applied.runId),
        );
        const body = RunEventBodySchema.parse(JSON.parse(row.canonical_body) as unknown);
        database
          .prepare(
            "UPDATE run_events SET manifest_id = ?, canonical_body = ? WHERE run_id = ? AND sequence = 1",
          )
          .run(
            scenario.fixture.m1ManifestId,
            canonicalJson({ ...body, manifestId: scenario.fixture.m1ManifestId }),
            applied.runId,
          );
      },
    ),
    tamperCopy(
      sourceDatabasePath,
      resolve(outputDirectory, "amendment-parent.sqlite"),
      scenario.fixture.r1RunId,
      "amendment parent",
      "AMENDMENT_PARENT_MISMATCH",
      (database) => {
        const row = z.object({ canonical_body: z.string() }).strict().parse(
          database.prepare("SELECT canonical_body FROM run_amendments WHERE child_run_id = ?").get(applied.runId),
        );
        const body = RunAmendmentBodySchema.parse(JSON.parse(row.canonical_body) as unknown);
        database
          .prepare(
            "UPDATE run_amendments SET parent_run_id = ?, canonical_body = ? WHERE child_run_id = ?",
          )
          .run(applied.runId, canonicalJson({ ...body, parentRunId: applied.runId }), applied.runId);
      },
    ),
  ];
}

export function buildEvidenceAssertions(
  workload: LiveEditVersionMatrixResult,
  tamperOutcomes: readonly TamperOutcome[],
): readonly EvidenceAssertion[] {
  const scenarios = workload.iterations[0]?.scenarioResults;
  if (scenarios === undefined) throw new Error("The evidence workload produced no iterations.");
  const editOnly = requireScenario(scenarios, "config edit without apply");
  const applied = requireScenario(scenarios, "atomic config and contract apply");
  const crash = requireScenario(scenarios, "post-commit crash and same-key retry");
  if (applied.applied === undefined) throw new Error("The atomic apply scenario produced no child run.");
  if (crash.crash === undefined) throw new Error("The crash scenario produced no retry result.");

  const v1 = applied.fixture.v1VersionIds;
  const v2 = applied.applied.versionIds;
  const preEdit = editOnly.records[0];
  const postEditOldRun = editOnly.records[1];
  const postApply = applied.records.find(({ runId }) => runId === applied.applied?.runId);
  const eventBindingsPassed = preEdit !== undefined && postEditOldRun !== undefined && postApply !== undefined
    && preEdit.manifestId === editOnly.fixture.m1ManifestId
    && postEditOldRun.manifestId === editOnly.fixture.m1ManifestId
    && canonicalJson(preEdit.resolvedVersionIds) === canonicalJson(editOnly.fixture.v1VersionIds)
    && canonicalJson(postEditOldRun.resolvedVersionIds) === canonicalJson(editOnly.fixture.v1VersionIds)
    && postApply.manifestId === applied.applied.manifestId
    && canonicalJson(postApply.resolvedVersionIds) === canonicalJson(v2);
  const expectedTamperCodes: readonly LineageAuditIssueCode[] = [
    "VERSION_HASH_MISMATCH",
    "EVENT_MANIFEST_MISMATCH",
    "AMENDMENT_PARENT_MISMATCH",
  ];
  const memoryEvidence = workload.iterations.flatMap(({ iteration, scenarioResults }) =>
    scenarioResults.map((scenario) => inspectBootstrapMemory(iteration, scenario))
  );
  const qualityEvidence = workload.iterations.map(({ iteration, scenarioResults }) =>
    inspectAppliedQualityConfirmation(
      iteration,
      requireScenario(scenarioResults, "quality policy requires new confirmation"),
    )
  );
  const deltaEvidence = workload.iterations.flatMap(({ iteration, scenarioResults }) =>
    scenarioResults.flatMap((scenario) => inspectAppliedLineage(iteration, scenario))
  );

  return [
    assertion(
      "immutable V1/V2 version bindings",
      applied.applied.changedRefs.every(({ from, to }) => from.id !== to.id)
        && canonicalJson(v1) !== canonicalJson(v2),
      { v1, v2, publishedV2Ids: applied.publishedVersionIds },
    ),
    assertion(
      "bootstrap-confirmed V1 engineering memory",
      memoryEvidence.length === workload.iterations.length * scenarios.length
        && memoryEvidence.every(({ passed }) => passed),
      memoryEvidence,
    ),
    assertion(
      "persisted applied quality-policy confirmation",
      qualityEvidence.length === workload.iterations.length
        && qualityEvidence.every(({ passed }) => passed),
      qualityEvidence,
    ),
    assertion(
      "M1/M2 and R1/R2 lineage",
      applied.fixture.m1ManifestId !== applied.applied.manifestId
        && applied.fixture.r1RunId !== applied.applied.runId,
      {
        m1ManifestId: applied.fixture.m1ManifestId,
        m2ManifestId: applied.applied.manifestId,
        r1RunId: applied.fixture.r1RunId,
        r2RunId: applied.applied.runId,
      },
    ),
    assertion(
      "parent edge checkpoint and changed refs",
      applied.applied.checkpointId.length > 0 && applied.applied.changedRefs.length === 2,
      {
        parentEdge: { parentRunId: applied.fixture.r1RunId, childRunId: applied.applied.runId },
        checkpointId: applied.applied.checkpointId,
        changedRefs: applied.applied.changedRefs,
      },
    ),
    assertion(
      "exact Manifest delta and confirmation chronology",
      deltaEvidence.length > 0 && deltaEvidence.every(({ passed }) => passed),
      deltaEvidence,
    ),
    assertion(
      "pre/post-edit event bindings",
      eventBindingsPassed,
      { preEdit, postEditOldRun, postApply },
    ),
    assertion(
      "idempotent crash retry",
      crash.crash.committedRunId === crash.crash.retryRunId
        && crash.crash.committedAmendmentId === crash.crash.retryAmendmentId,
      crash.crash,
    ),
    assertion(
      "tamper detection outcomes",
      canonicalJson(tamperOutcomes.map(({ code }) => code)) === canonicalJson(expectedTamperCodes),
      tamperOutcomes.map(({ name, code, auditSha256 }) => ({ name, code, auditSha256 })),
    ),
    assertion(
      "audit graph and content hashes",
      applied.auditBeforeRestart.valid
        && applied.auditAfterRestart.valid
        && applied.graphHashBeforeRestart === applied.graphHashAfterRestart
        && canonicalJson(applied.contentHashesBeforeRestart) === canonicalJson(applied.contentHashesAfterRestart),
      {
        auditSha256: sha256(canonicalJson(applied.auditAfterRestart)),
        graphHashBeforeRestart: applied.graphHashBeforeRestart,
        graphHashAfterRestart: applied.graphHashAfterRestart,
        contentHashesBeforeRestart: applied.contentHashesBeforeRestart,
        contentHashesAfterRestart: applied.contentHashesAfterRestart,
      },
    ),
  ];
}

function inspectBootstrapMemory(iteration: number, scenario: LiveEditMatrixScenarioResult) {
  const databasePath = scenario.retainedArtifacts?.databasePath;
  if (databasePath === undefined) {
    return { iteration, scenario: scenario.name, passed: false, error: "Missing retained database." };
  }
  const database = new DatabaseSync(databasePath, { readOnly: true });
  try {
    const memoryVersionId = scenario.fixture.v1VersionIds.engineeringMemory[0];
    if (memoryVersionId === undefined) throw new Error("M1 has no V1 engineering memory.");
    const versionRow = VersionEvidenceRowSchema.parse(
      database
        .prepare("SELECT version_id, kind, schema_version, canonical_body FROM versions WHERE version_id = ?")
        .get(memoryVersionId),
    );
    const memory = EngineeringMemoryBodySchema.parse(JSON.parse(versionRow.canonical_body) as unknown);
    const memoryVersion = {
      id: versionRow.version_id,
      kind: versionRow.kind,
      schemaVersion: versionRow.schema_version,
      body: memory,
    };
    const eventRow = EventEvidenceRowSchema.parse(
      database
        .prepare(
          `SELECT event_id, run_id, manifest_id, sequence, canonical_body, created_at
           FROM run_events WHERE event_id = ?`,
        )
        .get(memory.confirmationEventId),
    );
    const eventBody = RunEventBodySchema.parse(JSON.parse(eventRow.canonical_body) as unknown);
    if (
      eventBody.runId !== eventRow.run_id ||
      eventBody.manifestId !== eventRow.manifest_id ||
      eventBody.sequence !== eventRow.sequence ||
      eventBody.createdAt !== eventRow.created_at
    ) {
      throw new Error("Confirmation event row disagrees with its body.");
    }
    const event = { eventId: eventRow.event_id, ...eventBody };
    const bootstrap = RunEvidenceRowSchema.parse(
      database
        .prepare("SELECT manifest_id, parent_run_id, created_at FROM runs WHERE run_id = ?")
        .get(event.runId),
    );
    const r1 = RunEvidenceRowSchema.parse(
      database
        .prepare("SELECT manifest_id, parent_run_id, created_at FROM runs WHERE run_id = ?")
        .get(scenario.fixture.r1RunId),
    );
    assertConfirmedEngineeringMemoryEnvelopeWithLookup(memoryVersion, (eventId) =>
      eventId === event.eventId ? { event, runManifestId: bootstrap.manifest_id } : undefined
    );
    const passed = memory.domain === "engineering-integration"
      && memory.status === "design-approved"
      && memory.confirmationEventId === scenario.fixture.memoryConfirmationEventId
      && event.runId === scenario.fixture.bootstrapRunId
      && bootstrap.manifest_id === scenario.fixture.bootstrapManifestId
      && bootstrap.parent_run_id === null
      && r1.parent_run_id === null
      && event.runId !== scenario.fixture.r1RunId;
    return {
      iteration,
      scenario: scenario.name,
      passed,
      memoryVersionId,
      domain: memory.domain,
      status: memory.status,
      confirmationEventId: memory.confirmationEventId,
      bootstrapRunId: event.runId,
      bootstrapManifestId: bootstrap.manifest_id,
      r1RunId: scenario.fixture.r1RunId,
      r1ParentRunId: r1.parent_run_id,
    };
  } catch (error) {
    return {
      iteration,
      scenario: scenario.name,
      passed: false,
      error: error instanceof Error ? error.message : "Invalid bootstrap memory evidence.",
    };
  } finally {
    database.close();
  }
}

function inspectAppliedQualityConfirmation(iteration: number, scenario: LiveEditMatrixScenarioResult) {
  const databasePath = scenario.retainedArtifacts?.databasePath;
  const applied = scenario.applied;
  if (databasePath === undefined || applied === undefined) {
    return { iteration, scenario: scenario.name, passed: false, error: "Missing retained applied database." };
  }
  const database = new DatabaseSync(databasePath, { readOnly: true });
  try {
    const child = RunEvidenceRowSchema.parse(
      database
        .prepare("SELECT manifest_id, parent_run_id, created_at FROM runs WHERE run_id = ?")
        .get(applied.runId),
    );
    if (child.parent_run_id === null) throw new Error("Applied quality-policy run has no parent.");
    const amendmentRow = CanonicalBodyRowSchema.parse(
      database.prepare("SELECT canonical_body FROM run_amendments WHERE child_run_id = ?").get(applied.runId),
    );
    const amendment = RunAmendmentBodySchema.parse(JSON.parse(amendmentRow.canonical_body) as unknown);
    const replacements = amendment.changedRefs.filter(({ to }) => to.kind === "quality-policy");
    const replacement = replacements[0];
    if (replacements.length !== 1 || replacement === undefined) {
      throw new Error("Applied quality-policy scenario has no unique quality-policy replacement.");
    }
    const versionRow = VersionEvidenceRowSchema.parse(
      database
        .prepare("SELECT version_id, kind, schema_version, canonical_body FROM versions WHERE version_id = ?")
        .get(replacement.to.id),
    );
    const version = readVersion({
      id: versionRow.version_id,
      kind: versionRow.kind,
      schemaVersion: versionRow.schema_version,
      body: JSON.parse(versionRow.canonical_body) as unknown,
    });
    const quality = QualityPolicyBodySchema.parse(version.body);
    const eventRow = EventEvidenceRowSchema.parse(
      database
        .prepare(
          `SELECT event_id, run_id, manifest_id, sequence, canonical_body, created_at
           FROM run_events WHERE event_id = ?`,
        )
        .get(quality.confirmationEventId),
    );
    const event = readEvent({
      eventId: eventRow.event_id,
      ...RunEventBodySchema.parse(JSON.parse(eventRow.canonical_body) as unknown),
    });
    if (
      event.runId !== eventRow.run_id ||
      event.manifestId !== eventRow.manifest_id ||
      event.sequence !== eventRow.sequence ||
      event.createdAt !== eventRow.created_at
    ) {
      throw new Error("Quality-policy confirmation event row disagrees with its body.");
    }
    const confirmationRun = RunEvidenceRowSchema.parse(
      database
        .prepare("SELECT manifest_id, parent_run_id, created_at FROM runs WHERE run_id = ?")
        .get(event.runId),
    );
    readEvidenceManifest(database, confirmationRun.manifest_id);
    assertAppliedQualityPolicyEnvelopeWithLookup(
      version,
      (eventId) => eventId === event.eventId
        ? { event, runManifestId: confirmationRun.manifest_id }
        : undefined,
      amendment.parentRunId,
      amendment.confirmedAt,
    );
    const childRootAuditValid = auditRunGraph(databasePath, applied.runId).valid;
    return {
      iteration,
      scenario: scenario.name,
      passed: childRootAuditValid
        && child.parent_run_id === amendment.parentRunId
        && child.manifest_id === amendment.childManifestId,
      childRunId: applied.runId,
      qualityPolicyVersionId: version.id,
      confirmationEventId: event.eventId,
      confirmationRunId: event.runId,
      childRootAuditValid,
    };
  } catch (error) {
    return {
      iteration,
      scenario: scenario.name,
      passed: false,
      error: error instanceof Error ? error.message : "Invalid applied quality-policy evidence.",
    };
  } finally {
    database.close();
  }
}

function inspectAppliedLineage(
  iteration: number,
  scenario: LiveEditMatrixScenarioResult,
): readonly AppliedLineageEvidence[] {
  const databasePath = scenario.retainedArtifacts?.databasePath;
  if (databasePath === undefined) {
    return scenario.descendants.map(({ runId }) => ({
      iteration,
      scenario: scenario.name,
      runId,
      passed: false,
      error: "Missing retained database.",
    }));
  }
  const database = new DatabaseSync(databasePath, { readOnly: true });
  try {
    return scenario.descendants.map(({ runId }) => {
      try {
        const child = RunEvidenceRowSchema.parse(
          database
            .prepare("SELECT manifest_id, parent_run_id, created_at FROM runs WHERE run_id = ?")
            .get(runId),
        );
        if (child.parent_run_id === null) throw new Error("Applied child has no parent.");
        const parent = RunEvidenceRowSchema.parse(
          database
            .prepare("SELECT manifest_id, parent_run_id, created_at FROM runs WHERE run_id = ?")
            .get(child.parent_run_id),
        );
        const amendmentRow = CanonicalBodyRowSchema.parse(
          database.prepare("SELECT canonical_body FROM run_amendments WHERE child_run_id = ?").get(runId),
        );
        const amendment = RunAmendmentBodySchema.parse(JSON.parse(amendmentRow.canonical_body) as unknown);
        const parentManifest = readEvidenceManifest(database, amendment.parentManifestId);
        const childManifest = readEvidenceManifest(database, amendment.childManifestId);
        let exactDelta = true;
        try {
          assertExactManifestDelta(parentManifest, childManifest, amendment.changedRefs);
        } catch {
          exactDelta = false;
        }
        const checkpoints = database
          .prepare(
            `SELECT event_id, run_id, manifest_id, sequence, canonical_body, created_at
             FROM run_events WHERE run_id = ?`,
          )
          .all(amendment.parentRunId)
          .map((row) => EventEvidenceRowSchema.parse(row))
          .map((row) => ({ row, body: RunEventBodySchema.parse(JSON.parse(row.canonical_body) as unknown) }))
          .filter(({ body }) => {
            if (body.type !== "checkpoint") return false;
            const payload = CheckpointPayloadSchema.safeParse(body.payload);
            return payload.success && payload.data.checkpointId === amendment.checkpointId;
          });
        const checkpoint = checkpoints[0];
        const checkpointCreatedAt = checkpoint?.body.createdAt;
        const chronology = checkpoints.length === 1
          && checkpoint !== undefined
          && checkpoint.body.createdAt === checkpoint.row.created_at
          && amendment.confirmedAt === child.created_at
          && amendment.confirmedAt === childManifest.createdAt
          && Date.parse(amendment.confirmedAt) > Date.parse(parent.created_at)
          && Date.parse(amendment.confirmedAt) > Date.parse(checkpoint.body.createdAt);
        const childRootAuditValid = auditRunGraph(databasePath, runId).valid;
        const passed = exactDelta
          && chronology
          && childRootAuditValid
          && child.manifest_id === amendment.childManifestId
          && parent.manifest_id === amendment.parentManifestId;
        return {
          iteration,
          scenario: scenario.name,
          runId,
          passed,
          exactDelta,
          chronology,
          childRootAuditValid,
          changedRefs: amendment.changedRefs,
          parentCreatedAt: parent.created_at,
          ...(checkpointCreatedAt === undefined ? {} : { checkpointCreatedAt }),
          confirmedAt: amendment.confirmedAt,
        };
      } catch (error) {
        return {
          iteration,
          scenario: scenario.name,
          runId,
          passed: false,
          error: error instanceof Error ? error.message : "Invalid applied lineage evidence.",
        };
      }
    });
  } finally {
    database.close();
  }
}

function readEvidenceManifest(database: DatabaseSync, id: string) {
  const row = CanonicalBodyRowSchema.parse(
    database.prepare("SELECT canonical_body FROM manifests WHERE manifest_id = ?").get(id),
  );
  const body = RunManifestBodySchema.parse(JSON.parse(row.canonical_body) as unknown);
  return readManifest({ manifestId: id, ...body });
}

export function collectEvidenceArtifacts(rawRoot: string, workspaceRoot: string): readonly EvidenceArtifact[] {
  const absoluteRawRoot = resolve(rawRoot);
  const absoluteWorkspaceRoot = resolve(workspaceRoot);
  if (!absoluteRawRoot.startsWith(`${absoluteWorkspaceRoot}${sep}`)) {
    throw new Error("Raw evidence root must be inside the workspace.");
  }
  return [...walkFiles(absoluteRawRoot)]
    .sort()
    .map((absolutePath) => ({
      path: relative(absoluteWorkspaceRoot, absolutePath).split(sep).join("/"),
      sha256: sha256(readFileSync(absolutePath)),
    }));
}

async function main(): Promise<void> {
  const root = resolve(fileURLToPath(new URL("../../..", import.meta.url)));
  const startedAt = new Date().toISOString();
  const runId = randomUUID();
  const rawRoot = resolve(root, "artifacts", "stage0", "p4", runId);
  const commands: CommandResult[] = [];
  try {
    const clean = await runCommand("git", ["status", "--porcelain", "--untracked-files=all"], { cwd: root });
    commands.push(clean);
    if (clean.exitCode !== 0 || clean.stdout.trim() !== "") {
      throw new Error(`P4 evidence requires a clean committed implementation.\n${clean.stdout}${clean.stderr}`);
    }
    const revision = await runCommand("git", ["rev-parse", "HEAD"], { cwd: root });
    commands.push(revision);
    if (revision.exitCode !== 0) throw new Error(revision.stderr);
    const commitSha = z.string().trim().regex(/^[0-9a-f]{40}$/u).parse(revision.stdout);

    const build = await runCommand("pnpm", ["--filter", packageName, "build"], { cwd: root, timeoutMs: 60_000 });
    commands.push(build);
    if (build.exitCode !== 0) throw new Error(build.stderr);

    const workload = await runLiveEditVersionMatrix({ iterations: 10, retainedRawRoot: rawRoot });
    rmSync(workload.artifactRoot, { recursive: true, force: true });
    const applied = requireScenario(
      workload.iterations[0]?.scenarioResults ?? [],
      "atomic config and contract apply",
    );
    if (applied.retainedArtifacts === undefined) throw new Error("The evidence workload retained no database.");
    const tamperOutcomes = runTamperChecks(
      applied.retainedArtifacts.databasePath,
      applied,
      resolve(rawRoot, "tamper"),
    );
    const assertions = buildEvidenceAssertions(workload, tamperOutcomes);
    writeCommandLogs(rawRoot, commands);
    writeFileSync(resolve(rawRoot, "workload-summary.json"), `${canonicalJson({ assertions })}\n`, {
      encoding: "utf8",
      flag: "wx",
      mode: 0o600,
    });
    const artifacts = collectEvidenceArtifacts(rawRoot, root);
    const evidenceCommands = commands.map((command) => ({
      command: command.command,
      args: [...command.args],
      exitCode: command.exitCode,
      expectedExitCodes: [0],
      durationMs: command.durationMs,
      stdoutSha256: sha256(command.stdout),
      stderrSha256: sha256(command.stderr),
    }));
    const status = evidenceCommands.every(({ exitCode, expectedExitCodes }) => expectedExitCodes.includes(exitCode))
      && assertions.every(({ passed }) => passed)
      ? "passed"
      : "failed";
    const report: EvidenceReport = {
      schemaVersion: 1,
      prototype: "p4",
      runId,
      commitSha,
      startedAt,
      finishedAt: new Date().toISOString(),
      provenance: await collectEvidenceProvenance(root),
      commands: evidenceCommands,
      assertions: [...assertions],
      artifacts: [...artifacts],
      status,
    };
    writeEvidenceReport(resolve(root, "docs", "prototypes", "evidence", "p4.json"), report);
    process.stdout.write(`${canonicalJson({ runId, commitSha, rawRoot, status })}\n`);
    if (status !== "passed") process.exitCode = 1;
  } catch (error) {
    rmSync(rawRoot, { recursive: true, force: true });
    throw error;
  }
}

function tamperCopy(
  sourceDatabasePath: string,
  databasePath: string,
  rootRunId: string,
  name: TamperOutcome["name"],
  expectedCode: LineageAuditIssueCode,
  mutate: (database: DatabaseSync) => void,
): TamperOutcome {
  copyFileSync(sourceDatabasePath, databasePath);
  const database = new DatabaseSync(databasePath);
  try {
    for (const table of ["versions", "manifests", "runs", "run_amendments", "run_events"]) {
      database.exec(`DROP TRIGGER IF EXISTS ${table}_reject_identity_conflict`);
      database.exec(`DROP TRIGGER IF EXISTS ${table}_reject_update`);
      database.exec(`DROP TRIGGER IF EXISTS ${table}_reject_delete`);
    }
    mutate(database);
  } finally {
    database.close();
  }
  const audit = auditRunGraph(databasePath, rootRunId);
  if (audit.valid || !audit.issues.some(({ code }) => code === expectedCode)) {
    throw new Error(`${name} tamper did not produce ${expectedCode}: ${canonicalJson(audit)}`);
  }
  return { name, code: expectedCode, databasePath, auditSha256: sha256(canonicalJson(audit)) };
}

function assertion(name: string, passed: boolean, detail: unknown): EvidenceAssertion {
  return { name, passed, detail: canonicalJson(detail) };
}

function requireScenario(
  scenarios: readonly LiveEditMatrixScenarioResult[],
  name: LiveEditMatrixScenarioResult["name"],
): LiveEditMatrixScenarioResult {
  const scenario = scenarios.find((candidate) => candidate.name === name);
  if (scenario === undefined) throw new Error(`Missing evidence scenario: ${name}.`);
  return scenario;
}

function walkFiles(directory: string): readonly string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const absolutePath = resolve(directory, entry.name);
    return entry.isDirectory() ? walkFiles(absolutePath) : entry.isFile() ? [absolutePath] : [];
  });
}

function writeCommandLogs(rawRoot: string, commands: readonly CommandResult[]): void {
  const directory = resolve(rawRoot, "commands");
  mkdirSync(directory, { recursive: true });
  for (const [index, command] of commands.entries()) {
    const prefix = String(index + 1).padStart(2, "0");
    writeFileSync(resolve(directory, `${prefix}.stdout.txt`), command.stdout, { encoding: "utf8", flag: "wx" });
    writeFileSync(resolve(directory, `${prefix}.stderr.txt`), command.stderr, { encoding: "utf8", flag: "wx" });
  }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
