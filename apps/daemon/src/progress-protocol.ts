import {
  ProgressReportSchema,
  StepResultMarkerSchema,
  StepResultSchema,
  type ProgressReport,
  type StepResult,
} from "@sssf/shared";

export const PROGRESS_APPENDIX = `## Progress protocol

After each meaningful milestone, emit one valid JSON progress report in this exact fenced block:

\`\`\`SSSF_PROGRESS
{"percent":0,"completed":[],"current":null,"next":null,"isBlocked":false,"needsUser":null}
\`\`\`

At the end of the step, emit one valid JSON final result in this exact fenced block:

\`\`\`SSSF_RESULT
{"summary":"...","artifacts":[],"reportedValidation":[],"risks":[],"nextActions":[]}
\`\`\`

Use the progress report to identify completed work, current work, next work, and any user help needed when blocked.`;

const progressBlocks = /^```SSSF_PROGRESS\r?\n([\s\S]*?)\r?\n```$/gmu;
const resultBlocks = /^```SSSF_RESULT\r?\n([\s\S]*?)\r?\n```$/gmu;

export function extractProgressReports(text: string): ProgressReport[] {
  const reports: ProgressReport[] = [];
  for (const match of text.matchAll(progressBlocks)) {
    const body = match[1];
    if (body === undefined) continue;
    try {
      const parsed: unknown = JSON.parse(body);
      const report = ProgressReportSchema.safeParse(parsed);
      if (report.success) reports.push(report.data);
    } catch {
      // Ignore malformed agent output and preserve preceding valid reports.
    }
  }
  return reports;
}

export function extractStepResult(text: string): StepResult {
  let marker: StepResult | undefined;
  for (const match of text.matchAll(resultBlocks)) {
    const body = match[1];
    if (body === undefined) continue;
    try {
      const parsed: unknown = JSON.parse(body);
      const result = StepResultMarkerSchema.safeParse(parsed);
      if (result.success) marker = { ...result.data, structured: true };
    } catch {
      // Ignore malformed agent output and fall back to the assistant text.
    }
  }
  return marker ?? StepResultSchema.parse({
    summary: text.trim().slice(0, 10_000) || "No assistant summary was reported.",
    artifacts: [],
    reportedValidation: [],
    risks: [],
    nextActions: [],
    structured: false,
  });
}
