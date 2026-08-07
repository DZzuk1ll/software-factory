import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  readdirSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import {
  collectEvidenceProvenance,
  EVIDENCE_POLICY_PATHS,
  EvidenceReportSchema,
  runCommand,
  sha256,
  writeEvidenceReport,
  type EvidenceReport,
} from "../../../packages/prototype-kit/src/index.js";

const CommitSchema = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u);
const MarkerSchema = z.object({ state: z.string().min(1), pid: z.number().int().positive() }).loose();
const ReadyMarkerSchema = MarkerSchema.extend({ baseUrl: z.url(), port: z.string().regex(/^\d+$/u) });
const DatabaseRowSchema = z.record(z.string(), z.unknown());
const CliSchema = z.union([
  z.tuple([]),
  z.tuple([
    z.literal("--commit"),
    CommitSchema,
    z.literal("--evidence"),
    z.string().min(1),
    z.literal("--artifacts"),
    z.string().min(1),
  ]),
  z.tuple([
    z.literal("--"),
    z.literal("--commit"),
    CommitSchema,
    z.literal("--evidence"),
    z.string().min(1),
    z.literal("--artifacts"),
    z.string().min(1),
  ]),
]);
interface P1HarnessInvocation {
  readonly repositoryRoot: string;
  readonly commitSha: string;
  readonly evidencePath: string;
  readonly artifactBase: string;
}
type EvidenceCommand = EvidenceReport["commands"][number];
const P1_PUBLICATION_PATHS = [
  ":(glob)prototypes/p1-*/**",
  "packages/prototype-kit",
  "tooling/quality",
  "pnpm-lock.yaml",
  ...EVIDENCE_POLICY_PATHS,
] as const;

function writeJsonAtomically(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  const temporary = `${path}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  renameSync(temporary, path);
}

export async function waitForFile(path: string, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!existsSync(path)) {
    if (Date.now() >= deadline) throw new Error(`Timed out waiting for ${path}`);
    await new Promise<void>((resolveWait) => setTimeout(resolveWait, 10));
  }
}

function readReadyMarker(path: string): z.infer<typeof ReadyMarkerSchema> {
  return ReadyMarkerSchema.parse(JSON.parse(readFileSync(path, "utf8")) as unknown);
}

function signalExitCode(signal: NodeJS.Signals | null): number {
  if (signal === "SIGKILL") return 137;
  if (signal === "SIGTERM") return 143;
  return 128;
}

class ManagedChild {
  readonly pid: number;
  readonly #child: ChildProcess;
  readonly #started = performance.now();
  readonly #exit: Promise<{ exitCode: number; durationMs: number }>;
  #exited = false;

  public constructor(
    readonly label: string,
    readonly command: string,
    readonly args: readonly string[],
    readonly stdoutPath: string,
    readonly stderrPath: string,
    readonly expectedExitCodes: readonly number[],
    cwd: string,
    env: NodeJS.ProcessEnv,
  ) {
    const stdout = openSync(stdoutPath, "w", 0o600);
    const stderr = openSync(stderrPath, "w", 0o600);
    try {
      this.#child = spawn(command, [...args], { cwd, env, stdio: ["ignore", stdout, stderr] });
    } finally {
      closeSync(stdout);
      closeSync(stderr);
    }
    this.pid = z.number().int().positive().parse(this.#child.pid);
    this.#exit = new Promise((resolveExit, reject) => {
      this.#child.once("error", reject);
      this.#child.once("close", (code, signal) => {
        this.#exited = true;
        resolveExit({ exitCode: code ?? signalExitCode(signal), durationMs: Math.round(performance.now() - this.#started) });
      });
    });
  }

  public kill(signal: NodeJS.Signals): void {
    if (!this.#exited) this.#child.kill(signal);
  }

  public async wait(): Promise<{ exitCode: number; durationMs: number }> {
    return await this.#exit;
  }

  public async terminate(): Promise<void> {
    if (!this.#exited) this.#child.kill("SIGTERM");
    await this.#exit;
  }

  public async evidence(): Promise<EvidenceCommand> {
    const { exitCode, durationMs } = await this.#exit;
    return {
      command: this.command,
      args: [...this.args],
      exitCode,
      expectedExitCodes: [...this.expectedExitCodes],
      durationMs,
      stdoutSha256: sha256(readFileSync(this.stdoutPath)),
      stderrSha256: sha256(readFileSync(this.stderrPath)),
    };
  }
}

function processExists(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ESRCH") return false;
    throw error;
  }
}

function databaseValue(databasePath: string, sql: string, parameter: string, column: string): unknown {
  const database = new DatabaseSync(databasePath);
  try {
    return DatabaseRowSchema.parse(database.prepare(sql).get(parameter))[column];
  } finally {
    database.close();
  }
}

function effectCount(databasePath: string, idempotencyKey: string): number {
  const value = databaseValue(databasePath, "SELECT count FROM effects WHERE idempotency_key = ?", idempotencyKey, "count");
  return z.coerce.number().int().nonnegative().parse(value);
}

function effectAttempts(databasePath: string, idempotencyKey: string): number {
  const value = databaseValue(
    databasePath,
    "SELECT COUNT(*) AS count FROM effect_attempts WHERE idempotency_key = ?",
    idempotencyKey,
    "count",
  );
  return z.coerce.number().int().nonnegative().parse(value);
}

function operationState(databasePath: string, operationId: string): string {
  return z.string().parse(
    databaseValue(databasePath, "SELECT state FROM operations WHERE operation_id = ?", operationId, "state"),
  );
}

function snapshotLedger(databasePath: string, outputPath: string): void {
  const database = new DatabaseSync(databasePath);
  try {
    writeJsonAtomically(outputPath, {
      operations: database.prepare("SELECT * FROM operations ORDER BY operation_id").all(),
      events: database.prepare("SELECT * FROM operation_events ORDER BY sequence").all(),
    });
  } finally {
    database.close();
  }
}

function artifactFiles(root: string): readonly string[] {
  return readdirSync(root, { recursive: true, encoding: "utf8" })
    .map((path) => join(root, path))
    .filter((path) => statSync(path).isFile())
    .toSorted();
}

function inside(root: string, path: string): string {
  const absolute = resolve(root, path);
  const fromRoot = relative(root, absolute);
  if (fromRoot.startsWith("..") || isAbsolute(fromRoot)) throw new Error(`Path must stay inside worktree: ${path}`);
  return absolute;
}

async function validateHeadCommit(root: string, commitSha: string): Promise<string> {
  const requestedCommit = CommitSchema.parse(commitSha);
  const [resolved, head] = await Promise.all([
    runCommand("git", ["rev-parse", "--verify", `${requestedCommit}^{commit}`], { cwd: root }),
    runCommand("git", ["rev-parse", "HEAD"], { cwd: root }),
  ]);
  if (resolved.exitCode !== 0) throw new Error(`commit does not resolve: ${requestedCommit}`);
  if (head.exitCode !== 0) throw new Error(`cannot resolve HEAD: ${head.stderr}`);
  if (resolved.stdout.trim() !== head.stdout.trim()) throw new Error("requested commit must equal HEAD");
  return head.stdout.trim();
}

export async function validateP1PublicationSource(root: string, commitSha: string): Promise<void> {
  await validateHeadCommit(root, commitSha);
  const status = await runCommand(
    "git",
    ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--", ...P1_PUBLICATION_PATHS],
    { cwd: root },
  );
  if (status.exitCode !== 0) throw new Error(`cannot inspect publication source: ${status.stderr}`);
  if (status.stdout !== "") throw new Error("publication source has relevant staged, unstaged, or untracked changes");
}

const queryableOperation = {
  operationId: "10000000-0000-4000-8000-000000000001",
  idempotencyKey: "queryable-effect",
  payload: { applied: true },
  contractId: "contract-v1",
  runManifestId: "manifest-v1",
} as const;
const unknownOperation = {
  operationId: "20000000-0000-4000-8000-000000000002",
  idempotencyKey: "non-queryable-effect",
  payload: { applied: true },
  contractId: "contract-v1",
  runManifestId: "manifest-v1",
} as const;
const staleRequest = {
  operationId: "30000000-0000-4000-8000-000000000003",
  idempotencyKey: "stale-effect",
  generation: 1,
  payload: { applied: true },
} as const;

async function executeHarness(root: string, commitSha: string, artifactBase: string): Promise<EvidenceReport> {
  const requestedCommit = await validateHeadCommit(root, commitSha);
  const startedAt = new Date();
  const runId = randomUUID();
  const artifactRoot = join(artifactBase, runId);
  const markerRoot = join(artifactRoot, "markers");
  const logRoot = join(artifactRoot, "logs");
  const configRoot = join(artifactRoot, "configs");
  const processMain = join(root, "prototypes", "p1-side-effects", "src", "process-main.ts");
  const temporaryRoot = join(root, "tmp", "stage0");
  mkdirSync(markerRoot, { recursive: true });
  mkdirSync(logRoot, { recursive: true });
  mkdirSync(configRoot, { recursive: true });
  mkdirSync(temporaryRoot, { recursive: true });
  const children: ManagedChild[] = [];
  const environment = { ...process.env, TMPDIR: temporaryRoot, TMP: temporaryRoot, TEMP: temporaryRoot };

  const startRole = (label: string, config: Readonly<Record<string, unknown>>, expectedExitCodes: readonly number[]) => {
    const configPath = join(configRoot, `${label}.json`);
    writeJsonAtomically(configPath, config);
    const args = ["--import", "tsx", processMain, "--input", configPath];
    const child = new ManagedChild(
      label,
      process.execPath,
      args,
      join(logRoot, `${label}.stdout.log`),
      join(logRoot, `${label}.stderr.log`),
      expectedExitCodes,
      root,
      environment,
    );
    children.push(child);
    return child;
  };

  let queryableCount = -1;
  let queryableAttempts = -1;
  let queryableSupervisorStatus = "not_run";
  let queryableFirstRecoveryState = "not_run";
  let queryableEffectQuery = "not_run";
  let queryableReceiptAtFirstRecovery = true;
  let queryableState = "not_run";
  let unknownCount = -1;
  let unknownCountAfterSecondRecovery = -1;
  let unknownAttempts = -1;
  let unknownAttemptsAfterSecondRecovery = -1;
  let unknownState = "not_run";
  let queryableDaemonExit = -1;
  let unknownSupervisorExit = -1;
  let fenceStatus = -1;
  let fenceError = "not_run";
  let failure = "none";

  const queryableRoot = join(artifactRoot, "queryable");
  const queryableDatabase = join(queryableRoot, "daemon.db");
  const queryableEffectDatabase = join(queryableRoot, "effect.db");
  const queryableSpool = join(queryableRoot, "receipt-spool");
  const releasePath = join(markerRoot, "queryable-effect-release.json");
  const unknownRoot = join(artifactRoot, "non-queryable");
  const unknownDatabase = join(unknownRoot, "daemon.db");
  const unknownEffectDatabase = join(unknownRoot, "effect.db");
  const unknownSpool = join(unknownRoot, "receipt-spool");
  mkdirSync(queryableRoot, { recursive: true });
  mkdirSync(unknownRoot, { recursive: true });

  try {
    const queryableEffectReady = join(markerRoot, "queryable-effect-prepared.json");
    startRole(
      "queryable-effect",
      {
        mode: "effect",
        databasePath: queryableEffectDatabase,
        readyPath: queryableEffectReady,
        queryable: true,
        releasePath,
      },
      [0],
    );
    await waitForFile(queryableEffectReady, 10_000);
    const queryableEffectUrl = readReadyMarker(queryableEffectReady).baseUrl;

    const queryableSupervisorReady = join(markerRoot, "queryable-supervisor-prepared.json");
    const queryableAccepted = join(markerRoot, "queryable-accepted.json");
    const queryableEffectApplied = join(markerRoot, "queryable-effect-applied.json");
    const queryableReceipt = join(markerRoot, "queryable-receipt-written.json");
    startRole(
      "queryable-supervisor",
      {
        mode: "supervisor",
        receiptRoot: queryableSpool,
        effectBaseUrl: queryableEffectUrl,
        readyPath: queryableSupervisorReady,
        acceptedPath: queryableAccepted,
        effectAppliedPath: queryableEffectApplied,
        receiptWrittenPath: queryableReceipt,
      },
      [0],
    );
    await waitForFile(queryableSupervisorReady, 10_000);
    const queryableSupervisorUrl = readReadyMarker(queryableSupervisorReady).baseUrl;

    const queryablePrepared = join(markerRoot, "queryable-daemon-prepared.json");
    const queryableDaemon = startRole(
      "queryable-daemon-execute",
      {
        mode: "daemon-execute",
        databasePath: queryableDatabase,
        supervisorBaseUrl: queryableSupervisorUrl,
        effectBaseUrl: queryableEffectUrl,
        preparedPath: queryablePrepared,
        operation: queryableOperation,
      },
      [137],
    );
    await waitForFile(queryablePrepared, 10_000);
    await waitForFile(queryableAccepted, 10_000);
    queryableSupervisorStatus = z
      .object({ supervisorStatus: z.object({ state: z.string().min(1) }) })
      .parse(JSON.parse(readFileSync(queryableAccepted, "utf8")) as unknown).supervisorStatus.state;
    queryableDaemon.kill("SIGKILL");
    queryableDaemonExit = (await queryableDaemon.wait()).exitCode;

    const queryableFirstRecovery = join(markerRoot, "queryable-first-recovery-complete.json");
    const firstRecovery = startRole(
      "queryable-daemon-first-recover",
      {
        mode: "daemon-recover",
        databasePath: queryableDatabase,
        supervisorBaseUrl: queryableSupervisorUrl,
        effectBaseUrl: queryableEffectUrl,
        recoveryCompletePath: queryableFirstRecovery,
      },
      [0],
    );
    await waitForFile(queryableFirstRecovery, 10_000);
    await firstRecovery.wait();
    queryableFirstRecoveryState = operationState(queryableDatabase, queryableOperation.operationId);
    queryableReceiptAtFirstRecovery = existsSync(join(queryableSpool, queryableOperation.operationId, "receipt.json"));
    const firstRecoveryEffectQuery = await fetch(
      new URL(`/effects/${encodeURIComponent(queryableOperation.idempotencyKey)}`, queryableEffectUrl),
    );
    await firstRecoveryEffectQuery.text();
    queryableEffectQuery = firstRecoveryEffectQuery.status === 404 ? "not_found" : `http_${firstRecoveryEffectQuery.status}`;

    writeJsonAtomically(releasePath, { state: "released", at: new Date().toISOString() });
    await waitForFile(queryableEffectApplied, 10_000);
    await waitForFile(queryableReceipt, 10_000);

    const queryableRecovery = join(markerRoot, "queryable-recovery-complete.json");
    const recovery = startRole(
      "queryable-daemon-final-recover",
      {
        mode: "daemon-recover",
        databasePath: queryableDatabase,
        supervisorBaseUrl: queryableSupervisorUrl,
        effectBaseUrl: queryableEffectUrl,
        recoveryCompletePath: queryableRecovery,
      },
      [0],
    );
    await waitForFile(queryableRecovery, 10_000);
    await recovery.wait();
    queryableCount = effectCount(queryableEffectDatabase, queryableOperation.idempotencyKey);
    queryableAttempts = effectAttempts(queryableEffectDatabase, queryableOperation.idempotencyKey);
    queryableState = operationState(queryableDatabase, queryableOperation.operationId);

    const fenceResponse = await fetch(new URL("/execute", queryableSupervisorUrl), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(staleRequest),
    });
    fenceStatus = fenceResponse.status;
    fenceError = z.object({ error: z.string() }).parse((await fenceResponse.json()) as unknown).error;

    const unknownEffectReady = join(markerRoot, "unknown-effect-prepared.json");
    startRole(
      "unknown-effect",
      {
        mode: "effect",
        databasePath: unknownEffectDatabase,
        readyPath: unknownEffectReady,
        queryable: false,
      },
      [0],
    );
    await waitForFile(unknownEffectReady, 10_000);
    const unknownEffectUrl = readReadyMarker(unknownEffectReady).baseUrl;

    const unknownSupervisorReady = join(markerRoot, "unknown-supervisor-prepared.json");
    const unknownAccepted = join(markerRoot, "unknown-accepted.json");
    const unknownEffectApplied = join(markerRoot, "unknown-effect-applied.json");
    const unknownReceipt = join(markerRoot, "unknown-receipt-written.json");
    const faultingSupervisor = startRole(
      "unknown-supervisor-fault",
      {
        mode: "supervisor",
        receiptRoot: unknownSpool,
        effectBaseUrl: unknownEffectUrl,
        readyPath: unknownSupervisorReady,
        acceptedPath: unknownAccepted,
        effectAppliedPath: unknownEffectApplied,
        receiptWrittenPath: unknownReceipt,
        fault: "after-effect-before-receipt",
      },
      [137],
    );
    await waitForFile(unknownSupervisorReady, 10_000);
    const faultingSupervisorUrl = readReadyMarker(unknownSupervisorReady).baseUrl;

    const unknownPrepared = join(markerRoot, "unknown-daemon-prepared.json");
    const unknownDaemon = startRole(
      "unknown-daemon-execute",
      {
        mode: "daemon-execute",
        databasePath: unknownDatabase,
        supervisorBaseUrl: faultingSupervisorUrl,
        effectBaseUrl: unknownEffectUrl,
        preparedPath: unknownPrepared,
        operation: unknownOperation,
      },
      [1],
    );
    await waitForFile(unknownPrepared, 10_000);
    await waitForFile(unknownAccepted, 10_000);
    await waitForFile(unknownEffectApplied, 10_000);
    unknownSupervisorExit = (await faultingSupervisor.wait()).exitCode;
    await unknownDaemon.wait();

    const restartedSupervisorReady = join(markerRoot, "unknown-supervisor-restarted-prepared.json");
    startRole(
      "unknown-supervisor-restarted",
      {
        mode: "supervisor",
        receiptRoot: unknownSpool,
        effectBaseUrl: unknownEffectUrl,
        readyPath: restartedSupervisorReady,
        acceptedPath: join(markerRoot, "unknown-restarted-accepted.json"),
        effectAppliedPath: join(markerRoot, "unknown-restarted-effect-applied.json"),
        receiptWrittenPath: join(markerRoot, "unknown-restarted-receipt-written.json"),
      },
      [0],
    );
    await waitForFile(restartedSupervisorReady, 10_000);
    const restartedSupervisorUrl = readReadyMarker(restartedSupervisorReady).baseUrl;

    const unknownRecovery = join(markerRoot, "unknown-recovery-complete.json");
    const unknownRecoveryChild = startRole(
      "unknown-daemon-recover",
      {
        mode: "daemon-recover",
        databasePath: unknownDatabase,
        supervisorBaseUrl: restartedSupervisorUrl,
        effectBaseUrl: unknownEffectUrl,
        recoveryCompletePath: unknownRecovery,
      },
      [0],
    );
    await waitForFile(unknownRecovery, 10_000);
    await unknownRecoveryChild.wait();
    unknownCount = effectCount(unknownEffectDatabase, unknownOperation.idempotencyKey);
    unknownAttempts = effectAttempts(unknownEffectDatabase, unknownOperation.idempotencyKey);
    unknownState = operationState(unknownDatabase, unknownOperation.operationId);

    const secondRecoveryMarker = join(markerRoot, "unknown-second-recovery-complete.json");
    const secondRecovery = startRole(
      "unknown-daemon-second-recover",
      {
        mode: "daemon-recover",
        databasePath: unknownDatabase,
        supervisorBaseUrl: restartedSupervisorUrl,
        effectBaseUrl: unknownEffectUrl,
        recoveryCompletePath: secondRecoveryMarker,
      },
      [0],
    );
    await waitForFile(secondRecoveryMarker, 10_000);
    await secondRecovery.wait();
    unknownCountAfterSecondRecovery = effectCount(unknownEffectDatabase, unknownOperation.idempotencyKey);
    unknownAttemptsAfterSecondRecovery = effectAttempts(unknownEffectDatabase, unknownOperation.idempotencyKey);
  } catch (error) {
    failure = error instanceof Error ? error.stack ?? error.message : String(error);
  } finally {
    if (!existsSync(releasePath)) writeJsonAtomically(releasePath, { state: "cleanup_release", at: new Date().toISOString() });
    for (const child of [...children].reverse()) await child.terminate();
  }

  snapshotLedger(queryableDatabase, join(queryableRoot, "ledger-snapshot.json"));
  snapshotLedger(unknownDatabase, join(unknownRoot, "ledger-snapshot.json"));
  writeJsonAtomically(join(queryableRoot, "effect-metrics.json"), {
    firstRecoveryState: queryableFirstRecoveryState,
    firstRecoveryEffectQuery: queryableEffectQuery,
    finalState: queryableState,
    effectCount: queryableCount,
    effectAttempts: queryableAttempts,
  });
  writeJsonAtomically(join(unknownRoot, "effect-metrics.json"), {
    countBeforeSecondRecovery: unknownCount,
    countAfterSecondRecovery: unknownCountAfterSecondRecovery,
    attemptsBeforeSecondRecovery: unknownAttempts,
    attemptsAfterSecondRecovery: unknownAttemptsAfterSecondRecovery,
  });
  const cleanup = await Promise.all(
    children.map(async (child) => {
      const { exitCode } = await child.wait();
      return {
        label: child.label,
        pid: child.pid,
        exitCode,
        expectedExitCodes: child.expectedExitCodes,
        live: processExists(child.pid),
      };
    }),
  );
  writeJsonAtomically(join(artifactRoot, "process-cleanup.json"), {
    state: "process_cleanup",
    allExited: cleanup.every((processRecord) => !processRecord.live),
    processes: cleanup,
  });

  const assertions = [
    {
      name: "daemon-killed-during-tool-effect-count",
      passed: queryableDaemonExit === 137 && queryableCount === 1 && queryableAttempts === 1,
      detail: `daemonExit=${queryableDaemonExit}; effectCount=${queryableCount}; attempts=${queryableAttempts}; failure=${failure}`,
    },
    {
      name: "in-flight-recovery-remains-dispatched",
      passed:
        queryableSupervisorStatus === "executing" &&
        queryableFirstRecoveryState === "dispatched" &&
        queryableEffectQuery === "not_found" &&
        !queryableReceiptAtFirstRecovery,
      detail: `supervisorStatus=${queryableSupervisorStatus}; effectQuery=${queryableEffectQuery}; ledgerState=${queryableFirstRecoveryState}; receipt=${queryableReceiptAtFirstRecovery}`,
    },
    {
      name: "daemon-restart-reconciles-receipt",
      passed: queryableState === "succeeded",
      detail: `ledgerState=${queryableState}; receipt=${existsSync(join(queryableSpool, queryableOperation.operationId, "receipt.json"))}`,
    },
    {
      name: "unknown-effect-is-not-replayed",
      passed:
        unknownSupervisorExit === 137 &&
        unknownState === "outcome_unknown" &&
        unknownCount === 1 &&
        unknownCountAfterSecondRecovery === 1 &&
        unknownAttempts === 1 &&
        unknownAttemptsAfterSecondRecovery === 1,
      detail: `supervisorExit=${unknownSupervisorExit}; ledgerState=${unknownState}; counts=${unknownCount},${unknownCountAfterSecondRecovery}; attempts=${unknownAttempts},${unknownAttemptsAfterSecondRecovery}`,
    },
    {
      name: "stale-generation-is-fenced",
      passed: fenceStatus === 409 && fenceError.includes("stale generation"),
      detail: `httpStatus=${fenceStatus}; error=${fenceError}`,
    },
  ];
  const commands = (await Promise.all(children.map(async (child) => await child.evidence()))).map((command) => ({
    ...command,
    args: command.args.map((argument) => argument.replaceAll(root, "<WORKTREE>")),
  }));
  const artifactPaths = artifactFiles(artifactRoot);
  const artifacts = artifactPaths.map((path) => ({ path: relative(root, path), sha256: sha256(readFileSync(path)) }));
  const status =
    assertions.every((assertion) => assertion.passed) &&
    commands.every((command) => command.expectedExitCodes.includes(command.exitCode))
      ? "passed"
      : "failed";
  return EvidenceReportSchema.parse({
    schemaVersion: 1,
    prototype: "p1",
    runId,
    commitSha: requestedCommit,
    startedAt: startedAt.toISOString(),
    finishedAt: new Date().toISOString(),
    provenance: await collectEvidenceProvenance(root),
    commands,
    assertions,
    artifacts,
    status,
  });
}

export async function runP1Harness(root: string, commitSha: string): Promise<EvidenceReport> {
  const repositoryRoot = resolve(root);
  return await executeHarness(
    repositoryRoot,
    CommitSchema.parse(commitSha),
    inside(repositoryRoot, join("artifacts", "stage0", "p1")),
  );
}

async function resolveP1RepositoryRoot(start: string): Promise<string> {
  const result = await runCommand("git", ["rev-parse", "--show-toplevel"], { cwd: resolve(start) });
  if (result.exitCode !== 0) throw new Error(`cannot resolve Git top-level: ${result.stderr}`);
  const repositoryRoot = z.string().trim().min(1).parse(result.stdout);
  if (
    !isAbsolute(repositoryRoot) ||
    resolve(repositoryRoot) !== repositoryRoot ||
    realpathSync(repositoryRoot) !== repositoryRoot
  ) {
    throw new Error(`Git top-level is not an absolute canonical path: ${repositoryRoot}`);
  }
  return repositoryRoot;
}

export async function resolveP1HarnessInvocation(
  root: string,
  args: readonly string[],
): Promise<P1HarnessInvocation> {
  const repositoryRoot = await resolveP1RepositoryRoot(root);
  const values = CliSchema.parse(args);
  if (values.length === 0) {
    const head = await runCommand("git", ["rev-parse", "HEAD"], { cwd: repositoryRoot });
    if (head.exitCode !== 0) throw new Error(`cannot resolve HEAD: ${head.stderr}`);
    return {
      repositoryRoot,
      commitSha: CommitSchema.parse(head.stdout.trim()),
      evidencePath: inside(repositoryRoot, join("docs", "prototypes", "evidence", "p1.json")),
      artifactBase: inside(repositoryRoot, join("artifacts", "stage0", "p1")),
    };
  }
  const offset = values[0] === "--" ? 1 : 0;
  return {
    repositoryRoot,
    commitSha: CommitSchema.parse(values[offset + 1]),
    evidencePath: inside(repositoryRoot, z.string().parse(values[offset + 3])),
    artifactBase: inside(repositoryRoot, z.string().parse(values[offset + 5])),
  };
}

async function main(): Promise<void> {
  process.title = "sssf-stage0-p1-harness";
  const { repositoryRoot, commitSha, evidencePath, artifactBase } = await resolveP1HarnessInvocation(
    process.cwd(),
    process.argv.slice(2),
  );
  await validateP1PublicationSource(repositoryRoot, commitSha);
  mkdirSync(dirname(evidencePath), { recursive: true });
  const report = await executeHarness(repositoryRoot, commitSha, artifactBase);
  writeEvidenceReport(evidencePath, report);
  console.log(JSON.stringify({ evidencePath: relative(repositoryRoot, evidencePath), runId: report.runId, status: report.status }));
  if (report.status !== "passed") process.exitCode = 1;
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.stack : String(error));
    process.exitCode = 1;
  });
}
