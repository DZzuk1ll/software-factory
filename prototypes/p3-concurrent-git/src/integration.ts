import { resolve } from "node:path";
import { z } from "zod";
import { GitRepository } from "./git.js";
import {
  IntegrationOperationSchema,
  OidSchema,
  type IntegrationOperation,
  type PreparationIntent,
} from "./schema.js";
import type { StateStore } from "./state-store.js";

const ZERO_OID = "0000000000000000000000000000000000000000";

const PrepareIntegrationInputSchema = z
  .object({
    operationId: z.string().uuid(),
    taskId: z.string().min(1),
    taskOid: OidSchema,
    targetRef: z.string().startsWith("refs/heads/integration/"),
    fencingToken: z.number().int().positive(),
    expectedProjectionVersion: z.number().int().positive(),
    now: z.string().datetime(),
  })
  .strict();

export interface PrepareIntegrationInput {
  readonly operationId: string;
  readonly taskId: string;
  readonly taskOid: string;
  readonly targetRef: string;
  readonly fencingToken: number;
  readonly expectedProjectionVersion: number;
  readonly now: string;
}

export interface PublicationFailpoint {
  afterRetainedRef?(preparation: PreparationIntent, preparedNewOid: string): Promise<void>;
  afterPrepared?(operation: IntegrationOperation): Promise<void>;
  afterRefUpdated?(operation: IntegrationOperation): Promise<void>;
}

export interface PublishResult {
  readonly operation: IntegrationOperation;
  readonly currentOid: string;
}

export interface IntegrationPublisher {
  prepare(input: PrepareIntegrationInput): Promise<IntegrationOperation>;
  publish(operationId: string, token: number): Promise<PublishResult>;
}

export interface GitIntegrationPublisherOptions {
  readonly repository: GitRepository;
  readonly store: StateStore;
  readonly worktreesRoot: string;
  readonly failpoint?: PublicationFailpoint;
  readonly clock?: () => string;
}

interface PreparedContext {
  readonly operation: IntegrationOperation;
  readonly expectedProjectionVersion: number;
  readonly worktreePath: string;
}

export class GitIntegrationPublisher implements IntegrationPublisher {
  private readonly repository: GitRepository;
  private readonly store: StateStore;
  private readonly worktreesRoot: string;
  private readonly failpoint: PublicationFailpoint;
  private readonly clock: () => string;
  private readonly prepared = new Map<string, PreparedContext>();

  constructor(options: GitIntegrationPublisherOptions) {
    this.repository = options.repository;
    this.store = options.store;
    this.worktreesRoot = resolve(options.worktreesRoot);
    this.failpoint = options.failpoint ?? {};
    this.clock = options.clock ?? (() => new Date().toISOString());
  }

  async prepare(value: PrepareIntegrationInput): Promise<IntegrationOperation> {
    const input = PrepareIntegrationInputSchema.parse(value);
    const target = await this.repository.readRef(input.targetRef);
    if (target.oid === null) throw new Error(`Target ref ${input.targetRef} does not exist.`);

    const worktreePath = resolve(this.worktreesRoot, `integration-${input.operationId}`);
    const retainedRef = `refs/sssf/integration/${input.operationId}`;
    const preparation = this.store.startPreparation({
      preparation: {
        operationId: input.operationId,
        taskId: input.taskId,
        taskOid: input.taskOid,
        targetRef: input.targetRef,
        expectedOldOid: target.oid,
        fencingToken: input.fencingToken,
        expectedProjectionVersion: input.expectedProjectionVersion,
        worktreePath,
        retainedRef,
        state: "preparing",
        createdAt: input.now,
      },
      now: input.now,
    });
    if (preparation.state !== "preparing") {
      throw new Error(`Preparation ${input.operationId} requires recovery before it can be retried.`);
    }
    this.store.assertCurrentPreparation({
      operationId: input.operationId,
      taskId: input.taskId,
      fencingToken: input.fencingToken,
      expectedProjectionVersion: input.expectedProjectionVersion,
      now: input.now,
    });
    await this.repository.createWorktree(worktreePath, target.oid);
    const worktree = new GitRepository(worktreePath, this.repository.commands);
    this.store.assertCurrentPreparation({
      operationId: input.operationId,
      taskId: input.taskId,
      fencingToken: input.fencingToken,
      expectedProjectionVersion: input.expectedProjectionVersion,
      now: input.now,
    });
    const merged = await worktree.mergeNoCommit(input.taskOid);
    if (!merged.merged) {
      this.store.markPreparationConflicted({
        operationId: input.operationId,
        taskId: input.taskId,
        fencingToken: input.fencingToken,
        expectedProjectionVersion: input.expectedProjectionVersion,
        now: input.now,
      });
      throw new Error(`Task ${input.taskId} does not merge cleanly into ${input.targetRef}.`);
    }
    this.store.assertCurrentPreparation({
      operationId: input.operationId,
      taskId: input.taskId,
      fencingToken: input.fencingToken,
      expectedProjectionVersion: input.expectedProjectionVersion,
      now: input.now,
    });
    const committed = await worktree.commitAll(`integrate ${input.taskId}`);
    this.store.assertCurrentPreparation({
      operationId: input.operationId,
      taskId: input.taskId,
      fencingToken: input.fencingToken,
      expectedProjectionVersion: input.expectedProjectionVersion,
      now: input.now,
    });
    const retained = await this.repository.updateRefCas(
      retainedRef,
      committed.oid,
      ZERO_OID,
    );
    if (!retained.updated) throw new Error(`Could not retain prepared operation ${input.operationId}.`);
    await this.failpoint.afterRetainedRef?.(preparation, committed.oid);
    const operation = IntegrationOperationSchema.parse({
      operationId: input.operationId,
      taskId: input.taskId,
      targetRef: input.targetRef,
      expectedOldOid: target.oid,
      preparedNewOid: committed.oid,
      fencingToken: input.fencingToken,
      state: "prepared",
      createdAt: input.now,
      completedAt: null,
    });
    const stored = this.store.completePreparation({
      operation,
      expectedProjectionVersion: input.expectedProjectionVersion,
      now: input.now,
    });
    this.prepared.set(input.operationId, {
      operation: stored,
      expectedProjectionVersion: input.expectedProjectionVersion,
      worktreePath,
    });
    await this.failpoint.afterPrepared?.(stored);
    return stored;
  }

  async publish(operationId: string, token: number): Promise<PublishResult> {
    const parsedOperationId = z.string().uuid().parse(operationId);
    const fencingToken = z.number().int().positive().parse(token);
    const context = this.prepared.get(parsedOperationId);
    if (context === undefined) {
      const durable = this.store.findIntegration(parsedOperationId);
      if (durable?.state === "succeeded") return { operation: durable, currentOid: durable.preparedNewOid };
      throw new Error(`Operation ${operationId} was not prepared by this publisher.`);
    }
    const now = z.string().datetime().parse(this.clock());
    const publishing = this.store.markPublishing({
      operationId,
      taskId: context.operation.taskId,
      fencingToken,
      expectedProjectionVersion: context.expectedProjectionVersion,
      now,
    });
    let currentOid = publishing.expectedOldOid;
    const operation = await this.store.coordinatePublication(
      {
        operationId,
        taskId: publishing.taskId,
        fencingToken,
        expectedProjectionVersion: context.expectedProjectionVersion,
        now,
      },
      async () => {
        const updated = await this.repository.updateRefCas(
          publishing.targetRef,
          publishing.preparedNewOid,
          publishing.expectedOldOid,
        );
        const current = await this.repository.readRef(publishing.targetRef);
        if (current.oid === null) throw new Error(`Target ref ${publishing.targetRef} disappeared during publication.`);
        currentOid = current.oid;
        if (!updated.updated) return { state: "conflicted" as const, currentOid };
        await this.failpoint.afterRefUpdated?.(publishing);
        return { state: "succeeded" as const, currentOid };
      },
    );
    this.store.assertCurrentLease({ resourceId: publishing.taskId, fencingToken, now });
    await this.repository.removeWorktree(context.worktreePath);
    this.prepared.delete(operationId);
    return { operation, currentOid };
  }
}
