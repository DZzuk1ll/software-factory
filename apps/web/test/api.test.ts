import { describe, expect, it } from "vitest";
import { createHttpProductApi, createMockProductApi } from "../src/api.js";

describe("product API boundary", () => {
  it("decodes the mock main path into project, task, contract and run facts", async () => {
    const api = createMockProductApi();
    const snapshot = await api.getFactorySnapshot();

    expect(snapshot.projects[0]?.name).toBe("SSSF 本地工厂");
    expect(snapshot.tasks[0]?.contract.status).toBe("approved");
    expect(snapshot.tasks[0]?.run?.events).toHaveLength(5);
  });

  it("keeps interactive changes across later snapshot reads", async () => {
    const api = createMockProductApi();
    await api.createTask("project-sssf", "实现真实任务主路径");

    expect((await api.getFactorySnapshot()).tasks[0]).toMatchObject({
      title: "实现真实任务主路径",
      status: "awaiting-approval",
    });
  });

  it("rejects malformed daemon responses instead of presenting success", async () => {
    const api = createHttpProductApi("http://127.0.0.1:4777", async () =>
      new Response(JSON.stringify({ projects: "not-an-array" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );

    await expect(api.getFactorySnapshot()).rejects.toMatchObject({ code: "api.invalid-response" });
  });

  it("reports an unavailable daemon without substituting mock data", async () => {
    const api = createHttpProductApi("http://127.0.0.1:4777", async () => {
      throw new TypeError("connection refused");
    });

    await expect(api.getFactorySnapshot()).rejects.toMatchObject({ code: "api.unavailable" });
  });
});
