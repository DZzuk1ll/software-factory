import { DatabaseSync } from "node:sqlite";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { z } from "zod";

const ResultSchema = z.record(z.string(), z.unknown());
const DatabaseRowSchema = z.record(z.string(), z.unknown());

function databaseResult(row: unknown): Readonly<Record<string, unknown>> {
  const value = DatabaseRowSchema.parse(row)["result_json"];
  if (typeof value !== "string") throw new Error("database result JSON must be a string");
  return ResultSchema.parse(JSON.parse(value) as unknown);
}

async function requestBody(request: IncomingMessage): Promise<Readonly<Record<string, unknown>>> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) {
    if (!Buffer.isBuffer(chunk)) throw new Error("effect request body must be bytes");
    chunks.push(chunk);
  }
  return ResultSchema.parse(JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown);
}

function writeJson(response: ServerResponse, status: number, value: Readonly<Record<string, unknown>>): void {
  response.writeHead(status, { "content-type": "application/json" });
  response.end(JSON.stringify(value));
}

export class EffectService {
  readonly #db: DatabaseSync;
  #server: Server | undefined;

  public constructor(databasePath: string, private readonly queryable: boolean) {
    this.#db = new DatabaseSync(databasePath);
    this.#db.exec(`
      CREATE TABLE IF NOT EXISTS effects (
        idempotency_key TEXT PRIMARY KEY,
        count INTEGER NOT NULL,
        result_json TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS effect_attempts (
        sequence INTEGER PRIMARY KEY AUTOINCREMENT,
        idempotency_key TEXT NOT NULL
      );
    `);
  }

  public async listen(): Promise<URL> {
    if (this.#server !== undefined) throw new Error("effect service is already listening");
    this.#server = createServer((request, response) => {
      void this.#handle(request, response);
    });
    await new Promise<void>((resolve, reject) => {
      this.#server?.once("error", reject);
      this.#server?.listen(0, "127.0.0.1", resolve);
    });
    const address = this.#server.address();
    if (address === null || typeof address === "string") throw new Error("effect service has no TCP address");
    const { port } = address;
    return new URL(`http://127.0.0.1:${port}/`);
  }

  public async close(): Promise<void> {
    if (this.#server !== undefined) {
      const server = this.#server;
      this.#server = undefined;
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error === undefined ? resolve() : reject(error)));
      });
    }
    this.#db.close();
  }

  public count(idempotencyKey: string): number {
    const row = this.#db.prepare("SELECT count FROM effects WHERE idempotency_key = ?").get(idempotencyKey);
    if (row === undefined) return 0;
    return z.coerce.number().int().nonnegative().parse(DatabaseRowSchema.parse(row)["count"]);
  }

  async #handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    try {
      const url = new URL(request.url ?? "/", "http://127.0.0.1");
      const key = url.pathname.startsWith("/effects/") ? decodeURIComponent(url.pathname.slice("/effects/".length)) : "";
      if (key.length === 0) {
        response.writeHead(404).end();
        return;
      }
      if (request.method === "POST") {
        const result = await requestBody(request);
        this.#db.prepare("INSERT INTO effect_attempts(idempotency_key) VALUES (?)").run(key);
        this.#db
          .prepare("INSERT INTO effects(idempotency_key, count, result_json) VALUES (?, 1, ?) ON CONFLICT DO NOTHING")
          .run(key, JSON.stringify(result));
        const row = this.#db.prepare("SELECT result_json FROM effects WHERE idempotency_key = ?").get(key);
        writeJson(response, 200, databaseResult(row));
        return;
      }
      if (request.method === "GET") {
        if (!this.queryable) {
          response.writeHead(405).end();
          return;
        }
        const row = this.#db.prepare("SELECT result_json FROM effects WHERE idempotency_key = ?").get(key);
        if (row === undefined) {
          response.writeHead(404).end();
          return;
        }
        writeJson(response, 200, databaseResult(row));
        return;
      }
      response.writeHead(405).end();
    } catch {
      response.writeHead(500).end();
    }
  }
}
