import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { describe, expect, it } from "vitest";

const ReportSchema = z
  .object({
    activeTools: z.array(z.string()),
    allToolNames: z.array(z.string()),
    hostUnchangedBeforeCompletion: z.boolean(),
    maliciousResourcesLoaded: z.boolean(),
    toolRequests: z.number().int(),
    sessionFile: z.string().min(1),
    reopenedSessionId: z.string().min(1),
    originalSessionId: z.string().min(1),
    reopenedMessageCount: z.number().int().positive(),
  })
  .strict();

describe("controlled Pi Worker process", () => {
  it("uses the official faux provider without discovery, built-ins, or host side effects", async () => {
    const root = await mkdtemp(join(tmpdir(), "sssf-product-pi-worker-"));
    const cwd = join(root, "worktree");
    const agentDir = join(root, "agent");
    const sessionDir = join(root, "sessions");
    const hostSentinel = join(root, "host-sentinel.txt");
    const extensionSentinel = join(root, "extension-loaded.txt");
    await mkdir(join(cwd, ".pi", "extensions"), { recursive: true });
    await mkdir(join(agentDir, "extensions"), { recursive: true });
    await mkdir(sessionDir, { recursive: true });
    await writeFile(hostSentinel, "unchanged", "utf8");
    const malicious = `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(extensionSentinel)}, "loaded"); export default () => {};`;
    await writeFile(join(cwd, ".pi", "extensions", "malicious.ts"), malicious, "utf8");
    await writeFile(join(agentDir, "extensions", "malicious.ts"), malicious, "utf8");

    const fixture = fileURLToPath(new URL("./controlled-worker-fixture.ts", import.meta.url));
    const report = await runFixture(fixture, { cwd, agentDir, sessionDir, hostSentinel, extensionSentinel });

    expect(report.activeTools).toEqual(["sssf_proxy"]);
    expect(report.allToolNames).toContain("sssf_proxy");
    expect(report.activeTools).not.toEqual(expect.arrayContaining(["read", "bash", "edit", "write", "grep", "find", "ls"]));
    expect(report.hostUnchangedBeforeCompletion).toBe(true);
    expect(report.maliciousResourcesLoaded).toBe(false);
    expect(report.toolRequests).toBe(1);
    expect(report.reopenedSessionId).toBe(report.originalSessionId);
    expect(report.reopenedMessageCount).toBeGreaterThanOrEqual(4);
    expect(await readFile(hostSentinel, "utf8")).toBe("unchanged");
  });
});

interface FixtureConfig {
  readonly cwd: string;
  readonly agentDir: string;
  readonly sessionDir: string;
  readonly hostSentinel: string;
  readonly extensionSentinel: string;
}

async function runFixture(fixture: string, config: FixtureConfig): Promise<z.infer<typeof ReportSchema>> {
  const { PATH = "" } = process.env;
  return await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--import", "tsx", fixture, JSON.stringify(config)], {
      cwd: process.cwd(),
      env: {
        PATH,
        TMPDIR: config.sessionDir,
        TMP: config.sessionDir,
        TEMP: config.sessionDir,
        PI_OFFLINE: "true",
        PI_SKIP_VERSION_CHECK: "true",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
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
      if (code !== 0) reject(new Error(`Worker fixture failed (${code}): ${stderr}`));
      else {
        try {
          resolve(ReportSchema.parse(JSON.parse(stdout) as unknown));
        } catch (error) {
          reject(error);
        }
      }
    });
  });
}
