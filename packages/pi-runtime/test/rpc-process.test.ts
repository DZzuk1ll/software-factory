import { chmod, mkdtemp, mkdir, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { describe, expect, it } from "vitest";
import { PiProductSession, PiRpcProcess, type PiSessionEvent } from "../src/index.js";

const LaunchReportSchema = z.array(z.string());
const fixture = fileURLToPath(new URL("./rpc-fixture.ts", import.meta.url));

describe("PiRpcProcess", () => {
  it("launches Pi exactly and correlates out-of-order public RPC responses", async () => {
    const root = await createRoot();
    const cwd = join(root, "worktree");
    const sessionDir = join(root, "sessions");
    await mkdir(cwd);
    await mkdir(sessionDir);
    await chmod(fixture, 0o755);
    const rpc = new PiRpcProcess({
      executable: fixture,
      cwd,
      sessionDir,
      sessionId: "session-model",
      name: "Model session",
      model: "openai/gpt-test",
      thinking: "high",
      tools: ["read", "grep"],
    });
    const events: PiSessionEvent[] = [];
    const unsubscribe = rpc.onEvent((event) => events.push(event));

    await rpc.start();
    const capabilities = await rpc.discoverCapabilities();
    expect(await launchReport(cwd)).toEqual([
      "--mode",
      "rpc",
      "--session-id",
      "session-model",
      "--session-dir",
      sessionDir,
      "--name",
      "Model session",
      "--thinking",
      "high",
      "--approve",
      "--model",
      "openai/gpt-test",
      "--tools",
      "read,grep",
    ]);
    expect(capabilities.commands).toEqual([
      {
        name: "skill:planner",
        description: "Plan the work",
        source: "skill",
        location: "user",
        path: "/fixture/skills/planner/SKILL.md",
      },
    ]);
    expect(capabilities.models.map(({ provider, id }) => `${provider}/${id}`)).toEqual([
      "fixture/model-one",
      "fixture/model-two",
    ]);
    expect(capabilities.thinkingLevels).toEqual(["off", "low", "high"]);
    expect(capabilities.currentModel).toBeNull();
    expect(capabilities.sessionFile).toBeNull();
    expect(capabilities.thinking).toBe("high");

    const settled = rpc.waitForSettled(1_000);
    await rpc.prompt("hello");
    await settled;
    await rpc.steer("change direction");
    await rpc.abort();
    expect(events.map((event) => event.type)).toEqual(["agent_start", "message_end", "agent_settled"]);
    const messageEnd = events.find((event) => event.type === "message_end");
    expect(JSON.stringify(messageEnd)).toContain("answer for: hello");
    expect(await rpc.getMessages()).toEqual([
      expect.objectContaining({ role: "user", content: "hello" }),
      expect.objectContaining({ role: "assistant" }),
      expect.objectContaining({ role: "user", content: "change direction" }),
    ]);
    expect(await rpc.getLastAssistantText()).toContain("answer for:");
    unsubscribe();
    await rpc.stop();
    await expect(rpc.prompt("after stop")).rejects.toThrow("not running");
  });

  it("inherits the configured model and prefixes only the first product prompt", async () => {
    const root = await createRoot();
    const cwd = join(root, "worktree");
    const sessionDir = join(root, "sessions");
    await mkdir(cwd);
    await mkdir(sessionDir);
    await chmod(fixture, 0o755);
    const rpc = new PiRpcProcess({
      executable: fixture,
      cwd,
      sessionDir,
      sessionId: "session-inherit",
      name: "Inherited session",
      model: "inherit",
      thinking: "medium",
    });
    const product = new PiProductSession(rpc, "/skill:planner");

    await rpc.start();
    await product.run("make a plan");
    await product.continue("add tests");
    await product.pause();
    expect(await product.messages()).toEqual([
      expect.objectContaining({ content: "/skill:planner\n\nmake a plan" }),
      expect.objectContaining({ role: "assistant" }),
      expect.objectContaining({ content: "add tests" }),
    ]);
    expect(await launchReport(cwd)).toEqual([
      "--mode",
      "rpc",
      "--session-id",
      "session-inherit",
      "--session-dir",
      sessionDir,
      "--name",
      "Inherited session",
      "--thinking",
      "medium",
      "--approve",
    ]);
    await rpc.stop();
  });

  it("rejects pending requests when Pi exits", async () => {
    const root = await createRoot();
    const cwd = join(root, "worktree");
    const sessionDir = join(root, "sessions");
    await mkdir(cwd);
    await mkdir(sessionDir);
    await chmod(fixture, 0o755);
    const rpc = new PiRpcProcess({
      executable: fixture,
      cwd,
      sessionDir,
      sessionId: "session-exit",
      name: "Exit session",
      model: "inherit",
      thinking: "off",
    });

    await rpc.start();
    await expect(rpc.prompt("__exit_before_response__")).rejects.toThrow("exited (code 7");
    await rpc.stop();
  });

  it("rejects a missing Pi executable and stops without hanging", async () => {
    const root = await createRoot();
    const cwd = join(root, "worktree");
    const sessionDir = join(root, "sessions");
    await mkdir(cwd);
    await mkdir(sessionDir);
    const rpc = new PiRpcProcess({
      executable: join(root, "missing-pi"),
      cwd,
      sessionDir,
      sessionId: "session-missing",
      name: "Missing session",
      model: "inherit",
      thinking: "off",
    });

    await expect(rpc.start()).rejects.toMatchObject({ code: "ENOENT" });
    await expect(Promise.race([rpc.stop().then(() => "stopped"), delay(500, "timed-out")])).resolves.toBe("stopped");
  });

  it("accepts CRLF records and rejects command mismatches", async () => {
    const root = await createRoot();
    const cwd = join(root, "worktree");
    const sessionDir = join(root, "sessions");
    await mkdir(cwd);
    await mkdir(sessionDir);
    await chmod(fixture, 0o755);
    const rpc = new PiRpcProcess({
      executable: fixture,
      cwd,
      sessionDir,
      sessionId: "session-records",
      name: "Record session",
      model: "inherit",
      thinking: "off",
    });

    await rpc.start();
    await rpc.prompt("__cr_response__");
    await expect(rpc.prompt("__command_mismatch__")).rejects.toThrow("expected prompt, got steer");
    await rpc.stop();
  });

  it("rejects malformed child records", async () => {
    const root = await createRoot();
    const cwd = join(root, "worktree");
    const sessionDir = join(root, "sessions");
    await mkdir(cwd);
    await mkdir(sessionDir);
    await chmod(fixture, 0o755);
    const rpc = new PiRpcProcess({
      executable: fixture,
      cwd,
      sessionDir,
      sessionId: "session-malformed",
      name: "Malformed session",
      model: "inherit",
      thinking: "off",
    });

    await rpc.start();
    await expect(rpc.prompt("__malformed_record__")).rejects.toThrow();
    await rpc.stop();
  });
});

async function createRoot(): Promise<string> {
  return await mkdtemp(join(tmpdir(), "sssf-product-pi-rpc-"));
}

async function launchReport(cwd: string): Promise<readonly string[]> {
  return LaunchReportSchema.parse(JSON.parse(await readFile(join(cwd, "rpc-launch.json"), "utf8")) as unknown);
}

async function delay(milliseconds: number, value: string): Promise<string> {
  return await new Promise((resolve) => setTimeout(resolve, milliseconds, value));
}
