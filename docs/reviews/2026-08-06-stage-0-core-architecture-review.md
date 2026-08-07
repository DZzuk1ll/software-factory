# Stage 0 核心架构证据评审

- 日期：2026-08-06
- 评审范围：Stage 0 TypeScript 基座、P1–P4、集成门禁与证据链
- 当前结论：四项 machine-readable invariant 均为 `passed`，aggregate verifier 接受全部 provenance；建议用户接受本次 Stage 0 结果，并保留下述产品阶段限制
- 决策状态：等待用户明确决定；主设计文档仍为“产品设计确认，核心架构评审中”

## 冻结输入与集成提交图

Foundation OID 为 `9b3a4c6ef701af35a0536e10ee2a5728c64988ff`。四个原型分支均包含该提交，集成分支没有 reset、rebase、squash 或 force-update。

| 输入 | 最终 OID | Integration merge OID | 冲突 |
|---|---|---|---|
| P1 | `cbf183ae16dad25088034a90b45d710f910b7545` | `cf77fd6c414b623428c27b73537d1168cfd354de` | 无 |
| P2 | `b12c7e8356d610a628cb54921d318e7b414fae0d` | `95571e5e536cd24afda9e32378362b2dc0351a30` | 无 |
| P3 | `c91e15e321e02749464fe11968ca159e7b0b1e0e` | `2280c69bc367753da5e7a3ef389f4d6c1a1fc1bd` | 无 |
| P4 初次冻结 | `8352e685d97f9776dd13192fb37e9a1dea0a1380` | `29365faaa63d1811ec2c456c38f30eb399aed37b` | 无 |
| P4 干净环境修复后的最终输入 | `44015f7fdbd6c0703b6e6c881c8641abadfac550` | `e9e6d4a65a04957062571d4a1b090269fba118c9` | 无 |

`e9e6d4a65a04957062571d4a1b090269fba118c9` 是全部实现合并完成的 integration OID。按 provenance 协议，四份 evidence 随后在各自干净 source commit 上串行生成并提交：P1 `e9e6d4a...` → evidence commit `657c51bc...`；P2 `657c51bc...` → `df519d20...`；P3 `df519d20...` → `86eb59e7...`；P4 `86eb59e7...` → `f58e7fc1...`。证据与 ADR 完成后的 integration OID 为 `f58e7fc1817bcfb06071bd1b10693b69f9fbcc17`。

评审包提交的 OID 不能自引用；本文件绑定的 evidence-complete parent 是 `f58e7fc1817bcfb06071bd1b10693b69f9fbcc17`，评审包提交 OID 在最终交接中单独报告。

## 工具链与环境指纹

| 项目 | 值 |
|---|---|
| OS | Darwin `25.4.0`, `arm64` |
| Node.js | `v26.5.1` |
| pnpm | `11.20.0` |
| TypeScript | `5.9.3` |
| Biome | `2.5.6` |
| dependency-cruiser | `18.1.1` |
| Vitest | `4.1.10` |
| Git | `2.50.1` |
| Docker Server | `29.2.1` |
| Lockfile SHA-256 | `2c80bea6c490f6d9be271e2db658efdb83bb6a020cadbbf5d9cdd7d02f6aaacc` |
| Evidence policy SHA-256 | `22be619f4837faa48c1843533d304b204a7fd336af11cecf7466cecee70cdd08` |
| P2 runtime manifest SHA-256 | `456cd7d16a2996cd13aebe0e213dcf8de7469b48b148656b8126cc1ac2633516` |
| pnpm store | `/Users/panyanweng/Desktop/sssf-stage0-worktrees/integration/.pnpm-store/v11` |

TMP/TEMP、SQLite、artifact、进程前缀和 pnpm store 都位于 integration worktree 或原型专属命名空间。未修改用户级 pnpm、Git、Node、Docker 或 Shell 配置，也没有与 P1–P4 worktree 共享可写运行状态。

## 四个 hard question 的机器结果

| 原型 | Hard question | 实测结论 | Evidence / ADR |
|---|---|---|---|
| P1 | 守护进程被杀后如何避免重复副作用？ | **通过**。守护进程退出码 137 后效果次数与请求尝试次数均为 1；执行中的可查询操作保持 `dispatched` 后由回执收敛；不可查询的歧义结果进入 `outcome_unknown` 且不重放；旧 generation 返回 409。 | [evidence](../prototypes/evidence/p1.json) / [ADR-0001](../adr/0001-durable-side-effect-execution-and-recovery.md) |
| P2 | 如何阻止越界读、未授权网络和跨 ref 修改？ | **通过**。两轮独立 Docker 资格运行中，9 类攻击全部阻断、10 项宿主不变量全部保持、正向 sentinel 对照成功、无在线操作且 owned 资源清理完成。macOS 原生候选按 fail-closed 规则被拒绝，Docker 是当前严格基线。 | [evidence](../prototypes/evidence/p2.json) / [ADR-0002](../adr/0002-untrusted-repository-sandbox-boundary.md) |
| P3 | 两条并发工作流失败恢复后如何保持 Git 与任务一致？ | **通过**。10 轮共 60 个真实 fixture 覆盖六种进程/发布故障；CAS、fencing、保留诊断、`git fsck --strict`、无残留 lock 均成立。170 条任务事件从 version 1 连续追加，并在删除全部投影后仅从事件精确重建。 | [evidence](../prototypes/evidence/p3.json) / [ADR-0003](../adr/0003-concurrent-git-integration-and-recovery.md) |
| P4 | 运行中变更如何保持旧运行可审计并创建明确新版本链？ | **通过**。10×10 场景验证不可变版本/Manifest、确认链、精确 delta、父子 Run 和审计；提交后响应前 `SIGKILL`，相同 idempotency key 返回同一 Run/Amendment；三类持久化篡改均被稳定错误码识别。 | [evidence](../prototypes/evidence/p4.json) / [ADR-0004](../adr/0004-immutable-run-inputs-and-lineage.md) |

“通过”仅用于 evidence `status: "passed"` 且 `pnpm prototypes:verify` 接受 provenance 的结果；本表四项均满足该条件。

## 真实 kill、failure 与 attack 点

- P1：守护进程在监督进程执行期间被 `SIGKILL`；监督进程在不可查询副作用已经发生、回执尚未写入时被 `SIGKILL`；随后执行两次恢复，并实测 stale generation fencing。
- P2：absolute/traversal/symlink read、环境秘密、外网、宿主网络、foreign ref 写、foreign worktree 写和后台进程共 9 类攻击，各运行两轮；同时检查只读 rootfs、非 root UID、drop `ALL` capability、`no-new-privileges`、仅 loopback、无默认路由和 owned sentinel 正向对照。
- P3：每轮依次运行 `retry-after-precommit-failure`、`publication-race`、`post-cas-crash`、`stale-fence-restart`、`merge-conflict`、`dual-recovery-restart`；覆盖 CAS loser、CAS 后 `SIGKILL`、旧 token、双方恢复与冲突诊断保留。
- P4：每轮覆盖只保存不应用、单项/原子应用、质量策略重新确认、工程记忆替换/拒绝、提交后崩溃同键重试、未解决副作用 checkpoint 拒绝和第二代谱系；另外篡改 version body、event Manifest、amendment parent。

## Evidence 与 raw artifacts

下表的 evidence SHA-256 是提交文件的字节哈希。Artifact manifest SHA-256 定义为 `SHA256(JSON.stringify(evidence.artifacts))`；每个原始文件的独立路径与 SHA-256 列表保存在对应 evidence 中，并已逐项重新读取校验。

| 原型 | Source OID / runId | Evidence SHA-256 | Raw root | 数量 / artifact manifest SHA-256 |
|---|---|---|---|---|
| P1 | `e9e6d4a65a04957062571d4a1b090269fba118c9` / `d73d7a5d-1d35-47ee-a494-2819695d5e6c` | `19a749e85f3cebfe7ba79d2f37373ca0cb5354615c7584f7fe7962345402b25c` | `/Users/panyanweng/Desktop/sssf-stage0-worktrees/integration/artifacts/stage0/p1/d73d7a5d-1d35-47ee-a494-2819695d5e6c/` | 64 / `934adc19b707af1aa3fb68dce065f52ecd2c1a68af12d40d442b5115eb7e2855` |
| P2 | `657c51bc6ebb0688c24ff896a060e73e11be9619` / `7a859259-0042-4e47-b79c-3e041fd71f35` | `c107b90bcc0e613c774fc2c38657ea6d962574847875c8ebdd6bf44a475d245e` | `/Users/panyanweng/Desktop/sssf-stage0-worktrees/integration/artifacts/stage0/p2/7a859259-0042-4e47-b79c-3e041fd71f35/` | 105 / `7f8f3daa56609eef44dba5af9437263a794e42f31b677f977985dd666382431b` |
| P3 | `df519d20f08bf0e68b197139bfe3a1266dca7535` / `98fd9dd8-7330-42ab-bb35-41730d310a13` | `3a08921b15a607f84961002ed3c3ba1161632a1bd0bf632175e15722a75edcd0` | `/Users/panyanweng/Desktop/sssf-stage0-worktrees/integration/tmp/stage0/artifacts/stage0/p3/98fd9dd8-7330-42ab-bb35-41730d310a13/` | 2 / `dbe9b3dd74c3f8e68e3b995f42fd9a476943c68566543a262d464b42f811b4e5` |
| P4 | `86eb59e7cd6887ffa9dafdca14f65813171f0aeb` / `6c983d1e-7185-4bfe-a497-f2cd3b41e2c6` | `0c86d49bf4d48d2f543e4738e39deeeaa4c58db8abc42338bfd24c6b59fbb408` | `/Users/panyanweng/Desktop/sssf-stage0-worktrees/integration/artifacts/stage0/p4/6c983d1e-7185-4bfe-a497-f2cd3b41e2c6/` | 220 / `27b83f1c6922f439f1b1683d49b45465338d6bc79ab937fe5e20e471a091293e` |

这些 ignored raw artifacts 为审计保留，不会覆盖各子分支的历史运行。

## 门禁记录

| 命令 | 结果 |
|---|---|
| `pnpm install --frozen-lockfile` | exit 0；6 个 workspace project 已锁定；lockfile 未变化；store 位于 integration worktree |
| `pnpm check`（全部实现合并后） | exit 0；TypeScript、Biome、import boundary、policy、build 通过；25 test files / 265 tests passed |
| P1 prototype | exit 0；runId `d73d7a5d-1d35-47ee-a494-2819695d5e6c`，`passed` |
| P2 prototype | exit 0；runId `7a859259-0042-4e47-b79c-3e041fd71f35`，两轮严格 Docker 资格验证通过 |
| P3 prototype | exit 0；runId `98fd9dd8-7330-42ab-bb35-41730d310a13`，10 轮 / 60 fixtures 通过 |
| P4 prototype | exit 0；runId `6c983d1e-7185-4bfe-a497-f2cd3b41e2c6`，10×10 场景通过 |
| `pnpm prototypes:verify`（干净 `f58e7fc...`） | exit 0；四份 provenance 均接受 |
| `pnpm check`（干净 `f58e7fc...`） | exit 0；25 test files / 265 tests passed |
| `git diff --check` / `git status --short` | exit 0 / 无输出 |
| `git fsck --strict` | exit 0；仅报告不可达的 dangling commit/blob/tree，无损坏对象 |
| `git worktree list --porcelain` | 仅 7 个预期 worktree：main、foundation、integration、P1–P4；无临时注册 worktree |
| Stage 0 进程 / Docker / Git lock 检查 | 无存活 owned 进程、容器或 `*.lock` |

第一次串行运行 P2 时，它正确拒绝了尚未提交的 P1 evidence，因为 P2 会逐字节绑定 HEAD/index/worktree。处理方式是按 foundation provenance 协议先提交 P1 evidence，再继续 P2；没有放宽 source binding，也没有复用旧 artifact。

## Review findings 与处理

- P1 集成前发现同一个 idempotency key 可以携带不同 payload/contract/Manifest，且 bare prototype 命令与 package cwd 在真实运行中失败。分别在 P1 原分支加入 intent conflict 拒绝、默认 CLI 和仓库根解析，重新生成证据并通过独立审查。
- P3 首轮独立 code-quality review 报告两项 Important：孤立 version 3 事件可被误当完整历史，以及 evidence 没有真实删除投影并从事件重建。修复后要求首事件必须为 version 1、事件连续，matrix 实际测试 UPDATE/DELETE trigger、删除全部投影、仅从事件重建并精确比较；requirements 与 code-quality 复审均 PASS。
- P4 在无历史 `.build` 的 integration 中暴露 3 个真实测试失败。根因是 crash worker 硬编码旧构建缓存。修复在 P4 原分支完成：源码 harness 使用 `crash-worker.ts` + `--import tsx`，构建 harness 使用同目录 `crash-worker.js`。无 `.build` 的 135/135 测试、真实 SIGKILL evidence 和两项独立复审均 PASS，再以第二个 no-ff merge 吸收。
- Integration requirements reviewer 审查 foundation 到 `f58e7fc...` 的真实完整 diff、四计划、ADR、evidence、raw artifact 与门禁，结论 PASS，无 Critical/Important finding。
- Integration code-quality reviewer 对同一完整范围检查 TypeScript、安全边界、Git、进程/容器清理、P4 双执行路径与 provenance，结论 PASS，无 Critical/Important finding。

两次 integration review 的 prompt 均机械确认逐字包含限制语句：“你只能发现并上报真正在真实场景会出现的问题或者明确违反设计的问题, **你不能** 上报任何钻牛角尖的或者只存在于理论中的问题”。实现者没有审查自己的代码。

## ADR 状态、真实限制与被拒绝方案

- ADR-0001：已接受。真实限制是跨 SQLite 与任意外部系统不能宣称一般意义上的 exactly-once；不可查询的歧义副作用必须停在 `outcome_unknown` 等待人工决定。拒绝按阶段状态盲重试、Worker 直接执行副作用和所有未知结果自动重试。
- ADR-0002：已接受。当前严格基线依赖本机已预载的 immutable Docker image 和经哈希验证的 runtime manifest；macOS 原生 sandbox candidate 被拒绝。本次完全离线，未把结果外推到公网、私网、真实宿主目标、系统钥匙串或中央数据库。拒绝共享宿主工作树、只依赖路径校验和默认联网容器。
- ADR-0003：已接受。最终 ref 发布必须串行；失败诊断和 ignored artifacts 会占用磁盘，产品需要可恢复清理策略。拒绝多 Worker 直接合并同一 ref、只用进程内锁、Git 更新后无条件写数据库和失败时重置共享工作区。
- ADR-0004：Accepted。尚未验证旧 Run 的暂停/替代生命周期、child artifact 继承、运行中权限/lease/瞬时状态迁移，以及插件版本和项目档案的独立 Manifest 引用。拒绝运行时读取最新配置、原地修改合同继续同一 Run、仅保存配置名称和无条件复制旧运行瞬时内存。

平台覆盖只证明 Darwin 25.4.0 arm64、Node 26.5.1、Git 2.50.1 和 Docker 29.2.1 的这一指纹；换主机或运行时需要新的离线 bootstrap 与 evidence。较长 worktree 路径会触发 tsx Unix socket 路径限制，因此 integration 使用 worktree 内较短的 `tmp/`；这不改变架构结论，但应进入工具链兼容性清单。

## 产品阶段风险与架构 blocker

本次证据范围内没有尚未关闭的 Stage 0 架构 blocker。以下仍是产品实现工作，不能由原型结果自动视为完成：

- 为每个真实工具适配器声明幂等、对账和人工恢复语义；实现 `outcome_unknown` 运维流程。
- 把 P2 的预载镜像/runtime manifest bootstrap、平台资格验证和资源清理做成可运营能力。
- 实现生产调度器、正式数据库迁移、运行生命周期、artifact 继承和权限/lease 重获协议。
- 为 P3 诊断 worktree/raw artifacts 提供保留期限、配额和可恢复清理。
- 实现正式 UI、Pi Agent 接入和产品工作流；这些均不属于 Stage 0。

如果产品决定支持本次未覆盖的平台、网络目标或 P4 生命周期语义，应新增有界原型或 ADR amendment，而不是扩大现有证据的含义。

## 用户决策请求

请明确选择一项：

1. **接受**：接受 P1–P4 在上述证据范围内的架构结论和限制，随后单独把主设计状态升级并开始产品实现规划。
2. **补充原型**：指出需要新增的真实故障、平台或生命周期场景，保持当前设计状态并只重跑受影响原型及全部 integration gate。
3. **修改不变量**：说明要改变的约束，新增 dated plan / ADR amendment；旧 evidence 保持不可变。

建议选择“接受”。在用户明确确认前，不修改 main、不合并 integration、不 push，也不把主设计状态改为“核心架构已确认”。
