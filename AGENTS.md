# AGENTS.md

本仓库文档只服务于 AI 编码智能体。实现现状以代码、配置、测试和脚本为准。

## 全局硬规则

- TypeScript 必须保持完整类型安全。不得用显式 `any`、非空断言、双重类型断言、`@ts-ignore` 或 `@ts-nocheck` 绕过错误。
- `@ts-expect-error` 只允许出现在 `*.type-test.ts` 中，并且必须说明预期错误的原因。
- 不得关闭或降低 TypeScript 严格选项，不得缩小类型检查、构建、Lint 或依赖检查的覆盖范围。
- 外部输入必须从 `unknown` 开始，在文件系统、SQLite、Pi RPC 和 HTTP 边界进行运行时校验。
- 默认测试必须确定性、离线；真实 Pi、模型或第三方服务测试必须显式选择。
- 门禁失败时不得声称代码已经完成或可以交付，也不得以“历史错误”为由跳过。

## 代码交付门禁

开发过程中可以按需运行与当前变更相关的检查，不要求每次修改后重复执行完整门禁。

准备交付代码前，必须对最终代码状态在仓库根目录执行：

```bash
pnpm check
```

该命令必须依次通过：

```bash
pnpm typecheck
pnpm lint
pnpm lint:imports
pnpm test
pnpm build
```

其中 `pnpm lint` 还会执行 `tooling/quality/check-policy.ts`，检查类型安全规则、TypeScript 配置、源码覆盖范围和根门禁脚本未被削弱。

完整门禁通过后如果代码再次发生变化，交付前必须重新执行 `pnpm check`。
