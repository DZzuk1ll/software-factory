import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { type StartedProductServer, startProductServer } from "../../apps/daemon/src/index.js";
import { createHttpProductApi, type ProductApi } from "../../apps/web/src/api.js";
import { calculateTaskProgress, type FactorySnapshot, type TaskRecord } from "../../packages/shared/src/index.js";

const root = mkdtempSync(join(tmpdir(), "sssf-alpha-verify-"));
const repository = join(root, "repository");
const dataDir = join(root, "data");
const worktreeRoot = join(root, "worktrees");
const databasePath = join(dataDir, "factory.sqlite");
const fixture = resolve("tooling/product/alpha-fixture-pi.ts");
const tsx = resolve("node_modules/.bin/tsx");
const wrapper = join(root, "fixture-pi");
const { SSSF_ALPHA_FIXTURE: previousFixture, SSSF_ALPHA_TSX: previousTsx } = process.env;
let server: StartedProductServer | undefined;

try {
  mkdirSync(repository);
  mkdirSync(dataDir);
  mkdirSync(worktreeRoot);
  writeFileSync(join(repository, "AGENTS.md"), "# Fixture rules\n\nKeep the Alpha verification offline.\n", "utf8");
  writeFileSync(join(repository, "package.json"), `${JSON.stringify({ name: "alpha-fixture-project" }, null, 2)}\n`, "utf8");
  git(repository, ["init", "-b", "main"]);
  git(repository, ["config", "user.name", "SSSF Alpha Fixture"]);
  git(repository, ["config", "user.email", "alpha-fixture@example.invalid"]);
  git(repository, ["config", "commit.gpgsign", "false"]);
  git(repository, ["add", "."]);
  git(repository, ["commit", "-m", "fixture baseline"]);
  const initialHead = git(repository, ["rev-parse", "HEAD"]);

  assert.ok(existsSync(tsx), `Missing workspace tsx executable: ${tsx}`);
  writeFileSync(wrapper, '#!/bin/sh\nexec "$SSSF_ALPHA_TSX" "$SSSF_ALPHA_FIXTURE" "$@"\n', "utf8");
  chmodSync(wrapper, 0o755);
  Object.assign(process.env, { SSSF_ALPHA_FIXTURE: fixture, SSSF_ALPHA_TSX: tsx });

  server = await startProductServer({ databasePath, dataDir, worktreeRoot, piPath: wrapper, port: 0 });
  let api = createHttpProductApi(server.url);
  const added = await api.addProject(repository);
  const project = only(added.projects, "project");
  const capabilities = await api.getPiCapabilities(project.id);
  assert.deepEqual(capabilities.currentModel, { provider: "fixture", id: "model" });
  assert.ok(capabilities.thinkingLevels.includes("high"));

  const planId = randomUUID();
  const implementId = randomUUID();
  const deliverId = randomUUID();
  const withWorkflow = await api.createWorkflow({
    projectId: project.id,
    name: "Alpha golden path",
    description: "Three deterministic Pi sessions with an approval boundary.",
    steps: [
      step(planId, "Plan", "Create the plan artifact and follow AGENTS.md.", 30, false, []),
      step(implementId, "Implement", "Use the selected plan artifact.", 40, true, [planId]),
      step(deliverId, "Deliver", "Produce the delivery summary.", 30, false, [implementId]),
    ],
  });
  const workflow = withWorkflow.workflows.find((candidate) => candidate.name === "Alpha golden path");
  assert.ok(workflow, "Expected the project workflow.");

  const started = await api.createTask({
    projectId: project.id,
    goal: "Verify the complete Alpha integration without model or terminal interaction.",
    targetBranch: "main",
    workflowSnapshot: workflow,
  });
  const taskId = only(started.tasks, "task").id;
  const paused = task(await poll(api, (snapshot) => snapshot.tasks[0]?.status === "awaiting_user"), taskId);
  assert.equal(paused.currentStepId, implementId);
  assert.equal(paused.stepRuns.length, 2);
  assert.equal(paused.stepRuns[1]?.status, "awaiting_user");
  assert.equal(paused.stepRuns[1]?.progress?.percent, 100);
  assert.equal(readdirSync(worktreeRoot, { withFileTypes: true }).filter((entry) => entry.isDirectory()).length, 1);

  const pausedSessionIds = sessionIds(paused);
  await server.close();
  server = undefined;
  server = await startProductServer({ databasePath, dataDir, worktreeRoot, piPath: wrapper, port: 0 });
  api = createHttpProductApi(server.url);
  const recovered = task(await api.getFactorySnapshot(), taskId);
  assert.equal(recovered.status, "awaiting_user");
  assert.deepEqual(sessionIds(recovered), pausedSessionIds);

  await api.approveTask(taskId);
  const delivered = task(await poll(api, (snapshot) => snapshot.tasks[0]?.status === "delivery_ready"), taskId);
  const ids = sessionIds(delivered);
  assert.equal(delivered.stepRuns.length, 3);
  assert.equal(new Set(ids).size, 3);
  assert.equal(calculateTaskProgress(delivered), 100);
  assert.equal(delivered.deliverySummary?.mergeStatus, "not_requested");
  assert.equal(delivered.deliverySummary?.steps.length, 3);
  assert.match(delivered.deliverySummary?.steps[2]?.summary ?? "", /Delivery summary completed/u);

  const sessionRoot = join(dataDir, "sessions", taskId);
  const promptFiles = readdirSync(sessionRoot).filter((name) => name.endsWith(".prompt.txt"));
  assert.equal(promptFiles.length, 3);
  const secondPrompt = readFileSync(join(sessionRoot, `${ids[1]}.prompt.txt`), "utf8");
  assert.match(secondPrompt, /alpha-plan\.md/u);
  assert.match(delivered.stepRuns[1]?.finalSummary ?? "", /received alpha-plan\.md/u);
  const artifact = join(delivered.worktreePath, "alpha-plan.md");
  assert.ok(existsSync(artifact));
  git(delivered.worktreePath, ["add", "alpha-plan.md"]);
  git(delivered.worktreePath, ["commit", "-m", "add verified alpha artifact"]);
  assert.notEqual(git(delivered.worktreePath, ["rev-parse", "HEAD"]), initialHead);

  const merged = task(await api.mergeTask(taskId), taskId);
  assert.equal(merged.status, "merged");
  assert.equal(merged.deliverySummary?.mergeStatus, "merged");
  assert.notEqual(git(repository, ["rev-parse", "HEAD"]), initialHead);
  assert.match(readFileSync(join(repository, "alpha-plan.md"), "utf8"), /^# Alpha plan/u);
  assert.equal((await api.getFactorySnapshot()).projects.length, 1);

  process.stdout.write(
    "Alpha verified: 1 project, 1 task, 1 worktree, 3 sessions, 100% progress, restart recovered, delivery ready, merge completed.\n",
  );
} finally {
  if (server !== undefined) await server.close();
  restoreEnvironment("SSSF_ALPHA_FIXTURE", previousFixture);
  restoreEnvironment("SSSF_ALPHA_TSX", previousTsx);
  rmSync(root, { force: true, recursive: true });
}

function step(
  id: string,
  name: "Plan" | "Implement" | "Deliver",
  prompt: string,
  weight: number,
  requiresApproval: boolean,
  handoffStepIds: readonly string[],
) {
  return {
    id,
    name,
    purpose: `${name} the Alpha fixture.`,
    profileCommand: null,
    model: "fixture/model" as const,
    thinking: "high" as const,
    prompt,
    weight,
    requiresApproval,
    handoffStepIds: [...handoffStepIds],
  };
}

function only<Value>(values: readonly Value[], label: string): Value {
  assert.equal(values.length, 1, `Expected exactly one ${label}.`);
  const value = values[0];
  if (value === undefined) throw new Error(`Expected one ${label}.`);
  return value;
}

function task(snapshot: FactorySnapshot, taskId: string): TaskRecord {
  const selected = snapshot.tasks.find((candidate) => candidate.id === taskId);
  if (selected === undefined) throw new Error("Expected the Alpha task.");
  return selected;
}

function sessionIds(selectedTask: TaskRecord): string[] {
  return selectedTask.stepRuns.map((run) => {
    if (run.piSessionId === null) throw new Error("Expected every step to have a Pi session ID.");
    return run.piSessionId;
  });
}

async function poll(api: ProductApi, predicate: (snapshot: FactorySnapshot) => boolean): Promise<FactorySnapshot> {
  const deadline = Date.now() + 5_000;
  for (;;) {
    const snapshot = await api.getFactorySnapshot();
    if (predicate(snapshot)) return snapshot;
    if (Date.now() >= deadline) throw new Error(`Timed out waiting for Alpha state: ${JSON.stringify(snapshot.tasks[0])}`);
    await new Promise((resolveWait) => setTimeout(resolveWait, 10));
  }
}

function git(cwd: string, args: readonly string[]): string {
  const { PATH = "/usr/bin:/bin" } = process.env;
  const result = spawnSync("git", ["-c", "core.hooksPath=/dev/null", ...args], {
    cwd,
    encoding: "utf8",
    env: {
      PATH,
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_SYSTEM: "/dev/null",
      GIT_TERMINAL_PROMPT: "0",
    },
  });
  if (result.status !== 0) throw new Error(`Git failed (${String(result.status)}): ${result.stderr}`);
  return result.stdout.trim();
}

function restoreEnvironment(name: "SSSF_ALPHA_FIXTURE" | "SSSF_ALPHA_TSX", value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}
