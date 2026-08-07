import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";

const GenerationSchema = z.object({ generation: z.number().int().nonnegative() });
const AcceptedRecordSchema = z.object({
  operationId: z.uuid(),
  generation: z.number().int().nonnegative(),
});
const ReceiptRecordSchema = AcceptedRecordSchema.extend({ result: z.record(z.string(), z.unknown()) });

export type AcceptedRecord = z.infer<typeof AcceptedRecordSchema>;
export type ReceiptRecord = z.infer<typeof ReceiptRecordSchema>;
export type ReceiptStatus =
  | { readonly state: "not_seen" }
  | { readonly state: "accepted"; readonly generation: number }
  | { readonly state: "executing"; readonly generation: number }
  | { readonly state: "completed"; readonly generation: number; readonly result: Readonly<Record<string, unknown>> };

function readJson(path: string): unknown {
  return JSON.parse(readFileSync(path, "utf8")) as unknown;
}

function writeAtomically(path: string, value: unknown): void {
  const temporaryPath = `${path}.tmp`;
  writeFileSync(temporaryPath, JSON.stringify(value));
  renameSync(temporaryPath, path);
}

export class ReceiptStore {
  public constructor(private readonly root: string) {
    mkdirSync(root, { recursive: true });
  }

  public registerGeneration(generation: number): number {
    const value = GenerationSchema.shape.generation.parse(generation);
    const current = this.currentGeneration();
    if (value > current) writeAtomically(this.#generationPath(), { generation: value });
    return Math.max(value, current);
  }

  public currentGeneration(): number {
    const path = this.#generationPath();
    return existsSync(path) ? GenerationSchema.parse(readJson(path)).generation : 0;
  }

  public accept(operationId: string, generation: number): "accepted" | "existing" {
    const accepted = AcceptedRecordSchema.parse({ operationId, generation });
    if (accepted.generation < this.currentGeneration()) throw new Error("stale generation");
    mkdirSync(this.#operationDirectory(accepted.operationId), { recursive: true });
    try {
      writeFileSync(this.#acceptedPath(accepted.operationId), JSON.stringify(accepted), { flag: "wx" });
      return "accepted";
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "EEXIST") return "existing";
      throw error;
    }
  }

  public writeReceipt(operationId: string, generation: number, result: Readonly<Record<string, unknown>>): void {
    const receipt = ReceiptRecordSchema.parse({ operationId, generation, result });
    mkdirSync(this.#operationDirectory(receipt.operationId), { recursive: true });
    writeAtomically(this.#receiptPath(receipt.operationId), receipt);
  }

  public readStatus(operationId: string): ReceiptStatus {
    const validOperationId = AcceptedRecordSchema.shape.operationId.parse(operationId);
    const acceptedPath = this.#acceptedPath(validOperationId);
    if (!existsSync(acceptedPath)) return { state: "not_seen" };
    const accepted = AcceptedRecordSchema.parse(readJson(acceptedPath));
    const receiptPath = this.#receiptPath(validOperationId);
    if (!existsSync(receiptPath)) return { state: "accepted", generation: accepted.generation };
    const receipt = ReceiptRecordSchema.parse(readJson(receiptPath));
    return { state: "completed", generation: receipt.generation, result: receipt.result };
  }

  #generationPath(): string {
    return join(this.root, "generation.json");
  }

  #operationDirectory(operationId: string): string {
    return join(this.root, operationId);
  }

  #acceptedPath(operationId: string): string {
    return join(this.#operationDirectory(operationId), "accepted.json");
  }

  #receiptPath(operationId: string): string {
    return join(this.#operationDirectory(operationId), "receipt.json");
  }
}
