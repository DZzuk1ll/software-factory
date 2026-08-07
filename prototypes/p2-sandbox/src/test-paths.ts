import { mkdtemp, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

export async function canonicalTemporaryRoot(): Promise<string> {
  return await realpath(tmpdir());
}

export async function createCanonicalTemporaryDirectory(prefix: string): Promise<string> {
  return await mkdtemp(join(await canonicalTemporaryRoot(), prefix));
}
