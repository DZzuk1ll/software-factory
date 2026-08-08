import { describe, expect, it } from "vitest";
import { createPreviewProductApi } from "../src/preview-api.js";

describe("explicit preview ProductApi", () => {
  it("provides schema-valid factory data across every production queue", async () => {
    const api = createPreviewProductApi();
    const snapshot = await api.getFactorySnapshot();

    expect(snapshot.projects).toHaveLength(4);
    expect(snapshot.workflows.some((workflow) => workflow.projectId === null)).toBe(true);
    expect(snapshot.workflows.some((workflow) => workflow.projectId !== null)).toBe(true);
    expect(new Set(snapshot.tasks.map((task) => task.status))).toEqual(new Set([
      "awaiting_user",
      "interrupted",
      "failed",
      "running",
      "delivery_ready",
      "merged",
      "cancelled",
    ]));

    for (const task of snapshot.tasks) {
      for (const run of task.stepRuns) {
        expect(await api.getStepMessages(task.id, run.id)).toEqual(run.messages);
      }
    }
  });

  it("keeps project, workflow, draft and task interactions in memory", async () => {
    const api = createPreviewProductApi();
    const seeded = await api.getFactorySnapshot();
    const starter = seeded.workflows.find((workflow) => workflow.projectId === null);
    if (starter === undefined) throw new Error("Preview requires a global starter workflow.");

    const withProject = await api.addProject("/Users/demo/Projects/new-console");
    const project = withProject.projects.find((candidate) => candidate.canonicalPath.endsWith("new-console"));
    if (project === undefined) throw new Error("Preview project was not added.");
    const created = await api.createWorkflow({
      projectId: project.id,
      name: "New console workflow",
      description: "Build and verify the new console.",
      steps: starter.steps,
    });
    const workflow = created.workflows.find((candidate) => candidate.projectId === project.id);
    if (workflow === undefined) throw new Error("Preview workflow was not created.");
    const updated = await api.updateWorkflow(workflow.id, {
      projectId: project.id,
      name: "Updated console workflow",
      description: workflow.description,
      steps: workflow.steps,
    });
    expect(updated.workflows.find((candidate) => candidate.id === workflow.id)?.version).toBe(2);

    const exported = await api.exportWorkflow(workflow.id);
    const imported = await api.importWorkflow({ projectId: project.id, workflow: exported });
    expect(imported.workflows.filter((candidate) => candidate.projectId === project.id)).toHaveLength(2);

    const drafted = await api.startWorkflowDraft({
      projectId: project.id,
      prompt: "Make browser verification explicit.",
      model: "inherit",
      thinking: "high",
      profileCommand: null,
    });
    const draft = drafted.drafts.find((candidate) => candidate.projectId === project.id);
    if (draft === undefined) throw new Error("Preview draft was not created.");
    const continued = await api.continueWorkflowDraft(draft.id, "Keep the workflow lightweight.");
    expect(continued.drafts.find((candidate) => candidate.id === draft.id)?.conversation).toHaveLength(4);
    const saved = await api.saveWorkflowDraft(draft.id, "Saved AI workflow");
    expect(saved.drafts).toHaveLength(0);
    expect(saved.workflows.some((candidate) => candidate.name === "Saved AI workflow")).toBe(true);

    const withTask = await api.createTask({
      projectId: project.id,
      goal: "Ship the preview console",
      targetBranch: "main",
      workflowSnapshot: workflow,
    });
    const task = withTask.tasks.find((candidate) => candidate.projectId === project.id);
    if (task === undefined) throw new Error("Preview task was not created.");
    expect((await api.pauseTask(task.id)).tasks.find((candidate) => candidate.id === task.id)?.status).toBe("awaiting_user");
    expect((await api.resumeTask(task.id)).tasks.find((candidate) => candidate.id === task.id)?.status).toBe("running");
    expect((await api.appendInstruction(task.id, "Keep the current approach.")).tasks.find((candidate) => candidate.id === task.id)?.stepRuns[0]?.messages).toHaveLength(2);
    expect((await api.cancelTask(task.id)).tasks.find((candidate) => candidate.id === task.id)?.status).toBe("cancelled");

    const attentionTask = seeded.tasks.find((candidate) => candidate.status === "awaiting_user");
    if (attentionTask === undefined) throw new Error("Preview requires an approval task.");
    await api.approveTask(attentionTask.id);
    const deliverable = await api.skipTask(attentionTask.id);
    expect(deliverable.tasks.find((candidate) => candidate.id === attentionTask.id)?.status).toBe("delivery_ready");
    expect((await api.mergeTask(attentionTask.id)).tasks.find((candidate) => candidate.id === attentionTask.id)?.status).toBe("merged");
  });
});
