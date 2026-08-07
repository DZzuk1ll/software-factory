import { randomUUID } from "node:crypto";
import type { EffectReceipt } from "../../../packages/domain/src/index.js";
import type { PersistenceStore } from "../../../packages/persistence/src/index.js";

const DAEMON_RESOURCE_ID = "00000000-0000-4000-8000-000000000001";
const LEASE_TTL_MS = 86_400_000;

export type DispatcherObservation =
  | { readonly state: "executing" }
  | { readonly state: "not_seen" }
  | { readonly state: "receipt"; readonly receipt: EffectReceipt };

export interface OperationDispatcher {
  inspect(operationId: string): Promise<DispatcherObservation>;
  dispatch?(operationId: string): Promise<void>;
}

export interface StartupRecoveryReport {
  readonly generation: number;
  readonly prepared: number;
  readonly dispatched: number;
  readonly executing: number;
  readonly receipts: number;
  readonly outcomeUnknown: number;
}

export class RuntimeDaemon {
  readonly #ownerId = randomUUID();

  public constructor(
    private readonly store: PersistenceStore,
    private readonly dispatcher: OperationDispatcher,
  ) {}

  public async start(now: string): Promise<StartupRecoveryReport> {
    const lease = this.store.acquireDaemonLease({
      resourceId: DAEMON_RESOURCE_ID,
      ownerId: this.#ownerId,
      now,
      ttlMs: LEASE_TTL_MS,
    });
    let prepared = 0;
    let dispatched = 0;
    let executing = 0;
    let receipts = 0;
    let outcomeUnknown = 0;

    for (const existing of this.store.listRecoverableOperations()) {
      const operation = this.store.adoptOperation(existing.id, lease, now);
      if (operation.status === "prepared") {
        prepared += 1;
        continue;
      }
      dispatched += 1;
      const observation = await this.dispatcher.inspect(operation.id);
      if (observation.state === "executing") {
        executing += 1;
        continue;
      }
      if (observation.state === "receipt") {
        this.store.recordReceipt(observation.receipt);
        receipts += 1;
        continue;
      }
      this.store.markOperationOutcomeUnknown(operation.id, lease.fencingToken, now, {
        reason: "No durable receipt exists for the dispatched operation.",
      });
      outcomeUnknown += 1;
    }

    return { generation: lease.fencingToken, prepared, dispatched, executing, receipts, outcomeUnknown };
  }
}
