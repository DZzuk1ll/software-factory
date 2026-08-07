import { spawn } from "node:child_process";
import { mkdir, realpath, stat } from "node:fs/promises";
import { isAbsolute, join, normalize } from "node:path";
import { z } from "zod";

const AbsolutePathSchema = z.string().refine((value) => isAbsolute(value) && normalize(value) === value);
const OidSchema = z.string().regex(/^[a-f0-9]{40,64}$/u);
const WorkspaceIdSchema = z.string().regex(/^[a-z0-9](?:[a-z0-9-]{0,46}[a-z0-9])?$/u);
const BranchSchema = z.string().regex(/^sssf\/[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/u);
const CreateSchema = z.object({ workspaceId: WorkspaceIdSchema, branch: BranchSchema, baseOid: OidSchema }).strict();

export interface ManagedWorktree {
  readonly workspaceId: string;
  readonly branch: string;
  readonly path: string;
  readonly baseOid: string;
}

export interface ApprovedExecutionRequest {
  readonly cwd: string;
  readonly command: readonly string[];
}

export interface SingleWorktreeManagerOptions {
  readonly repository: string;
  readonly workspaceRoot: string;
  readonly executeApproved: (request: ApprovedExecutionRequest) => Promise<void>;
}

export class SingleWorktreeManager {
  readonly #repository: string;
  readonly #workspaceRoot: string;
  readonly #executeApproved: SingleWorktreeManagerOptions["executeApproved"];

  constructor(options: SingleWorktreeManagerOptions) {
    this.#repository = AbsolutePathSchema.parse(options.repository);
    this.#workspaceRoot = AbsolutePathSchema.parse(options.workspaceRoot);
    this.#executeApproved = options.executeApproved;
  }

  async create(input: unknown): Promise<ManagedWorktree> {
    const request = CreateSchema.parse(input);
    const repository = await requireDirectory(this.#repository);
    await mkdir(this.#workspaceRoot, { recursive: true });
    const workspaceRoot = await requireDirectory(this.#workspaceRoot);
    const path = join(workspaceRoot, request.workspaceId);
    await git(repository, ["worktree", "add", "-b", request.branch, path, request.baseOid]);
    return { workspaceId: request.workspaceId, branch: request.branch, path, baseOid: request.baseOid };
  }

  async execute(workspace: ManagedWorktree, command: readonly string[]): Promise<void> {
    await assertWorkspace(workspace, this.#workspaceRoot);
    const decoded = z.array(z.string()).min(1).parse(command);
    await this.#executeApproved({ cwd: workspace.path, command: decoded });
  }

  async checkpoint(workspace: ManagedWorktree, message: string): Promise<string> {
    await assertWorkspace(workspace, this.#workspaceRoot);
    const commitMessage = z.string().trim().min(1).parse(message);
    await git(workspace.path, ["add", "--all"]);
    await git(workspace.path, [
      "-c",
      "user.name=SSSF",
      "-c",
      "user.email=sssf@example.invalid",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "-m",
      commitMessage,
    ]);
    return OidSchema.parse((await git(workspace.path, ["rev-parse", "HEAD"])).trim());
  }
}

async function assertWorkspace(workspace: ManagedWorktree, workspaceRoot: string): Promise<void> {
  WorkspaceIdSchema.parse(workspace.workspaceId);
  BranchSchema.parse(workspace.branch);
  OidSchema.parse(workspace.baseOid);
  const expected = join(await requireDirectory(workspaceRoot), workspace.workspaceId);
  if ((await requireDirectory(workspace.path)) !== expected) throw new Error("Workspace is outside the owned root.");
}

async function requireDirectory(path: string): Promise<string> {
  const decoded = AbsolutePathSchema.parse(path);
  const canonical = await realpath(decoded);
  if (!(await stat(canonical)).isDirectory()) throw new Error(`Expected directory: ${decoded}`);
  return canonical;
}

async function git(cwd: string, args: readonly string[]): Promise<string> {
  return await new Promise((resolve, reject) => {
    const { PATH = "/usr/bin:/bin" } = process.env;
    const child = spawn(
      "git",
      [
        "-c",
        "core.hooksPath=/dev/null",
        "-c",
        "credential.helper=",
        "-c",
        "core.askPass=",
        ...args,
      ],
      {
        cwd,
        env: {
          PATH,
          GIT_CONFIG_GLOBAL: "/dev/null",
          GIT_CONFIG_SYSTEM: "/dev/null",
          GIT_TERMINAL_PROMPT: "0",
          GIT_OPTIONAL_LOCKS: "0",
        },
        shell: false,
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.once("error", reject);
    child.once("close", (code) => {
      if (code === 0) resolve(stdout);
      else reject(new Error(`Controlled Git failed (${code}): ${stderr}`));
    });
  });
}
