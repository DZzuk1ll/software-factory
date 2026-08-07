import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  canonicalJson,
  collectEvidenceProvenance,
  createFixtureRoot,
  EvidenceReportSchema,
  readEvidenceReport,
  runCommand,
  sha256,
  writeEvidenceReport,
} from "../src/index.js";

describe("prototype kit", () => {
  it("canonicalizes objects before hashing", () => {
    expect(canonicalJson({ z: 1, a: [2, { y: true, x: false }] })).toBe(
      '{"a":[2,{"x":false,"y":true}],"z":1}',
    );
    expect(sha256("same")).toMatch(/^[a-f0-9]{64}$/u);
  });

  it("canonicalizes nested Unicode keys identically across locales", () => {
    const english = canonicalizeInLocale("en_US.UTF-8", [
      'const { canonicalJson, sha256 } = await import("./packages/prototype-kit/src/canonical.ts");',
      'const value = { kind: "project-config", schemaVersion: 1, body: { domain: "project-config", revision: 1, settings: { z: 1, "ä": 2 } } };',
      "const canonical = canonicalJson(value);",
      'process.stdout.write(canonical + "\\n" + sha256(canonical));',
    ].join("\n"));
    const swedish = canonicalizeInLocale("sv_SE.UTF-8", [
      'const { canonicalJson, sha256 } = await import("./packages/prototype-kit/src/canonical.ts");',
      'const value = { schemaVersion: 1, body: { settings: { "ä": 2, z: 1 }, revision: 1, domain: "project-config" }, kind: "project-config" };',
      "const canonical = canonicalJson(value);",
      'process.stdout.write(canonical + "\\n" + sha256(canonical));',
    ].join("\n"));

    expect(english.canonical).toBe(swedish.canonical);
    expect(english.hash).toBe(swedish.hash);
  });

  it("creates isolated roots and executes commands without a shell", async () => {
    const first = createFixtureRoot("p1");
    const second = createFixtureRoot("p1");
    expect(first).not.toBe(second);
    const result = await runCommand(process.execPath, ["-e", "process.stdout.write('ok')"], { cwd: first });
    expect(result).toMatchObject({ exitCode: 0, stdout: "ok", stderr: "" });
  });

  it("terminates owned descendants before resolving a timed-out command", async () => {
    await Promise.all(
      Array.from({ length: 8 }, async () => {
        const root = createFixtureRoot("timeout");
        const pidFile = `${root}/descendant.pid`;
        const marker = `${root}/descendant.marker`;
        const childScript = [
          "const { writeFileSync } = require('node:fs');",
          "writeFileSync(process.argv[1], String(process.pid));",
          "setTimeout(() => writeFileSync(process.argv[2], 'late'), 750);",
          "setInterval(() => {}, 1_000);",
        ].join("");
        const parentScript = [
          "const { spawn } = require('node:child_process');",
          "spawn(process.execPath, ['-e', process.argv[1], process.argv[2], process.argv[3]], { stdio: 'ignore' });",
          "setInterval(() => {}, 1_000);",
        ].join("");
        const result = await runCommand(process.execPath, ["-e", parentScript, childScript, pidFile, marker], {
          cwd: root,
          timeoutMs: 500,
        });
        expect(result.exitCode).toBe(128);
        expect(existsSync(pidFile)).toBe(true);
        const pid = Number(readFileSync(pidFile, "utf8"));
        try {
          const stopped = await waitFor(() => {
            try {
              process.kill(pid, 0);
              return false;
            } catch {
              return true;
            }
          }, 900);
          expect(stopped).toBe(true);
          expect(existsSync(marker)).toBe(false);
        } finally {
          try {
            process.kill(pid, "SIGKILL");
          } catch {
            // The assertion above intentionally expects this process to be gone.
          }
        }
      }),
    );
  });

  it("writes and parses evidence atomically", () => {
    const root = createFixtureRoot("evidence");
    const file = `${root}/p1.json`;
    const report = EvidenceReportSchema.parse(validEvidenceInput);
    writeEvidenceReport(file, report);
    expect(existsSync(`${file}.tmp`)).toBe(false);
    expect(readEvidenceReport(file)).toEqual(report);
    expect(readFileSync(file, "utf8")).toContain('"status": "passed"');
    writeFileSync(`${root}/invalid.json`, "{}");
    expect(() => readEvidenceReport(`${root}/invalid.json`)).toThrow();
  });

  it("rejects empty or semantically contradictory evidence", () => {
    expect(EvidenceReportSchema.safeParse({ ...validEvidenceInput, commands: [] }).success).toBe(false);
    expect(EvidenceReportSchema.safeParse({ ...validEvidenceInput, artifacts: [] }).success).toBe(false);
    expect(
      EvidenceReportSchema.safeParse({
        ...validEvidenceInput,
        assertions: [{ name: "example", passed: false, detail: "failed" }],
      }).success,
    ).toBe(false);
    expect(EvidenceReportSchema.safeParse({ ...validEvidenceInput, status: "failed" }).success).toBe(false);
  });

  it("accepts an explicitly expected nonzero fault-injection exit", () => {
    const parsed = EvidenceReportSchema.parse({
      ...validEvidenceInput,
      commands: validEvidenceInput.commands.map((command) => ({ ...command, exitCode: 23, expectedExitCodes: [23] })),
    });
    expect(parsed.commands).toMatchObject([{ exitCode: 23, expectedExitCodes: [23] }]);
  });

  it("collects hashes and real toolchain provenance", async () => {
    const root = process.cwd();
    const paths = [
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
    ];
    const expectedPolicyHash = sha256(
      canonicalJson(paths.map((path) => ({ path, sha256: sha256(readFileSync(`${root}/${path}`)) }))),
    );
    const provenance = await collectEvidenceProvenance(root);
    expect(provenance).toMatchObject({
      policySha256: expectedPolicyHash,
      lockfileSha256: sha256(readFileSync(`${root}/pnpm-lock.yaml`)),
      environment: { platform: process.platform, arch: process.arch },
    });
  });
});

function canonicalizeInLocale(locale: string, script: string): { canonical: string; hash: string } {
  const [canonical = "", hash = ""] = execFileSync(
    process.execPath,
    ["--import", "tsx", "--input-type=module", "--eval", script],
    { cwd: process.cwd(), encoding: "utf8", env: { ...process.env, LANG: locale, LC_ALL: locale } },
  ).split("\n");
  return { canonical, hash };
}

const validEvidenceInput = {
  schemaVersion: 1,
  prototype: "p1",
  runId: "00000000-0000-4000-8000-000000000001",
  commitSha: "a".repeat(40),
  startedAt: "2026-08-06T00:00:00.000Z",
  finishedAt: "2026-08-06T00:00:01.000Z",
  provenance: {
    policySha256: "b".repeat(64),
    lockfileSha256: "c".repeat(64),
    toolchain: {
      node: "v26.5.1",
      pnpm: "11.20.0",
      typescript: "5.9.3",
      biome: "2.5.6",
      dependencyCruiser: "18.1.1",
      vitest: "4.1.10",
    },
    environment: { platform: "darwin", arch: "arm64", osRelease: "25.4.0", git: "2.50.1" },
  },
  commands: [
    {
      command: "pnpm",
      args: ["check"],
      exitCode: 0,
      expectedExitCodes: [0],
      durationMs: 1,
      stdoutSha256: "d".repeat(64),
      stderrSha256: "e".repeat(64),
    },
  ],
  assertions: [{ name: "example", passed: true, detail: "verified" }],
  artifacts: [{ path: "artifacts/stage0/p1/result.json", sha256: "f".repeat(64) }],
  status: "passed",
};

async function waitFor(condition: () => boolean, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  do {
    if (condition()) return true;
    await new Promise<void>((resolve) => setTimeout(resolve, 10));
  } while (Date.now() < deadline);
  return condition();
}
