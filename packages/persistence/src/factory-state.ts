import { DatabaseSync } from "node:sqlite";
import { FactoryDocumentSchema, type FactoryDocument } from "@sssf/shared";
import { z } from "zod";
import { parseJsonSafe, stringifyJsonSafe } from "./json.js";
import { migrate } from "./migrations.js";

const FactoryStateRowSchema = z
  .object({ revision: z.number().int().nonnegative(), document_json: z.string() })
  .strict();

export interface FactoryStateRecord {
  readonly revision: number;
  readonly document: FactoryDocument;
}

export class StaleFactoryRevisionError extends Error {
  public constructor(expectedRevision: number) {
    super(`Factory document is not at expected revision ${expectedRevision}.`);
    this.name = "StaleFactoryRevisionError";
  }
}

export class FactoryStateStore {
  readonly #database: DatabaseSync;

  public constructor(path: string, busyTimeoutMs = 5_000) {
    const timeout = z.number().int().positive().parse(busyTimeoutMs);
    this.#database = new DatabaseSync(path, { enableForeignKeyConstraints: true, timeout });
    this.#database.exec(`PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA synchronous = FULL; PRAGMA busy_timeout = ${timeout};`);
    migrate(this.#database);
  }

  public close(): void {
    this.#database.close();
  }

  public load(): FactoryStateRecord {
    return this.#read() ?? { revision: 0, document: emptyFactoryDocument() };
  }

  public replace(expectedRevision: number, next: unknown): FactoryStateRecord {
    return this.#transaction(() => {
      const current = this.load();
      if (current.revision !== expectedRevision) throw new StaleFactoryRevisionError(expectedRevision);
      return this.#write(current.revision + 1, next);
    });
  }

  public update(mutator: (current: FactoryDocument) => FactoryDocument): FactoryStateRecord {
    return this.#transaction(() => {
      const current = this.load();
      return this.#write(current.revision + 1, mutator(current.document));
    });
  }

  #read(): FactoryStateRecord | undefined {
    const row = this.#database.prepare("SELECT revision, document_json FROM factory_state WHERE id = 1").get();
    if (row === undefined) return undefined;
    const value = FactoryStateRowSchema.parse(row);
    return { revision: value.revision, document: FactoryDocumentSchema.parse(parseJsonSafe(value.document_json)) };
  }

  #write(revision: number, next: unknown): FactoryStateRecord {
    const document = FactoryDocumentSchema.parse(next);
    this.#database
      .prepare(
        `INSERT INTO factory_state(id, revision, document_json, updated_at) VALUES (1, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET revision = excluded.revision, document_json = excluded.document_json, updated_at = excluded.updated_at`,
      )
      .run(revision, stringifyJsonSafe(document), new Date().toISOString());
    return { revision, document };
  }

  #transaction<T>(callback: () => T): T {
    this.#database.exec("BEGIN IMMEDIATE");
    try {
      const result = callback();
      this.#database.exec("COMMIT");
      return result;
    } catch (error) {
      this.#database.exec("ROLLBACK");
      throw error;
    }
  }
}

function emptyFactoryDocument(): FactoryDocument {
  return FactoryDocumentSchema.parse({ formatVersion: 1, projects: [], workflows: [], tasks: [], drafts: [] });
}
