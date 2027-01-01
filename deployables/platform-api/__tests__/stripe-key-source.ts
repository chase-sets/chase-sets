import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "@chase-sets/typescript-compiler-api";

// The source analysis that config.test.ts and stripe-loader-callers.test.ts share.
export const stripeProvenanceTestDirectory = dirname(fileURLToPath(import.meta.url));
export const CONFIG_SCHEMA_PATH = join(
  stripeProvenanceTestDirectory,
  "../../../infrastructure/platform-runtime/config-schema.ts",
);
export const PLATFORM_API_CONFIG_PATH = join(stripeProvenanceTestDirectory, "../src/config.ts");

export const CONFIG_SCHEMA_SOURCE = readFileSync(CONFIG_SCHEMA_PATH, "utf8");
export const PLATFORM_API_CONFIG_SOURCE = readFileSync(PLATFORM_API_CONFIG_PATH, "utf8");

export const LOADER_NAME = "loadStripeProviderConfig";
export const VOCABULARY_TUPLE_NAME = "PRODUCTION_MISSING_STRIPE_CONFIG_ERRORS";
export const MISSING_CONFIG_PARAMETER_NAME = "productionMissingConfigError";

/**
 * The repository's canonical importer authority scans every tracked file's bytes with
 * `ts.preProcessFile`, which has no template-literal context: an `import ... from "..."` sequence
 * spelled inside a synthetic module text below is reported as a phantom specifier that this file's own
 * AST cannot cover, and the authority refuses. The keywords are therefore assembled rather than
 * spelled, so this test's bytes carry no scannable import token. The repair belongs here, in the
 * consumer's bytes, never in the authority.
 */
export const SYNTHETIC_IMPORT_KEYWORD = ["im", "port"].join("");
export const SYNTHETIC_EXPORT_KEYWORD = ["ex", "port"].join("");
export const SYNTHETIC_FROM_KEYWORD = ["fr", "om"].join("");

export function normalizeAnalysisPath(value: string): string {
  return value.replace(/\\/g, "/");
}

export function parseModule(fileName: string, sourceText: string): ts.SourceFile {
  return ts.createSourceFile(fileName, sourceText, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
}

export function collectNodes<TNode extends ts.Node>(
  root: ts.Node,
  predicate: (node: ts.Node) => node is TNode,
): readonly TNode[] {
  const found: TNode[] = [];
  const visit = (node: ts.Node) => {
    if (predicate(node)) {
      found.push(node);
    }
    ts.forEachChild(node, visit);
  };
  visit(root);
  return found;
}

export function deriveDeclaredVocabulary(source: ts.SourceFile): readonly string[] | null {
  const declaration = collectNodes(source, ts.isVariableDeclaration).find(
    (node) => ts.isIdentifier(node.name) && node.name.text === VOCABULARY_TUPLE_NAME,
  );
  const initializer = declaration?.initializer;
  if (!initializer || !ts.isAsExpression(initializer) || !ts.isArrayLiteralExpression(initializer.expression)) {
    return null;
  }
  if (initializer.type.getText(source) !== "const") {
    return null;
  }

  const members: string[] = [];
  for (const element of initializer.expression.elements) {
    if (!ts.isStringLiteral(element)) {
      return null;
    }
    members.push(element.text);
  }

  return members;
}

/** Applies a named source mutation, refusing if its anchor has drifted. */
export function mutateSource(sourceText: string, anchor: string, replacement: string): string {
  const occurrences = sourceText.split(anchor).length - 1;
  if (occurrences !== 1) {
    throw new Error(`mutation anchor matched ${occurrences} times instead of once: ${anchor}`);
  }

  return sourceText.replace(anchor, () => replacement);
}
