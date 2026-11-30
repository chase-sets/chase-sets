// A platform policy is only operator-tunable if an operator can author a
// document for it, and the platform policy console is the generic authoring
// surface: it answers 404 for any policy key that is not in its registry.
// This guard fails when a `definePolicy` declaration is neither registered in
// that registry nor on the reviewed exception list
// (scripts/check-structure/policy-console-registration-exceptions.mjs). See
// docs/architecture/platform-policy-conventions.md.
//
//   - A declaration is `definePolicy`, then an optional type-argument list
//     read with balanced angle brackets across lines, then `(`. Its symbol is
//     the constant the call initializes (annotated or not) or the enclosing
//     factory function. A call in any other shape fails closed, and so does
//     any use of the name that is not a direct call (an alias, a renamed
//     import, an optional call): only prose in a comment, a plain
//     import/export specifier, `typeof definePolicy` and the function's own
//     definition pass unread.
//   - Registration follows the owner factories the API actually passes to
//     `createApiHost`, plus Platform Operations' `ownPolicyDefinitions`.
//     Each entry must directly import the owning context's declaration.
//     A mention in an unused export, public source or resolver does not count.

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import ts from "@chase-sets/typescript-compiler-api";
import { GIT_LISTING_MAX_BUFFER } from "../lib/git-listing.mjs";
import { policyConsoleRegistrationExceptions } from "./policy-console-registration-exceptions.mjs";

export const policyConsoleCrossContextRegistrationFile = "deployables/platform-api/src/app.ts";
export const policyConsoleOwnRegistrationFile =
  "bounded-contexts/platform-operations/support/runtime-support/services.ts";

const exceptionListFile = "scripts/check-structure/policy-console-registration-exceptions.mjs";
const identifierPattern = "[A-Za-z_$][\\w$]*";
const testPathPattern = /(^|\/)(?:__tests__|tests|fixtures|test-fixtures|test-support)(\/|$)/;
const testSupportFileNamePattern = /(?:^|[/-])test-support\.(?:ts|tsx|mts|cts)$/;

export function isPolicyDeclarationGuardedFile(relativePath) {
  const normalized = relativePath.replaceAll("\\", "/");
  if (!/\.(?:ts|tsx|mts|cts)$/.test(normalized)) return false;
  if (/\.d\.(?:ts|mts|cts)$/.test(normalized)) return false;
  if (/\.(?:test|spec)\.(?:ts|tsx|mts|cts)$/.test(normalized)) return false;
  if (testPathPattern.test(normalized)) return false;
  if (testSupportFileNamePattern.test(normalized)) return false;
  return true;
}

function lineAt(content, index) {
  let line = 1;
  for (
    let cursor = content.indexOf("\n");
    cursor !== -1 && cursor < index;
    cursor = content.indexOf("\n", cursor + 1)
  ) {
    line += 1;
  }
  return line;
}

function skipWhitespace(content, index) {
  let cursor = index;
  while (cursor < content.length && /\s/.test(content[cursor])) cursor += 1;
  return cursor;
}

function hasOpenQuote(text) {
  return ['"', "'", "`"].some((quote) => text.split(quote).length % 2 === 0);
}

// A mention in prose is not a call. Only a comment that provably holds the
// match is skipped; anything else is read as code.
function isCommentMention(content, index) {
  const lineStart = content.lastIndexOf("\n", index - 1) + 1;
  const before = content.slice(lineStart, index);
  if (/^\s*\*/.test(before)) return true;
  const blockOpen = before.lastIndexOf("/*");
  if (blockOpen !== -1 && !before.includes("*/", blockOpen)) return true;
  for (let at = before.indexOf("//"); at !== -1; at = before.indexOf("//", at + 2)) {
    if (!hasOpenQuote(before.slice(0, at))) return true;
  }
  return false;
}

// Reads `<...>` from its opening bracket and returns the index after the
// matching close, or -1 when the list never closes. `=>` inside a function
// type is not a closing bracket.
function readTypeArguments(content, openIndex) {
  let depth = 0;
  for (let cursor = openIndex; cursor < content.length; cursor += 1) {
    const character = content[cursor];
    if (character === "<") depth += 1;
    if (character === ">" && content[cursor - 1] !== "=") {
      depth -= 1;
      if (depth === 0) return cursor + 1;
    }
  }
  return -1;
}

// Reads a type annotation from just after its `:` and returns the index of
// the `=` that ends it, or -1 when there is none before `limit`.
function readTypeAnnotation(content, startIndex, limit) {
  let depth = 0;
  for (let cursor = startIndex; cursor < limit; cursor += 1) {
    const character = content[cursor];
    if (character === "=" && content[cursor + 1] === ">") {
      cursor += 1;
      continue;
    }
    if ("<({[".includes(character)) depth += 1;
    if (">)}]".includes(character)) depth -= 1;
    if (character === "=" && depth === 0) return cursor;
  }
  return -1;
}

function constantSymbolAt(content, callIndex) {
  const declarations = [...content.slice(0, callIndex).matchAll(new RegExp(`\\bconst\\s+(${identifierPattern})`, "g"))];
  const nearest = declarations.at(-1);
  if (!nearest) return null;

  let cursor = skipWhitespace(content, nearest.index + nearest[0].length);
  if (content[cursor] === ":") {
    cursor = readTypeAnnotation(content, cursor + 1, callIndex);
    if (cursor === -1) return null;
  }
  if (content[cursor] !== "=" || content[cursor + 1] === "=" || content[cursor + 1] === ">") return null;
  return skipWhitespace(content, cursor + 1) === callIndex ? nearest[1] : null;
}

function factorySymbolAt(content, callIndex) {
  const head = content.slice(0, callIndex);
  const functions = [...head.matchAll(new RegExp(`\\bfunction(?:\\s+|\\s*\\*\\s*)(${identifierPattern})`, "g"))];
  for (const candidate of functions.reverse()) {
    const sinceCandidate = head.slice(candidate.index);
    const opened = sinceCandidate.split("{").length - sinceCandidate.split("}").length;
    if (opened > 0) return candidate[1];
  }
  return null;
}

// `definePolicy` as one name in an `import { ... }` or `export { ... }` list,
// not renamed: followed by `,` or `}` inside braces opened by the keyword.
function isModuleSpecifierMention(content, nameIndex, afterIndex) {
  if (content[afterIndex] !== "," && content[afterIndex] !== "}") return false;
  const open = content.lastIndexOf("{", nameIndex);
  if (open === -1 || content.slice(open, nameIndex).includes("}")) return false;
  return /\b(?:import|export)(?:\s+type)?\s*$/.test(content.slice(0, open));
}

function notACallViolation(relativeFile, line) {
  return `${relativeFile}:${line}: definePolicy is used here without being called directly (an alias, a renamed import, an optional call, or a type-argument list the guard cannot read to its call); call definePolicy directly so the policy console registration guard can see the declaration`;
}

/**
 * Every `definePolicy` call in one source file, as `{ file, symbol, line }`,
 * plus a violation for each use the scanner cannot read as a nameable call.
 */
export function findPolicyDeclarations({ relativeFile, content }) {
  const declarations = [];
  const violations = [];

  for (const match of content.matchAll(/\bdefinePolicy\b/g)) {
    const nameIndex = match.index;
    const line = lineAt(content, nameIndex);
    let cursor = skipWhitespace(content, nameIndex + match[0].length);
    if (isCommentMention(content, nameIndex)) continue;
    const before = content.slice(0, nameIndex);
    // The shared machinery's own `function definePolicy<Value>(...)`.
    if (/\bfunction\s+$/.test(before)) continue;
    // `typeof definePolicy` names the function's type and declares nothing.
    if (/\btypeof\s+$/.test(before)) continue;

    if (content[cursor] !== "<" && content[cursor] !== "(") {
      if (isModuleSpecifierMention(content, nameIndex, cursor)) continue;
      violations.push(notACallViolation(relativeFile, line));
      continue;
    }

    if (content[cursor] === "<") {
      const afterTypeArguments = readTypeArguments(content, cursor);
      if (afterTypeArguments === -1) {
        violations.push(
          `${relativeFile}:${line}: definePolicy has a type-argument list that never closes; the policy console registration guard cannot read this declaration`,
        );
        continue;
      }
      cursor = skipWhitespace(content, afterTypeArguments);
      if (content[cursor] !== "(") {
        violations.push(notACallViolation(relativeFile, line));
        continue;
      }
    }

    const symbol = constantSymbolAt(content, nameIndex) ?? factorySymbolAt(content, nameIndex);
    if (!symbol) {
      violations.push(
        `${relativeFile}:${line}: definePolicy call is neither the initializer of a constant nor inside a named factory function; declare the policy as an exported constant or a named factory so the policy console registration guard can name it`,
      );
      continue;
    }
    declarations.push({ file: relativeFile, symbol, line });
  }

  return { declarations, violations };
}

const ownerSourceModule = "./support/runtime-support/policy-console-source";
const policyConsolePort = "policyConsoleCrossContext";

function parse(sourceByFile, file) {
  const source = sourceByFile.get(file);
  return source === undefined ? undefined : ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
}

function* initializers(body, name) {
  for (const statement of body?.statements ?? []) {
    if (!ts.isVariableStatement(statement) || !(statement.declarationList.flags & ts.NodeFlags.Const)) continue;
    for (const declaration of statement.declarationList.declarations) {
      if (ts.isIdentifier(declaration.name) && declaration.name.text === name) yield declaration.initializer;
    }
  }
}

function initializer(body, name) {
  return initializers(body, name).next().value;
}

function isNamedAssignment(property, name) {
  return ts.isPropertyAssignment(property) && ts.isIdentifier(property.name) && property.name.text === name;
}

function assignment(object, name) {
  if (!object || !ts.isObjectLiteralExpression(object)) return;
  return object.properties.find((property) => isNamedAssignment(property, name))?.initializer;
}

function compact(node) {
  return node?.getText().replace(/\s/g, "");
}

function spreadMayWrite(expression, name) {
  if (ts.isParenthesizedExpression(expression)) return spreadMayWrite(expression.expression, name);
  if (ts.isObjectLiteralExpression(expression)) {
    return expression.properties.some((property) => propertyMayWrite(property, name));
  }
  if (ts.isConditionalExpression(expression)) {
    return spreadMayWrite(expression.whenTrue, name) || spreadMayWrite(expression.whenFalse, name);
  }
  return true;
}

function propertyMayWrite(property, name) {
  if (ts.isSpreadAssignment(property)) return spreadMayWrite(property.expression, name);
  const key = property.name;
  if (!key) return true;
  if (ts.isComputedPropertyName(key)) {
    return !ts.isStringLiteral(key.expression) || key.expression.text === name;
  }
  return !(ts.isIdentifier(key) || ts.isStringLiteral(key) || ts.isNumericLiteral(key)) || key.text === name;
}

function functionBody(source, name) {
  return source?.statements.find(
    (statement) =>
      ts.isFunctionDeclaration(statement) &&
      statement.name?.text === name &&
      statement.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword),
  )?.body;
}

function composedSources(app) {
  const body = functionBody(app, "createPlatformApiHost");
  if (!body) return;
  const hostCall = body.statements.find(
    (statement) =>
      ts.isExpressionStatement(statement) &&
      ts.isBinaryExpression(statement.expression) &&
      statement.expression.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
      compact(statement.expression.left) === "runtime" &&
      ts.isCallExpression(statement.expression.right) &&
      compact(statement.expression.right.expression) === "createApiHost",
  )?.expression.right;
  const options = hostCall?.arguments[2];
  if (
    compact(hostCall?.arguments[0]) !== "apiContextRegistry" ||
    !hostCall?.arguments[1] ||
    !ts.isStringLiteral(hostCall.arguments[1]) ||
    hostCall.arguments[1].text !== "platform-api" ||
    !options ||
    !ts.isObjectLiteralExpression(options) ||
    compact(initializer(body, "policyConsoleCrossContext")) !==
      "policyConsoleCrossContextSources.length>0?{sources:policyConsoleCrossContextSources}:undefined"
  )
    return;

  const portsIndex = options.properties.findIndex((property) => isNamedAssignment(property, "hostPorts"));
  if (
    portsIndex === -1 ||
    options.properties.slice(portsIndex + 1).some((property) => propertyMayWrite(property, "hostPorts"))
  )
    return;
  const ports = options.properties[portsIndex].initializer;
  if (!ts.isObjectLiteralExpression(ports)) return;
  const consoleIndex = ports.properties.findIndex(
    (port) =>
      ts.isSpreadAssignment(port) &&
      compact(port.expression) === "(policyConsoleCrossContext?{policyConsoleCrossContext}:{})",
  );
  if (
    consoleIndex === -1 ||
    ports.properties.slice(consoleIndex + 1).some((port) => propertyMayWrite(port, policyConsolePort))
  )
    return;

  const sources = initializer(body, "policyConsoleCrossContextSources");
  if (
    !sources ||
    !ts.isCallExpression(sources) ||
    !ts.isPropertyAccessExpression(sources.expression) ||
    sources.expression.name.text !== "filter" ||
    !ts.isArrayLiteralExpression(sources.expression.expression) ||
    compact(sources.arguments[0]) !== "(source)=>source!==undefined"
  )
    return;
  return { body, calls: sources.expression.expression.elements };
}

function ownerImports(app) {
  const imports = new Map();
  for (const statement of app?.statements ?? []) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) continue;
    const owner = statement.moduleSpecifier.text.match(/^@chase-sets\/([a-z][a-z-]*)\/server$/)?.[1];
    const bindings = statement.importClause?.namedBindings;
    if (!owner || statement.importClause.isTypeOnly || !bindings || !ts.isNamedImports(bindings)) continue;
    for (const binding of bindings.elements) {
      if (!binding.isTypeOnly && !binding.propertyName) {
        imports.set(binding.name.text, owner);
      }
    }
  }
  return imports;
}

function ownerDefinitions(sourceByFile, owner, factory) {
  const barrel = parse(sourceByFile, `bounded-contexts/${owner}/server.ts`);
  if (
    !barrel?.statements.some(
      (statement) =>
        ts.isExportDeclaration(statement) &&
        !statement.isTypeOnly &&
        statement.moduleSpecifier &&
        ts.isStringLiteral(statement.moduleSpecifier) &&
        statement.moduleSpecifier.text === ownerSourceModule &&
        statement.exportClause &&
        ts.isNamedExports(statement.exportClause) &&
        statement.exportClause.elements.some(
          (binding) => !binding.isTypeOnly && !binding.propertyName && binding.name.text === factory,
        ),
    )
  )
    return;
  const file = `bounded-contexts/${owner}/${ownerSourceModule.slice(2)}.ts`;
  const body = functionBody(parse(sourceByFile, file), factory);
  if (body?.statements.length !== 2 || compact(body.statements[0]) !== "if(!db)returnundefined;") return;
  const returned = body.statements[1];
  if (!ts.isReturnStatement(returned)) return;
  const contextName = assignment(returned.expression, "contextName");
  const definitions = assignment(returned.expression, "definitions");
  if (
    !contextName ||
    !ts.isStringLiteral(contextName) ||
    contextName.text !== owner ||
    !returned.expression ||
    !ts.isObjectLiteralExpression(returned.expression) ||
    returned.expression.properties.length !== 4 ||
    !returned.expression.properties.some(
      (property) => ts.isShorthandPropertyAssignment(property) && property.name.text === "db",
    ) ||
    compact(assignment(returned.expression, "write")) !== "lazyPolicyConsoleWritePort(getPolicies)" ||
    !definitions ||
    !ts.isArrayLiteralExpression(definitions) ||
    !definitions.elements.every(ts.isIdentifier)
  )
    return;
  return definitions.elements;
}

function ownDefinitions(sourceByFile) {
  const body = functionBody(parse(sourceByFile, policyConsoleOwnRegistrationFile), "createPlatformOperationsServices");
  return [...initializers(body, "ownPolicyDefinitions")].flatMap((value) => {
    while (value && ts.isAsExpression(value)) value = value.expression;
    return value && ts.isArrayLiteralExpression(value) && value.elements.every(ts.isIdentifier) ? [value.elements] : [];
  });
}

function isOwnerMemberCall(node, callee, receiver, owner) {
  if (
    !node ||
    !ts.isCallExpression(node) ||
    node.questionDotToken ||
    node.typeArguments ||
    compact(node.expression) !== callee ||
    node.arguments.length !== 1
  )
    return false;
  const [member] = node.arguments;
  if (owner.includes("-")) {
    return (
      ts.isElementAccessExpression(member) &&
      !member.questionDotToken &&
      compact(member.expression) === receiver &&
      ts.isStringLiteral(member.argumentExpression) &&
      member.argumentExpression.text === owner
    );
  }
  return compact(member) === `${receiver}.${owner}`;
}

function bindRegistrations(names) {
  const files = new Map(names.map((name) => [name.getSourceFile().fileName, name.getSourceFile()]));
  // Resolve lexical bindings only. Import targets are checked against the
  // discovered declaration, not resolved through barrels or package aliases.
  const program = ts.createProgram(
    [...files.keys()],
    { noLib: true, noResolve: true, types: [] },
    {
      getSourceFile: (file) => files.get(file),
      getDefaultLibFileName: () => "",
      writeFile: () => {},
      getCurrentDirectory: () => "",
      getDirectories: () => [],
      fileExists: () => false,
      readFile: () => undefined,
      getCanonicalFileName: (file) => file,
      useCaseSensitiveFileNames: () => true,
      getNewLine: () => "\n",
    },
  );
  const checker = program.getTypeChecker();
  return names.map((name) => {
    const declarations = checker.getSymbolAtLocation(name)?.declarations;
    const binding = declarations?.length === 1 ? declarations[0] : undefined;
    let imported;
    if (binding && ts.isImportSpecifier(binding) && !binding.isTypeOnly) {
      const clause = binding.parent.parent;
      const { moduleSpecifier } = clause.parent;
      if (!clause.isTypeOnly && ts.isStringLiteral(moduleSpecifier)) {
        imported = { symbol: (binding.propertyName ?? binding.name).text, module: moduleSpecifier.text };
      }
    }
    return { file: name.getSourceFile().fileName, symbol: name.text, imported };
  });
}

/** Only direct owner factory calls in the API port can register cross-context definitions. */
export function findRegisteredPolicyNames(sourceByFile) {
  const app = parse(sourceByFile, policyConsoleCrossContextRegistrationFile);
  const imports = ownerImports(app);
  const crossContext = [];
  const composition = composedSources(app);
  for (const call of composition?.calls ?? []) {
    if (!ts.isCallExpression(call) || !ts.isIdentifier(call.expression)) continue;
    const factory = call.expression.text;
    if (!/^create[A-Z]\w*PolicyConsoleSource$/.test(factory)) continue;
    const owner = imports.get(factory);
    if (!owner) continue;
    const pool = owner.replace(/-([a-z])/g, (_, letter) => letter.toUpperCase()) + "Pool";
    const readPolicies = call.arguments[1];
    if (
      call.arguments.length !== 2 ||
      compact(call.arguments[0]) !== pool ||
      !isOwnerMemberCall(initializer(composition.body, pool), "getPlatformApiPool", "options.pools", owner) ||
      !ts.isArrowFunction(readPolicies) ||
      readPolicies.parameters.length !== 0 ||
      readPolicies.modifiers ||
      readPolicies.typeParameters ||
      readPolicies.type ||
      !isOwnerMemberCall(readPolicies.body, "readPolicyConsoleWritePort", "runtime?.services", owner)
    )
      continue;
    const source = ownerDefinitions(sourceByFile, owner, factory);
    if (source) crossContext.push(source);
  }
  const own = ownDefinitions(sourceByFile);
  return {
    crossContextArrayCount: crossContext.length,
    ownArrayCount: own.length,
    registrations: bindRegistrations([...crossContext.flat(), ...own.flat()]),
  };
}

function exceptionKey({ file, symbol }) {
  return `${file}#${symbol}`;
}

function policyOwner(file) {
  return /^bounded-contexts\/([^/]+)\//.exec(file)?.[1];
}

function isDirectPolicyImport(sources, file, imported, declaration) {
  if (!imported || !declaration.file.endsWith(".ts")) return false;
  const relative = path.posix.relative(path.posix.dirname(file), declaration.file.slice(0, -3));
  if (!relative.startsWith("../../features/") || imported.module !== relative) return false;

  const source = parse(sources, declaration.file);
  if (!source) return false;
  function isPolicyCall(node) {
    return (
      node &&
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === "definePolicy" &&
      source.getLineAndCharacterOfPosition(node.expression.getStart(source)).line + 1 === declaration.line
    );
  }
  function containsPolicyCall(node) {
    return isPolicyCall(node) || (!ts.isFunctionLike(node) && ts.forEachChild(node, containsPolicyCall));
  }
  return source.statements.some((statement) => {
    if (!statement.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword)) return false;
    if (ts.isVariableStatement(statement) && statement.declarationList.flags & ts.NodeFlags.Const) {
      return statement.declarationList.declarations.some(
        ({ name, initializer }) =>
          ts.isIdentifier(name) && name.text === declaration.symbol && isPolicyCall(initializer),
      );
    }
    return (
      ts.isFunctionDeclaration(statement) &&
      statement.name?.text === declaration.symbol &&
      !statement.modifiers.some((modifier) => modifier.kind === ts.SyntaxKind.DefaultKeyword) &&
      statement.body &&
      containsPolicyCall(statement.body)
    );
  });
}

/**
 * Checks one already-loaded set of source records (`relativePath` + `source`,
 * or `relativePath` + `readError`) and returns the declaration inventory with
 * its violations. `exceptions` defaults to the reviewed list; tests inject a
 * synthetic one.
 */
export function findPolicyConsoleRegistrationViolations(
  sourceRecords,
  { exceptions = policyConsoleRegistrationExceptions } = {},
) {
  const violations = [];
  const declarations = [];
  const registrationSources = new Map();

  for (const record of sourceRecords) {
    const relativeFile = record.relativePath.replaceAll("\\", "/");
    if (!isPolicyDeclarationGuardedFile(relativeFile)) continue;
    if (record.readError !== undefined) {
      violations.push(
        `${relativeFile}: ${record.readError}; the policy console registration guard fails closed on unreadable tracked files`,
      );
      continue;
    }
    if (
      relativeFile === policyConsoleCrossContextRegistrationFile ||
      relativeFile === policyConsoleOwnRegistrationFile ||
      /^bounded-contexts\/[^/]+\/(?:server\.ts|support\/runtime-support\/policy-console-source\.ts)$/.test(relativeFile)
    ) {
      registrationSources.set(relativeFile, record.source);
    }
    if (!record.source.includes("definePolicy")) continue;
    const found = findPolicyDeclarations({ relativeFile, content: record.source });
    if (found.declarations.length) registrationSources.set(relativeFile, record.source);
    declarations.push(...found.declarations);
    violations.push(...found.violations);
  }

  const registration = findRegisteredPolicyNames(registrationSources);
  if (registration.crossContextArrayCount === 0) {
    violations.push(
      `${policyConsoleCrossContextRegistrationFile}: no composed owner policy console sources found; the policy console registration guard no longer sees the cross-context registration lists`,
    );
  }
  if (registration.ownArrayCount !== 1) {
    violations.push(
      `${policyConsoleOwnRegistrationFile}: expected exactly one \`ownPolicyDefinitions = [...]\` array, found ${registration.ownArrayCount}; the policy console registration guard no longer sees Platform Operations' own registration list`,
    );
  }

  const declarationsBySymbol = new Map();
  for (const declaration of declarations) {
    declarationsBySymbol.set(declaration.symbol, [
      ...(declarationsBySymbol.get(declaration.symbol) ?? []),
      declaration,
    ]);
  }
  for (const [symbol, sameName] of declarationsBySymbol) {
    if (sameName.length > 1) {
      violations.push(
        `${sameName.map(({ file, line }) => `${file}:${line}`).join(", ")}: policy declaration name ${symbol} is declared more than once; registration is matched by name, so each declaration needs its own name`,
      );
    }
  }
  const registeredKeys = new Set();
  for (const { symbol, file, imported } of registration.registrations) {
    const exportedName = imported?.symbol ?? symbol;
    const candidates = declarationsBySymbol.get(exportedName);
    if (!candidates) {
      const name = exportedName === symbol ? symbol : `${symbol} (importing ${exportedName})`;
      violations.push(
        `${file}: registered policy name ${name} matches no definePolicy declaration; register the declared constant itself so the policy console registration guard can match it`,
      );
      continue;
    }
    const owner = policyOwner(file);
    const owned = candidates.filter((candidate) => policyOwner(candidate.file) === owner);
    if (owned.length === 0) {
      violations.push(
        `${file}: registered policy ${symbol} is not declared by ${owner}; register it in its own context`,
      );
      continue;
    }
    const direct = owned.filter((declaration) =>
      isDirectPolicyImport(registrationSources, file, imported, declaration),
    );
    if (direct.length !== 1) {
      violations.push(
        `${file}: registered policy ${symbol} must be a direct value import of its own definePolicy declaration`,
      );
      continue;
    }
    registeredKeys.add(exceptionKey(direct[0]));
  }

  const exceptionKeys = new Set();
  const declarationKeys = new Set(declarations.map(exceptionKey));
  for (const exception of exceptions) {
    const key = exceptionKey(exception);
    const where = `${exceptionListFile}: exception for ${exception.symbol} in ${exception.file}`;
    if (exceptionKeys.has(key)) {
      violations.push(`${where} is listed more than once`);
    }
    exceptionKeys.add(key);
    if (typeof exception.reason !== "string" || exception.reason.trim().length === 0) {
      violations.push(`${where} has an empty reason; say where the policy is authored instead`);
    }
    if (!declarationKeys.has(key)) {
      violations.push(`${where} matches no definePolicy declaration; delete the stale entry`);
    } else if (registeredKeys.has(key)) {
      violations.push(`${where} is now registered in the platform policy console; delete the entry`);
    }
  }

  const registered = [];
  const excepted = [];
  for (const declaration of declarations) {
    if (registeredKeys.has(exceptionKey(declaration))) {
      registered.push(declaration);
    } else if (exceptionKeys.has(exceptionKey(declaration))) {
      excepted.push(declaration);
    } else {
      violations.push(
        `${declaration.file}:${declaration.line}: policy declaration ${declaration.symbol} is neither registered in the platform policy console nor on the reviewed exception list; add it to its owner's policy console source composed by ${policyConsoleCrossContextRegistrationFile} (or \`ownPolicyDefinitions\` in ${policyConsoleOwnRegistrationFile}), or add a reasoned entry to ${exceptionListFile}`,
      );
    }
  }

  return { declarations, registered, excepted, violations: violations.sort() };
}

export function listPolicyDeclarationGuardCandidates(repoRoot, { execGit = execFileSync } = {}) {
  return execGit("git", ["ls-files", "-z", "--cached"], {
    cwd: repoRoot,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    maxBuffer: GIT_LISTING_MAX_BUFFER,
  })
    .split("\0")
    .filter(Boolean)
    .map((file) => file.replaceAll("\\", "/"))
    .filter(isPolicyDeclarationGuardedFile)
    .sort();
}

export function readPolicyDeclarationGuardSources({ repoRoot, execGit } = {}) {
  return listPolicyDeclarationGuardCandidates(repoRoot, { execGit }).map((relativePath) => {
    try {
      return { relativePath, source: readFileSync(path.join(repoRoot, ...relativePath.split("/")), "utf8") };
    } catch (error) {
      return {
        relativePath,
        readError: `could not read tracked file (${error instanceof Error ? error.message : String(error)})`,
      };
    }
  });
}

export function validatePolicyConsoleRegistration({ repoRoot, execGit, exceptions } = {}) {
  return findPolicyConsoleRegistrationViolations(readPolicyDeclarationGuardSources({ repoRoot, execGit }), {
    exceptions,
  });
}
