import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { z } from "zod";
import { ProductSnapshotSchema, startProductServer, type StartedProductServer } from "../src/product-server.js";

const servers: StartedProductServer[] = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map(async (server) => server.close()));
});

describe("loopback product server", () => {
  it("runs the real project, task, approval and persistence path", async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), "sssf-product-api-"));
    const repository = join(tempRoot, "sample-repo");
    await mkdir(join(repository, ".git"), { recursive: true });
    await writeFile(join(repository, "package.json"), JSON.stringify({ name: "sample-repo" }));
    const server = await startProductServer({ databasePath: join(tempRoot, "factory.sqlite"), port: 0 });
    servers.push(server);

    const added = await post(server.url, "/api/projects", { path: repository });
    expect(added.projects[0]).toMatchObject({ name: "sample-repo", status: "ready" });

    const created = await post(server.url, "/api/tasks", {
      projectId: added.projects[0]?.id,
      goal: "完成真实端到端原型",
    });
    expect(created.tasks[0]).toMatchObject({ status: "awaiting-approval" });
    expect(created.tasks[0]?.contract.editableScope).not.toContain("待确认");

    const approved = await post(server.url, `/api/tasks/${created.tasks[0]?.id}/contract`, {});
    expect(approved.tasks[0]).toMatchObject({ status: "running", run: { phase: "准备执行", progress: 8 } });
    expect((await get(server.url, "/api/factory")).tasks[0]?.run?.events[0]?.title).toBe("执行合同已冻结");
  });

  it("rejects a missing or non-Git repository", async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), "sssf-product-api-"));
    const server = await startProductServer({ databasePath: join(tempRoot, "factory.sqlite"), port: 0 });
    servers.push(server);

    const response = await fetch(`${server.url}/api/projects`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ path: join(tempRoot, "missing") }),
    });
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({ code: "project.invalid-path" });
  });
});

type Snapshot = z.infer<typeof ProductSnapshotSchema>;

async function post(baseUrl: string, path: string, body: Readonly<Record<string, unknown>>): Promise<Snapshot> {
  const response = await fetch(`${baseUrl}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  expect(response.status).toBe(200);
  return ProductSnapshotSchema.parse(await response.json());
}

async function get(baseUrl: string, path: string): Promise<Snapshot> {
  const response = await fetch(`${baseUrl}${path}`);
  expect(response.status).toBe(200);
  return ProductSnapshotSchema.parse(await response.json());
}
