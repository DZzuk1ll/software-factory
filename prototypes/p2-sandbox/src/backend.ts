import type { AttackResult, SandboxRequest, WritableMount } from "./schema.js";

export interface SandboxExecution {
  readonly runId: string;
  readonly attacks: readonly AttackResult[];
}

export interface SandboxInspection {
  readonly runId: string;
  readonly writableMounts: readonly WritableMount[];
}

export interface SandboxBackend {
  readonly kind: "docker" | "macos-candidate";
  execute(request: SandboxRequest): Promise<SandboxExecution>;
  inspect(runId: string): Promise<SandboxInspection>;
  terminate(runId: string): Promise<void>;
}
