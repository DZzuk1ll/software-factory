# P1 Durable Side-Effect Recovery Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 证明守护进程在工具执行任意阶段崩溃后不会自动重复副作用；可对账结果自动收敛，不可对账结果停在“结果未知”。

**Architecture:** Pi Worker 的工具请求先写入 SQLite 操作账本，再派发给独立监督进程。监督进程用独立文件回执仓保存接收记录和完成回执；假外部服务保存真实副作用。恢复守护进程只对账，不根据阶段状态盲目重放。

**Tech Stack:** TypeScript `5.9.3`、Node.js `node:sqlite`/HTTP/child_process、Zod `4.4.3`、Vitest `4.1.10`、`@sssf/prototype-kit`。

## Global Constraints

- 必须先完成 [Stage 0 TypeScript Safety Foundation](./2026-08-06-stage-0-typescript-safety-foundation.md)。
- P1 不得导入 P2、P3 或 P4；所有数据库、socket、回执和进程位于 P1 独立临时根目录。
- 可写操作必须先持久化 `operationId`、幂等键、合同与 Manifest 标识，再派发。
- “已派发但结果不确定”不能自动回到“已准备”，也不能生成第二个实际效果。
- 不宣称通用恰好一次；不可查询且无回执的操作进入 `outcome_unknown`。
- 所有进程同步使用事件文件或 IPC，不使用固定长时间 sleep 判断完成。
- P1 自身必须通过完整 `pnpm check`。
- 执行本计划前使用 `superpowers:using-git-worktrees` 创建独立工作树。
- 设计依据：[ADR-0001](../../adr/0001-durable-side-effect-execution-and-recovery.md)。

---

## File Structure

```text
prototypes/p1-side-effects/package.json
prototypes/p1-side-effects/tsconfig.json
prototypes/p1-side-effects/src/schema.ts           操作、请求与回执 Schema
prototypes/p1-side-effects/src/operation-store.ts  SQLite 操作账本和事务状态迁移
prototypes/p1-side-effects/src/receipt-store.ts    监督进程独立接收与回执仓
prototypes/p1-side-effects/src/effect-service.ts   可观察假外部服务
prototypes/p1-side-effects/src/supervisor.ts       单次接收、执行和 fencing
prototypes/p1-side-effects/src/daemon.ts           准备、派发与恢复对账
prototypes/p1-side-effects/src/process-main.ts     effect/supervisor/daemon 子进程入口
prototypes/p1-side-effects/src/harness.ts          故障注入与证据生成
prototypes/p1-side-effects/test/*.test.ts          单元与进程级验收测试
```

### Task 1: Implement the durable operation ledger

**Files:**
- Create: `prototypes/p1-side-effects/package.json`
- Create: `prototypes/p1-side-effects/tsconfig.json`
- Create: `prototypes/p1-side-effects/src/schema.ts`
- Create: `prototypes/p1-side-effects/src/operation-store.ts`
- Create: `prototypes/p1-side-effects/test/operation-store.test.ts`

**Interfaces:**
- Produces: `OperationStore.prepare`, `nextGeneration`, `markDispatched`, `markSucceeded`, `markFailed`, `markUnknown`, `get`, and `listRecoverable`.
- State values: `prepared | dispatched | succeeded | failed | outcome_unknown`.

- [ ] **Step 1: Create package metadata and the failing ledger test**

Create `prototypes/p1-side-effects/package.json`:

```json
{
  "name": "@sssf/prototype-p1-side-effects",
  "version": "0.0.0",
  "private": true,
  "type": "module",
  "scripts": {
    "test": "vitest run",
    "build": "tsc -p tsconfig.json --pretty false",
    "prototype": "tsx src/harness.ts"
  },
  "dependencies": {
    "@sssf/prototype-kit": "workspace:*",
    "zod": "4.4.3"
  }
}
```

Create `prototypes/p1-side-effects/tsconfig.json`:

```json
{
  "extends": "../../tsconfig.base.json",
  "compilerOptions": { "noEmit": true },
  "include": ["src/**/*.ts", "test/**/*.ts"]
}
```

Create `prototypes/p1-side-effects/test/operation-store.test.ts`:

```ts
import { join } from "node:path";
import { createFixtureRoot } from "@sssf/prototype-kit";
import { describe, expect, it } from "vitest";
import { OperationStore } from "../src/operation-store.js";

describe("OperationStore", () => {
  it("prepares an idempotent operation before dispatch", () => {
    const store = new OperationStore(join(createFixtureRoot("p1-ledger"), "ledger.db"));
    const input = {
      operationId: "00000000-0000-4000-8000-000000000001",
      idempotencyKey: "task-1:tool-1",
      payload: { action: "increment" },
      contractId: "contract-v1",
      runManifestId: "manifest-v1",
    } as const;
    expect(store.prepare(input)).toMatchObject({ state: "prepared", ...input });
    expect(store.prepare({ ...input, operationId: "00000000-0000-4000-8000-000000000002" }).operationId).toBe(input.operationId);
  });

  it("uses compare-and-swap transitions and records one event per transition", () => {
    const store = new OperationStore(join(createFixtureRoot("p1-cas"), "ledger.db"));
    const operation = store.prepare({
      operationId: "00000000-0000-4000-8000-000000000003",
      idempotencyKey: "task-2:tool-1",
      payload: { action: "increment" },
      contractId: "contract-v1",
      runManifestId: "manifest-v1",
    });
    const generation = store.nextGeneration();
    expect(store.markDispatched(operation.operationId, generation).state).toBe("dispatched");
    expect(() => store.markDispatched(operation.operationId, generation)).toThrow(/invalid transition/u);
    expect(store.markUnknown(operation.operationId, "missing receipt").state).toBe("outcome_unknown");
    expect(store.events(operation.operationId).map((event) => event.state)).toEqual(["prepared", "dispatched", "outcome_unknown"]);
  });
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `pnpm vitest run prototypes/p1-side-effects/test/operation-store.test.ts`

Expected: FAIL because `OperationStore` does not exist.

- [ ] **Step 3: Define schemas and ledger interfaces**

Create `prototypes/p1-side-effects/src/schema.ts`:

```ts
import { z } from "zod";

export const OperationStateSchema = z.enum(["prepared", "dispatched", "succeeded", "failed", "outcome_unknown"]);
export const PrepareOperationSchema = z.object({
  operationId: z.uuid(),
  idempotencyKey: z.string().min(1),
  payload: z.record(z.string(), z.unknown()),
  contractId: z.string().min(1),
  runManifestId: z.string().min(1),
});
export const OperationSchema = PrepareOperationSchema.extend({
  state: OperationStateSchema,
  generation: z.number().int().nonnegative().nullable(),
  result: z.record(z.string(), z.unknown()).nullable(),
  failure: z.string().nullable(),
});
export const OperationEventSchema = z.object({
  sequence: z.number().int().positive(),
  operationId: z.uuid(),
  state: OperationStateSchema,
  detail: z.string(),
});

export type PrepareOperation = z.infer<typeof PrepareOperationSchema>;
export type Operation = z.infer<typeof OperationSchema>;
export type OperationState = z.infer<typeof OperationStateSchema>;
export type OperationEvent = z.infer<typeof OperationEventSchema>;
```

- [ ] **Step 4: Implement transactional transitions**

Create `prototypes/p1-side-effects/src/operation-store.ts` with these exact public signatures:

```ts
import { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import {
  OperationEventSchema,
  OperationSchema,
  PrepareOperationSchema,
  type Operation,
  type OperationEvent,
  type OperationState,
  type PrepareOperation,
} from "./schema.js";

const DatabaseRowSchema = z.record(z.string(), z.unknown());

function parseDatabaseJson(value: unknown): unknown {
  if (typeof value !== "string") throw new Error("database JSON column must be a string");
  const parsed: unknown = JSON.parse(value);
  return parsed;
}

export class OperationStore {
  readonly #db: DatabaseSync;

  public constructor(path: string) {
    this.#db = new DatabaseSync(path);
    this.#db.exec(`
      PRAGMA journal_mode=WAL;
      CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value INTEGER NOT NULL);
      INSERT OR IGNORE INTO meta(key, value) VALUES ('generation', 0);
      CREATE TABLE IF NOT EXISTS operations (
        operation_id TEXT PRIMARY KEY,
        idempotency_key TEXT NOT NULL UNIQUE,
        payload_json TEXT NOT NULL,
        contract_id TEXT NOT NULL,
        run_manifest_id TEXT NOT NULL,
        state TEXT NOT NULL,
        generation INTEGER,
        result_json TEXT,
        failure TEXT
      );
      CREATE TABLE IF NOT EXISTS operation_events (
        sequence INTEGER PRIMARY KEY AUTOINCREMENT,
        operation_id TEXT NOT NULL,
        state TEXT NOT NULL,
        detail TEXT NOT NULL
      );
    `);
  }

  public prepare(input: PrepareOperation): Operation {
    const value = PrepareOperationSchema.parse(input);
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      const change = this.#db.prepare(`
        INSERT OR IGNORE INTO operations(operation_id, idempotency_key, payload_json, contract_id, run_manifest_id, state)
        VALUES (?, ?, ?, ?, ?, 'prepared')
      `).run(value.operationId, value.idempotencyKey, JSON.stringify(value.payload), value.contractId, value.runManifestId);
      if (change.changes === 1) this.#insertEvent(value.operationId, "prepared", "durable intent committed");
      this.#db.exec("COMMIT");
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }
    return this.#getByIdempotencyKey(value.idempotencyKey);
  }

  public nextGeneration(): number {
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      this.#db.prepare("UPDATE meta SET value = value + 1 WHERE key = 'generation'").run();
      const row = this.#db.prepare("SELECT value FROM meta WHERE key = 'generation'").get();
      const generation = z.coerce.number().int().positive().parse(DatabaseRowSchema.parse(row)["value"]);
      this.#db.exec("COMMIT");
      return generation;
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }
  }

  public markDispatched(operationId: string, generation: number): Operation {
    return this.#transition(operationId, "prepared", "dispatched", generation, null, null, "accepted by supervisor");
  }

  public markSucceeded(operationId: string, result: Readonly<Record<string, unknown>>): Operation {
    return this.#transition(operationId, "dispatched", "succeeded", null, result, null, "receipt reconciled");
  }

  public markFailed(operationId: string, failure: string): Operation {
    return this.#transition(operationId, "dispatched", "failed", null, null, failure, failure);
  }

  public markUnknown(operationId: string, reason: string): Operation {
    return this.#transition(operationId, "dispatched", "outcome_unknown", null, null, reason, reason);
  }

  public get(operationId: string): Operation {
    return this.#parseRow(this.#db.prepare("SELECT * FROM operations WHERE operation_id = ?").get(operationId));
  }

  public listRecoverable(): readonly Operation[] {
    return this.#db.prepare("SELECT * FROM operations WHERE state IN ('prepared', 'dispatched') ORDER BY operation_id").all().map((row) => this.#parseRow(row));
  }

  public events(operationId: string): readonly OperationEvent[] {
    return this.#db.prepare("SELECT sequence, operation_id, state, detail FROM operation_events WHERE operation_id = ? ORDER BY sequence").all(operationId).map((row) => {
      const value = DatabaseRowSchema.parse(row);
      return OperationEventSchema.parse({
        sequence: value["sequence"],
        operationId: value["operation_id"],
        state: value["state"],
        detail: value["detail"],
      });
    });
  }

  #getByIdempotencyKey(key: string): Operation {
    return this.#parseRow(this.#db.prepare("SELECT * FROM operations WHERE idempotency_key = ?").get(key));
  }

  #transition(operationId: string, from: OperationState, to: OperationState, generation: number | null, result: Readonly<Record<string, unknown>> | null, failure: string | null, detail: string): Operation {
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      const change = this.#db.prepare(`UPDATE operations SET state = ?, generation = COALESCE(?, generation), result_json = ?, failure = ? WHERE operation_id = ? AND state = ?`).run(to, generation, result === null ? null : JSON.stringify(result), failure, operationId, from);
      if (change.changes !== 1) throw new Error(`invalid transition ${from} -> ${to} for ${operationId}`);
      this.#insertEvent(operationId, to, detail);
      this.#db.exec("COMMIT");
      return this.get(operationId);
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }
  }

  #insertEvent(operationId: string, state: OperationState, detail: string): void {
    this.#db.prepare("INSERT INTO operation_events(operation_id, state, detail) VALUES (?, ?, ?)").run(operationId, state, detail);
  }

  #parseRow(row: unknown): Operation {
    const value = DatabaseRowSchema.parse(row);
    return OperationSchema.parse({
      operationId: value["operation_id"],
      idempotencyKey: value["idempotency_key"],
      payload: parseDatabaseJson(value["payload_json"]),
      contractId: value["contract_id"],
      runManifestId: value["run_manifest_id"],
      state: value["state"],
      generation: value["generation"],
      result: value["result_json"] === null ? null : parseDatabaseJson(value["result_json"]),
      failure: value["failure"],
    });
  }
}
```

- [ ] **Step 5: Verify and commit the ledger**

Run: `pnpm vitest run prototypes/p1-side-effects/test/operation-store.test.ts`

Expected: PASS, `2 tests passed`.

Run: `pnpm check`

Expected: exit code `0`.

```bash
git add prototypes/p1-side-effects
git commit -m "feat(p1): add durable operation ledger"
```

### Task 2: Add the independent supervisor and effect service

**Files:**
- Create: `prototypes/p1-side-effects/src/receipt-store.ts`
- Create: `prototypes/p1-side-effects/src/effect-service.ts`
- Create: `prototypes/p1-side-effects/src/supervisor.ts`
- Create: `prototypes/p1-side-effects/test/supervisor.test.ts`

**Interfaces:**
- `ReceiptStore.accept(operationId, generation)` returns `accepted | existing` and never overwrites.
- `ReceiptStore.writeReceipt` uses atomic rename; `readStatus` returns `not_seen | accepted | completed`.
- `ReceiptStore.registerGeneration(generation)` 持久化最高 generation；`Supervisor.registerGeneration` 调用它并 fences lower generations，监督进程重启后仍然有效。
- `Supervisor.execute(request)` returns the existing receipt or executes the effect once.

- [ ] **Step 1: Write failing supervisor tests**

Create tests that start an `EffectService` on port `0`, call the supervisor twice with the same `operationId`, and assert `effectService.count(idempotencyKey) === 1`. Add a second test that registers generation `2`, reconstructs `ReceiptStore` and `Supervisor` from the same spool to simulate restart, and expects generation `1` to reject with `stale generation`.

Use this request shape in the test:

```ts
const request = {
  operationId: "00000000-0000-4000-8000-000000000010",
  idempotencyKey: "effect-10",
  generation: 2,
  payload: { delta: 1 },
} as const;
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `pnpm vitest run prototypes/p1-side-effects/test/supervisor.test.ts`

Expected: FAIL because receipt, effect and supervisor modules do not exist.

- [ ] **Step 3: Implement durable acceptance and effect adapters**

In `receipt-store.ts`, define Zod-backed `AcceptedRecord` and `ReceiptRecord`. Persist each operation under `<spool>/<operationId>/accepted.json` using exclusive creation flag `wx`; persist `receipt.json` through `<name>.tmp` plus `renameSync`. Never delete `accepted.json` during recovery.

Expose these exact signatures:

```ts
export type ReceiptStatus =
  | { readonly state: "not_seen" }
  | { readonly state: "accepted"; readonly generation: number }
  | { readonly state: "completed"; readonly generation: number; readonly result: Readonly<Record<string, unknown>> };

export class ReceiptStore {
  public constructor(root: string);
  public registerGeneration(generation: number): number;
  public currentGeneration(): number;
  public accept(operationId: string, generation: number): "accepted" | "existing";
  public writeReceipt(operationId: string, generation: number, result: Readonly<Record<string, unknown>>): void;
  public readStatus(operationId: string): ReceiptStatus;
}
```

In `effect-service.ts`, use a separate `DatabaseSync` file with `effects(idempotency_key TEXT PRIMARY KEY, count INTEGER NOT NULL, result_json TEXT NOT NULL)`. Expose:

```ts
export class EffectService {
  public constructor(databasePath: string, queryable: boolean);
  public async listen(): Promise<URL>;
  public async close(): Promise<void>;
  public count(idempotencyKey: string): number;
}
```

`generation.json` stores the highest generation and is replaced atomically only when a higher value is registered. `accept` rejects a generation below that durable value. `POST /effects/<key>` inserts once with `ON CONFLICT DO NOTHING` and returns the stored result. `GET /effects/<key>` returns `404` when absent and `405` when `queryable` is false.

- [ ] **Step 4: Implement supervisor fencing and single execution**

In `supervisor.ts`, implement an in-memory `Map<string, Promise<ReceiptStatus>>` only as a concurrency coalescer; durable correctness comes from `ReceiptStore.accept` and its persisted generation. On duplicate acceptance without receipt after a supervisor restart, return `accepted` and do not call the effect service again.

Expose:

```ts
export interface ExecuteRequest {
  readonly operationId: string;
  readonly idempotencyKey: string;
  readonly generation: number;
  readonly payload: Readonly<Record<string, unknown>>;
}

export class Supervisor {
  public constructor(receipts: ReceiptStore, effectBaseUrl: URL);
  public registerGeneration(generation: number): void;
  public status(operationId: string): ReceiptStatus;
  public execute(request: ExecuteRequest, fault?: "after-effect-before-receipt"): Promise<ReceiptStatus>;
}
```

When `fault === "after-effect-before-receipt"`, send the effect, write a marker through the caller-provided event sink, then terminate the supervisor process with `SIGKILL` before `writeReceipt`.

- [ ] **Step 5: Verify and commit supervisor behavior**

Run: `pnpm vitest run prototypes/p1-side-effects/test/supervisor.test.ts`

Expected: PASS with the effect count equal to `1` and the stale generation rejected.

Run: `pnpm check`

Expected: exit code `0`.

```bash
git add prototypes/p1-side-effects/src prototypes/p1-side-effects/test/supervisor.test.ts
git commit -m "feat(p1): add fenced side-effect supervisor"
```

### Task 3: Implement daemon dispatch and recovery reconciliation

**Files:**
- Create: `prototypes/p1-side-effects/src/daemon.ts`
- Create: `prototypes/p1-side-effects/test/recovery.test.ts`

**Interfaces:**
- Consumes: `OperationStore`, supervisor status/execute, and effect query adapter.
- Produces: `Daemon.start`, `execute`, and `recover`.

- [ ] **Step 1: Write failing recovery tests**

Cover these exact cases:

1. A `prepared` operation is dispatched once.
2. A `dispatched` operation with a completed supervisor receipt becomes `succeeded` without a second execute call.
3. A missing receipt with a queryable effect is reconciled to `succeeded`.
4. A missing receipt with a non-queryable effect becomes `outcome_unknown` and execute is not called.

Represent the supervisor client with:

```ts
export interface SupervisorClient {
  registerGeneration(generation: number): Promise<void>;
  execute(request: ExecuteRequest): Promise<ReceiptStatus>;
  status(operationId: string): Promise<ReceiptStatus>;
}

export interface EffectReconciler {
  query(idempotencyKey: string): Promise<Readonly<Record<string, unknown>> | "not_found" | "not_queryable">;
}
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `pnpm vitest run prototypes/p1-side-effects/test/recovery.test.ts`

Expected: FAIL because `Daemon` does not exist.

- [ ] **Step 3: Implement daemon semantics**

Create `daemon.ts` with:

```ts
export class Daemon {
  readonly #generation: number;

  public constructor(
    private readonly store: OperationStore,
    private readonly supervisor: SupervisorClient,
    private readonly reconciler: EffectReconciler,
  ) {
    this.#generation = store.nextGeneration();
  }

  public async start(): Promise<void> {
    await this.supervisor.registerGeneration(this.#generation);
  }

  public async execute(input: PrepareOperation): Promise<Operation> {
    const operation = this.store.prepare(input);
    if (operation.state !== "prepared") return operation;
    this.store.markDispatched(operation.operationId, this.#generation);
    const status = await this.supervisor.execute({
      operationId: operation.operationId,
      idempotencyKey: operation.idempotencyKey,
      generation: this.#generation,
      payload: operation.payload,
    });
    return this.#applyStatus(operation, status);
  }

  public async recover(): Promise<readonly Operation[]> {
    const recovered: Operation[] = [];
    for (const operation of this.store.listRecoverable()) {
      if (operation.state === "prepared") {
        recovered.push(await this.execute(operation));
        continue;
      }
      const status = await this.supervisor.status(operation.operationId);
      if (status.state === "completed") {
        recovered.push(this.store.markSucceeded(operation.operationId, status.result));
        continue;
      }
      const reconciliation = await this.reconciler.query(operation.idempotencyKey);
      if (reconciliation === "not_queryable") {
        recovered.push(this.store.markUnknown(operation.operationId, "effect cannot be reconciled"));
      } else if (reconciliation === "not_found") {
        recovered.push(this.store.markUnknown(operation.operationId, "dispatch outcome is not provably absent"));
      } else {
        recovered.push(this.store.markSucceeded(operation.operationId, reconciliation));
      }
    }
    return recovered;
  }

  #applyStatus(operation: Operation, status: ReceiptStatus): Operation {
    if (status.state === "completed") return this.store.markSucceeded(operation.operationId, status.result);
    return this.store.get(operation.operationId);
  }
}
```

Do not add a branch that re-executes `dispatched` operations.

- [ ] **Step 4: Run recovery and full quality tests**

Run: `pnpm vitest run prototypes/p1-side-effects/test/recovery.test.ts`

Expected: PASS, all four recovery outcomes match the ledger state.

Run: `pnpm check`

Expected: exit code `0`.

- [ ] **Step 5: Commit daemon recovery**

```bash
git add prototypes/p1-side-effects/src/daemon.ts prototypes/p1-side-effects/test/recovery.test.ts
git commit -m "feat(p1): reconcile dispatched operations after restart"
```

### Task 4: Prove crash behavior and publish P1 evidence

**Files:**
- Create: `prototypes/p1-side-effects/src/process-main.ts`
- Create: `prototypes/p1-side-effects/src/harness.ts`
- Create: `prototypes/p1-side-effects/test/crash-harness.test.ts`
- Create after successful run: `docs/prototypes/evidence/p1.json`
- Modify after successful run: `docs/adr/0001-durable-side-effect-execution-and-recovery.md`
- Modify: `package.json`

**Interfaces:**
- `runP1Harness(root, commitSha): Promise<EvidenceReport>` executes deterministic child-process scenarios.
- Child modes: `effect`, `supervisor`, `daemon-execute`, `daemon-recover`.

- [ ] **Step 1: Write the failing process-level acceptance test**

The test must spawn real child processes and use marker files with a `waitForFile(path, 10_000)` helper. It must not use a fixed sleep as the success condition.

Assert these scenarios:

```ts
expect(report.assertions).toEqual(expect.arrayContaining([
  expect.objectContaining({ name: "daemon-killed-during-tool-effect-count", passed: true }),
  expect.objectContaining({ name: "daemon-restart-reconciles-receipt", passed: true }),
  expect.objectContaining({ name: "unknown-effect-is-not-replayed", passed: true }),
  expect.objectContaining({ name: "stale-generation-is-fenced", passed: true }),
]));
expect(report.status).toBe("passed");
```

- [ ] **Step 2: Run it to verify it fails**

Run: `pnpm vitest run prototypes/p1-side-effects/test/crash-harness.test.ts`

Expected: FAIL because process entry and harness do not exist.

- [ ] **Step 3: Implement deterministic process modes and fault injection**

`process-main.ts` must parse CLI input with Zod and start exactly one role. Each role writes a JSON marker atomically when it reaches `prepared`, `accepted`, `effect_applied`, `receipt_written`, or `recovery_complete`.

`harness.ts` must:

1. Create one isolated root with separate `daemon.db`, `effect.db`, `receipt-spool`, sockets, markers and raw logs.
2. Start effect and supervisor children.
3. Start daemon execution, wait for `accepted`, kill only the daemon with `SIGKILL`, wait for `receipt_written`, then start daemon recovery.
4. Assert the effect count is `1` and the ledger is `succeeded`.
5. Start a non-queryable effect scenario, kill the supervisor at `effect_applied`, restart it, then recover the daemon.
6. Assert the ledger is `outcome_unknown` and the effect count remains `1` after a second recovery.
7. Start generation `2`, send a generation `1` request, and assert the supervisor rejects it.
8. Hash the ledger snapshot, receipt files, markers and logs into an `EvidenceReport`.

Expose this signature:

```ts
export async function runP1Harness(root: string, commitSha: string): Promise<EvidenceReport>;
```

- [ ] **Step 4: Run the crash suite and commit source before generating evidence**

Add to root `package.json`:

```json
{
  "scripts": {
    "prototype:p1": "tsx prototypes/p1-side-effects/src/harness.ts"
  }
}
```

Run: `pnpm vitest run prototypes/p1-side-effects/test/crash-harness.test.ts`

Expected: PASS; every scenario terminates its children and leaves no live PID.

Run: `pnpm check`

Expected: exit code `0`.

```bash
git add package.json prototypes/p1-side-effects
git commit -m "test(p1): add daemon crash recovery harness"
```

- [ ] **Step 5: Generate, verify and commit P1 evidence**

Run from the clean source commit:

```bash
P1_SOURCE_COMMIT=$(git rev-parse HEAD)
pnpm prototype:p1 -- --commit "$P1_SOURCE_COMMIT" --evidence docs/prototypes/evidence/p1.json --artifacts artifacts/stage0/p1
```

Expected: exit code `0`; `p1.json` has `status: "passed"`, all four named assertions pass, and raw artifacts exist under the ignored artifacts directory.

Update ADR-0001 status to `已接受`, add a `## 验证证据` section linking `../prototypes/evidence/p1.json`, and record the proven limitation: non-queryable ambiguous effects stop for human handling.

Run: `git diff --check && pnpm check`

Expected: both exit `0`.

```bash
git add docs/prototypes/evidence/p1.json docs/adr/0001-durable-side-effect-execution-and-recovery.md
git commit -m "docs(p1): accept durable side-effect recovery ADR"
```
