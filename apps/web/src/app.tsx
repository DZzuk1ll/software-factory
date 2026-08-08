import type { FactorySnapshot, SessionMessage, TaskActionRequestSchema, TaskRecord, Workflow } from "@sssf/shared";
import { type ReactElement, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { z } from "zod";
import { ApiResponseError, createHttpProductApi, type PiCapabilities, type ProductApi } from "./api.js";
import { AppShell, BEFORE_ROUTE_CHANGE_EVENT, stageScrollBoundary } from "./app-shell.js";
import { FactoryBoard, isTaskInScope } from "./factory-board.js";
import { NewTaskPage, ProjectsPage, SettingsPage, WorkflowLibrary } from "./pages.js";
import { type AppRoute, parseRoute, type QueueScope, routeHref } from "./router.js";
import { TaskInspector } from "./task-inspector.js";
import { NEW_WORKFLOW_SELECTION, WorkflowEditor } from "./workflow-editor.js";

const defaultApi = createHttpProductApi("http://127.0.0.1:4777");
type TaskAction = z.infer<typeof TaskActionRequestSchema>;
type Theme = "light" | "dark";
type Density = "comfortable" | "compact";

export function App({ api = defaultApi, preview = false }: Readonly<{ api?: ProductApi; preview?: boolean }>): ReactElement {
  const [snapshot, setSnapshot] = useState<FactorySnapshot>();
  const [route, setRoute] = useState<AppRoute>(() => currentRoute());
  const [restoreStageScroll, setRestoreStageScroll] = useState(false);
  const historyTraversal = useRef(false);
  const [capabilities, setCapabilities] = useState<ReadonlyMap<string, PiCapabilities>>(() => new Map());
  const [connected, setConnected] = useState(preview);
  const [error, setError] = useState<string>();
  const [theme, setTheme] = useState<Theme>(() => initialTheme());
  const [density, setDensity] = useState<Density>(() => storedChoice("sssf-density", ["comfortable", "compact"], "comfortable"));
  const [autoRefresh, setAutoRefresh] = useState(() => storedBoolean("sssf-auto-refresh", true));

  useEffect(() => {
    if (window.location.hash.length === 0) window.history.replaceState(null, "", routeHref({ page: "queue", scope: "all", tab: "overview" }));
    const onPopState = (): void => { historyTraversal.current = true; };
    const onHashChange = (): void => {
      setRoute(parseRoute(window.location.hash));
      setRestoreStageScroll(historyTraversal.current);
      historyTraversal.current = false;
    };
    window.addEventListener("popstate", onPopState);
    window.addEventListener("hashchange", onHashChange);
    return () => {
      window.removeEventListener("popstate", onPopState);
      window.removeEventListener("hashchange", onHashChange);
    };
  }, []);

  useEffect(() => {
    document.documentElement.setAttribute("data-theme", theme);
    document.querySelector('meta[name="theme-color"]')?.setAttribute("content", theme === "dark" ? "#10151a" : "#e8ebed");
    store("sssf-theme", theme);
  }, [theme]);
  useEffect(() => store("sssf-density", density), [density]);
  useEffect(() => store("sssf-auto-refresh", autoRefresh ? "true" : "false"), [autoRefresh]);
  useEffect(() => { document.title = `${routeDocumentTitle(route)} · SSSF`; }, [route]);

  useEffect(() => {
    let active = true;
    const refresh = async (): Promise<void> => {
      try {
        const next = await api.getFactorySnapshot();
        if (!active) return;
        setSnapshot(next);
        setConnected(true);
        setError(undefined);
      } catch (reason: unknown) {
        if (!active) return;
        setConnected(false);
        setError(errorMessage(reason, "无法连接本地软件工厂"));
      }
    };
    void refresh();
    if (!autoRefresh) return () => { active = false; };
    const timer = window.setInterval(() => void refresh(), 2_000);
    return () => { active = false; window.clearInterval(timer); };
  }, [api, autoRefresh]);

  const routeProjectId = "projectId" in route ? route.projectId : undefined;
  const projectId = snapshot?.projects.find((project) => project.id === routeProjectId)?.id ?? snapshot?.projects[0]?.id;
  useEffect(() => {
    if (snapshot === undefined || (route.page !== "workflows" && route.page !== "settings")) return;
    const ids = route.page === "settings" ? snapshot.projects.map((project) => project.id) : projectId === undefined ? [] : [projectId];
    let active = true;
    void Promise.all(ids.map(async (id) => {
      if (capabilities.has(id)) return;
      try {
        const next = await api.getPiCapabilities(id);
        if (active) setCapabilities((current) => new Map(current).set(id, next));
      } catch (reason: unknown) {
        if (active && route.page === "workflows") setError(errorMessage(reason, "无法读取 Pi 能力"));
      }
    }));
    return () => { active = false; };
  }, [api, capabilities, projectId, route, snapshot]);

  const visibleTasks = useMemo(() => snapshot === undefined || route.page !== "queue" ? [] : snapshot.tasks.filter((task) => {
    if (route.projectId !== undefined && task.projectId !== route.projectId) return false;
    return isTaskInScope(task, route.scope);
  }), [route, snapshot]);
  const requestedTask = route.page === "queue" && route.taskId !== undefined ? snapshot?.tasks.find((task) => task.id === route.taskId) : undefined;
  const selectedTask = route.page === "queue" ? requestedTask ?? visibleTasks[0] : undefined;
  const messageTaskId = selectedTask?.id;
  const loadSelectedMessages = useCallback((stepRunId: string): Promise<readonly SessionMessage[]> => messageTaskId === undefined ? Promise.resolve([]) : api.getStepMessages(messageTaskId, stepRunId), [api, messageTaskId]);

  const navigate = (next: AppRoute): void => {
    const href = routeHref(next);
    if (window.location.hash === href) setRoute(next);
    else {
      if (stageScrollBoundary(next) !== stageScrollBoundary(route)) window.dispatchEvent(new Event(BEFORE_ROUTE_CHANGE_EVENT));
      window.location.hash = href.slice(1);
    }
  };
  const mutate = async (operation: () => Promise<FactorySnapshot>): Promise<FactorySnapshot | undefined> => {
    setError(undefined);
    try {
      const next = await operation();
      setSnapshot(next);
      setConnected(true);
      return next;
    } catch (reason: unknown) {
      setError(errorMessage(reason, "操作未完成"));
      return undefined;
    }
  };

  if (snapshot === undefined) {
    return <div className="boot-state"><span className="factory-mark"><i /><i /><i /><i /></span><h1>SSSF</h1><p>{error ?? "正在连接本地软件工厂…"}</p><small>真实应用入口 · http://127.0.0.1:5173</small></div>;
  }

  const activeWorkflowId = route.page === "workflows" && route.mode === "editor" ? route.workflowId : undefined;
  const selectedWorkflow = activeWorkflowId === NEW_WORKFLOW_SELECTION ? undefined : snapshot.workflows.find((workflow) => workflow.id === activeWorkflowId);
  const selectedDraft = projectId === undefined ? null : snapshot.drafts.find((draft) => draft.projectId === projectId) ?? null;

  return (
    <AppShell snapshot={snapshot} route={route} connected={connected} preview={preview} theme={theme} density={density} restoreStageScroll={restoreStageScroll} onTheme={setTheme}>
      {route.page === "queue" && <div className="workspace-layout"><FactoryBoard key={`${route.scope}:${route.projectId ?? "all"}`} snapshot={snapshot} scope={route.scope} {...(route.projectId === undefined ? {} : { projectId: route.projectId })} {...(selectedTask === undefined ? {} : { selectedTaskId: selectedTask.id })} />{selectedTask === undefined ? <aside className="task-inspector empty-inspector"><p>当前范围没有可检查的任务。</p></aside> : <TaskInspector key={selectedTask.id} task={selectedTask} initialTab={route.tab} onTabChange={(tab) => navigate({ ...route, taskId: selectedTask.id, tab })} onAction={async (action) => { const next = await mutate(() => dispatchTaskAction(api, selectedTask.id, action)); followTaskAfterMutation(next, selectedTask.id, route, navigate); }} onMerge={async () => { const next = await mutate(() => api.mergeTask(selectedTask.id)); followTaskAfterMutation(next, selectedTask.id, route, navigate); }} loadMessages={loadSelectedMessages} />}</div>}
      {route.page === "projects" && <ProjectsPage snapshot={snapshot} {...(route.projectId === undefined ? {} : { projectId: route.projectId })} onAddProject={async (path) => { const before = new Set(snapshot.projects.map((project) => project.id)); const next = await mutate(() => api.addProject(path)); const added = next?.projects.find((project) => !before.has(project.id)); if (added !== undefined) navigate({ page: "projects", projectId: added.id }); return next !== undefined; }} />}
      {route.page === "workflows" && route.mode === "library" && <WorkflowLibrary snapshot={snapshot} {...(route.projectId === undefined ? {} : { projectId: route.projectId })} />}
      {route.page === "workflows" && route.mode === "editor" && (projectId === undefined ? <NoProjectWorkflowView /> : <WorkflowEditor key={`${activeWorkflowId ?? NEW_WORKFLOW_SELECTION}-${projectId}`} projectId={projectId} workflow={selectedWorkflow} workflows={snapshot.workflows.filter((workflow) => workflow.projectId === projectId || workflow.projectId === null)} selectedWorkflowId={activeWorkflowId ?? NEW_WORKFLOW_SELECTION} draft={selectedDraft} capabilities={capabilities.get(projectId) ?? null} onSelectWorkflow={(workflowId) => navigate({ page: "workflows", mode: "editor", projectId, workflowId })} onNewWorkflow={() => navigate({ page: "workflows", mode: "editor", projectId, workflowId: NEW_WORKFLOW_SELECTION })} onSave={async (input) => {
        const before = snapshot.workflows;
        const owned = selectedWorkflow?.projectId === projectId ? selectedWorkflow : undefined;
        const next = await mutate(() => owned === undefined ? api.createWorkflow(input) : api.updateWorkflow(owned.id, input));
        const workflowId = owned?.id ?? (next === undefined ? undefined : newProjectWorkflowId(before, next.workflows, projectId));
        if (workflowId !== undefined) navigate({ page: "workflows", mode: "editor", projectId, workflowId });
      }} onImport={async (workflow) => { const before = snapshot.workflows; const next = await mutate(() => api.importWorkflow({ projectId, workflow })); const workflowId = next === undefined ? undefined : newProjectWorkflowId(before, next.workflows, projectId); if (workflowId !== undefined) navigate({ page: "workflows", mode: "editor", projectId, workflowId }); }} onStartDraft={async (input) => { await mutate(() => api.startWorkflowDraft(input)); }} onContinueDraft={async (message) => { if (selectedDraft !== null) await mutate(() => api.continueWorkflowDraft(selectedDraft.id, message)); }} onSaveDraft={async (name) => { if (selectedDraft === null) return; const before = snapshot.workflows; const next = await mutate(() => api.saveWorkflowDraft(selectedDraft.id, name)); const workflowId = next === undefined ? undefined : newProjectWorkflowId(before, next.workflows, projectId); if (workflowId !== undefined) navigate({ page: "workflows", mode: "editor", projectId, workflowId }); }} onDiscardDraft={async () => { if (selectedDraft !== null) await mutate(() => api.discardWorkflowDraft(selectedDraft.id)); }} />)}
      {route.page === "new-task" && <NewTaskPage key={route.projectId ?? "default"} snapshot={snapshot} {...(route.projectId === undefined ? {} : { initialProjectId: route.projectId })} onCreate={async (input) => { const before = new Set(snapshot.tasks.map((task) => task.id)); const next = await mutate(() => api.createTask(input)); const task = next?.tasks.find((candidate) => !before.has(candidate.id)); if (task !== undefined) navigate({ page: "queue", scope: "all", projectId: task.projectId, taskId: task.id, tab: "overview" }); return next !== undefined; }} />}
      {route.page === "settings" && <SettingsPage snapshot={snapshot} connected={connected} preview={preview} theme={theme} density={density} autoRefresh={autoRefresh} capabilities={capabilities} onTheme={setTheme} onDensity={setDensity} onAutoRefresh={setAutoRefresh} />}
      {error !== undefined && <div className="error-toast" role="alert"><strong>操作未完成</strong><span>{error}</span><button type="button" aria-label="关闭错误" onClick={() => setError(undefined)}>×</button></div>}
    </AppShell>
  );
}

export function NoProjectWorkflowView(): ReactElement {
  return <main className="empty-view"><p>先添加项目，再设计项目工作流。</p><a className="primary-button" href={routeHref({ page: "projects" })}>返回项目并添加仓库</a></main>;
}

export function selectWorkflowIdForProject(workflows: readonly Workflow[], projectId: string | undefined, preferredId: string | undefined): string | undefined {
  const preferred = workflows.find((workflow) => workflow.id === preferredId);
  if (preferred !== undefined && preferred.projectId === projectId && projectId !== undefined) return preferred.id;
  const owned = workflows.find((workflow) => workflow.projectId === projectId && projectId !== undefined);
  if (owned !== undefined) return owned.id;
  if (preferred?.projectId === null) return preferred.id;
  return workflows.find((workflow) => workflow.projectId === null)?.id;
}

export function workflowSelectionAfterRefresh(workflows: readonly Workflow[], projectId: string | undefined, current: string | undefined): string | undefined {
  if (current === NEW_WORKFLOW_SELECTION) return current;
  return workflows.some((workflow) => workflow.id === current) ? current : selectWorkflowIdForProject(workflows, projectId, current);
}

export function workflowMutationMode(workflow: Workflow | undefined, projectId: string): "create" | "update" {
  return workflow?.projectId === projectId ? "update" : "create";
}

export function newProjectWorkflowId(before: readonly Workflow[], after: readonly Workflow[], projectId: string): string | undefined {
  const previousIds = new Set(before.map((workflow) => workflow.id));
  return after.find((workflow) => workflow.projectId === projectId && !previousIds.has(workflow.id))?.id ?? after.find((workflow) => workflow.projectId === projectId)?.id;
}

async function dispatchTaskAction(api: ProductApi, taskId: string, action: TaskAction): Promise<FactorySnapshot> {
  switch (action.action) {
    case "approve": return api.approveTask(taskId);
    case "append": return api.appendInstruction(taskId, action.message);
    case "pause": return api.pauseTask(taskId);
    case "resume": return api.resumeTask(taskId);
    case "skip": return api.skipTask(taskId);
    case "retry": return api.retryTask(taskId);
    case "reset": return api.resetTask(taskId);
    case "return": return api.returnTask(taskId, action.stepId);
    case "cancel": return api.cancelTask(taskId);
    default: throw new Error("Unsupported task action.");
  }
}

function followTaskAfterMutation(snapshot: FactorySnapshot | undefined, taskId: string, route: Extract<AppRoute, { readonly page: "queue" }>, navigate: (route: AppRoute) => void): void {
  const task = snapshot?.tasks.find((candidate) => candidate.id === taskId);
  if (task === undefined || isTaskInScope(task, route.scope)) return;
  navigate({ ...route, scope: primaryQueueScope(task), taskId });
}

function primaryQueueScope(task: TaskRecord): QueueScope {
  if (task.status === "running" || task.status === "draft") return "running";
  if (task.status === "delivery_ready") return "delivery";
  if (task.status === "merged" || task.status === "cancelled") return "history";
  return "attention";
}

function currentRoute(): AppRoute {
  return typeof window === "undefined" ? { page: "queue", scope: "all", tab: "overview" } : parseRoute(window.location.hash);
}

function initialTheme(): Theme {
  if (typeof document !== "undefined" && document.documentElement.getAttribute("data-theme") === "light") return "light";
  if (typeof document !== "undefined" && document.documentElement.getAttribute("data-theme") === "dark") return "dark";
  return "dark";
}

function storedChoice<Value extends string>(key: string, values: readonly Value[], fallback: Value): Value {
  if (typeof localStorage === "undefined") return fallback;
  try {
    const value = localStorage.getItem(key);
    return values.find((candidate) => candidate === value) ?? fallback;
  } catch {
    return fallback;
  }
}

function storedBoolean(key: string, fallback: boolean): boolean {
  return storedChoice(key, ["true", "false"], fallback ? "true" : "false") === "true";
}

function store(key: string, value: string): void {
  try { localStorage.setItem(key, value); } catch { /* Browsers may deny local storage in private contexts. */ }
}

function routeDocumentTitle(route: AppRoute): string {
  if (route.page === "queue") return { all: "任务总览", attention: "需要我处理", running: "运行中", delivery: "待交付", history: "历史任务" }[route.scope];
  if (route.page === "projects") return "项目";
  if (route.page === "workflows") return route.mode === "editor" ? "工作流编辑器" : "工作流";
  if (route.page === "new-task") return "创建开发任务";
  return "设置与健康";
}

function errorMessage(reason: unknown, fallback: string): string {
  return reason instanceof ApiResponseError ? reason.message : fallback;
}
