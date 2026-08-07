import { canonicalJson, sha256 } from "../../../packages/prototype-kit/src/index.js";
import {
  ContentIdSchema,
  PersistedVersionSchema,
  RunAmendmentBodySchema,
  RunAmendmentSchema,
  RunEventBodySchema,
  RunEventSchema,
  RunManifestBodySchema,
  RunManifestSchema,
  VersionEnvelopeSchema,
  type ContentId,
  type PersistedVersion,
  type RunAmendment,
  type RunEvent,
  type RunManifest,
} from "./schema.js";

export function contentId(value: unknown): string {
  const envelope = VersionEnvelopeSchema.parse(value);
  return hashContent(envelope.kind, envelope.schemaVersion, envelope.body);
}

export function readVersion(value: unknown): PersistedVersion {
  const version = PersistedVersionSchema.parse(value);
  const calculatedId = contentId({ kind: version.kind, schemaVersion: version.schemaVersion, body: version.body });
  if (version.id !== calculatedId) throw new Error("Persisted version content ID does not match its envelope.");
  return version;
}

export function manifestId(value: unknown): ContentId {
  return hashContent("run-manifest", 1, RunManifestBodySchema.parse(value));
}

export function readManifest(value: unknown): RunManifest {
  const { manifestId: storedId, ...body } = RunManifestSchema.parse(value);
  if (storedId !== manifestId(body)) throw new Error("Persisted manifest content ID does not match its body.");
  return { manifestId: storedId, ...body };
}

export function amendmentId(value: unknown): ContentId {
  return hashContent("run-amendment", 1, RunAmendmentBodySchema.parse(value));
}

export function readAmendment(value: unknown): RunAmendment {
  const { amendmentId: storedId, ...body } = RunAmendmentSchema.parse(value);
  if (storedId !== amendmentId(body)) throw new Error("Persisted amendment content ID does not match its body.");
  return { amendmentId: storedId, ...body };
}

export function eventId(value: unknown): ContentId {
  return hashContent("run-event", 1, RunEventBodySchema.parse(value));
}

export function readEvent(value: unknown): RunEvent {
  const { eventId: storedId, ...body } = RunEventSchema.parse(value);
  if (storedId !== eventId(body)) throw new Error("Persisted event content ID does not match its body.");
  return { eventId: storedId, ...body };
}

function hashContent(kind: string, schemaVersion: number, body: unknown): ContentId {
  return ContentIdSchema.parse(`sha256:${sha256(canonicalJson({ kind, schemaVersion, body }))}`);
}
