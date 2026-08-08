import type { FactorySnapshot } from "@sssf/shared";
import { type ReactElement, type ReactNode, useEffect, useLayoutEffect, useRef, useState } from "react";
import { countRunningSessions, isAttentionTask } from "./factory-board.js";
import { type AppRoute, parseRoute, type QueueScope, routeHref } from "./router.js";

export const BEFORE_ROUTE_CHANGE_EVENT = "sssf:before-route-change";

interface AppShellProps {
  readonly snapshot: FactorySnapshot;
  readonly route: AppRoute;
  readonly connected: boolean;
  readonly preview: boolean;
  readonly theme: "light" | "dark";
  readonly density: "comfortable" | "compact";
  readonly restoreStageScroll: boolean;
  readonly onTheme: (theme: "light" | "dark") => void;
  readonly children: ReactNode;
}

export function AppShell({ snapshot, route, connected, preview, theme, density, restoreStageScroll, onTheme, children }: AppShellProps): ReactElement {
  const [query, setQuery] = useState("");
  const searchRef = useRef<HTMLInputElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const departingStage = useRef<HTMLDivElement | null>(null);
  const stageScrollPositions = useRef(new Map<string, number>());
  const previousScrollBoundary = useRef<string | undefined>(undefined);
  const scrollBoundary = stageScrollBoundary(route);
  const lowerQuery = query.trim().toLocaleLowerCase("zh-CN");
  const counts = {
    all: snapshot.tasks.length,
    attention: snapshot.tasks.filter(isAttentionTask).length,
    running: snapshot.tasks.filter((task) => task.status === "running" || task.status === "draft").length,
    delivery: snapshot.tasks.filter((task) => task.status === "delivery_ready").length,
    history: snapshot.tasks.filter((task) => task.status === "merged" || task.status === "cancelled").length,
  };
  const matches = lowerQuery.length === 0 ? [] : [
    ...snapshot.tasks.filter((task) => task.goal.toLocaleLowerCase("zh-CN").includes(lowerQuery)).slice(0, 4).map((task) => ({ id: `task-${task.id}`, type: "任务", title: task.goal, meta: task.taskBranch, href: routeHref({ page: "queue", scope: "all", taskId: task.id, tab: "overview" }) })),
    ...snapshot.projects.filter((project) => `${project.name} ${project.canonicalPath}`.toLocaleLowerCase("zh-CN").includes(lowerQuery)).slice(0, 3).map((project) => ({ id: `project-${project.id}`, type: "项目", title: project.name, meta: project.canonicalPath, href: routeHref({ page: "projects", projectId: project.id }) })),
    ...snapshot.workflows.filter((workflow) => `${workflow.name} ${workflow.description}`.toLocaleLowerCase("zh-CN").includes(lowerQuery)).slice(0, 3).map((workflow) => ({ id: `workflow-${workflow.id}`, type: "工作流", title: workflow.name, meta: `${String(workflow.steps.length)} 步`, href: routeHref({ page: "workflows", mode: "editor", ...(workflow.projectId === null ? {} : { projectId: workflow.projectId }), workflowId: workflow.id }) })),
  ];

  useEffect(() => {
    const keydown = (event: KeyboardEvent): void => {
      if (!(event.metaKey || event.ctrlKey)) {
        if (event.key === "Escape" && document.activeElement === searchRef.current) {
          setQuery("");
          searchRef.current?.blur();
        }
        return;
      }
      const key = event.key.toLocaleLowerCase();
      if (key === "k") {
        event.preventDefault();
        searchRef.current?.focus();
      }
      if (key === "n") {
        event.preventDefault();
        const next = optionalProjectRoute({ page: "new-task" }, selectedProjectId(route));
        if (stageScrollBoundary(next) !== scrollBoundary) window.dispatchEvent(new Event(BEFORE_ROUTE_CHANGE_EVENT));
        window.location.hash = routeHref(next).slice(1);
      }
      if (key === ",") {
        event.preventDefault();
        if (stageScrollBoundary({ page: "settings" }) !== scrollBoundary) window.dispatchEvent(new Event(BEFORE_ROUTE_CHANGE_EVENT));
        window.location.hash = routeHref({ page: "settings" });
      }
    };
    window.addEventListener("keydown", keydown);
    return () => window.removeEventListener("keydown", keydown);
  }, [route, scrollBoundary]);

  useEffect(() => {
    const preserveStageScroll = (): void => {
      const stage = stageRef.current;
      if (stage === null) return;
      const boundary = stage.getAttribute("data-scroll-boundary");
      if (boundary === null) return;
      stageScrollPositions.current.set(boundary, stage.scrollTop);
      departingStage.current = stage;
    };
    const click = (event: MouseEvent): void => {
      if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      const target = event.target;
      if (!(target instanceof Element)) return;
      const anchor = target.closest("a");
      const href = anchor?.getAttribute("href");
      if (href === null || href === undefined || !href.startsWith("#/") || anchor?.getAttribute("target") === "_blank") return;
      if (stageScrollBoundary(parseRoute(href)) !== scrollBoundary) preserveStageScroll();
    };
    const history = (): void => {
      if (stageScrollBoundary(parseRoute(window.location.hash)) !== scrollBoundary) preserveStageScroll();
    };
    document.addEventListener("click", click, true);
    window.addEventListener("popstate", history);
    window.addEventListener(BEFORE_ROUTE_CHANGE_EVENT, preserveStageScroll);
    return () => {
      document.removeEventListener("click", click, true);
      window.removeEventListener("popstate", history);
      window.removeEventListener(BEFORE_ROUTE_CHANGE_EVENT, preserveStageScroll);
    };
  }, [scrollBoundary]);

  useEffect(() => {
    const previous = window.history.scrollRestoration;
    window.history.scrollRestoration = "manual";
    return () => { window.history.scrollRestoration = previous; };
  }, []);

  useLayoutEffect(() => {
    const stage = stageRef.current;
    const crossedPageBoundary = previousScrollBoundary.current !== scrollBoundary;
    previousScrollBoundary.current = scrollBoundary;
    if (stage === null || (!crossedPageBoundary && !restoreStageScroll)) return;
    const desiredScrollTop = restoreStageScroll ? stageScrollPositions.current.get(scrollBoundary) ?? 0 : 0;
    stage.scrollTop = desiredScrollTop;
    departingStage.current = null;
    let secondFrame: number | undefined;
    const firstFrame = window.requestAnimationFrame(() => {
      secondFrame = window.requestAnimationFrame(() => {
        if (stageRef.current === stage) stage.scrollTop = desiredScrollTop;
      });
    });
    return () => {
      window.cancelAnimationFrame(firstFrame);
      if (secondFrame !== undefined) window.cancelAnimationFrame(secondFrame);
      if (departingStage.current !== stage) stageScrollPositions.current.set(scrollBoundary, stage.scrollTop);
    };
  }, [restoreStageScroll, scrollBoundary]);

  return (
    <div className="product app-shell" data-density={density}>
      <header className="top-bar">
        <a className="top-brand" href={routeHref({ page: "queue", scope: "all", tab: "overview" })}><span className="factory-mark" aria-hidden="true"><i /><i /><i /><i /></span><strong>SSSF / FACTORY</strong></a>
        <div className="top-center"><span className="route-context">{routeTitle(route)}</span><label className="global-search"><span aria-hidden="true">⌕</span><input ref={searchRef} value={query} onChange={(event) => setQuery(event.currentTarget.value)} placeholder="搜索任务、项目或工作流" aria-label="搜索任务、项目或工作流" /><kbd>⌘ K</kbd></label></div>
        <div className="top-status"><span className={connected ? "online" : "offline"}><i />{preview ? "PREVIEW" : connected ? "Daemon 已连接" : "Daemon 断开"}</span><b>Pi {countRunningSessions(snapshot.tasks)}</b><button type="button" onClick={() => onTheme(theme === "dark" ? "light" : "dark")} aria-label={theme === "dark" ? "切换浅色主题" : "切换深色主题"}>{theme === "dark" ? "浅色" : "深色"}</button></div>
        {query.length > 0 && <div className="search-results" role="dialog" aria-label="搜索结果"><header><span>快速前往</span><button type="button" onClick={() => setQuery("")}>ESC</button></header>{matches.map((match) => <a href={match.href} key={match.id} onClick={() => setQuery("")}><span className="search-result-type">{match.type}</span><strong className="search-result-title">{match.title}</strong><small className="search-result-meta">{match.meta}</small></a>)}{matches.length === 0 && <p>没有匹配的任务、项目或工作流。</p>}</div>}
      </header>

      <aside className="app-rail" aria-label="主导航">
        <a className="create-task-link" href={newTaskHref(selectedProjectId(route))}><span>＋</span> 创建开发任务 <kbd>⌘ N</kbd></a>
        <p className="rail-label">生产队列</p>
        <nav className="queue-nav">
          <QueueLink scope="all" label="任务总览" count={counts.all} route={route} />
          <QueueLink scope="attention" label="需要我处理" count={counts.attention} route={route} tone="attention" />
          <QueueLink scope="running" label="运行中" count={counts.running} route={route} />
          <QueueLink scope="delivery" label="待交付" count={counts.delivery} route={route} />
          <QueueLink scope="history" label="历史任务" count={counts.history} route={route} />
        </nav>
        <p className="rail-label">本地项目</p>
        <nav className="rail-projects">
          {snapshot.projects.map((project) => {
            const tasks = snapshot.tasks.filter((task) => task.projectId === project.id);
            const hasAttention = tasks.some(isAttentionTask);
            const hasRunning = tasks.some((task) => task.status === "running" || task.status === "draft");
            const active = route.page === "projects" && route.projectId === project.id;
            return <a className={active ? "active" : ""} aria-current={active ? "page" : undefined} href={routeHref({ page: "projects", projectId: project.id })} key={project.id}><span>{project.name}</span><i className={hasAttention ? "attention" : hasRunning ? "running" : "quiet"} /></a>;
          })}
          {snapshot.projects.length === 0 && <a href={routeHref({ page: "projects" })}>＋ 添加项目</a>}
        </nav>
        <nav className="system-nav">
          <a className={route.page === "projects" && route.projectId === undefined ? "active" : ""} href={routeHref({ page: "projects" })}><span>项目</span><b>{snapshot.projects.length}</b></a>
          <a className={route.page === "workflows" ? "active" : ""} href={routeHref({ page: "workflows", mode: "library" })}><span>工作流</span><b>{snapshot.workflows.length}</b></a>
          <a className={route.page === "settings" ? "active" : ""} href={routeHref({ page: "settings" })}><span>设置</span><kbd>⌘ ,</kbd></a>
        </nav>
        <footer><span>数据已同步 · {preview ? "预览" : connected ? "刚刚" : "连接中断"}</span><b className={connected ? "good" : "bad"}><i /> {connected ? "本地状态正常" : "等待 Daemon"}</b></footer>
      </aside>

      <div key={scrollBoundary} ref={stageRef} className="app-stage" data-scroll-boundary={scrollBoundary} onScroll={(event) => {
        if (event.currentTarget === departingStage.current || event.currentTarget !== stageRef.current) return;
        const boundary = event.currentTarget.getAttribute("data-scroll-boundary");
        if (boundary !== null) stageScrollPositions.current.set(boundary, event.currentTarget.scrollTop);
      }}>{children}</div>
    </div>
  );
}

function QueueLink({ scope, label, count, route, tone = "" }: Readonly<{ scope: QueueScope; label: string; count: number; route: AppRoute; tone?: string }>): ReactElement {
  const active = route.page === "queue" && route.scope === scope;
  return <a className={`${tone}${active ? " active" : ""}`} aria-current={active ? "page" : undefined} href={routeHref({ page: "queue", scope, tab: "overview" })}><span>{label}</span><b>{count}</b></a>;
}

function routeTitle(route: AppRoute): string {
  if (route.page === "queue") return { all: "任务总览", attention: "需要我处理", running: "运行中", delivery: "待交付", history: "历史任务" }[route.scope];
  if (route.page === "projects") return route.projectId === undefined ? "项目" : "项目详情";
  if (route.page === "workflows") return route.mode === "library" ? "工作流" : "工作流编辑器";
  if (route.page === "new-task") return "创建开发任务";
  return "设置与健康";
}

function selectedProjectId(route: AppRoute): string | undefined {
  return "projectId" in route ? route.projectId : undefined;
}

function newTaskHref(projectId: string | undefined): string {
  return routeHref(projectId === undefined ? { page: "new-task" } : { page: "new-task", projectId });
}

export function stageScrollBoundary(route: AppRoute): string {
  if (route.page !== "queue") return routeHref(route);
  return routeHref({ page: "queue", scope: route.scope, ...(route.projectId === undefined ? {} : { projectId: route.projectId }), tab: "overview" });
}

function optionalProjectRoute(route: Extract<AppRoute, { readonly page: "new-task" }>, projectId: string | undefined): AppRoute {
  return projectId === undefined ? route : { ...route, projectId };
}
