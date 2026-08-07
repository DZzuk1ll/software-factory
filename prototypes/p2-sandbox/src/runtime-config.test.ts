import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { loadP2RuntimeManifest } from "./runtime-config.js";
import { createCanonicalTemporaryDirectory } from "./test-paths.js";

const ValidManifest = {
  schemaVersion: 1,
  dockerExecutable: "/usr/local/bin/docker",
  dockerHost: "unix:///tmp/sssf-stage0-p2-runtime-test/docker.sock",
  imageId: `sha256:${"a".repeat(64)}`,
  baseManifestDigest: `sha256:${"b".repeat(64)}`,
  gitVersion: "git version 2.52.0",
} as const;

async function writeManifest(workspaceRoot: string, value: unknown): Promise<void> {
  const directory = join(workspaceRoot, "tmp", "stage0");
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, "p2-runtime.json"), `${JSON.stringify(value)}\n`, "utf8");
}

describe("P2 runtime manifest", () => {
  it("loads the exact checkout-local runtime contract", async () => {
    const workspaceRoot = await createCanonicalTemporaryDirectory("sssf-stage0-p2-runtime-loader-");
    try {
      await writeManifest(workspaceRoot, ValidManifest);

      await expect(loadP2RuntimeManifest(workspaceRoot)).resolves.toEqual(ValidManifest);
    } finally {
      await rm(workspaceRoot, { force: true, recursive: true });
    }
  });

  it("fails closed on missing, malformed or non-exact runtime data", async () => {
    const invalid = [
      { ...ValidManifest, schemaVersion: 2 },
      { ...ValidManifest, dockerExecutable: "docker" },
      { ...ValidManifest, dockerHost: "unix://relative/docker.sock" },
      { ...ValidManifest, imageId: "node:24-alpine" },
      { ...ValidManifest, baseManifestDigest: "sha256:short" },
      { ...ValidManifest, gitVersion: "2.52.0" },
      { ...ValidManifest, unexpected: true },
    ];
    for (const value of invalid) {
      const workspaceRoot = await createCanonicalTemporaryDirectory("sssf-stage0-p2-runtime-loader-");
      try {
        await writeManifest(workspaceRoot, value);
        await expect(loadP2RuntimeManifest(workspaceRoot)).rejects.toThrow();
      } finally {
        await rm(workspaceRoot, { force: true, recursive: true });
      }
    }

    const missingRoot = await createCanonicalTemporaryDirectory("sssf-stage0-p2-runtime-loader-");
    try {
      await expect(loadP2RuntimeManifest(missingRoot)).rejects.toThrow();
    } finally {
      await rm(missingRoot, { force: true, recursive: true });
    }
  });
});
