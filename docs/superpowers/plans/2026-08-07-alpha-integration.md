# SSSF Alpha Integration Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build a stateful browser control center that creates one worktree per task, runs a project-owned linear workflow through independent Pi RPC sessions, preserves progress and conversations, and produces a user-approved delivery branch.

**Architecture:** Keep one local Daemon as the owner of a versioned SQLite-backed factory document and all live Pi RPC subprocesses. Reuse the existing project scanner and single-worktree manager, add a thin Pi RPC adapter, and let the React app poll a shared runtime-decoded API every two seconds. Do not route Alpha through the Stage 0 sandbox, operation-ledger, policy, or immutable-lineage prototypes.

**Tech Stack:** Node.js 26, strict TypeScript/TSX 5.9, React 19, Vite 8, SQLite through `node:sqlite`, Zod 4, Vitest 4, pnpm 11, Pi 0.83 RPC mode, Git worktrees.

## Global Constraints

- Follow `docs/superpowers/specs/2026-08-07-alpha-integration-design.md` exactly; it supersedes the heavier product assumptions in the older fast-track plan for this Alpha.
- Project engineering rules remain in each repository's `AGENTS.md` and Pi configuration; SSSF must not create an independent quality-gate engine.
- One task owns one `sssf/<task-slug>` branch and one worktree; independent tasks may run concurrently, but a task's steps are linear.
- Every workflow step owns an independent Pi session ID and explicitly stores model, thinking level, optional Pi command/profile, prompt, weight, approval flag, and handoff sources.
- Pi must be launched through its public RPC JSONL protocol with the user's normal Pi configuration and context-file discovery enabled.
- Store no provider keys or Pi credentials in SSSF. Workflow import/export excludes tasks, sessions, credentials, and local paths other than the owning project association supplied at import time.
- The browser is the only required Alpha UI. Do not add Electron, WebSocket, a router library, a state library, a workflow canvas, DAG support, Docker execution, automatic merge, or deep Pi source integration.
- Preserve the approved visual direction in `.superpowers/brainstorm/95311-1785939356/content/ui-centered-progress-final-v11.html`.
- Use TDD for each task, preserve strict runtime decoding at every filesystem, SQLite, Pi RPC, and HTTP boundary, and commit after each independently reviewable task.
- Known baseline debt: the current root `pnpm check` has 23 pre-existing Stage 0 failures on this macOS path/toolchain. Each task must pass its targeted tests, `pnpm typecheck`, `pnpm lint`, and `pnpm build`; final Alpha acceptance also requires that separately tracked baseline debt to be repaired so `pnpm check` exits 0.

---

## File Structure

### Shared contract

- Create `packages/shared/src/product.ts`: all Product API, factory-state, workflow, task, step-run, progress, conversation, delivery, and mutation schemas.
- Modify `packages/shared/src/index.ts`: export the product contract.
- Create `packages/shared/test/product.test.ts`: valid/invalid workflow snapshots, progress calculation inputs, and import boundary tests.

### Persistence

- Modify `packages/persistence/src/migrations.ts`: add migration 2 with one `factory_state` row.
- Create `packages/persistence/src/factory-state.ts`: synchronous, revision-checked load/update API for the decoded factory document.
- Modify `packages/persistence/src/index.ts`: export `FactoryStateStore` and `StaleFactoryRevisionError`.
- Create `packages/persistence/test/factory-state.test.ts`: initialization, restart persistence, mutation, and stale revision tests.

### Pi integration

- Create `packages/pi-runtime/src/rpc-process.ts`: minimal public-protocol JSONL client around the user's `pi --mode rpc` executable.
- Create `packages/pi-runtime/src/product-session.ts`: capability discovery and the step-session facade used by the Daemon.
- Modify `packages/pi-runtime/src/index.ts`: export the new adapter.
- Create `packages/pi-runtime/test/rpc-fixture.ts`: deterministic fake RPC executable.
- Create `packages/pi-runtime/test/rpc-process.test.ts`: framing, events, model/thinking arguments, prompt, steer, abort, messages, and restart tests.

### Git worktrees

- Modify `packages/workspace/src/single-worktree.ts`: resolve a target branch head, inspect owned worktrees, and explicitly merge a task branch.
- Modify `packages/workspace/test/single-worktree.test.ts`: branch resolution, collision, clean explicit merge, and conflict preservation tests.

### Daemon product runtime

- Create `apps/daemon/src/workflow-service.ts`: project workflow CRUD, versioning, cloning, import/export, and the global starter workflow.
- Create `apps/daemon/src/progress-protocol.ts`: prompt appendix and tolerant progress/result marker parsing.
- Create `apps/daemon/src/prompt-builder.ts`: deterministic context handoff builder.
- Create `apps/daemon/src/task-runner.ts`: live process registry and linear task state machine.
- Create `apps/daemon/src/workflow-designer.ts`: read-only Pi design conversations and parsed draft proposals.
- Rewrite `apps/daemon/src/product-server.ts`: decoded Product API over the state store and services.
- Modify `apps/daemon/src/product-server-main.ts`: configure data, session, and worktree roots; recover interrupted runs at startup.
- Modify `apps/daemon/src/index.ts`: export the product runtime.
- Replace `apps/daemon/test/product-server.test.ts`: persistent workflow/task/session/control/merge API tests.
- Create `apps/daemon/test/task-runner.test.ts`: fake-Pi orchestration tests.
- Create `apps/daemon/test/workflow-designer.test.ts`: draft isolation and save tests.

### Browser UI

- Modify `apps/web/tsconfig.json`: include TSX and use `react-jsx`.
- Modify `apps/web/index.html`: point at `src/main.tsx` and use the approved graphite theme color.
- Replace `apps/web/src/main.ts` with `apps/web/src/main.tsx`.
- Replace `apps/web/src/api.ts`: consume shared schemas and expose every Product API mutation.
- Replace `apps/web/src/app.ts` with `apps/web/src/app.tsx`: application shell and two-second polling.
- Create `apps/web/src/factory-board.tsx`: attention-first cross-project task board.
- Create `apps/web/src/task-inspector.tsx`: workflow rail, active-step summary, controls, conversation, and delivery tabs.
- Create `apps/web/src/workflow-editor.tsx`: linear editor, import/export, and AI draft drawer.
- Replace `apps/web/src/styles.css`: approved v11 visual system adapted to the lightweight product model.
- Replace `apps/web/test/api.test.ts`: HTTP decoding and mutation tests.
- Create `apps/web/test/views.test.ts`: server-rendered accessibility and state-label tests.
- Modify `apps/web/package.json`: consume the shared Product contract directly.

### Acceptance

- Create `tooling/product/alpha-fixture-pi.ts`: deterministic three-session RPC fixture for local E2E.
- Create `tooling/product/verify-alpha.ts`: starts the real Daemon against temporary Git/SQLite/session roots and verifies the browser-facing golden path.
- Modify `package.json`: add `alpha:verify` and `alpha:dev` scripts.
- Modify `apps/web/README.md`: exact local launch, state directory, Pi executable, recovery, and Alpha limitations.

---

### Task 1: Define the lightweight Product contract

**Files:**
- Create: `packages/shared/src/product.ts`
- Modify: `packages/shared/src/index.ts`
- Test: `packages/shared/test/product.test.ts`

**Interfaces:**
- Produces: `FactoryDocumentSchema`, `FactorySnapshotSchema`, `ProjectRecordSchema`, `WorkflowSchema`, `WorkflowStepSchema`, `TaskRecordSchema`, `StepRunSchema`, `ProgressReportSchema`, `SessionMessageSchema`, `DeliverySummarySchema`, request schemas, `calculateTaskProgress(task)`.
- Consumes: existing `EntityIdSchema` and `InstantSchema` from `packages/shared/src/index.ts`.

- [ ] **Step 1: Write the failing product-contract tests**

Create tests that parse a two-step project workflow, reject zero weights and duplicate step IDs, preserve a task's embedded workflow snapshot, reject a progress percentage above 100, and calculate weighted progress as `63` (62.5 rounded) for one completed weight-40 step plus a 25%-complete weight-40 step in an 80-weight workflow.

```ts
import { describe, expect, it } from "vitest";
import { FactoryDocumentSchema, WorkflowSchema, calculateTaskProgress } from "../src/product.js";

describe("lightweight Product contract", () => {
  it("decodes a project workflow and calculates weighted task progress", () => {
    const workflow = WorkflowSchema.parse(workflowFixture());
    expect(workflow.steps).toHaveLength(2);
    expect(calculateTaskProgress(taskFixture(workflow, ["completed", "running"], [100, 25]))).toBe(63);
  });

  it("rejects invalid workflow weights and duplicate steps", () => {
    const value = workflowFixture();
    value.steps[1] = { ...value.steps[0], weight: 0 };
    expect(() => WorkflowSchema.parse(value)).toThrow();
  });

  it("starts with an empty, versioned factory document", () => {
    expect(FactoryDocumentSchema.parse({ formatVersion: 1, projects: [], workflows: [], tasks: [], drafts: [] }))
      .toMatchObject({ formatVersion: 1 });
  });
});
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `pnpm exec vitest run packages/shared/test/product.test.ts`

Expected: FAIL because `../src/product.js` does not exist.

- [ ] **Step 3: Implement the schemas and progress function**

Use these exact discriminants and limits:

```ts
export const ThinkingLevelSchema = z.enum(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);
export const ModelSelectionSchema = z.union([z.literal("inherit"), z.string().regex(/^[a-z0-9-]+\/.+/u)]);
export type ThinkingLevel = z.infer<typeof ThinkingLevelSchema>;
export type ModelSelection = z.infer<typeof ModelSelectionSchema>;
export const WorkflowStepSchema = z.object({
  id: EntityIdSchema,
  name: z.string().trim().min(1).max(80),
  purpose: z.string().trim().min(1).max(500),
  profileCommand: z.string().regex(/^\/[a-z0-9:_-]+$/u).nullable(),
  model: ModelSelectionSchema,
  thinking: ThinkingLevelSchema,
  prompt: z.string().trim().min(1).max(50_000),
  weight: z.number().int().min(1).max(100),
  requiresApproval: z.boolean(),
  handoffStepIds: z.array(EntityIdSchema),
}).strict();
export const StepStatusSchema = z.enum(["pending", "running", "awaiting_user", "completed", "skipped", "blocked", "interrupted", "failed", "cancelled"]);
export const TaskStatusSchema = z.enum(["draft", "running", "awaiting_user", "interrupted", "delivery_ready", "merged", "failed", "cancelled"]);
export function calculateTaskProgress(task: TaskRecord): number {
  const total = task.workflowSnapshot.steps.reduce((sum, step) => sum + step.weight, 0);
  const earned = task.workflowSnapshot.steps.reduce((sum, step) => {
    const run = task.stepRuns
      .filter((candidate) => candidate.stepId === step.id)
      .sort((left, right) => right.attempt - left.attempt)[0];
    if (run?.status === "completed" || run?.status === "skipped") return sum + step.weight;
    return sum + step.weight * ((run?.progress?.percent ?? 0) / 100);
  }, 0);
  return Math.round((earned / total) * 100);
}
```

`WorkflowSchema.superRefine` must reject duplicate step IDs, unknown/future handoff IDs, and handoff references to the same or a later linear step. `FactoryDocumentSchema` must be strict and use `formatVersion: 1`.

- [ ] **Step 4: Export the contract and run package gates**

Add `export * from "./product.js";` to `packages/shared/src/index.ts`.

Run: `pnpm exec vitest run packages/shared/test/product.test.ts && pnpm typecheck`

Expected: PASS, with all product-contract tests green and no TypeScript errors.

- [ ] **Step 5: Commit**

```bash
git add packages/shared/src/product.ts packages/shared/src/index.ts packages/shared/test/product.test.ts
git commit -m "feat(shared): define alpha product contract"
```

### Task 2: Persist one versioned factory document

**Files:**
- Modify: `packages/persistence/src/migrations.ts`
- Create: `packages/persistence/src/factory-state.ts`
- Modify: `packages/persistence/src/index.ts`
- Test: `packages/persistence/test/factory-state.test.ts`

**Interfaces:**
- Consumes: `FactoryDocumentSchema`, `type FactoryDocument` from Task 1.
- Produces: `FactoryStateStore.load(): FactoryStateRecord`, `FactoryStateStore.replace(expectedRevision, next): FactoryStateRecord`, `FactoryStateStore.update(mutator): FactoryStateRecord`, `close()`.

- [ ] **Step 1: Write restart and stale-revision tests**

The test must open a temporary SQLite file, update it with one decoded Project record, close it, reopen it, and prove the project remains. It must then call `replace(0, ...)` after revision 1 exists and expect `StaleFactoryRevisionError` without changing persisted state.

- [ ] **Step 2: Run the test to verify it fails**

Run: `pnpm exec vitest run packages/persistence/test/factory-state.test.ts`

Expected: FAIL because `FactoryStateStore` is not exported.

- [ ] **Step 3: Add migration 2**

Append this migration without changing migration 1:

```ts
{
  version: 2,
  sql: `
    CREATE TABLE factory_state (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      revision INTEGER NOT NULL,
      document_json TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
  `,
}
```

- [ ] **Step 4: Implement `FactoryStateStore`**

Open `DatabaseSync` with WAL, foreign keys, `synchronous = FULL`, and a 5-second busy timeout, then call the existing `migrate`. `load()` returns `{ revision: 0, document: emptyFactoryDocument() }` when the row is absent. `replace` runs `BEGIN IMMEDIATE`, checks the exact revision, inserts or updates row 1 with `FactoryDocumentSchema.parse(next)`, and rolls back on every exception. `update(mutator)` loads inside that same transaction and writes exactly one incremented revision.

```ts
export interface FactoryStateRecord { readonly revision: number; readonly document: FactoryDocument }
export class StaleFactoryRevisionError extends Error {}
export class FactoryStateStore {
  public load(): FactoryStateRecord;
  public replace(expectedRevision: number, next: unknown): FactoryStateRecord;
  public update(mutator: (current: FactoryDocument) => FactoryDocument): FactoryStateRecord;
  public close(): void;
}
```

- [ ] **Step 5: Export and verify persistence**

Run: `pnpm exec vitest run packages/persistence/test/factory-state.test.ts packages/persistence/test/store.test.ts && pnpm typecheck`

Expected: PASS; migration 1 behavior remains green and the reopened factory document has revision 1.

- [ ] **Step 6: Commit**

```bash
git add packages/persistence/src/migrations.ts packages/persistence/src/factory-state.ts packages/persistence/src/index.ts packages/persistence/test/factory-state.test.ts
git commit -m "feat(persistence): persist alpha factory state"
```

### Task 3: Add project-owned workflow management

**Files:**
- Create: `apps/daemon/src/workflow-service.ts`
- Test: `apps/daemon/test/workflow-service.test.ts`
- Modify: `apps/daemon/package.json`

**Interfaces:**
- Consumes: `FactoryStateStore`, `scanProject`, and Task 1 schemas.
- Produces: `WorkflowService.addProject(path)`, `saveWorkflow(input)`, `cloneGlobalWorkflow(workflowId, projectId)`, `exportWorkflow(workflowId)`, `importWorkflow(projectId, json)`.

- [ ] **Step 1: Write failing service tests**

Cover: adding the same canonical repository twice is idempotent; a project workflow increments from version 1 to 2 on edit; cloning a global workflow creates a project-owned ID; imported JSON ignores its original project ID and receives the selected project ID; exported JSON contains `formatVersion`, workflow metadata, and steps only.

- [ ] **Step 2: Run the tests to verify they fail**

Run: `pnpm exec vitest run apps/daemon/test/workflow-service.test.ts`

Expected: FAIL because `WorkflowService` does not exist.

- [ ] **Step 3: Implement the global starter and CRUD**

Use one starter named `通用 AI 开发流程` with five ordered steps: `需求对齐`, `计划设计`, `测试设计`, `代码编写`, `验收`. Each starts with model `inherit`, thinking `medium`, equal weight 20, no profile command, and concise prompts that tell Pi to follow the repository's `AGENTS.md`. Only `需求对齐`, `计划设计`, and `验收` require approval in the starter. Seed it only when `document.workflows` is empty.

Every write must execute through one synchronous `FactoryStateStore.update`. Editing increments the workflow version and replaces the project's current workflow entry; active tasks are unaffected because they contain embedded snapshots.

- [ ] **Step 4: Add direct workspace dependencies and verify**

Add `@sssf/shared`, `@sssf/pi-runtime`, and `@sssf/workspace` to `apps/daemon/package.json` using `workspace:*`; run `pnpm install --lockfile-only` only if pnpm reports the lockfile needs updating.

Run: `pnpm exec vitest run apps/daemon/test/workflow-service.test.ts packages/project-profile/test/scanner.test.ts && pnpm typecheck`

Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add apps/daemon/package.json pnpm-lock.yaml apps/daemon/src/workflow-service.ts apps/daemon/test/workflow-service.test.ts
git commit -m "feat(daemon): manage project workflows"
```

### Task 4: Wrap the public Pi RPC protocol

**Files:**
- Create: `packages/pi-runtime/src/rpc-process.ts`
- Create: `packages/pi-runtime/src/product-session.ts`
- Modify: `packages/pi-runtime/src/index.ts`
- Create: `packages/pi-runtime/test/rpc-fixture.ts`
- Create: `packages/pi-runtime/test/rpc-process.test.ts`

**Interfaces:**
- Produces: `PiRpcProcess`, `PiProductSession`, `PiCapabilities`, `PiSessionLaunch`, `PiSessionEvent`.
- Consumes: Pi's documented JSONL commands `prompt`, `steer`, `abort`, `get_state`, `get_messages`, `get_commands`, `get_available_models`, `get_available_thinking_levels`, and events including `message_end` and `agent_settled`.

- [ ] **Step 1: Write a deterministic fake Pi RPC executable**

The fixture must read LF-delimited JSON from stdin, return correlated `response` objects, emit `agent_start`, one assistant `message_end`, and `agent_settled` after `prompt`, echo steering messages, and expose one `/skill:planner` command and two configured models. It must deliberately include a JSON string containing Unicode U+2028 so the test proves the client does not use `readline`.

- [ ] **Step 2: Write failing adapter tests**

Assert exact launch arguments: `--mode rpc`, `--session-id`, `--session-dir`, `--name`, `--thinking`, `--approve`, and `--model` only when model is not `inherit`. Assert `prompt`, `steer`, `abort`, capability discovery, event subscription, `getMessages`, and clean stop.

- [ ] **Step 3: Run the tests to verify they fail**

Run: `pnpm exec vitest run packages/pi-runtime/test/rpc-process.test.ts`

Expected: FAIL because `PiRpcProcess` does not exist.

- [ ] **Step 4: Implement strict JSONL framing and request correlation**

Use `spawn(executable, args, { cwd, env: process.env, shell: false, stdio: ["pipe", "pipe", "pipe"] })`. Add `--tools` with a comma-joined value only when `tools` is supplied. Buffer stdout bytes, split only on byte `0x0a`, strip one trailing `\r`, parse each complete record from `unknown`, resolve `response.id` promises, and forward non-response records to listeners. Reject all pending requests if the child exits.

```ts
export interface PiSessionLaunch {
  readonly executable: string;
  readonly cwd: string;
  readonly sessionDir: string;
  readonly sessionId: string;
  readonly name: string;
  readonly model: ModelSelection;
  readonly thinking: ThinkingLevel;
  readonly tools?: readonly string[];
}
export class PiRpcProcess {
  public start(): Promise<void>;
  public prompt(message: string): Promise<void>;
  public steer(message: string): Promise<void>;
  public abort(): Promise<void>;
  public getMessages(): Promise<readonly unknown[]>;
  public getLastAssistantText(): Promise<string | null>;
  public discoverCapabilities(): Promise<PiCapabilities>;
  public onEvent(listener: (event: PiSessionEvent) => void): () => void;
  public waitForSettled(timeoutMs: number): Promise<void>;
  public stop(): Promise<void>;
}
```

- [ ] **Step 5: Implement `PiProductSession`**

Wrap `PiRpcProcess` with `run(prompt)`, `continue(message)`, `pause()` and `messages()`. If a workflow step has `profileCommand`, prefix the first prompt with that exact slash command followed by a blank line; do not reinterpret the user's Pi configuration.

- [ ] **Step 6: Verify and commit**

Run: `pnpm exec vitest run packages/pi-runtime/test/rpc-process.test.ts packages/pi-runtime/test/lifecycle.test.ts && pnpm typecheck`

Expected: PASS.

```bash
git add packages/pi-runtime/src/rpc-process.ts packages/pi-runtime/src/product-session.ts packages/pi-runtime/src/index.ts packages/pi-runtime/test/rpc-fixture.ts packages/pi-runtime/test/rpc-process.test.ts
git commit -m "feat(pi-runtime): add product RPC sessions"
```

### Task 5: Complete the one-task/one-worktree lifecycle

**Files:**
- Modify: `packages/workspace/src/single-worktree.ts`
- Modify: `packages/workspace/test/single-worktree.test.ts`

**Interfaces:**
- Produces: `resolveBranchOid(targetBranch)`, `create(input)`, `inspect(workspace)`, `mergeToTarget(workspace, targetBranch)`.
- Consumes: existing controlled Git helper and `ManagedWorktree`.

- [ ] **Step 1: Add failing lifecycle tests**

Test that `resolveBranchOid("main")` returns the current OID; a duplicate branch/path is rejected without changing either; `mergeToTarget` succeeds only when the repository checkout is clean and currently on the exact target branch; a real merge conflict throws while preserving the task worktree and both branches.

- [ ] **Step 2: Run the tests to verify they fail**

Run: `pnpm exec vitest run packages/workspace/test/single-worktree.test.ts`

Expected: FAIL because the new methods are missing.

- [ ] **Step 3: Implement the minimum Git operations**

`inspect` returns `{ exists, clean, headOid }`. `mergeToTarget` first verifies `git status --porcelain` is empty and `git branch --show-current` equals the requested target, then runs `git merge --no-ff --no-edit <taskBranch>`. Never checkout, reset, stash, delete a worktree, or resolve a conflict automatically.

- [ ] **Step 4: Verify and commit**

Run: `pnpm exec vitest run packages/workspace/test/single-worktree.test.ts && pnpm typecheck`

Expected: PASS.

```bash
git add packages/workspace/src/single-worktree.ts packages/workspace/test/single-worktree.test.ts
git commit -m "feat(workspace): manage alpha task worktrees"
```

### Task 6: Define progress markers and deterministic handoff prompts

**Files:**
- Create: `apps/daemon/src/progress-protocol.ts`
- Create: `apps/daemon/src/prompt-builder.ts`
- Create: `apps/daemon/test/progress-protocol.test.ts`
- Create: `apps/daemon/test/prompt-builder.test.ts`

**Interfaces:**
- Produces: `PROGRESS_APPENDIX`, `extractProgressReports(text)`, `extractStepResult(text)`, `buildStepPrompt(input)`.
- Consumes: Task 1 progress/result schemas.

- [ ] **Step 1: Write failing parsing and prompt tests**

Test multiple `SSSF_PROGRESS` fenced JSON blocks, malformed blocks ignored without losing earlier valid reports, one `SSSF_RESULT` block, and a handoff prompt that includes only the explicitly selected earlier steps—not the full conversation or unrelated summaries.

- [ ] **Step 2: Run the tests to verify they fail**

Run: `pnpm exec vitest run apps/daemon/test/progress-protocol.test.ts apps/daemon/test/prompt-builder.test.ts`

Expected: FAIL because both modules are absent.

- [ ] **Step 3: Implement exact markers and fallback behavior**

Use fenced blocks named `SSSF_PROGRESS` and `SSSF_RESULT`. The appendix instructs Pi to emit progress after meaningful milestones and one final result containing `summary`, `artifacts`, `reportedValidation`, `risks`, and `nextActions`. Parsing starts from `unknown`, validates with Zod, and returns valid blocks only. If no final block exists, the caller may use the last assistant text as `summary` with empty arrays; it must label the result as `structured: false`.

- [ ] **Step 4: Implement deterministic handoff order**

`buildStepPrompt` must order sections as: task goal, project/worktree facts, current step purpose, user-authored step prompt, selected prior results in workflow order, and the progress appendix. Paths are plain data, not shell commands. Do not include session transcripts.

- [ ] **Step 5: Verify and commit**

Run: `pnpm exec vitest run apps/daemon/test/progress-protocol.test.ts apps/daemon/test/prompt-builder.test.ts && pnpm typecheck`

Expected: PASS.

```bash
git add apps/daemon/src/progress-protocol.ts apps/daemon/src/prompt-builder.ts apps/daemon/test/progress-protocol.test.ts apps/daemon/test/prompt-builder.test.ts
git commit -m "feat(daemon): define task progress handoff"
```

### Task 7: Implement the stateful linear task runner

**Files:**
- Create: `apps/daemon/src/task-runner.ts`
- Create: `apps/daemon/test/task-runner.test.ts`

**Interfaces:**
- Consumes: `FactoryStateStore`, `PiProductSession`, `SingleWorktreeManager`, `buildStepPrompt`, progress/result parsing.
- Produces: `TaskRunner.createAndStart(input)`, `approve(taskId)`, `appendInstruction(taskId, message)`, `pause(taskId)`, `resume(taskId)`, `skip(taskId)`, `retry(taskId, resetSession)`, `returnTo(taskId, stepId)`, `cancel(taskId)`, `messages(taskId, stepRunId)`, `recoverInterrupted()`.

- [ ] **Step 1: Write a fake-session runner test**

Use three workflow steps and three fake Pi sessions. Prove: a task creates one worktree; each step receives a distinct session ID; step 2 receives step 1's selected summary; an approval step pauses before step 2; approval resumes automatically; weighted progress reaches 100; final status is `delivery_ready`; every mutation survives reopening `FactoryStateStore`.

- [ ] **Step 2: Add control and recovery tests**

Cover steering an active session, pause-at-boundary, skip, retry reusing the same session by default, reset creating a new attempt/session, return-to invalidating later step runs without changing Git files, cancel, and startup conversion of stale `running` runs to `interrupted`.

- [ ] **Step 3: Run tests to verify they fail**

Run: `pnpm exec vitest run apps/daemon/test/task-runner.test.ts`

Expected: FAIL because `TaskRunner` does not exist.

- [ ] **Step 4: Implement the registry and task state machine**

Keep live processes only in `Map<stepRunId, PiProductSession>`. Persist all authoritative state before and after each awaited external operation. A completed step either sets `awaiting_user`, starts the next pending step, or creates `DeliverySummarySchema` and sets `delivery_ready`. `pause` sets `pauseRequested` and allows the current Pi turn to settle; `resume` continues the same session ID. A process error sets the step and task to `interrupted` and preserves the worktree.

Do not add leases, background queues, or a generic workflow engine. A private per-task promise chain is sufficient to serialize actions for one task while allowing different tasks to run concurrently.

- [ ] **Step 5: Normalize and persist conversation events**

On Pi `message_end`, decode user/assistant text into `SessionMessageSchema`, append it once using the Pi message ID when available, parse progress blocks, and update the Step Run. Persist tool event titles and statuses in the operation timeline, but keep raw tool payloads in the Pi session file rather than the factory JSON document.

- [ ] **Step 6: Verify and commit**

Run: `pnpm exec vitest run apps/daemon/test/task-runner.test.ts && pnpm typecheck`

Expected: PASS.

```bash
git add apps/daemon/src/task-runner.ts apps/daemon/test/task-runner.test.ts
git commit -m "feat(daemon): orchestrate linear Pi tasks"
```

### Task 8: Add AI-assisted workflow drafts

**Files:**
- Create: `apps/daemon/src/workflow-designer.ts`
- Create: `apps/daemon/test/workflow-designer.test.ts`

**Interfaces:**
- Consumes: Pi RPC sessions, Product workflow schemas, Project records, `FactoryStateStore`.
- Produces: `startDraft(projectId, request)`, `continueDraft(draftId, message)`, `saveDraft(draftId, name)`, `discardDraft(draftId)`.

- [ ] **Step 1: Write failing draft tests**

Prove the designer runs in the project directory with read-only tools `read,grep,find,ls`, receives the project path and instruction to inspect `AGENTS.md`, persists the conversation, parses one `SSSF_WORKFLOW` fenced block, does not change the formal workflow list before save, and saves a new project workflow version only after explicit `saveDraft`.

- [ ] **Step 2: Run tests to verify they fail**

Run: `pnpm exec vitest run apps/daemon/test/workflow-designer.test.ts`

Expected: FAIL because `WorkflowDesigner` does not exist.

- [ ] **Step 3: Implement the draft protocol**

Append one instruction requiring a final `SSSF_WORKFLOW` fenced JSON object shaped as `{ name, description, steps }`. Strip generated IDs, assign fresh UUIDs in linear order, and validate every model/thinking/profile/prompt/weight field through `WorkflowStepSchema`. Invalid output keeps the draft conversation but sets `proposalError`; it never mutates a formal workflow.

- [ ] **Step 4: Verify and commit**

Run: `pnpm exec vitest run apps/daemon/test/workflow-designer.test.ts && pnpm typecheck`

Expected: PASS.

```bash
git add apps/daemon/src/workflow-designer.ts apps/daemon/test/workflow-designer.test.ts
git commit -m "feat(daemon): design workflows with Pi"
```

### Task 9: Replace the prototype HTTP server with the real Product API

**Files:**
- Rewrite: `apps/daemon/src/product-server.ts`
- Modify: `apps/daemon/src/product-server-main.ts`
- Modify: `apps/daemon/src/index.ts`
- Replace: `apps/daemon/test/product-server.test.ts`

**Interfaces:**
- Consumes: Tasks 2–8 services.
- Produces these loopback endpoints:
  - `GET /api/factory`
  - `POST /api/projects`
  - `GET /api/projects/:id/pi-capabilities`
  - `POST /api/workflows`, `PUT /api/workflows/:id`, `POST /api/workflows/import`, `GET /api/workflows/:id/export`
  - `POST /api/workflow-drafts`, `POST /api/workflow-drafts/:id/messages`, `POST /api/workflow-drafts/:id/save`, `DELETE /api/workflow-drafts/:id`
  - `POST /api/tasks`
  - `POST /api/tasks/:id/actions`
  - `GET /api/tasks/:id/steps/:stepRunId/messages`
  - `POST /api/tasks/:id/merge`

- [ ] **Step 1: Replace the server test with a persistent API test**

Use a real temporary Git repository, SQLite path, session root, and worktree root plus fake Pi sessions. Exercise project add, workflow save/export/import, task start, approval, polling, conversation read, delivery-ready, server close/reopen, and explicit merge. Assert an Origin other than the configured Web origin receives 403 and malformed bodies receive 400.

- [ ] **Step 2: Run the test to verify it fails against the prototype API**

Run: `pnpm exec vitest run apps/daemon/test/product-server.test.ts`

Expected: FAIL because the prototype contract still exposes execution contracts instead of workflows and actions.

- [ ] **Step 3: Implement decoded routes and error mapping**

Each mutation request must use a Task 1 request schema. Return `FactorySnapshotSchema` after mutations except export and messages, which return their dedicated schemas. Map missing records to 404, Zod/JSON errors to 400, merge conflicts to 409, and unexpected errors to 500 without returning stack traces. Retain the existing 64 KiB request limit and loopback-only binding.

- [ ] **Step 4: Configure state roots and startup recovery**

Add environment variables with local defaults:

```text
SSSF_DAEMON_DB=tmp/product/alpha/factory.sqlite
SSSF_DATA_DIR=tmp/product/alpha
SSSF_WORKTREE_ROOT=tmp/product/alpha/worktrees
SSSF_PI_PATH=pi
SSSF_DAEMON_PORT=4777
```

Resolve every configured path once, create owned directories, instantiate the services, call `recoverInterrupted()` before listening, and gracefully stop live Pi processes before closing SQLite on SIGINT/SIGTERM.

- [ ] **Step 5: Verify and commit**

Run: `pnpm exec vitest run apps/daemon/test && pnpm typecheck`

Expected: PASS.

```bash
git add apps/daemon/src/product-server.ts apps/daemon/src/product-server-main.ts apps/daemon/src/index.ts apps/daemon/test/product-server.test.ts
git commit -m "feat(daemon): expose stateful alpha API"
```

### Task 10: Build the approved browser control center

**Files:**
- Modify: `apps/web/tsconfig.json`
- Modify: `apps/web/package.json`
- Modify: `apps/web/index.html`
- Delete: `apps/web/src/main.ts`, `apps/web/src/app.ts`
- Create: `apps/web/src/main.tsx`, `apps/web/src/app.tsx`, `apps/web/src/factory-board.tsx`, `apps/web/src/task-inspector.tsx`, `apps/web/src/workflow-editor.tsx`
- Replace: `apps/web/src/api.ts`, `apps/web/src/styles.css`
- Replace: `apps/web/test/api.test.ts`
- Create: `apps/web/test/views.test.ts`

**Interfaces:**
- Consumes: Product API from Task 9 and shared schemas from Task 1.
- Produces: attention-first factory board, project workflow editor, task inspector, conversation controls, and delivery merge UI.

- [ ] **Step 1: Write failing HTTP-client tests**

Test every endpoint method, strict malformed-response rejection, unavailable-Daemon errors, and correct action bodies for approve, append, pause, resume, skip, retry, reset, return, cancel, and merge.

- [ ] **Step 2: Write failing server-rendered view tests**

Use `renderToStaticMarkup` with decoded fixture data. Assert accessible labels and exact Chinese terms: `需要我处理`, `运行中`, `待交付`, current step percent, Profile/model/thinking, `展开完整会话`, `让 AI 帮我设计工作流`, and `合并到目标分支`. Assert the view does not render `执行合同`, `证据门禁`, or `自动合并`.

- [ ] **Step 3: Run the tests to verify they fail**

Run: `pnpm exec vitest run apps/web/test`

Expected: FAIL against the old prototype UI.

- [ ] **Step 4: Move the Web app to strict TSX without new dependencies**

Set `"jsx": "react-jsx"`, include `src/**/*.tsx` and `test/**/*.tsx`, update `index.html` to `/src/main.tsx`, and add only `@sssf/shared: workspace:*` to the Web package. Run `pnpm install --lockfile-only` if pnpm reports a lockfile change. Retain React/Vite already installed. Do not add React Router, a component library, a drag-and-drop library, or a client state package.

- [ ] **Step 5: Implement polling and the three-column shell**

`App` loads immediately and polls `GET /api/factory` every 2000 ms while mounted. Mutations await their response and replace the snapshot. Keep selected project/task/view locally. The left rail contains global attention views and project/workflow entry points; the middle board groups tasks by attention, running, and recent completion; the right inspector owns detail tabs.

- [ ] **Step 6: Implement task inspection and controls**

Render the linear workflow rail, hybrid progress, current-step summary, model/thinking/profile, worktree, and status. The conversation tab fetches messages only when opened. Controls call one action method and use the same Chinese verb before and after completion. Delivery renders the standardized summary and keeps merge as the sole high-emphasis action.

- [ ] **Step 7: Implement the workflow editor**

Use native buttons to move steps up/down; edit fields in a right-side form; derive handoff choices only from earlier steps; validate locally with shared schemas; support browser file import and JSON download export. The AI drawer displays the draft conversation and proposal side by side, and requires `保存为项目工作流` before the proposal becomes formal.

- [ ] **Step 8: Port the approved visual language**

Use the v11 graphite app bar, 201px project rail, dense task rows, 378px inspector, cobalt primary action, orange attention, green healthy states, Songti display headings, monospaced operational labels, and light/dark themes. Replace its contract/evidence/explain-change content with workflow/session/delivery content. Preserve visible focus, semantic buttons/labels, responsive collapse below 800px, and `prefers-reduced-motion`.

- [ ] **Step 9: Verify and commit**

Run: `pnpm exec vitest run apps/web/test && pnpm --filter @sssf/web build && pnpm typecheck`

Expected: PASS.

```bash
git add apps/web pnpm-lock.yaml
git commit -m "feat(web): build alpha workflow control center"
```

### Task 11: Add deterministic Alpha verification and operator docs

**Files:**
- Create: `tooling/product/alpha-fixture-pi.ts`
- Create: `tooling/product/verify-alpha.ts`
- Modify: `package.json`
- Modify: `apps/web/README.md`

**Interfaces:**
- Consumes: full browser-facing API and Daemon composition.
- Produces: `pnpm alpha:verify` and `pnpm alpha:dev`.

- [ ] **Step 1: Write the fake three-session Pi program**

The fixture behaves as Pi RPC and derives deterministic progress/result messages from its `--session-id`. Session 1 emits 100% plus a plan artifact, session 2 confirms it received that artifact and emits 100%, and session 3 emits a delivery summary. It must persist the received prompts to the supplied session root so verification can prove handoff without model calls.

- [ ] **Step 2: Write the golden-path verifier**

The script creates a temporary Git repository and target branch, starts the composed Product server with the fixture Pi executable, calls the same HTTP routes as the browser, and verifies: one task worktree, three distinct sessions, automatic handoff, approval pause, 100% weighted progress, persisted restart state, delivery summary, explicit merge, and no terminal interaction required.

- [ ] **Step 3: Add scripts**

```json
{
  "alpha:verify": "tsx tooling/product/verify-alpha.ts",
  "alpha:dev": "pnpm --parallel --filter @sssf/daemon --filter @sssf/web run dev"
}
```

Add a `dev` alias to the Daemon package if `alpha:dev` requires it.

- [ ] **Step 4: Document real local operation**

Document `SSSF_PI_PATH`, database/session/worktree locations, `pnpm alpha:dev`, adding a repository, importing/editing a workflow, model/thinking selection, recovery semantics, explicit merge, and the exact Alpha exclusions. Clearly label progress and validation as Agent-reported.

- [ ] **Step 5: Run the deterministic acceptance path**

Run: `pnpm alpha:verify`

Expected: exit 0 with one concise summary showing 1 project, 1 task, 1 worktree, 3 sessions, 100% progress, restart recovered, delivery ready, and merge completed.

- [ ] **Step 6: Run product and build gates**

Run: `pnpm exec vitest run apps packages && pnpm typecheck && pnpm lint && pnpm lint:imports && pnpm build && git diff --check`

Expected: all commands exit 0. Then run `pnpm check`; if the known Stage 0 baseline failures remain, do not claim repository-wide completion—execute the separately approved baseline-repair work before final Alpha acceptance.

- [ ] **Step 7: Commit**

```bash
git add tooling/product package.json apps/daemon/package.json apps/web/README.md
git commit -m "test: verify alpha integration end to end"
```

## Final Manual Acceptance

- [ ] Start the real Daemon with the user's actual Pi executable and normal Pi configuration.
- [ ] Open the browser without `?live=1`; Alpha must never silently substitute mock state.
- [ ] Add a disposable real Git project containing an `AGENTS.md`.
- [ ] Create or import a five-step project workflow, select model/thinking for every step, and save it.
- [ ] Start a task and confirm separate Pi session IDs, one task worktree, automatic handoff, progress updates, approval pause, and full conversation viewing.
- [ ] Restart the Daemon during a paused task and resume the original session ID.
- [ ] Reach `待交付`, inspect the summary without opening code, and explicitly merge or leave the branch unmerged.
- [ ] Confirm no SSSF config was written into the managed repository and no provider credential was stored in the Alpha database/export.
