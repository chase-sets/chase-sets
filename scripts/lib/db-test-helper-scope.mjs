import { execFileSync } from "node:child_process";
import path from "node:path";
import { normalizePath } from "./repo.mjs";

const codeFiles = ["*.ts", "*.tsx", "*.mts", "*.mjs", "*.js", "*.cjs"];
const withoutExtension = (file) => file.replace(/\.[cm]?[jt]sx?$/, "");

// Reading the whole checkout takes about a second, and the repository read guard classifies many files in one process.
const quotedPathsByCheckout = new Map();

/**
 * Lists each code file with the relative paths and package names it quotes. Throws when the search fails. Prettier keeps
 * imports in double quotes. Not followed: a path built at run time, an import of a directory for its index, a wildcard
 * package export and a query such as ?raw. No import of a repository script goes through the last three.
 */
function readQuotedPaths(baseDir) {
  const known = quotedPathsByCheckout.get(baseDir);
  if (known) return known;
  const pattern = '"(\\.\\.?|@chase-sets)/[^"]+"';
  let output;
  try {
    // Without -a, a file with a NUL byte prints one line that names no path.
    output = execFileSync("git", ["grep", "-azoE", "--full-name", pattern, "--", ...codeFiles], {
      cwd: baseDir,
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (error) {
    // Git exits with 1 when nothing matches.
    if (error.status !== 1 || error.stdout || error.stderr) throw error;
    output = "";
  }
  const quotedPaths = output
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const [file, quoted] = line.split("\0");
      return [file, quoted.slice(1, -1)];
    });
  quotedPathsByCheckout.set(baseDir, quotedPaths);
  return quotedPaths;
}

/** Maps each file, without its code extension, to the files that name it in a relative path or a package export. */
export function readTestImporters(baseDir, workspaces) {
  const exported = new Map();
  for (const { dir, packageJson } of workspaces) {
    for (const [name, file] of Object.entries(packageJson.exports ?? {})) {
      if (typeof file !== "string") continue;
      exported.set(
        path.posix.join(packageJson.name, name),
        normalizePath(path.relative(baseDir, path.join(dir, file))),
      );
    }
  }
  const importers = new Map();
  for (const [file, name] of readQuotedPaths(baseDir)) {
    const target = withoutExtension(
      name.startsWith(".") ? path.posix.join(path.posix.dirname(file), name) : (exported.get(name) ?? name),
    );
    importers.set(target, (importers.get(target) ?? new Set()).add(file));
  }
  return importers;
}

function usersOf(file, importers, through = /./) {
  const found = new Set([file]);
  for (const user of found) {
    for (const importer of importers.get(withoutExtension(user)) ?? []) if (through.test(importer)) found.add(importer);
  }
  return [...found];
}

/** Returns the unit tests and Vitest configurations that import a repository script, directly or through other files. */
export function unitTestsOfScript(script, importers) {
  return usersOf(script, importers).filter((file) =>
    /(?<!\.db)\.test\.tsx?$|(?:^|\/)vitest\.config\.(?:ts|mjs)$/.test(file),
  );
}

/**
 * Returns the DB tests that use a changed test helper, when more DB tests than other tests use it. The unit
 * tests already cover the rest: one DB test uses the native API comparison's helpers and about a hundred others do.
 * Only TypeScript importers count, so that a unit test behind a script does not outvote a DB test.
 */
export function dbTestsOfHelper(helper, importers) {
  const tests = usersOf(helper, importers, /\.tsx?$/).filter((file) => /\.(?:test|spec)\.tsx?$/.test(file));
  const dbTests = tests.filter((file) => /\.db\.test\.tsx?$/.test(file));
  return dbTests.length * 2 > tests.length ? dbTests : [];
}
