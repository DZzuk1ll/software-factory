import {
  calculateTaskProgress,
  type SessionMessage,
  type StepRun,
  type TaskActionRequestSchema,
  type TaskRecord,
  type WorkflowStep,
} from "@sssf/shared";
import { type ReactElement, useEffect, useState } from "react";
import type { z } from "zod";
import { TASK_TABS, type TaskTab } from "./router.js";
import { SelectControl } from "./select-control.js";

type TaskAction = z.infer<typeof TaskActionRequestSchema>;
export interface TaskInspectorProps {
  readonly task: TaskRecord;
  readonly initialTab?: TaskTab;
  readonly onTabChange?: (tab: TaskTab) => void;
  readonly onAction: (action: TaskAction) => Promise<void>;
  readonly onMerge: () => Promise<void>;
  readonly loadMessages: (stepRunId: string) => Promise<readonly SessionMessage[]>;
}

export function TaskInspector({ task, initialTab = "overview", onTabChange, onAction, onMerge, loadMessages }: TaskInspectorProps): ReactElement {
  const [tab, setTab] = useState<TaskTab>(initialTab);
  const [messages, setMessages] = useState<readonly SessionMessage[]>();
  const [messageError, setMessageError] = useState<string>();
  const [instruction, setInstruction] = useState("");
  const [busy, setBusy] = useState<string>();
  const progress = calculateTaskProgress(task);
  const currentStep = task.currentStepId === null ? undefined : task.workflowSnapshot.steps.find((step) => step.id === task.currentStepId);
  const currentRun = currentStep === undefined ? undefined : latestRun(task.stepRuns, currentStep.id);
  const [selectedRunId, setSelectedRunId] = useState(currentRun?.id ?? task.stepRuns.at(-1)?.id ?? "");

  useEffect(() => {
    setTab(initialTab);
  }, [initialTab]);
  useEffect(() => {
    if (tab !== "conversation" || selectedRunId.length === 0) return;
    let active = true;
    setMessages(undefined);
    setMessageError(undefined);
    loadMessages(selectedRunId)
      .then((next) => { if (active) setMessages(next); })
      .catch(() => { if (active) setMessageError("当前会话暂时无法读取，请稍后重试。"); });
    return () => { active = false; };
  }, [loadMessages, selectedRunId, tab]);

  const act = async (label: string, action: TaskAction): Promise<void> => {
    setBusy(label);
    try {
      await onAction(action);
      if (action.action === "append") setInstruction("");
    } finally {
      setBusy(undefined);
    }
  };
  const selectTab = (next: TaskTab): void => {
    setTab(next);
    onTabChange?.(next);
  };

  return (
    <aside className="task-inspector" aria-label="任务详情">
      <header className="inspector-head">
        <p className="eyebrow">TASK · {task.id.slice(0, 8)}</p>
        <h2>{task.goal}</h2>
        <div className="inspector-status"><span className={`state-dot ${task.status}`} />{statusLabel(task.status)}<strong>{progress}%</strong></div>
      </header>
      <div className="inspector-tabs" role="tablist" aria-label="任务详情视图">
        {TASK_TABS.map((id) => (
          <button type="button" role="tab" aria-selected={tab === id} className={tab === id ? "active" : ""} key={id} onClick={() => selectTab(id)}>{tabLabel(id)}</button>
        ))}
      </div>

      <div key={tab} className="inspector-scroll" role="tabpanel" aria-label={tabLabel(tab)}>
        {tab === "workflow" && (
          <section className="workflow-panel">
            <div className="section-head"><h3>工作流进度</h3><span>{task.workflowSnapshot.name}</span></div>
            <ol className="workflow-rail">
              {task.workflowSnapshot.steps.map((step, index) => <WorkflowNode key={step.id} step={step} index={index} run={latestRun(task.stepRuns, step.id)} current={step.id === task.currentStepId} />)}
            </ol>
          </section>
        )}

        {tab === "overview" && currentStep !== undefined && (
          <>
            <section className="current-panel">
              <div className="section-head"><h3>当前步骤</h3><span>{currentRun?.progress?.percent ?? 0}%</span></div>
              <h4>{currentStep.name}</h4>
              <p>{currentRun?.progress?.current ?? currentStep.purpose}</p>
              {currentRun?.progress?.needsUser !== null && currentRun?.progress?.needsUser !== undefined && <div className="attention-note"><strong>需要你的确认</strong>{currentRun.progress.needsUser}</div>}
              <dl className="runtime-facts">
                <div><dt>Profile</dt><dd><code>{currentStep.profileCommand ?? "继承"}</code></dd></div>
                <div><dt>模型</dt><dd><code>{currentStep.model}</code></dd></div>
                <div><dt>思考等级</dt><dd><code>{currentStep.thinking}</code></dd></div>
                <div><dt>分支</dt><dd><code>{task.taskBranch}</code></dd></div>
                <div><dt>Worktree</dt><dd><code>{task.worktreePath}</code></dd></div>
                <div><dt>Pi Session</dt><dd><code>{currentRun?.piSessionId ?? "未连接"}</code></dd></div>
              </dl>
              <button className="wide-button" type="button" onClick={() => selectTab("conversation")}>展开完整会话</button>
            </section>
            <ActionPanel task={task} instruction={instruction} busy={busy} onInstruction={setInstruction} onAct={act} />
          </>
        )}

        {tab === "overview" && currentStep === undefined && (
          <section className="current-panel">
            <div className="section-head"><h3>运行结果</h3><span>{task.workflowSnapshot.steps.length} STEPS</span></div>
            <p>{terminalOverviewCopy(task.status)}</p>
            <dl className="runtime-facts">
              <div><dt>分支</dt><dd><code>{task.taskBranch}</code></dd></div>
              <div><dt>Worktree</dt><dd><code>{task.worktreePath}</code></dd></div>
            </dl>
            {task.deliverySummary !== null && <button className="wide-button" type="button" onClick={() => selectTab("delivery")}>查看交付物</button>}
          </section>
        )}

        {tab === "conversation" && (
          <section className="conversation-panel">
            <div className="section-head"><h3>完整会话</h3><span>{task.stepRuns.length} ATTEMPTS</span></div>
            <div className="conversation-picker field-control"><span>步骤与 Attempt</span><SelectControl ariaLabel="步骤与 Attempt" value={selectedRunId} onChange={setSelectedRunId} options={task.workflowSnapshot.steps.flatMap((step) => task.stepRuns.filter((run) => run.stepId === step.id).map((run) => ({ value: run.id, label: `${step.name} · Attempt ${String(run.attempt)} · ${stateLabel(run.status)}` })))} /></div>
            {messages === undefined && messageError === undefined && <p className="muted">正在读取所选会话…</p>}
            {messageError !== undefined && <p className="inline-error" role="alert">{messageError}</p>}
            {messages?.map((message) => <article className={`message ${message.role}`} key={message.id}><strong>{message.role === "assistant" ? "AI" : message.role === "user" ? "你" : "系统"}</strong><p>{message.content}</p></article>)}
            {messages?.length === 0 && <p className="muted">所选 Attempt 还没有会话消息。</p>}
          </section>
        )}

        {tab === "activity" && (
          <section className="activity-panel"><h3>工具活动</h3>{task.stepRuns.flatMap((run) => run.toolTimeline.map((entry) => <p key={`${run.id}-${entry.occurredAt}-${entry.title}`}><time dateTime={entry.occurredAt}>{formatTime(entry.occurredAt)}</time>{entry.title}<b>{entry.status}</b></p>))}</section>
        )}

        {tab === "delivery" && <DeliveryPanel task={task} busy={busy} onMerge={async () => { setBusy("合并到目标分支"); try { await onMerge(); } finally { setBusy(undefined); } }} />}
      </div>
    </aside>
  );
}

function tabLabel(tab: TaskTab): string {
  return { overview: "概况", workflow: "工作流", conversation: "会话", delivery: "交付物", activity: "操作记录" }[tab];
}

function WorkflowNode({ step, index, run, current }: Readonly<{ step: WorkflowStep; index: number; run: StepRun | undefined; current: boolean }>): ReactElement {
  const state = run?.status ?? "pending";
  return (
    <li className={`${state}${current ? " current" : ""}`}>
      <span className="rail-node">{run?.status === "completed" ? "✓" : index + 1}</span>
      <span className="workflow-node-copy"><strong>{step.name}</strong><small>{run?.progress?.current ?? step.purpose}</small></span>
      <b>{stateLabel(state)}</b>
    </li>
  );
}

function ActionPanel({ task, instruction, busy, onInstruction, onAct }: Readonly<{
  task: TaskRecord;
  instruction: string;
  busy: string | undefined;
  onInstruction: (value: string) => void;
  onAct: (label: string, action: TaskAction) => Promise<void>;
}>): ReactElement {
  const currentIndex = task.workflowSnapshot.steps.findIndex((step) => step.id === task.currentStepId);
  const currentStep = task.workflowSnapshot.steps[currentIndex];
  const run = currentStep === undefined ? undefined : latestRun(task.stepRuns, currentStep.id);
  const terminal = task.status === "delivery_ready" || task.status === "merged" || task.status === "failed" || task.status === "cancelled";
  const canAppend = run !== undefined && ((run.status === "running" && (task.status === "running" || task.status === "awaiting_user")) || (task.status === "awaiting_user" && (run.status === "awaiting_user" || run.status === "blocked")));
  const canApprove = task.status === "awaiting_user" && run?.status === "awaiting_user" && run.result !== null && currentStep?.requiresApproval === true;
  const canResume = (task.status === "interrupted" && run?.status === "interrupted") || (task.status === "awaiting_user" && (run?.status === "blocked" || (run?.status === "awaiting_user" && !(currentStep?.requiresApproval === true && run.result !== null))));
  const canRetry = run !== undefined && (run.status === "awaiting_user" || run.status === "blocked" || run.status === "interrupted" || run.status === "failed");
  const earlierSteps = task.workflowSnapshot.steps.slice(0, Math.max(0, currentIndex)).filter((step) => latestRun(task.stepRuns, step.id) !== undefined);
  return (
    <section className="action-panel">
      <h3>任务控制</h3>
      {canAppend && <div className="instruction-row"><input aria-label="追加指令" value={instruction} onChange={(event) => onInstruction(event.currentTarget.value)} placeholder="给当前步骤追加指令" /><button type="button" disabled={instruction.trim().length === 0 || busy !== undefined} onClick={() => void onAct("追加指令", { action: "append", message: instruction })}>{busy === "追加指令" ? "追加指令…" : "追加指令"}</button></div>}
      <div className="action-grid">
        {canApprove && <ActionButton label="确认并继续" busy={busy} action={{ action: "approve" }} onAct={onAct} />}
        {task.status === "running" && run?.status === "running" && <ActionButton label="暂停" busy={busy} action={{ action: "pause" }} onAct={onAct} />}
        {canResume && <ActionButton label="恢复" busy={busy} action={{ action: "resume" }} onAct={onAct} />}
        {!terminal && run !== undefined && <ActionButton label="跳过" busy={busy} action={{ action: "skip" }} onAct={onAct} />}
        {canRetry && <ActionButton label="重跑" busy={busy} action={{ action: "retry" }} onAct={onAct} />}
        {canRetry && <ActionButton label="重置步骤" busy={busy} action={{ action: "reset" }} onAct={onAct} />}
        {earlierSteps.map((step) => <ActionButton key={step.id} label={`退回 ${step.name}`} busy={busy} action={{ action: "return", stepId: step.id }} onAct={onAct} />)}
        {!terminal && run !== undefined && <ActionButton label="终止任务" busy={busy} action={{ action: "cancel" }} onAct={onAct} />}
      </div>
    </section>
  );
}

function ActionButton({ label, busy, action, onAct }: Readonly<{ label: string; busy: string | undefined; action: TaskAction; onAct: (label: string, action: TaskAction) => Promise<void> }>): ReactElement {
  return <button type="button" disabled={busy !== undefined} onClick={() => void onAct(label, action)}>{busy === label ? `${label}…` : label}</button>;
}

function DeliveryPanel({ task, busy, onMerge }: Readonly<{ task: TaskRecord; busy: string | undefined; onMerge: () => Promise<void> }>): ReactElement {
  const summary = task.deliverySummary;
  return (
    <section className="delivery-panel">
      <div className="section-head"><h3>交付摘要</h3><span>{summary?.mergeStatus ?? "准备中"}</span></div>
      {summary === null && <p>完成全部步骤后生成标准化交付摘要。</p>}
      {summary !== null && <><h4>每步结果</h4><ol className="delivery-steps">{summary.steps.map((step) => <li key={step.stepId}><strong>{task.workflowSnapshot.steps.find((candidate) => candidate.id === step.stepId)?.name ?? step.stepId}</strong><span>{stateLabel(step.status)}</span><p>{step.summary ?? "未提供摘要"}</p></li>)}</ol><dl><div><dt>最终分支</dt><dd><code>{summary.taskBranch}</code></dd></div><div><dt>Worktree</dt><dd><code>{summary.worktreePath}</code></dd></div><div><dt>Agent 报告已验证</dt><dd>{summary.agentReportedValidation.join(" · ") || "未报告"}</dd></div><div><dt>产物</dt><dd>{summary.artifactPaths.join(" · ") || "无"}</dd></div><div><dt>剩余问题</dt><dd>{summary.remainingIssues.join(" · ") || "无"}</dd></div><div><dt>风险</dt><dd>{summary.risks.join(" · ") || "无"}</dd></div><div><dt>下一步</dt><dd>{summary.nextSteps.join(" · ") || "无"}</dd></div></dl><button className="merge-button" type="button" disabled={task.status !== "delivery_ready" || busy !== undefined} onClick={() => void onMerge()}>{busy === "合并到目标分支" ? "合并到目标分支…" : "合并到目标分支"}</button></>}
    </section>
  );
}

function latestRun(runs: readonly StepRun[], stepId: string): StepRun | undefined {
  return runs.filter((run) => run.stepId === stepId).reduce<StepRun | undefined>((latest, run) => latest === undefined || run.attempt > latest.attempt ? run : latest, undefined);
}

function statusLabel(status: TaskRecord["status"]): string {
  return { draft: "草稿", running: "运行中", awaiting_user: "等待处理", interrupted: "已中断", delivery_ready: "待交付", merged: "已合并", failed: "失败", cancelled: "已终止" }[status];
}

function terminalOverviewCopy(status: TaskRecord["status"]): string {
  if (status === "delivery_ready") return "全部步骤已完成；交付结果和验证记录已归档。";
  if (status === "merged") return "交付结果已合并到目标分支，运行记录已归档。";
  if (status === "failed") return "任务未完成；失败详情保留在操作记录中。";
  if (status === "cancelled") return "任务已终止；已完成的运行记录仍可查看。";
  return "当前没有可执行步骤；运行记录仍可查看。";
}

function stateLabel(status: StepRun["status"] | "pending"): string {
  return { pending: "等待", running: "运行中", awaiting_user: "待确认", completed: "完成", skipped: "跳过", blocked: "阻塞", interrupted: "中断", failed: "失败", cancelled: "终止" }[status];
}

function formatTime(value: string): string {
  return new Intl.DateTimeFormat("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false }).format(new Date(value));
}
