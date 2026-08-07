# ADR-0004：不可变运行输入与版本谱系

- 状态：Accepted
- 日期：2026-08-06
- 决策范围：执行合同、中央配置、运行时干预、审计与恢复

## 背景

SSSF 允许在任务运行时编辑全局或项目配置、修改合同和调整任务范围。如果运行直接读取“当前配置”，同一次执行的前后阶段可能使用不同模型、权限、工作流或工程记忆，历史事件也无法准确解释当时为何允许某个操作。

另一方面，用户需要随时干预。不可变不能等同于禁止修改，而应把修改表示为新版本和新运行，并保留显式继承关系。

## 决策

把 `Run` 定义为一次绑定不可变输入的执行尝试。任务是长期目标，可以包含多个具有父子关系的运行。

P4 固定以下已测语义：

- 配置、执行合同、工作流、自主策略、质量策略和工程记忆使用内容寻址的不可变版本；持久化读取时重新验证内容哈希。
- 每个运行绑定一个不可变 `RunManifest`，执行事件只从该 Manifest 解析输入，不读取“当前配置”补写历史。
- 保存编辑只发布新版本，不修改已有版本、Manifest、Run 或事件，也不会隐式创建后代。
- 采用编辑必须由本地用户确认，并从父运行拥有且无未解决副作用的 checkpoint 显式创建 child run；确认时间必须严格晚于父运行创建时间和 checkpoint 事件时间。
- `RunAmendment` 固定父/子 Run、父/子 Manifest、checkpoint、原因和精确 `changedRefs`；声明的差异必须与固定 Manifest 槽位的实际差异逐项完全一致，未选择的引用和源提交保持不变。
- amendment 使用稳定 idempotency key；事务提交后响应丢失时，同请求重试返回同一 child run 和 amendment。
- 工程记忆 Manifest 引用必须指向 schema V1、`design-approved` 的 `engineering-integration` 版本，并由持久化的 `engineering-memory-confirmed` 事件确认同一版本、Run、经内容哈希验证的 Manifest、确认人和确认时间。
- child amendment 实际采用的质量策略必须是 schema V1，且由父运行上更早持久化的 `quality-policy-confirmed` 本地用户事件确认同一份严格策略正文；Store、运行服务和只读审计共用该确认链规则。
- 版本、Manifest、Run、amendment 和事件表只允许追加；事件始终绑定所属运行的 Manifest，全图审计只读验证内容哈希、父子边、精确 Manifest 差异、checkpoint、确认链和事件绑定。

### RunManifest

每次运行启动前创建内容寻址的 `RunManifest`，P4 已验证其包含：

- 项目配置版本
- 执行合同版本
- 工作流版本
- 自主策略版本
- 质量策略版本
- 工程决策记忆版本集合
- 源提交 OID

Manifest 创建后不可修改。所有阶段、Agent 会话、工具操作、策略结论、提交和产物事件都引用 `runId` 与 `runManifestId`。

### 修改语义

- 编辑全局或项目配置只创建新版本，不影响已启动运行。
- 修改执行合同创建新的合同版本，不覆盖旧合同。
- 若用户不把修改应用到当前任务，旧运行继续使用旧 Manifest，新版本只供未来运行选择。
- 若用户选择应用，系统从父运行已有的安全 checkpoint 创建新的子运行和新 Manifest。
- 子运行及其 `RunAmendment` 记录 `parentRunId`、父子 Manifest、`checkpointId`、精确 `changedRefs` 和创建原因。

## 版本链展示与查询

系统必须能从任意事件反查：

```text
事件 → Run → RunManifest
              ├─ 执行合同版本
              ├─ 项目配置版本
              ├─ 工作流、自主策略与质量策略版本
              ├─ 工程决策记忆版本
              └─ 源提交 OID

子 Run → 父 Run → RunAmendment → 继承检查点
```

界面可以把谱系聚合为一个任务，但必须清楚显示每次运行的边界、变更原因和实际版本，不能把不同运行合并成一条看似连续且配置不明的执行记录。

## 待后续验证（不属于本次 Accepted 范围）

以下是产品意图，不是 P4 已建模或实测的 Accepted 语义：

- 创建 child run 前暂停或结束旧运行，以及追加“已暂停”“已终止”或“已替代”等生命周期事件。
- child run 对产物引用的继承协议，以及旧运行可变内存、工具状态等瞬时状态的隔离或迁移规则。
- 在 Manifest 中增加插件版本和项目档案的独立引用，并支持从事件反查这些专用数据。

这些语义需要在相应产品模型和持久化 schema 明确后另行验证；本次 Accepted 只覆盖 P4 原型实际记录并审计的版本引用、源提交、checkpoint 和运行谱系。

## P4 原型结果

机器可读证据见 [`docs/prototypes/evidence/p4.json`](../prototypes/evidence/p4.json)。该证据绑定 integration source commit `86eb59e7cd6887ffa9dafdca14f65813171f0aeb` 和运行 `6c983d1e-7185-4bfe-a497-f2cd3b41e2c6`，运行 10 次完整的十场景矩阵，并保留数据库副本、完整事件流和命令输出供离线复核。证据报告的 SHA-256 为 `0c86d49bf4d48d2f543e4738e39deeeaa4c58db8abc42338bfd24c6b59fbb408`，策略 SHA-256 为 `22be619f4837faa48c1843533d304b204a7fd336af11cecf7466cecee70cdd08`。220 个原始产物逐项哈希匹配，根目录为 `/Users/panyanweng/Desktop/sssf-stage0-worktrees/integration/artifacts/stage0/p4/6c983d1e-7185-4bfe-a497-f2cd3b41e2c6/`。

测量覆盖：

1. 创建配置或合同 V2 但不应用时，R1 的前后事件仍绑定 M1 和 V1，且不产生 child run。
2. 在安全 checkpoint 应用配置及合同时，创建 R2/M2，只有明确选择的引用变化，父边、checkpoint 和原因完整。
3. 每个场景先从独立、空记忆 bootstrap run 持久化工程记忆确认，再发布并绑定合法 schema V1；R1 保持无父节点。Store、只读 audit 和证据检查共用完整版本 envelope 规则，通用文本、非工程域、非 V1、未确认、确认事件缺失或重绑定的记忆均被拒绝或审计失败。
4. 10/10 个质量策略采用样本都从保留 SQLite 重建完整版本、确认事件、父运行和 Manifest，并通过共享 applied validator 与 child-root audit。Store 事务和 R1/R2-root audit 会拒绝 schema V2、通用正文、确认缺失/损坏/重绑/跨运行/过晚的实际采用目标。
5. child run 事务提交后强制 `SIGKILL`，相同 idempotency key 重试返回同一 R2 和 amendment，不产生重复边。
6. Store 和只读 audit 共用同一精确 Manifest 差异规则；该规则也从 child R2 根加载实际入边。只读 audit 要求每个有父节点的审计运行（包括审计根）恰有一条哈希及行/正文一致的 incoming amendment，并拒绝边缺失、损坏、源 OID 漂移、漏报、多报、重复、错类型和空操作差异。
7. 运行创建和只读 audit 都先按 parent、事件类型和 `checkpointId` 识别候选，再要求唯一候选具有严格且安全的 payload；同 ID 的缺失或额外安全字段不会被静默过滤。确认时间还必须严格晚于父运行与 checkpoint；等时、倒序和重绑定时间线被拒绝。
8. 离线确认查找完整解码确认运行的确切 Manifest，验证 canonical JSON、正文 schema、内容 ID 和行/正文时间；篡改 bootstrap Manifest 会使正式 R1 审计失败，而不会把 bootstrap 递归纳入 R1 谱系。
9. 服务重启前后的 audit、graph hash 和 content hashes 一致；篡改版本正文、事件 Manifest 或 amendment 父节点均产生稳定审计错误码。
10. 保留的 220 个原始文件与报告逐项哈希一致：100 个场景数据库、100 个与数据库完整事件表逐事件相等且包含 bootstrap 确认的事件流、3 个篡改数据库、6 个命令日志、10 个场景摘要和 1 个工作负载摘要。

## 接受条件与结果

- 已通过：旧运行的所有事件始终引用 V1 Manifest，运行中没有隐式漂移。
- 已通过：应用修改后产生不同 `runId` 和 Manifest，且父运行、amendment、检查点关系完整。
- 已通过：新旧 Manifest 的内容哈希可复现，引用的所有版本均存在且不可变。
- 已通过：schema V1 工程记忆来自已持久化的设计批准确认链，确认运行的 Manifest 内容完整有效，bootstrap run 不成为 R1 的谱系父节点。
- 已通过：child 实际采用的 schema V1 质量策略来自父运行上更早持久化的本地用户确认链；Store 与 R1/R2-root audit 独立重验完整版本、事件、Run/Manifest 绑定和时间。
- 已通过：`changedRefs` 与父子 Manifest 的固定槽位差异完全一致，源提交不漂移；从 child 根开始的审计要求并验证唯一、完整的实际入边。
- 已通过：checkpoint 候选按最小身份字段 fail closed，畸形同 ID 事件会造成歧义或无效，而缺少 `checkpointId` 的无关事件不计入；确认时间严格晚于父运行创建时间和所引用 checkpoint 的事件时间。
- 已通过：崩溃恢复不会创建两个子运行；重复恢复请求返回同一谱系结果。
- 已通过：审计能解释事件使用的配置、合同、策略、工程记忆和源提交，并检测三类持久化篡改。

## 放弃的方案

- **运行时读取最新配置**：历史不可复现，权限可能在无明确边界时变化。
- **原地修改合同并继续同一 Run**：无法区分变更前后的责任和证据。
- **只在事件中保存配置名称**：名称可重用，不能证明实际内容。
- **复制旧运行全部内存到新运行**：可能继承未确认副作用和不可审计的瞬时状态。

## 影响

一次用户任务可能产生多个 Run，数据模型和界面必须支持谱系。该复杂度换来可复现、可解释的恢复与权限审计，也是“随时干预”不破坏历史真实性的前提。
