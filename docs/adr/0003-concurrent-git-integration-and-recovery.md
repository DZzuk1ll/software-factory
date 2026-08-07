# ADR-0003：并行 Git 集成与故障恢复

- 状态：已接受（P3 证据：[`p3.json`](../prototypes/evidence/p3.json)）
- 日期：2026-08-06
- 决策范围：并行 worktree、检查点提交、集成发布、任务状态一致性

## 背景

多个工作流会同时修改独立 worktree、创建提交并请求集成。Git 对单个引用提供原子更新，但 SQLite 事务、Git 引用和文件系统工作区之间没有统一事务。守护进程或集成进程在合并、验证或发布中途失败时，可能产生脏索引、丢失更新、重复合并，或出现数据库显示失败但引用已经更新的分裂状态。

## 决策

采用“不可变检查点 + 单写集成协调器 + 临时集成引用 + Git compare-and-swap + 持久化恢复对账”。

### 工作流提交

- 每个可写工作流拥有独立 worktree、索引、任务分支和进程树。
- Git 写操作通过工作区管理器执行，仓库进程不能直接修改共享 refs。
- 工作流交接物必须是已提交、带内容哈希的检查点；未提交目录不能进入集成队列。
- 检查点一旦被下游引用便不可改写。后续修改创建新提交和新检查点记录。

### 集成

- 每个项目只有一个逻辑集成协调器，持有租约和单调递增 fencing token。
- 每次 `IntegrationAttempt` 先读取明确的 `expectedOldOid`，然后在首次 Git 写入前持久化严格、带 fencing 的 `PreparationIntent`；它记录 task OID、目标 ref、预期投影版本、精确临时 worktree 路径和保留 ref 名称，但在真实合并提交产生前绝不伪造 `newOid`。
- 精确的 `PreparationIntent`、当前租约和 intent 记录的预期投影版本必须作为同一项所有权检查，在创建 worktree 前以及后续 merge、commit、保留 ref 和清理等 Git 写入前重新校验。公开的任务投影更新在准备或发布操作拥有任务期间被事务性拒绝，避免检查与写入之间推进版本。
- 每次 `IntegrationAttempt` 从该 intent 创建独立临时 worktree 和 `refs/sssf/integration/<attemptId>`。
- 合并、冲突修复和验证只发生在该临时 worktree；失败不会污染用户分支或另一次集成尝试。
- 验证通过后，先以 expected-old CAS 保留真实提交；随后 SQLite 在一个事务中把 `PreparationIntent` 转换为包含目标 ref、`expectedOldOid`、真实 `newOid` 和 fencing token 的发布操作。
- 受控 Git 执行器重新校验当前 fencing token，并使用 `git update-ref <target> <new> <old>` 或等价引用事务发布。
- Git 成功后再确认数据库投影。崩溃恢复通过引用值对账，不重复执行合并。

### 数据库并发

- 任务、运行、阶段和集成投影均带版本号。
- 状态迁移以 `WHERE version = expectedVersion` 的 compare-and-swap 更新，并在同一事务向 `task_events` 追加完整投影事件；事件由 SQLite trigger 禁止 `UPDATE`/`DELETE`。
- 每个任务的事件历史必须从 version 1 开始并逐一连续；孤立的迁移快照或任意缺口均 fail closed，不能把较高版本伪装成可重放的完整历史。
- 冲突更新重新读取并按状态机判定，不做最后写入者覆盖；恢复对账在发布协调事务内总是重新读取目标 ref，只有该新值仍为 `expectedOldOid` 时才执行 CAS，再读一次确定最终分类。
- 旧租约持有者的状态、回执和 Git 发布请求由监督进程拒绝。

## 恢复规则

| 实际目标 ref | 恢复结论 |
|---|---|
| 等于 `newOid` | `already-published`；发布已经发生，补记唯一成功事件 |
| 等于 `expectedOldOid` | `safe-to-retry`；仅当重读后的目标仍是旧值时，持有当前租约的恢复器才可重试 CAS |
| 其他值（包括另一准备操作的 `newOid`） | `conflict`；停止并进入人工处理 |

若恢复器不能取得当前租约，它返回非终态 `lease-unavailable`，不把租约前的 ref 观察当作权威最终分类，也不执行持久化或 Git 写入。

恢复器也先枚举持久化的准备意图，而不是依赖进程内存：尚未创建 worktree 的 intent 可准确删除；创建后但尚未合并的干净 worktree 可准确移除；已产生但尚未保留的提交必须先用 intent 的保留 ref 留住，才可转换为发布操作；保留 ref 已写而发布行未写时可幂等转换。若 intent 的投影版本已经过期，恢复器绝不发布或改写到新版本：先保留仍不可达的提交、保留脏诊断，再把 intent 标为终态 `stale`。脏的 merge-conflict worktree 保留并返回其精确诊断；操作者完成冲突并提交干净 worktree 后，恢复器重新验证精确 intent、租约与投影，并将该 `conflicted` intent 原子转换为准备操作；该保留 ref 的崩溃重放同样可完成转换。外部 `merge --abort` 或完成解决后，后续恢复才会重放安全的清理和持久化收尾。

失败的临时 worktree 和日志先进入隔离区，保留诊断证据；清理是独立、可恢复的操作。系统不对用户分支执行 `reset --hard`，不自动覆盖外部修改。

## P3 原型

原型同时启动两个工作流，使其修改不同和重叠文件并创建检查点。在以下位置注入失败：

1. 检查点提交创建前后。
2. SQLite 状态事务提交前后。
3. 临时集成合并中和验证失败后。
4. 发布操作持久化后、Git 引用更新前。
5. Git 引用更新后、数据库确认前。
6. 旧协调器失联、新协调器取得更高 fencing token 后，让旧协调器再次写入。

## 接受条件

- 两个工作流的检查点提交保持可达且内容正确。
- 目标引用只出现一个符合依赖顺序和验证结论的可解释结果。
- 不发生丢失更新、重复集成、跨 worktree 写入或旧持有者发布。
- 数据库投影可由事件、检查点和 Git 引用重建到同一状态。
- 每个真实故障场景必须读取并验证事件连续性与 append-only trigger，删除全部任务投影后只从事件发现任务、逐项重建，并与删除前投影精确一致。
- `git fsck` 通过；恢复后没有阻塞新运行的残留 Git 锁或脏共享索引。
- 任意失败尝试均保留独立证据，不破坏另一工作流和用户分支。

## 验证证据

现有 [`p3.json`](../prototypes/evidence/p3.json) 与其原始矩阵记录了六种真实进程故障场景、refs、worktree/index、SQLite、fencing、准备意图、进程 ID、`git fsck --strict` 与最终恢复分类。新增的事件不变量已进入同一真实 failure matrix：每个场景都读取 `task_events`、验证 version 从 1 连续递增且数据库拒绝改写/删除，随后实际删除全部 `task_projections`，只按事件中的任务标识重建并精确比较删除前后的投影；summary 与 evidence 分别输出事件连续性和投影重建断言。

该矩阵已在稳定 integration source commit `df519d20f08bf0e68b197139bfe3a1266dca7535` 上完成十轮、60 个独立 fixture；共验证 170 条从 version 1 连续递增且不可改写/删除的任务事件，并在每个场景中精确重建投影。runId 为 `98fd9dd8-7330-42ab-bb35-41730d310a13`，证据 SHA-256 为 `3a08921b15a607f84961002ed3c3ba1161632a1bd0bf632175e15722a75edcd0`，两个原始矩阵产物逐项哈希匹配，raw artifact root 为 `/Users/panyanweng/Desktop/sssf-stage0-worktrees/integration/tmp/stage0/artifacts/stage0/p3/98fd9dd8-7330-42ab-bb35-41730d310a13/`。

## 放弃的方案

- **让多个 Worker 直接合并同一分支**：无法建立单写和可恢复边界。
- **只使用进程内互斥锁**：进程崩溃或旧进程恢复后不能 fencing。
- **先更新 Git、再无条件写数据库**：崩溃后可能重复发布或覆盖新状态。
- **失败时重置共享工作区**：会删除诊断证据并影响其他任务。

## 影响

同一项目的最终集成发布需要串行化，但实现、测试和只读审查仍可并行。临时 worktree 和保留证据会占用额外磁盘空间，由后续可恢复清理策略管理。
