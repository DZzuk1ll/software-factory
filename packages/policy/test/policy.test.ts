import { InMemoryVersionRepository } from "../../config/src/index.js";
import { describe, expect, it } from "vitest";
import { ContractService, PolicyEvaluator } from "../src/index.js";

const taskId = "91b443fe-6c42-43fd-aab2-a687e362069e";
const createdAt = "2026-08-06T10:00:00.000Z";

function completePreflight() {
  return {
    taskId,
    goal: "实现本地 Alpha",
    scope: ["packages/config"],
    prohibited: ["修改 main"],
    decisions: ["使用不可变合同"],
    unresolvedAmbiguities: [],
    sideEffects: [{ kind: "command.run", description: "运行 pnpm check", risk: "low" }],
    qualityPolicyChanges: [],
    acceptanceCriteria: ["pnpm check 通过"],
    rollback: "保留任务分支",
    autonomy: { mode: "risk-confirmation", retryBudget: 2 },
    allowedOperationKinds: ["file.write", "command.run"],
    deniedOperationKinds: ["git.push"],
    createdAt,
  } as const;
}

describe("front-loaded execution contract", () => {
  it("rejects approval while ambiguities remain", () => {
    const service = new ContractService(new InMemoryVersionRepository());
    const preflight = service.createPreflight({
      ...completePreflight(),
      unresolvedAmbiguities: ["目标仓库未知"],
    });

    expect(() =>
      service.approve(preflight, { actor: "local-user", confirmedAt: "2026-08-06T10:01:00.000Z" }),
    ).toThrow(/ambiguities/u);
  });

  it("creates an immutable content-addressed contract after a later local confirmation", () => {
    const repository = new InMemoryVersionRepository();
    const service = new ContractService(repository);
    const preflight = service.createPreflight(completePreflight());
    const approved = service.approve(preflight, {
      actor: "local-user",
      confirmedAt: "2026-08-06T10:01:00.000Z",
    });

    expect(approved.kind).toBe("execution-contract");
    expect(approved.body.preflightId).toBe(preflight.preflightId);
    expect(repository.get(approved.id)).toEqual(approved);
    expect(() =>
      service.approve(preflight, { actor: "local-user", confirmedAt: createdAt }),
    ).toThrow(/later/u);
  });
});

describe("contract policy", () => {
  it("returns traceable allow, deny, and pause decisions", () => {
    const repository = new InMemoryVersionRepository();
    const service = new ContractService(repository);
    const contract = service.approve(service.createPreflight(completePreflight()), {
      actor: "local-user",
      confirmedAt: "2026-08-06T10:01:00.000Z",
    });
    const policyVersionId = `sha256:${"d".repeat(64)}`;
    const evaluator = new PolicyEvaluator(contract, policyVersionId);

    expect(evaluator.evaluate({ kind: "file.write", irreversible: false })).toMatchObject({
      result: "allow",
      ruleId: "contract.allowed-operation",
      policyVersionId,
    });
    expect(evaluator.evaluate({ kind: "git.push", irreversible: false })).toMatchObject({
      result: "deny",
      ruleId: "contract.denied-operation",
      policyVersionId,
    });
    expect(evaluator.evaluate({ kind: "deployment.release", irreversible: true })).toMatchObject({
      result: "pause",
      ruleId: "contract.unapproved-side-effect",
      policyVersionId,
    });
  });

  it("pauses an unapproved quality-policy change even if its operation kind is allowed", () => {
    const repository = new InMemoryVersionRepository();
    const service = new ContractService(repository);
    const contract = service.approve(service.createPreflight(completePreflight()), {
      actor: "local-user",
      confirmedAt: "2026-08-06T10:01:00.000Z",
    });
    const evaluator = new PolicyEvaluator(contract, `sha256:${"e".repeat(64)}`);

    expect(evaluator.evaluate({ kind: "file.write", irreversible: false, changesQualityPolicy: true })).toMatchObject({
      result: "pause",
      ruleId: "contract.quality-policy-change",
    });
  });
});
