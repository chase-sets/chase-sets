import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import ts from "@chase-sets/typescript-compiler-api";
import { GIT_LISTING_MAX_BUFFER } from "../lib/git-listing.mjs";

const productionRoots = [
  "bounded-contexts",
  "contracts",
  "deployables",
  "infrastructure",
  "packages",
  "asset-env.d.ts",
  "tailwind.config.ts",
];
const productionExclusions = [/(?:^|\/)(?:tests|__tests__|build|dist|coverage)(?:\/|$)/, /\.(?:test|spec|tmp)\.[^/]+$/];
const productionExtensions = new Set([".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"]);

export function enumerateTrackedRoots(repoRoot, roots = productionRoots, exclusions = productionExclusions) {
  const normalizedRoots = roots.map(normalizePath);
  const tracked = execFileSync("git", ["ls-files", "-z", "--cached", "--", ...normalizedRoots], {
    cwd: repoRoot,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    maxBuffer: GIT_LISTING_MAX_BUFFER,
    windowsHide: true,
  });

  return tracked
    .split("\0")
    .filter(Boolean)
    .map(normalizePath)
    .filter((file) => isUnderRoots(file, normalizedRoots))
    .filter((file) => productionExtensions.has(extensionOf(file)))
    .filter((file) => exclusions.every((exclusion) => !matchesExclusion(file, exclusion)))
    .sort(compareCodeUnits);
}

export function createTrackedProgram(repoRoot, rootFileNames) {
  const independentlyDiscoveredRoots = enumerateTrackedRoots(repoRoot, productionRoots, productionExclusions);
  assertEqualStringSets(
    independentlyDiscoveredRoots,
    rootFileNames.map((file) => normalizeRepoFile(repoRoot, file)),
    "tracked roots and Program construction roots differ",
  );

  const configPath = path.join(repoRoot, "tsconfig.json");
  const config = ts.readConfigFile(configPath, ts.sys.readFile);
  if (config.error) throw new Error(formatDiagnostics([config.error], repoRoot));

  const parsed = ts.parseJsonConfigFileContent(
    config.config,
    ts.sys,
    repoRoot,
    {
      allowJs: true,
      checkJs: false,
      noEmit: true,
      skipLibCheck: true,
    },
    configPath,
  );
  if (parsed.errors.length > 0) throw new Error(formatDiagnostics(parsed.errors, repoRoot));

  const absoluteRoots = rootFileNames.map((file) =>
    path.isAbsolute(file) ? path.normalize(file) : path.join(repoRoot, ...normalizePath(file).split("/")),
  );
  const program = ts.createProgram({ rootNames: absoluteRoots, options: parsed.options });
  const optionsDiagnostics = program.getOptionsDiagnostics();
  if (optionsDiagnostics.length > 0) throw new Error(formatDiagnostics(optionsDiagnostics, repoRoot));

  assertEqualStringSets(
    independentlyDiscoveredRoots,
    program.getRootFileNames().map((file) => normalizeRepoFile(repoRoot, file)),
    "tracked roots and Program root files differ",
  );
  const unloadedRoots = independentlyDiscoveredRoots.filter(
    (file) => program.getSourceFile(path.join(repoRoot, ...file.split("/"))) === undefined,
  );
  if (unloadedRoots.length > 0) {
    throw new Error(`Program did not load tracked roots: ${unloadedRoots.join(", ")}`);
  }

  return program;
}

export async function withTemporaryCorpus(seed, run) {
  const temporaryRoot = mkdtempSync(path.join(tmpdir(), "chase-sets-tracked-program-"));
  try {
    execFileSync("git", ["init", "--quiet"], { cwd: temporaryRoot, stdio: "ignore", windowsHide: true });
    execFileSync("git", ["config", "user.email", "fixture@chase-sets.test"], {
      cwd: temporaryRoot,
      stdio: "ignore",
      windowsHide: true,
    });
    execFileSync("git", ["config", "user.name", "Chase Sets Fixture"], {
      cwd: temporaryRoot,
      stdio: "ignore",
      windowsHide: true,
    });

    const entries = typeof seed === "function" ? await seed(temporaryRoot) : seed;
    if (entries && typeof entries === "object") {
      for (const [relativeFile, contents] of Object.entries(entries)) {
        const target = path.resolve(temporaryRoot, ...normalizePath(relativeFile).split("/"));
        if (target !== temporaryRoot && !target.startsWith(`${temporaryRoot}${path.sep}`)) {
          throw new Error(`Temporary corpus entry escapes its repository: ${relativeFile}`);
        }
        mkdirSync(path.dirname(target), { recursive: true });
        writeFileSync(target, String(contents), "utf8");
      }
    }
    execFileSync("git", ["add", "--all"], { cwd: temporaryRoot, stdio: "ignore", windowsHide: true });
    return await run(temporaryRoot);
  } finally {
    rmSync(temporaryRoot, { recursive: true, force: true });
  }
}

function extensionOf(file) {
  if (file.endsWith(".d.ts")) return ".ts";
  return path.posix.extname(file);
}

function isUnderRoots(file, roots) {
  return roots.some((root) => file === root || (!path.posix.extname(root) && file.startsWith(`${root}/`)));
}

function matchesExclusion(file, exclusion) {
  if (exclusion instanceof RegExp) return exclusion.test(file);
  if (typeof exclusion === "function") return exclusion(file);
  return file === normalizePath(exclusion) || file.startsWith(`${normalizePath(exclusion)}/`);
}

function uniqueSorted(values) {
  return [...new Set(values)].sort(compareCodeUnits);
}

function equalStringArrays(left, right) {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

function assertEqualStringSets(expected, actual, message) {
  const normalizedExpected = uniqueSorted(expected.map(normalizePath));
  const normalizedActual = uniqueSorted(actual.map(normalizePath));
  if (!equalStringArrays(normalizedExpected, normalizedActual)) {
    const missing = normalizedExpected.filter((value) => !normalizedActual.includes(value));
    const unexpected = normalizedActual.filter((value) => !normalizedExpected.includes(value));
    throw new Error(`${message}; missing=[${missing.join(", ")}], unexpected=[${unexpected.join(", ")}]`);
  }
}

function formatDiagnostics(diagnostics, repoRoot) {
  return ts.formatDiagnostics(diagnostics, {
    getCanonicalFileName: normalizePath,
    getCurrentDirectory: () => repoRoot,
    getNewLine: () => "\n",
  });
}

function normalizeRepoFile(repoRoot, file) {
  const absolute = path.isAbsolute(file) ? file : path.join(repoRoot, file);
  return normalizePath(path.relative(repoRoot, absolute));
}

function normalizePath(value) {
  return value.replaceAll("\\", "/");
}

function compareCodeUnits(left, right) {
  return left < right ? -1 : left > right ? 1 : 0;
}
