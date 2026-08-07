# SSSF Product Fast Track Plan

- 日期：2026-08-06
- 基线：`main` at `002319933031d7095404fe781c231d328d3ac915`
- 目标：优先交付真实可运行的本地单用户 Alpha，并以并行能力流完成 Stage 1–8 的最小产品闭环。
- 首个可见里程碑：真实仓库 → 创建任务 → 确认合同 → Pi 执行 → 隔离 worktree → 质量门禁 → 轨迹、diff 与交付。

## 不可牺牲约束

- SSSF 一方代码只使用严格类型安全的 TypeScript/TSX，所有外部输入在运行时解码。
- 每次交付通过完整 `pnpm check`；应用、包、测试和工具均在同一门禁内。
- 副作用前持久化意图；未知结果不自动重放；Worker 不直接写中央数据库或共享 Git ref。
- 不可信执行使用已验证的严格 Docker 后端，缺少资格条件时 fail closed。
- Run 输入不可变；事实只追加、投影可重建；共享 Git 发布使用单写、CAS 与 fencing。
- 每个 worktree 使用独立 pnpm store、`node_modules`、TMP、SQLite、artifact 和进程前缀。
- 实现者不能审查自己的代码。每项能力进行需求符合性与代码质量审查，整波完成后再做集成审查。
- 所有 reviewer prompt 必须逐字包含：

  > “你只能发现并上报真正在真实场景会出现的问题或者明确违反设计的问题, **你不能** 上报任何钻牛角尖的或者只存在于理论中的问题”

## 可接受的 Alpha 收缩

- 首轮只保证当前 macOS arm64、Node 与预载 Docker/Colima 指纹。
- 首个原型只支持一个已配置的 Pi provider/model 路径和一个标准开发工作流。
- 浏览器 React UI 先行；Electron 在第二波作为薄壳接入。
- 数据库只支持 forward-only migration；Alpha 前允许用明确命令重建开发数据库，不支持旧 Python 数据导入。
- `outcome_unknown` 先提供人工接受、放弃或安全重试，不开发通用自动补偿平台。
- 工作流编辑器先使用节点列表、依赖关系和属性表单，不实现复杂画布。
- UI 先保证中文、主路径键盘操作、浅色/深色和关键视口，不追求完整动画或视觉系统。

## Phase F：产品基础冻结

分支 `product/foundation` 只建立所有并行流必须共享的最小合同：

- 根质量策略覆盖 `apps/**`，保留 Stage 0 原型门禁。
- `packages/shared`：稳定 ID、协议版本、错误与命令/事件 envelope。
- `packages/domain`：Task、Run、Phase、DurableOperation、EffectReceipt、Lease 和 Event 的最小运行时 Schema。
- 包依赖边界：`shared` 不依赖其他一方包；`domain` 只依赖 `shared`；应用不得导入原型。
- 不实现数据库、Daemon、Pi、Git、HTTP、React 或 Electron 行为。

基础通过 `pnpm check`、独立需求审查与代码质量审查后，冻结 `PRODUCT_FOUNDATION_OID`。后续所有产品 worktree 必须从该 OID 创建。

## Wave A：真实单任务端到端原型

| 分支 | 独占实现范围 | 主要交付 |
|---|---|---|
| `product/core-runtime` | `apps/daemon/**`, `packages/persistence/**` | SQLite、迁移、Daemon 生命周期、事件/投影、operation ledger 与恢复 |
| `product/pi-execution` | `apps/supervisor/**`, `packages/pi-runtime/**`, `packages/execution/**` | Pi Worker、类型化工具请求、监督进程、严格 Docker、单 worktree 执行 |
| `product/contract-lineage` | `packages/config/**`, `packages/policy/**`, `packages/orchestrator/**` | 前置决策、执行合同、配置快照、RunManifest 和单工作流编排 |
| `product/web-shell` | `apps/web/**`, `apps/desktop/**` | 浏览器产品壳、项目/任务/运行/审查主路径；Electron 只保留第二波接入点 |
| `product/trace-delivery` | `packages/observability/**`, `packages/delivery/**` | 事件查询/订阅、暂停终止、diff、审查结论和任务分支交付 |
| `product/alpha-integration` | 仅中央组合、共享依赖收敛、E2E 与交接文档 | 每 6–12 小时吸收稳定 OID，连接真实端到端链路 |

各能力包导出注册器或 adapter；开发分支不得修改中央 Daemon/Web 组合文件来私接功能。中央组合只在 integration 分支完成。

### Wave A 验收

1. 从浏览器添加一个真实本地 Git 仓库并创建任务。
2. 生成并由本地用户确认最小执行合同和不可变 RunManifest。
3. 启动真实 Pi Worker，在独立 worktree 产生代码修改。
4. 至少一个可写工具操作经过持久化账本、监督进程和严格执行器。
5. 页面实时显示阶段、Agent、工具、门禁事件和最终 diff。
6. 运行仓库质量门禁并生成任务分支；不直接覆盖用户目标分支。
7. 在 Daemon/Worker/监督进程至少一个真实崩溃点后恢复到可解释状态。

## Wave B：并行、多项目与产品能力补齐

| 分支 | 独占实现范围 | 主要交付 |
|---|---|---|
| `product/workspace-integration` | `packages/workspace/**` | 多 worktree、检查点、集成协调、CAS、冲突和恢复 |
| `product/knowledge` | `packages/knowledge/**` | 已批准决策记忆、基础变更解析和 `explain-change` |
| `product/workflow-ui` | `packages/workflow/**`, `apps/web/src/features/workflows/**`, `apps/web/src/theme/**` | 工作流版本、表单式编辑、主题与关键视觉回归 |

Wave A 原分支转入修复和加固。Electron 薄壳、项目中央档案和多项目切换由 `product/web-shell` 完成。

### Wave B 验收

- 两个真实 workstream 并行修改并经单写集成协调器发布。
- 冲突、CAS loser 或进程退出不会污染用户分支，并保留可恢复诊断。
- 已批准工程决策可进入后续 RunManifest；变更报告可追溯到提交、任务和决策。
- 用户可编辑、版本化并运行一个工作流；关键页面支持浅色/深色和三个视口。

## Wave C：Alpha 收口

- 合并到独立 Alpha integration worktree，不直接合并 `main`。
- 完成 forward-only migration、资源回收、启动/退出、错误路径和安装说明。
- 运行完整 `pnpm check`、真实端到端流程、崩溃恢复、Docker/Git/SQLite hygiene 和整分支双审查。
- 只在用户验收首个 Alpha 后合并 `main`。

## 集成协议

- 每个交接必须是干净、不可改写的 commit OID，并附测试命令、结果与已知限制。
- 共享合同变化先进入 foundation 的后继 contract commit；不得在业务分支复制私有类型。
- Integration 每 6–12 小时合并一次已通过本包测试的稳定 OID，尽早发现契约漂移。
- 发生跨范围冲突时回原分支修复；integration 不通过临时复制或降低类型约束掩盖问题。
- Wave A 和 Wave B 各自完成后重新运行全部历史 Stage 0 门禁，确保产品代码没有破坏已接受架构结论。

## 目标时间

- Phase F：1–2 天。
- Wave A：基础冻结后 4–6 天，交付真实端到端原型。
- Wave B：再用 5–7 天补齐 Stage 4、7、8 和 Electron/多项目能力。
- Wave C：3–5 天收口 Alpha。

时间目标依赖并行会话持续运行、接口冻结后不做大范围产品改向，以及当前本机 Docker/Pi 环境保持可用。
