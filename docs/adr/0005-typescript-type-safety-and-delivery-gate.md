# ADR-0005：TypeScript 类型安全与交付门禁

- 状态：已接受
- 日期：2026-08-06
- 决策范围：SSSF 一方代码、架构原型、静态检查、运行时类型边界和交付资格

## 背景

SSSF 将长期由用户自行维护，并计划与本地 Pi 扩展体系共同演进。两套系统共享 TypeScript 技术栈可以降低上下文切换、重复基础设施和 AI 生成代码的维护成本。

仅把文件扩展名改成 `.ts` 或启用 `strict` 不足以形成类型安全：显式 `any`、非空断言、类型抑制、未经校验的 JSON 或 IPC 数据，以及 Agent 自行跳过检查，都会让编译期类型失去约束力。SSSF 还负责产生和交付代码，因此必须把静态检查作为系统强制执行的交付资格，而不是开发者约定。

本决策参考 2026-08-06 本地 `~/.pi/agent` 的已实施基线：

- `tsc --noEmit` 严格项目检查。
- `strict`、`exactOptionalPropertyTypes`、`noUncheckedSideEffectImports`、`noUncheckedIndexedAccess`、`noImplicitReturns`、`noFallthroughCasesInSwitch` 和 `useUnknownInCatchVariables`。
- Biome 零警告，禁止显式 `any`、非空断言和聚焦测试。
- dependency-cruiser 检查循环、无法解析导入、未声明依赖和生产/测试边界。
- 单一 `check` 命令串联类型检查、Lint、依赖检查和测试；失败、超时或跳过均不可交付。

SSSF 在该基线上增加 Monorepo 分层、运行时 Schema、构建检查、提交绑定证据和质量策略防自我降级。

## 决策

### 代码范围

- SSSF 的一方应用代码、测试、架构原型、数据库迁移和开发工具逻辑全部使用 TypeScript/TSX。
- 不新增 JavaScript、Python 或 Shell 实现文件。声明式 JSON、Markdown、样式和资源文件不能承载应用逻辑。
- 数据库迁移写成 TypeScript 模块，并通过类型安全的数据库 Schema 与查询层执行。
- 生成代码和第三方代码保持隔离；其数据或类型进入一方边界时必须校验。
- 该约束不限制 SSSF 管理的外部项目语言。外部项目使用自身项目档案定义的质量门禁。

### 编译器基线

根 TypeScript 配置至少启用：

```json
{
  "strict": true,
  "exactOptionalPropertyTypes": true,
  "noUncheckedSideEffectImports": true,
  "noUncheckedIndexedAccess": true,
  "noImplicitReturns": true,
  "noFallthroughCasesInSwitch": true,
  "useUnknownInCatchVariables": true,
  "noImplicitOverride": true
}
```

所有 workspace package 继承同一基线，只能增加约束，不能覆盖为 `false`。`skipLibCheck` 可以用于跳过第三方声明内部检查，但不得排除一方源码、工作区 package 或生成的一方声明。

### 类型纪律

- 一方代码禁止显式或隐式 `any`、非空断言、`@ts-ignore` 和 `@ts-nocheck`。
- `@ts-expect-error` 只允许用于专门的负向类型测试，必须写明预期原因；生产代码不允许使用。
- 禁止 `as any`、双重断言等绕过方式。必要的第三方类型适配限制在最小边界，并同时提供运行时验证和测试。
- IPC、SQLite 记录、配置、JSON、文件系统输入、Pi 事件和外部 API 响应从 `unknown` 开始，通过单一来源 Schema 解码后进入领域层。
- Schema 同时生成或推导静态类型，禁止分别维护可能漂移的接口与验证规则。
- 状态机、协议和领域事件使用判别联合，分支处理进行 `never` 穷尽检查。
- package 依赖规则禁止循环、无法解析导入、未声明依赖、生产代码引用测试代码和跨越架构层级的导入。

### 统一门禁

仓库根命令固定为：

```text
pnpm check
  ├─ pnpm typecheck
  ├─ pnpm lint
  ├─ pnpm lint:imports
  ├─ pnpm test
  └─ pnpm build
```

- `typecheck` 对完整 Monorepo 执行无输出严格类型检查。
- `lint` 使用 Biome 或等价工具，所有警告按错误处理。
- `lint:imports` 验证依赖解析、声明、循环和 package 分层。
- `test` 包含运行时 Schema、类型边界、公共协议和回归测试。
- `build` 从干净输入验证桌面端、Web、守护进程、监督进程和所有 package 可构建。

`pnpm check` 是 SSSF 一方代码统一且不可拆分的代码质量交付入口。它不替代执行合同、安全、架构原型、审查或人工验收门禁。任一子命令失败、超时、取消、跳过或产生警告，整体结果均为失败。自主策略和 Agent 指令不能绕过或降级该结论。

### 证据绑定

门禁只能对稳定提交运行，并保存：

- 提交哈希与工作树干净状态。
- `QualityGatePolicyVersion` 与 `RunManifest`。
- 锁文件、TypeScript 配置、Lint 和依赖规则哈希。
- Node.js、pnpm、TypeScript 和检查工具版本。
- 环境指纹、命令、开始结束时间和退出码。
- 标准输出摘要、完整日志哈希和各子门禁结果。

源代码、锁文件、门禁策略、工具版本或环境指纹变化后，旧证据立即失效。Agent 的自然语言总结不能替代机器证据。

### 防止门禁自我降级

`tsconfig`、Biome 配置、依赖规则、根 `package.json` 中的 `check` 脚本和 Schema 基础设施属于质量策略。修改这些文件必须在前置合同中单独列出。

修改质量策略的任务：

1. 保存任务启动时的起始策略、工具链和基线提交检查证据。
2. 使用拟议新策略检查候选提交。
3. 若策略包含规则放宽，候选提交还必须通过起始策略。
4. 若工具链升级导致两套策略无法检查同一提交，明确展示不可比较项，并分别提供基线提交的起始策略证据与候选提交的拟议策略证据。
5. 展示规则差异、放宽项和影响范围，获得用户明确批准后，才能把新策略作为未来运行基线。

当前任务不能仅靠自己修改后的宽松策略为自己放行。

## 交付语义

- 自动提交可以创建用于恢复的“未验证检查点”。
- 未验证检查点只能进入隔离的临时集成尝试，不能发布为共享集成结果，也不能创建 PR、合并或进入交付验收。
- 完整 `pnpm check` 必须在干净的集成 worktree 对最终提交运行。
- 门禁失败时保留提交、日志和证据，任务进入自动修复或人工处理；不得把“没有运行”显示为“通过”。

## 放弃的方案

- **只使用 TypeScript，不强制静态门禁**：仍可通过 `any`、断言和抑制绕过。
- **只运行 `tsc`**：无法检查依赖边界、聚焦测试、规则豁免和完整构建。
- **只依赖 Git Hook 或远程 CI**：Hook 可跳过，本地单用户产品也不应依赖外部控制平面。
- **让 Agent 根据风险决定是否检查**：与可自定义自主程度混合后，会让质量底线漂移。
- **运行时直接信任 TypeScript 类型**：类型在编译后消失，不能保护 IPC、数据库和外部输入。

## 验收条件

- 阶段 0 的四个架构原型自身通过统一 `pnpm check`。
- 测试夹具证明 package 无法关闭根严格选项。
- 静态检查夹具分别拒绝 `any`、非空断言、类型抑制、双重断言、循环依赖和越层导入。
- Schema 测试证明畸形 IPC、数据库和配置输入在领域层之前被拒绝。
- 交付状态机拒绝失败、超时、取消、跳过、过期或与提交不匹配的门禁证据。
- 修改质量策略的测试证明当前任务不能使用自我放宽后的规则单独通过，工具链升级路径保留前后独立证据和不可比较项。

## 影响

严格基线会增加初始适配成本，尤其是第三方库、Electron 边界和复杂泛型。该成本在开发阶段显式出现，避免把不确定性转移到 Agent 并发执行、崩溃恢复和后续自维护中。
