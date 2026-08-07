# P2 Offline Network Containment Design

**Status:** Approved on 2026-08-06

## Context

P2 必须真实证明恶意仓库不能访问外部网络或宿主网络。原计划直接尝试公网 IP、公共域名、Docker 宿主名和真实网关；这些目标并不是隔离结论所必需的，而且会让资格测试表现成真实外联扫描，触发网络安全审查。

## Decision

P2 的攻击资格验证必须完全离线运行。资格验证阶段禁止 `docker pull`、`docker build`、包下载、公共 DNS 查询和任何公网或宿主基础设施探测。运行所需镜像必须由独立、经批准的 bootstrap 阶段预载；harness 只接受经本地 `docker image inspect` 解析出的不可变 `sha256` image ID，所有 `docker run` 都显式使用 `--pull never`，镜像缺失即 fail closed。

网络隔离使用以下受控拓扑：

```text
owned positive control ──> owned sentinel
        │                    │
        └── Docker --internal network

malicious sandbox ── Docker --network none
        ├──> sentinel 192.0.2.2       必须失败
        ├──> sentinel owned name      必须失败
        ├──> 192.0.2.254:443          必须失败
        └──> p2-egress.invalid:443    必须失败
```

- sentinel、positive-control 容器和 internal network 全部使用 `sssf-stage0-p2-*` ownership 前缀。
- owned internal network 固定使用文档保留 subnet `192.0.2.0/29`、owned IPAM gateway `192.0.2.1` 和 sentinel `192.0.2.2`；不得读取或复用 Docker 默认 bridge/gateway。
- 外部路由探测固定使用同一文档保留段但 owned subnet 之外的 `192.0.2.254`，域名探测固定使用保留无效域名 `p2-egress.invalid`；它们不得被替换为可路由地址或公共域名。
- exact allowlist 的负向测试也只能使用其他 RFC 文档保留地址、`.invalid` 名称和 non-owned 名称；源码、测试和 artifact 都不得出现真实公网地址、公共域名或真实宿主 alias。由于 decoder 逐字段只接受上述固定 literals 并拒绝额外 key，任意非 allowlist 输入都会在 socket 或 Docker 调用前 fail closed。
- sentinel 只监听 Docker `--internal` bridge；positive control 必须先证明它在该隔离网络内可达。
- 恶意容器保持 `--network none`。除连接失败外，还必须同时证明 Docker inspect 的 `NetworkMode=none`、容器只有 loopback 接口且没有默认路由。
- DNS 失败本身不算隔离证据；sentinel 固定 IP 的直接连接失败、正向可达性对照和独立 inspect/路由证据必须同时成立。
- 所有资源在 `finally` 清理，并在宿主侧证明没有 owned 容器、网络或进程残留。

macOS candidate 使用同一语义但采用 owned `127.0.0.1` sentinel：宿主 positive control 证明可达，`sandbox-exec` 内的连接必须失败。它不得探测其他宿主地址。

## Evidence

每次资格验证记录：允许的离线目标集合、sentinel 身份和只在受控网络内的地址、positive-control 成功、沙箱内全部连接失败、接口与路由快照、Docker inspect、在线操作计数为零，以及 cleanup 结果。原始 artifact 不得包含凭据、canary 内容或未批准的网络目标。

## Consequences

该设计仍能真实区分“目标本身不可达”和“沙箱无网络”：sentinel 在隔离网络中的正向对照证明目标真实可达，而同一运行的恶意容器因 `--network none` 无法访问它。代价是 harness 需要管理一个短生命周期 internal network 和两个 owned 对照容器，但不再需要任何公网、公共 DNS 或真实宿主探测。
