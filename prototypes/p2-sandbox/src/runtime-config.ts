import { readFile, realpath } from "node:fs/promises";
import { isAbsolute, join, normalize } from "node:path";
import { z } from "zod";

const AbsolutePathSchema = z.string().min(1).refine(
  (path) => isAbsolute(path) && normalize(path) === path,
  "Expected an absolute normalized path.",
);
const DockerHostSchema = z.string().refine((value) => {
  if (!value.startsWith("unix://")) return false;
  const socketPath = value.slice("unix://".length);
  return isAbsolute(socketPath) && normalize(socketPath) === socketPath;
}, "Expected an explicit local unix:// Docker endpoint.");
const DigestSchema = z.string().regex(/^sha256:[a-f0-9]{64}$/u);

export const P2RuntimeManifestSchema = z
  .object({
    schemaVersion: z.literal(1),
    dockerExecutable: AbsolutePathSchema,
    dockerHost: DockerHostSchema,
    imageId: DigestSchema,
    baseManifestDigest: DigestSchema,
    gitVersion: z.literal("git version 2.52.0"),
  })
  .strict();

export type P2RuntimeManifest = z.infer<typeof P2RuntimeManifestSchema>;

export async function loadP2RuntimeManifest(workspaceRootInput: string): Promise<P2RuntimeManifest> {
  const workspaceRoot = AbsolutePathSchema.parse(workspaceRootInput);
  if ((await realpath(workspaceRoot)) !== workspaceRoot) throw new Error("Workspace root must be canonical.");
  const manifestPath = join(workspaceRoot, "tmp", "stage0", "p2-runtime.json");
  if ((await realpath(manifestPath)) !== manifestPath) throw new Error("P2 runtime manifest must be canonical.");
  const parsed: unknown = JSON.parse(await readFile(manifestPath, "utf8"));
  return P2RuntimeManifestSchema.parse(parsed);
}
