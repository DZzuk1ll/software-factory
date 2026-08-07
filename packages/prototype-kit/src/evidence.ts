import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { z } from "zod";

export const PrototypeIdSchema = z.enum(["p1", "p2", "p3", "p4"]);
export const EvidenceProvenanceSchema = z.object({
  policySha256: z.string().regex(/^[a-f0-9]{64}$/u),
  lockfileSha256: z.string().regex(/^[a-f0-9]{64}$/u),
  toolchain: z.object({
    node: z.string().min(1),
    pnpm: z.string().min(1),
    typescript: z.string().min(1),
    biome: z.string().min(1),
    dependencyCruiser: z.string().min(1),
    vitest: z.string().min(1),
  }),
  environment: z.object({
    platform: z.string().min(1),
    arch: z.string().min(1),
    osRelease: z.string().min(1),
    git: z.string().min(1),
  }),
});
export const EvidenceReportSchema = z
  .object({
    schemaVersion: z.literal(1),
    prototype: PrototypeIdSchema,
    runId: z.uuid(),
    commitSha: z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u),
    startedAt: z.iso.datetime(),
    finishedAt: z.iso.datetime(),
    provenance: EvidenceProvenanceSchema,
    commands: z
      .array(
        z.object({
          command: z.string().min(1),
          args: z.array(z.string()),
          exitCode: z.number().int(),
          expectedExitCodes: z.array(z.number().int()).min(1),
          durationMs: z.number().int().nonnegative(),
          stdoutSha256: z.string().regex(/^[a-f0-9]{64}$/u),
          stderrSha256: z.string().regex(/^[a-f0-9]{64}$/u),
        }),
      )
      .min(1),
    assertions: z
      .array(z.object({ name: z.string().min(1), passed: z.boolean(), detail: z.string().min(1) }))
      .min(1),
    artifacts: z
      .array(z.object({ path: z.string().min(1), sha256: z.string().regex(/^[a-f0-9]{64}$/u) }))
      .min(1),
    status: z.enum(["passed", "failed"]),
  })
  .superRefine((report, context) => {
    const commandsPassed = report.commands.every((command) => command.expectedExitCodes.includes(command.exitCode));
    const assertionsPassed = report.assertions.every((assertion) => assertion.passed);
    const expectedStatus = commandsPassed && assertionsPassed ? "passed" : "failed";
    if (report.status !== expectedStatus) {
      context.addIssue({
        code: "custom",
        path: ["status"],
        message: `status must be ${expectedStatus} for the recorded command exits and assertions`,
      });
    }
  });

export type EvidenceReport = z.infer<typeof EvidenceReportSchema>;
export type EvidenceProvenance = z.infer<typeof EvidenceProvenanceSchema>;

export function writeEvidenceReport(path: string, report: EvidenceReport): void {
  const parsed = EvidenceReportSchema.parse(report);
  const temporary = `${path}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(parsed, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  renameSync(temporary, path);
}

export function readEvidenceReport(path: string): EvidenceReport {
  return EvidenceReportSchema.parse(JSON.parse(readFileSync(path, "utf8")) as unknown);
}
