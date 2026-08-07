import { existsSync } from "node:fs";
import { basename, resolve } from "node:path";
import { z } from "zod";
import { GitRepository } from "./git.js";
import type { Lease } from "./lease.js";
import type { IntegrationOperation, PreparationIntent } from "./schema.js";
import type { StateStore } from "./state-store.js";

const ZERO_OID = "0000000000000000000000000000000000000000";

const RecoveryInputSchema = z
  .object({
    worktreesRoot: z.string().min(1),
    holderId: z.string().min(1),
    now: z.string().datetime(),
    leaseTtlMs: z.number().int().positive(),
  })
  .strict();

export interface RecoverIntegrationsOptions {
  readonly repository: GitRepository;
  readonly store: StateStore;
  readonly worktreesRoot: string;
  readonly holderId: string;
  readonly now: string;
  readonly leaseTtlMs: number;
}

export type RecoveryResult =
  | {
      readonly operationId: string;
      readonly decision: "already-published" | "safe-to-retry" | "conflict";
      readonly currentOid: string;
      readonly operation: IntegrationOperation;
    }
  | {
      readonly operationId: string;
      readonly decision: "preparation-conflict";
      readonly diagnosticPath: string;
      readonly evidence: string;
    }
  | {
      readonly operationId: string;
      readonly decision: "unknown-repository-state";
      readonly evidence: string;
    }
  | {
      readonly operationId: string;
      readonly decision: "lease-unavailable";
      readonly evidence: string;
    };

class UnknownRepositoryStateError extends Error {}
class SafeRetryPendingError extends Error {}
class LeaseUnavailableError extends Error {}

type FinalDecision = "already-published" | "safe-to-retry" | "conflict";

export async function recoverIntegrations(options: RecoverIntegrationsOptions): Promise<readonly RecoveryResult[]> {
  const input = RecoveryInputSchema.parse({
    worktreesRoot: options.worktreesRoot,
    holderId: options.holderId,
    now: options.now,
    leaseTtlMs: options.leaseTtlMs,
  });
  const results: RecoveryResult[] = [];
  const leases = new Map<string, Lease | null>();

  for (const preparation of options.store.listPreparations()) {
    const surfaced = await reconcilePreparation(preparation, options, input, leases);
    if (surfaced !== undefined) results.push(surfaced);
  }

  for (const operation of options.store.listRecoverable()) {
    let target: string | null;
    try {
      target = await readTarget(operation, options.repository);
    } catch (error: unknown) {
      results.push({
        operationId: operation.operationId,
        decision: "unknown-repository-state",
        evidence: errorMessage(error),
      });
      continue;
    }
    if (target === null) {
      results.push({
        operationId: operation.operationId,
        decision: "unknown-repository-state",
        evidence: `Target ref ${operation.targetRef} is missing.`,
      });
      continue;
    }
    try {
      const reconciled = await reconcile(operation, target, options, input, leases);
      results.push({
        operationId: reconciled.operation.operationId,
        decision: reconciled.decision,
        currentOid: reconciled.currentOid,
        operation: reconciled.operation,
      });
    } catch (error: unknown) {
      if (error instanceof UnknownRepositoryStateError) {
        results.push({
          operationId: operation.operationId,
          decision: "unknown-repository-state",
          evidence: error.message,
        });
        continue;
      }
      if (error instanceof LeaseUnavailableError) {
        results.push({
          operationId: operation.operationId,
          decision: "lease-unavailable",
          evidence: error.message,
        });
        continue;
      }
      throw error;
    }
  }

  for (const operation of options.store.listCompletedIntegrations()) {
    await removeReachableDiagnosticWorktree(operation, options, input, leases);
  }
  return results;
}

async function reconcilePreparation(
  original: PreparationIntent,
  options: RecoverIntegrationsOptions,
  input: z.infer<typeof RecoveryInputSchema>,
  leases: Map<string, Lease | null>,
): Promise<
  Extract<RecoveryResult, { readonly decision: "preparation-conflict" | "unknown-repository-state" | "lease-unavailable" }> | undefined
> {
  const lease = acquireRecoveryLease(original.taskId, original.fencingToken, options, input, leases);
  if (lease === null) {
    return {
      operationId: original.operationId,
      decision: "lease-unavailable",
      evidence: `Recovery lease for ${original.taskId} is held by another worker.`,
    };
  }
  const projection = options.store.findTaskProjection(original.taskId);
  if (projection === undefined) {
    return {
      operationId: original.operationId,
      decision: "unknown-repository-state",
      evidence: `Task projection ${original.taskId} was not found.`,
    };
  }
  if (original.state === "stale" || projection.version !== original.expectedProjectionVersion) {
    return await retainStalePreparation(original, lease.fencingToken, options, input);
  }
  let preparation: PreparationIntent;
  try {
    preparation = options.store.reclaimPreparation({
      operationId: original.operationId,
      taskId: original.taskId,
      fencingToken: lease.fencingToken,
      expectedProjectionVersion: original.expectedProjectionVersion,
      now: input.now,
    });
  } catch (error: unknown) {
    return {
      operationId: original.operationId,
      decision: "unknown-repository-state",
      evidence: errorMessage(error),
    };
  }
  const worktreePath = requirePreparationPath(preparation, input.worktreesRoot);
  const retained = await readRetained(preparation, options.repository);
  if (!existsSync(worktreePath)) {
    if (retained === null) {
      options.store.discardPreparation({
        operationId: preparation.operationId,
        taskId: preparation.taskId,
        fencingToken: preparation.fencingToken,
        expectedProjectionVersion: preparation.expectedProjectionVersion,
        now: input.now,
      });
      return undefined;
    }
    completePreparation(preparation, retained, options, input);
    return undefined;
  }

  const worktree = new GitRepository(worktreePath, options.repository.commands);
  const status = await worktree.worktreeStatus();
  if (status.status.trim().length > 0) {
    return {
      operationId: preparation.operationId,
      decision: "preparation-conflict",
      diagnosticPath: worktreePath,
      evidence: status.status.trim(),
    };
  }
  const head = await worktree.readRef("HEAD");
  if (head.oid === null) {
    return {
      operationId: preparation.operationId,
      decision: "unknown-repository-state",
      evidence: `Preparation worktree ${worktreePath} has no HEAD.`,
    };
  }
  if (retained !== null) {
    if (retained !== head.oid) {
      return {
        operationId: preparation.operationId,
        decision: "unknown-repository-state",
        evidence: `Retained ref ${preparation.retainedRef} does not match ${worktreePath} HEAD.`,
      };
    }
    completePreparation(preparation, retained, options, input);
    return undefined;
  }
  if (head.oid === preparation.expectedOldOid) {
    options.store.assertCurrentPreparation({
      operationId: preparation.operationId,
      taskId: preparation.taskId,
      fencingToken: preparation.fencingToken,
      expectedProjectionVersion: preparation.expectedProjectionVersion,
      now: input.now,
    });
    await options.repository.removeWorktree(worktreePath);
    options.store.discardPreparation({
      operationId: preparation.operationId,
      taskId: preparation.taskId,
      fencingToken: preparation.fencingToken,
      expectedProjectionVersion: preparation.expectedProjectionVersion,
      now: input.now,
    });
    return undefined;
  }
  options.store.assertCurrentPreparation({
    operationId: preparation.operationId,
    taskId: preparation.taskId,
    fencingToken: preparation.fencingToken,
    expectedProjectionVersion: preparation.expectedProjectionVersion,
    now: input.now,
  });
  const retainedNew = await options.repository.updateRefCas(preparation.retainedRef, head.oid, ZERO_OID);
  const durableHead = retainedNew.updated ? head.oid : await readRetained(preparation, options.repository);
  if (durableHead !== head.oid) {
    return {
      operationId: preparation.operationId,
      decision: "unknown-repository-state",
      evidence: `Could not retain reachable prepared commit for ${preparation.operationId}.`,
    };
  }
  completePreparation(preparation, durableHead, options, input);
  return undefined;
}

async function retainStalePreparation(
  original: PreparationIntent,
  fencingToken: number,
  options: RecoverIntegrationsOptions,
  input: z.infer<typeof RecoveryInputSchema>,
): Promise<Extract<RecoveryResult, { readonly decision: "preparation-conflict" | "unknown-repository-state" }>> {
  let preparation: PreparationIntent;
  try {
    preparation = options.store.markPreparationStale({
      operationId: original.operationId,
      taskId: original.taskId,
      fencingToken,
      expectedProjectionVersion: original.expectedProjectionVersion,
      now: input.now,
    });
  } catch (error: unknown) {
    return {
      operationId: original.operationId,
      decision: "unknown-repository-state",
      evidence: errorMessage(error),
    };
  }
  const worktreePath = requirePreparationPath(preparation, input.worktreesRoot);
  const staleEvidence = `Preparation ${preparation.taskId} has a stale projection version.`;
  let retained: string | null;
  try {
    retained = await readRetained(preparation, options.repository);
  } catch (error: unknown) {
    return {
      operationId: preparation.operationId,
      decision: "unknown-repository-state",
      evidence: errorMessage(error),
    };
  }
  if (!existsSync(worktreePath)) {
    return {
      operationId: preparation.operationId,
      decision: "preparation-conflict",
      diagnosticPath: worktreePath,
      evidence: staleEvidence,
    };
  }
  const worktree = new GitRepository(worktreePath, options.repository.commands);
  const status = await worktree.worktreeStatus();
  if (status.status.trim().length > 0) {
    return {
      operationId: preparation.operationId,
      decision: "preparation-conflict",
      diagnosticPath: worktreePath,
      evidence: `${staleEvidence}\n${status.status.trim()}`,
    };
  }
  const head = await worktree.readRef("HEAD");
  if (head.oid === null) {
    return {
      operationId: preparation.operationId,
      decision: "unknown-repository-state",
      evidence: `Preparation worktree ${worktreePath} has no HEAD.`,
    };
  }
  if (retained !== null && retained !== head.oid) {
    return {
      operationId: preparation.operationId,
      decision: "unknown-repository-state",
      evidence: `Retained ref ${preparation.retainedRef} does not match ${worktreePath} HEAD.`,
    };
  }
  if (retained === null && head.oid !== preparation.expectedOldOid) {
    options.store.assertCurrentPreparationLease({
      operationId: preparation.operationId,
      taskId: preparation.taskId,
      fencingToken: preparation.fencingToken,
      expectedProjectionVersion: preparation.expectedProjectionVersion,
      now: input.now,
    });
    const retainedNew = await options.repository.updateRefCas(preparation.retainedRef, head.oid, ZERO_OID);
    retained = retainedNew.updated ? head.oid : await readRetained(preparation, options.repository);
    if (retained !== head.oid) {
      return {
        operationId: preparation.operationId,
        decision: "unknown-repository-state",
        evidence: `Could not retain reachable prepared commit for ${preparation.operationId}.`,
      };
    }
  }
  options.store.assertCurrentPreparationLease({
    operationId: preparation.operationId,
    taskId: preparation.taskId,
    fencingToken: preparation.fencingToken,
    expectedProjectionVersion: preparation.expectedProjectionVersion,
    now: input.now,
  });
  await options.repository.removeWorktree(worktreePath);
  return {
    operationId: preparation.operationId,
    decision: "preparation-conflict",
    diagnosticPath: worktreePath,
    evidence: staleEvidence,
  };
}

function completePreparation(
  preparation: PreparationIntent,
  preparedNewOid: string,
  options: RecoverIntegrationsOptions,
  input: z.infer<typeof RecoveryInputSchema>,
): IntegrationOperation {
  const completionInput = {
    operation: {
      operationId: preparation.operationId,
      taskId: preparation.taskId,
      targetRef: preparation.targetRef,
      expectedOldOid: preparation.expectedOldOid,
      preparedNewOid,
      fencingToken: preparation.fencingToken,
      state: "prepared",
      createdAt: preparation.createdAt,
      completedAt: null,
    },
    expectedProjectionVersion: preparation.expectedProjectionVersion,
    now: input.now,
  };
  return preparation.state === "conflicted"
    ? options.store.completeResolvedPreparation(completionInput)
    : options.store.completePreparation(completionInput);
}

async function reconcile(
  operation: IntegrationOperation,
  currentOid: string,
  options: RecoverIntegrationsOptions,
  input: z.infer<typeof RecoveryInputSchema>,
  leases: Map<string, Lease | null>,
): Promise<{ readonly operation: IntegrationOperation; readonly currentOid: string; readonly decision: FinalDecision }> {
  const projection = options.store.findTaskProjection(operation.taskId);
  if (projection === undefined) throw new Error(`Task projection ${operation.taskId} was not found.`);
  const lease = acquireRecoveryLease(operation.taskId, operation.fencingToken, options, input, leases);
  if (lease === null) {
    throw new LeaseUnavailableError(`Recovery lease for ${operation.taskId} is held by another worker.`);
  }
  const fencingToken = lease.fencingToken;
  if (fencingToken < operation.fencingToken) {
    throw new Error(`Recovery fencing token for ${operation.operationId} did not increase.`);
  }
  let reconciledOid = currentOid;
  let finalDecision = classify(operation, currentOid);
  try {
    const reconciledOperation = await options.store.coordinatePublication(
      {
        operationId: operation.operationId,
        taskId: operation.taskId,
        fencingToken,
        expectedProjectionVersion: projection.version,
        now: input.now,
      },
      async () => {
        try {
          const fresh = await options.repository.readRef(operation.targetRef);
          if (fresh.oid === null) {
            throw new UnknownRepositoryStateError(`Target ref ${operation.targetRef} is missing.`);
          }
          reconciledOid = fresh.oid;
          finalDecision = classify(operation, fresh.oid);
          if (finalDecision === "already-published") return { state: "succeeded", currentOid: fresh.oid };
          if (finalDecision === "conflict") return { state: "conflicted", currentOid: fresh.oid };
          await options.repository.updateRefCas(
            operation.targetRef,
            operation.preparedNewOid,
            operation.expectedOldOid,
          );
          const final = await options.repository.readRef(operation.targetRef);
          if (final.oid === null) {
            throw new UnknownRepositoryStateError(`Target ref ${operation.targetRef} is missing.`);
          }
          reconciledOid = final.oid;
          finalDecision = classify(operation, final.oid);
          if (finalDecision === "already-published") return { state: "succeeded", currentOid: final.oid };
          if (finalDecision === "safe-to-retry") throw new SafeRetryPendingError();
          return { state: "conflicted", currentOid: final.oid };
        } catch (error: unknown) {
          if (error instanceof UnknownRepositoryStateError || error instanceof SafeRetryPendingError) throw error;
          throw new UnknownRepositoryStateError(errorMessage(error));
        }
      },
    );
    return { operation: reconciledOperation, currentOid: reconciledOid, decision: finalDecision };
  } catch (error: unknown) {
    if (error instanceof SafeRetryPendingError) {
      const pending = options.store.findIntegration(operation.operationId);
      if (pending === undefined) throw new Error(`Operation ${operation.operationId} was not found.`);
      return { operation: pending, currentOid: reconciledOid, decision: "safe-to-retry" };
    }
    throw error;
  }
}

function acquireRecoveryLease(
  taskId: string,
  originalToken: number,
  options: RecoverIntegrationsOptions,
  input: z.infer<typeof RecoveryInputSchema>,
  leases: Map<string, Lease | null>,
): Lease | null {
  if (!leases.has(taskId)) {
    leases.set(
      taskId,
      options.store.acquireOrReuseLease({
        resourceId: taskId,
        holderId: input.holderId,
        now: input.now,
        ttlMs: input.leaseTtlMs,
      }),
    );
  }
  const lease = leases.get(taskId);
  if (lease === undefined || lease === null || lease.fencingToken < originalToken) return null;
  return lease;
}

async function removeReachableDiagnosticWorktree(
  operation: IntegrationOperation,
  options: RecoverIntegrationsOptions,
  input: z.infer<typeof RecoveryInputSchema>,
  leases: Map<string, Lease | null>,
): Promise<void> {
  let reachable = false;
  try {
    reachable = (await options.repository.readRef(operation.targetRef)).oid === operation.preparedNewOid;
  } catch (_error: unknown) {
    // The retained operation ref may still independently prove reachability.
  }
  if (!reachable) {
    try {
      const retained = await options.repository.readRef(`refs/sssf/integration/${operation.operationId}`);
      reachable = retained.oid === operation.preparedNewOid;
    } catch (_error: unknown) {
      return;
    }
  }
  if (!reachable) return;
  const path = resolve(input.worktreesRoot, `integration-${operation.operationId}`);
  if (!existsSync(path)) return;
  const status = await new GitRepository(path, options.repository.commands).worktreeStatus();
  if (status.status.trim().length > 0) {
    throw new Error(`Diagnostic worktree ${path} has modified or untracked files: ${status.status.trim()}`);
  }
  const lease = acquireRecoveryLease(operation.taskId, operation.fencingToken, options, input, leases);
  if (lease === null) return;
  options.store.assertCurrentLease({ resourceId: operation.taskId, fencingToken: lease.fencingToken, now: input.now });
  await options.repository.removeWorktree(path);
}

async function readTarget(operation: IntegrationOperation, repository: GitRepository): Promise<string | null> {
  try {
    return (await repository.readRef(operation.targetRef)).oid;
  } catch (error: unknown) {
    throw new UnknownRepositoryStateError(errorMessage(error));
  }
}

async function readRetained(preparation: PreparationIntent, repository: GitRepository): Promise<string | null> {
  try {
    return (await repository.readRef(preparation.retainedRef)).oid;
  } catch (error: unknown) {
    throw new UnknownRepositoryStateError(errorMessage(error));
  }
}

function classify(operation: IntegrationOperation, currentOid: string): FinalDecision {
  if (currentOid === operation.preparedNewOid) return "already-published";
  if (currentOid === operation.expectedOldOid) return "safe-to-retry";
  return "conflict";
}

function requirePreparationPath(preparation: PreparationIntent, worktreesRoot: string): string {
  const path = resolve(preparation.worktreePath);
  const expected = resolve(worktreesRoot, `integration-${preparation.operationId}`);
  if (path !== expected || basename(path) !== `integration-${preparation.operationId}`) {
    throw new Error(`Preparation ${preparation.operationId} has an invalid worktree path.`);
  }
  return path;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
