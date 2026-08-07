import { readFileSync } from "node:fs";
import { arch, platform, release } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { canonicalJson, sha256 } from "./canonical.js";
import { EvidenceProvenanceSchema, type EvidenceProvenance } from "./evidence.js";
import { runCommand } from "./process.js";

export const EVIDENCE_POLICY_PATHS = [
  ".dependency-cruiser.json",
  ".gitignore",
  ".npmrc",
  "biome.json",
  "package.json",
  "packages/prototype-kit/package.json",
  "packages/prototype-kit/src/canonical.ts",
  "packages/prototype-kit/src/evidence.ts",
  "packages/prototype-kit/src/files.ts",
  "packages/prototype-kit/src/index.ts",
  "packages/prototype-kit/src/process.ts",
  "packages/prototype-kit/src/provenance.ts",
  "packages/prototype-kit/tsconfig.json",
  "pnpm-workspace.yaml",
  "tooling/prototypes/verify-evidence.ts",
  "tooling/quality/check-policy.ts",
  "tsconfig.base.json",
  "tsconfig.build.json",
  "tsconfig.json",
  "tsconfig.typecheck.json",
  "vitest.config.ts",
] as const;

const CommandOutputSchema = z.object({
  exitCode: z.number().int(),
  stdout: z.string(),
  stderr: z.string(),
});
const SemverSchema = z.string().regex(/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/u);

function parseVersion(output: unknown, prefix: RegExp): string {
  const text = z.string().trim().min(1).parse(output);
  const match = prefix.exec(text);
  if (match?.[1] === undefined) throw new Error(`Unable to parse tool version: ${text}`);
  return SemverSchema.parse(match[1]);
}

async function toolVersion(root: string, command: string, args: readonly string[], prefix: RegExp): Promise<string> {
  const result = CommandOutputSchema.parse(await runCommand(command, args, { cwd: root }));
  if (result.exitCode !== 0 || result.stdout.trim() === "") {
    throw new Error(`${command} ${args.join(" ")} failed: ${result.stderr}`);
  }
  return parseVersion(result.stdout, prefix);
}

export async function collectEvidenceProvenance(root: string): Promise<EvidenceProvenance> {
  const policy = EVIDENCE_POLICY_PATHS.map((path) => ({ path, sha256: sha256(readFileSync(join(root, path))) }));
  const [node, pnpm, typescript, biome, dependencyCruiser, vitest, git] = await Promise.all([
    toolVersion(root, process.execPath, ["--version"], /^v(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)$/u),
    toolVersion(root, "pnpm", ["--version"], /^(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)$/u),
    toolVersion(root, "pnpm", ["exec", "tsc", "--version"], /^Version (\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)$/u),
    toolVersion(root, "pnpm", ["exec", "biome", "--version"], /^Version: (\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)$/u),
    toolVersion(root, "pnpm", ["exec", "depcruise", "--version"], /^(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)$/u),
    toolVersion(root, "pnpm", ["exec", "vitest", "--version"], /^vitest\/(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)/u),
    toolVersion(root, "git", ["--version"], /^git version (\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)(?: .*)?$/u),
  ]);
  return EvidenceProvenanceSchema.parse({
    policySha256: sha256(canonicalJson(policy)),
    lockfileSha256: sha256(readFileSync(join(root, "pnpm-lock.yaml"))),
    toolchain: { node: `v${node}`, pnpm, typescript, biome, dependencyCruiser, vitest },
    environment: { platform: platform(), arch: arch(), osRelease: release(), git },
  });
}
