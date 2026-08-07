import { createHash } from "node:crypto";
import {
  ContentIdSchema,
  EntityIdSchema,
  InstantSchema,
  MessageTypeSchema,
  type ContentId,
} from "../../shared/src/index.js";
import { z } from "zod";

export const JsonValueSchema = z.json();
export type JsonValue = z.infer<typeof JsonValueSchema>;

export function canonicalJson(value: unknown): string {
  return JSON.stringify(canonicalize(JsonValueSchema.parse(value)));
}

export function deepFreeze(value: unknown): void {
  if (value === null || typeof value !== "object" || Object.isFrozen(value)) return;
  for (const child of Object.values(value)) deepFreeze(child);
  Object.freeze(value);
}

function canonicalize(value: JsonValue): JsonValue {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value)
        .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
        .map(([key, child]) => [key, canonicalize(child)]),
    );
  }
  return value;
}

export const VersionKindSchema = z.enum([
  "project-config",
  "execution-contract",
  "workflow",
  "autonomy-policy",
  "quality-policy",
]);
export type VersionKind = z.infer<typeof VersionKindSchema>;

export const VersionRefSchema = z
  .object({
    kind: VersionKindSchema,
    id: ContentIdSchema,
  })
  .strict();
export type VersionRef = z.infer<typeof VersionRefSchema>;

export const VersionEnvelopeSchema = z
  .object({
    kind: VersionKindSchema,
    schemaVersion: z.literal(1),
    body: JsonValueSchema,
  })
  .strict();

export const PersistedVersionSchema = VersionEnvelopeSchema.extend({
  id: ContentIdSchema,
  createdAt: InstantSchema,
}).strict();
export type PersistedVersion = z.infer<typeof PersistedVersionSchema>;

const ProjectConfigBodySchema = z
  .object({
    repositoryPath: z.string().min(1),
    qualityCommands: z.array(z.string().min(1)).min(1),
  })
  .strict();

export const WorkflowBodySchema = z
  .object({ nodes: z.array(MessageTypeSchema).min(1) })
  .strict();
export const AutonomyPolicyBodySchema = z
  .object({
    mode: z.enum(["fast", "risk-confirmation", "plan-confirmation", "enterprise-controlled"]),
    retryBudget: z.number().int().nonnegative(),
  })
  .strict();
export const QualityPolicyBodySchema = z
  .object({ requiredCommands: z.array(z.string().min(1)).min(1) })
  .strict();

const VersionBodySchemas: Record<VersionKind, z.ZodType> = {
  "project-config": ProjectConfigBodySchema,
  "execution-contract": JsonValueSchema,
  workflow: WorkflowBodySchema,
  "autonomy-policy": AutonomyPolicyBodySchema,
  "quality-policy": QualityPolicyBodySchema,
};

export function contentId(kind: VersionKind, schemaVersion: 1, body: unknown): ContentId {
  const envelope = VersionEnvelopeSchema.parse({ kind, schemaVersion, body });
  return canonicalContentId(envelope.kind, envelope.schemaVersion, envelope.body);
}

export function canonicalContentId(kind: string, schemaVersion: number, body: unknown): ContentId {
  const envelope = z
    .object({ kind: z.string().min(1), schemaVersion: z.number().int().positive(), body: JsonValueSchema })
    .strict()
    .parse({ kind, schemaVersion, body });
  return ContentIdSchema.parse(
    `sha256:${createHash("sha256").update(canonicalJson(envelope), "utf8").digest("hex")}`,
  );
}

export class InMemoryVersionRepository {
  readonly #versions = new Map<ContentId, PersistedVersion>();

  publish(value: unknown): PersistedVersion {
    const input = z
      .object({
        kind: VersionKindSchema,
        schemaVersion: z.literal(1),
        body: JsonValueSchema,
        createdAt: InstantSchema,
      })
      .strict()
      .parse(value);
    const body = VersionBodySchemas[input.kind].parse(input.body);
    const id = contentId(input.kind, input.schemaVersion, body);
    const existing = this.#versions.get(id);
    if (existing !== undefined) return existing;
    const version = PersistedVersionSchema.parse({ ...input, body, id });
    deepFreeze(version);
    this.#versions.set(id, version);
    return version;
  }

  get(id: ContentId): PersistedVersion | undefined {
    return this.#versions.get(ContentIdSchema.parse(id));
  }
}

const reference = <Kind extends VersionKind>(kind: Kind) =>
  VersionRefSchema.extend({ kind: z.literal(kind) }).strict();

const immutableInputFields = {
  projectConfig: reference("project-config"),
  executionContract: reference("execution-contract"),
  workflow: reference("workflow"),
  autonomyPolicy: reference("autonomy-policy"),
  qualityPolicy: reference("quality-policy"),
  engineeringMemory: z.tuple([]),
  createdAt: InstantSchema,
} as const;

export const ConfigSnapshotBodySchema = z.object(immutableInputFields).strict();
export const ConfigSnapshotSchema = ConfigSnapshotBodySchema.extend({ snapshotId: ContentIdSchema }).strict();
export type ConfigSnapshot = z.infer<typeof ConfigSnapshotSchema>;

export const RunManifestBodySchema = z
  .object({
    projectId: EntityIdSchema,
    taskId: EntityIdSchema,
    configSnapshotId: ContentIdSchema,
    ...immutableInputFields,
    sourceCommitOid: z.string().regex(/^[0-9a-f]{40,64}$/u),
  })
  .strict();
export const RunManifestSchema = RunManifestBodySchema.extend({ manifestId: ContentIdSchema }).strict();
export type RunManifest = z.infer<typeof RunManifestSchema>;

const SnapshotInputSchema = ConfigSnapshotBodySchema;
const ManifestInputSchema = z
  .object({
    projectId: EntityIdSchema,
    taskId: EntityIdSchema,
    configSnapshotId: ContentIdSchema,
    sourceCommitOid: z.string().regex(/^[0-9a-f]{40,64}$/u),
    createdAt: InstantSchema,
  })
  .strict();

export class ConfigurationService {
  readonly #snapshots = new Map<ContentId, ConfigSnapshot>();
  readonly #manifests = new Map<ContentId, RunManifest>();

  constructor(private readonly versions: InMemoryVersionRepository) {}

  createSnapshot(value: unknown): ConfigSnapshot {
    const body = SnapshotInputSchema.parse(value);
    this.#requireVersion(body.projectConfig);
    this.#requireVersion(body.executionContract);
    this.#requireVersion(body.workflow);
    this.#requireVersion(body.autonomyPolicy);
    this.#requireVersion(body.qualityPolicy);
    const snapshotId = canonicalContentId("config-snapshot", 1, body);
    const snapshot = ConfigSnapshotSchema.parse({ snapshotId, ...body });
    const existing = this.#snapshots.get(snapshotId);
    if (existing !== undefined) return existing;
    deepFreeze(snapshot);
    this.#snapshots.set(snapshotId, snapshot);
    return snapshot;
  }

  getSnapshot(id: unknown): ConfigSnapshot | undefined {
    return this.#snapshots.get(ContentIdSchema.parse(id));
  }

  createManifest(value: unknown): RunManifest {
    const input = ManifestInputSchema.parse(value);
    const snapshot = this.#snapshots.get(input.configSnapshotId);
    if (snapshot === undefined) throw new Error(`Config snapshot ${input.configSnapshotId} is missing.`);
    const { snapshotId: ignoredSnapshotId, createdAt: ignoredSnapshotCreatedAt, ...references } = snapshot;
    void ignoredSnapshotId;
    void ignoredSnapshotCreatedAt;
    const body = RunManifestBodySchema.parse({ ...input, ...references });
    const manifestId = canonicalContentId("run-manifest", 1, body);
    const manifest = RunManifestSchema.parse({ manifestId, ...body });
    const existing = this.#manifests.get(manifestId);
    if (existing !== undefined) return existing;
    deepFreeze(manifest);
    this.#manifests.set(manifestId, manifest);
    return manifest;
  }

  getManifest(id: unknown): RunManifest | undefined {
    return this.#manifests.get(ContentIdSchema.parse(id));
  }

  #requireVersion(reference: VersionRef): PersistedVersion {
    const version = this.versions.get(reference.id);
    if (version === undefined) throw new Error(`Configuration version ${reference.id} is missing.`);
    if (version.kind !== reference.kind) {
      throw new Error(`Configuration version ${reference.id} has kind ${version.kind}, expected ${reference.kind}.`);
    }
    return version;
  }
}
