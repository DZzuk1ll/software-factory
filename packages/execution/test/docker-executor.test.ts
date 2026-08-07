import { mkdtemp, mkdir, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { DockerStrictExecutor, type DockerCommandRunner } from "../src/index.js";

describe("DockerStrictExecutor", () => {
  it("fails closed before execution when image qualification fails", async () => {
    const fixture = await fixturePaths();
    const calls: string[][] = [];
    const runner: DockerCommandRunner = async (_command, args) => {
      calls.push([...args]);
      return { exitCode: 1, stdout: "", stderr: "missing", timedOut: false };
    };
    const executor = new DockerStrictExecutor({ ...fixture, ...dockerConfig, runner });
    await expect(executor.execute({ runId: "fail-closed", command: ["node", "--version"], timeoutMs: 1000 })).rejects.toThrow("image qualification");
    expect(calls).toHaveLength(1);
    expect(calls[0]?.slice(0, 2)).toEqual(["image", "inspect"]);
  });

  it("uses the strict boundary and always removes its owned container", async () => {
    const fixture = await fixturePaths();
    const calls: string[][] = [];
    const runner: DockerCommandRunner = async (_command, args) => {
      calls.push([...args]);
      if (args[0] === "image") return { exitCode: 0, stdout: `${dockerConfig.imageDigest}\n`, stderr: "", timedOut: false };
      if (args[0] === "run") return { exitCode: 0, stdout: "ok", stderr: "", timedOut: false };
      if (args[0] === "inspect") {
        return {
          exitCode: 0,
          stdout: JSON.stringify([{ HostConfig: { NetworkMode: "none", ReadonlyRootfs: true, Privileged: false } }]),
          stderr: "",
          timedOut: false,
        };
      }
      return { exitCode: 0, stdout: "", stderr: "", timedOut: false };
    };
    const executor = new DockerStrictExecutor({ ...fixture, ...dockerConfig, runner });
    expect(await executor.execute({ runId: "strict-run", command: ["node", "--version"], timeoutMs: 1000 })).toMatchObject({ stdout: "ok" });
    const run = calls.find((args) => args[0] === "run") ?? [];
    expect(run).toEqual(expect.arrayContaining(["--pull", "never", "--network", "none", "--read-only", "--cap-drop", "ALL", "--security-opt", "no-new-privileges:true"]));
    expect(run).toEqual(expect.arrayContaining(["--entrypoint", "node", dockerConfig.imageDigest, "--version"]));
    const { SSSF_TEST_SECRET = "never-present-secret" } = process.env;
    expect(run.join(" ")).not.toContain(SSSF_TEST_SECRET);
    expect(calls.at(-1)?.slice(0, 2)).toEqual(["rm", "-f"]);
  });
});

const dockerConfig = {
  dockerExecutable: "/opt/homebrew/bin/docker",
  dockerHost: "unix:///tmp/sssf-product-pi-docker.sock",
  imageDigest: `sha256:${"a".repeat(64)}`,
} as const;

async function fixturePaths(): Promise<{ worktree: string; artifacts: string; tempRoot: string }> {
  const root = await mkdtemp(join(tmpdir(), "sssf-product-pi-docker-"));
  const worktree = join(root, "worktree");
  const artifacts = join(root, "artifacts");
  const tempRoot = join(root, "tmp");
  await Promise.all([mkdir(worktree), mkdir(artifacts), mkdir(tempRoot)]);
  return { worktree: await realpath(worktree), artifacts: await realpath(artifacts), tempRoot: await realpath(tempRoot) };
}
