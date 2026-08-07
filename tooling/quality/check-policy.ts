import { existsSync, readdirSync, readFileSync } from "node:fs";
import { extname, join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import ts from "typescript";
import { z } from "zod";

const REQUIRED_FLAGS = [
  "strict",
  "exactOptionalPropertyTypes",
  "noUncheckedSideEffectImports",
  "noUncheckedIndexedAccess",
  "noImplicitReturns",
  "noFallthroughCasesInSwitch",
  "useUnknownInCatchVariables",
  "noImplicitOverride",
] as const;

const STRICT_DERIVED_FLAGS = [
  "alwaysStrict",
  "noImplicitAny",
  "noImplicitThis",
  "strictBindCallApply",
  "strictBuiltinIteratorReturn",
  "strictFunctionTypes",
  "strictNullChecks",
  "strictPropertyInitialization",
] as const;

const REQUIRED_SCRIPTS = {
  typecheck: "tsc -p tsconfig.typecheck.json --pretty false",
  lint: "biome lint --error-on-warnings apps packages prototypes tooling vitest.config.ts && tsx tooling/quality/check-policy.ts",
  "lint:imports": "depcruise --config .dependency-cruiser.json apps packages prototypes tooling vitest.config.ts",
  test: "vitest run",
  build: "tsc -p tsconfig.build.json --pretty false",
  "prototypes:verify": "tsx tooling/prototypes/verify-evidence.ts",
  check: "pnpm typecheck && pnpm lint && pnpm lint:imports && pnpm test && pnpm build",
} as const;

const ROOT_CONFIGS = {
  "tsconfig.json": {
    extends: "./tsconfig.base.json",
    compilerOptions: { noEmit: true },
    include: [
      "apps/**/*.ts",
      "apps/**/*.tsx",
      "apps/**/*.mts",
      "apps/**/*.cts",
      "packages/**/*.ts",
      "packages/**/*.tsx",
      "packages/**/*.mts",
      "packages/**/*.cts",
      "prototypes/**/*.ts",
      "prototypes/**/*.tsx",
      "prototypes/**/*.mts",
      "prototypes/**/*.cts",
      "tooling/**/*.ts",
      "tooling/**/*.tsx",
      "tooling/**/*.mts",
      "tooling/**/*.cts",
      "*.ts",
      "*.tsx",
      "*.mts",
      "*.cts",
    ],
    exclude: ["node_modules", ".build", "artifacts"],
  },
  "tsconfig.typecheck.json": { extends: "./tsconfig.json" },
  "tsconfig.build.json": {
    extends: "./tsconfig.base.json",
    compilerOptions: { rootDir: ".", outDir: ".build", declaration: true, sourceMap: true },
    include: [
      "apps/*/src/**/*.ts",
      "apps/*/src/**/*.tsx",
      "apps/*/src/**/*.mts",
      "apps/*/src/**/*.cts",
      "packages/*/src/**/*.ts",
      "packages/*/src/**/*.tsx",
      "packages/*/src/**/*.mts",
      "packages/*/src/**/*.cts",
      "prototypes/*/src/**/*.ts",
      "prototypes/*/src/**/*.tsx",
      "prototypes/*/src/**/*.mts",
      "prototypes/*/src/**/*.cts",
      "tooling/**/*.ts",
      "tooling/**/*.tsx",
      "tooling/**/*.mts",
      "tooling/**/*.cts",
      "*.ts",
      "*.tsx",
      "*.mts",
      "*.cts",
    ],
    exclude: ["**/*.test.ts", "**/*.type-test.ts", "node_modules", ".build", "artifacts"],
  },
} as const;

const BIOME_POLICY = {
  $schema: "https://biomejs.dev/schemas/2.5.6/schema.json",
  formatter: { enabled: false },
  linter: {
    enabled: true,
    domains: { types: "recommended" },
    rules: {
      recommended: true,
      suspicious: { noExplicitAny: "error", noFocusedTests: "error" },
      style: {
        noNonNullAssertion: "error",
        useNodejsImportProtocol: "error",
        useTemplate: "error",
      },
    },
  },
} as const;

const DEPENDENCY_POLICY = {
  forbidden: [
    { name: "no-circular", severity: "error", from: {}, to: { circular: true } },
    { name: "not-to-unresolvable", severity: "error", from: {}, to: { couldNotResolve: true } },
    {
      name: "no-undeclared-packages",
      severity: "error",
      from: {},
      to: { dependencyTypes: ["npm-no-pkg", "npm-unknown"] },
    },
    {
      name: "packages-do-not-import-prototypes",
      severity: "error",
      from: { path: "^packages/" },
      to: { path: "^prototypes/" },
    },
    {
      name: "applications-do-not-import-prototypes",
      severity: "error",
      from: { path: "^apps/" },
      to: { path: "^prototypes/" },
    },
    {
      name: "shared-is-lowest-layer",
      severity: "error",
      from: { path: "^packages/shared(?:/|$)" },
      to: { path: "^packages/(?!shared(?:/|$))" },
    },
    {
      name: "domain-only-imports-shared",
      severity: "error",
      from: { path: "^packages/domain(?:/|$)" },
      to: { path: "^packages/(?!shared(?:/|$)|domain(?:/|$))" },
    },
    {
      name: "prototypes-do-not-import-tooling",
      severity: "error",
      from: { path: "^prototypes/" },
      to: { path: "^tooling/" },
    },
    {
      name: "prototypes-only-import-prototype-kit",
      severity: "error",
      from: { path: "^prototypes/" },
      to: { path: "^packages/(?!prototype-kit(?:/|$))" },
    },
    {
      name: "p1-does-not-import-other-prototypes",
      severity: "error",
      from: { path: "^prototypes/p1-" },
      to: { path: "^prototypes/(p2-|p3-|p4-)" },
    },
    {
      name: "p2-does-not-import-other-prototypes",
      severity: "error",
      from: { path: "^prototypes/p2-" },
      to: { path: "^prototypes/(p1-|p3-|p4-)" },
    },
    {
      name: "p3-does-not-import-other-prototypes",
      severity: "error",
      from: { path: "^prototypes/p3-" },
      to: { path: "^prototypes/(p1-|p2-|p4-)" },
    },
    {
      name: "p4-does-not-import-other-prototypes",
      severity: "error",
      from: { path: "^prototypes/p4-" },
      to: { path: "^prototypes/(p1-|p2-|p3-)" },
    },
    {
      name: "production-does-not-import-tests",
      severity: "error",
      from: { pathNot: "(\\.test|\\.type-test)\\.ts$" },
      to: { path: "(\\.test|\\.type-test)\\.ts$" },
    },
  ],
  options: {
    tsConfig: { fileName: "tsconfig.json" },
    enhancedResolveOptions: {
      exportsFields: ["exports"],
      conditionNames: ["import", "require", "node", "default", "types"],
    },
    doNotFollow: { path: "node_modules" },
  },
} as const;

const TsConfigSchema = z
  .object({
    extends: z.string().optional(),
    compilerOptions: z.record(z.string(), z.unknown()).optional(),
  })
  .loose();

const PackageSchema = z.object({ scripts: z.record(z.string(), z.string()) }).loose();

export interface PolicyViolation {
  readonly file: string;
  readonly line: number;
  readonly column: number;
  readonly rule: string;
  readonly message: string;
}

function location(sourceFile: ts.SourceFile, position: number): Pick<PolicyViolation, "line" | "column"> {
  const point = sourceFile.getLineAndCharacterOfPosition(position);
  return { line: point.line + 1, column: point.character + 1 };
}

function violation(
  sourceFile: ts.SourceFile,
  file: string,
  node: ts.Node,
  rule: string,
  message: string,
): PolicyViolation {
  return { file, ...location(sourceFile, node.getStart(sourceFile)), rule, message };
}

export function inspectSource(filePath: string, sourceText: string): readonly PolicyViolation[] {
  const sourceFile = ts.createSourceFile(
    filePath,
    sourceText,
    ts.ScriptTarget.Latest,
    true,
    filePath.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );
  const violations: PolicyViolation[] = [];

  const visit = (node: ts.Node): void => {
    if (node.kind === ts.SyntaxKind.AnyKeyword) {
      violations.push(violation(sourceFile, filePath, node, "explicit-any", "Explicit any is forbidden."));
    }
    if (ts.isNonNullExpression(node)) {
      violations.push(
        violation(sourceFile, filePath, node, "non-null-assertion", "Non-null assertions are forbidden."),
      );
    }
    if (ts.isAsExpression(node) || ts.isTypeAssertionExpression(node)) {
      let expression = node.expression;
      while (ts.isParenthesizedExpression(expression)) expression = expression.expression;
      if (ts.isAsExpression(expression) || ts.isTypeAssertionExpression(expression)) {
        violations.push(
          violation(sourceFile, filePath, node, "double-assertion", "Double assertions are forbidden."),
        );
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);

  const scanner = ts.createScanner(ts.ScriptTarget.Latest, false, ts.LanguageVariant.Standard, sourceText);
  for (let token = scanner.scan(); token !== ts.SyntaxKind.EndOfFileToken; token = scanner.scan()) {
    if (token !== ts.SyntaxKind.SingleLineCommentTrivia && token !== ts.SyntaxKind.MultiLineCommentTrivia) continue;
    const comment = scanner.getTokenText();
    const point = location(sourceFile, scanner.getTokenPos());
    if (comment.includes("@ts-ignore")) {
      violations.push({ file: filePath, ...point, rule: "ts-ignore", message: "@ts-ignore is forbidden." });
    }
    if (comment.includes("@ts-nocheck")) {
      violations.push({ file: filePath, ...point, rule: "ts-nocheck", message: "@ts-nocheck is forbidden." });
    }
    if (comment.includes("@ts-expect-error")) {
      if (!filePath.endsWith(".type-test.ts")) {
        violations.push({
          file: filePath,
          ...point,
          rule: "ts-expect-error-outside-type-test",
          message: "@ts-expect-error is restricted to *.type-test.ts.",
        });
      } else if (comment.slice(comment.indexOf("@ts-expect-error") + "@ts-expect-error".length).replace("*/", "").trim() === "") {
        violations.push({
          file: filePath,
          ...point,
          rule: "ts-expect-error-without-description",
          message: "@ts-expect-error requires a description.",
        });
      }
    }
  }
  return violations;
}

function walk(directory: string): readonly string[] {
  const entries = readdirSync(directory, { withFileTypes: true });
  return entries.flatMap((entry) => {
    if (["node_modules", ".build", "artifacts", ".git"].includes(entry.name)) return [];
    const absolute = join(directory, entry.name);
    return entry.isDirectory() ? walk(absolute) : [absolute];
  });
}

function inspectTsConfig(root: string, file: string): readonly PolicyViolation[] {
  const parsed = TsConfigSchema.parse(JSON.parse(readFileSync(file, "utf8")) as unknown);
  const shown = relative(root, file);
  const violations: PolicyViolation[] = [];
  const expectedExtends = shown === "tsconfig.base.json"
    ? undefined
    : shown === "tsconfig.json" || shown === "tsconfig.build.json"
      ? "./tsconfig.base.json"
      : shown === "tsconfig.typecheck.json"
        ? "./tsconfig.json"
        : "../../tsconfig.base.json";
  if (parsed.extends !== expectedExtends) {
    violations.push({ file: shown, line: 1, column: 1, rule: "wrong-tsconfig-base", message: `Expected extends=${expectedExtends ?? "<none>"}.` });
  }
  for (const flag of [...REQUIRED_FLAGS, ...STRICT_DERIVED_FLAGS]) {
    if (parsed.compilerOptions?.[flag] === false) {
      violations.push({ file: shown, line: 1, column: 1, rule: "compiler-option-disabled", message: `${flag} cannot be disabled.` });
    }
  }
  if (Reflect.get(parsed.compilerOptions ?? {}, "noCheck") === true) {
    violations.push({ file: shown, line: 1, column: 1, rule: "compiler-option-enabled", message: "noCheck cannot be enabled." });
  }
  for (const flag of REQUIRED_FLAGS) {
    if (shown === "tsconfig.base.json" && parsed.compilerOptions?.[flag] !== true) {
      violations.push({ file: shown, line: 1, column: 1, rule: "compiler-option-missing", message: `${flag} must be true.` });
    }
  }
  const expectedRootConfig = Object.entries(ROOT_CONFIGS).find(([fileName]) => fileName === shown)?.[1];
  if (expectedRootConfig !== undefined && !isDeepStrictEqual(parsed, expectedRootConfig)) {
    violations.push({
      file: shown,
      line: 1,
      column: 1,
      rule: "source-coverage-modified",
      message: "Root TypeScript source coverage and compiler configuration are fixed.",
    });
  }
  return violations;
}

function inspectRootPolicy(root: string, file: string): readonly PolicyViolation[] {
  const shown = relative(root, file);
  const parsed = JSON.parse(readFileSync(file, "utf8")) as unknown;
  if (shown === "package.json") {
    const manifest = PackageSchema.parse(parsed);
    return Object.entries(REQUIRED_SCRIPTS).flatMap(([name, command]) =>
      manifest.scripts[name] === command
        ? []
        : [{ file: shown, line: 1, column: 1, rule: "root-script-modified", message: `${name} must remain ${command}.` }],
    );
  }
  const expected = shown === "biome.json" ? BIOME_POLICY : DEPENDENCY_POLICY;
  const rule = shown === "biome.json" ? "biome-policy-modified" : "dependency-policy-modified";
  return isDeepStrictEqual(parsed, expected)
    ? []
    : [{ file: shown, line: 1, column: 1, rule, message: `${shown} must retain the required policy.` }];
}

export function checkRepository(root: string): readonly PolicyViolation[] {
  const absoluteRoot = resolve(root);
  const requiredPolicyFiles = [
    "package.json",
    "tsconfig.base.json",
    "tsconfig.json",
    "tsconfig.typecheck.json",
    "tsconfig.build.json",
    "biome.json",
    ".dependency-cruiser.json",
  ] as const;
  const rootFiles = readdirSync(absoluteRoot, { withFileTypes: true })
    .filter((entry) => entry.isFile() && [".ts", ".tsx", ".mts", ".cts", ".js", ".cjs", ".mjs", ".jsx", ".py", ".sh"].includes(extname(entry.name)))
    .map((entry) => join(absoluteRoot, entry.name));
  const candidates = ["apps", "packages", "prototypes", "tooling"]
    .map((name) => join(absoluteRoot, name))
    .filter((directory) => {
      try {
        readdirSync(directory);
        return true;
      } catch {
        return false;
      }
    })
    .flatMap(walk);
  const files = [
    ...requiredPolicyFiles.map((file) => join(absoluteRoot, file)),
    ...rootFiles,
    ...candidates,
  ];
  const missing = requiredPolicyFiles.flatMap((file) =>
    existsSync(join(absoluteRoot, file))
      ? []
      : [{ file, line: 1, column: 1, rule: "policy-file-missing", message: `${file} is required.` }],
  );
  return [...missing, ...files.filter(existsSync).flatMap((file) => {
    const shown = relative(absoluteRoot, file);
    if (file.endsWith(".json") && file.split("/").at(-1)?.startsWith("tsconfig")) return inspectTsConfig(absoluteRoot, file);
    if (["package.json", "biome.json", ".dependency-cruiser.json"].includes(shown)) {
      return inspectRootPolicy(absoluteRoot, file);
    }
    if ([".js", ".cjs", ".mjs", ".jsx", ".py", ".sh"].includes(extname(file))) {
      return [{ file: shown, line: 1, column: 1, rule: "non-typescript-implementation", message: "First-party executable code must be TypeScript." }];
    }
    if ([".ts", ".tsx", ".mts", ".cts"].includes(extname(file))) return inspectSource(shown, readFileSync(file, "utf8"));
    return [];
  })];
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const violations = checkRepository(process.cwd());
  for (const item of violations) console.error(`${item.file}:${item.line}:${item.column} ${item.rule} ${item.message}`);
  if (violations.length > 0) process.exitCode = 1;
}
