import { describe, expect, it } from "vitest";
import { type AppRoute, parseRoute, routeHref } from "../src/router.js";

describe("browser route contract", () => {
  it("round-trips every page family without a router dependency", () => {
    const routes: readonly AppRoute[] = [
      { page: "queue", scope: "attention", projectId: "project-one", taskId: "task-one", tab: "conversation" },
      { page: "projects" },
      { page: "projects", projectId: "project-one" },
      { page: "workflows", mode: "library", projectId: "project-one" },
      { page: "workflows", mode: "editor", projectId: "project-one", workflowId: "workflow-one" },
      { page: "new-task", projectId: "project-one" },
      { page: "settings" },
    ];

    for (const route of routes) expect(parseRoute(routeHref(route))).toEqual(route);
  });

  it("falls back safely for malformed or unknown browser input", () => {
    expect(parseRoute("#/missing/%E0%A4%A")).toEqual({ page: "queue", scope: "all", tab: "overview" });
    expect(parseRoute("#/tasks/not-a-scope/task?tab=unknown")).toEqual({ page: "queue", scope: "all", taskId: "task", tab: "overview" });
  });
});
