import { lstat, readFile, realpath } from "node:fs/promises";
import { basename, join } from "node:path";
import { z } from "zod";

const MAX_PACKAGE_BYTES = 256 * 1024;

const PackageMetadataSchema = z
  .object({
    name: z.string().trim().min(1).max(214).optional(),
    dependencies: z.record(z.string(), z.string()).optional(),
    devDependencies: z.record(z.string(), z.string()).optional(),
  })
  .passthrough();

export const ProjectScanSchema = z
  .object({
    canonicalPath: z.string().min(1),
    displayName: z.string().min(1),
    repositoryKind: z.literal("git"),
    detectedStack: z.array(z.string().min(1)),
    evidence: z.array(z.string().min(1)),
  })
  .strict();

export type ProjectScan = z.infer<typeof ProjectScanSchema>;

export class ProjectScanError extends Error {
  readonly code: "project.invalid-path" | "project.not-git";

  constructor(code: ProjectScanError["code"], message: string) {
    super(message);
    this.name = "ProjectScanError";
    this.code = code;
  }
}

async function readPackageMetadata(projectPath: string): Promise<z.infer<typeof PackageMetadataSchema> | undefined> {
  const filePath = join(projectPath, "package.json");
  try {
    const stats = await lstat(filePath);
    if (!stats.isFile() || stats.isSymbolicLink() || stats.size > MAX_PACKAGE_BYTES) return undefined;
    return PackageMetadataSchema.parse(JSON.parse(await readFile(filePath, "utf8")));
  } catch {
    return undefined;
  }
}

export async function scanProject(selectedPath: string): Promise<ProjectScan> {
  let canonicalPath: string;
  try {
    canonicalPath = await realpath(selectedPath);
  } catch {
    throw new ProjectScanError("project.invalid-path", "所选目录不存在或无法读取");
  }

  try {
    const marker = await lstat(join(canonicalPath, ".git"));
    if (marker.isSymbolicLink() || (!marker.isDirectory() && !marker.isFile())) {
      throw new Error("invalid marker");
    }
  } catch {
    throw new ProjectScanError("project.not-git", "所选目录不是 Git 仓库或 worktree");
  }

  const packageMetadata = await readPackageMetadata(canonicalPath);
  return ProjectScanSchema.parse({
    canonicalPath,
    displayName: packageMetadata?.name ?? basename(canonicalPath),
    repositoryKind: "git",
    detectedStack: packageMetadata === undefined ? [] : ["Node.js"],
    evidence: packageMetadata === undefined ? [".git"] : [".git", "package.json"],
  });
}
