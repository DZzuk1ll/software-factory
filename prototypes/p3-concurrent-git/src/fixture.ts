import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { GitRepository, type GitCommand } from "./git.js";

const ZERO_OID = "0000000000000000000000000000000000000000";

export interface FixtureWorktree {
  readonly path: string;
  readonly ref: string;
  readonly indexPath: string;
}

export interface ConcurrentGitFixture {
  readonly root: string;
  readonly operationId: string;
  readonly originPath: string;
  readonly statePath: string;
  readonly worktrees: readonly FixtureWorktree[];
  readonly initialRefs: readonly { readonly ref: string; readonly oid: string }[];
  readonly commands: readonly GitCommand[];
  readonly origin: GitRepository;
  readonly repository: GitRepository;
}

export async function createConcurrentGitFixture(stageRoot: string, operationId: string): Promise<ConcurrentGitFixture> {
  const root = await mkdtemp(join(resolve(stageRoot), "sssf-stage0-p3-"));
  const commands: GitCommand[] = [];
  const setup = new GitRepository(root, commands);
  const originPath = join(root, "origin.git");
  const controlPath = join(root, "control");
  const worktreesPath = join(root, "worktrees");
  const statePath = join(root, "state", "p3.sqlite");

  await mkdir(worktreesPath, { recursive: true });
  await mkdir(join(root, "state"), { recursive: true });
  await writeFile(statePath, "");
  await setup.initialize(originPath, true);
  await setup.initialize(controlPath);

  const repository = new GitRepository(controlPath, commands);
  await writeFile(join(controlPath, "README.md"), "# sssf-stage0-p3\n");
  const base = await repository.commitAll("base");
  await repository.addRemote("origin", originPath);
  await repository.pushRef("origin", "refs/heads/main");

  const origin = new GitRepository(originPath, commands);
  const refs = ["refs/heads/tasks/a", "refs/heads/tasks/b", "refs/heads/integration/main"] as const;
  for (const ref of refs) {
    const local = await repository.updateRefCas(ref, base.oid, ZERO_OID);
    const remote = await origin.updateRefCas(ref, base.oid, ZERO_OID);
    if (!local.updated || !remote.updated) throw new Error(`Could not create fixture ref ${ref}.`);
  }

  const taskAPath = join(worktreesPath, "task-a");
  const taskBPath = join(worktreesPath, "task-b");
  const integrationPath = join(worktreesPath, `integration-${operationId}`);
  const created = [
    await repository.createWorktree(taskAPath, refs[0]),
    await repository.createWorktree(taskBPath, refs[1]),
    await repository.createWorktree(integrationPath, refs[2]),
  ];
  const worktrees: readonly FixtureWorktree[] = created.map((worktree, index) => ({
    path: worktree.path,
    ref: refs[index] ?? (() => {
      throw new Error("Fixture ref is missing.");
    })(),
    indexPath: worktree.indexPath,
  }));

  const initialRefs = refs.map((ref) => ({ ref, oid: base.oid }));
  return { root, operationId, originPath, statePath, worktrees, initialRefs, commands, origin, repository };
}
