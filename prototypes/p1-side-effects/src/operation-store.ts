import { DatabaseSync } from "node:sqlite";
import { canonicalJson } from "../../../packages/prototype-kit/src/index.js";
import { z } from "zod";
import {
  OperationEventSchema,
  OperationSchema,
  PrepareOperationSchema,
  type Operation,
  type OperationEvent,
  type OperationState,
  type PrepareOperation,
} from "./schema.js";

const DatabaseRowSchema = z.record(z.string(), z.unknown());

function parseDatabaseJson(value: unknown): unknown {
  if (typeof value !== "string") throw new Error("database JSON column must be a string");
  const parsed: unknown = JSON.parse(value);
  return parsed;
}

export class OperationStore {
  readonly #db: DatabaseSync;

  public constructor(path: string) {
    this.#db = new DatabaseSync(path);
    this.#db.exec(`
      PRAGMA journal_mode=WAL;
      CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value INTEGER NOT NULL);
      INSERT OR IGNORE INTO meta(key, value) VALUES ('generation', 0);
      CREATE TABLE IF NOT EXISTS operations (
        operation_id TEXT PRIMARY KEY,
        idempotency_key TEXT NOT NULL UNIQUE,
        payload_json TEXT NOT NULL,
        contract_id TEXT NOT NULL,
        run_manifest_id TEXT NOT NULL,
        state TEXT NOT NULL,
        generation INTEGER,
        result_json TEXT,
        failure TEXT
      );
      CREATE TABLE IF NOT EXISTS operation_events (
        sequence INTEGER PRIMARY KEY AUTOINCREMENT,
        operation_id TEXT NOT NULL,
        state TEXT NOT NULL,
        detail TEXT NOT NULL
      );
    `);
  }

  public prepare(input: PrepareOperation): Operation {
    const value = PrepareOperationSchema.parse(input);
    const payloadJson = canonicalJson(value.payload);
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      const change = this.#db
        .prepare(`
          INSERT OR IGNORE INTO operations(operation_id, idempotency_key, payload_json, contract_id, run_manifest_id, state)
          VALUES (?, ?, ?, ?, ?, 'prepared')
        `)
        .run(value.operationId, value.idempotencyKey, payloadJson, value.contractId, value.runManifestId);
      if (change.changes === 1) this.#insertEvent(value.operationId, "prepared", "durable intent committed");
      const operation = this.#getByIdempotencyKey(value.idempotencyKey);
      if (
        canonicalJson(operation.payload) !== payloadJson ||
        operation.contractId !== value.contractId ||
        operation.runManifestId !== value.runManifestId
      ) {
        throw new Error(`idempotency key ${value.idempotencyKey} is already associated with another operation intent`);
      }
      this.#db.exec("COMMIT");
      return operation;
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }
  }

  public nextGeneration(): number {
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      this.#db.prepare("UPDATE meta SET value = value + 1 WHERE key = 'generation'").run();
      const row = this.#db.prepare("SELECT value FROM meta WHERE key = 'generation'").get();
      const generation = z.coerce.number().int().positive().parse(DatabaseRowSchema.parse(row)["value"]);
      this.#db.exec("COMMIT");
      return generation;
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }
  }

  public markDispatched(operationId: string, generation: number): Operation {
    const value = z.number().int().nonnegative().parse(generation);
    return this.#transition(operationId, "prepared", "dispatched", value, null, null, "accepted by supervisor");
  }

  public markSucceeded(operationId: string, result: Readonly<Record<string, unknown>>): Operation {
    return this.#transition(operationId, "dispatched", "succeeded", null, result, null, "receipt reconciled");
  }

  public markFailed(operationId: string, failure: string): Operation {
    return this.#transition(operationId, "dispatched", "failed", null, null, failure, failure);
  }

  public markUnknown(operationId: string, reason: string): Operation {
    return this.#transition(operationId, "dispatched", "outcome_unknown", null, null, reason, reason);
  }

  public get(operationId: string): Operation {
    return this.#parseRow(this.#db.prepare("SELECT * FROM operations WHERE operation_id = ?").get(operationId));
  }

  public listRecoverable(): readonly Operation[] {
    return this.#db
      .prepare("SELECT * FROM operations WHERE state IN ('prepared', 'dispatched') ORDER BY operation_id")
      .all()
      .map((row) => this.#parseRow(row));
  }

  public events(operationId: string): readonly OperationEvent[] {
    return this.#db
      .prepare("SELECT sequence, operation_id, state, detail FROM operation_events WHERE operation_id = ? ORDER BY sequence")
      .all(operationId)
      .map((row) => {
        const value = DatabaseRowSchema.parse(row);
        return OperationEventSchema.parse({
          sequence: value["sequence"],
          operationId: value["operation_id"],
          state: value["state"],
          detail: value["detail"],
        });
      });
  }

  #getByIdempotencyKey(key: string): Operation {
    return this.#parseRow(this.#db.prepare("SELECT * FROM operations WHERE idempotency_key = ?").get(key));
  }

  #transition(
    operationId: string,
    from: OperationState,
    to: OperationState,
    generation: number | null,
    result: Readonly<Record<string, unknown>> | null,
    failure: string | null,
    detail: string,
  ): Operation {
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      const change = this.#db
        .prepare(
          "UPDATE operations SET state = ?, generation = COALESCE(?, generation), result_json = ?, failure = ? WHERE operation_id = ? AND state = ?",
        )
        .run(to, generation, result === null ? null : JSON.stringify(result), failure, operationId, from);
      if (change.changes !== 1) throw new Error(`invalid transition ${from} -> ${to} for ${operationId}`);
      this.#insertEvent(operationId, to, detail);
      this.#db.exec("COMMIT");
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }
    return this.get(operationId);
  }

  #insertEvent(operationId: string, state: OperationState, detail: string): void {
    this.#db.prepare("INSERT INTO operation_events(operation_id, state, detail) VALUES (?, ?, ?)").run(operationId, state, detail);
  }

  #parseRow(row: unknown): Operation {
    const value = DatabaseRowSchema.parse(row);
    return OperationSchema.parse({
      operationId: value["operation_id"],
      idempotencyKey: value["idempotency_key"],
      payload: parseDatabaseJson(value["payload_json"]),
      contractId: value["contract_id"],
      runManifestId: value["run_manifest_id"],
      state: value["state"],
      generation: value["generation"],
      result: value["result_json"] === null ? null : parseDatabaseJson(value["result_json"]),
      failure: value["failure"],
    });
  }
}
