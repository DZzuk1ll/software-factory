import { calculateTaskProgress, type FactorySnapshot, type Workflow, type WorkflowStep } from "@sssf/shared";
import { type FormEvent, type ReactElement, type ReactNode, useState } from "react";
import type { PiCapabilities, TaskInput } from "./api.js";
import { isAttentionTask } from "./factory-board.js";
import { routeHref } from "./router.js";
import { SelectControl } from "./select-control.js";

interface ProjectsPageProps {
  readonly snapshot: FactorySnapshot;
  readonly projectId?: string;
  readonly onAddProject: (path: string) => Promise<boolean>;
}

export function ProjectsPage({ snapshot, projectId, onAddProject }: ProjectsPageProps): ReactElement {
  const [adding, setAdding] = useState(false);
  const [path, setPath] = useState("");
  const [busy, setBusy] = useState(false);
  const project = snapshot.projects.find((candidate) => candidate.id === projectId);

  const submit = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    setBusy(true);
    try {
      if (await onAddProject(path)) {
        setPath("");
        setAdding(false);
      }
    } finally {
      setBusy(false);
    }
  };

  if (project !== undefined) {
    const tasks = snapshot.tasks.filter((task) => task.projectId === project.id);
    const workflows = snapshot.workflows.filter((workflow) => workflow.projectId === project.id);
    const running = tasks.filter((task) => task.status === "running" || task.status === "draft").length;
    const attention = tasks.filter(isAttentionTask).length;
    return (
      <main className="content-page project-detail-page" data-page="project-detail">
        <PageHeader eyebrow="PROJECT / OVERVIEW" title={project.name} description="项目仓库、工作流和生产任务在这里形成一个真实的运行边界。">
          <a className="quiet-button" href={routeHref({ page: "workflows", mode: "library", projectId: project.id })}>项目工作流</a>
          <a className="primary-button" href={routeHref({ page: "new-task", projectId: project.id })}>＋ 创建任务</a>
        </PageHeader>
        <section className="project-origin panel-block">
          <div><span className="signal good" /><div><small>CANONICAL REPOSITORY · {project.status.toUpperCase()}</small><strong>本地 Git 仓库已接入</strong><code>{project.canonicalPath}</code></div></div>
          <Metric label="关联任务" value={String(tasks.length)} note={`${String(running)} 项运行中`} />
          <Metric label="需要处理" value={String(attention)} note="等待你的决策" tone={attention > 0 ? "attention" : "good"} />
          <Metric label="项目工作流" value={String(workflows.length)} note={workflows[0] === undefined ? "尚未创建" : `最新 v${String(Math.max(...workflows.map((workflow) => workflow.version)))}`} />
        </section>
        <div className="detail-columns">
          <section className="panel-block">
            <SectionTitle title="最近任务" meta={`${String(tasks.length)} 个`} />
            <div className="record-list">
              {tasks.slice(0, 6).map((task) => (
                <a href={routeHref({ page: "queue", scope: "all", projectId: project.id, taskId: task.id, tab: "overview" })} className="record-row" key={task.id}>
                  <span className={`signal ${taskTone(task.status)}`} /><span className="record-copy"><strong>{task.goal}</strong><small>{task.workflowSnapshot.name} · {task.taskBranch}</small></span><b>{calculateTaskProgress(task)}%</b>
                </a>
              ))}
              {tasks.length === 0 && <EmptyState title="还没有任务" body="从这个项目创建第一个开发任务。" actionHref={routeHref({ page: "new-task", projectId: project.id })} actionLabel="创建任务" />}
            </div>
          </section>
          <section className="panel-block">
            <SectionTitle title="项目工作流" meta="任务启动时保存快照" />
            <div className="record-list">
              {workflows.map((workflow) => <a className="record-row" href={routeHref({ page: "workflows", mode: "editor", projectId: project.id, workflowId: workflow.id })} key={workflow.id}><span className="record-index">{workflow.steps.length}</span><span className="record-copy"><strong>{workflow.name}</strong><small>{workflow.description}</small></span><b>V{workflow.version}</b></a>)}
              {workflows.length === 0 && <EmptyState title="尚无项目工作流" body="从全局模板开始，或建立一条轻量线性流程。" actionHref={routeHref({ page: "workflows", mode: "library", projectId: project.id })} actionLabel="选择工作流" />}
            </div>
          </section>
        </div>
      </main>
    );
  }

  return (
    <main className="content-page" data-page="projects">
      <PageHeader eyebrow="LOCAL REPOSITORIES" title="项目" description="每个项目只绑定一个本地 Git 仓库；仓库规则仍由项目自己决定。">
        <button className="primary-button" type="button" onClick={() => setAdding((current) => !current)}>＋ 添加本地仓库</button>
      </PageHeader>
      {adding && <form className="inline-create panel-block" onSubmit={(event) => void submit(event)}><label>本地 Git 仓库路径<input value={path} onChange={(event) => setPath(event.currentTarget.value)} placeholder="/Users/me/project" required /></label><div><button className="quiet-button" type="button" onClick={() => setAdding(false)}>取消</button><button className="primary-button" type="submit" disabled={busy}>{busy ? "正在接入…" : "接入项目"}</button></div></form>}
      <section className="metric-strip" aria-label="项目概况"><Metric label="本地项目" value={String(snapshot.projects.length)} note="全部保留原仓库规则" /><Metric label="活动任务" value={String(snapshot.tasks.filter((task) => task.status === "running").length)} note="独立 worktree" /><Metric label="项目工作流" value={String(snapshot.workflows.filter((workflow) => workflow.projectId !== null).length)} note="启动时保存快照" /></section>
      <section className="project-grid">
        {snapshot.projects.map((item) => {
          const tasks = snapshot.tasks.filter((task) => task.projectId === item.id);
          const workflows = snapshot.workflows.filter((workflow) => workflow.projectId === item.id);
          return <a className="project-card" href={routeHref({ page: "projects", projectId: item.id })} key={item.id}><header><span className="project-monogram">{item.name.slice(0, 2).toUpperCase()}</span><span className="status-chip good">{item.status === "active" ? "可用" : "已归档"}</span></header><h2>{item.name}</h2><code>{item.canonicalPath}</code><footer><span><b>{tasks.length}</b> 任务</span><span><b>{workflows.length}</b> 工作流</span><span>打开项目 →</span></footer></a>;
        })}
        {snapshot.projects.length === 0 && <EmptyState title="接入第一个项目" body="选择一个本地 Git 仓库，SSSF 不会向仓库写入平台配置。" actionLabel="添加本地仓库" onAction={() => setAdding(true)} />}
      </section>
    </main>
  );
}

interface WorkflowLibraryProps {
  readonly snapshot: FactorySnapshot;
  readonly projectId?: string;
}

export function WorkflowLibrary({ snapshot, projectId }: WorkflowLibraryProps): ReactElement {
  const project = snapshot.projects.find((candidate) => candidate.id === projectId) ?? snapshot.projects[0];
  const owned = snapshot.workflows.filter((workflow) => workflow.projectId !== null && (project === undefined || workflow.projectId === project.id));
  const global = snapshot.workflows.filter((workflow) => workflow.projectId === null);
  return (
    <main className="content-page" data-page="workflows">
      <PageHeader eyebrow="WORKFLOW LIBRARY" title="工作流" description="项目工作流是任务的运行蓝图；全局模板只作为可复制的起点。">
        {project !== undefined && <a className="primary-button" href={routeHref({ page: "workflows", mode: "editor", projectId: project.id, workflowId: "new" })}>＋ 新建工作流</a>}
      </PageHeader>
      <div className="scope-bar"><span>当前项目</span><div>{snapshot.projects.map((item) => <a className={item.id === project?.id ? "active" : ""} href={routeHref({ page: "workflows", mode: "library", projectId: item.id })} key={item.id}>{item.name}</a>)}</div></div>
      <WorkflowSection title="项目工作流" meta={project?.name ?? "未选择项目"} workflows={owned} {...(project === undefined ? {} : { projectId: project.id })} />
      <WorkflowSection title="全局起点" meta="复制后独立演进" workflows={global} {...(project === undefined ? {} : { projectId: project.id })} />
    </main>
  );
}

function WorkflowSection({ title, meta, workflows, projectId }: Readonly<{ title: string; meta: string; workflows: readonly Workflow[]; projectId?: string }>): ReactElement {
  return (
    <section className="library-section panel-block">
      <SectionTitle title={title} meta={meta} />
      <div className="workflow-grid">
        {workflows.map((workflow) => <article className="workflow-card" key={workflow.id}><header><span>{workflow.projectId === null ? "GLOBAL" : `V${String(workflow.version)}`}</span><b>{workflow.steps.length} 步</b></header><h2>{workflow.name}</h2><p>{workflow.description}</p><ol>{workflow.steps.slice(0, 4).map((step, index) => <li key={step.id}><i>{String(index + 1).padStart(2, "0")}</i><span>{step.name}</span><small>{step.requiresApproval ? "需确认" : `${String(step.weight)}%`}</small></li>)}</ol>{projectId === undefined ? <button type="button" disabled>先添加项目</button> : <a href={routeHref({ page: "workflows", mode: "editor", projectId, workflowId: workflow.id })}>{workflow.projectId === null ? "以此为起点" : "打开编辑器"} →</a>}</article>)}
        {workflows.length === 0 && <p className="empty-line">当前范围没有工作流。</p>}
      </div>
    </section>
  );
}

interface NewTaskPageProps {
  readonly snapshot: FactorySnapshot;
  readonly initialProjectId?: string;
  readonly onCreate: (input: TaskInput) => Promise<boolean>;
}

export function NewTaskPage({ snapshot, initialProjectId, onCreate }: NewTaskPageProps): ReactElement {
  const firstProject = snapshot.projects.find((project) => project.id === initialProjectId) ?? snapshot.projects[0];
  const [projectId, setProjectId] = useState(firstProject?.id ?? "");
  const workflows = snapshot.workflows.filter((workflow) => workflow.projectId === projectId);
  const [workflowId, setWorkflowId] = useState(workflows[0]?.id ?? "");
  const workflow = snapshot.workflows.find((candidate) => candidate.id === workflowId && candidate.projectId === projectId);
  const [goal, setGoal] = useState("");
  const [targetBranch, setTargetBranch] = useState("main");
  const [adjusting, setAdjusting] = useState(false);
  const [steps, setSteps] = useState<readonly WorkflowStep[]>(workflow?.steps ?? []);
  const [selectedStepId, setSelectedStepId] = useState(steps[0]?.id ?? "");
  const [busy, setBusy] = useState(false);
  const selectedStep = steps.find((step) => step.id === selectedStepId) ?? steps[0];

  const selectWorkflow = (nextWorkflowId: string): void => {
    const next = snapshot.workflows.find((candidate) => candidate.id === nextWorkflowId);
    setWorkflowId(nextWorkflowId);
    setSteps(next?.steps ?? []);
    setSelectedStepId(next?.steps[0]?.id ?? "");
  };
  const selectProject = (nextProjectId: string): void => {
    const next = snapshot.workflows.find((candidate) => candidate.projectId === nextProjectId);
    setProjectId(nextProjectId);
    selectWorkflow(next?.id ?? "");
  };

  const updateStep = (change: (step: WorkflowStep) => WorkflowStep): void => {
    if (selectedStep === undefined) return;
    setSteps((current) => current.map((step) => step.id === selectedStep.id ? change(step) : step));
  };
  const submit = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    if (workflow === undefined) return;
    setBusy(true);
    try {
      await onCreate({ projectId, goal, targetBranch, workflowSnapshot: { ...workflow, steps: [...steps] } });
    } finally {
      setBusy(false);
    }
  };

  if (snapshot.projects.length === 0) return <main className="content-page"><PageHeader eyebrow="NEW TASK" title="创建开发任务" description="先接入一个本地项目，再建立任务。" /><EmptyState title="没有可用项目" body="任务必须绑定本地 Git 仓库。" actionHref={routeHref({ page: "projects" })} actionLabel="接入项目" /></main>;
  return (
    <main className="content-page new-task-page" data-page="new-task">
      <PageHeader eyebrow="NEW PRODUCTION RUN" title="创建开发任务" description="一次确认目标、工作流与分支；启动后由 SSSF 连续调度各步骤。" />
      <form className="task-wizard" onSubmit={(event) => void submit(event)}>
        <section className="panel-block form-section"><SectionTitle title="01 · 任务范围" meta="仓库与交付目标" /><div className="field-control"><span>项目</span><SelectControl ariaLabel="项目" value={projectId} onChange={selectProject} options={snapshot.projects.map((project) => ({ value: project.id, label: `${project.name} · ${project.canonicalPath}` }))} /></div><label>要交付什么？<textarea rows={5} value={goal} onChange={(event) => setGoal(event.currentTarget.value)} placeholder="描述清楚最终想得到的结果，以及必须遵守的边界。" required /></label><label>目标分支<input value={targetBranch} onChange={(event) => setTargetBranch(event.currentTarget.value)} required /></label></section>
        <section className="panel-block form-section"><SectionTitle title="02 · 运行工作流" meta="任务启动时保存独立快照" /><div className="field-control"><span>项目工作流</span><SelectControl ariaLabel="项目工作流" value={workflowId} onChange={selectWorkflow} options={[{ value: "", label: "请选择" }, ...workflows.map((item) => ({ value: item.id, label: `${item.name} · ${String(item.steps.length)} 步` }))]} /></div>{workflow === undefined ? <EmptyState title="这个项目还没有工作流" body="先从全局模板创建项目工作流。" actionHref={routeHref({ page: "workflows", mode: "library", projectId })} actionLabel="前往工作流" /> : <><div className="snapshot-rail">{steps.map((step, index) => <button type="button" className={step.id === selectedStep?.id ? "active" : ""} key={step.id} onClick={() => setSelectedStepId(step.id)}><i>{String(index + 1).padStart(2, "0")}</i><span><strong>{step.name}</strong><small>{step.purpose}</small></span><b>{step.weight}%</b></button>)}</div><button className="adjust-toggle" type="button" onClick={() => setAdjusting((current) => !current)}>{adjusting ? "收起任务专用调整" : "调整本任务工作流"}</button>{adjusting && selectedStep !== undefined && <div className="adjust-panel"><p>这些修改只属于当前任务，不回写项目工作流。</p><label>步骤提示词<textarea rows={5} value={selectedStep.prompt} onChange={(event) => { const prompt = event.currentTarget.value; updateStep((step) => ({ ...step, prompt })); }} /></label><div className="form-pair"><label>模型<input value={selectedStep.model} onChange={(event) => { const model = event.currentTarget.value; updateStep((step) => ({ ...step, model })); }} /></label><label>权重<input type="number" min="1" max="100" value={selectedStep.weight} onChange={(event) => { const weight = Number(event.currentTarget.value); updateStep((step) => ({ ...step, weight })); }} /></label></div><label className="check-row"><input type="checkbox" checked={selectedStep.requiresApproval} onChange={(event) => { const requiresApproval = event.currentTarget.checked; updateStep((step) => ({ ...step, requiresApproval })); }} />本步骤完成后需要人工确认</label></div>}</>}</section>
        <footer className="wizard-footer"><div><small>准备启动</small><strong>{workflow === undefined ? "选择工作流后继续" : `${workflow.name} · ${String(steps.length)} 个独立 Pi 会话步骤`}</strong></div><a className="quiet-button" href={routeHref({ page: "queue", scope: "all", tab: "overview" })}>取消</a><button className="primary-button" type="submit" disabled={busy || workflow === undefined}>{busy ? "正在创建…" : "创建任务并启动"}</button></footer>
      </form>
    </main>
  );
}

interface SettingsPageProps {
  readonly snapshot: FactorySnapshot;
  readonly connected: boolean;
  readonly preview: boolean;
  readonly theme: "light" | "dark";
  readonly density: "comfortable" | "compact";
  readonly autoRefresh: boolean;
  readonly capabilities: ReadonlyMap<string, PiCapabilities>;
  readonly onTheme: (theme: "light" | "dark") => void;
  readonly onDensity: (density: "comfortable" | "compact") => void;
  readonly onAutoRefresh: (enabled: boolean) => void;
}

export function SettingsPage(props: SettingsPageProps): ReactElement {
  return (
    <main className="content-page settings-page" data-page="settings">
      <PageHeader eyebrow="LOCAL CONTROL PLANE" title="设置与健康" description="只展示浏览器能够确认的真实状态；Daemon 路径和 Pi 配置留给后端合同。" />
      <section className="health-banner panel-block"><span className={`health-beacon ${props.connected ? "good" : "bad"}`} /><div><small>{props.preview ? "EXPLICIT PREVIEW DATA" : "LOCAL DAEMON"}</small><h2>{props.preview ? "前端预览模式" : props.connected ? "本地服务已连接" : "本地服务已断开"}</h2><p>{props.preview ? "当前数据只存在于浏览器内存；移除 ?preview=1 即连接真实 Daemon。" : "生产快照每 2 秒读取一次，页面与选择状态不会因轮询重置。"}</p></div><b>{props.connected ? "ONLINE" : "OFFLINE"}</b></section>
      <div className="settings-grid">
        <section className="panel-block"><SectionTitle title="界面" meta="保存在当前浏览器" /><SettingRow title="主题" note="首帧前应用，避免浅深色闪变"><Segmented value={props.theme} options={[{ value: "dark", label: "深色" }, { value: "light", label: "浅色" }]} onChange={props.onTheme} /></SettingRow><SettingRow title="信息密度" note="紧凑模式不会改变功能范围"><Segmented value={props.density} options={[{ value: "comfortable", label: "标准" }, { value: "compact", label: "紧凑" }]} onChange={props.onDensity} /></SettingRow><SettingRow title="自动刷新" note="关闭后只保留当前快照"><label className="switch"><input aria-label="自动刷新" type="checkbox" checked={props.autoRefresh} onChange={(event) => props.onAutoRefresh(event.currentTarget.checked)} /><span className="toggle" /><span className="sr-only">自动刷新</span></label></SettingRow></section>
        <section className="panel-block"><SectionTitle title="当前快照" meta={`FORMAT ${String(props.snapshot.formatVersion)}`} /><dl className="fact-list"><div><dt>项目</dt><dd>{props.snapshot.projects.length}</dd></div><div><dt>工作流</dt><dd>{props.snapshot.workflows.length}</dd></div><div><dt>任务</dt><dd>{props.snapshot.tasks.length}</dd></div><div><dt>AI 草案</dt><dd>{props.snapshot.drafts.length}</dd></div></dl></section>
      </div>
      <section className="panel-block"><SectionTitle title="Pi 能力" meta="按项目从真实边界读取" /><div className="capability-grid">{props.snapshot.projects.map((project) => { const capability = props.capabilities.get(project.id); return <article key={project.id}><header><strong>{project.name}</strong><span className={`status-chip ${capability === undefined ? "" : "good"}`}>{capability === undefined ? "未读取" : "可用"}</span></header>{capability === undefined ? <p>打开工作流编辑器后读取该项目的 Pi 能力。</p> : <dl><div><dt>Profiles</dt><dd>{capability.commands.length}</dd></div><div><dt>Models</dt><dd>{capability.models.length}</dd></div><div><dt>Thinking</dt><dd>{capability.thinking}</dd></div></dl>}</article>; })}</div></section>
    </main>
  );
}

export function PageHeader({ eyebrow, title, description, children }: Readonly<{ eyebrow: string; title: string; description: string; children?: ReactNode }>): ReactElement {
  return <header className="page-header"><div><p className="eyebrow">{eyebrow}</p><h1>{title}</h1><p>{description}</p></div>{children !== undefined && <div className="page-actions">{children}</div>}</header>;
}

function SectionTitle({ title, meta }: Readonly<{ title: string; meta: string }>): ReactElement {
  return <header className="section-title"><h2>{title}</h2><span>{meta}</span></header>;
}

function Metric({ label, value, note, tone = "" }: Readonly<{ label: string; value: string; note: string; tone?: string }>): ReactElement {
  return <div className={`metric ${tone}`}><small>{label}</small><strong>{value}</strong><span>{note}</span></div>;
}

function EmptyState({ title, body, actionHref, actionLabel, onAction }: Readonly<{ title: string; body: string; actionHref?: string; actionLabel: string; onAction?: () => void }>): ReactElement {
  return <div className="empty-state"><span>＋</span><strong>{title}</strong><p>{body}</p>{actionHref === undefined ? <button type="button" onClick={onAction}>{actionLabel}</button> : <a href={actionHref}>{actionLabel}</a>}</div>;
}

function SettingRow({ title, note, children }: Readonly<{ title: string; note: string; children: ReactNode }>): ReactElement {
  return <div className="setting-row"><span><strong>{title}</strong><small>{note}</small></span>{children}</div>;
}

function Segmented<Value extends string>({ value, options, onChange }: Readonly<{ value: Value; options: readonly { readonly value: Value; readonly label: string }[]; onChange: (value: Value) => void }>): ReactElement {
  return <div className="segmented">{options.map((option) => <button className={value === option.value ? "active" : ""} type="button" key={option.value} onClick={() => onChange(option.value)}>{option.label}</button>)}</div>;
}

function taskTone(status: FactorySnapshot["tasks"][number]["status"]): string {
  if (status === "running" || status === "draft") return "running";
  if (status === "delivery_ready" || status === "merged") return "good";
  if (status === "awaiting_user" || status === "interrupted" || status === "failed") return "attention";
  return "";
}
