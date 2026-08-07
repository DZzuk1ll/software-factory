import { useEffect, useMemo, useState, type ReactElement } from "react";
import type { FactorySnapshot, TaskActionRequestSchema, Workflow } from "@sssf/shared";
import type { z } from "zod";
import { ApiResponseError, createHttpProductApi, type PiCapabilities, type ProductApi } from "./api.js";
import { FactoryBoard } from "./factory-board.js";
import { TaskInspector } from "./task-inspector.js";
import { NEW_WORKFLOW_SELECTION, WorkflowEditor } from "./workflow-editor.js";

const defaultApi = createHttpProductApi("http://127.0.0.1:4777");
type View = "factory" | "workflows";
type TaskAction = z.infer<typeof TaskActionRequestSchema>;

export function App({ api = defaultApi }: Readonly<{ api?: ProductApi }>): ReactElement {
  const [snapshot, setSnapshot] = useState<FactorySnapshot>();
  const [selectedProjectId, setSelectedProjectId] = useState<string>();
  const [selectedTaskId, setSelectedTaskId] = useState<string>();
  const [selectedWorkflowId, setSelectedWorkflowId] = useState<string>();
  const [view, setView] = useState<View>("factory");
  const [capabilities, setCapabilities] = useState<PiCapabilities | null>(null);
  const [error, setError] = useState<string>();
  const [dark, setDark] = useState(false);

  useEffect(() => {
    let active = true;
    const refresh = async (): Promise<void> => {
      try {
        const next = await api.getFactorySnapshot();
        if (!active) return;
        setSnapshot(next);
        setSelectedProjectId((current) => current ?? next.projects[0]?.id);
        setSelectedTaskId((current) => current ?? next.tasks[0]?.id);
        setSelectedWorkflowId((current) => workflowSelectionAfterRefresh(next.workflows, next.projects[0]?.id, current));
        setError(undefined);
      } catch (reason: unknown) {
        if (active) setError(errorMessage(reason, "无法连接本地软件工厂"));
      }
    };
    void refresh();
    const timer = window.setInterval(() => void refresh(), 2_000);
    return () => { active = false; window.clearInterval(timer); };
  }, [api]);

  useEffect(() => {
    if (view !== "workflows" || selectedProjectId === undefined) return;
    let active = true;
    api.getPiCapabilities(selectedProjectId)
      .then((next) => { if (active) setCapabilities(next); })
      .catch((reason: unknown) => { if (active) setError(errorMessage(reason, "无法读取 Pi 能力")); });
    return () => { active = false; };
  }, [api, selectedProjectId, view]);

  const selectedTask = useMemo(() => snapshot?.tasks.find((task) => task.id === selectedTaskId) ?? snapshot?.tasks.find((task) => task.projectId === selectedProjectId), [selectedProjectId, selectedTaskId, snapshot]);
  const selectedWorkflow = useMemo(() => snapshot?.workflows.find((workflow) => workflow.id === selectedWorkflowId), [selectedWorkflowId, snapshot]);
  const selectedDraft = snapshot?.drafts.find((draft) => draft.projectId === selectedProjectId) ?? null;

  const mutate = async (operation: () => Promise<FactorySnapshot>): Promise<FactorySnapshot | undefined> => {
    setError(undefined);
    try {
      const next = await operation();
      setSnapshot(next);
      setSelectedProjectId((current) => current ?? next.projects[0]?.id);
      setSelectedTaskId((current) => current ?? next.tasks[0]?.id);
      setSelectedWorkflowId((current) => workflowSelectionAfterRefresh(next.workflows, selectedProjectId ?? next.projects[0]?.id, current));
      return next;
    } catch (reason: unknown) {
      setError(errorMessage(reason, "操作未完成"));
      return undefined;
    }
  };

  if (snapshot === undefined) {
    return <div className="boot-state"><span>S</span><h1>SSSF</h1><p>{error ?? "正在连接本地软件工厂…"}</p></div>;
  }

  const projectId = selectedProjectId ?? snapshot.projects[0]?.id;
  return (
    <div className={dark ? "product dark" : "product"}>
      <header className="top-bar">
        <div className="window-dots" aria-hidden="true"><i /><i /><i /></div>
        <strong>SSSF · 本地软件工厂</strong>
        <span>{view === "factory" ? "任务控制台" : "工作流编辑器"}</span>
        <button type="button" onClick={() => setDark((value) => !value)} aria-label={dark ? "切换浅色主题" : "切换深色主题"}>{dark ? "☀" : "☾"}</button>
      </header>

      {view === "factory" ? (
        <div className="factory-layout">
          <FactoryBoard
            snapshot={snapshot}
            selectedProjectId={projectId}
            selectedTaskId={selectedTask?.id}
            onSelectProject={(id) => { setSelectedProjectId(id); setSelectedTaskId(snapshot.tasks.find((task) => task.projectId === id)?.id); setSelectedWorkflowId(selectWorkflowIdForProject(snapshot.workflows, id, undefined)); }}
            onSelectTask={setSelectedTaskId}
            onAddProject={async (path) => { await mutate(() => api.addProject(path)); }}
            onCreateTask={async (goal, targetBranch, workflowId) => {
              const workflow = snapshot.workflows.find((candidate) => candidate.id === workflowId && candidate.projectId === projectId);
              if (projectId === undefined || workflow === undefined) return;
              await mutate(() => api.createTask({ projectId, goal, targetBranch, workflowSnapshot: workflow }));
            }}
            onEditWorkflows={() => setView("workflows")}
          />
          {selectedTask === undefined ? <aside className="task-inspector empty-inspector"><p>选择任务查看进度</p></aside> : (
            <TaskInspector
              key={selectedTask.id}
              task={selectedTask}
              onAction={async (action) => { await mutate(() => dispatchTaskAction(api, selectedTask.id, action)); }}
              onMerge={async () => { await mutate(() => api.mergeTask(selectedTask.id)); }}
              loadMessages={(stepRunId) => api.getStepMessages(selectedTask.id, stepRunId)}
            />
          )}
        </div>
      ) : (
        <>
          <button className="back-button" type="button" onClick={() => setView("factory")}>← 返回任务控制台</button>
          {projectId === undefined ? <NoProjectWorkflowView onBack={() => setView("factory")} /> : <WorkflowEditor
            key={selectedWorkflow?.id ?? "new"}
            projectId={projectId}
            workflow={selectedWorkflow}
            workflows={snapshot.workflows.filter((workflow) => workflow.projectId === projectId || workflow.projectId === null)}
            selectedWorkflowId={selectedWorkflowId}
            draft={selectedDraft}
            capabilities={capabilities}
            onSelectWorkflow={setSelectedWorkflowId}
            onNewWorkflow={() => setSelectedWorkflowId(NEW_WORKFLOW_SELECTION)}
            onSave={async (input) => {
              const before = snapshot.workflows;
              const mode = workflowMutationMode(selectedWorkflow, projectId);
              const owned = selectedWorkflow?.projectId === projectId ? selectedWorkflow : undefined;
              const next = await mutate(() => owned === undefined ? api.createWorkflow(input) : api.updateWorkflow(owned.id, input));
              if (next !== undefined) setSelectedWorkflowId(mode === "create" ? newProjectWorkflowId(before, next.workflows, projectId) : owned?.id);
            }}
            onImport={async (workflow) => { const next = await mutate(() => api.importWorkflow({ projectId, workflow })); if (next !== undefined) setSelectedWorkflowId(newProjectWorkflowId(snapshot.workflows, next.workflows, projectId)); }}
            onStartDraft={async (input) => { await mutate(() => api.startWorkflowDraft(input)); }}
            onContinueDraft={async (message) => { if (selectedDraft !== null) await mutate(() => api.continueWorkflowDraft(selectedDraft.id, message)); }}
            onSaveDraft={async (name) => { if (selectedDraft !== null) { const next = await mutate(() => api.saveWorkflowDraft(selectedDraft.id, name)); if (next !== undefined) setSelectedWorkflowId(newProjectWorkflowId(snapshot.workflows, next.workflows, projectId)); } }}
            onDiscardDraft={async () => { if (selectedDraft !== null) await mutate(() => api.discardWorkflowDraft(selectedDraft.id)); }}
          />}
        </>
      )}
      {error !== undefined && <div className="error-toast" role="alert"><strong>操作未完成</strong><span>{error}</span><button type="button" aria-label="关闭错误" onClick={() => setError(undefined)}>×</button></div>}
    </div>
  );
}

export function NoProjectWorkflowView({ onBack }: Readonly<{ onBack: () => void }>): ReactElement {
  return <main className="empty-view"><p>先添加项目，再设计项目工作流。</p><button type="button" onClick={onBack}>返回任务控制台并添加项目</button></main>;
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

function errorMessage(reason: unknown, fallback: string): string {
  return reason instanceof ApiResponseError ? reason.message : fallback;
}
