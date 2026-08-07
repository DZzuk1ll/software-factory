import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { FactoryDocumentSchema } from "@sssf/shared";
import { afterEach, describe, expect, test } from "vitest";
import { FactoryStateStore, StaleFactoryRevisionError } from "../src/index.js";
import { migrate, type MigrationDatabase, type MigrationStatement } from "../src/migrations.js";

const roots: string[] = [];

function databasePath(): string {
  const ownedTmp = join(process.cwd(), "tmp", "product");
  mkdirSync(ownedTmp, { recursive: true });
  const root = mkdtempSync(join(ownedTmp, "factory-state-"));
  roots.push(root);
  return join(root, "runtime.sqlite");
}

const document = FactoryDocumentSchema.parse({
  formatVersion: 1,
  projects: [
    {
      id: "00000000-0000-4000-8000-000000000001",
      name: "Alpha",
      canonicalPath: "/tmp/alpha",
      status: "active",
      createdAt: "2026-08-07T00:00:00.000Z",
      updatedAt: "2026-08-07T00:00:00.000Z",
    },
  ],
  workflows: [],
  tasks: [],
  drafts: [],
});

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { force: true, recursive: true });
});

describe("FactoryStateStore", () => {
  test("acquires the migration lock before reading applied versions", () => {
    const database = new RecordingMigrationDatabase();
    migrate(database);
    expect(database.calls).toEqual(["begin", "prepare-applied", "read-applied"]);
  });

  test("serializes simultaneous migration opens against a fresh database", async () => {
    for (const _attempt of [0, 1, 2] as const) {
      const path = databasePath();
      enableWal(path);
      const [first, second] = await openStoresTogether(path);
      expect(first.code, first.stderr).toBe(0);
      expect(second.code, second.stderr).toBe(0);
    }
  });

  test("persists a decoded project across restart and rejects stale revisions", () => {
    const path = databasePath();
    const first = new FactoryStateStore(path);
    expect(first.update(() => document)).toEqual({ revision: 1, document });
    first.close();

    const reopened = new FactoryStateStore(path);
    expect(reopened.load()).toEqual({ revision: 1, document });
    expect(() => reopened.replace(0, FactoryDocumentSchema.parse({ ...document, projects: [] }))).toThrow(
      StaleFactoryRevisionError,
    );
    expect(reopened.load()).toEqual({ revision: 1, document });
    reopened.close();
  });
});

class RecordingMigrationDatabase implements MigrationDatabase {
  readonly #calls: MigrationCall[] = [];

  public get calls(): readonly MigrationCall[] {
    return this.#calls;
  }

  public exec(sql: string): void {
    if (sql === "BEGIN IMMEDIATE") this.#calls.push("begin");
  }

  public prepare(sql: string): MigrationStatement {
    if (sql === "SELECT version FROM schema_migrations ORDER BY version") {
      this.#calls.push("prepare-applied");
      return {
        all: () => {
          this.#calls.push("read-applied");
          return [];
        },
        run: () => undefined,
      };
    }
    return { all: () => [], run: () => undefined };
  }
}

type MigrationCall = "begin" | "prepare-applied" | "read-applied";

function enableWal(path: string): void {
  const database = new DatabaseSync(path);
  database.exec("PRAGMA journal_mode = WAL;");
  database.close();
}

interface ChildOpenResult {
  readonly code: number | null;
  readonly stderr: string;
}

interface StoreOpenChild {
  readonly child: ChildProcess;
  readonly ready: Promise<void>;
  readonly result: Promise<ChildOpenResult>;
}

async function openStoresTogether(path: string): Promise<readonly [ChildOpenResult, ChildOpenResult]> {
  const first = spawnStoreOpenChild(path);
  const second = spawnStoreOpenChild(path);
  await Promise.all([first.ready, second.ready]);
  for (const child of [first.child, second.child]) {
    const stdin = child.stdin;
    if (stdin === null) throw new Error("Factory-state child must accept stdin.");
    stdin.end("start");
  }
  return await Promise.all([first.result, second.result]);
}

function spawnStoreOpenChild(path: string): StoreOpenChild {
  const script = `
    import { FactoryStateStore } from ${JSON.stringify(new URL("../src/index.ts", import.meta.url).href)};
    const databasePath = process.env.SSSF_FACTORY_DB;
    if (databasePath === undefined) throw new Error("SSSF_FACTORY_DB is required.");
    process.stdout.write("ready\\n");
    await new Promise((resolve) => process.stdin.once("data", resolve));
    const store = new FactoryStateStore(databasePath);
    store.close();
  `;
  const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "--eval", script], {
    cwd: process.cwd(),
    env: { ...process.env, SSSF_FACTORY_DB: path },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const stdout = child.stdout;
  const stderr = child.stderr;
  if (stdout === null || stderr === null) throw new Error("Factory-state child must expose standard streams.");
  stdout.setEncoding("utf8");
  stderr.setEncoding("utf8");
  let resolveReady: () => void;
  let rejectReady: (error: Error) => void;
  const ready = new Promise<void>((resolve, reject) => {
    resolveReady = resolve;
    rejectReady = reject;
  });
  let isReady = false;
  stdout.on("data", (chunk: string) => {
    if (chunk.includes("ready\n")) {
      isReady = true;
      resolveReady();
    }
  });
  const result = new Promise<ChildOpenResult>((resolve, reject) => {
    let output = "";
    stderr.on("data", (chunk: string) => {
      output += chunk;
    });
    child.once("error", (error) => {
      rejectReady(error);
      reject(error);
    });
    child.once("close", (code) => {
      if (!isReady) rejectReady(new Error(`Factory-state child exited before readiness (${code}).`));
      resolve({ code, stderr: output });
    });
  });
  return { child, ready, result };
}
