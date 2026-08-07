import { calculateTaskProgress, type FactorySnapshot, type StepRun, type TaskRecord } from "@sssf/shared";
import { useEffect, useState, type FormEvent, type ReactElement } from "react";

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

export interface FactoryBoardProps {
  readonly snapshot: FactorySnapshot;
  readonly selectedProjectId: string | undefined;
  readonly selectedTaskId: string | undefined;
  readonly onSelectProject: (projectId: string) => void;
  readonly onSelectTask: (taskId: string) => void;
  readonly onAddProject: (path: string) => Promise<void>;
  readonly onCreateTask: (goal: string, targetBranch: string, workflowId: string) => Promise<void>;
  readonly onEditWorkflows: () => void;
}

export function FactoryBoard(props: FactoryBoardProps): ReactElement {
  const [adding, setAdding] = useState(false);
  const [creating, setCreating] = useState(false);
  const [scope, setScope] = useState<"all" | "project">("all");
  const [path, setPath] = useState("");
  const [goal, setGoal] = useState("");
  const [targetBranch, setTargetBranch] = useState("main");
  const projectWorkflows = props.snapshot.workflows.filter((workflow) => workflow.projectId === props.selectedProjectId);
  const defaultTaskWorkflowId = projectWorkflows[0]?.id ?? "";
  const [taskWorkflowId, setTaskWorkflowId] = useState(defaultTaskWorkflowId);
  useEffect(() => setTaskWorkflowId(defaultTaskWorkflowId), [defaultTaskWorkflowId]);
  const projectTasks = scope === "all" ? props.snapshot.tasks : props.snapshot.tasks.filter((task) => task.projectId === props.selectedProjectId);
  const groups = [
    { title: "需要我处理", tone: "attention", tasks: projectTasks.filter((task) => task.status === "awaiting_user" || task.status === "interrupted" || task.status === "failed") },
    { title: "运行中", tone: "running", tasks: projectTasks.filter((task) => task.status === "running" || task.status === "draft") },
    { title: "待交付", tone: "delivery", tasks: projectTasks.filter((task) => task.status === "delivery_ready") },
    { title: "最近完成", tone: "recent", tasks: projectTasks.filter((task) => task.status === "merged" || task.status === "cancelled") },
  ] as const;

  const submitPath = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    await props.onAddProject(path);
    setPath("");
    setAdding(false);
  };
  const submitGoal = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    if (taskWorkflowId.length === 0) return;
    await props.onCreateTask(goal, targetBranch, taskWorkflowId);
    setGoal("");
    setCreating(false);
  };

  return (
    <>
      <aside className="project-rail">
        <div className="rail-brand"><span className="brand-mark">S</span><span><strong>SSSF</strong><small>LOCAL FACTORY</small></span></div>
        <nav aria-label="工厂导航">
          <button className={`rail-link${scope === "all" ? " active" : ""}`} type="button" onClick={() => setScope("all")}>任务总览 <span>{props.snapshot.tasks.length}</span></button>
          <button className="rail-link" type="button" onClick={props.onEditWorkflows}>工作流 <span>{props.snapshot.workflows.length}</span></button>
        </nav>
        <p className="section-label">本地项目</p>
        <div className="project-list">
          {props.snapshot.projects.map((project) => (
            <button className={`project-item${scope === "project" && project.id === props.selectedProjectId ? " selected" : ""}`} type="button" key={project.id} onClick={() => { setScope("project"); props.onSelectProject(project.id); }}>
              <span className="project-glyph">{project.name.slice(0, 1).toUpperCase()}</span>
              <span><strong>{project.name}</strong><small>{project.canonicalPath}</small></span>
            </button>
          ))}
        </div>
        {adding ? (
          <form className="rail-form" onSubmit={(event) => void submitPath(event)}>
            <label htmlFor="project-path">本地 Git 仓库</label>
            <input id="project-path" value={path} onChange={(event) => setPath(event.currentTarget.value)} placeholder="/Users/me/project" required />
            <div><button type="button" onClick={() => setAdding(false)}>取消</button><button type="submit">添加</button></div>
          </form>
        ) : <button className="add-project" type="button" onClick={() => setAdding(true)}>＋ 添加本地仓库</button>}
        <footer><i aria-hidden="true" /> 本地 Daemon <strong>已连接</strong></footer>
      </aside>

      <main className="factory-board">
        <header className="board-head">
          <div><p className="eyebrow">PRODUCTION QUEUE</p><h1>任务控制台</h1></div>
          <button className="accent-button" type="button" onClick={() => setCreating(true)}>＋ 新任务</button>
        </header>
        <form className="task-create" hidden={!creating} onSubmit={(event) => void submitGoal(event)}>
            <label htmlFor="task-goal">这次要交付什么？</label>
            <textarea id="task-goal" value={goal} onChange={(event) => setGoal(event.currentTarget.value)} rows={3} required />
            <div className="task-create-fields">
              <label htmlFor="target-branch">目标分支<input id="target-branch" value={targetBranch} onChange={(event) => setTargetBranch(event.currentTarget.value)} required /></label>
              <label htmlFor="task-workflow">项目工作流<select id="task-workflow" value={taskWorkflowId} onChange={(event) => setTaskWorkflowId(event.currentTarget.value)} disabled={projectWorkflows.length === 0}><option value="">请选择</option>{projectWorkflows.map((workflow) => <option key={workflow.id} value={workflow.id}>{workflow.name}</option>)}</select></label>
            </div>
            {projectWorkflows.length === 0 && <p className="workflow-required">先保存项目工作流，才能创建任务。 <button type="button" onClick={props.onEditWorkflows}>前往工作流编辑器</button></p>}
            <div><button type="button" onClick={() => setCreating(false)}>取消</button><button type="submit" disabled={projectWorkflows.length === 0}>开始任务</button></div>
          </form>
        <div className="queue-groups">
          {groups.map((group) => (
            <section className={`queue-group ${group.tone}`} key={group.title}>
              <header><h2>{group.title}</h2><span>{group.tasks.length}</span></header>
              <div className="task-list">
                {group.tasks.map((task) => <TaskRow key={task.id} task={task} projectName={props.snapshot.projects.find((project) => project.id === task.projectId)?.name ?? "未知项目"} selected={task.id === props.selectedTaskId} onSelect={props.onSelectTask} />)}
                {group.tasks.length === 0 && <p className="empty-group">当前没有任务</p>}
              </div>
            </section>
          ))}
        </div>
      </main>
    </>
  );
}

function TaskRow({ task, projectName, selected, onSelect }: Readonly<{ task: TaskRecord; projectName: string; selected: boolean; onSelect: (id: string) => void }>): ReactElement {
  const progress = calculateTaskProgress(task);
  const current = task.workflowSnapshot.steps.find((step) => step.id === task.currentStepId);
  const run = current === undefined ? task.stepRuns.at(-1) : latestRun(task.stepRuns, current.id);
  const visibleStep = current ?? task.workflowSnapshot.steps.find((step) => step.id === run?.stepId);
  const lastCompleted = run?.finalSummary ?? run?.progress?.completed.at(-1) ?? "尚无完成项";
  const next = run?.progress?.next ?? "等待下一步";
  return (
    <button className={`task-row status-${task.status}${selected ? " selected" : ""}`} type="button" onClick={() => onSelect(task.id)}>
      <span className="task-stripe" aria-hidden="true" />
      <span className="task-copy">
        <span className="task-meta"><b>{STATUS_LABEL[task.status]}</b><span>项目 · {projectName}</span><time dateTime={task.updatedAt}>{formatTime(task.updatedAt)}</time></span>
        <strong>{task.goal}</strong>
        <small>{visibleStep?.name ?? "等待启动"} · Pi · {run?.piSessionId ?? "未连接"} · Run · {run?.status ?? "未启动"} · 最近完成 · {lastCompleted}</small>
        <small>下一步 · {next} · Worktree · <code>{task.worktreePath}</code></small>
      </span>
      <span className="task-progress"><b>{progress}%</b><i><span style={{ width: `${String(progress)}%` }} /></i></span>
    </button>
  );
}

function latestRun(runs: readonly StepRun[], stepId: string): StepRun | undefined {
  return runs.filter((run) => run.stepId === stepId).reduce<StepRun | undefined>((latest, run) => latest === undefined || run.attempt > latest.attempt ? run : latest, undefined);
}

function formatTime(value: string): string {
  return new Intl.DateTimeFormat("zh-CN", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false }).format(new Date(value));
}
