import { calculateTaskProgress, type FactorySnapshot, type StepRun, type TaskRecord } from "@sssf/shared";
import { type ReactElement, useEffect, useRef } from "react";
import type { QueueScope } from "./router.js";
import { routeHref } from "./router.js";

const STATUS_LABEL: Readonly<Record<TaskRecord["status"], string>> = {
  draft: "草稿",
  running: "运行中",
  awaiting_user: "需要处理",
  interrupted: "已中断",
  delivery_ready: "待交付",
  merged: "已合并",
  failed: "失败",
  cancelled: "已终止",
};

const SCOPE_COPY: Readonly<Record<QueueScope, { readonly eyebrow: string; readonly title: string; readonly description: string }>> = {
  all: { eyebrow: "PRODUCTION QUEUE / ALL", title: "任务总览", description: "跨项目查看需要介入、正在执行和等待交付的开发任务。" },
  attention: { eyebrow: "PRODUCTION QUEUE / ATTENTION", title: "需要我处理", description: "只保留需要决策、恢复、修复或明确交付的任务。" },
  running: { eyebrow: "PRODUCTION QUEUE / RUNNING", title: "运行中", description: "查看正在由 Pi session 推进的任务与下一步。" },
  delivery: { eyebrow: "PRODUCTION QUEUE / DELIVERY", title: "待交付", description: "检查统一交付摘要，再决定是否合并到目标分支。" },
  history: { eyebrow: "PRODUCTION QUEUE / HISTORY", title: "历史任务", description: "保留已合并和已终止任务的最终运行记录。" },
};

export interface FactoryBoardProps {
  readonly snapshot: FactorySnapshot;
  readonly scope: QueueScope;
  readonly projectId?: string;
  readonly selectedTaskId?: string;
}

export function FactoryBoard({ snapshot, scope, projectId, selectedTaskId }: FactoryBoardProps): ReactElement {
  const project = snapshot.projects.find((candidate) => candidate.id === projectId);
  const scopedTasks = projectId === undefined ? snapshot.tasks : snapshot.tasks.filter((task) => task.projectId === projectId);
  const attention = scopedTasks.filter(isAttentionTask);
  const running = scopedTasks.filter((task) => task.status === "running" || task.status === "draft");
  const delivery = scopedTasks.filter((task) => task.status === "delivery_ready");
  const history = scopedTasks.filter((task) => task.status === "merged" || task.status === "cancelled");
  const groups = scope === "all" ? [
    { title: "需要我处理", tone: "attention", tasks: scopedTasks.filter((task) => task.status === "awaiting_user" || task.status === "interrupted" || task.status === "failed") },
    { title: "运行中", tone: "running", tasks: running },
    { title: "待交付", tone: "delivery", tasks: delivery },
    { title: "最近完成", tone: "recent", tasks: history },
  ] as const : [{
    title: SCOPE_COPY[scope].title,
    tone: scope === "history" ? "recent" : scope,
    tasks: scope === "attention" ? attention : scope === "running" ? running : scope === "delivery" ? delivery : history,
  }] as const;
  const copy = SCOPE_COPY[scope];

  return (
    <main className="factory-board" data-page={`tasks-${scope}`}>
      <header className="board-head page-header">
        <div><p className="eyebrow">{copy.eyebrow}</p><h1>{copy.title}</h1><p>{project === undefined ? copy.description : `${project.name} · ${copy.description}`}</p></div>
        <a className="primary-button" href={routeHref({ page: "new-task", ...(projectId === undefined ? {} : { projectId }) })}>＋ 新任务</a>
      </header>
      <section className="queue-metrics" aria-label="生产队列范围">
        <QueueMetric href={queueHref("attention", projectId)} label="需要我处理" count={attention.length} note="批准、阻塞、中断或交付" tone="attention" active={scope === "attention"} />
        <QueueMetric href={queueHref("running", projectId)} label="正在运行" count={running.length} note={`${String(countRunningSessions(scopedTasks))} 个 Pi session`} tone="running" active={scope === "running"} />
        <QueueMetric href={queueHref("delivery", projectId)} label="等待交付" count={delivery.length} note="均未自动合并" tone="delivery" active={scope === "delivery"} />
        <QueueMetric href={queueHref("all", projectId)} label="全部任务" count={scopedTasks.length} note={project === undefined ? `${String(snapshot.projects.length)} 个本地项目` : project.name} tone="all" active={scope === "all"} />
      </section>
      <div className="queue-context"><span>{project === undefined ? "范围 · 全部项目" : `范围 · ${project.name}`}</span>{project !== undefined && <a href={routeHref({ page: "queue", scope, tab: "overview" })}>清除项目范围</a>}<span>按最近有效进展排序</span></div>
      <div className="queue-groups">
        {groups.map((group) => (
          <section className={`queue-group ${group.tone}`} key={group.title}>
            <header><h2>{group.title}</h2><span>{group.tasks.length}</span></header>
            <div className="task-list">
              {group.tasks.map((task) => <TaskRow key={task.id} task={task} projectName={snapshot.projects.find((candidate) => candidate.id === task.projectId)?.name ?? "未知项目"} selected={task.id === selectedTaskId} href={routeHref({ page: "queue", scope, ...(projectId === undefined ? {} : { projectId }), taskId: task.id, tab: "overview" })} />)}
              {group.tasks.length === 0 && <p className="empty-group">当前范围没有任务。</p>}
            </div>
          </section>
        ))}
      </div>
    </main>
  );
}

function QueueMetric({ href, label, count, note, tone, active }: Readonly<{ href: string; label: string; count: number; note: string; tone: string; active: boolean }>): ReactElement {
  return <a className={`queue-metric ${tone}${active ? " active" : ""}`} href={href}><strong>{count}</strong><span><b>{label}</b><small>{note}</small></span></a>;
}

function TaskRow({ task, projectName, selected, href }: Readonly<{ task: TaskRecord; projectName: string; selected: boolean; href: string }>): ReactElement {
  const rowRef = useRef<HTMLAnchorElement>(null);
  const progress = calculateTaskProgress(task);
  const current = task.workflowSnapshot.steps.find((step) => step.id === task.currentStepId);
  const run = current === undefined ? task.stepRuns.at(-1) : latestRun(task.stepRuns, current.id);
  const visibleStep = current ?? task.workflowSnapshot.steps.find((step) => step.id === run?.stepId);
  const lastCompleted = run?.finalSummary ?? run?.progress?.completed.at(-1) ?? "尚无完成项";
  const next = run?.progress?.next ?? "等待下一步";
  useEffect(() => {
    if (selected) rowRef.current?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [selected]);
  return (
    <a ref={rowRef} className={`task-row status-${task.status}${selected ? " selected" : ""}`} href={href} aria-current={selected ? "true" : undefined}>
      <span className="task-stripe" aria-hidden="true" />
      <span className="task-copy">
        <span className="task-meta"><b>{STATUS_LABEL[task.status]}</b><span>项目 · {projectName}</span><time dateTime={task.updatedAt}>{formatTime(task.updatedAt)}</time></span>
        <strong>{task.goal}</strong>
        <small>{visibleStep?.name ?? "等待启动"} · Pi · {run?.piSessionId ?? "未连接"} · Run · {run?.status ?? "未启动"} · 最近完成 · {lastCompleted}</small>
        <small>下一步 · {next} · Worktree · <code>{task.worktreePath}</code></small>
      </span>
      <span className="task-progress"><b>{progress}%</b><i><span style={{ width: `${String(progress)}%` }} /></i></span>
    </a>
  );
}

function queueHref(scope: QueueScope, projectId: string | undefined): string {
  return routeHref({ page: "queue", scope, ...(projectId === undefined ? {} : { projectId }), tab: "overview" });
}

export function isAttentionTask(task: TaskRecord): boolean {
  return task.status === "awaiting_user" || task.status === "interrupted" || task.status === "failed" || task.status === "delivery_ready";
}

export function isTaskInScope(task: TaskRecord, scope: QueueScope): boolean {
  if (scope === "all") return true;
  if (scope === "attention") return isAttentionTask(task);
  if (scope === "running") return task.status === "running" || task.status === "draft";
  if (scope === "delivery") return task.status === "delivery_ready";
  return task.status === "merged" || task.status === "cancelled";
}

export function countRunningSessions(tasks: readonly TaskRecord[]): number {
  return new Set(tasks.flatMap((task) => task.stepRuns.filter((run) => run.status === "running").map((run) => run.piSessionId).filter((id) => id !== null))).size;
}

function latestRun(runs: readonly StepRun[], stepId: string): StepRun | undefined {
  return runs.filter((run) => run.stepId === stepId).reduce<StepRun | undefined>((latest, run) => latest === undefined || run.attempt > latest.attempt ? run : latest, undefined);
}

function formatTime(value: string): string {
  return new Intl.DateTimeFormat("zh-CN", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false }).format(new Date(value));
}
