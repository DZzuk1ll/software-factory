# P3 Concurrent Git Integration and Recovery Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 证明两个并行工作流在各自物理 worktree 中同时提交、发生失败并恢复时，不会共享 Git index、不丢失提交、不覆盖其他 ref，也不会让任务投影与仓库事实永久分叉。

**Architecture:** 每个工作流拥有独立 worktree 和 task ref；集成动作不在长期共享工作树发生，而是在一次性 integration worktree 中准备新提交。发布使用 Git `update-ref <target> <new> <expected-old>` 的 compare-and-swap。SQLite 只保存事件和可重建投影；单调递增 fencing token 阻止过期 Worker 写入。若进程在 Git ref 更新后、数据库确认前崩溃，恢复器通过 old/new/current 三方比较确定成功、可重试或冲突，绝不猜测。

**Tech Stack:** TypeScript 5.9.3、Node.js 24/26、Zod 4.4.3、Vitest 4.1.10、SQLite、Git CLI。

## Global Constraints

- 依赖 [Stage 0 TypeScript 安全基础计划](./2026-08-06-stage-0-typescript-safety-foundation.md)，不得依赖 P1、P2 或 P4。
- 每个工作流、发布尝试和故障场景使用独立临时根目录、数据库和进程；测试不得依赖开发者现有 Git 配置。
- 所有 Git 命令通过无 Shell 参数数组执行，并显式传入 `--git-dir`/`--work-tree` 或 `cwd`；禁止隐式使用当前目录仓库。
- 不允许 `git reset --hard`、强制 push、通配 ref 删除或无 expected-old 的目标 ref 更新。
- SQLite 开启 WAL、foreign keys 和 busy timeout；数据库状态不能替代 Git OID 事实。
- 集成 worktree 是短生命周期资源。失败时可以保留诊断 artifact，但不能被后续发布复用。
- 执行本计划前使用 `superpowers:using-git-worktrees` 创建独立工作树，并使用独享 `.pnpm-store` 和临时根目录。
- 设计依据：[ADR-0003](../../adr/0003-concurrent-git-integration-and-recovery.md)。

---

## File Structure

```text
prototypes/p3-concurrent-git/package.json
prototypes/p3-concurrent-git/tsconfig.json
prototypes/p3-concurrent-git/src/schema.ts
prototypes/p3-concurrent-git/src/git.ts
prototypes/p3-concurrent-git/src/fixture.ts
prototypes/p3-concurrent-git/src/state-store.ts
prototypes/p3-concurrent-git/src/lease.ts
prototypes/p3-concurrent-git/src/integration.ts
prototypes/p3-concurrent-git/src/recovery.ts
prototypes/p3-concurrent-git/src/worker-process.ts
prototypes/p3-concurrent-git/src/harness.ts
prototypes/p3-concurrent-git/src/cli.ts
prototypes/p3-concurrent-git/src/state-store.test.ts
prototypes/p3-concurrent-git/src/integration.test.ts
prototypes/p3-concurrent-git/src/recovery.test.ts
prototypes/p3-concurrent-git/src/harness.test.ts
docs/prototypes/evidence/p3.json
```

### Task 1: Create repository facts, schemas and an isolated fixture

**Files:**
- Create: `prototypes/p3-concurrent-git/package.json`
- Create: `prototypes/p3-concurrent-git/tsconfig.json`
- Create: `prototypes/p3-concurrent-git/src/schema.ts`
- Create: `prototypes/p3-concurrent-git/src/git.ts`
- Create: `prototypes/p3-concurrent-git/src/fixture.ts`
- Test: `prototypes/p3-concurrent-git/src/integration.test.ts`

- [ ] **Step 1: Add the independent P3 package**

Use package name `@sssf/prototype-p3-concurrent-git`, ESM, with `test`, `build` and `prototype` scripts. Depend only on `@sssf/prototype-kit`, `zod` and the root-selected SQLite adapter. Inherit `../../tsconfig.base.json` unchanged.

- [ ] **Step 2: Write a failing physical-isolation test**

The fixture test creates a bare origin and these distinct directories:

```text
<root>/worktrees/task-a
<root>/worktrees/task-b
<root>/worktrees/integration-<operationId>
<root>/state/p3.sqlite
```

Assert `git rev-parse --git-path index` returns three different physical paths and that each task worktree is attached to a unique ref. Also assert all Git commands receive an explicit repository context.

Run: `pnpm --filter @sssf/prototype-p3-concurrent-git test -- integration.test.ts`

Expected: FAIL because fixture and Git adapter do not exist.

- [ ] **Step 3: Define the immutable operation schemas**

```ts
export const OidSchema = z.string().regex(/^[0-9a-f]{40,64}$/u);

export const IntegrationOperationSchema = z.object({
  operationId: z.string().uuid(),
  taskId: z.string().min(1),
  targetRef: z.string().startsWith("refs/heads/integration/"),
  expectedOldOid: OidSchema,
  preparedNewOid: OidSchema,
  fencingToken: z.number().int().positive(),
  state: z.enum(["prepared", "publishing", "succeeded", "conflicted", "failed"]),
  createdAt: z.string().datetime(),
  completedAt: z.string().datetime().nullable(),
});

export type RecoveryDecision =
  | { readonly kind: "already-published"; readonly currentOid: string }
  | { readonly kind: "safe-to-retry"; readonly currentOid: string }
  | { readonly kind: "conflict"; readonly currentOid: string };
```

Define `GitRepository` methods `readRef`, `updateRefCas`, `createWorktree`, `removeWorktree`, `commitAll`, `mergeNoCommit`, `fsck` and `worktreeList`. Each returns decoded structured output rather than raw unbounded text.

- [ ] **Step 4: Implement fixture and Git adapter, then commit**

The fixture creates a base commit, task refs `refs/heads/tasks/a` and `refs/heads/tasks/b`, and target `refs/heads/integration/main`. It sets repository-local identity using `git -c user.name=... -c user.email=...`; no global config mutation.

Run: `pnpm --filter @sssf/prototype-p3-concurrent-git test -- integration.test.ts && pnpm check`

Expected: PASS with three distinct index paths and a clean `git fsck --strict`.

Commit: `test(p3): define isolated concurrent Git fixture`

### Task 2: Implement durable projections, leases and fencing

**Files:**
- Create: `prototypes/p3-concurrent-git/src/state-store.ts`
- Create: `prototypes/p3-concurrent-git/src/lease.ts`
- Test: `prototypes/p3-concurrent-git/src/state-store.test.ts`

- [ ] **Step 1: Write failing state-machine tests**

Cover these cases with a real temporary SQLite database:

1. acquiring a task lease returns token `1`, reacquiring after expiry returns `2`;
2. a writer holding token `1` cannot update after token `2` exists;
3. projection updates compare `version` and reject stale expected versions;
4. inserting the same `operationId` and payload is idempotent;
5. reusing an `operationId` with a different prepared OID is rejected;
6. process restart can reconstruct pending operations from durable rows.

Run: `pnpm --filter @sssf/prototype-p3-concurrent-git test -- state-store.test.ts`

Expected: FAIL because the store is absent.

- [ ] **Step 2: Create the schema and transaction API**

Use migrations embedded as typed string constants in `state-store.ts`:

```sql
CREATE TABLE leases (
  resource_id TEXT PRIMARY KEY,
  holder_id TEXT NOT NULL,
  fencing_token INTEGER NOT NULL,
  expires_at TEXT NOT NULL
);
CREATE TABLE integration_operations (
  operation_id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL,
  target_ref TEXT NOT NULL,
  expected_old_oid TEXT NOT NULL,
  prepared_new_oid TEXT NOT NULL,
  fencing_token INTEGER NOT NULL,
  state TEXT NOT NULL,
  result_oid TEXT,
  error_code TEXT,
  created_at TEXT NOT NULL,
  completed_at TEXT
);
CREATE TABLE task_projections (
  task_id TEXT PRIMARY KEY,
  version INTEGER NOT NULL,
  state TEXT NOT NULL,
  head_oid TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
```

Expose transactions `acquireLease`, `renewLease`, `prepareIntegration`, `markPublishing`, `completeIntegration`, `markConflict`, `compareAndUpdateTask` and `listRecoverable`. Every write requires the current fencing token and expected projection version.

- [ ] **Step 3: Add schema decoding at the SQLite boundary**

SQLite rows enter as `unknown` and are parsed with Zod. Enable `journal_mode=WAL`, `foreign_keys=ON`, `synchronous=FULL` and a bounded `busy_timeout`. Reject unknown states; do not coerce malformed OIDs or timestamps.

- [ ] **Step 4: Run tests and commit**

Run: `pnpm --filter @sssf/prototype-p3-concurrent-git test -- state-store.test.ts && pnpm check`

Expected: PASS including stale fencing and restart cases.

Commit: `feat(p3): add fenced integration state store`

### Task 3: Prepare in temporary worktrees and publish with Git CAS

**Files:**
- Create: `prototypes/p3-concurrent-git/src/integration.ts`
- Modify: `prototypes/p3-concurrent-git/src/integration.test.ts`

- [ ] **Step 1: Write failing integration tests**

Test the exact lifecycle:

1. read target OID;
2. create `integration-<operationId>` from that OID;
3. merge the task OID and produce a prepared commit;
4. persist `{expectedOldOid, preparedNewOid, fencingToken}` before publication;
5. change state to `publishing`;
6. run `git update-ref targetRef preparedNewOid expectedOldOid`;
7. confirm success in SQLite;
8. remove the temporary worktree.

Add a competing publisher test where both operations use the same expected old OID. Exactly one CAS succeeds; the other becomes `conflicted`, and neither prepared commit is lost.

Run: `pnpm --filter @sssf/prototype-p3-concurrent-git test -- integration.test.ts`

Expected: FAIL before `IntegrationPublisher` exists.

- [ ] **Step 2: Implement the publisher with an explicit failpoint**

```ts
export interface PublicationFailpoint {
  afterPrepared?(operation: IntegrationOperation): Promise<void>;
  afterRefUpdated?(operation: IntegrationOperation): Promise<void>;
}

export interface IntegrationPublisher {
  prepare(input: PrepareIntegrationInput): Promise<IntegrationOperation>;
  publish(operationId: string, token: number): Promise<PublishResult>;
}
```

The production default failpoint is a no-op; tests inject a failpoint that terminates the publisher process after the ref CAS. The publisher never updates the target with plain `git branch -f` or without expected-old. Publication enters a short `BEGIN IMMEDIATE` coordination transaction, revalidates the current fencing token, executes the no-shell `git update-ref` CAS while the transaction prevents lease generation from advancing, records the publication result, then commits. If the process dies after Git CAS, SQLite rolls back and the recovery table below reconciles the Git fact. This closes the race between “token checked” and “ref changed”.

- [ ] **Step 3: Verify simultaneous publication**

Use two separate Node child processes and a barrier file so both reach `publishing` before either continues. Assert one success, one explicit conflict, target ref equals the winner, both task refs retain their commits, and SQLite projections agree with Git.

- [ ] **Step 4: Run tests and commit**

Run: `pnpm --filter @sssf/prototype-p3-concurrent-git test -- integration.test.ts --reporter=verbose && pnpm check`

Expected: PASS with exactly one CAS winner in every repetition.

Commit: `feat(p3): publish integrations through compare-and-swap`

### Task 4: Recover crashes by reconciling Git facts

**Files:**
- Create: `prototypes/p3-concurrent-git/src/recovery.ts`
- Create: `prototypes/p3-concurrent-git/src/worker-process.ts`
- Test: `prototypes/p3-concurrent-git/src/recovery.test.ts`

- [ ] **Step 1: Write the recovery decision table as failing tests**

For a `publishing` operation, compare current target OID:

| Current ref | Decision | State update |
|---|---|---|
| equals `preparedNewOid` | already published | `succeeded` |
| equals `expectedOldOid` | safe to retry | remain recoverable, reacquire lease/token |
| any other valid OID | conflict | `conflicted` |
| ref missing or unreadable | unknown repository state | stop and surface evidence; no write |

Also test that a recovered operation cannot use its expired token and must obtain a higher fencing token before retrying.

- [ ] **Step 2: Implement reconciliation before cleanup**

`recoverIntegrations()` lists durable operations, reads Git refs, applies only the decision table, updates projections transactionally, then removes stale integration worktrees whose OIDs remain reachable. It must not delete an unreferenced prepared commit until evidence captures it.

- [ ] **Step 3: Kill a real publisher after ref update**

Start `worker-process.ts`, wait for a typed IPC message `ref-updated`, send `SIGKILL`, close and reopen SQLite, then run recovery. Assert target ref is not updated a second time, operation becomes `succeeded`, prepared OID remains reachable and a new publish attempt returns the original result.

- [ ] **Step 4: Run recovery tests twice and commit**

Run: `pnpm build && pnpm --filter @sssf/prototype-p3-concurrent-git test -- recovery.test.ts --reporter=verbose`

Expected twice: PASS with no `.lock` file, stale worktree registration or projection mismatch.

Commit: `test(p3): recover publication crashes from Git facts`

### Task 5: Run the complete concurrent failure matrix

**Files:**
- Create: `prototypes/p3-concurrent-git/src/harness.ts`
- Test: `prototypes/p3-concurrent-git/src/harness.test.ts`

- [ ] **Step 1: Define the matrix in a failing test**

Run fresh fixtures for:

- A succeeds while B fails before commit, then B retries;
- A and B both commit and race publication;
- winner dies after Git CAS and before DB confirmation;
- loser restarts with a stale fencing token;
- merge conflict occurs in the disposable integration worktree;
- supervisor restarts while both operations are recoverable.

For each case assert `git fsck --strict`, `git worktree list --porcelain`, all task refs, target ref, SQLite operations, task projections, index paths and lock files.

- [ ] **Step 2: Implement bounded orchestration and invariant capture**

The harness uses real child processes and typed JSON IPC over stdout. All waits have explicit deadlines. On failure it preserves raw logs and repo snapshots in ignored artifacts, kills owned processes, and removes only paths recorded in its fixture manifest.

- [ ] **Step 3: Run the matrix repeatedly**

Run: `pnpm --filter @sssf/prototype-p3-concurrent-git test -- harness.test.ts --reporter=verbose`

Expected: PASS for ten consecutive iterations without flaky retries. Re-running after an interrupted previous test also passes.

Commit: `test(p3): validate parallel workflow failure matrix`

### Task 6: Produce evidence and resolve ADR-0003

**Files:**
- Create: `prototypes/p3-concurrent-git/src/cli.ts`
- Create: `docs/prototypes/evidence/p3.json`
- Modify: `docs/adr/0003-concurrent-git-integration-and-recovery.md`

- [ ] **Step 1: Implement bounded evidence generation**

Require a clean commit. Record fixture topology, process IDs, initial/final ref OIDs, winning/losing operation states, fencing tokens, crash point, recovery decision, fsck result, worktree/index isolation and artifact hashes. Emit common evidence with `prototype: "p3"`; raw repositories and logs remain ignored under `artifacts/stage0/p3/<runId>/`.

- [ ] **Step 2: Run the delivery gate and prototype**

Run: `pnpm check && pnpm --filter @sssf/prototype-p3-concurrent-git prototype`

Expected: exit `0`; `docs/prototypes/evidence/p3.json` exists and every invariant is `passed`.

- [ ] **Step 3: Accept the ADR from measured behavior**

Change ADR-0003 to `Accepted`. Fix these decisions: per-task physical worktrees, disposable integration worktrees, Git expected-old CAS, monotonic fencing, Git-as-ref-fact and SQLite-as-rebuildable-projection, plus the three-way crash recovery table.

- [ ] **Step 4: Verify and commit**

Run: `pnpm prototypes:verify && pnpm check && git diff --check`

Expected: PASS; evidence commit and policy hashes match.

Commit: `docs(p3): accept concurrent Git recovery semantics with evidence`

## Acceptance Checklist

- [ ] 并行 Worker 使用不同物理 worktree 和 index。
- [ ] 每次目标 ref 发布都携带 expected-old OID，竞争时只有一个成功。
- [ ] 过期 fencing token 无法写入仓库协调状态或任务投影。
- [ ] Git CAS 后崩溃能够被识别为已成功，不会重复发布。
- [ ] 六类故障场景与十轮重复测试均保持 refs、worktrees、SQLite 和 fsck 一致。
- [ ] `pnpm check`、证据验证与 ADR-0003 全部完成。
