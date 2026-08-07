import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export function createFixtureRoot(name: string): string {
  const safeName = name.replaceAll(/[^a-z0-9-]/giu, "-");
  return mkdtempSync(join(tmpdir(), `sssf-stage0-${safeName}-`));
}
