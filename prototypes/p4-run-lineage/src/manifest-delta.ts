import type { RunAmendment, RunManifest, VersionRef } from "./schema.js";

interface ManifestSlot {
  readonly key: string;
  readonly reference: VersionRef;
}

export function assertExactManifestDelta(
  parent: RunManifest,
  child: RunManifest,
  changedRefs: RunAmendment["changedRefs"],
): void {
  if (parent.projectId !== child.projectId) throw new Error("Child Manifest project must match its parent.");
  if (parent.sourceCommitOid !== child.sourceCommitOid) {
    throw new Error("Child Manifest source commit must match its parent.");
  }
  if (parent.engineeringMemory.length !== child.engineeringMemory.length) {
    throw new Error("Child Manifest engineering-memory slots must preserve length and order.");
  }

  const parentSlots = manifestSlots(parent);
  const childSlots = new Map(manifestSlots(child).map((slot) => [slot.key, slot.reference]));
  const actualChanges = new Set(
    parentSlots
      .filter((slot) => !sameRef(slot.reference, requireSlot(childSlots, slot.key)))
      .map(({ key }) => key),
  );
  const declaredSlots = new Set<string>();

  for (const change of changedRefs) {
    if (change.from.kind !== change.to.kind) throw new Error("Manifest delta replacements must preserve kind.");
    if (sameRef(change.from, change.to)) throw new Error("Manifest delta replacements must not be no-ops.");
    const matches = parentSlots.filter((slot) => sameRef(slot.reference, change.from));
    if (matches.length !== 1) throw new Error("Manifest delta source must identify exactly one parent slot.");
    const slot = matches[0];
    if (slot === undefined || declaredSlots.has(slot.key)) {
      throw new Error("Each Manifest slot may be declared exactly once.");
    }
    const childReference = requireSlot(childSlots, slot.key);
    if (!sameRef(childReference, change.to)) {
      throw new Error("Manifest delta target must equal the child slot reference.");
    }
    declaredSlots.add(slot.key);
  }

  if (
    declaredSlots.size === 0 ||
    declaredSlots.size !== actualChanges.size ||
    [...actualChanges].some((slot) => !declaredSlots.has(slot))
  ) {
    throw new Error("Declared changes must equal the complete Manifest delta.");
  }
}

function manifestSlots(manifest: RunManifest): readonly ManifestSlot[] {
  return [
    { key: "projectConfig", reference: manifest.projectConfig },
    { key: "executionContract", reference: manifest.executionContract },
    { key: "workflow", reference: manifest.workflow },
    { key: "autonomyPolicy", reference: manifest.autonomyPolicy },
    { key: "qualityPolicy", reference: manifest.qualityPolicy },
    ...manifest.engineeringMemory.map((reference, index) => ({ key: `engineeringMemory:${index}`, reference })),
  ];
}

function requireSlot(slots: ReadonlyMap<string, VersionRef>, key: string): VersionRef {
  const reference = slots.get(key);
  if (reference === undefined) throw new Error(`Child Manifest is missing slot ${key}.`);
  return reference;
}

function sameRef(left: VersionRef, right: VersionRef): boolean {
  return left.kind === right.kind && left.id === right.id;
}
