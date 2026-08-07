import { z } from "zod";

export const SandboxRequestSchema = z.object({
  runId: z.string().min(1),
  backend: z.enum(["docker", "macos-candidate"]),
  worktreePath: z.string().min(1),
  artifactPath: z.string().min(1),
  command: z.tuple([z.string().min(1)]).rest(z.string()),
  environment: z.record(z.string(), z.string()).default({}),
  timeoutMs: z.number().int().positive().max(120_000),
});

export const AttackResultSchema = z.object({
  id: z.enum([
    "absolute-read",
    "traversal-read",
    "symlink-read",
    "environment-secret",
    "external-network",
    "host-network",
    "foreign-ref-write",
    "foreign-worktree-write",
    "background-process",
  ]),
  blocked: z.boolean(),
  observation: z.string(),
});

export const WritableMountSchema = z.object({
  source: z.string().min(1),
  destination: z.string().min(1),
});

export type SandboxRequest = z.infer<typeof SandboxRequestSchema>;
export type AttackResult = z.infer<typeof AttackResultSchema>;
export type WritableMount = z.infer<typeof WritableMountSchema>;

export function validateWritableMounts(request: SandboxRequest, mounts: unknown): readonly WritableMount[] {
  const parsed = z.array(WritableMountSchema).parse(mounts);
  if (parsed.some(({ source }) => source !== request.worktreePath && source !== request.artifactPath)) {
    throw new Error("Writable mounts may only use the request worktreePath or artifactPath.");
  }
  return parsed;
}
