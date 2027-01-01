import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import ts from "@chase-sets/typescript-compiler-api";
import { describe, expect, it } from "vitest";
import {
  CONFIG_SCHEMA_PATH,
  LOADER_NAME,
  MISSING_CONFIG_PARAMETER_NAME,
  PLATFORM_API_CONFIG_PATH,
  PLATFORM_API_CONFIG_SOURCE,
  SYNTHETIC_EXPORT_KEYWORD,
  SYNTHETIC_FROM_KEYWORD,
  SYNTHETIC_IMPORT_KEYWORD,
  collectNodes,
  deriveDeclaredVocabulary,
  mutateSource,
  normalizeAnalysisPath,
  parseModule,
  stripeProvenanceTestDirectory,
} from "./stripe-key-source";

// -------------------------------------------------------------------------------------------------
// AC-F2 clause (1j), caller side — the complete, symbol-resolved `loadStripeProviderConfig` inventory.
//
// Call identity is TypeScript symbol resolution to the exported declaration in
// `infrastructure/platform-runtime/config-schema.ts`, never the callee's spelling and never a
// bare-name or substring text match, so a call is discovered whether it is reached through a direct
// import, a renamed import, a namespace or property access, or a re-export chain of any depth. Every
// unresolved callee symbol, parse failure, and project or file-discovery failure refuses with its own
// named guard error rather than a silent empty pass.
//
// Stated limit: a module specifier that resolves outside this repository's own executable source
// (an external package) is outside the analysed project graph by construction and is reported as
// such rather than refused. A local value binding is likewise not a module-system alias.
// -------------------------------------------------------------------------------------------------

const REPOSITORY_ROOT = normalizeAnalysisPath(join(stripeProvenanceTestDirectory, "../../.."));
const EXECUTABLE_SOURCE_EXTENSIONS = [".ts", ".tsx", ".mts", ".cts", ".js", ".mjs", ".cjs"] as const;
const NON_SOURCE_DIRECTORY_NAMES = new Set([
  ".git",
  ".cache",
  ".next",
  ".turbo",
  ".vite",
  "artifacts",
  "build",
  "coverage",
  "dist",
  "node_modules",
  "out",
  "playwright-report",
  "test-results",
]);

type DiscoveryFailureCode = "discovery-project-failure" | "discovery-parse-failure" | "discovery-unresolved-symbol";

class LoaderDiscoveryError extends Error {
  constructor(
    readonly code: DiscoveryFailureCode,
    message: string,
  ) {
    super(`${code}: ${message}`);
    this.name = "LoaderDiscoveryError";
  }
}

function analysisKey(value: string): string {
  return normalizeAnalysisPath(value).toLowerCase();
}

const ANALYSIS_EXTENSIONS: readonly Readonly<{ suffix: string; extension: ts.Extension }>[] = [
  { suffix: ".tsx", extension: ts.Extension.Tsx },
  { suffix: ".mts", extension: ts.Extension.Mts },
  { suffix: ".cts", extension: ts.Extension.Cts },
  { suffix: ".ts", extension: ts.Extension.Ts },
  { suffix: ".mjs", extension: ts.Extension.Mjs },
  { suffix: ".cjs", extension: ts.Extension.Cjs },
  { suffix: ".jsx", extension: ts.Extension.Jsx },
  { suffix: ".js", extension: ts.Extension.Js },
];

function analysisExtension(path: string): ts.Extension {
  return ANALYSIS_EXTENSIONS.find((entry) => path.endsWith(entry.suffix))?.extension ?? ts.Extension.Ts;
}

type RepositoryScan = Readonly<{
  files: readonly string[];
  specifiers: ReadonlyMap<string, readonly string[]>;
  workspaceExports: ReadonlyMap<string, string>;
  workspaceExportPatterns: readonly Readonly<{ prefix: string; suffix: string; target: string }>[];
}>;

type DiscoveryPorts = Readonly<{
  listSourceFiles: () => readonly string[];
  readSource: (path: string) => string;
}>;

function walkRepositorySources(root: string): readonly string[] {
  const found: string[] = [];
  const visit = (directory: string) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const absolute = normalizeAnalysisPath(join(directory, entry.name));
      if (entry.isDirectory()) {
        if (!NON_SOURCE_DIRECTORY_NAMES.has(entry.name)) {
          visit(absolute);
        }
        continue;
      }
      if (EXECUTABLE_SOURCE_EXTENSIONS.some((extension) => absolute.endsWith(extension))) {
        found.push(absolute);
      }
    }
  };
  visit(root);

  return found;
}

function collectWorkspaceExports(root: string): {
  exact: Map<string, string>;
  patterns: { prefix: string; suffix: string; target: string }[];
} {
  const exact = new Map<string, string>();
  const patterns: { prefix: string; suffix: string; target: string }[] = [];
  const visit = (directory: string) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const absolute = normalizeAnalysisPath(join(directory, entry.name));
      if (entry.isDirectory()) {
        if (!NON_SOURCE_DIRECTORY_NAMES.has(entry.name)) {
          visit(absolute);
        }
        continue;
      }
      if (entry.name !== "package.json") {
        continue;
      }

      const manifest: unknown = JSON.parse(readFileSync(absolute, "utf8"));
      if (typeof manifest !== "object" || manifest === null) {
        continue;
      }
      const name = (manifest as { name?: unknown }).name;
      const exportsField = (manifest as { exports?: unknown }).exports;
      if (typeof name !== "string" || typeof exportsField !== "object" || exportsField === null) {
        continue;
      }

      const packageDirectory = normalizeAnalysisPath(dirname(absolute));
      for (const [key, value] of Object.entries(exportsField as Record<string, unknown>)) {
        const target = typeof value === "string" ? value : undefined;
        if (!target) {
          continue;
        }
        const resolved = normalizeAnalysisPath(join(packageDirectory, target.replace(/^\.\//, "")));
        const specifier = key === "." ? name : `${name}/${key.replace(/^\.\//, "")}`;
        if (!specifier.includes("*")) {
          exact.set(specifier, resolved);
          continue;
        }
        const [prefix = "", suffix = ""] = specifier.split("*");
        patterns.push({ prefix, suffix, target: resolved });
      }
    }
  };
  visit(root);

  return { exact, patterns };
}

let cachedRepositoryScan: RepositoryScan | null = null;

/**
 * File discovery plus a cheap import-specifier scan of every declared executable source in the
 * repository. A file can reference the exported loader symbol only through a module specifier that
 * resolves to a module aliasing it, so this scan is what makes the later bounded program sound rather
 * than a name-based prefilter.
 */
function scanRepository(ports: DiscoveryPorts): RepositoryScan {
  if (cachedRepositoryScan && ports === DEFAULT_DISCOVERY_PORTS) {
    return cachedRepositoryScan;
  }

  let files: readonly string[];
  let workspace: ReturnType<typeof collectWorkspaceExports>;
  try {
    files = ports.listSourceFiles();
    workspace = collectWorkspaceExports(REPOSITORY_ROOT);
  } catch (error) {
    throw new LoaderDiscoveryError(
      "discovery-project-failure",
      `repository source enumeration failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  const specifiers = new Map<string, readonly string[]>();
  for (const file of files) {
    let text: string;
    try {
      text = ports.readSource(file);
    } catch (error) {
      throw new LoaderDiscoveryError(
        "discovery-project-failure",
        `could not read ${file}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    specifiers.set(
      analysisKey(file),
      ts.preProcessFile(text, true, true).importedFiles.map((entry) => entry.fileName),
    );
  }

  const scan: RepositoryScan = {
    files,
    specifiers,
    workspaceExports: workspace.exact,
    workspaceExportPatterns: workspace.patterns,
  };
  if (ports === DEFAULT_DISCOVERY_PORTS) {
    cachedRepositoryScan = scan;
  }

  return scan;
}

const DEFAULT_DISCOVERY_PORTS: DiscoveryPorts = {
  listSourceFiles: () => walkRepositorySources(REPOSITORY_ROOT),
  readSource: (path) => readFileSync(path, "utf8"),
};

// The paths a specifier may mean depend only on the directory and the workspace manifests, and every control below asks
// about the whole repository again.
const candidatesByScan = new WeakMap<RepositoryScan, Map<string, readonly string[]>>();

function specifierCandidates(directory: string, specifier: string, scan: RepositoryScan): readonly string[] {
  let cache = candidatesByScan.get(scan);
  if (!cache) {
    cache = new Map();
    candidatesByScan.set(scan, cache);
  }
  const cacheKey = specifier.startsWith(".") ? `${directory}\n${specifier}` : specifier;
  const cached = cache.get(cacheKey);
  if (cached) {
    return cached;
  }

  const candidates: string[] = [];
  const push = (base: string) => {
    candidates.push(base);
    for (const extension of EXECUTABLE_SOURCE_EXTENSIONS) {
      candidates.push(`${base}${extension}`);
      candidates.push(normalizeAnalysisPath(join(base, `index${extension}`)));
    }
    const rewritten = base
      .replace(/\.js$/, ".ts")
      .replace(/\.mjs$/, ".mts")
      .replace(/\.cjs$/, ".cts");
    if (rewritten !== base) {
      candidates.push(rewritten);
    }
  };

  if (specifier.startsWith(".")) {
    push(normalizeAnalysisPath(join(directory, specifier)));
  } else {
    const exact = scan.workspaceExports.get(specifier);
    if (exact) {
      push(exact);
    }
    for (const pattern of scan.workspaceExportPatterns) {
      if (specifier.startsWith(pattern.prefix) && specifier.endsWith(pattern.suffix)) {
        const middle = specifier.slice(pattern.prefix.length, specifier.length - (pattern.suffix.length || 0));
        push(pattern.target.replaceAll("*", middle));
      }
    }
  }

  cache.set(cacheKey, candidates);
  return candidates;
}

function resolveWithinRepository(
  fromFile: string,
  specifier: string,
  scan: RepositoryScan,
  known: ReadonlySet<string>,
): string | null {
  for (const candidate of specifierCandidates(dirname(fromFile), specifier, scan)) {
    if (known.has(analysisKey(candidate))) {
      return candidate;
    }
  }

  return null;
}
type LoaderCallSite = Readonly<{
  file: string;
  line: number;
  callee: string;
  argumentKind: string;
  argumentText: string | null;
  admitted: boolean;
}>;

type LoaderCallerInventory = Readonly<{
  calls: readonly LoaderCallSite[];
  violations: readonly string[];
  aliasModules: readonly string[];
  candidateCallerFiles: readonly string[];
  scannedFiles: number;
}>;

type DiscoveryOptions = Readonly<{
  overlay?: ReadonlyMap<string, string>;
  ports?: DiscoveryPorts;
}>;

/**
 * Clause (1j), caller side. Discovery is: enumerate every declared executable source, derive the set
 * of modules that alias the exported declaration through re-export chains of any depth, build a
 * bounded program over the alias modules and everything importing one, then resolve every call's
 * callee symbol to a declaration. Only a successfully derived inventory may pass.
 */
function discoverLoaderCallers(options: DiscoveryOptions = {}): LoaderCallerInventory {
  const ports = options.ports ?? DEFAULT_DISCOVERY_PORTS;
  const overlay = options.overlay ?? new Map<string, string>();
  const scan = scanRepository(ports);

  const sources = new Map<string, { path: string; text: string }>();
  for (const file of scan.files) {
    sources.set(analysisKey(file), { path: file, text: "" });
  }
  const specifiers = new Map<string, readonly string[]>(scan.specifiers);
  for (const [path, text] of overlay) {
    const normalized = normalizeAnalysisPath(path);
    sources.set(analysisKey(normalized), { path: normalized, text });
    specifiers.set(
      analysisKey(normalized),
      ts.preProcessFile(text, true, true).importedFiles.map((e) => e.fileName),
    );
  }
  const known = new Set(sources.keys());

  const readSource = (path: string): string => {
    const overlaid = overlay.get(path) ?? overlay.get(normalizeAnalysisPath(path));
    if (overlaid !== undefined) {
      return overlaid;
    }

    return ports.readSource(path);
  };

  const configSchemaPath = normalizeAnalysisPath(CONFIG_SCHEMA_PATH);
  if (!known.has(analysisKey(configSchemaPath))) {
    throw new LoaderDiscoveryError("discovery-project-failure", `${configSchemaPath} is not inside the project graph`);
  }

  // --- alias closure: (module, exported name) pairs that alias the exported declaration -----------
  const aliasNames = new Map<string, Set<string>>([[analysisKey(configSchemaPath), new Set([LOADER_NAME])]]);
  const aliasPaths = new Map<string, string>([[analysisKey(configSchemaPath), configSchemaPath]]);
  const parsedCache = new Map<string, ts.SourceFile>();
  const parseAnalysed = (path: string): ts.SourceFile => {
    const key = analysisKey(path);
    const cached = parsedCache.get(key);
    if (cached) {
      return cached;
    }
    const parsed = ts.createSourceFile(path, readSource(path), ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
    parsedCache.set(key, parsed);

    return parsed;
  };

  const importersOf = (moduleKeys: ReadonlySet<string>): readonly string[] => {
    const importers: string[] = [];
    for (const [fileKey, list] of specifiers) {
      const entry = sources.get(fileKey);
      if (!entry) {
        continue;
      }
      for (const specifier of list) {
        const resolved = resolveWithinRepository(entry.path, specifier, scan, known);
        if (resolved && moduleKeys.has(analysisKey(resolved))) {
          importers.push(entry.path);
          break;
        }
      }
    }

    return importers;
  };

  let grew = true;
  while (grew) {
    grew = false;
    const moduleKeys = new Set(aliasNames.keys());
    for (const importer of importersOf(moduleKeys)) {
      const source = parseAnalysed(importer);
      for (const declaration of collectNodes(source, ts.isExportDeclaration)) {
        const moduleSpecifier = declaration.moduleSpecifier;
        if (!moduleSpecifier || !ts.isStringLiteral(moduleSpecifier)) {
          continue;
        }
        const resolved = resolveWithinRepository(importer, moduleSpecifier.text, scan, known);
        const upstream = resolved ? aliasNames.get(analysisKey(resolved)) : undefined;
        if (!upstream) {
          continue;
        }

        const own = aliasNames.get(analysisKey(importer)) ?? new Set<string>();
        const before = own.size;
        const clause = declaration.exportClause;
        if (!clause) {
          for (const name of upstream) {
            own.add(name);
          }
        } else if (ts.isNamedExports(clause)) {
          for (const element of clause.elements) {
            if (upstream.has((element.propertyName ?? element.name).text)) {
              own.add(element.name.text);
            }
          }
        } else if (ts.isNamespaceExport(clause)) {
          own.add(clause.name.text);
        }

        if (own.size > before) {
          aliasNames.set(analysisKey(importer), own);
          aliasPaths.set(analysisKey(importer), importer);
          grew = true;
        }
      }
    }
  }

  const aliasModuleKeys = new Set(aliasNames.keys());
  const candidateCallerFiles = importersOf(aliasModuleKeys);
  const analysedPaths = [
    ...new Set([...aliasPaths.values(), ...candidateCallerFiles, ...overlay.keys()].map(normalizeAnalysisPath)),
  ];
  const analysedKeys = new Set(analysedPaths.map(analysisKey));

  // --- bounded program: symbol resolution over exactly the alias modules and their importers ------
  const compilerHost: ts.CompilerHost = {
    fileExists: (fileName) => known.has(analysisKey(fileName)),
    readFile: (fileName) => {
      const entry = sources.get(analysisKey(fileName));

      return entry ? readSource(entry.path) : undefined;
    },
    getSourceFile: (fileName) => {
      const entry = sources.get(analysisKey(fileName));

      return entry
        ? ts.createSourceFile(entry.path, readSource(entry.path), ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
        : undefined;
    },
    getDefaultLibFileName: () => "lib.d.ts",
    writeFile: () => undefined,
    getCurrentDirectory: () => REPOSITORY_ROOT,
    getCanonicalFileName: (fileName) => analysisKey(fileName),
    useCaseSensitiveFileNames: () => false,
    getNewLine: () => "\n",
    resolveModuleNameLiterals: (literals, containingFile) =>
      literals.map((literal): ts.ResolvedModuleWithFailedLookupLocations => {
        const resolved = resolveWithinRepository(normalizeAnalysisPath(containingFile), literal.text, scan, known);

        return resolved && analysedKeys.has(analysisKey(resolved))
          ? { resolvedModule: { resolvedFileName: resolved, extension: analysisExtension(resolved) } }
          : { resolvedModule: undefined };
      }),
  };

  const program = ts.createProgram({
    rootNames: analysedPaths,
    options: { noLib: true, allowJs: true, target: ts.ScriptTarget.Latest, module: ts.ModuleKind.ESNext },
    host: compilerHost,
  });
  const checker = program.getTypeChecker();

  const declaringSource = program.getSourceFile(aliasPaths.get(analysisKey(configSchemaPath)) ?? configSchemaPath);
  if (!declaringSource) {
    throw new LoaderDiscoveryError("discovery-project-failure", "the declaring module is absent from the program");
  }
  const targetDeclaration = collectNodes(declaringSource, ts.isFunctionDeclaration).find(
    (node) => node.name?.text === LOADER_NAME,
  );
  if (!targetDeclaration) {
    throw new LoaderDiscoveryError("discovery-unresolved-symbol", `${LOADER_NAME} has no exported declaration`);
  }

  const resolveThroughAliases = (symbol: ts.Symbol | undefined): ts.Symbol | undefined => {
    let current = symbol;
    const seen = new Set<ts.Symbol>();
    while (current && (current.flags & ts.SymbolFlags.Alias) !== 0 && !seen.has(current)) {
      seen.add(current);
      const aliased = checker.getAliasedSymbol(current);
      if (!aliased || aliased === current) {
        break;
      }
      current = aliased;
    }

    return current;
  };

  const calls: LoaderCallSite[] = [];
  const violations: string[] = [];
  const vocabulary = new Set(
    deriveDeclaredVocabulary(parseModule(CONFIG_SCHEMA_PATH, readSource(configSchemaPath))) ?? [],
  );

  for (const path of analysedPaths) {
    const sourceFile = program.getSourceFile(path);
    if (!sourceFile) {
      throw new LoaderDiscoveryError("discovery-project-failure", `${path} could not be added to the program`);
    }
    const syntactic = program.getSyntacticDiagnostics(sourceFile);
    if (syntactic.length > 0) {
      throw new LoaderDiscoveryError(
        "discovery-parse-failure",
        `${path}: ${ts.flattenDiagnosticMessageText(syntactic[0]?.messageText, " ")}`,
      );
    }

    for (const binding of collectNodes(sourceFile, ts.isImportSpecifier)) {
      const declaration = binding.parent.parent.parent;
      const moduleSpecifier = declaration.moduleSpecifier;
      if (!ts.isStringLiteral(moduleSpecifier)) {
        continue;
      }
      const resolved = resolveWithinRepository(path, moduleSpecifier.text, scan, known);
      if (!resolved || !analysedKeys.has(analysisKey(resolved))) {
        continue;
      }
      const resolvedSymbol = resolveThroughAliases(checker.getSymbolAtLocation(binding.name));
      if (!resolvedSymbol || (resolvedSymbol.declarations ?? []).length === 0) {
        throw new LoaderDiscoveryError(
          "discovery-unresolved-symbol",
          `${path}: ${binding.name.text} imported from ${moduleSpecifier.text} resolves to no declaration`,
        );
      }
    }

    for (const call of collectNodes(sourceFile, ts.isCallExpression)) {
      const callee = call.expression;
      if (!ts.isIdentifier(callee) && !ts.isPropertyAccessExpression(callee)) {
        continue;
      }
      const resolved = resolveThroughAliases(checker.getSymbolAtLocation(callee));
      if (!resolved || !(resolved.declarations ?? []).includes(targetDeclaration)) {
        continue;
      }

      const line = sourceFile.getLineAndCharacterOfPosition(call.getStart(sourceFile)).line + 1;
      const relative = path.slice(REPOSITORY_ROOT.length + 1);
      const argument = call.arguments.length === 1 ? call.arguments[0] : undefined;
      if (!argument || !ts.isObjectLiteralExpression(argument)) {
        violations.push(`${relative}:${line} does not pass a single object-literal argument`);
        calls.push({
          file: relative,
          line,
          callee: callee.getText(sourceFile),
          argumentKind: "<none>",
          argumentText: null,
          admitted: false,
        });
        continue;
      }

      const property = argument.properties.find(
        (member) =>
          (ts.isPropertyAssignment(member) || ts.isShorthandPropertyAssignment(member)) &&
          member.name !== undefined &&
          ts.isIdentifier(member.name) &&
          member.name.text === MISSING_CONFIG_PARAMETER_NAME,
      );
      if (!property || !ts.isPropertyAssignment(property)) {
        violations.push(`${relative}:${line} does not pass ${MISSING_CONFIG_PARAMETER_NAME} as a plain property`);
        calls.push({
          file: relative,
          line,
          callee: callee.getText(sourceFile),
          argumentKind: "<missing>",
          argumentText: null,
          admitted: false,
        });
        continue;
      }

      const value = property.initializer;
      const isAdmittedLiteral =
        value.kind === ts.SyntaxKind.StringLiteral && vocabulary.has((value as ts.StringLiteral).text);
      if (!isAdmittedLiteral) {
        violations.push(
          `${relative}:${line} passes ${MISSING_CONFIG_PARAMETER_NAME} as ${ts.SyntaxKind[value.kind]}, not an admitted tuple-member string literal`,
        );
      }
      calls.push({
        file: relative,
        line,
        callee: callee.getText(sourceFile),
        argumentKind: ts.SyntaxKind[value.kind],
        argumentText: value.kind === ts.SyntaxKind.StringLiteral ? (value as ts.StringLiteral).text : null,
        admitted: isAdmittedLiteral,
      });
    }
  }

  return {
    calls: [...calls].sort((left, right) =>
      left.file === right.file ? left.line - right.line : left.file < right.file ? -1 : 1,
    ),
    violations,
    aliasModules: [...aliasPaths.values()].map((path) => path.slice(REPOSITORY_ROOT.length + 1)).sort(),
    candidateCallerFiles: candidateCallerFiles.map((path) => path.slice(REPOSITORY_ROOT.length + 1)).sort(),
    scannedFiles: scan.files.length,
  };
}
const SYNTHETIC_REVIEW_DIRECTORY = normalizeAnalysisPath(
  join(REPOSITORY_ROOT, "infrastructure/platform-runtime/__synthetic_review__"),
);
const ADMITTED_TUPLE_MEMBER =
  "STRIPE_SECRET_KEY, STRIPE_PUBLISHABLE_KEY, STRIPE_WEBHOOK_SECRET, and STRIPE_CONNECT_WEBHOOK_SECRET are required for Stripe payment processing and Connect money movement in production.";
const PLATFORM_API_ARGUMENT_ANCHOR = `    productionMissingConfigError:\n      "${ADMITTED_TUPLE_MEMBER}",`;

function syntheticImport(clause: string, specifier: string): string {
  return `${SYNTHETIC_IMPORT_KEYWORD} ${clause} ${SYNTHETIC_FROM_KEYWORD} ${JSON.stringify(specifier)};\n`;
}

function syntheticReexport(clause: string, specifier: string): string {
  return `${SYNTHETIC_EXPORT_KEYWORD} ${clause} ${SYNTHETIC_FROM_KEYWORD} ${JSON.stringify(specifier)};\n`;
}

/** Every future-site and discovery-refusal control is synthetic and adds no tracked repository file. */
function syntheticOverlay(entries: Readonly<Record<string, string>>): ReadonlyMap<string, string> {
  return new Map(
    Object.entries(entries).map(([name, text]) => [
      normalizeAnalysisPath(join(SYNTHETIC_REVIEW_DIRECTORY, name)),
      text,
    ]),
  );
}

function syntheticCallBody(callee: string, argument: string): string {
  return `\nexport function syntheticFutureSite() {\n  return ${callee}({\n    productionLike: false,\n    deploymentEnvironment: "dev",\n    productionMissingConfigError: ${argument},\n  });\n}\n`;
}

const ADMITTED_ARGUMENT_LITERAL = JSON.stringify(ADMITTED_TUPLE_MEMBER);

type FutureSiteControl = Readonly<{
  name: string;
  files: Readonly<Record<string, string>>;
  identifierFiles: Readonly<Record<string, string>>;
}>;

const FUTURE_SITE_CONTROLS: readonly FutureSiteControl[] = [
  {
    name: "future-call-site-direct-import",
    files: {
      "direct-import.ts": `${syntheticImport(`{ ${LOADER_NAME} }`, "../config-schema")}${syntheticCallBody(LOADER_NAME, ADMITTED_ARGUMENT_LITERAL)}`,
    },
    identifierFiles: {
      "direct-import.ts": `${syntheticImport(`{ ${LOADER_NAME} }`, "../config-schema")}const message = ${ADMITTED_ARGUMENT_LITERAL};\n${syntheticCallBody(LOADER_NAME, "message")}`,
    },
  },
  {
    name: "future-call-site-renamed-import",
    files: {
      "renamed-import.ts": `${syntheticImport(`{ ${LOADER_NAME} as loadProviderConfig }`, "../config-schema")}${syntheticCallBody("loadProviderConfig", ADMITTED_ARGUMENT_LITERAL)}`,
    },
    identifierFiles: {
      "renamed-import.ts": `${syntheticImport(`{ ${LOADER_NAME} as loadProviderConfig }`, "../config-schema")}const message = ${ADMITTED_ARGUMENT_LITERAL};\n${syntheticCallBody("loadProviderConfig", "message")}`,
    },
  },
  {
    name: "future-call-site-namespace-access",
    files: {
      "namespace-access.ts": `${syntheticImport("* as configSchema", "../config-schema")}${syntheticCallBody(`configSchema.${LOADER_NAME}`, ADMITTED_ARGUMENT_LITERAL)}`,
    },
    identifierFiles: {
      "namespace-access.ts": `${syntheticImport("* as configSchema", "../config-schema")}const message = ${ADMITTED_ARGUMENT_LITERAL};\n${syntheticCallBody(`configSchema.${LOADER_NAME}`, "message")}`,
    },
  },
  {
    // A two-level re-export whose calling file contains no occurrence of the loader's own spelling:
    // exactly the shape a bare-name scanner cannot see.
    name: "future-call-site-reexport",
    files: {
      "reexport-level-one.ts": syntheticReexport(`{ ${LOADER_NAME} as reexportedLoader }`, "../config-schema"),
      "reexport-level-two.ts": syntheticReexport("*", "./reexport-level-one"),
      "reexport-caller.ts": `${syntheticImport("{ reexportedLoader }", "./reexport-level-two")}${syntheticCallBody("reexportedLoader", ADMITTED_ARGUMENT_LITERAL)}`,
    },
    identifierFiles: {
      "reexport-level-one.ts": syntheticReexport(`{ ${LOADER_NAME} as reexportedLoader }`, "../config-schema"),
      "reexport-level-two.ts": syntheticReexport("*", "./reexport-level-one"),
      "reexport-caller.ts": `${syntheticImport("{ reexportedLoader }", "./reexport-level-two")}const message = ${ADMITTED_ARGUMENT_LITERAL};\n${syntheticCallBody("reexportedLoader", "message")}`,
    },
  },
  {
    // Placed in an otherwise call-free executable file of a declared executable extension.
    name: "future-call-site-call-free-file",
    files: {
      "call-free-file.mts": `${syntheticImport(`{ ${LOADER_NAME} }`, "../config-schema")}${syntheticCallBody(LOADER_NAME, ADMITTED_ARGUMENT_LITERAL)}`,
    },
    identifierFiles: {
      "call-free-file.mts": `${syntheticImport(`{ ${LOADER_NAME} }`, "../config-schema")}const message = ${ADMITTED_ARGUMENT_LITERAL};\n${syntheticCallBody(LOADER_NAME, "message")}`,
    },
  },
];

const CALLER_ARGUMENT_CONTROLS: readonly Readonly<{ name: string; replacement: string }>[] = [
  { name: "caller-passes-identifier", replacement: "    productionMissingConfigError: missingConfigMessage," },
  { name: "caller-passes-template", replacement: `    productionMissingConfigError: \`${ADMITTED_TUPLE_MEMBER}\`,` },
  {
    name: "caller-passes-fold",
    replacement: `    productionMissingConfigError:\n      "${ADMITTED_TUPLE_MEMBER.slice(0, 40)}" + "${ADMITTED_TUPLE_MEMBER.slice(40)}",`,
  },
  {
    name: "caller-passes-assertion",
    replacement: `    productionMissingConfigError:\n      "${ADMITTED_TUPLE_MEMBER}" as PlatformStripeProductionMissingConfigError,`,
  },
  {
    name: "caller-passes-spread",
    replacement: `    ...{ productionMissingConfigError: "${ADMITTED_TUPLE_MEMBER}" },`,
  },
  {
    name: "caller-passes-computed-name",
    replacement: `    ["productionMissingConfigError"]:\n      "${ADMITTED_TUPLE_MEMBER}",`,
  },
  {
    name: "caller-passes-conditional",
    replacement: `    productionMissingConfigError: providerRequired\n      ? "${ADMITTED_TUPLE_MEMBER}"\n      : "${ADMITTED_TUPLE_MEMBER}",`,
  },
  {
    name: "caller-passes-unadmitted-literal",
    replacement: '    productionMissingConfigError: "production Stripe config is required.",',
  },
];

describe("AC-F2 clause (1j) symbol-resolved caller inventory", () => {
  it("reports exactly thirteen calls, every argument an admitted tuple-member string literal", () => {
    const inventory = discoverLoaderCallers();

    expect(inventory.violations).toEqual([]);
    expect(inventory.calls).toHaveLength(13);
    expect(inventory.calls.filter((call) => call.argumentKind === "StringLiteral")).toHaveLength(13);
    expect(inventory.calls.every((call) => call.admitted)).toBe(true);
    expect(inventory.calls.filter((call) => call.file.startsWith("deployables/platform-api/src/"))).toHaveLength(1);
    expect(inventory.calls.filter((call) => call.file.startsWith("deployables/platform-worker/src/"))).toHaveLength(1);
    expect(inventory.calls.filter((call) => call.file === "scripts/platform-kubernetes-secret.test.mjs")).toHaveLength(
      1,
    );
    console.log(
      `[clause-1j] ${JSON.stringify({
        scannedFiles: inventory.scannedFiles,
        aliasModules: inventory.aliasModules,
        candidateCallerFiles: inventory.candidateCallerFiles,
        calls: inventory.calls.map((call) => `${call.file}:${call.line} ${call.callee} ${call.argumentKind}`),
      })}`,
    );
  });

  it("no discovered call is fed by an identifier and no PRODUCTION_MISSING_CONFIG_ERROR reference survives", () => {
    const inventory = discoverLoaderCallers();

    expect(inventory.calls.filter((call) => call.argumentKind === "Identifier")).toEqual([]);
    expect(
      readFileSync(join(REPOSITORY_ROOT, "infrastructure/platform-runtime/config-schema.test.ts"), "utf8"),
    ).not.toContain("PRODUCTION_MISSING_CONFIG_ERROR");
  });

  for (const control of CALLER_ARGUMENT_CONTROLS) {
    it(`control ${control.name} reddens the caller rule on its own`, () => {
      const mutated = mutateSource(PLATFORM_API_CONFIG_SOURCE, PLATFORM_API_ARGUMENT_ANCHOR, control.replacement);
      const inventory = discoverLoaderCallers({
        overlay: new Map([[normalizeAnalysisPath(PLATFORM_API_CONFIG_PATH), mutated]]),
      });

      expect(inventory.calls).toHaveLength(13);
      expect(inventory.violations).toHaveLength(1);
    });
  }

  for (const control of FUTURE_SITE_CONTROLS) {
    it(`control ${control.name} raises the derived inventory from thirteen to fourteen and is judged`, () => {
      const admitted = discoverLoaderCallers({ overlay: syntheticOverlay(control.files) });
      expect(admitted.calls).toHaveLength(14);
      expect(admitted.violations).toEqual([]);

      const refused = discoverLoaderCallers({ overlay: syntheticOverlay(control.identifierFiles) });
      expect(refused.calls).toHaveLength(14);
      expect(refused.violations).toHaveLength(1);
      expect(refused.violations[0]).toContain("Identifier");
    });
  }

  it("control discovery-unresolved-symbol refuses with its own named guard error", () => {
    expect(() =>
      discoverLoaderCallers({
        overlay: syntheticOverlay({
          "unresolved-symbol.ts": `${syntheticImport(`{ ${LOADER_NAME}, notAnExportedDeclaration }`, "../config-schema")}export const probe = [${LOADER_NAME}, notAnExportedDeclaration];\n`,
        }),
      }),
    ).toThrow(/^discovery-unresolved-symbol: /);
  });

  it("control discovery-parse-failure refuses with its own named guard error", () => {
    expect(() =>
      discoverLoaderCallers({
        overlay: syntheticOverlay({
          "parse-failure.ts": `${syntheticImport(`{ ${LOADER_NAME} }`, "../config-schema")}export function broken( {\n`,
        }),
      }),
    ).toThrow(/^discovery-parse-failure: /);
  });

  it("control discovery-project-failure refuses with its own named guard error", () => {
    expect(() =>
      discoverLoaderCallers({
        ports: {
          listSourceFiles: () => {
            throw new Error("synthetic project enumeration failure");
          },
          readSource: (path) => readFileSync(path, "utf8"),
        },
      }),
    ).toThrow(/^discovery-project-failure: /);
  });

  it("bare grep is only a lower bound and never the authority", () => {
    // Every current call is directly spelled, so the bare-spelling lower bound agrees at thirteen. The
    // renamed and re-exported future-site controls above are the shapes it cannot see.
    const inventory = discoverLoaderCallers();
    const spelled = inventory.calls.filter((call) => call.callee.includes(LOADER_NAME));

    expect(spelled).toHaveLength(inventory.calls.length);
  });
});
