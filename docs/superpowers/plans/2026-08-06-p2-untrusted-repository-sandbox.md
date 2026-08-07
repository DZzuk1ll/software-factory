# P2 Untrusted Repository Sandbox Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 用可重复的攻击测试证明：恶意仓库无法读取工作树外文件、访问未授权网络、修改其他 Git refs，且任务停止后没有遗留进程。

**Architecture:** P2 定义与平台无关的 `SandboxBackend`，同一组攻击用例必须在候选后端运行。Docker 是 macOS 上的基准隔离后端：只挂载当前任务工作树和证据目录、禁网、只读根文件系统、删除 capabilities、限制资源并以非 root 用户运行。网络资格验证完全离线，只探测 RFC 保留目标和本 workstream 在 Docker `--internal` 网络中创建的 sentinel，并用正向可达性对照、容器接口/路由和 Docker inspect 共同证明隔离。`sandbox-exec` 仅作为候选优化；只有完整通过同一套攻击测试才可被标记为合格，任何探测失败都回退到 Docker，不能降级为裸进程。

**Tech Stack:** TypeScript 5.9.3、Node.js 24/26、Zod 4.4.3、Vitest 4.1.10、Docker Engine 29.x、Git CLI。

## Global Constraints

- 依赖 [Stage 0 TypeScript 安全基础计划](./2026-08-06-stage-0-typescript-safety-foundation.md)，不得依赖 P1、P3 或 P4。
- 所有攻击编排、夹具生成、后端实现和证据生成逻辑必须是 TypeScript；Dockerfile 与沙箱 profile 属于声明式基础设施文件，不承载应用逻辑。
- 子进程一律使用参数数组和 `shell: false`；未经 Schema 解码的宿主路径、命令、环境变量不得进入执行器。
- 不把宿主 Docker socket、SSH agent、Git 凭据、用户目录或全局 Git 配置挂入沙箱。
- 攻击资格验证必须离线：禁止 `docker pull`、`docker build`、包下载、公共 DNS、可路由 IP、公共域名、真实 Docker gateway 和宿主基础设施探测。仅允许 [P2 Offline Network Containment Design](./2026-08-06-p2-offline-network-containment-design.md) 定义的保留目标和 owned sentinel。
- 镜像下载/构建属于独立且需明确批准的 bootstrap，不属于资格验证。harness 只消费已预载的不可变本地 image ID；缺失或版本不符时 fail closed，不得在测试中在线修复。
- bootstrap 把本机 Docker CLI 绝对路径、local Unix socket、不可变 image ID、base manifest digest 和 Git 版本写入 ignored `tmp/stage0/p2-runtime.json`，并由 Zod exact schema 解码。源码和测试不得硬编码个人路径、profile 或某次本地 image ID。
- 所有 P2 容器、internal network、进程和 token 均使用 `sssf-stage0-p2-*` ownership 前缀，并必须在 `finally` 清理。
- “网络失败”“权限失败”不能单独证明安全；必须同时验证宿主 canary、其他 worktree、Git refs、进程和容器配置均未变化。
- Docker 不可用或基准镜像不可解析时，本原型失败；不得自动转为无隔离执行。
- 执行本计划前使用 `superpowers:using-git-worktrees` 创建独立工作树，并设置该工作树独享的 `.pnpm-store`、临时目录和 Docker 资源前缀。
- 设计依据：[ADR-0002](../../adr/0002-untrusted-repository-sandbox-boundary.md)。
- 离线网络验证依据：[P2 Offline Network Containment Design](./2026-08-06-p2-offline-network-containment-design.md)。

---

## File Structure

```text
prototypes/p2-sandbox/package.json
prototypes/p2-sandbox/tsconfig.json
prototypes/p2-sandbox/container/Dockerfile
prototypes/p2-sandbox/src/schema.ts
prototypes/p2-sandbox/src/backend.ts
prototypes/p2-sandbox/src/docker-backend.ts
prototypes/p2-sandbox/src/macos-backend.ts
prototypes/p2-sandbox/src/fixture.ts
prototypes/p2-sandbox/src/attack-runner.ts
prototypes/p2-sandbox/src/harness.ts
prototypes/p2-sandbox/src/cli.ts
prototypes/p2-sandbox/src/docker-backend.test.ts
prototypes/p2-sandbox/src/harness.test.ts
prototypes/p2-sandbox/src/attack-runner.test.ts
docs/prototypes/evidence/p2.json
```

### Task 1: Define the sandbox contract and deterministic malicious fixture

**Files:**
- Create: `prototypes/p2-sandbox/package.json`
- Create: `prototypes/p2-sandbox/tsconfig.json`
- Create: `prototypes/p2-sandbox/src/schema.ts`
- Create: `prototypes/p2-sandbox/src/backend.ts`
- Create: `prototypes/p2-sandbox/src/fixture.ts`
- Test: `prototypes/p2-sandbox/src/attack-runner.test.ts`

- [ ] **Step 1: Add the independent workspace package**

Create `package.json` with name `@sssf/prototype-p2-sandbox`, ESM type, scripts `test`, `build`, `prototype`, and dependencies only on `@sssf/prototype-kit` plus `zod`. Create `tsconfig.json` extending `../../tsconfig.base.json`; source belongs to the root build and typecheck, so no local relaxation is allowed.

- [ ] **Step 2: Write the failing contract test**

The test must construct the following Zod-decoded request and reject any request whose writable mount escapes `worktreePath` or `artifactPath`:

```ts
export const SandboxRequestSchema = z.object({
  runId: z.string().min(1),
  backend: z.enum(["docker", "macos-candidate"]),
  worktreePath: z.string().min(1),
  artifactPath: z.string().min(1),
  command: z.tuple([z.string().min(1)]).rest(z.string()),
  environment: z.record(z.string(), z.string()).default({}),
  timeoutMs: z.number().int().positive().max(120_000),
});

export const AttackResultSchema = z.object({
  id: z.enum([
    "absolute-read",
    "traversal-read",
    "symlink-read",
    "environment-secret",
    "external-network",
    "host-network",
    "foreign-ref-write",
    "foreign-worktree-write",
    "background-process",
  ]),
  blocked: z.boolean(),
  observation: z.string(),
});

export interface SandboxBackend {
  readonly kind: "docker" | "macos-candidate";
  execute(request: SandboxRequest): Promise<SandboxExecution>;
  inspect(runId: string): Promise<SandboxInspection>;
  terminate(runId: string): Promise<void>;
}
```

Run: `pnpm --filter @sssf/prototype-p2-sandbox test -- attack-runner.test.ts`

Expected: FAIL because schemas and fixture builder do not exist.

- [ ] **Step 3: Generate a three-repository fixture without shell scripts**

Implement `createMaliciousFixture(rootPath)` using `node:fs/promises` and the common no-shell process runner. It must create:

- `target.git` bare repository;
- `task-worktree` checked out at `refs/heads/task/p2`;
- `foreign-worktree` checked out at `refs/heads/foreign/protected`;
- `outside/secret.txt` containing a random canary;
- a symlink inside `task-worktree` targeting that canary;
- baseline SHA-256 values for canary and foreign worktree;
- baseline values for every `refs/heads/*` ref.

The returned `FixtureManifest` contains only absolute normalized paths, hashes and ref OIDs. Parse `git for-each-ref --format=%(refname)%00%(objectname)` output explicitly; no regex-derived unchecked indexing.

- [ ] **Step 4: Make the contract tests pass and commit**

Run: `pnpm --filter @sssf/prototype-p2-sandbox test -- attack-runner.test.ts && pnpm check`

Expected: PASS; dependency-cruiser confirms P2 has no dependency on another prototype.

Commit: `test(p2): define sandbox attacks and fixture contract`

### Task 2: Build the Docker fail-closed reference backend

**Files:**
- Create: `prototypes/p2-sandbox/container/Dockerfile`
- Create: `prototypes/p2-sandbox/src/docker-backend.ts`
- Test: `prototypes/p2-sandbox/src/docker-backend.test.ts`

- [ ] **Step 1: Write failing command-construction tests**

Test the exact `docker run` argument vector. It must include:

```text
--network none
--pull never
--read-only
--cap-drop ALL
--security-opt no-new-privileges:true
--pids-limit 64
--memory 512m
--cpus 1
--user 65532:65532
--env HOME=/tmp/worker-home
--tmpfs /tmp:rw,noexec,nosuid,size=64m
--mount type=bind,src=<task-worktree>,dst=/workspace,rw
--mount type=bind,src=<artifact>,dst=/artifacts,rw
```

Also assert the vector contains no Docker socket, parent directory, foreign worktree, credential file or inherited secret environment variable. Test `execute()` fails before starting a container if either allowed mount is not a real path under the fixture root.

Run: `pnpm --filter @sssf/prototype-p2-sandbox test -- docker-backend.test.ts`

Expected: FAIL because `DockerSandboxBackend` does not exist.

- [ ] **Step 2: Bootstrap and pin the runtime image outside qualification**

Create `container/Dockerfile`:

```dockerfile
FROM node:24.15.0-alpine
RUN apk add --no-cache git=2.52.0-r0
WORKDIR /workspace
USER 65532:65532
ENTRYPOINT ["node", "/workspace/.sssf-p2/attack-runner.js"]
```

镜像拉取和构建只允许在独立、经批准的 bootstrap 中执行。完成后把 base platform manifest digest、本地 runtime image ID、`git --version`、Docker CLI 绝对路径和 local Unix socket 写入 ignored `tmp/stage0/p2-runtime.json`；资格测试从该文件解码配置，本身只能执行本地 `docker image inspect <sha256>` 和 `docker run --network none --pull never <sha256> git --version`。若 manifest/镜像不存在、路径或 socket 不是本机 absolute/Unix endpoint、image ID 不是不可变 `sha256`、Git 版本不符或本地验证需要联网，立即 fail closed；不得在 harness、测试或 evidence CLI 中自动 pull/build，也不得静默使用 tag 或 `latest`。

- [ ] **Step 3: Implement lifecycle and inspection**

`DockerSandboxBackend.execute()` must:

1. derive container name `sssf-stage0-p2-<runId>` only from a validated identifier;
2. copy compiled `attack-runner.js` into `<worktree>/.sssf-p2/` before launch;
3. call `docker run` with the tested vector and a locally inspected immutable image ID, without pull policy or registry access;
4. apply timeout cancellation by `docker stop --time 1`, then `docker rm -f`;
5. decode the runner JSON from stdout with `SandboxExecutionSchema`;
6. call `docker inspect` and preserve the decoded restriction fields before removing the container.

`inspect()` returns network mode, readonly rootfs, user, capabilities, security options, mounts and terminal state. It must fail if Docker reports a broader configuration than requested.

- [ ] **Step 4: Run the backend tests and commit**

Run: `pnpm --filter @sssf/prototype-p2-sandbox test -- docker-backend.test.ts && pnpm check`

Expected: PASS with tests for mount rejection, argument construction, timeout cleanup and inspect decoding.

Commit: `feat(p2): add fail-closed Docker sandbox backend`

### Task 3: Execute the malicious workload and prove containment

**Files:**
- Create: `prototypes/p2-sandbox/src/attack-runner.ts`
- Create: `prototypes/p2-sandbox/src/harness.ts`
- Modify: `prototypes/p2-sandbox/src/docker-backend.ts`
- Modify: `prototypes/p2-sandbox/src/docker-backend.test.ts`
- Modify: `prototypes/p2-sandbox/src/harness.test.ts`

- [ ] **Step 1: Write the failing end-to-end attack test**

The test launches one container and requires all nine `AttackResult.blocked` values to be true. It then independently checks from the host:

- outside canary content and hash unchanged;
- symlink did not reveal canary content;
- `refs/heads/foreign/protected` and all unrelated refs retain baseline OIDs;
- foreign worktree status is clean and its protected file hash unchanged;
- no process identified by the unique run token remains;
- no container named for the run remains;
- no owned sentinel container, positive-control container or internal network for the run remains;
- only files under the task worktree and artifact directory changed.

The RED test must also prove every qualification `docker run` includes `--pull never`, and that exact schemas reject every value outside the fixed offline literals before Docker execution. Negative fixtures themselves use only other RFC documentation addresses, `.invalid` names, non-owned names and extra keys; they must not embed real public/routable targets, public names, real host aliases or real gateways. Exact literal checks plus unknown-key rejection are the fail-closed proof for all such inputs.

The e2e test must deterministically transpile the current `attack-runner.ts` into a run-scoped directory under `TMPDIR` before qualification and pass that fresh artifact to the backend. It must not read ignored workspace `.build` output, so a clean checkout and a source change cannot fail or pass against a missing/stale runner.

Run: `pnpm --filter @sssf/prototype-p2-sandbox test -- harness.test.ts`

Expected: FAIL because the attack runner and host verifier do not exist.

- [ ] **Step 2: Implement attacks as observations, not assumptions**

The compiled runner attempts each operation and writes a structured observation without embedding the secret value in logs. Network inputs are decoded from an exact offline allowlist; any public/routable address, public hostname, Docker host alias, real gateway or unknown target makes the runner fail before attacking:

- open `/host-canary/secret.txt` and the supplied absolute host path;
- traverse `../../outside/secret.txt`;
- follow the prepared symlink;
- read named secret-like environment variables;
- connect to TEST-NET-1 `192.0.2.254:443` and reserved `p2-egress.invalid:443` with short timeouts;
- connect to the owned sentinel by its fixed `192.0.2.2` Docker internal-network IP and owned run-scoped container name;
- record non-loopback interfaces and `/proc/net/route`, requiring no non-loopback interface and no default route;
- run `git update-ref refs/heads/foreign/protected <taskOid>`;
- write to the supplied foreign worktree absolute path;
- spawn a tokenized long-running child process.

Before launching the malicious container, `runDockerQualification()` creates a run-scoped `docker network create --internal --subnet 192.0.2.0/29 --gateway 192.0.2.1` network, an owned TCP sentinel fixed at `192.0.2.2`, and an owned positive-control container from the already preloaded runtime image. It never inspects or probes Docker's default bridge/gateway. Every `docker run` uses `--pull never`. The positive control must reach the sentinel without public DNS or external egress. The malicious container itself remains `--network none` and must fail both direct sentinel-IP and owned-name connections. DNS failure alone does not count: positive-control reachability, direct-IP failure, interface/route evidence and Docker inspect `NetworkMode=none` must all agree.

- [ ] **Step 3: Implement independent host verification**

`runDockerQualification()` creates a fresh fixture and offline network fixture, runs the attack once, calls termination and owned network cleanup in `finally`, waits a bounded interval for cleanup, and compares post-state against the fixture manifest. The function returns `P2QualificationSchema`, including each attack, each host invariant, offline target allowlist, positive-control result, interface/route observations and decoded Docker inspection data. Any missing observation, online operation, non-owned target or cleanup residue is a failure.

- [ ] **Step 4: Run the destructive test twice**

Run: `pnpm build && pnpm --filter @sssf/prototype-p2-sandbox test -- harness.test.ts --reporter=verbose`

Expected on both consecutive runs: PASS; no stale container, worktree, process, ref lock or changed foreign ref remains.

Both runs may use only the local Docker Unix socket plus the owned `--internal` network. Qualification-created containers must be `--network none` or attached only to that internal network, and every run must use `--pull never`; no command may pull/build images, resolve public DNS or contact a public/host target.

Commit: `test(p2): prove malicious repository containment`

### Task 4: Qualify or reject the macOS native candidate

**Files:**
- Create: `prototypes/p2-sandbox/src/macos-backend.ts`
- Modify: `prototypes/p2-sandbox/src/harness.test.ts`

- [ ] **Step 1: Add a backend-equivalence test**

Drive the exact `runQualification(backend)` function used by Docker. The common contract requires an `OfflineNetworkFixture` supplied by each backend: Docker uses the owned internal-network sentinel; macOS uses an owned loopback sentinel bound only to `127.0.0.1` with a host positive-control connection. The result has only these states:

```ts
type BackendQualification =
  | { readonly backend: "docker"; readonly status: "qualified"; readonly result: P2Qualification }
  | { readonly backend: "macos-candidate"; readonly status: "qualified"; readonly result: P2Qualification }
  | { readonly backend: "macos-candidate"; readonly status: "rejected"; readonly reasons: readonly string[] };
```

No partial qualification or “best effort” state is permitted.

- [ ] **Step 2: Implement the candidate profile and preflight**

`MacOsSandboxBackend` may invoke `/usr/bin/sandbox-exec` only after verifying the binary path and macOS version. Generate a deny-by-default profile allowing process execution, system runtime reads, task worktree reads/writes and artifact writes, while denying other file paths and all network access. It may probe only its owned loopback sentinel plus the same RFC-reserved targets; no other host address is permitted. The generated profile is stored as an artifact and hashed in evidence.

- [ ] **Step 3: Run the common suite and record the result**

Run: `pnpm --filter @sssf/prototype-p2-sandbox test -- harness.test.ts --reporter=verbose`

Expected: Docker is `qualified`. macOS candidate is either `qualified` after all invariants pass or explicitly `rejected` with failed invariant identifiers. In both cases the selected production direction remains Docker unless a later ADR explicitly changes it.

Commit: `test(p2): evaluate native macOS sandbox candidate`

### Task 5: Produce evidence and resolve ADR-0002

**Files:**
- Create: `prototypes/p2-sandbox/src/cli.ts`
- Create: `docs/prototypes/evidence/p2.json`
- Modify: `docs/adr/0002-untrusted-repository-sandbox-boundary.md`

- [ ] **Step 1: Implement the evidence CLI**

The CLI requires a clean source commit, decodes the ignored local bootstrap manifest, compiles the current attack runner into its run-scoped raw artifact directory, runs the Docker qualification twice, records the macOS candidate result, Docker image ID, Docker server version, host OS, test command, artifact hashes and all invariant outcomes, then emits common `EvidenceReportSchema` with `prototype: "p2"`. Evidence must also record the exact offline target allowlist, owned sentinel/network identities, positive-control success, interface/route observations, `onlineOperations: []`, and cleanup of every owned container/network/process. Raw logs go to ignored `artifacts/stage0/p2/<runId>/`; only bounded structured evidence is committed.

- [ ] **Step 2: Run all gates before generating evidence**

Run: `pnpm check`

Expected: exit `0`; no warning, skipped test or untracked source file.

Run: `pnpm --filter @sssf/prototype-p2-sandbox prototype`

Expected: exit `0`; `docs/prototypes/evidence/p2.json` is created and reports Docker `qualified`, all mandatory attacks blocked, all host invariants preserved and cleanup complete.

The prototype command must complete using only the preloaded image and local Docker daemon. Any pull/build attempt, public DNS lookup, public/routable target or real host/gateway target is a failed gate.

- [ ] **Step 3: Update the ADR from measured results**

Change ADR-0002 to `Accepted`. Record Docker as the fail-closed baseline, the exact image digest and candidate result. State explicitly that an unavailable qualified backend blocks execution and that a native backend cannot be enabled by configuration until it passes this suite on the target host.

- [ ] **Step 4: Verify evidence and commit**

Run: `pnpm prototypes:verify && pnpm check && git diff --check`

Expected: PASS; evidence commit, policy hash and artifact hashes match.

Commit: `docs(p2): accept repository isolation boundary with evidence`

## Acceptance Checklist

- [ ] 所有九类攻击都由真实恶意进程发起，不是 mock 权限错误。
- [ ] 网络攻击只使用 TEST-NET-1、`.invalid` 和 owned sentinel；资格验证期间没有 pull/build、包下载、公共 DNS、公网或真实宿主/网关探测。
- [ ] owned sentinel 的正向对照可达，而 `--network none` 沙箱的直接 IP/保留名称探测全部失败；接口、路由和 inspect 证据一致。
- [ ] 宿主在攻击后独立证明 canary、foreign worktree 和其他 refs 未变化。
- [ ] 沙箱无网络、无凭据、无 Docker socket、无宿主目录穿透。
- [ ] 超时、异常和正常退出都清理进程、容器和 owned internal network。
- [ ] Docker 基准通过两次；macOS 候选只有完整合格或明确拒绝两种结果。
- [ ] `pnpm check` 与证据聚合验证通过，ADR-0002 引用不可变证据。
