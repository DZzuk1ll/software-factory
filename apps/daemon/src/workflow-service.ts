import { randomUUID } from "node:crypto";
import {
  CreateWorkflowRequestSchema,
  EntityIdSchema,
  ProjectRecordSchema,
  WorkflowExportSchema,
  WorkflowSchema,
  type FactoryDocument,
  type ProjectRecord,
  type Workflow,
  type WorkflowExport,
} from "@sssf/shared";
import type { FactoryStateStore } from "@sssf/persistence";
import { ProjectScanSchema, scanProject } from "@sssf/project-profile";
import { z } from "zod";

const SaveWorkflowInputSchema = CreateWorkflowRequestSchema.extend({ id: EntityIdSchema.optional() });
const WorkflowImportJsonSchema = z
  .object({ projectId: EntityIdSchema.nullable().optional() })
  .passthrough()
  .transform(({ projectId: _projectId, ...workflow }) => WorkflowExportSchema.parse(workflow));

export class WorkflowService {
  readonly #store: FactoryStateStore;

  public constructor(store: FactoryStateStore) {
    this.#store = store;
    if (store.load().document.workflows.length === 0) store.update(seedStarterWorkflow);
  }

  public get document(): FactoryDocument {
    return this.#store.load().document;
  }

  public async addProject(path: unknown): Promise<ProjectRecord> {
    const selectedPath = z.string().trim().min(1).max(4_000).parse(path);
    const scan = ProjectScanSchema.parse(await scanProject(selectedPath));
    const existing = this.document.projects.find((project) => project.canonicalPath === scan.canonicalPath);
    if (existing !== undefined) return existing;

    const now = new Date().toISOString();
    const project = ProjectRecordSchema.parse({
      id: randomUUID(),
      name: scan.displayName,
      canonicalPath: scan.canonicalPath,
      status: "active",
      createdAt: now,
      updatedAt: now,
    });
    this.#store.update((document) => ({ ...document, projects: [...document.projects, project] }));
    return project;
  }

  public saveWorkflow(input: unknown): Workflow {
    const decoded = SaveWorkflowInputSchema.parse(input);
    const now = new Date().toISOString();
    let saved: Workflow | undefined;
    this.#store.update((document) => {
      if (decoded.projectId !== null) requireProject(document, decoded.projectId);
      const current = decoded.id === undefined ? undefined : document.workflows.find((workflow) => workflow.id === decoded.id);
      if (decoded.id !== undefined && current === undefined) throw new Error("Workflow does not exist.");
      if (current !== undefined && decoded.projectId !== current.projectId) throw new Error("Workflow owner cannot be changed.");
      saved = WorkflowSchema.parse({
        id: current?.id ?? randomUUID(),
        projectId: decoded.projectId,
        name: decoded.name,
        description: decoded.description,
        version: (current?.version ?? 0) + 1,
        steps: decoded.steps,
        createdAt: current?.createdAt ?? now,
        updatedAt: now,
      });
      return { ...document, workflows: replaceWorkflow(document.workflows, saved) };
    });
    if (saved === undefined) throw new Error("Workflow could not be saved.");
    return saved;
  }

  public cloneGlobalWorkflow(workflowId: unknown, projectId: unknown): Workflow {
    const sourceId = EntityIdSchema.parse(workflowId);
    const selectedProjectId = EntityIdSchema.parse(projectId);
    let cloned: Workflow | undefined;
    this.#store.update((document) => {
      requireProject(document, selectedProjectId);
      const source = requireWorkflow(document, sourceId);
      if (source.projectId !== null) throw new Error("Only global workflows can be cloned.");
      const now = new Date().toISOString();
      cloned = WorkflowSchema.parse({
        ...source,
        id: randomUUID(),
        projectId: selectedProjectId,
        version: 1,
        createdAt: now,
        updatedAt: now,
      });
      return { ...document, workflows: [...document.workflows, cloned] };
    });
    if (cloned === undefined) throw new Error("Workflow could not be cloned.");
    return cloned;
  }

  public exportWorkflow(workflowId: unknown): WorkflowExport {
    const workflow = requireWorkflow(this.document, EntityIdSchema.parse(workflowId));
    return WorkflowExportSchema.parse({
      formatVersion: 1,
      name: workflow.name,
      description: workflow.description,
      version: workflow.version,
      steps: workflow.steps,
    });
  }

  public importWorkflow(projectId: unknown, json: unknown): Workflow {
    const selectedProjectId = EntityIdSchema.parse(projectId);
    const imported = WorkflowImportJsonSchema.parse(parseImportedJson(json));
    let workflow: Workflow | undefined;
    this.#store.update((document) => {
      requireProject(document, selectedProjectId);
      const now = new Date().toISOString();
      workflow = WorkflowSchema.parse({
        id: randomUUID(),
        projectId: selectedProjectId,
        name: imported.name,
        description: imported.description,
        version: 1,
        steps: imported.steps,
        createdAt: now,
        updatedAt: now,
      });
      return { ...document, workflows: [...document.workflows, workflow] };
    });
    if (workflow === undefined) throw new Error("Workflow could not be imported.");
    return workflow;
  }
}

function seedStarterWorkflow(document: FactoryDocument): FactoryDocument {
  if (document.workflows.length !== 0) return document;
  const now = new Date().toISOString();
  const stepNames = ["需求对齐", "计划设计", "测试设计", "代码编写", "验收"] as const;
  const steps = stepNames.map((name) => {
    return {
      id: randomUUID(),
      name,
      purpose: `${name}并推进任务。`,
      profileCommand: null,
      model: "inherit" as const,
      thinking: "medium" as const,
      prompt: `执行${name}，并遵循仓库中的 AGENTS.md。`,
      weight: 20,
      requiresApproval: name === "需求对齐" || name === "计划设计" || name === "验收",
      handoffStepIds: [],
    };
  });
  const workflow = WorkflowSchema.parse({
    id: randomUUID(),
    projectId: null,
    name: "通用 AI 开发流程",
    description: "用于遵循仓库规范的通用 AI 开发流程。",
    version: 1,
    steps,
    createdAt: now,
    updatedAt: now,
  });
  return { ...document, workflows: [workflow] };
}

function replaceWorkflow(workflows: readonly Workflow[], workflow: Workflow): Workflow[] {
  return workflows.some((candidate) => candidate.id === workflow.id)
    ? workflows.map((candidate) => (candidate.id === workflow.id ? workflow : candidate))
    : [...workflows, workflow];
}

function requireProject(document: FactoryDocument, projectId: string): ProjectRecord {
  const project = document.projects.find((candidate) => candidate.id === projectId);
  if (project === undefined) throw new Error("Project does not exist.");
  return project;
}

function requireWorkflow(document: FactoryDocument, workflowId: string): Workflow {
  const workflow = document.workflows.find((candidate) => candidate.id === workflowId);
  if (workflow === undefined) throw new Error("Workflow does not exist.");
  return workflow;
}

function parseImportedJson(json: unknown): unknown {
  if (typeof json !== "string") return json;
  return JSON.parse(json) as unknown;
}
