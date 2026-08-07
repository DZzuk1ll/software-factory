import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const DEPCRUISE = resolve(import.meta.dirname, "../../node_modules/.bin/depcruise");

describe("prototype dependency boundaries", () => {
  it("allows prototype-kit and rejects tooling, other packages, and other prototypes", () => {
    const policy = join(process.cwd(), ".dependency-cruiser.json");
    const root = mkdtempSync(join(tmpdir(), "sssf-dependency-boundary-"));
    writeFileSync(join(root, "tsconfig.json"), JSON.stringify({ compilerOptions: { module: "NodeNext", moduleResolution: "NodeNext" } }));
    for (const directory of ["packages", "prototypes", "tooling"]) mkdirSync(join(root, directory));
    const p1 = mkdtempSync(join(root, "prototypes", "p1-boundary-"));
    const p2 = mkdtempSync(join(root, "prototypes", "p2-boundary-"));
    const otherPackage = mkdtempSync(join(root, "packages", "boundary-"));
    const tooling = mkdtempSync(join(root, "tooling", "boundary-"));
    const created = [p1, p2, otherPackage, tooling];
    try {
      const targets = {
        prototypeKit: join(root, "packages", "prototype-kit", "src", "canonical.ts"),
        tooling: join(tooling, "index.ts"),
        otherPackage: join(otherPackage, "index.ts"),
        otherPrototype: join(p2, "index.ts"),
      };
      for (const target of [targets.prototypeKit, targets.tooling, targets.otherPackage, targets.otherPrototype]) {
        mkdirSync(dirname(target), { recursive: true });
        writeFileSync(target, "export const fixture = true;\n");
      }

      const allowed = cruise(root, policy, writeEntry(p1, "allowed.ts", targets.prototypeKit));
      expect(allowed.status, `${allowed.stdout}${allowed.stderr}`).toBe(0);

      for (const scenario of [
        { name: "tooling", target: targets.tooling, rule: "prototypes-do-not-import-tooling" },
        {
          name: "another package",
          target: targets.otherPackage,
          rule: "prototypes-only-import-prototype-kit",
        },
        {
          name: "another prototype",
          target: targets.otherPrototype,
          rule: "p1-does-not-import-other-prototypes",
        },
      ]) {
        const result = cruise(
          root,
          policy,
          writeEntry(p1, `${scenario.name.replaceAll(" ", "-")}.ts`, scenario.target),
        );
        expect(result.status, `${scenario.name}: ${result.stdout}${result.stderr}`).not.toBe(0);
        expect(`${result.stdout}${result.stderr}`).toContain(scenario.rule);
      }
    } finally {
      for (const path of created) rmSync(path, { recursive: true, force: true });
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("product dependency boundaries", () => {
  it("keeps shared at the bottom, domain above shared, and prototypes out of apps", () => {
    const policy = join(process.cwd(), ".dependency-cruiser.json");
    const root = mkdtempSync(join(tmpdir(), "sssf-dependency-boundary-"));
    writeFileSync(join(root, "tsconfig.json"), JSON.stringify({ compilerOptions: { module: "NodeNext", moduleResolution: "NodeNext" } }));
    for (const directory of ["apps", "packages", "prototypes"]) mkdirSync(join(root, directory));
    const app = join(root, "apps", "boundary-fixture");
    const shared = join(root, "packages", "shared", "boundary-fixture.ts");
    const domain = join(root, "packages", "domain", "boundary-fixture.ts");
    const created = [app, shared, domain];
    try {
      mkdirSync(app, { recursive: true });
      mkdirSync(dirname(shared), { recursive: true });
      mkdirSync(dirname(domain), { recursive: true });
      writeFileSync(domain, "export const fixture = true;\n");

      const prototype = join(root, "prototypes", "p1-side-effects", "src", "schema.ts");
      const prototypeKit = join(root, "packages", "prototype-kit", "src", "canonical.ts");
      for (const target of [prototype, prototypeKit]) {
        mkdirSync(dirname(target), { recursive: true });
        writeFileSync(target, "export const fixture = true;\n");
      }

      for (const scenario of [
        { name: "shared", entry: shared, target: domain, rule: "shared-is-lowest-layer" },
        { name: "domain", entry: domain, target: prototypeKit, rule: "domain-only-imports-shared" },
        {
          name: "application",
          entry: join(app, "index.ts"),
          target: prototype,
          rule: "applications-do-not-import-prototypes",
        },
      ]) {
        const result = cruise(
          root,
          policy,
          writeEntry(dirname(scenario.entry), scenario.entry.split("/").at(-1) ?? "index.ts", scenario.target),
        );
        expect(result.status, `${scenario.name}: ${result.stdout}${result.stderr}`).not.toBe(0);
        expect(`${result.stdout}${result.stderr}`).toContain(scenario.rule);
      }
    } finally {
      for (const path of created) rmSync(path, { recursive: true, force: true });
      rmSync(root, { recursive: true, force: true });
    }
  });
});

function writeEntry(directory: string, name: string, target: string): string {
  const entry = join(directory, name);
  const relativeTarget = relative(directory, target).replace(/\.ts$/u, ".js");
  const specifier = relativeTarget.startsWith(".") ? relativeTarget : `./${relativeTarget}`;
  writeFileSync(entry, `import { fixture } from "${specifier}";\nexport const result = fixture;\n`);
  return entry;
}

function cruise(root: string, policy: string, entry: string): ReturnType<typeof spawnSync> {
  return spawnSync(
    DEPCRUISE,
    ["--config", policy, relative(root, entry)],
    { cwd: root, encoding: "utf8" },
  );
}
