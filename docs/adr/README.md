# 架构决策记录

本目录保存影响 SSSF 核心可靠性、安全边界和可审计性的架构决策。

| ADR | 状态 | 验证门禁 |
|---|---|---|
| [ADR-0001：持久化副作用执行与崩溃恢复](0001-durable-side-effect-execution-and-recovery.md) | 提议 | P1 |
| [ADR-0002：不可信仓库的执行隔离边界](0002-untrusted-repository-sandbox-boundary.md) | 提议 | P2 |
| [ADR-0003：并行 Git 集成与故障恢复](0003-concurrent-git-integration-and-recovery.md) | 已接受 | P3 |
| [ADR-0004：不可变运行输入与版本谱系](0004-immutable-run-inputs-and-lineage.md) | 提议 | P4 |
| [ADR-0005：TypeScript 类型安全与交付门禁](0005-typescript-type-safety-and-delivery-gate.md) | 已接受 | 阶段 0 起强制执行 |

状态规则：

- **提议**：方向已经进入评审，但尚未通过对应原型，不得作为已解决的实现前提。
- **已接受**：决策已获明确确认；需要原型的决策还必须具备可重复证据，限制和主设计文档已经同步更新。
- **已替代**：后续证据推翻原决策；保留原文，并链接替代它的新 ADR。

ADR 不通过原地改写隐藏历史。状态变化、验证证据和替代关系必须保留在 Git 历史中。
