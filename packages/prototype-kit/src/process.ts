import { spawn } from "node:child_process";
import { performance } from "node:perf_hooks";

export interface CommandOptions {
  readonly cwd: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly timeoutMs?: number;
}

export interface CommandResult {
  readonly command: string;
  readonly args: readonly string[];
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly durationMs: number;
}

function processGroupExists(pid: number): boolean {
  try {
    process.kill(-pid, 0);
    return true;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ESRCH") return false;
    if (error instanceof Error && "code" in error && error.code === "EPERM") return true;
    throw error;
  }
}

async function waitForProcessGroupExit(pid: number): Promise<void> {
  const deadline = Date.now() + 1_000;
  do {
    if (!processGroupExists(pid)) return;
    await new Promise<void>((resolve) => setTimeout(resolve, 10));
  } while (Date.now() < deadline);
  throw new Error(`Timed out waiting for process group ${pid} to exit.`);
}

export async function runCommand(
  command: string,
  args: readonly string[],
  options: CommandOptions,
): Promise<CommandResult> {
  const started = performance.now();
  return await new Promise((resolve, reject) => {
    const child = spawn(command, [...args], {
      cwd: options.cwd,
      env: { ...process.env, ...options.env },
      detached: true,
      shell: false,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let processGroupPid: number | undefined;
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      stderr += chunk;
    });
    const timeout = setTimeout(() => {
      timedOut = true;
      if (child.pid === undefined) {
        child.kill("SIGKILL");
        return;
      }
      processGroupPid = child.pid;
      try {
        process.kill(-processGroupPid, "SIGKILL");
      } catch (error) {
        if (!processGroupExists(processGroupPid)) return;
        clearTimeout(timeout);
        reject(error);
      }
    }, options.timeoutMs ?? 30_000);
    child.once("error", (error) => {
      clearTimeout(timeout);
      reject(error);
    });
    child.once("close", (code, signal) => {
      clearTimeout(timeout);
      void (async () => {
        if (timedOut && processGroupPid !== undefined) await waitForProcessGroupExit(processGroupPid);
        resolve({
          command,
          args,
          exitCode: code ?? (signal === null ? 1 : 128),
          stdout,
          stderr,
          durationMs: Math.round(performance.now() - started),
        });
      })().catch(reject);
    });
  });
}
