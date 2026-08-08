# SSSF Alpha 本地运行

SSSF Alpha 是本地有状态 Daemon 与浏览器控制台。先确保 `SSSF_PI_PATH` 指向可执行的真实 Pi CLI（默认命令为 `pi`），然后在仓库根目录运行：

```bash
SSSF_PI_PATH=/absolute/path/to/pi pnpm alpha:dev
```

打开 `http://127.0.0.1:5173`。浏览器固定连接 `http://127.0.0.1:4777`，不需要查询参数，也不会静默替换为 mock 数据。Daemon 默认把 SQLite 写入 `tmp/product/alpha/factory.sqlite`，会话写入 `tmp/product/alpha/sessions/`，任务 worktree 写入 `tmp/product/alpha/worktrees/`。可分别用 `SSSF_DAEMON_DB`、`SSSF_DATA_DIR` 和 `SSSF_WORKTREE_ROOT` 覆盖这些位置。

只审查前端基线时，可以只启动 Web：

```bash
pnpm --filter @sssf/web dev
```

然后打开 `http://127.0.0.1:5173/?preview=1`。`preview=1` 是明确选择的浏览器内存预览数据，所有导航、表单、任务动作和主题设置都可交互；它不会成为真实入口的静默 fallback，移除参数后仍只连接本地 Daemon。

## 操作流程

1. 在“项目”入口添加包含 `.git` 的本地仓库；Pi 在任务 worktree 中遵循项目的 `AGENTS.md`，SSSF 不会向项目写入自身配置。
2. 在项目工作流中创建、导入或编辑线性工作流。每一步选择已有 Pi Profile、模型和思考等级，并配置提示词、权重、人工确认和前序交接。
3. 创建任务并选择目标分支。SSSF 创建一个任务分支和一个专属 worktree，每一步启动独立 Pi session，并把选中的前序总结和产物路径传入下一步。
4. 需要人工确认、Agent 阻塞、中断和待交付任务会出现在“需要我处理”。人工确认后才继续相应步骤。
5. Daemon 重启后保留 SQLite 状态。启动前仍为运行中的步骤会标记为“已中断，等待恢复”；用户恢复时优先续接原 session ID，无法续接时才根据已保存上下文创建恢复 attempt。已经停在人工确认点的任务保持该状态。
6. 最后一步结束后检查统一交付摘要。SSSF 不自动合并；只有用户明确点击合并，任务分支才会合并到目标分支。冲突会停止合并并保留 worktree。

界面进度和“已验证”内容均为 **Agent-reported（Agent 报告）**：SSSF 解析 Agent 的进度协议并计算加权百分比，记录 Agent 报告执行过的验证，但 Alpha 不独立重跑或裁决项目质量门禁。

可用 `pnpm alpha:verify` 运行完全离线、确定性的三会话 golden path；它使用临时真实 Git 仓库、SQLite、session 目录、worktree 和 Pi RPC fixture，不调用模型或第三方服务。

## Alpha 明确不包含

- Electron 桌面壳；
- Pi 源码下载和深度嵌入；
- 在 SSSF 中重新配置 Pi provider、工具或技能；
- 单任务 DAG、条件分支和步骤级并行；
- 单任务内部多个 worktree；
- 平台级质量门禁与独立验证引擎；
- Docker 沙箱平台；
- 副作用账本、租约和复杂 fencing；
- 自动合并目标分支；
- 自动部署或通用 CI/CD；
- 工程知识库和 `explain-change`。
