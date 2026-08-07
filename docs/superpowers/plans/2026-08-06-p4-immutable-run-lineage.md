# P4 Immutable Run Lineage Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 证明运行中修改合同或配置不会改写旧运行：旧运行继续绑定原版本并可审计；需要采用变更时创建拥有明确父子关系、变更原因、检查点和完整版本链的新运行。

**Architecture:** 配置、执行合同、工作流、自主策略、质量策略和工程记忆都保存为内容寻址的不可变版本。`RunManifest` 在运行创建时固定引用全部版本及源码 OID。运行中编辑只产生新版本；用户选择“应用到后续执行”时，系统创建 child run 和 `RunAmendment`，从已知 checkpoint 延续。事件只引用 manifest ID，不能读取“当前配置”补全历史。创建 child run 使用稳定 idempotency key，因此响应前崩溃后的重试不会生成两个后代。

**Tech Stack:** TypeScript 5.9.3、Node.js 24/26、Zod 4.4.3、Vitest 4.1.10、SQLite、SHA-256 规范化 JSON。

## Global Constraints

- 依赖 [Stage 0 TypeScript 安全基础计划](./2026-08-06-stage-0-typescript-safety-foundation.md)，不得依赖 P1、P2 或 P3。
- 所有版本对象先经 Zod 解码，再规范化 JSON 并哈希；对象 ID 必须可由内容重新计算，禁止随机覆盖同一 ID。
- 已被任何 manifest 引用的版本、manifest、run、amendment 和 event 只允许追加，不允许 update/delete。
- “当前配置”是便捷指针，不是历史事实；运行执行和审计必须从自己的 manifest 读取。
- 工程记忆只允许存储设计已批准的工程接入知识；写入前需要人工确认。P4 只验证其版本绑定，不放宽记忆内容边界。
- 新 child run 不继承旧 Worker 的运行中权限、lease 或未确认副作用；这些必须由新运行重新获得。
- 执行本计划前使用 `superpowers:using-git-worktrees` 创建独立工作树，并使用独享 `.pnpm-store`、SQLite 和临时目录。
- 设计依据：[ADR-0004](../../adr/0004-immutable-run-inputs-and-lineage.md)。

---

## File Structure

```text
prototypes/p4-run-lineage/package.json
prototypes/p4-run-lineage/tsconfig.json
prototypes/p4-run-lineage/src/schema.ts
prototypes/p4-run-lineage/src/content-id.ts
prototypes/p4-run-lineage/src/store.ts
prototypes/p4-run-lineage/src/version-service.ts
prototypes/p4-run-lineage/src/run-service.ts
prototypes/p4-run-lineage/src/audit.ts
prototypes/p4-run-lineage/src/crash-worker.ts
prototypes/p4-run-lineage/src/harness.ts
prototypes/p4-run-lineage/src/cli.ts
prototypes/p4-run-lineage/src/content-id.test.ts
prototypes/p4-run-lineage/src/store.test.ts
prototypes/p4-run-lineage/src/run-service.test.ts
prototypes/p4-run-lineage/src/harness.test.ts
docs/prototypes/evidence/p4.json
```

### Task 1: Define content-addressed versions and run manifests

**Files:**
- Create: `prototypes/p4-run-lineage/package.json`
- Create: `prototypes/p4-run-lineage/tsconfig.json`
- Create: `prototypes/p4-run-lineage/src/schema.ts`
- Create: `prototypes/p4-run-lineage/src/content-id.ts`
- Test: `prototypes/p4-run-lineage/src/content-id.test.ts`

- [ ] **Step 1: Add the independent package**

Use package name `@sssf/prototype-p4-run-lineage`, ESM, scripts `test`, `build`, `prototype`, and dependencies only on `@sssf/prototype-kit`, `zod` and the selected SQLite adapter. Extend `../../tsconfig.base.json` without overrides.

- [ ] **Step 2: Write failing canonicalization tests**

Assert objects with different key insertion order produce the same ID; changed values, array order or version type produce different IDs; unsupported numbers, `undefined`, functions and unknown fields are rejected. Recompute every persisted ID during read.

Run: `pnpm --filter @sssf/prototype-p4-run-lineage test -- content-id.test.ts`

Expected: FAIL because schemas and content ID implementation are absent.

- [ ] **Step 3: Define the single-source schemas**

```ts
export const VersionKindSchema = z.enum([
  "project-config",
  "execution-contract",
  "workflow",
  "autonomy-policy",
  "quality-policy",
  "engineering-memory",
]);

export const VersionRefSchema = z.object({
  kind: VersionKindSchema,
  id: z.string().regex(/^sha256:[0-9a-f]{64}$/u),
});

export const RunManifestBodySchema = z.object({
  projectId: z.string().min(1),
  sourceCommitOid: z.string().regex(/^[0-9a-f]{40,64}$/u),
  projectConfig: VersionRefSchema,
  executionContract: VersionRefSchema,
  workflow: VersionRefSchema,
  autonomyPolicy: VersionRefSchema,
  qualityPolicy: VersionRefSchema,
  engineeringMemory: z.array(VersionRefSchema),
  createdAt: z.string().datetime(),
});

export const RunAmendmentSchema = z.object({
  amendmentId: z.string().regex(/^sha256:[0-9a-f]{64}$/u),
  idempotencyKey: z.string().min(1),
  parentRunId: z.string().uuid(),
  childRunId: z.string().uuid(),
  parentManifestId: z.string().regex(/^sha256:[0-9a-f]{64}$/u),
  childManifestId: z.string().regex(/^sha256:[0-9a-f]{64}$/u),
  checkpointId: z.string().min(1),
  changedRefs: z.array(z.object({ from: VersionRefSchema, to: VersionRefSchema })).min(1),
  reason: z.string().min(1),
  confirmedBy: z.literal("local-user"),
  confirmedAt: z.string().datetime(),
});
```

Add `VersionEnvelope`, `Run`, `RunEvent` and audit result schemas. Every inferred TypeScript type comes from its Zod schema.

- [ ] **Step 4: Implement canonical content IDs and commit**

Reuse `prototype-kit` canonical JSON and SHA-256. Include `{kind, schemaVersion, body}` in the hashed envelope so equal payloads of different domains cannot collide semantically.

Run: `pnpm --filter @sssf/prototype-p4-run-lineage test -- content-id.test.ts && pnpm check`

Expected: PASS; no unsafe assertion or unvalidated JSON boundary.

Commit: `test(p4): define immutable version and manifest schemas`

### Task 2: Enforce append-only storage

**Files:**
- Create: `prototypes/p4-run-lineage/src/store.ts`
- Test: `prototypes/p4-run-lineage/src/store.test.ts`

- [ ] **Step 1: Write failing immutability tests**

With a real SQLite database, prove:

1. inserting identical content twice returns the same version ID;
2. an ID with different content is rejected;
3. SQL update/delete on immutable tables is rejected by triggers;
4. a manifest cannot reference a missing or wrong-kind version;
5. a run cannot change `manifest_id` after insertion;
6. events for a run must use that run's manifest ID;
7. reopening the database and auditing all hashes succeeds.

Run: `pnpm --filter @sssf/prototype-p4-run-lineage test -- store.test.ts`

Expected: FAIL before the store exists.

- [ ] **Step 2: Create append-only tables and triggers**

Use a typed migration containing:

```sql
CREATE TABLE versions (
  version_id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  schema_version INTEGER NOT NULL,
  canonical_body TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE manifests (
  manifest_id TEXT PRIMARY KEY,
  canonical_body TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE runs (
  run_id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  manifest_id TEXT NOT NULL REFERENCES manifests(manifest_id),
  parent_run_id TEXT REFERENCES runs(run_id),
  created_at TEXT NOT NULL
);
CREATE TABLE run_amendments (
  amendment_id TEXT PRIMARY KEY,
  idempotency_key TEXT NOT NULL UNIQUE,
  parent_run_id TEXT NOT NULL REFERENCES runs(run_id),
  child_run_id TEXT NOT NULL UNIQUE REFERENCES runs(run_id),
  canonical_body TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE run_events (
  event_id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(run_id),
  manifest_id TEXT NOT NULL REFERENCES manifests(manifest_id),
  sequence INTEGER NOT NULL,
  canonical_body TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE(run_id, sequence)
);
```

Add `BEFORE UPDATE` and `BEFORE DELETE` triggers that abort for all five tables. Current-version pointers, if needed by the harness, live in a separate mutable table and never participate in audit reconstruction.

- [ ] **Step 3: Decode and verify every database boundary**

`LineageStore` parses SQLite rows from `unknown`, recomputes envelope/manifest/amendment/event IDs, validates reference kind, and rejects manifest mismatches. Transactions expose `appendVersion`, `appendManifest`, `createRun`, `appendEvent`, `createChildRun`, `getRunGraph` and `auditAll`.

- [ ] **Step 4: Run tests and commit**

Run: `pnpm --filter @sssf/prototype-p4-run-lineage test -- store.test.ts && pnpm check`

Expected: PASS including direct SQL mutation rejection and restart audit.

Commit: `feat(p4): add append-only lineage store`

### Task 3: Keep edits separate from active runs

**Files:**
- Create: `prototypes/p4-run-lineage/src/version-service.ts`
- Create: `prototypes/p4-run-lineage/src/run-service.ts`
- Test: `prototypes/p4-run-lineage/src/run-service.test.ts`

- [ ] **Step 1: Write the old-run/new-version failing scenario**

Create version set V1 and run R1. Append events before and after publishing project config V2 and execution contract V2 as current pointers. Assert all R1 events still carry manifest M1 and resolve V1. Merely saving V2 must not create a child run or alter execution inputs.

- [ ] **Step 2: Write the confirmed-amendment scenario**

After a durable checkpoint C1, call:

```ts
export interface CreateChildRunInput {
  readonly idempotencyKey: string;
  readonly parentRunId: string;
  readonly checkpointId: string;
  readonly replacements: readonly VersionRefReplacement[];
  readonly reason: string;
  readonly confirmation: {
    readonly actor: "local-user";
    readonly confirmedAt: string;
  };
}
```

Expect R2 with parent R1, new manifest M2, an amendment referencing M1/M2 and C1, and exactly the requested changed refs. Unchanged refs and source OID remain byte-identical. R1 remains active/auditable according to its own lifecycle; it is not rewritten into R2.

- [ ] **Step 3: Implement explicit version publishing and child creation**

`VersionService.publishDraft()` validates domain content and returns an immutable version without touching runs. `RunService.createChildRun()` verifies the checkpoint belongs to the parent and has no unresolved side effect, builds M2, then atomically inserts manifest, child run and amendment. Memory replacements require a stored human-confirmation record and a valid engineering-memory domain; a generic note must be rejected.

- [ ] **Step 4: Prove idempotency and commit**

Calling with the same idempotency key and equivalent input returns the existing R2; the same key with different input fails. A second independent amendment creates a sibling or descendant only when its explicitly named parent and checkpoint match.

Run: `pnpm --filter @sssf/prototype-p4-run-lineage test -- run-service.test.ts && pnpm check`

Expected: PASS for edit-only, confirmed amendment, memory boundary and idempotency cases.

Commit: `feat(p4): create explicit child runs for live changes`

### Task 4: Recover an ambiguous response without duplicating lineage

**Files:**
- Create: `prototypes/p4-run-lineage/src/crash-worker.ts`
- Create: `prototypes/p4-run-lineage/src/audit.ts`
- Test: `prototypes/p4-run-lineage/src/harness.test.ts`

- [ ] **Step 1: Write a process-crash test**

Start `crash-worker.ts` with an amendment request. After the transaction commits but before it prints the response, the worker emits a typed `committed` IPC record; kill it with `SIGKILL`. Restart the service and retry the same request.

Expected assertions:

- exactly one child run exists;
- exactly one amendment exists for the idempotency key;
- retry returns that child run;
- parent and child manifests audit successfully;
- event sequences for R1 and R2 never mix manifest IDs.

- [ ] **Step 2: Implement full graph auditing**

`auditRunGraph(rootRunId)` traverses parent/child edges, detects cycles, verifies each content hash, verifies every changed ref exists in the respective manifests, verifies checkpoint ownership and ensures every run event uses its bound manifest. Return a bounded `LineageAuditSchema`; never repair data during audit.

- [ ] **Step 3: Add negative tamper tests**

In a copied test database with triggers deliberately removed for fixture setup, alter one version body, one event manifest and one amendment parent. The auditor must report stable error codes for each corruption and must not partially accept the graph.

- [ ] **Step 4: Run tests twice and commit**

Run: `pnpm build && pnpm --filter @sssf/prototype-p4-run-lineage test -- harness.test.ts --reporter=verbose`

Expected twice: PASS; retry returns the same R2 and audit sees no duplicate edge.

Commit: `test(p4): recover lineage creation after response loss`

### Task 5: Exercise the live-edit version matrix

**Files:**
- Create: `prototypes/p4-run-lineage/src/harness.ts`
- Modify: `prototypes/p4-run-lineage/src/harness.test.ts`

- [ ] **Step 1: Define the matrix**

Use fresh databases for:

- edit config without applying;
- edit execution contract without applying;
- apply config only from checkpoint;
- atomically apply config plus contract;
- change quality policy and require a new front-loaded confirmation;
- confirm a valid engineering memory and replace its version;
- reject generic memory text and unconfirmed memory;
- crash after child commit and retry;
- attempt amendment from an unresolved-side-effect checkpoint;
- create a second descendant and audit the complete chain.

- [ ] **Step 2: Capture all execution inputs before and after edits**

For every simulated step resolve inputs only from the run manifest, write `{runId, manifestId, resolvedVersionIds, sourceOid, eventSequence}` to the raw artifact, and assert R1 remains V1 while R2 uses only explicitly replaced V2 refs.

- [ ] **Step 3: Run the matrix repeatedly**

Run: `pnpm --filter @sssf/prototype-p4-run-lineage test -- harness.test.ts --reporter=verbose`

Expected: PASS for ten iterations; audit graph and hashes remain identical across service restart.

Commit: `test(p4): validate immutable live-edit lineage matrix`

### Task 6: Produce evidence and resolve ADR-0004

**Files:**
- Create: `prototypes/p4-run-lineage/src/cli.ts`
- Create: `docs/prototypes/evidence/p4.json`
- Modify: `docs/adr/0004-immutable-run-inputs-and-lineage.md`

- [ ] **Step 1: Implement evidence generation**

Require a clean commit. Record all V1/V2 IDs, M1/M2 IDs, R1/R2 IDs, parent edge, checkpoint, changed refs, pre/post edit event bindings, idempotent retry result, tamper-test outcomes and audit hashes. Emit common evidence with `prototype: "p4"`; keep database copies and full event streams ignored under `artifacts/stage0/p4/<runId>/`.

- [ ] **Step 2: Run gates and generate evidence**

Run: `pnpm check && pnpm --filter @sssf/prototype-p4-run-lineage prototype`

Expected: exit `0`; `docs/prototypes/evidence/p4.json` reports every lineage and immutability invariant passed.

- [ ] **Step 3: Accept the ADR from the measured semantics**

Change ADR-0004 to `Accepted`. Fix content-addressed immutable versions, manifest-bound execution, edit-without-mutation, explicit child runs, checkpoint lineage, idempotent amendment and append-only event audit as architectural decisions.

- [ ] **Step 4: Verify and commit**

Run: `pnpm prototypes:verify && pnpm check && git diff --check`

Expected: PASS; evidence, commit, policy and artifact hashes match.

Commit: `docs(p4): accept immutable run lineage with evidence`

## Acceptance Checklist

- [ ] 编辑配置或合同只创建新版本，不改变任何现有 run/manifest/event。
- [ ] 只有人工确认并指定 checkpoint 后才创建 child run。
- [ ] child manifest 只替换明确选择的 refs，其余版本与 source OID 不变。
- [ ] 提交后响应丢失的重试返回同一 child run，不产生重复后代。
- [ ] 工程记忆保持内容域与人工确认约束。
- [ ] 全图哈希、父子边、检查点和事件绑定均可离线审计。
- [ ] `pnpm check`、证据验证与 ADR-0004 全部完成。
