import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { checkRepository, inspectSource } from "./check-policy.js";

const temporaryRoots: string[] = [];

afterEach(() => {
  for (const root of temporaryRoots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("inspectSource", () => {
  it.each([
    ["explicit-any", "const value: any = 1;"],
    ["non-null-assertion", "const value: string | undefined = 'x'; value!.length;"],
    ["double-assertion", "const value = 'x' as unknown as number;"],
    ["ts-ignore", "// @ts-ignore\nconst value: number = 'x';"],
  ])("rejects %s", (rule, source) => {
    expect(inspectSource("src/example.ts", source).map((item) => item.rule)).toContain(rule);
  });

  it("allows a documented expect-error only in a negative type test", () => {
    const source = "// @ts-expect-error verifies invalid input\nconst value: number = 'x';";
    expect(inspectSource("src/value.type-test.ts", source)).toEqual([]);
    expect(inspectSource("src/value.ts", source).map((item) => item.rule)).toContain(
      "ts-expect-error-outside-type-test",
    );
  });

  it("rejects parenthesized double assertions", () => {
    expect(inspectSource("src/example.ts", "const value = ('x' as unknown) as number;").map((item) => item.rule)).toContain(
      "double-assertion",
    );
  });

  it("parses TSX before enforcing non-null assertions", () => {
    const source = "const value: string | undefined = 'x'; const node = <div>{value!.length}</div>;";
    expect(inspectSource("src/example.tsx", source).map((item) => item.rule)).toContain("non-null-assertion");
  });

  it("requires a description for expect-error in a type test", () => {
    const source = "// @ts-expect-error\nconst value: number = 'x';";
    expect(inspectSource("src/value.type-test.ts", source).map((item) => item.rule)).toContain(
      "ts-expect-error-without-description",
    );
  });
});

describe("checkRepository", () => {
  it("rejects package compiler overrides and non-TypeScript implementation files", () => {
    const root = temporaryRoot();
    mkdirSync(join(root, "packages", "bad", "src"), { recursive: true });
    writeFileSync(join(root, "tsconfig.base.json"), JSON.stringify({ compilerOptions: { strict: true } }));
    writeFileSync(
      join(root, "packages", "bad", "tsconfig.json"),
      JSON.stringify({ extends: "../../tsconfig.base.json", compilerOptions: { strict: false } }),
    );
    writeFileSync(join(root, "packages", "bad", "src", "escape.js"), "export const value = 1;");

    expect(checkRepository(root).map((item) => item.rule)).toEqual(
      expect.arrayContaining(["compiler-option-disabled", "non-typescript-implementation"]),
    );
  });

  it("scans root TypeScript tool files", () => {
    const root = temporaryRoot();
    writeFileSync(join(root, "tsconfig.base.json"), JSON.stringify({ compilerOptions: { strict: true } }));
    writeFileSync(join(root, "vitest.config.ts"), "const value: any = 1;");

    expect(checkRepository(root).map((item) => item.rule)).toContain("explicit-any");
  });

  it("scans application TypeScript and rejects application JavaScript", () => {
    const root = temporaryRoot();
    mkdirSync(join(root, "apps", "bad", "src"), { recursive: true });
    writeFileSync(join(root, "tsconfig.base.json"), JSON.stringify({ compilerOptions: { strict: true } }));
    writeFileSync(join(root, "apps", "bad", "src", "unsafe.ts"), "const value: any = 1;");
    writeFileSync(join(root, "apps", "bad", "src", "escape.js"), "export const value = 1;");

    expect(checkRepository(root).map((item) => item.rule)).toEqual(
      expect.arrayContaining(["explicit-any", "non-typescript-implementation"]),
    );
  });

  it("rejects root non-TypeScript implementation files", () => {
    const root = temporaryRoot();
    writeFileSync(join(root, "tsconfig.base.json"), JSON.stringify({ compilerOptions: { strict: true } }));
    writeFileSync(join(root, "vite.config.js"), "export default {}; ");

    expect(checkRepository(root).map((item) => item.rule)).toContain("non-typescript-implementation");
  });

  it("covers JSX and TypeScript module implementation extensions", () => {
    const root = temporaryRoot();
    const source = join(root, "packages", "bad", "src");
    mkdirSync(source, { recursive: true });
    writeFileSync(join(root, "tsconfig.base.json"), JSON.stringify({ compilerOptions: { strict: true } }));
    writeFileSync(join(source, "escape.jsx"), "export const value = 1;");
    writeFileSync(join(source, "escape.mts"), "const value: any = 1;");
    writeFileSync(join(source, "escape.cts"), "const value: string | undefined = 'x'; value!.length;");

    expect(checkRepository(root).map((item) => item.rule)).toEqual(
      expect.arrayContaining(["non-typescript-implementation", "explicit-any", "non-null-assertion"]),
    );
  });

  it.each([
    "alwaysStrict",
    "noImplicitAny",
    "noImplicitThis",
    "strictBindCallApply",
    "strictBuiltinIteratorReturn",
    "strictFunctionTypes",
    "strictNullChecks",
    "strictPropertyInitialization",
  ])("rejects disabling strict-derived option %s", (option) => {
    const root = createPolicyFixture();
    mkdirSync(join(root, "packages", "bad"), { recursive: true });
    writeFileSync(
      join(root, "packages", "bad", "tsconfig.json"),
      JSON.stringify({ extends: "../../tsconfig.base.json", compilerOptions: { [option]: false } }),
    );

    expect(checkRepository(root).map((item) => item.rule)).toContain("compiler-option-disabled");
  });

  it("rejects narrowed root source coverage", () => {
    const root = createPolicyFixture();
    const config = JSON.parse(readFileSync(join(root, "tsconfig.json"), "utf8")) as unknown;
    const parsed = RootConfigSchema.parse(config);
    writeFileSync(join(root, "tsconfig.json"), JSON.stringify({ ...parsed, include: ["packages/**/*.ts"] }));

    expect(checkRepository(root).map((item) => item.rule)).toContain("source-coverage-modified");
  });

  it("rejects removed or reordered root gate stages", () => {
    const root = createPolicyFixture();
    const manifest = PackageSchema.parse(JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as unknown);
    writeFileSync(
      join(root, "package.json"),
      JSON.stringify({ ...manifest, scripts: { ...manifest.scripts, check: "pnpm lint && pnpm typecheck" } }),
    );

    expect(checkRepository(root).map((item) => item.rule)).toContain("root-script-modified");
  });

  it.each([
    ["biome.json", "biome-policy-modified"],
    [".dependency-cruiser.json", "dependency-policy-modified"],
  ])("rejects weakening %s", (file, rule) => {
    const root = createPolicyFixture();
    writeFileSync(join(root, file), "{}\n");

    expect(checkRepository(root).map((item) => item.rule)).toContain(rule);
  });
});

describe("root TypeScript gates", () => {
  it("rejects implicit any in TSX during typecheck and build", () => {
    const fixture = join(process.cwd(), "tooling", "quality", "implicit-any.fixture.tsx");
    writeFileSync(fixture, "export const identity = (value) => value;\n");

    try {
      for (const config of ["tsconfig.typecheck.json", "tsconfig.build.json"]) {
        const result = spawnSync("pnpm", ["exec", "tsc", "-p", config, "--pretty", "false", "--noEmit"], {
          cwd: process.cwd(),
          encoding: "utf8",
        });
        expect(result.status).not.toBe(0);
        expect(`${result.stdout}${result.stderr}`).toContain("implicitly has an 'any' type");
      }
    } finally {
      rmSync(fixture);
    }
  }, 30_000);
});

const RootConfigSchema = z.object({ include: z.array(z.string()) }).loose();
const PackageSchema = z.object({ scripts: z.record(z.string(), z.string()) }).loose();

function createPolicyFixture(): string {
  const root = temporaryRoot();
  for (const directory of ["apps", "packages", "prototypes", "tooling"]) mkdirSync(join(root, directory));
  for (const file of [
    "package.json",
    "tsconfig.base.json",
    "tsconfig.json",
    "tsconfig.typecheck.json",
    "tsconfig.build.json",
    "biome.json",
    ".dependency-cruiser.json",
  ]) {
    writeFileSync(join(root, file), readFileSync(join(process.cwd(), file)));
  }
  return root;
}

function temporaryRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "sssf-policy-"));
  temporaryRoots.push(root);
  return root;
}
