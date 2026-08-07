# 阶段 0 架构原型证据

`p1.json` 到 `p4.json` 是首次通过对应原型后提交的脱敏证据摘要。原始日志保存在被 Git 忽略的 `artifacts/stage0/<prototype>/<runId>/`。

每份摘要必须绑定产生证据的稳定提交。修改对应原型、`packages/prototype-kit`、质量策略或锁文件会使证据过期，必须重新运行原型。

`commands` 和 `artifacts` 均不得为空。每条 command 用 `expectedExitCodes` 声明成功条件，因此故障注入可以把预期的非零退出码记录为成功；顶层 `status` 必须与所有 command 退出码和 assertions 的结果一致。

聚合验证命令：`pnpm prototypes:verify`。
