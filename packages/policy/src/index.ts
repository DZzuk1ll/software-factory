import { createHash } from "node:crypto";
import {
  type InMemoryVersionRepository,
  PersistedVersionSchema,
  canonicalJson,
  type PersistedVersion,
} from "../../config/src/index.js";
import {
  ContentIdSchema,
  EntityIdSchema,
  InstantSchema,
  MessageTypeSchema,
  type ContentId,
} from "../../shared/src/index.js";
import { z } from "zod";

const AutonomySchema = z
  .object({
    mode: z.enum(["fast", "risk-confirmation", "plan-confirmation", "enterprise-controlled"]),
    retryBudget: z.number().int().nonnegative(),
  })
  .strict();

const SideEffectSchema = z
  .object({
    kind: MessageTypeSchema,
    description: z.string().trim().min(1),
    risk: z.enum(["low", "medium", "high"]),
  })
  .strict();

const preflightFields = {
  taskId: EntityIdSchema,
  goal: z.string().trim().min(1),
  scope: z.array(z.string().trim().min(1)).min(1),
  prohibited: z.array(z.string().trim().min(1)),
  decisions: z.array(z.string().trim().min(1)),
  unresolvedAmbiguities: z.array(z.string().trim().min(1)),
  sideEffects: z.array(SideEffectSchema),
  qualityPolicyChanges: z.array(z.string().trim().min(1)),
  acceptanceCriteria: z.array(z.string().trim().min(1)).min(1),
  rollback: z.string().trim().min(1),
  autonomy: AutonomySchema,
  allowedOperationKinds: z.array(MessageTypeSchema),
  deniedOperationKinds: z.array(MessageTypeSchema),
  createdAt: InstantSchema,
} as const;

const PreflightBodySchema = z
  .object(preflightFields)
  .strict()
  .superRefine((body, context) => {
    const denied = new Set(body.deniedOperationKinds);
    for (const kind of body.allowedOperationKinds) {
      if (denied.has(kind)) {
        context.addIssue({
          code: "custom",
          message: `Operation kind ${kind} cannot be both allowed and denied.`,
          path: ["allowedOperationKinds"],
        });
      }
    }
  });

export const PreflightDecisionPackageSchema = PreflightBodySchema.safeExtend({
  preflightId: ContentIdSchema,
}).strict();
export type PreflightDecisionPackage = z.infer<typeof PreflightDecisionPackageSchema>;

export const ExecutionContractBodySchema = z.object(preflightFields).omit({
  unresolvedAmbiguities: true,
}).extend({
  preflightId: ContentIdSchema,
  approvedBy: z.literal("local-user"),
  approvedAt: InstantSchema,
}).strict();

export const ExecutionContractVersionSchema = PersistedVersionSchema.extend({
  kind: z.literal("execution-contract"),
  schemaVersion: z.literal(1),
  body: ExecutionContractBodySchema,
}).strict();
export type ExecutionContractVersion = z.infer<typeof ExecutionContractVersionSchema>;

const ApprovalSchema = z
  .object({
    actor: z.literal("local-user"),
    confirmedAt: InstantSchema,
  })
  .strict();

export class ContractService {
  constructor(private readonly versions: InMemoryVersionRepository) {}

  createPreflight(value: unknown): PreflightDecisionPackage {
    const body = PreflightBodySchema.parse(value);
    const preflightId = hashPreflight(body);
    return PreflightDecisionPackageSchema.parse({ preflightId, ...body });
  }

  approve(value: unknown, confirmationValue: unknown): ExecutionContractVersion {
    const preflight = PreflightDecisionPackageSchema.parse(value);
    const confirmation = ApprovalSchema.parse(confirmationValue);
    if (preflight.unresolvedAmbiguities.length > 0) {
      throw new Error("Preflight ambiguities must be resolved before approval.");
    }
    if (Date.parse(confirmation.confirmedAt) <= Date.parse(preflight.createdAt)) {
      throw new Error("Contract confirmation must be later than preflight creation.");
    }
    const { preflightId, unresolvedAmbiguities: ignored, ...approvedInput } = preflight;
    void ignored;
    const body = ExecutionContractBodySchema.parse({
      preflightId,
      ...approvedInput,
      approvedBy: confirmation.actor,
      approvedAt: confirmation.confirmedAt,
    });
    const version = this.versions.publish({
      kind: "execution-contract",
      schemaVersion: 1,
      body,
      createdAt: confirmation.confirmedAt,
    });
    return ExecutionContractVersionSchema.parse(version);
  }
}

function hashPreflight(body: z.infer<typeof PreflightBodySchema>): ContentId {
  const envelope = { kind: "preflight-decision-package", schemaVersion: 1, body };
  return ContentIdSchema.parse(
    `sha256:${createHash("sha256").update(canonicalJson(envelope), "utf8").digest("hex")}`,
  );
}

export const PolicyRequestSchema = z
  .object({
    kind: MessageTypeSchema,
    irreversible: z.boolean(),
    changesQualityPolicy: z.boolean().optional(),
  })
  .strict();

export const PolicyDecisionSchema = z
  .object({
    result: z.enum(["allow", "deny", "pause"]),
    ruleId: MessageTypeSchema,
    policyVersionId: ContentIdSchema,
    reason: z.string().min(1),
  })
  .strict();
export type PolicyDecision = z.infer<typeof PolicyDecisionSchema>;

export class PolicyEvaluator {
  readonly #contract: ExecutionContractVersion;
  readonly #policyVersionId: ContentId;

  constructor(contract: unknown, policyVersionId: unknown) {
    this.#contract = ExecutionContractVersionSchema.parse(contract);
    this.#policyVersionId = ContentIdSchema.parse(policyVersionId);
  }

  evaluate(value: unknown): PolicyDecision {
    const request = PolicyRequestSchema.parse(value);
    const body = this.#contract.body;
    if (request.changesQualityPolicy === true && body.qualityPolicyChanges.length === 0) {
      return this.#decision("pause", "contract.quality-policy-change", "Quality-policy change is outside the contract.");
    }
    if (body.deniedOperationKinds.includes(request.kind)) {
      return this.#decision("deny", "contract.denied-operation", "The contract explicitly denies this operation.");
    }
    const approvedSideEffect = body.sideEffects.some((effect) => effect.kind === request.kind);
    if (request.irreversible && !approvedSideEffect) {
      return this.#decision("pause", "contract.unapproved-side-effect", "Irreversible side effect needs a new contract.");
    }
    if (body.allowedOperationKinds.includes(request.kind)) {
      return this.#decision("allow", "contract.allowed-operation", "The contract allows this operation.");
    }
    return this.#decision("pause", "contract.operation-outside-scope", "Operation is not covered by the contract.");
  }

  #decision(result: PolicyDecision["result"], ruleId: string, reason: string): PolicyDecision {
    return PolicyDecisionSchema.parse({ result, ruleId, policyVersionId: this.#policyVersionId, reason });
  }
}

export type { PersistedVersion };
