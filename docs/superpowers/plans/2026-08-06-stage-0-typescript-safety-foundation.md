# Stage 0 TypeScript Safety Foundation Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 建立阶段 0 共用的严格 TypeScript workspace、不可绕过的 `pnpm check`、原型证据格式和纯基础设施工具，使 P1–P4 能独立实现与验证。

**Architecture:** 根目录拥有唯一质量策略；所有 package 继承同一 `tsconfig.base.json`。`packages/prototype-kit` 只提供规范化哈希、隔离临时目录、无 Shell 子进程和证据读写，不包含任何 P1–P4 业务逻辑。四个原型只能依赖该 package，依赖规则禁止互相导入。

**Tech Stack:** Node.js `^24.15.0 || >=26.0.0`、pnpm `11.20.0`、TypeScript `5.9.3`、Zod `4.4.3`、Biome `2.5.6`、dependency-cruiser `18.1.1`、Vitest `4.1.10`、tsx `4.23.8`。

## Global Constraints

- SSSF 一方应用代码、测试、架构原型、数据库迁移和开发工具逻辑全部使用 TypeScript/TSX；不新增 JavaScript、Python 或 Shell 实现文件。
- 根 TypeScript 配置强制 `strict`、`exactOptionalPropertyTypes`、`noUncheckedSideEffectImports`、`noUncheckedIndexedAccess`、`noImplicitReturns`、`noFallthroughCasesInSwitch`、`useUnknownInCatchVariables` 和 `noImplicitOverride`。
- 禁止显式或隐式 `any`、非空断言、`@ts-ignore`、`@ts-nocheck` 和生产代码中的双重断言。
- 所有外部输入从 `unknown` 开始，通过单一来源 Zod Schema 解码。
- `pnpm check` 固定串联 `typecheck`、`lint`、`lint:imports`、`test` 和 `build`；失败、警告、超时、取消或跳过均不可交付。
- 本计划的脚本组合、严格编译选项、Biome 零警告和 dependency-cruiser 规则参考本地 `~/.pi/agent` 的已实践配置；执行时只读核对版本与规则，不修改该仓库或复制其业务代码。
- 当前环境 Node.js 为 `26.5.1`，但尚未安装 pnpm。执行前先运行 `pnpm --version`；若不存在，暂停并取得用户对安装 pnpm `11.20.0` 的授权。
- 阶段 0 不创建 Electron、React 或正式 UI 代码。
- 执行本计划前使用 `superpowers:using-git-worktrees` 创建隔离工作树。
- 设计依据：[主设计文档](../../plans/2026-08-06-pi-native-multi-project-software-factory-design.md)与 [ADR-0005](../../adr/0005-typescript-type-safety-and-delivery-gate.md)。

---

## File Structure

```text
package.json                          根命令、版本与依赖
pnpm-workspace.yaml                   workspace package 范围
.npmrc                               每个 worktree 独享依赖缓存
tsconfig.base.json                    不可放宽的编译器基线
tsconfig.json                         编辑器入口
tsconfig.typecheck.json               全仓无输出类型检查
tsconfig.build.json                   阶段 0 干净构建
biome.json                            零警告静态规则
.dependency-cruiser.json              package 与原型依赖边界
vitest.config.ts                      统一测试配置
tooling/quality/check-policy.ts        类型绕过和配置降级检查
tooling/quality/check-policy.test.ts   质量策略回归测试
packages/prototype-kit/src/evidence.ts 证据 Schema 与原子写入
packages/prototype-kit/src/provenance.ts 策略、锁文件、工具和环境指纹
packages/prototype-kit/src/files.ts    临时目录和 SHA-256
packages/prototype-kit/src/process.ts  无 Shell 子进程执行
packages/prototype-kit/src/canonical.ts 规范化 JSON
tooling/prototypes/verify-evidence.ts  P1–P4 证据聚合校验
docs/prototypes/evidence/README.md     证据目录规则
```

### Task 1: Bootstrap the strict workspace

**Files:**
- Create: `package.json`
- Create: `pnpm-workspace.yaml`
- Create: `.npmrc`
- Create: `tsconfig.base.json`
- Create: `tsconfig.json`
- Create: `tsconfig.typecheck.json`
- Create: `tsconfig.build.json`
- Create: `biome.json`
- Create: `.dependency-cruiser.json`
- Create: `vitest.config.ts`
- Modify: `.gitignore`
- Create: `packages/.gitkeep`
- Create: `prototypes/.gitkeep`
- Create: `tooling/.gitkeep`

**Interfaces:**
- Consumes: Node.js `^24.15.0 || >=26.0.0` and pnpm `11.20.0`.
- Produces: root commands `pnpm typecheck`, `pnpm lint`, `pnpm lint:imports`, `pnpm test`, `pnpm build`, and `pnpm check`.

- [ ] **Step 1: Verify the workspace is not already initialized**

Run: `test -f package.json`

Expected: exit code `1`, proving this branch still has no Node workspace.

- [ ] **Step 2: Create the root package manifest**

Create `package.json`:

```json
{
  "name": "sssf",
  "version": "0.0.0",
  "private": true,
  "type": "module",
  "packageManager": "pnpm@11.20.0",
  "engines": {
    "node": "^24.15.0 || >=26.0.0"
  },
  "scripts": {
    "typecheck": "tsc -p tsconfig.typecheck.json --pretty false",
    "lint": "biome lint --error-on-warnings vitest.config.ts",
    "lint:imports": "depcruise --config .dependency-cruiser.json vitest.config.ts",
    "test": "vitest run --passWithNoTests",
    "build": "tsc -p tsconfig.build.json --pretty false",
    "check": "pnpm typecheck && pnpm lint && pnpm lint:imports && pnpm test && pnpm build"
  },
  "dependencies": {
    "zod": "4.4.3"
  },
  "devDependencies": {
    "@biomejs/biome": "2.5.6",
    "@types/node": "26.1.2",
    "dependency-cruiser": "18.1.1",
    "tsx": "4.23.8",
    "typescript": "5.9.3",
    "vitest": "4.1.10"
  }
}
```

Create `pnpm-workspace.yaml`:

```yaml
packages:
  - packages/*
  - prototypes/*
```

Create `.npmrc` so every physical worktree owns its writable dependency store:

```ini
store-dir=.pnpm-store
```

Create empty tracked sentinels `packages/.gitkeep`, `prototypes/.gitkeep`, and `tooling/.gitkeep`. They make later directory-scoped lint commands valid before the first package exists.

- [ ] **Step 3: Create the compiler configurations**

Create `tsconfig.base.json`:

```json
{
  "compilerOptions": {
    "target": "ES2024",
    "lib": ["ES2024"],
    "module": "NodeNext",
    "moduleResolution": "NodeNext",
    "strict": true,
    "exactOptionalPropertyTypes": true,
    "noUncheckedSideEffectImports": true,
    "noUncheckedIndexedAccess": true,
    "noImplicitReturns": true,
    "noFallthroughCasesInSwitch": true,
    "useUnknownInCatchVariables": true,
    "noImplicitOverride": true,
    "noPropertyAccessFromIndexSignature": true,
    "forceConsistentCasingInFileNames": true,
    "verbatimModuleSyntax": true,
    "isolatedModules": true,
    "resolveJsonModule": true,
    "esModuleInterop": true,
    "skipLibCheck": true,
    "types": ["node"]
  }
}
```

Create `tsconfig.json`:

```json
{
  "extends": "./tsconfig.base.json",
  "compilerOptions": {
    "noEmit": true
  },
  "include": ["packages/**/*.ts", "prototypes/**/*.ts", "tooling/**/*.ts", "vitest.config.ts"],
  "exclude": ["node_modules", ".build", "artifacts"]
}
```

Create `tsconfig.typecheck.json`:

```json
{
  "extends": "./tsconfig.json"
}
```

Create `tsconfig.build.json`:

```json
{
  "extends": "./tsconfig.base.json",
  "compilerOptions": {
    "rootDir": ".",
    "outDir": ".build",
    "declaration": true,
    "sourceMap": true
  },
  "include": ["packages/*/src/**/*.ts", "prototypes/*/src/**/*.ts", "tooling/**/*.ts", "vitest.config.ts"],
  "exclude": ["**/*.test.ts", "**/*.type-test.ts", "node_modules", ".build", "artifacts"]
}
```

- [ ] **Step 4: Create zero-warning lint and dependency policies**

Create `biome.json`:

```json
{
  "$schema": "https://biomejs.dev/schemas/2.5.6/schema.json",
  "formatter": {
    "enabled": false
  },
  "linter": {
    "enabled": true,
    "domains": {
      "types": "recommended"
    },
    "rules": {
      "recommended": true,
      "suspicious": {
        "noExplicitAny": "error",
        "noFocusedTests": "error"
      },
      "style": {
        "noNonNullAssertion": "error",
        "useNodejsImportProtocol": "error",
        "useTemplate": "error"
      }
    }
  }
}
```

Create `.dependency-cruiser.json`:

```json
{
  "forbidden": [
    {
      "name": "no-circular",
      "severity": "error",
      "from": {},
      "to": { "circular": true }
    },
    {
      "name": "not-to-unresolvable",
      "severity": "error",
      "from": {},
      "to": { "couldNotResolve": true }
    },
    {
      "name": "no-undeclared-packages",
      "severity": "error",
      "from": {},
      "to": { "dependencyTypes": ["npm-no-pkg", "npm-unknown"] }
    },
    {
      "name": "packages-do-not-import-prototypes",
      "severity": "error",
      "from": { "path": "^packages/" },
      "to": { "path": "^prototypes/" }
    },
    {
      "name": "p1-does-not-import-other-prototypes",
      "severity": "error",
      "from": { "path": "^prototypes/p1-" },
      "to": { "path": "^prototypes/(p2-|p3-|p4-)" }
    },
    {
      "name": "p2-does-not-import-other-prototypes",
      "severity": "error",
      "from": { "path": "^prototypes/p2-" },
      "to": { "path": "^prototypes/(p1-|p3-|p4-)" }
    },
    {
      "name": "p3-does-not-import-other-prototypes",
      "severity": "error",
      "from": { "path": "^prototypes/p3-" },
      "to": { "path": "^prototypes/(p1-|p2-|p4-)" }
    },
    {
      "name": "p4-does-not-import-other-prototypes",
      "severity": "error",
      "from": { "path": "^prototypes/p4-" },
      "to": { "path": "^prototypes/(p1-|p2-|p3-)" }
    },
    {
      "name": "production-does-not-import-tests",
      "severity": "error",
      "from": { "pathNot": "(\\.test|\\.type-test)\\.ts$" },
      "to": { "path": "(\\.test|\\.type-test)\\.ts$" }
    }
  ],
  "options": {
    "tsConfig": { "fileName": "tsconfig.json" },
    "doNotFollow": { "path": "node_modules" }
  }
}
```

Create `vitest.config.ts`:

```ts
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["packages/**/*.test.ts", "prototypes/**/*.test.ts", "tooling/**/*.test.ts"],
    testTimeout: 15_000,
    hookTimeout: 15_000,
    sequence: { concurrent: false },
  },
});
```

- [ ] **Step 5: Install and run the initial gate**

Add these lines to `.gitignore`:

```gitignore
.build/
.pnpm-store/
artifacts/stage0/
docs/prototypes/evidence/*.tmp
```

Run: `pnpm install --frozen-lockfile=false`

Expected: `pnpm-lock.yaml` is created with the exact versions from `package.json`.

Run: `pnpm check`

Expected: exit code `0`; Vitest reports no test files and `--passWithNoTests` keeps the initial scaffold green.

- [ ] **Step 6: Commit the strict workspace**

```bash
git add package.json pnpm-lock.yaml pnpm-workspace.yaml .npmrc tsconfig.base.json tsconfig.json tsconfig.typecheck.json tsconfig.build.json biome.json .dependency-cruiser.json vitest.config.ts .gitignore packages/.gitkeep prototypes/.gitkeep tooling/.gitkeep
git commit -m "build: establish strict TypeScript workspace"
```

### Task 2: Enforce type-safety policy as executable code

**Files:**
- Create: `tooling/quality/check-policy.ts`
- Create: `tooling/quality/check-policy.test.ts`
- Modify: `package.json`

**Interfaces:**
- Consumes: TypeScript compiler API and root `tsconfig.base.json`.
- Produces: `inspectSource(filePath: string, sourceText: string): readonly PolicyViolation[]` and `checkRepository(root: string): readonly PolicyViolation[]`.

- [ ] **Step 1: Write the failing policy tests**

Create `tooling/quality/check-policy.test.ts`:

```ts
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { checkRepository, inspectSource } from "./check-policy.js";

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
    expect(inspectSource("src/value.ts", source).map((item) => item.rule)).toContain("ts-expect-error-outside-type-test");
  });
});

describe("checkRepository", () => {
  it("rejects package compiler overrides and non-TypeScript implementation files", () => {
    const root = mkdtempSync(join(tmpdir(), "sssf-policy-"));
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
});
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `pnpm vitest run tooling/quality/check-policy.test.ts`

Expected: FAIL because `tooling/quality/check-policy.ts` does not exist.

- [ ] **Step 3: Implement the policy scanner**

Create `tooling/quality/check-policy.ts`:

```ts
import { readdirSync, readFileSync } from "node:fs";
import { extname, join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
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

const TsConfigSchema = z
  .object({
    extends: z.string().optional(),
    compilerOptions: z.record(z.string(), z.unknown()).optional(),
  })
  .loose();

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
  const sourceFile = ts.createSourceFile(filePath, sourceText, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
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
    if (
      (ts.isAsExpression(node) || ts.isTypeAssertionExpression(node)) &&
      (ts.isAsExpression(node.expression) || ts.isTypeAssertionExpression(node.expression))
    ) {
      violations.push(
        violation(sourceFile, filePath, node, "double-assertion", "Double assertions are forbidden."),
      );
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
    if (comment.includes("@ts-expect-error") && !filePath.endsWith(".type-test.ts")) {
      violations.push({
        file: filePath,
        ...point,
        rule: "ts-expect-error-outside-type-test",
        message: "@ts-expect-error is restricted to *.type-test.ts.",
      });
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
  for (const flag of REQUIRED_FLAGS) {
    if (parsed.compilerOptions?.[flag] === false) {
      violations.push({ file: shown, line: 1, column: 1, rule: "compiler-option-disabled", message: `${flag} cannot be disabled.` });
    }
    if (shown === "tsconfig.base.json" && parsed.compilerOptions?.[flag] !== true) {
      violations.push({ file: shown, line: 1, column: 1, rule: "compiler-option-missing", message: `${flag} must be true.` });
    }
  }
  return violations;
}

export function checkRepository(root: string): readonly PolicyViolation[] {
  const absoluteRoot = resolve(root);
  const candidates = ["packages", "prototypes", "tooling"]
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
    join(absoluteRoot, "tsconfig.base.json"),
    join(absoluteRoot, "tsconfig.json"),
    join(absoluteRoot, "tsconfig.typecheck.json"),
    join(absoluteRoot, "tsconfig.build.json"),
    ...candidates,
  ];
  return files.flatMap((file) => {
    const shown = relative(absoluteRoot, file);
    if (file.endsWith(".json") && file.split("/").at(-1)?.startsWith("tsconfig")) return inspectTsConfig(absoluteRoot, file);
    if ([".js", ".cjs", ".mjs", ".py", ".sh"].includes(extname(file))) {
      return [{ file: shown, line: 1, column: 1, rule: "non-typescript-implementation", message: "First-party executable code must be TypeScript." }];
    }
    if (file.endsWith(".ts") || file.endsWith(".tsx")) return inspectSource(shown, readFileSync(file, "utf8"));
    return [];
  });
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const violations = checkRepository(process.cwd());
  for (const item of violations) console.error(`${item.file}:${item.line}:${item.column} ${item.rule} ${item.message}`);
  if (violations.length > 0) process.exitCode = 1;
}
```

- [ ] **Step 4: Wire the scanner into the root gate and make tests pass**

Change these `package.json` scripts:

```json
{
  "scripts": {
    "lint": "biome lint --error-on-warnings packages prototypes tooling vitest.config.ts && tsx tooling/quality/check-policy.ts",
    "lint:imports": "depcruise --config .dependency-cruiser.json packages prototypes tooling vitest.config.ts",
    "test": "vitest run"
  }
}
```

Run: `pnpm vitest run tooling/quality/check-policy.test.ts`

Expected: PASS, `6 tests passed`.

Run: `pnpm check`

Expected: exit code `0` with no TypeScript, Biome, dependency or build warnings.

- [ ] **Step 5: Commit the executable quality policy**

```bash
git add package.json tooling/quality/check-policy.ts tooling/quality/check-policy.test.ts
git commit -m "build: enforce TypeScript safety policy"
```

### Task 3: Add the prototype evidence kit

**Files:**
- Create: `packages/prototype-kit/package.json`
- Create: `packages/prototype-kit/tsconfig.json`
- Create: `packages/prototype-kit/src/canonical.ts`
- Create: `packages/prototype-kit/src/files.ts`
- Create: `packages/prototype-kit/src/process.ts`
- Create: `packages/prototype-kit/src/evidence.ts`
- Create: `packages/prototype-kit/src/provenance.ts`
- Create: `packages/prototype-kit/src/index.ts`
- Create: `packages/prototype-kit/test/prototype-kit.test.ts`

**Interfaces:**
- Produces: `canonicalJson`, `sha256`, `createFixtureRoot`, `runCommand`, `EvidenceReportSchema`, `writeEvidenceReport`, and `readEvidenceReport`.
- Consumers: all four prototype packages and the evidence verifier.

- [ ] **Step 1: Create package metadata and a failing evidence test**

Create `packages/prototype-kit/package.json`:

```json
{
  "name": "@sssf/prototype-kit",
  "version": "0.0.0",
  "private": true,
  "type": "module",
  "exports": "./src/index.ts",
  "dependencies": {
    "zod": "4.4.3"
  }
}
```

Create `packages/prototype-kit/tsconfig.json`:

```json
{
  "extends": "../../tsconfig.base.json",
  "compilerOptions": { "noEmit": true },
  "include": ["src/**/*.ts", "test/**/*.ts"]
}
```

Create `packages/prototype-kit/test/prototype-kit.test.ts`:

```ts
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  canonicalJson,
  createFixtureRoot,
  EvidenceReportSchema,
  readEvidenceReport,
  runCommand,
  sha256,
  writeEvidenceReport,
} from "../src/index.js";

describe("prototype kit", () => {
  it("canonicalizes objects before hashing", () => {
    expect(canonicalJson({ z: 1, a: [2, { y: true, x: false }] })).toBe('{"a":[2,{"x":false,"y":true}],"z":1}');
    expect(sha256("same")).toMatch(/^[a-f0-9]{64}$/u);
  });

  it("creates isolated roots and executes commands without a shell", async () => {
    const first = createFixtureRoot("p1");
    const second = createFixtureRoot("p1");
    expect(first).not.toBe(second);
    const result = await runCommand(process.execPath, ["-e", "process.stdout.write('ok')"], { cwd: first });
    expect(result).toMatchObject({ exitCode: 0, stdout: "ok", stderr: "" });
  });

  it("writes and parses evidence atomically", () => {
    const root = createFixtureRoot("evidence");
    const file = `${root}/p1.json`;
    const report = EvidenceReportSchema.parse({
      schemaVersion: 1,
      prototype: "p1",
      runId: "00000000-0000-4000-8000-000000000001",
      commitSha: "a".repeat(40),
      startedAt: "2026-08-06T00:00:00.000Z",
      finishedAt: "2026-08-06T00:00:01.000Z",
      provenance: {
        policySha256: "b".repeat(64),
        lockfileSha256: "c".repeat(64),
        toolchain: {
          node: "v26.5.1",
          pnpm: "11.20.0",
          typescript: "5.9.3",
          biome: "2.5.6",
          dependencyCruiser: "18.1.1",
          vitest: "4.1.10"
        },
        environment: { platform: "darwin", arch: "arm64", osRelease: "25.4.0", git: "2.50.1" }
      },
      commands: [],
      assertions: [{ name: "example", passed: true, detail: "verified" }],
      artifacts: [],
      status: "passed"
    });
    writeEvidenceReport(file, report);
    expect(existsSync(`${file}.tmp`)).toBe(false);
    expect(readEvidenceReport(file)).toEqual(report);
    expect(readFileSync(file, "utf8")).toContain('"status": "passed"');
    writeFileSync(`${root}/invalid.json`, "{}");
    expect(() => readEvidenceReport(`${root}/invalid.json`)).toThrow();
  });
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `pnpm vitest run packages/prototype-kit/test/prototype-kit.test.ts`

Expected: FAIL because `packages/prototype-kit/src/index.ts` does not exist.

- [ ] **Step 3: Implement canonicalization, filesystem and process helpers**

Create `packages/prototype-kit/src/canonical.ts`:

```ts
import { createHash } from "node:crypto";

function normalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(normalize);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, item]) => [key, normalize(item)]),
    );
  }
  return value;
}

export function canonicalJson(value: unknown): string {
  return JSON.stringify(normalize(value));
}

export function sha256(value: string | Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}
```

Create `packages/prototype-kit/src/files.ts`:

```ts
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export function createFixtureRoot(name: string): string {
  const safeName = name.replaceAll(/[^a-z0-9-]/giu, "-");
  return mkdtempSync(join(tmpdir(), `sssf-stage0-${safeName}-`));
}
```

Create `packages/prototype-kit/src/process.ts`:

```ts
import { spawn } from "node:child_process";
import { performance } from "node:perf_hooks";

export interface CommandOptions {
  readonly cwd: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly timeoutMs?: number;
}

export interface CommandResult {
  readonly command: string;
  readonly args: readonly string[];
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly durationMs: number;
}

export async function runCommand(
  command: string,
  args: readonly string[],
  options: CommandOptions,
): Promise<CommandResult> {
  const started = performance.now();
  return await new Promise((resolve, reject) => {
    const child = spawn(command, [...args], {
      cwd: options.cwd,
      env: { ...process.env, ...options.env },
      shell: false,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
    const timeout = setTimeout(() => child.kill("SIGKILL"), options.timeoutMs ?? 30_000);
    child.once("error", reject);
    child.once("close", (code, signal) => {
      clearTimeout(timeout);
      resolve({
        command,
        args,
        exitCode: code ?? (signal === null ? 1 : 128),
        stdout,
        stderr,
        durationMs: Math.round(performance.now() - started),
      });
    });
  });
}
```

- [ ] **Step 4: Implement the evidence schema and atomic writer**

Create `packages/prototype-kit/src/evidence.ts`:

```ts
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { z } from "zod";

export const PrototypeIdSchema = z.enum(["p1", "p2", "p3", "p4"]);
export const EvidenceProvenanceSchema = z.object({
  policySha256: z.string().regex(/^[a-f0-9]{64}$/u),
  lockfileSha256: z.string().regex(/^[a-f0-9]{64}$/u),
  toolchain: z.object({
    node: z.string().min(1),
    pnpm: z.string().min(1),
    typescript: z.string().min(1),
    biome: z.string().min(1),
    dependencyCruiser: z.string().min(1),
    vitest: z.string().min(1),
  }),
  environment: z.object({
    platform: z.string().min(1),
    arch: z.string().min(1),
    osRelease: z.string().min(1),
    git: z.string().min(1),
  }),
});
export const EvidenceReportSchema = z.object({
  schemaVersion: z.literal(1),
  prototype: PrototypeIdSchema,
  runId: z.uuid(),
  commitSha: z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u),
  startedAt: z.iso.datetime(),
  finishedAt: z.iso.datetime(),
  provenance: EvidenceProvenanceSchema,
  commands: z.array(z.object({
    command: z.string().min(1),
    args: z.array(z.string()),
    exitCode: z.number().int(),
    durationMs: z.number().int().nonnegative(),
    stdoutSha256: z.string().regex(/^[a-f0-9]{64}$/u),
    stderrSha256: z.string().regex(/^[a-f0-9]{64}$/u),
  })),
  assertions: z.array(z.object({ name: z.string().min(1), passed: z.boolean(), detail: z.string().min(1) })).min(1),
  artifacts: z.array(z.object({ path: z.string().min(1), sha256: z.string().regex(/^[a-f0-9]{64}$/u) })),
  status: z.enum(["passed", "failed"]),
});

export type EvidenceReport = z.infer<typeof EvidenceReportSchema>;
export type EvidenceProvenance = z.infer<typeof EvidenceProvenanceSchema>;

export function writeEvidenceReport(path: string, report: EvidenceReport): void {
  const parsed = EvidenceReportSchema.parse(report);
  const temporary = `${path}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(parsed, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  renameSync(temporary, path);
}

export function readEvidenceReport(path: string): EvidenceReport {
  return EvidenceReportSchema.parse(JSON.parse(readFileSync(path, "utf8")) as unknown);
}
```

Create `packages/prototype-kit/src/provenance.ts`. `collectEvidenceProvenance(root)` must hash canonical `{path, sha256}` entries for `tsconfig.base.json`, `biome.json`, `.dependency-cruiser.json` and `tooling/quality/check-policy.ts`; hash `pnpm-lock.yaml` separately; obtain actual tool versions using no-shell commands (`node --version`, `pnpm --version`, `pnpm exec tsc --version`, `pnpm exec biome --version`, `pnpm exec depcruise --version`, `pnpm exec vitest --version`, `git --version`); and read `platform`, `arch` and OS release from Node. Parse each version with a Zod schema and return `EvidenceProvenanceSchema.parse(...)`. Missing policy, lockfile or tool output is a hard error.

Create `packages/prototype-kit/src/index.ts`:

```ts
export * from "./canonical.js";
export * from "./evidence.js";
export * from "./files.js";
export * from "./process.js";
export * from "./provenance.js";
```

- [ ] **Step 5: Verify and commit the prototype kit**

Run: `pnpm install --frozen-lockfile`

Run: `pnpm vitest run packages/prototype-kit/test/prototype-kit.test.ts`

Expected: PASS, `3 tests passed`.

Run: `pnpm check`

Expected: exit code `0`.

```bash
git add packages/prototype-kit pnpm-lock.yaml
git commit -m "feat: add architecture prototype evidence kit"
```

### Task 4: Add aggregate evidence verification

**Files:**
- Create: `tooling/prototypes/verify-evidence.ts`
- Create: `tooling/prototypes/verify-evidence.test.ts`
- Create: `docs/prototypes/evidence/README.md`
- Modify: `package.json`

**Interfaces:**
- Consumes: four `EvidenceReport` files and Git history.
- Produces: `validateEvidenceSet(reports, changedPaths): readonly string[]` and root command `pnpm prototypes:verify`.

- [ ] **Step 1: Write the failing aggregate verifier test**

Create `tooling/prototypes/verify-evidence.test.ts`:

```ts
import { describe, expect, it } from "vitest";
import type { EvidenceReport } from "@sssf/prototype-kit";
import { validateEvidenceSet } from "./verify-evidence.js";

const provenance: EvidenceReport["provenance"] = {
  policySha256: "a".repeat(64),
  lockfileSha256: "b".repeat(64),
  toolchain: { node: "v26.5.1", pnpm: "11.20.0", typescript: "5.9.3", biome: "2.5.6", dependencyCruiser: "18.1.1", vitest: "4.1.10" },
  environment: { platform: "darwin", arch: "arm64", osRelease: "25.4.0", git: "2.50.1" },
};

function report(prototype: EvidenceReport["prototype"], status: EvidenceReport["status"] = "passed"): EvidenceReport {
  return {
    schemaVersion: 1,
    prototype,
    runId: `00000000-0000-4000-8000-00000000000${prototype.slice(1)}`,
    commitSha: prototype.slice(1).repeat(40),
    startedAt: "2026-08-06T00:00:00.000Z",
    finishedAt: "2026-08-06T00:00:01.000Z",
    provenance,
    commands: [],
    assertions: [{ name: "complete", passed: status === "passed", detail: status }],
    artifacts: [],
    status,
  };
}

describe("validateEvidenceSet", () => {
  it("accepts four passing, fresh reports", () => {
    expect(validateEvidenceSet([report("p1"), report("p2"), report("p3"), report("p4")], new Map(), provenance)).toEqual([]);
  });

  it("rejects missing, failed, duplicate, or stale reports", () => {
    const reports = [report("p1"), report("p1"), report("p2", "failed"), report("p3")];
    const changed = new Map<EvidenceReport["prototype"], readonly string[]>([["p3", ["prototypes/p3-git/src/index.ts"]]]);
    expect(validateEvidenceSet(reports, changed, provenance)).toEqual(
      expect.arrayContaining(["duplicate evidence for p1", "p2 evidence failed", "missing evidence for p4", "p3 evidence is stale"]),
    );
  });
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `pnpm vitest run tooling/prototypes/verify-evidence.test.ts`

Expected: FAIL because `verify-evidence.ts` does not exist.

- [ ] **Step 3: Implement aggregate validation and the CLI**

Create `tooling/prototypes/verify-evidence.ts`:

```ts
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { canonicalJson, collectEvidenceProvenance, readEvidenceReport, runCommand, type EvidenceProvenance, type EvidenceReport } from "@sssf/prototype-kit";

const IDS = ["p1", "p2", "p3", "p4"] as const;

export function validateEvidenceSet(
  reports: readonly EvidenceReport[],
  changedPaths: ReadonlyMap<EvidenceReport["prototype"], readonly string[]>,
  currentProvenance: EvidenceProvenance,
): readonly string[] {
  const errors: string[] = [];
  for (const id of IDS) {
    const matches = reports.filter((report) => report.prototype === id);
    if (matches.length === 0) errors.push(`missing evidence for ${id}`);
    if (matches.length > 1) errors.push(`duplicate evidence for ${id}`);
    const current = matches[0];
    if (current?.status === "failed") errors.push(`${id} evidence failed`);
    if (current !== undefined && canonicalJson(current.provenance) !== canonicalJson(currentProvenance)) errors.push(`${id} evidence provenance differs from the current policy, lockfile, toolchain, or environment`);
    if ((changedPaths.get(id)?.length ?? 0) > 0) errors.push(`${id} evidence is stale`);
  }
  return errors;
}

async function main(): Promise<void> {
  const root = process.cwd();
  const reports = IDS.map((id) => resolve(root, "docs", "prototypes", "evidence", `${id}.json`))
    .filter(existsSync)
    .map(readEvidenceReport);
  const changed = new Map<EvidenceReport["prototype"], readonly string[]>();
  const currentProvenance = await collectEvidenceProvenance(root);
  for (const report of reports) {
    const result = await runCommand("git", ["diff", "--name-only", `${report.commitSha}..HEAD`, "--", `:(glob)prototypes/${report.prototype}-*/**`, "packages/prototype-kit", "tooling/quality", "package.json", "pnpm-lock.yaml", "tsconfig.base.json", "biome.json", ".dependency-cruiser.json"], { cwd: root });
    if (result.exitCode !== 0) throw new Error(result.stderr);
    changed.set(report.prototype, result.stdout.split("\n").filter((line) => line.length > 0));
  }
  const errors = validateEvidenceSet(reports, changed, currentProvenance);
  for (const error of errors) console.error(error);
  if (errors.length > 0) process.exitCode = 1;
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
```

- [ ] **Step 4: Document the evidence directory and add the command**

Create `docs/prototypes/evidence/README.md`:

```markdown
# 阶段 0 架构原型证据

`p1.json` 到 `p4.json` 是首次通过对应原型后提交的脱敏证据摘要。原始日志保存在被 Git 忽略的 `artifacts/stage0/<prototype>/<runId>/`。

每份摘要必须绑定产生证据的稳定提交。修改对应原型、`packages/prototype-kit`、质量策略或锁文件会使证据过期，必须重新运行原型。

聚合验证命令：`pnpm prototypes:verify`。
```

Add this script to `package.json`:

```json
{
  "scripts": {
    "prototypes:verify": "tsx tooling/prototypes/verify-evidence.ts"
  }
}
```

- [ ] **Step 5: Verify and commit the evidence verifier**

Run: `pnpm vitest run tooling/prototypes/verify-evidence.test.ts`

Expected: PASS, `2 tests passed`.

Run: `pnpm check`

Expected: exit code `0`. Do not run `pnpm prototypes:verify` yet; P1–P4 evidence does not exist until their independent plans complete.

```bash
git add package.json tooling/prototypes docs/prototypes/evidence/README.md
git commit -m "feat: add prototype evidence verification"
```
