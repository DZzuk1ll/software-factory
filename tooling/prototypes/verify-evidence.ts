import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  canonicalJson,
  collectEvidenceProvenance,
  EVIDENCE_POLICY_PATHS,
  readEvidenceReport,
  runCommand,
  type EvidenceProvenance,
  type EvidenceReport,
} from "../../packages/prototype-kit/src/index.js";

const IDS = ["p1", "p2", "p3", "p4"] as const;
const GENERATED_DIRECTORY = /(?:^|\/)(?:node_modules|\.pnpm-store|\.build)(?:\/|$)/u;

function relevantPathspecs(prototype: EvidenceReport["prototype"]): readonly string[] {
  return [
    `:(glob)prototypes/${prototype}-*/**`,
    "packages/prototype-kit",
    "tooling/quality",
    "pnpm-lock.yaml",
    ...EVIDENCE_POLICY_PATHS,
  ];
}

function nulSeparatedPaths(output: string): readonly string[] {
  return output.split("\0").filter((path) => path.length > 0);
}

function statusPaths(output: string): readonly string[] {
  const records = output.split("\0");
  const paths: string[] = [];
  for (let index = 0; index < records.length; index += 1) {
    const record = records[index];
    if (record === undefined || record.length < 4) continue;
    const status = record.slice(0, 2);
    paths.push(record.slice(3));
    if (status.includes("R") || status.includes("C")) index += 1;
  }
  return paths;
}

export async function collectChangedPaths(
  root: string,
  prototype: EvidenceReport["prototype"],
  commitSha: string,
): Promise<readonly string[]> {
  const pathspecs = relevantPathspecs(prototype);
  const [committed, dirty, ignored] = await Promise.all([
    runCommand("git", ["diff", "--name-only", "-z", `${commitSha}..HEAD`, "--", ...pathspecs], { cwd: root }),
    runCommand("git", ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--", ...pathspecs], { cwd: root }),
    runCommand("git", ["ls-files", "--others", "--ignored", "--exclude-standard", "-z", "--", ...pathspecs], {
      cwd: root,
    }),
  ]);
  for (const result of [committed, dirty, ignored]) {
    if (result.exitCode !== 0) throw new Error(result.stderr);
  }
  return [
    ...new Set([
      ...nulSeparatedPaths(committed.stdout),
      ...statusPaths(dirty.stdout),
      ...nulSeparatedPaths(ignored.stdout).filter((path) => !GENERATED_DIRECTORY.test(path)),
    ]),
  ].toSorted();
}

export function validateEvidenceSet(
  reports: readonly EvidenceReport[],
  changedPaths: ReadonlyMap<EvidenceReport["prototype"], readonly string[]>,
  currentProvenance: EvidenceProvenance,
): readonly string[] {
  const errors: string[] = [];
  for (const id of IDS) {
    const matches = reports.filter((report) => report.prototype === id);
    if (matches.length === 0) errors.push(`missing evidence for ${id}`);
    if (matches.length > 1) errors.push(`duplicate evidence for ${id}`);
    const current = matches[0];
    if (current?.status === "failed") errors.push(`${id} evidence failed`);
    if (current !== undefined && canonicalJson(current.provenance) !== canonicalJson(currentProvenance)) {
      errors.push(`${id} evidence provenance differs from the current policy, lockfile, toolchain, or environment`);
    }
    if ((changedPaths.get(id)?.length ?? 0) > 0) errors.push(`${id} evidence is stale`);
  }
  return errors;
}

async function main(): Promise<void> {
  const root = process.cwd();
  const reports = IDS.map((id) => resolve(root, "docs", "prototypes", "evidence", `${id}.json`))
    .filter(existsSync)
    .map(readEvidenceReport);
  const changed = new Map<EvidenceReport["prototype"], readonly string[]>();
  const currentProvenance = await collectEvidenceProvenance(root);
  for (const report of reports) {
    changed.set(report.prototype, await collectChangedPaths(root, report.prototype, report.commitSha));
  }
  const errors = validateEvidenceSet(reports, changed, currentProvenance);
  for (const error of errors) console.error(error);
  if (errors.length > 0) process.exitCode = 1;
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
