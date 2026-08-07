import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { isAbsolute, join, normalize } from "node:path";
import ts from "typescript";
import { z } from "zod";

const AbsolutePathSchema = z.string().min(1).refine(
  (path) => isAbsolute(path) && normalize(path) === path,
  "Expected an absolute normalized path.",
);
const FreshRunnerOptionsSchema = z
  .object({
    sourcePath: AbsolutePathSchema,
    temporaryRoot: AbsolutePathSchema,
  })
  .strict();

export interface FreshRunnerOptions {
  readonly sourcePath: string;
  readonly temporaryRoot: string;
}

export async function withFreshAttackRunner<T>(
  input: FreshRunnerOptions,
  consume: (runnerPath: string) => Promise<T>,
): Promise<T> {
  const options = FreshRunnerOptionsSchema.parse(input);
  const [sourcePath, temporaryRoot] = await Promise.all([
    realpath(options.sourcePath),
    realpath(options.temporaryRoot),
  ]);
  if (sourcePath !== options.sourcePath || temporaryRoot !== options.temporaryRoot) {
    throw new Error("Fresh runner paths must be canonical.");
  }
  const directory = await mkdtemp(join(temporaryRoot, "sssf-stage0-p2-runner-"));
  try {
    const transpiled = ts.transpileModule(await readFile(sourcePath, "utf8"), {
      compilerOptions: {
        isolatedModules: true,
        module: ts.ModuleKind.ESNext,
        newLine: ts.NewLineKind.LineFeed,
        sourceMap: false,
        target: ts.ScriptTarget.ES2024,
      },
      fileName: sourcePath,
      reportDiagnostics: true,
    });
    if (transpiled.diagnostics?.some(({ category }) => category === ts.DiagnosticCategory.Error) === true) {
      throw new Error("Current attack runner source could not be transpiled.");
    }
    const runnerPath = join(directory, "attack-runner.js");
    await writeFile(runnerPath, transpiled.outputText, { encoding: "utf8", flag: "wx", mode: 0o444 });
    return await consume(runnerPath);
  } finally {
    await rm(directory, { force: true, recursive: true });
  }
}
