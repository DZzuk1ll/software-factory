# Stage 0 Architecture Validation Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 在任何正式 UI 或产品功能实现之前，用四个独立、可杀进程、可重复的 TypeScript 原型验证 SSSF 的核心架构不变量，并产出能由提交、策略、环境和原始 artifact 共同校验的决策证据。

**Architecture:** 先建立唯一 TypeScript 质量基座；P1–P4 从同一基座提交分叉，在四个物理 worktree 中独立实现，互不导入代码、数据库、进程、依赖缓存或临时目录。最后只在集成 worktree 合并，运行全仓门禁与证据聚合校验。四份 ADR 均有实验证据后生成核心架构评审包；只有用户明确确认，主设计文档才能从“核心架构评审中”升级为“核心架构已确认”。

**Tech Stack:** Node.js 24/26、pnpm 11.20.0、TypeScript 5.9.3、Zod 4.4.3、Biome 2.5.6、dependency-cruiser 18.1.1、Vitest 4.1.10、SQLite、Git、Docker。

## Global Constraints

- SSSF 一方的源代码、测试、原型、迁移和工具逻辑全部使用 TypeScript/TSX；声明式 JSON/YAML/Dockerfile/SQL 字符串可以存在，但不得用 JavaScript、Python 或 Shell 承载实现逻辑。
- 每项交付必须通过 `pnpm check`；该门禁不能被自主程度、Agent 指令或工作流配置关闭。
- P1–P4 是正式产品开发的前置硬门。未通过的架构问题必须保持 Proposed，不得伪装成普通实现任务。
- 每个原型拥有独立 Git worktree、`.pnpm-store`、`node_modules`、临时根目录、SQLite、端口、进程命名空间和 artifact 目录。
- 原型可以共享只读设计文档和已提交的 `@sssf/prototype-kit` 源码，不能共享运行中可写状态。
- 每项原型必须真实启动/终止进程并验证恢复或隔离结果；只使用 mock 的单元测试不能形成 ADR 证据。
- P2 的网络隔离资格验证必须完全离线：只允许 RFC 保留地址、保留无效域名和本 workstream 的 owned sentinel/internal network；禁止公共 DNS、公网/真实宿主目标及测试期间的镜像 pull/build。预载镜像缺失时 fail closed。
- 原始 artifact 默认不提交；提交的是有大小上限、内容寻址且可追溯到原始 artifact 哈希的结构化证据。
- 架构状态变更是重要决策，必须抛给用户确认；执行 Agent 不得自行把设计状态标为最终确认。
- 设计依据：[主设计文档](../../plans/2026-08-06-pi-native-multi-project-software-factory-design.md)、[ADR-0001](../../adr/0001-durable-side-effect-execution-and-recovery.md)、[ADR-0002](../../adr/0002-untrusted-repository-sandbox-boundary.md)、[ADR-0003](../../adr/0003-concurrent-git-integration-and-recovery.md)、[ADR-0004](../../adr/0004-immutable-run-inputs-and-lineage.md)和 [ADR-0005](../../adr/0005-typescript-type-safety-and-delivery-gate.md)。

---

## Plan Set and Dependency Graph

```text
Stage 0 TypeScript Safety Foundation
├── P1 Durable Side-Effect Recovery
├── P2 Untrusted Repository Sandbox
├── P3 Concurrent Git Integration and Recovery
└── P4 Immutable Run Lineage
          ↓
Aggregate Gate + Core Architecture Review Package
          ↓
Human confirmation before product implementation
```

| Plan | Hard question | ADR result |
|---|---|---|
| [TypeScript 安全基座](./2026-08-06-stage-0-typescript-safety-foundation.md) | 能否在实现前建立不可放宽的类型与静态检查门禁？ | ADR-0005 已 Accepted |
| [P1 副作用恢复](./2026-08-06-p1-durable-side-effect-recovery.md) | 守护进程被杀后如何避免重复副作用？ | ADR-0001 由证据决定 |
| [P2 恶意仓库隔离](./2026-08-06-p2-untrusted-repository-sandbox.md) | 如何阻止越界读、未授权网络和跨 ref 修改？ | ADR-0002 由证据决定 |
| [P3 并行 Git 恢复](./2026-08-06-p3-concurrent-git-integration-recovery.md) | 两条并发工作流失败恢复后如何保持仓库与任务一致？ | ADR-0003 由证据决定 |
| [P4 不可变运行版本链](./2026-08-06-p4-immutable-run-lineage.md) | 运行中变更如何保持旧运行可审计并创建明确新版本链？ | ADR-0004 由证据决定 |

## Stage Boundary

Stage 0 包含：质量策略、共用 prototype kit、四个架构原型、故障注入、证据格式、ADR 结论和架构评审包。

Stage 0 明确不包含：Electron/浏览器正式 UI、项目总览、任务创建界面、Pi Agent 扩展接入、生产调度器、正式权限配置页、主题和字体设置、`explain-change` 按钮、正式数据库迁移或旧 Python ADW 兼容层。这些内容必须等核心架构人工确认后另行计划。

### Task 1: Establish the isolated execution topology

**Files:**
- Modify: `.gitignore` through the foundation plan
- Create during execution only: sibling worktrees outside this repository root

- [ ] **Step 1: Run the worktree skill before changing implementation files**

Invoke `superpowers:using-git-worktrees`. Use an external root with explicit absolute paths, for example:

```text
/Users/panyanweng/Desktop/sssf-stage0-worktrees/foundation
/Users/panyanweng/Desktop/sssf-stage0-worktrees/p1
/Users/panyanweng/Desktop/sssf-stage0-worktrees/p2
/Users/panyanweng/Desktop/sssf-stage0-worktrees/p3
/Users/panyanweng/Desktop/sssf-stage0-worktrees/p4
/Users/panyanweng/Desktop/sssf-stage0-worktrees/integration
```

The skill decides the safe concrete commands after checking existing worktrees and branches. Never delete or reuse a path that is not recorded as belonging to this Stage 0 run.

- [ ] **Step 2: Create the foundation branch and worktree**

Create branch `stage0/typescript-foundation` from the confirmed design commit. Each worktree must resolve `.pnpm-store` below its own root because `.npmrc` fixes `store-dir=.pnpm-store`. Verify:

Run: `git rev-parse --show-toplevel && pnpm store path`

Expected: both paths point inside the foundation worktree, not the main worktree or another Stage 0 worktree.

- [ ] **Step 3: Execute the complete foundation plan**

Follow [Stage 0 TypeScript 安全基座](./2026-08-06-stage-0-typescript-safety-foundation.md) task-by-task. Do not start a prototype until the foundation branch is clean and these commands pass:

Run: `pnpm check`

Expected: exit `0`. 此时 P1–P4 证据尚不存在，因此不能运行或伪造 `pnpm prototypes:verify`。

- [ ] **Step 4: Record the immutable foundation base**

Record `FOUNDATION_OID=$(git rev-parse HEAD)` in the Stage 0 execution log. P1–P4 branches must all start at exactly this OID. If foundation changes later, rebase/recreate each prototype branch deliberately and rerun its complete evidence; never mix foundation revisions silently.

### Task 2: Execute P1–P4 as independent workstreams

**Files:**
- Implement only the files listed by each child plan
- Do not modify another prototype directory from a prototype branch

- [ ] **Step 1: Create four sibling branches from the same foundation OID**

Use branches:

```text
stage0/p1-side-effect-recovery
stage0/p2-repository-sandbox
stage0/p3-concurrent-git
stage0/p4-run-lineage
```

Before work starts in each worktree, verify `git merge-base --is-ancestor "$FOUNDATION_OID" HEAD` and `git diff --quiet "$FOUNDATION_OID" -- packages/prototype-kit tooling/quality`. Expected: success.

- [ ] **Step 2: Assign exclusive writable scopes**

| Worktree | Writable implementation scope | Evidence/ADR scope | Runtime prefix |
|---|---|---|---|
| P1 | `prototypes/p1-side-effects/**` | `p1.json`, ADR-0001 | `sssf-stage0-p1-*` |
| P2 | `prototypes/p2-sandbox/**` | `p2.json`, ADR-0002 | `sssf-stage0-p2-*` |
| P3 | `prototypes/p3-concurrent-git/**` | `p3.json`, ADR-0003 | `sssf-stage0-p3-*` |
| P4 | `prototypes/p4-run-lineage/**` | `p4.json`, ADR-0004 | `sssf-stage0-p4-*` |

If a prototype discovers a required shared-foundation change, stop that workstream, change and verify the foundation branch, then deliberately replay all affected prototype branches. Do not copy-paste a private foundation fix into one prototype.

- [ ] **Step 3: Execute each child plan in its own worktree**

Follow the four linked plans. Each workstream must use TDD, retain its own commit sequence, run its package tests after every task and run `pnpm check` before evidence. P2 additionally follows its approved offline network containment design and must prove zero online operations in machine-readable evidence. Workstreams are allowed to run concurrently only after physical paths and resource prefixes are verified distinct.

- [ ] **Step 4: Review every prototype before ADR acceptance**

Invoke `superpowers:requesting-code-review` separately for P1, P2, P3 and P4. Review must verify the hard question, not only style. Address findings using `superpowers:receiving-code-review`, rerun fault injection and regenerate evidence if behavior or evidence format changes.

- [ ] **Step 5: Freeze child results**

For each clean child branch record final OID, `pnpm check` result, evidence SHA-256, raw artifact root and ADR status. Do not amend or force-rewrite an OID once another workstream or the integration branch cites it.

### Task 3: Integrate without hiding cross-prototype failures

**Files:**
- Potentially modify only shared configuration when a real integration failure proves it necessary
- Do not squash away child evidence commits

- [ ] **Step 1: Create a clean integration worktree**

Create `stage0/architecture-integration` from the recorded foundation OID. Merge the four final prototype branches one at a time with merge commits in order P1, P2, P3, P4. A conflict outside evidence index files indicates scope leakage and must be resolved at its originating branch, not patched opportunistically in integration.

- [ ] **Step 2: Install with the locked dependency graph**

Run: `pnpm install --frozen-lockfile`

Expected: exit `0`; no lockfile changes. Verify `pnpm store path` remains inside the integration worktree.

- [ ] **Step 2a: Restore the ignored P2 runtime manifest without network access**

The P2 runtime manifest is intentionally ignored and therefore is not transferred by branch merges. Before any integration `pnpm check` or prototype run, copy the final P2 handoff's verified `tmp/stage0/p2-runtime.json` byte-for-byte into the integration worktree and require its SHA-256 to match the artifact entry in the committed P2 evidence. Decode it with the exact P2 runtime schema, then use only read-only local checks to confirm the Docker CLI absolute path, local Unix socket, immutable image ID and recorded Git version still match this host.

This restoration step must not pull or build an image, download a package, resolve public DNS, or probe any public, routable, real-host, host-alias or gateway target. If the verified manifest, local socket or preloaded immutable image is unavailable, integration fails closed and reports the missing bootstrap prerequisite; it must not create replacement evidence or silently fall back to a tag, `latest`, another image, or host execution. A different host requires a separately approved offline bootstrap before integration resumes.

- [ ] **Step 3: Run the aggregate static and unit gate**

Run: `pnpm check`

Expected: exit `0`; all TypeScript, Biome, import-boundary, policy-scanner, unit, process and build checks pass without warning or skipped mandatory suite.

- [ ] **Step 4: Run all architecture prototypes from clean state**

Run in this order to make resource ownership obvious:

```text
pnpm --filter @sssf/prototype-p1-side-effects prototype
pnpm --filter @sssf/prototype-p2-sandbox prototype
pnpm --filter @sssf/prototype-p3-concurrent-git prototype
pnpm --filter @sssf/prototype-p4-run-lineage prototype
pnpm prototypes:verify
```

Expected: all exit `0`; each evidence file points to the integration commit/policy/lock/environment used for this run. If evidence generation itself changes tracked files, commit the regenerated bounded evidence, then rerun `pnpm check` and `pnpm prototypes:verify` against that clean commit according to the evidence protocol defined in the foundation plan.

- [ ] **Step 5: Check repository and runtime hygiene**

Run read-only checks for `git status --short`, `git fsck --strict`, `git worktree list --porcelain`, owned Docker containers and owned Stage 0 processes.

Expected: clean tracked tree; no dangling lock, registered temporary worktree, owned live container or owned process. Raw ignored artifact directories may remain for audit and must be listed in the review package.

### Task 4: Build the core architecture review package

**Files:**
- Create: `docs/reviews/2026-08-06-stage-0-core-architecture-review.md`
- Modify only after human approval: `docs/plans/2026-08-06-pi-native-multi-project-software-factory-design.md`

- [ ] **Step 1: Create the review document from evidence, not narrative claims**

The review document contains:

1. foundation and integration commit OIDs;
2. pinned toolchain and environment fingerprint;
3. P1–P4 hard question, measured result, evidence link and ADR link;
4. exact kill/failure/attack points exercised;
5. known platform limitations and rejected alternatives;
6. raw artifact locations and hashes;
7. all review findings and resolutions;
8. remaining risks that are product work versus unresolved architecture blockers;
9. a single explicit decision request: accept, request another prototype, or revise an invariant.

No result may be summarized as “通过” unless the referenced machine-readable invariant is `passed` and the aggregate verifier accepts its provenance.

- [ ] **Step 2: Run final verification before presenting the decision**

Invoke `superpowers:verification-before-completion`, then run:

```text
pnpm check
pnpm prototypes:verify
git diff --check
git status --short
```

Expected: first three exit `0`; status contains only the intended review/evidence changes before their commit and is clean afterward.

- [ ] **Step 3: Commit the review package without changing design status**

Commit: `docs: add Stage 0 core architecture evidence review`

The main design document must still say “产品设计确认，核心架构评审中”. Present the review package to the user and stop at the human decision gate.

- [ ] **Step 4: Apply the user's architecture decision**

If the user accepts all four results, change the design status to “产品设计与核心架构已确认，进入产品实现规划”, link the review package and accepted ADRs, run `pnpm check` plus `git diff --check`, then commit `docs: confirm core architecture after Stage 0 review`.

If the user requests more evidence or revises an invariant, keep the current status, create a new dated plan/ADR amendment and rerun only the affected prototype plus the entire integration gate. Never alter old evidence in place.

## Completion Criteria

- [ ] TypeScript 基座和质量门禁在所有 worktree 中一致且不可降级。
- [ ] P1–P4 从同一 foundation OID 分叉，代码和运行时状态互相独立。
- [ ] 四个原型均完成真实故障/攻击测试、独立审查、结构化证据和 ADR 决策。
- [ ] 集成 worktree 中 `pnpm check`、四个原型和证据聚合全部通过。
- [ ] 没有遗留进程、容器、Git lock 或注册的临时 worktree。
- [ ] 评审包明确展示证据、限制和决策请求。
- [ ] 在用户确认前，设计状态继续保持“产品设计确认，核心架构评审中”。
