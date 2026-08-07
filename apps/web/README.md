# SSSF Web Shell

首个浏览器原型覆盖：本地项目入口、任务创建、执行合同确认、运行摘要和高密度事件轨迹。

```bash
pnpm --filter @sssf/web dev
```

打开 `http://127.0.0.1:5173`。当前默认使用可交互的内存 mock；`ProductApi` 已提供严格解码的 loopback HTTP adapter，真实 Daemon 组合留在 `product/alpha-integration` 完成。

Alpha integration 已提供真实 loopback 组合：先运行 `pnpm --filter @sssf/daemon product:dev`，再打开 `http://127.0.0.1:5173/?live=1`。该路径会真实只读扫描本地 Git 仓库，并把批准后的 Task、Run 和事件写入独立 SQLite。

项目接入的 `@sssf/project-profile` 扫描器只使用 Node 文件系统读取 `.git` 标记和有大小上限的 `package.json` 元数据，不启动 Git、Hook、包管理器或项目代码，也不读取 `.env`。
