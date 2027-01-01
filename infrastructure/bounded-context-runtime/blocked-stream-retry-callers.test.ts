import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { expect, it } from "vitest";
import ts from "@chase-sets/typescript-compiler-api";

type TsNode = Parameters<typeof ts.forEachChild>[0];
type TsSourceFile = ReturnType<typeof ts.createSourceFile>;

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");

it("keeps the two blocked-stream retries to one production caller each", () => {
  expect(trackedProductionCallers("retryProjectionBlockedStream")).toEqual([
    "infrastructure/platform-runtime/worker.ts",
  ]);
  expect(trackedProductionCallers("retryLocalProjectionBlockedStream")).toEqual([
    "bounded-contexts/catalog/features/reference-data/api/seed.ts",
  ]);
});

function parseTypeScript(relativePath: string, source: string): TsSourceFile {
  return ts.createSourceFile(relativePath, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
}

function collectNodes(sourceFile: TsSourceFile, predicate: (node: TsNode) => boolean): TsNode[] {
  const nodes: TsNode[] = [];
  const visit = (node: TsNode): void => {
    if (predicate(node)) {
      nodes.push(node);
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return nodes;
}

function trackedProductionCallers(targetName: string): string[] {
  const files = execFileSync("git", ["grep", "-l", "-z", "-F", targetName, "--", "*.ts"], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    windowsHide: true,
  })
    .split("\0")
    .filter(Boolean)
    .map((relativePath) => relativePath.replaceAll("\\", "/"))
    .filter(
      (relativePath) =>
        !relativePath.endsWith(".test.ts") && !relativePath.endsWith(".d.ts") && !relativePath.includes("/tests/"),
    );

  return files
    .filter((relativePath) => {
      const sourceFile = parseTypeScript(relativePath, readFileSync(path.join(REPO_ROOT, relativePath), "utf8"));
      return (
        collectNodes(
          sourceFile,
          (node) =>
            ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === targetName,
        ).length > 0
      );
    })
    .sort();
}
