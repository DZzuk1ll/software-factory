import { z } from "zod";

export type JsonValue = null | boolean | number | string | readonly JsonValue[] | { readonly [key: string]: JsonValue };

export function decodeJsonSafe(value: unknown): JsonValue {
  return decode(value, new Set<object>());
}

function decode(value: unknown, ancestors: Set<object>): JsonValue {
  if (value === null || typeof value === "boolean" || typeof value === "string") return value;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Error("SQLite payload must be JSON-safe: numbers must be finite.");
    return value;
  }
  if (typeof value !== "object") throw new Error(`SQLite payload must be JSON-safe: unsupported ${typeof value}.`);
  if (ancestors.has(value)) throw new Error("SQLite payload must be JSON-safe: cyclic value.");

  ancestors.add(value);
  try {
    if (Array.isArray(value)) return value.map((entry) => decode(entry, ancestors));
    const record = z.record(z.string(), z.unknown()).parse(value);
    return Object.fromEntries(Object.entries(record).map(([key, entry]) => [key, decode(entry, ancestors)]));
  } finally {
    ancestors.delete(value);
  }
}

export function stringifyJsonSafe(value: unknown): string {
  return JSON.stringify(decodeJsonSafe(value));
}

export function parseJsonSafe(value: string): JsonValue {
  return decodeJsonSafe(JSON.parse(value) as unknown);
}
