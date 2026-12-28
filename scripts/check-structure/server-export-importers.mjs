import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import ts from "@chase-sets/typescript-compiler-api";

// Every name a checked context exports from server.ts needs a production importer or a scheduled job that
// names it in context.json, or must be a type that names part of such an export. Add a context here once
// its server.ts is clean.
//
// The listed names are the exception: only a deployable's test imports them, and a deployable may not
// import a context's internal files. An entry is refused as soon as that is no longer true.
export const checkedServerExports = new Map([
  [
    "bounded-contexts/channels",
    new Set([
      "CHANNELS_EBAY_ACCOUNT_DELETION_PATH",
      "OutboundSyncError",
      "accountScopedWorkerContext",
      "assertConnectorClaim",
      "assertConnectorReport",
      "createChannelsReconciliationRunners",
      "ebaySellerSetupReconciliationPolicy",
      "listConnectorLivenessCandidates",
      "materialFingerprint",
      "parseLocationItem",
      "parsePolicyItem",
      "readAdmittedConnectorInboundEvents",
      "readConnectorLivenessAuthority",
      "readConnectorLivenessAuthorityInTransaction",
      "reserveReadyToShipCanary",
    ]),
  ],
]);

const checkFile = "scripts/check-structure/server-export-importers.mjs";

function isTestFile(relativeFile) {
  return (
    /(?:^|\/)(?:tests|__tests__|e2e)\//.test(relativeFile) ||
    /\.(?:test|spec)\.[^/]+$/.test(relativeFile) ||
    /test-support\.[^/]+$/.test(relativeFile)
  );
}

function parse(file, content) {
  return ts.createSourceFile(file, content, ts.ScriptTarget.Latest, true);
}

function importedName(element) {
  return (element.propertyName ?? element.name).text;
}

// The names one file takes from `specifier`. A form that hides them (`export *`, a dynamic import, a
// namespace passed around as a value) is reported as null, because it would make every export look used.
export function collectImportedNames(file, content, specifier) {
  const source = parse(file, content);
  const names = new Set();
  const namespaces = new Set();
  let opaque = false;

  const isTarget = (node) => node && ts.isStringLiteralLike(node) && node.text === specifier;
  function visit(node) {
    if (ts.isImportDeclaration(node)) {
      if (!isTarget(node.moduleSpecifier)) return;
      const bindings = node.importClause?.namedBindings;
      if (bindings && ts.isNamespaceImport(bindings)) namespaces.add(bindings.name.text);
      else for (const element of bindings?.elements ?? []) names.add(importedName(element));
      return;
    }
    if (ts.isExportDeclaration(node)) {
      if (!isTarget(node.moduleSpecifier)) return;
      if (node.exportClause && ts.isNamedExports(node.exportClause)) {
        for (const element of node.exportClause.elements) names.add(importedName(element));
      } else opaque = true;
      return;
    }
    if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument) && isTarget(node.argument.literal)) {
      let qualifier = node.qualifier;
      while (qualifier && ts.isQualifiedName(qualifier)) qualifier = qualifier.left;
      if (qualifier) names.add(qualifier.text);
      else opaque = true;
    } else if (
      ts.isCallExpression(node) &&
      (node.expression.kind === ts.SyntaxKind.ImportKeyword || node.expression.getText(source) === "require") &&
      isTarget(node.arguments[0])
    ) {
      opaque = true;
    } else if (ts.isIdentifier(node) && namespaces.has(node.text)) {
      const { parent } = node;
      if (ts.isPropertyAccessExpression(parent) && parent.expression === node) names.add(parent.name.text);
      else if (ts.isQualifiedName(parent) && parent.left === node) names.add(parent.right.text);
      else if (parent.name !== node) opaque = true;
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  return opaque ? null : names;
}

function resolveRelative(fromFile, specifier) {
  if (!specifier.startsWith(".")) return null;
  const base = path.resolve(path.dirname(fromFile), specifier);
  return (
    [base, `${base}.ts`, `${base}.tsx`, path.join(base, "index.ts")].find(
      (candidate) => existsSync(candidate) && statSync(candidate).isFile(),
    ) ?? null
  );
}

// Follows names to their top-level declarations inside one context without a type checker.
function createDeclarationIndex() {
  const modules = new Map();

  function load(file) {
    if (modules.has(file)) return modules.get(file);
    const source = parse(file, readFileSync(file, "utf8"));
    const module = { declarations: new Map(), links: new Map(), exports: new Map(), stars: [] };
    modules.set(file, module);
    const link = (target, statement, local, imported) => {
      const resolved = resolveRelative(file, statement.moduleSpecifier.text);
      if (resolved) target.set(local, { file: resolved, name: imported });
    };
    for (const statement of source.statements) {
      if (ts.isImportDeclaration(statement)) {
        const bindings = statement.importClause?.namedBindings;
        if (bindings && ts.isNamedImports(bindings)) {
          for (const element of bindings.elements) {
            link(module.links, statement, element.name.text, importedName(element));
          }
        }
      } else if (ts.isExportDeclaration(statement)) {
        if (!statement.exportClause) {
          const resolved = resolveRelative(file, statement.moduleSpecifier.text);
          if (resolved) module.stars.push(resolved);
        } else if (ts.isNamedExports(statement.exportClause)) {
          for (const element of statement.exportClause.elements) {
            if (statement.moduleSpecifier) {
              link(module.exports, statement, element.name.text, importedName(element));
            } else module.exports.set(element.name.text, { file, name: importedName(element) });
          }
        }
      } else {
        const declared = ts.isVariableStatement(statement) ? statement.declarationList.declarations : [statement];
        for (const declaration of declared) {
          if (!declaration.name || !ts.isIdentifier(declaration.name)) continue;
          const name = declaration.name.text;
          module.declarations.set(name, [...(module.declarations.get(name) ?? []), declaration]);
        }
      }
    }
    return module;
  }

  function find(file, name, seen = new Set()) {
    const key = `${file}#${name}`;
    if (seen.has(key)) return null;
    seen.add(key);
    const module = load(file);
    const declarations = module.declarations.get(name);
    if (declarations) return { key, file, declarations };
    const next = module.links.get(name) ?? module.exports.get(name);
    if (next) return find(next.file, next.name, seen);
    for (const star of module.stars) {
      const found = find(star, name, seen);
      if (found) return found;
    }
    return null;
  }

  return { load, find };
}

// The names a declaration's type mentions. A function body counts only when the return type is inferred from it.
function namesInType(declaration) {
  const names = [];
  const first = (name) => {
    let current = name;
    while (ts.isQualifiedName(current)) current = current.left;
    if (ts.isIdentifier(current)) names.push({ name: current.text });
  };
  function visit(node) {
    if (ts.isVariableDeclaration(node) && node.type) return visit(node.type);
    if (ts.isFunctionLike(node) && node.type && node.body) {
      node.typeParameters?.forEach(visit);
      node.parameters.forEach(visit);
      return visit(node.type);
    }
    if (ts.isImportTypeNode(node) && node.qualifier && ts.isLiteralTypeNode(node.argument)) {
      let name = node.qualifier;
      while (ts.isQualifiedName(name)) name = name.left;
      names.push({ name: name.text, module: node.argument.literal.text });
    } else if (ts.isTypeReferenceNode(node)) first(node.typeName);
    else if (ts.isTypeQueryNode(node)) first(node.exprName);
    else if (ts.isExpressionWithTypeArguments(node)) first(node.expression);
    ts.forEachChild(node, visit);
  }
  visit(declaration);
  return names;
}

const isTypeDeclaration = (declaration) =>
  ts.isInterfaceDeclaration(declaration) ||
  ts.isTypeAliasDeclaration(declaration) ||
  ts.isClassDeclaration(declaration) ||
  ts.isEnumDeclaration(declaration);

// The structure check already reads every source file, so it hands each one to `observe` instead of
// having this check read them again.
export function createServerExportImporterCheck({ repoRoot, checked = checkedServerExports }) {
  const violations = [];
  const contexts = [...checked].map(([root, testOnly]) => {
    const readJson = (file) => JSON.parse(readFileSync(path.join(repoRoot, root, file), "utf8"));
    return {
      root,
      testOnly,
      specifier: `${readJson("package.json").name}/server`,
      production: new Set((readJson("context.json").scheduledJobs ?? []).map((job) => job.runnerExport)),
      tests: new Set(),
    };
  });

  function observe(relativeFile, content) {
    for (const { specifier, production, tests } of contexts) {
      if (!content.includes(specifier)) continue;
      const isTest = isTestFile(relativeFile);
      const names = collectImportedNames(relativeFile, content, specifier);
      if (names) for (const name of names) (isTest ? tests : production).add(name);
      else if (!isTest) {
        violations.push(`${relativeFile}: import the names it needs from ${specifier}, so unused exports show`);
      }
    }
  }

  function finish() {
    for (const context of contexts) violations.push(...findUnimportedExports({ repoRoot, ...context }));
    return violations;
  }

  return { observe, finish };
}

function findUnimportedExports({ repoRoot, root, testOnly, specifier, production, tests }) {
  const violations = [];
  const serverFile = path.join(repoRoot, root, "server.ts");
  const label = `${root}/server.ts`;
  const index = createDeclarationIndex();
  const server = index.load(serverFile);
  if (server.stars.length > 0) violations.push(`${label}: name each export instead of using export *`);
  const exported = [...new Set([...server.exports.keys(), ...server.declarations.keys()])];

  const reached = new Set();
  const pending = exported.filter((name) => production.has(name)).map((name) => index.find(serverFile, name));
  while (pending.length > 0) {
    const found = pending.pop();
    if (!found || reached.has(found.key)) continue;
    reached.add(found.key);
    for (const { name, module } of found.declarations.flatMap(namesInType)) {
      const file = module === undefined ? found.file : resolveRelative(found.file, module);
      if (file) pending.push(index.find(file, name));
    }
  }

  for (const name of exported) {
    if (production.has(name) || (testOnly.has(name) && tests.has(name))) continue;
    const found = index.find(serverFile, name);
    if (found && reached.has(found.key) && found.declarations.some(isTypeDeclaration)) continue;
    violations.push(
      tests.has(name)
        ? `${label}: only tests import ${name} from ${specifier}; import it from its own file, or list it in ${checkFile} when a deployable's test needs it`
        : `${label}: nothing imports ${name} from ${specifier}; remove the export`,
    );
  }
  for (const name of testOnly) {
    if (!exported.includes(name) || production.has(name) || !tests.has(name)) {
      violations.push(`${checkFile}: ${name} is no longer a test-only export of ${label}; remove the entry`);
    }
  }
  return violations;
}
