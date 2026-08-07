import type { OperationStore } from "./operation-store.js";
import type { ReceiptStatus } from "./receipt-store.js";
import type { ExecuteRequest } from "./supervisor.js";
import type { Operation, PrepareOperation } from "./schema.js";

export interface SupervisorClient {
  registerGeneration(generation: number): Promise<void>;
  execute(request: ExecuteRequest): Promise<ReceiptStatus>;
  status(operationId: string): Promise<ReceiptStatus>;
}

export interface EffectReconciler {
  query(idempotencyKey: string): Promise<Readonly<Record<string, unknown>> | "not_found" | "not_queryable">;
}

export class Daemon {
  readonly #generation: number;

  public constructor(
    private readonly store: OperationStore,
    private readonly supervisor: SupervisorClient,
    private readonly reconciler: EffectReconciler,
  ) {
    this.#generation = store.nextGeneration();
  }

  public async start(): Promise<void> {
    await this.supervisor.registerGeneration(this.#generation);
  }

  public async execute(input: PrepareOperation): Promise<Operation> {
    const operation = this.store.prepare(input);
    if (operation.state !== "prepared") return operation;
    this.store.markDispatched(operation.operationId, this.#generation);
    const status = await this.supervisor.execute({
      operationId: operation.operationId,
      idempotencyKey: operation.idempotencyKey,
      generation: this.#generation,
      payload: operation.payload,
    });
    return this.#applyStatus(operation, status);
  }

  public async recover(): Promise<readonly Operation[]> {
    const recovered: Operation[] = [];
    for (const operation of this.store.listRecoverable()) {
      if (operation.state === "prepared") {
        recovered.push(await this.execute(operation));
        continue;
      }
      const status = await this.supervisor.status(operation.operationId);
      if (status.state === "completed") {
        recovered.push(this.store.markSucceeded(operation.operationId, status.result));
        continue;
      }
      if (status.state === "executing") {
        recovered.push(this.store.get(operation.operationId));
        continue;
      }
      const reconciliation = await this.reconciler.query(operation.idempotencyKey);
      if (reconciliation === "not_queryable") {
        recovered.push(this.store.markUnknown(operation.operationId, "effect cannot be reconciled"));
      } else if (reconciliation === "not_found") {
        recovered.push(this.store.markUnknown(operation.operationId, "dispatch outcome is not provably absent"));
      } else {
        recovered.push(this.store.markSucceeded(operation.operationId, reconciliation));
      }
    }
    return recovered;
  }

  #applyStatus(operation: Operation, status: ReceiptStatus): Operation {
    if (status.state === "completed") return this.store.markSucceeded(operation.operationId, status.result);
    return this.store.get(operation.operationId);
  }
}
