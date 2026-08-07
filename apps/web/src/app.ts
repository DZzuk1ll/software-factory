import {
  createElement as h,
  useEffect,
  useMemo,
  useState,
  type ChangeEvent,
  type FormEvent,
  type ReactElement,
} from "react";
import { ApiResponseError, createMockProductApi, type FactorySnapshot, type FactoryTask, type ProductApi } from "./api.js";

const taskStatus: Readonly<Record<FactoryTask["status"], string>> = {
  draft: "草稿",
  "awaiting-approval": "待确认",
  running: "运行中",
  review: "待验收",
  done: "已完成",
};

const defaultProductApi = createMockProductApi();

function Icon({ text }: Readonly<{ text: string }>): ReactElement {
  return h("span", { className: "icon", "aria-hidden": "true" }, text);
}

function ProjectRail({ snapshot, onAdd }: Readonly<{ snapshot: FactorySnapshot; onAdd: (path: string) => Promise<void> }>): ReactElement {
  const [adding, setAdding] = useState(false);
  const [path, setPath] = useState("");
  const submit = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    await onAdd(path);
    setPath("");
    setAdding(false);
  };

  return h("aside", { className: "project-rail" },
    h("div", { className: "rail-brand" }, h("span", { className: "brand-mark" }, "S"), h("div", null, h("strong", null, "SSSF"), h("span", null, "LOCAL FACTORY"))),
    h("nav", { className: "nav-block", "aria-label": "主导航" },
      h("a", { href: "#factory", className: "nav-item active" }, h(Icon, { text: "⌁" }), "工厂总览", h("span", { className: "nav-count" }, snapshot.tasks.length)),
      h("a", { href: "#running", className: "nav-item" }, h(Icon, { text: "▶" }), "运行中", h("span", { className: "nav-count live" }, snapshot.tasks.filter((task) => task.status === "running").length)),
      h("a", { href: "#review", className: "nav-item" }, h(Icon, { text: "✓" }), "待验收"),
    ),
    h("div", { className: "section-label" }, "本地项目"),
    h("div", { className: "project-list" }, ...snapshot.projects.map((project, index) =>
      h("button", { className: `project-item${index === 0 ? " selected" : ""}`, type: "button", key: project.id },
        h("span", { className: "project-monogram" }, project.name.slice(0, 1).toUpperCase()),
        h("span", { className: "project-copy" }, h("strong", null, project.name), h("small", null, project.stack.join(" · ") || "扫描中")),
        h("span", { className: `project-dot ${project.status}`, "aria-label": project.status }),
      ),
    )),
    adding
      ? h("form", { className: "add-project-form", onSubmit: (event: FormEvent) => void submit(event) },
          h("label", { htmlFor: "repo-path" }, "本地 Git 仓库路径"),
          h("input", { id: "repo-path", autoFocus: true, value: path, onChange: (event: ChangeEvent<HTMLInputElement, HTMLInputElement>) => setPath(event.currentTarget.value), placeholder: "/Users/me/Projects/repo" }),
          h("div", { className: "form-actions" }, h("button", { type: "button", className: "text-button", onClick: () => setAdding(false) }, "取消"), h("button", { type: "submit", className: "small-primary" }, "只读扫描")),
        )
      : h("button", { className: "add-project", type: "button", onClick: () => setAdding(true) }, h("span", null, "+"), "添加本地仓库"),
    h("div", { className: "rail-foot" }, h("span", { className: "daemon-dot" }), h("span", null, "本地 Daemon"), h("strong", null, "已连接")),
  );
}

function TaskList({ tasks, selectedId, onSelect, onCreate }: Readonly<{ tasks: readonly FactoryTask[]; selectedId: string | undefined; onSelect: (id: string) => void; onCreate: (goal: string) => Promise<void> }>): ReactElement {
  const [creating, setCreating] = useState(false);
  const [goal, setGoal] = useState("");
  const submit = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    await onCreate(goal);
    setGoal("");
    setCreating(false);
  };

  return h("section", { className: "task-column", "aria-label": "任务" },
    h("div", { className: "column-head" }, h("div", null, h("p", { className: "eyebrow" }, "PRODUCTION QUEUE"), h("h1", null, "任务队列")), h("button", { className: "new-task", type: "button", onClick: () => setCreating(true) }, "+ 新任务")),
    creating && h("form", { className: "new-task-form", onSubmit: (event: FormEvent) => void submit(event) },
      h("label", { htmlFor: "task-goal" }, "这次要交付什么？"),
      h("textarea", { id: "task-goal", autoFocus: true, value: goal, onChange: (event: ChangeEvent<HTMLTextAreaElement, HTMLTextAreaElement>) => setGoal(event.currentTarget.value), placeholder: "例如：为订单详情增加退款状态，并通过现有门禁。", rows: 3 }),
      h("div", { className: "form-actions" }, h("button", { type: "button", className: "text-button", onClick: () => setCreating(false) }, "取消"), h("button", { type: "submit", className: "primary" }, "生成前置决策")),
    ),
    h("div", { className: "queue-meta" }, h("span", null, `${tasks.length} 个任务`), h("span", null, "按人工事项与最新进展排序")),
    h("div", { className: "task-list" }, ...tasks.map((task) =>
      h("button", { type: "button", key: task.id, className: `task-row${task.id === selectedId ? " selected" : ""}`, onClick: () => onSelect(task.id) },
        h("span", { className: `status-stripe ${task.status}` }),
        h("span", { className: "task-content" },
          h("span", { className: "task-topline" }, h("span", { className: `status-pill ${task.status}` }, taskStatus[task.status]), h("time", null, task.updatedAt)),
          h("strong", null, task.title),
          h("small", null, task.run === undefined ? task.goal : `${task.run.phase} · ${task.run.progress}% · ${task.run.branch}`),
        ),
        h("span", { className: "row-arrow", "aria-hidden": "true" }, "→"),
      ),
    )),
  );
}

function EventTape({ task }: Readonly<{ task: FactoryTask }>): ReactElement {
  if (task.run === undefined) {
    return h("div", { className: "empty-run" }, h("span", { className: "empty-symbol" }, "◎"), h("h2", null, "等待执行合同"), h("p", null, "确认范围、禁止操作和验收标准后，才会创建不可变运行。"));
  }
  return h("div", { className: "run-body" },
    h("div", { className: "run-meter", role: "progressbar", "aria-valuemin": 0, "aria-valuemax": 100, "aria-valuenow": task.run.progress }, h("span", { style: { width: `${task.run.progress}%` } })),
    h("div", { className: "run-facts" }, h("span", null, "阶段", h("strong", null, task.run.phase)), h("span", null, "分支", h("strong", null, task.run.branch)), h("span", null, "隔离目录", h("strong", null, task.run.worktree))),
    h("div", { className: "tape-head" }, h("span", null, "时间"), h("span", null, "有效运行轨迹"), h("button", { type: "button", className: "trace-toggle" }, "查看全量追踪")),
    h("ol", { className: "event-tape" }, ...task.run.events.map((event) =>
      h("li", { key: event.id, className: event.status },
        h("time", null, event.at),
        h("span", { className: `event-node ${event.kind}`, "aria-hidden": "true" }),
        h("div", null, h("strong", null, event.title), h("p", null, event.detail)),
        h("span", { className: "event-state" }, event.status === "active" ? "执行中" : event.status === "done" ? "完成" : event.status === "blocked" ? "阻塞" : "等待"),
      ),
    )),
  );
}

function TaskContext({ task, onApprove }: Readonly<{ task: FactoryTask | undefined; onApprove: (taskId: string) => Promise<void> }>): ReactElement {
  if (task === undefined) return h("main", { className: "context-column" }, h("div", { className: "empty-run" }, "选择一个任务"));
  const contract = task.contract;
  return h("main", { className: "context-column", id: "running" },
    h("header", { className: "context-head" },
      h("div", null, h("p", { className: "eyebrow" }, `TASK · ${task.id}`), h("h2", null, task.title), h("p", null, task.goal)),
      h("div", { className: "run-controls" }, h("button", { type: "button", className: "secondary" }, "追加指令"), h("button", { type: "button", className: "icon-button", title: "暂停任务", disabled: task.run === undefined }, "Ⅱ")),
    ),
    contract.status !== "approved" && h("section", { className: "decision-banner" }, h("div", null, h("span", null, "需要你的确认"), h("strong", null, "执行合同已生成，尚未启动任何 Worker。")), h("button", { type: "button", className: "approve", onClick: () => void onApprove(task.id) }, "确认并开始执行 →")),
    h("section", { className: "run-panel" }, h("div", { className: "panel-title" }, h("h3", null, task.run === undefined ? "运行准备" : "当前运行"), h("span", { className: `contract-state ${contract.status}` }, contract.status === "approved" ? "合同已冻结" : "合同待确认")), h(EventTape, { task })),
    h("section", { className: "contract-panel" },
      h("div", { className: "panel-title" }, h("h3", null, "执行边界"), h("button", { type: "button", className: "text-button" }, "查看完整合同")),
      h("div", { className: "contract-grid" },
        h("div", null, h("span", null, "允许修改"), h("ul", null, ...contract.editableScope.map((item) => h("li", { key: item }, item)))),
        h("div", null, h("span", null, "禁止操作"), h("ul", null, ...contract.forbiddenActions.map((item) => h("li", { key: item }, item)))),
        h("div", null, h("span", null, "交付门禁"), h("ul", null, ...contract.acceptance.map((item) => h("li", { key: item }, item)))),
      ),
    ),
  );
}

export function App({ api = defaultProductApi }: Readonly<{ api?: ProductApi }>): ReactElement {
  const [snapshot, setSnapshot] = useState<FactorySnapshot>();
  const [selectedId, setSelectedId] = useState<string>();
  const [error, setError] = useState<string>();

  useEffect(() => {
    api.getFactorySnapshot().then((next) => { setSnapshot(next); setSelectedId(next.tasks[0]?.id); }).catch((reason: unknown) => setError(reason instanceof ApiResponseError ? reason.message : "无法加载本地工厂"));
  }, [api]);

  const selectedTask = useMemo(() => snapshot?.tasks.find((task) => task.id === selectedId) ?? snapshot?.tasks[0], [selectedId, snapshot]);
  const update = async (operation: () => Promise<FactorySnapshot>): Promise<void> => {
    setError(undefined);
    try { setSnapshot(await operation()); } catch (reason) { setError(reason instanceof ApiResponseError ? reason.message : "操作失败"); }
  };

  if (snapshot === undefined) return h("div", { className: "boot-state" }, h("span", { className: "boot-mark" }, "S"), h("p", null, error ?? "正在连接本地软件工厂…"));
  const projectId = snapshot.projects[0]?.id;
  return h("div", { className: "factory-shell", id: "factory" },
    h(ProjectRail, { snapshot, onAdd: (path) => update(() => api.addProject(path)) }),
    h(TaskList, { tasks: snapshot.tasks, selectedId: selectedTask?.id, onSelect: setSelectedId, onCreate: (goal) => projectId === undefined ? Promise.resolve() : update(async () => { const next = await api.createTask(projectId, goal); setSelectedId(next.tasks[0]?.id); return next; }) }),
    h(TaskContext, { task: selectedTask, onApprove: (taskId) => update(() => api.approveContract(taskId)) }),
    error && h("div", { className: "error-toast", role: "alert" }, h("strong", null, "操作未完成"), h("span", null, error), h("button", { type: "button", onClick: () => setError(undefined), "aria-label": "关闭错误" }, "×")),
  );
}
