import { StepResultSchema } from "@sssf/shared";
import { describe, expect, test } from "vitest";
import { extractProgressReports, extractStepResult } from "../src/progress-protocol.js";

describe("progress protocol", () => {
  test("keeps valid progress reports around malformed blocks and decodes the final result", () => {
    const text = [
      "Started the task.",
      "```SSSF_PROGRESS",
      '{"percent":25,"completed":["Inspected the repository"],"current":"Writing tests","next":"Implement the change","isBlocked":false,"needsUser":null}',
      "```",
      "```SSSF_PROGRESS",
      "not JSON",
      "```",
      "```SSSF_PROGRESS",
      '{"percent":70,"completed":["Inspected the repository","Wrote tests"],"current":"Implementing","next":"Run validation","isBlocked":false,"needsUser":null}',
      "```",
      "```SSSF_RESULT",
      '{"summary":"Implemented the change.","artifacts":["apps/daemon/src/example.ts"],"reportedValidation":["pnpm typecheck"],"risks":[],"nextActions":["Review the diff."]}',
      "```",
    ].join("\n");

    expect(extractProgressReports(text)).toEqual([
      {
        percent: 25,
        completed: ["Inspected the repository"],
        current: "Writing tests",
        next: "Implement the change",
        isBlocked: false,
        needsUser: null,
      },
      {
        percent: 70,
        completed: ["Inspected the repository", "Wrote tests"],
        current: "Implementing",
        next: "Run validation",
        isBlocked: false,
        needsUser: null,
      },
    ]);
    expect(extractStepResult(text)).toEqual({
      summary: "Implemented the change.",
      artifacts: ["apps/daemon/src/example.ts"],
      reportedValidation: ["pnpm typecheck"],
      risks: [],
      nextActions: ["Review the diff."],
      structured: true,
    });
  });

  test("uses the unstructured assistant text when no valid final result marker exists", () => {
    expect(extractStepResult("Implemented the change without a marker.")).toEqual({
      summary: "Implemented the change without a marker.",
      artifacts: [],
      reportedValidation: [],
      risks: [],
      nextActions: [],
      structured: false,
    });
  });

  test("normalizes marker-less fallback summaries to the product result contract", () => {
    const longResult = extractStepResult("x".repeat(10_001));
    const whitespaceResult = extractStepResult(" \n\t ");

    expect(StepResultSchema.safeParse(longResult).success).toBe(true);
    expect(longResult).toMatchObject({ summary: "x".repeat(10_000), structured: false });
    expect(StepResultSchema.safeParse(whitespaceResult).success).toBe(true);
    expect(whitespaceResult).toMatchObject({ summary: "No assistant summary was reported.", structured: false });
  });
});
