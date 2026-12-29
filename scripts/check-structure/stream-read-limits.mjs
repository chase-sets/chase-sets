import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import ts from "@chase-sets/typescript-compiler-api";

const streamReads = new Set(["readStream", "readStreamInTransaction"]);
const testSupportFile = /(?:[.-]test-support|-test-harness|\.test-data)\.tsx?$/;

/**
 * An event store returns at most one page per read and picks the page size itself when the request has no `limit`, so
 * a read without one looks like the whole history but is not. Production code states its limit, or hands on the request
 * it was given. Whole histories go through `readCompleteStream`.
 */
export function findStreamReadLimitViolations({ relativeFile, content, repoRoot }) {
  if (testSupportFile.test(relativeFile) || !content.includes("readStream")) return [];

  const source = ts.createSourceFile(
    relativeFile,
    content,
    ts.ScriptTarget.Latest,
    true,
    relativeFile.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );
  const violations = [];
  const report = (position, message) =>
    violations.push({ line: source.getLineAndCharacterOfPosition(position).line + 1, message });

  const visit = (node) => {
    if (ts.isCallExpression(node) && streamReads.has(calledName(node.expression))) {
      for (const request of requestLiterals(node.arguments.at(-1))) {
        const problem = requestProblem(request);
        if (problem) report(node.getStart(source), problem);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);

  for (const pointer of content.matchAll(/@stream-read-contract\s+(\S+)/g)) {
    const problem = contractTestProblem({ repoRoot, relativeFile, test: pointer[1] });
    if (problem) report(pointer.index, problem);
  }
  return violations;
}

function calledName(callee) {
  if (ts.isNonNullExpression(callee)) return calledName(callee.expression);
  if (ts.isIdentifier(callee)) return callee.text;
  if (ts.isPropertyAccessExpression(callee)) return callee.name.text;
  if (ts.isElementAccessExpression(callee) && ts.isStringLiteralLike(callee.argumentExpression)) {
    return callee.argumentExpression.text;
  }
  return undefined;
}

/** The object literals an argument can evaluate to. Any other expression is a request built elsewhere and handed on. */
function requestLiterals(argument) {
  if (!argument) return [];
  if (ts.isObjectLiteralExpression(argument)) return [argument];
  if (ts.isIdentifier(argument)) return requestLiterals(constantValue(argument));
  if (ts.isConditionalExpression(argument)) {
    return [...requestLiterals(argument.whenTrue), ...requestLiterals(argument.whenFalse)];
  }
  if (ts.isBinaryExpression(argument)) {
    return [...requestLiterals(argument.left), ...requestLiterals(argument.right)];
  }
  if (ts.isParenthesizedExpression(argument) || ts.isAsExpression(argument) || ts.isSatisfiesExpression(argument)) {
    return requestLiterals(argument.expression);
  }
  return [];
}

/** The value of the `const` an identifier names in the same file, unless a parameter of the same name hides it. */
function constantValue(identifier) {
  for (let scope = identifier.parent; scope; scope = scope.parent) {
    if (scope.parameters?.some(({ name }) => name.getText().match(/\w+/g)?.includes(identifier.text))) return undefined;
    if (!ts.isBlock(scope) && !ts.isSourceFile(scope)) continue;
    for (const { declarationList } of scope.statements.filter(ts.isVariableStatement)) {
      const declaration = declarationList.declarations.find(({ name }) => name.getText() === identifier.text);
      if (declaration) return declarationList.flags & ts.NodeFlags.Const ? declaration.initializer : undefined;
    }
  }
  return undefined;
}

/** Whether a request states a limit and whether it hands on a request from elsewhere, by itself or through a spread. */
function describeRequest(request) {
  const described = { hasLimit: false, handsOnRequest: false };
  for (const property of request.properties) {
    if (ts.isSpreadAssignment(property)) {
      const parts = requestLiterals(property.expression).map(describeRequest);
      described.hasLimit ||= parts.length > 0 && parts.every((part) => part.hasLimit);
      described.handsOnRequest ||=
        parts.length > 0 ? parts.some((part) => part.handsOnRequest) : ts.isIdentifier(property.expression);
    } else if (property.name && propertyName(property.name) === "limit") {
      described.hasLimit = property.initializer?.getText() !== "undefined";
    }
  }
  return described;
}

function requestProblem(request) {
  const { hasLimit, handsOnRequest } = describeRequest(request);
  if (handsOnRequest && hasLimit) {
    return "stream read replaces the limit of the request it hands on, so its caller takes a short page for the end of the history; pass the request unchanged";
  }
  if (!handsOnRequest && !hasLimit) {
    return "stream read has no limit and returns only the first page; use readCompleteStream for a whole history or state the limit";
  }
  return undefined;
}

function propertyName(name) {
  return ts.isIdentifier(name) || ts.isStringLiteralLike(name) ? name.text : undefined;
}

function contractTestProblem({ repoRoot, relativeFile, test }) {
  if (!/\.test\.tsx?$/.test(test) || !existsSync(path.join(repoRoot, test))) {
    return `stream read contract test does not exist: ${test}`;
  }
  if (!readFileSync(path.join(repoRoot, test), "utf8").includes(relativeFile)) {
    return `stream read contract test does not name this file: ${test}`;
  }
  return undefined;
}
