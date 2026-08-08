export const QUEUE_SCOPES = ["all", "attention", "running", "delivery", "history"] as const;
export const TASK_TABS = ["overview", "workflow", "conversation", "delivery", "activity"] as const;

export type QueueScope = (typeof QUEUE_SCOPES)[number];
export type TaskTab = (typeof TASK_TABS)[number];

export type AppRoute =
  | { readonly page: "queue"; readonly scope: QueueScope; readonly projectId?: string; readonly taskId?: string; readonly tab: TaskTab }
  | { readonly page: "projects"; readonly projectId?: string }
  | { readonly page: "workflows"; readonly mode: "library" | "editor"; readonly projectId?: string; readonly workflowId?: string }
  | { readonly page: "new-task"; readonly projectId?: string }
  | { readonly page: "settings" };

const DEFAULT_ROUTE: AppRoute = { page: "queue", scope: "all", tab: "overview" };

export function parseRoute(hash: string): AppRoute {
  const source = hash.startsWith("#") ? hash.slice(1) : hash;
  let url: URL;
  try {
    url = new URL(source.length === 0 ? "/tasks/all" : source, "http://sssf.local");
  } catch {
    return DEFAULT_ROUTE;
  }
  const segments = url.pathname.split("/").filter((segment) => segment.length > 0).map(safeDecode);
  const projectId = valueOrUndefined(url.searchParams.get("project"));

  if (segments[0] === "tasks" && segments[1] === "new") return optionalProject({ page: "new-task" }, projectId);
  if (segments[0] === "tasks") {
    const scope = QUEUE_SCOPES.find((candidate) => candidate === segments[1]) ?? "all";
    const taskId = valueOrUndefined(segments[2]);
    const requestedTab = valueOrUndefined(url.searchParams.get("tab"));
    const tab = TASK_TABS.find((candidate) => candidate === requestedTab) ?? "overview";
    return { page: "queue", scope, tab, ...(projectId === undefined ? {} : { projectId }), ...(taskId === undefined ? {} : { taskId }) };
  }
  if (segments[0] === "projects") {
    const routeProjectId = valueOrUndefined(segments[1]);
    return routeProjectId === undefined ? { page: "projects" } : { page: "projects", projectId: routeProjectId };
  }
  if (segments[0] === "workflows") {
    if (segments[1] !== "edit") return optionalProject({ page: "workflows", mode: "library" }, projectId);
    const workflowId = valueOrUndefined(url.searchParams.get("workflow"));
    return {
      page: "workflows",
      mode: "editor",
      ...(projectId === undefined ? {} : { projectId }),
      ...(workflowId === undefined ? {} : { workflowId }),
    };
  }
  if (segments[0] === "settings") return { page: "settings" };
  return DEFAULT_ROUTE;
}

export function routeHref(route: AppRoute): string {
  switch (route.page) {
    case "queue": {
      const params = new URLSearchParams();
      if (route.projectId !== undefined) params.set("project", route.projectId);
      if (route.tab !== "overview") params.set("tab", route.tab);
      const query = params.size === 0 ? "" : `?${params.toString()}`;
      return `#/tasks/${route.scope}${route.taskId === undefined ? "" : `/${encodeURIComponent(route.taskId)}`}${query}`;
    }
    case "projects": return `#/projects${route.projectId === undefined ? "" : `/${encodeURIComponent(route.projectId)}`}`;
    case "workflows": {
      const params = new URLSearchParams();
      if (route.projectId !== undefined) params.set("project", route.projectId);
      if (route.mode === "editor" && route.workflowId !== undefined) params.set("workflow", route.workflowId);
      const query = params.size === 0 ? "" : `?${params.toString()}`;
      return route.mode === "library" ? `#/workflows${query}` : `#/workflows/edit${query}`;
    }
    case "new-task": return `#/tasks/new${route.projectId === undefined ? "" : `?project=${encodeURIComponent(route.projectId)}`}`;
    case "settings": return "#/settings";
  }
}

function optionalProject<T extends object>(route: T, projectId: string | undefined): T & { readonly projectId?: string } {
  return projectId === undefined ? route : { ...route, projectId };
}

function valueOrUndefined(value: string | null | undefined): string | undefined {
  return value === null || value === undefined || value.trim().length === 0 ? undefined : value;
}

function safeDecode(value: string): string {
  try { return decodeURIComponent(value); } catch { return value; }
}
