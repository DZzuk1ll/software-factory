import {
  CreateWorkflowRequestSchema,
  WorkflowExportSchema,
  type Workflow,
  type WorkflowDraft,
  type WorkflowExport,
  type WorkflowStep,
} from "@sssf/shared";
import { useMemo, useState, type ChangeEvent, type ReactElement } from "react";
import type { PiCapabilities, WorkflowDraftInput, WorkflowInput } from "./api.js";

export const NEW_WORKFLOW_SELECTION = "new";

const fallbackStep: WorkflowStep = {
  id: "00000000-0000-4000-8000-000000000001",
  name: "实现",
  purpose: "完成任务目标",
  profileCommand: null,
  model: "inherit",
  thinking: "medium",
  prompt: "完成当前步骤，并持续报告结构化进度。",
  weight: 100,
  requiresApproval: false,
  handoffStepIds: [],
};

export interface WorkflowEditorProps {
  readonly projectId: string;
  readonly workflow: Workflow | undefined;
  readonly workflows?: readonly Workflow[];
  readonly selectedWorkflowId?: string | undefined;
  readonly draft: WorkflowDraft | null;
  readonly capabilities: PiCapabilities | null;
  readonly onSave: (input: WorkflowInput) => Promise<void>;
  readonly onImport: (workflow: WorkflowExport) => Promise<void>;
  readonly onStartDraft: (input: WorkflowDraftInput) => Promise<void>;
  readonly onContinueDraft: (message: string) => Promise<void>;
  readonly onSaveDraft: (name: string) => Promise<void>;
  readonly onDiscardDraft: () => Promise<void>;
  readonly onSelectWorkflow?: (workflowId: string) => void;
  readonly onNewWorkflow?: () => void;
}

export function WorkflowEditor(props: WorkflowEditorProps): ReactElement {
  const [name, setName] = useState(props.workflow?.name ?? "新工作流");
  const [description, setDescription] = useState(props.workflow?.description ?? "描述这套工作流适合解决的问题");
  const [steps, setSteps] = useState<readonly WorkflowStep[]>(props.workflow?.steps ?? [fallbackStep]);
  const [selectedId, setSelectedId] = useState(steps[0]?.id ?? fallbackStep.id);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [aiPrompt, setAiPrompt] = useState("");
  const [aiMessage, setAiMessage] = useState("");
  const [error, setError] = useState<string>();
  const selectedIndex = Math.max(0, steps.findIndex((step) => step.id === selectedId));
  const selected = steps[selectedIndex] ?? fallbackStep;
  const validation = useMemo(() => CreateWorkflowRequestSchema.safeParse({ projectId: props.projectId, name, description, steps }), [description, name, props.projectId, steps]);

  const updateStep = (change: (step: WorkflowStep) => WorkflowStep): void => {
    setSteps((current) => current.map((step) => step.id === selected.id ? change(step) : step));
  };
  const save = async (): Promise<void> => {
    if (!validation.success) {
      setError(validation.error.issues[0]?.message ?? "工作流数据无效");
      return;
    }
    setError(undefined);
    await props.onSave(validation.data);
  };
  const addStep = (): void => {
    const step: WorkflowStep = { ...fallbackStep, id: crypto.randomUUID(), name: `步骤 ${String(steps.length + 1)}`, weight: 10 };
    setSteps((current) => [...current, step]);
    setSelectedId(step.id);
  };
  const importFile = async (event: ChangeEvent<HTMLInputElement>): Promise<void> => {
    const file = event.currentTarget.files?.[0];
    if (file === undefined) return;
    try {
      const decoded = WorkflowExportSchema.parse(JSON.parse(await file.text()) as unknown);
      setName(decoded.name);
      setDescription(decoded.description);
      setSteps(decoded.steps);
      const first = decoded.steps[0];
      if (first !== undefined) setSelectedId(first.id);
      setError(undefined);
      await props.onImport(decoded);
    } catch (reason: unknown) {
      setError(reason instanceof Error ? reason.message : "无法导入工作流");
    } finally {
      event.currentTarget.value = "";
    }
  };
  const download = (): void => {
    const exported = WorkflowExportSchema.safeParse({ formatVersion: 1, name, description, version: props.workflow?.version ?? 1, steps });
    if (!exported.success) {
      setError(exported.error.issues[0]?.message ?? "工作流数据无效");
      return;
    }
    const url = URL.createObjectURL(new Blob([JSON.stringify(exported.data, null, 2)], { type: "application/json" }));
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = `${safeFilename(name)}.workflow.json`;
    anchor.click();
    URL.revokeObjectURL(url);
  };

  return (
    <main className="workflow-editor">
      <header className="editor-head">
        <div><p className="eyebrow">WORKFLOW STUDIO</p><h1>工作流编辑器</h1></div>
        <div className="editor-actions">
          <label className="file-button">导入<input type="file" accept="application/json,.json" onChange={(event) => void importFile(event)} /></label>
          <button type="button" onClick={download}>下载导出</button>
          <button type="button" onClick={() => setDrawerOpen(true)}>让 AI 帮我设计工作流</button>
          <button className="accent-button" type="button" onClick={() => void save()}>保存工作流</button>
        </div>
      </header>
      <section className="workflow-picker">
        <label htmlFor="workflow-selection">当前编辑工作流<select id="workflow-selection" value={props.selectedWorkflowId ?? props.workflow?.id ?? NEW_WORKFLOW_SELECTION} onChange={(event) => props.onSelectWorkflow?.(event.currentTarget.value)}><option value={NEW_WORKFLOW_SELECTION}>新工作流</option>{(props.workflows ?? (props.workflow === undefined ? [] : [props.workflow])).map((workflow) => <option key={workflow.id} value={workflow.id}>{workflow.name}{workflow.projectId === null ? " · 全局模板" : ""}</option>)}</select></label>
        <button type="button" onClick={props.onNewWorkflow}>新建项目工作流</button>
      </section>
      {error !== undefined && <div className="inline-error" role="alert">{error}</div>}
      <section className="workflow-meta">
        <label>名称<input value={name} onChange={(event) => setName(event.currentTarget.value)} /></label>
        <label>说明<input value={description} onChange={(event) => setDescription(event.currentTarget.value)} /></label>
      </section>
      <div className="editor-grid">
        <section className="step-list-panel">
          <div className="section-head"><h2>步骤</h2><button type="button" onClick={addStep}>＋ 添加步骤</button></div>
          <ol className="editable-rail">
            {steps.map((step, index) => (
              <li className={step.id === selected.id ? "selected" : ""} key={step.id}>
                <button className="step-select" type="button" onClick={() => setSelectedId(step.id)}><span>{index + 1}</span><strong>{step.name}</strong><small>{step.weight}%</small></button>
                <div><button type="button" disabled={index === 0} onClick={() => { setSelectedId(step.id); moveStep(steps, index, -1, setSteps); }}>上移</button><button type="button" disabled={index === steps.length - 1} onClick={() => { setSelectedId(step.id); moveStep(steps, index, 1, setSteps); }}>下移</button></div>
              </li>
            ))}
          </ol>
          <button className="wide-button" type="button" disabled={steps.length === 1} onClick={() => { const next = steps.filter((step) => step.id !== selected.id); setSteps(next); const first = next[0]; if (first !== undefined) setSelectedId(first.id); }}>删除当前步骤</button>
        </section>

        <section className="step-form-panel">
          <div className="section-head"><h2>步骤设置</h2><span>{selectedIndex + 1} / {steps.length}</span></div>
          <label>步骤名称<input value={selected.name} onChange={(event) => updateStep((step) => ({ ...step, name: event.currentTarget.value }))} /></label>
          <label>目的<textarea rows={2} value={selected.purpose} onChange={(event) => updateStep((step) => ({ ...step, purpose: event.currentTarget.value }))} /></label>
          <label>Prompt<textarea rows={5} value={selected.prompt} onChange={(event) => updateStep((step) => ({ ...step, prompt: event.currentTarget.value }))} /></label>
          <div className="form-pair">
            <label>Profile<input value={selected.profileCommand ?? ""} placeholder="/frontend" onChange={(event) => updateStep((step) => ({ ...step, profileCommand: event.currentTarget.value.trim().length === 0 ? null : event.currentTarget.value }))} /></label>
            <label>权重<input type="number" min="1" max="100" value={selected.weight} onChange={(event) => updateStep((step) => ({ ...step, weight: Number(event.currentTarget.value) }))} /></label>
          </div>
          <div className="form-pair">
            <label>模型<select value={selected.model} onChange={(event) => updateStep((step) => ({ ...step, model: event.currentTarget.value }))}><option value="inherit">继承当前模型</option>{props.capabilities?.models.map((model) => <option key={`${model.provider}/${model.id}`} value={`${model.provider}/${model.id}`}>{model.name}</option>)}</select></label>
            <label>思考等级<select value={selected.thinking} onChange={(event) => updateStep((step) => ({ ...step, thinking: parseThinking(event.currentTarget.value) }))}>{(props.capabilities?.thinkingLevels ?? ["off", "minimal", "low", "medium", "high", "xhigh", "max"]).map((level) => <option key={level} value={level}>{level}</option>)}</select></label>
          </div>
          <label className="check-row"><input type="checkbox" checked={selected.requiresApproval} onChange={(event) => updateStep((step) => ({ ...step, requiresApproval: event.currentTarget.checked }))} />完成后需要人工确认</label>
          <fieldset><legend>可接收的前序交接</legend>{steps.slice(0, selectedIndex).map((step) => <label className="check-row" key={step.id}><input type="checkbox" checked={selected.handoffStepIds.includes(step.id)} onChange={(event) => updateStep((current) => ({ ...current, handoffStepIds: event.currentTarget.checked ? [...current.handoffStepIds, step.id] : current.handoffStepIds.filter((id) => id !== step.id) }))} />{step.name}</label>)}{selectedIndex === 0 && <p className="muted">首个步骤没有前序交接。</p>}</fieldset>
        </section>
      </div>

      <aside className={`ai-drawer${drawerOpen ? " open" : ""}`} aria-hidden={!drawerOpen}>
        <header><div><p className="eyebrow">AI WORKFLOW DESIGNER</p><h2>让 AI 帮我设计工作流</h2></div><button type="button" aria-label="关闭 AI 工作流设计器" onClick={() => setDrawerOpen(false)}>×</button></header>
        {props.draft === null ? (
          <form onSubmit={(event) => { event.preventDefault(); void props.onStartDraft({ projectId: props.projectId, prompt: aiPrompt, model: "inherit", thinking: "high", profileCommand: null }); }}>
            <label>描述你的交付方式<textarea rows={6} value={aiPrompt} onChange={(event) => setAiPrompt(event.currentTarget.value)} placeholder="例如：先做设计评审，再实现并运行完整门禁" required /></label>
            <button className="accent-button" type="submit">开始设计</button>
          </form>
        ) : (
          <div className="ai-columns">
            <section className="draft-conversation"><h3>对话</h3>{props.draft.conversation.map((message, index) => <article key={`${message.occurredAt}-${String(index)}`} className={message.role}><strong>{message.role === "assistant" ? "AI" : "你"}</strong><p>{message.content}</p></article>)}<form onSubmit={(event) => { event.preventDefault(); void props.onContinueDraft(aiMessage); setAiMessage(""); }}><textarea aria-label="继续对话" rows={3} value={aiMessage} onChange={(event) => setAiMessage(event.currentTarget.value)} required /><button type="submit">发送</button></form></section>
            <section className="draft-proposal"><h3>提案</h3>{props.draft.proposal === null ? <p className="muted">AI 正在形成可编辑提案。</p> : <><h4>{props.draft.proposal.name}</h4><p>{props.draft.proposal.description}</p><ol>{props.draft.proposal.steps.map((step) => <li key={step.id}><strong>{step.name}</strong><small>{step.purpose}</small></li>)}</ol><button className="accent-button" type="button" onClick={() => void props.onSaveDraft(props.draft?.proposal?.name ?? "项目工作流")}>保存为项目工作流</button></>}<button type="button" onClick={() => void props.onDiscardDraft()}>放弃本次提案</button></section>
          </div>
        )}
        {props.draft === null && <button className="semantic-boundary" type="button" disabled>保存为项目工作流</button>}
      </aside>
    </main>
  );
}

function moveStep(steps: readonly WorkflowStep[], index: number, offset: -1 | 1, update: (steps: readonly WorkflowStep[]) => void): void {
  const destination = index + offset;
  const moving = steps[index];
  const other = steps[destination];
  if (moving === undefined || other === undefined) return;
  const reordered = [...steps];
  reordered[index] = other;
  reordered[destination] = moving;
  update(reordered.map((step, stepIndex) => ({ ...step, handoffStepIds: step.handoffStepIds.filter((id) => reordered.findIndex((candidate) => candidate.id === id) < stepIndex) })));
}

function parseThinking(value: string): WorkflowStep["thinking"] {
  const values: readonly WorkflowStep["thinking"][] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
  return values.find((candidate) => candidate === value) ?? "medium";
}

function safeFilename(value: string): string {
  const clean = value.trim().replace(/[^\p{L}\p{N}._-]+/gu, "-");
  return clean.length === 0 ? "workflow" : clean;
}
