# P4 整分支审查修复设计

- 日期：2026-08-06
- 分支：`stage0/p4-run-lineage`
- 新 foundation：`9b3a4c6ef701af35a0536e10ee2a5728c64988ff`
- 范围：关闭 P4 整分支审查的三个剩余 Important，并重生成 P4 evidence

## 目标与边界

本次修复必须让 P4 能离线证明三件事：每个 Manifest 绑定的工程记忆具有合法内容域和持久化人工确认；child Manifest 的完整输入差异与 amendment 的 `changedRefs` 精确一致；child 的确认与创建时间严格晚于 parent 和恢复 checkpoint。

不修改 `packages/prototype-kit`、`tooling/quality` 或 `tooling/prototypes`。不增加 UI，不扩展为通用运行时框架，不运行孤立分支无法满足的聚合 `pnpm prototypes:verify`。

## 设计一：合法的 V1 工程记忆确认链

每个 fresh scenario database 先创建一个同项目的 bootstrap confirmation run。其 Manifest 的 `engineeringMemory` 为空，因此没有内容哈希循环。系统随后在该 run 上追加 `engineering-memory-confirmed` 事件，事件 payload 固定：

- `actor: "local-user"`
- 与事件时间一致的 `confirmedAt`
- `domain: "engineering-integration"`
- `status: "design-approved"`
- 明确的 `subject` 与 `decision`

`VersionService.publishDraft()` 使用该持久化事件 ID 发布合法 V1 engineering-memory。正式 M1/R1 再引用这个 V1。bootstrap run 不成为 R1 的 lineage parent；它只提供全局工程记忆的确认记录，避免改变 R1→R2 的核心父子模型。

Manifest 写入边界验证每个 engineering-memory 引用的内容域与确认事件。离线 audit 对引用的 memory 重做同一验证，包括确认事件内容 ID、行/正文一致性、run/Manifest 绑定和 payload 匹配。错误域、缺失确认或不匹配确认都使 Manifest 写入失败或 audit invalid。

保留的 raw event stream 覆盖数据库中的完整事件集合，包括 bootstrap confirmation；这使数据库副本与事件流仍可逐条离线比对。

## 设计二：精确 Manifest delta

增加一个纯函数作为唯一 delta 规则，由 storage boundary 和 offline audit 共用。它比较 parent/child Manifest 并要求：

- `projectId` 与 `sourceCommitOid` 不变；
- 五个标量版本槽逐槽比较；
- `engineeringMemory` 长度和顺序保持，按槽比较；
- 实际变化集合与 `changedRefs` 一一对应；
- 不允许 no-op、重复槽、错误 kind 或未声明变化。

Store 在原子写入 child aggregate 前执行该规则。Audit 对图内边以及以 child 为审计根时的 incoming edge 都读取父子 Manifest 并执行同一规则。`createdAt` 不属于版本引用 delta，继续由时间规则单独验证。

## 设计三：checkpoint 与 child 时间顺序

`RunService` 获取实际 checkpoint 事件，而不是只返回布尔结果。创建 child 前要求：

- `confirmedAt` 严格晚于 parent `createdAt`；
- `confirmedAt` 严格晚于 checkpoint event `createdAt`；
- checkpoint 唯一、属于 parent，且 `unresolvedSideEffect` 为 false。

Audit 对持久化 amendment 重做同一时间比较。相等或倒序时间均报告稳定审计错误，不能被判为有效 lineage。以 child 为审计根时，audit 从只读 snapshot 读取 incoming parent 和 checkpoint，不修改数据库。

## 错误处理与事务

所有新增验证在写入 child run/amendment 前完成；失败不能留下部分 Manifest、run 或 amendment。现有 `BEGIN IMMEDIATE` 原子事务、append-only triggers、idempotency key 和 crash retry 语义保持不变。Audit 始终只读、返回有界 issue 集合，不修复数据。

## 测试与证据

实现严格采用 RED→GREEN：

1. baseline generic/unconfirmed memory 在 Manifest 写入和 audit 中失败；合法 bootstrap confirmation 成功。
2. 未声明 ref/source OID 漂移在 Store 和 audit 中失败；精确 delta 与 subtree incoming edge 成功。
3. confirmation 早于或等于 parent/checkpoint 时 RunService 拒绝，重哈希后的倒序数据库被 audit 检出。
4. 现有 crash retry、10×10 matrix、caller/default artifact ownership 与 tamper tests 保持通过。

实现提交干净后删除旧 ignored raw root，重新运行真实 10×10 prototype，生成新的 run ID、100 SQLite、100 个完整事件流和 `p4.json`。文件布局保持 220 个 raw artifacts；直接验证公共 EvidenceReport schema、实际文件集合及全部 SHA-256，再更新 ADR 的 measured semantics。最后运行 P4 package tests/build、`pnpm check`、shared-foundation guard、`git diff --check`、严格 TypeScript 和残留检查，并进行独立需求/质量复审与整分支双审。
