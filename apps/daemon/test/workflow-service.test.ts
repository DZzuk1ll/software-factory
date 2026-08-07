import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { WorkflowStep } from "@sssf/shared";
import { afterEach, describe, expect, test } from "vitest";
import { FactoryStateStore } from "../../../packages/persistence/src/index.js";
import { WorkflowService } from "../src/workflow-service.js";

const roots: string[] = [];
const stores: FactoryStateStore[] = [];

afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  for (const root of roots.splice(0)) rmSync(root, { force: true, recursive: true });
});

describe("WorkflowService", () => {
  test("adds the same canonical repository only once", async () => {
    const service = createService();
    const root = await repository("canonical-repository");

    const first = await service.addProject(root);
    const second = await service.addProject(root);

    expect(second).toEqual(first);
    expect(service.document.projects).toEqual([first]);
  });

  test("increments a project workflow from version 1 to 2 when edited", async () => {
    const service = createService();
    const project = await service.addProject(await repository("workflow-version"));
    const created = service.saveWorkflow(workflowInput(project.id));

    const edited = service.saveWorkflow({ ...workflowInput(project.id), id: created.id, name: "Edited workflow" });

    expect(created.version).toBe(1);
    expect(edited).toMatchObject({ id: created.id, name: "Edited workflow", projectId: project.id, version: 2 });
    expect(service.document.workflows.filter((workflow) => workflow.projectId === project.id)).toEqual([edited]);
  });

  test("rejects edits that change a workflow owner", async () => {
    const service = createService();
    const first = await service.addProject(await repository("workflow-owner-first"));
    const second = await service.addProject(await repository("workflow-owner-second"));
    const workflow = service.saveWorkflow(workflowInput(first.id));
    const globalWorkflow = service.document.workflows.find((candidate) => candidate.projectId === null);
    if (globalWorkflow === undefined) throw new Error("Starter workflow should be seeded.");

    expect(() => service.saveWorkflow({ ...workflowInput(second.id), id: workflow.id })).toThrow("Workflow owner cannot be changed.");
    expect(() => service.saveWorkflow({ ...workflowInput(first.id), id: globalWorkflow.id })).toThrow(
      "Workflow owner cannot be changed.",
    );

    expect(service.document.workflows.find((candidate) => candidate.id === workflow.id)).toEqual(workflow);
    expect(service.document.workflows.find((candidate) => candidate.id === globalWorkflow.id)).toEqual(globalWorkflow);
  });

  test("clones a global workflow into a new project-owned workflow", async () => {
    const service = createService();
    const project = await service.addProject(await repository("workflow-clone"));
    const globalWorkflow = service.document.workflows[0];
    if (globalWorkflow === undefined) throw new Error("Starter workflow should be seeded.");

    const cloned = service.cloneGlobalWorkflow(globalWorkflow.id, project.id);

    expect(cloned).toMatchObject({ projectId: project.id, version: 1, name: globalWorkflow.name });
    expect(cloned.id).not.toBe(globalWorkflow.id);
  });

  test("imports workflow JSON into the selected project", async () => {
    const service = createService();
    const source = await service.addProject(await repository("workflow-import-source"));
    const target = await service.addProject(await repository("workflow-import-target"));
    const workflow = service.saveWorkflow(workflowInput(source.id));

    const imported = service.importWorkflow(target.id, JSON.stringify({ ...service.exportWorkflow(workflow.id), projectId: source.id }));

    expect(imported).toMatchObject({ projectId: target.id, name: workflow.name, version: 1 });
    expect(imported.id).not.toBe(workflow.id);
  });

  test("exports only portable workflow metadata and steps", async () => {
    const service = createService();
    const project = await service.addProject(await repository("workflow-export"));
    const workflow = service.saveWorkflow(workflowInput(project.id));

    expect(service.exportWorkflow(workflow.id)).toEqual({
      formatVersion: 1,
      name: workflow.name,
      description: workflow.description,
      version: workflow.version,
      steps: workflow.steps,
    });
  });
});

function createService(): WorkflowService {
  const directory = join(process.cwd(), "tmp", "workflow-service");
  mkdirSync(directory, { recursive: true });
  const root = mkdtempSync(join(directory, "state-"));
  roots.push(root);
  const store = new FactoryStateStore(join(root, "factory.sqlite"));
  stores.push(store);
  return new WorkflowService(store);
}

async function repository(name: string): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), `sssf-${name}-`));
  roots.push(root);
  await mkdir(join(root, ".git"));
  await writeFile(join(root, "package.json"), JSON.stringify({ name }));
  return root;
}

function workflowInput(projectId: string): { projectId: string; name: string; description: string; steps: WorkflowStep[] } {
  return {
    projectId,
    name: "Project workflow",
    description: "A workflow owned by one project.",
    steps: [
      {
        id: randomUUID(),
        name: "Implement",
        purpose: "Make the requested change.",
        profileCommand: null,
        model: "inherit",
        thinking: "medium",
        prompt: "Follow AGENTS.md.",
        weight: 100,
        requiresApproval: false,
        handoffStepIds: [],
      },
    ],
  };
}
