import { execFile, execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { GIT_LISTING_MAX_BUFFER } from "./lib/git-listing.mjs";

const execFileAsync = promisify(execFile);
const repositoryRoot = path.resolve(".");
const wrapperPath = path.join(repositoryRoot, "infrastructure/platform-runtime/typescript-resolver-register.mjs");
const resolverPath = path.join(repositoryRoot, "infrastructure/platform-runtime/typescript-resolver.mjs");
// Every script that names the resolver, so that one with a misspelt registration is found too.
const registeringScripts = trackedScripts().filter((file) =>
  readFileSync(path.join(repositoryRoot, file), "utf8").includes("typescript-resolver"),
);
// Follows every literal import from one script and reports those Node cannot resolve, without running any of them.
const walkerSource = `import { statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
const root = pathToFileURL(process.argv[2]).href + "/";
const queue = [pathToFileURL(process.argv[3]).href];
const seen = new Set(queue);
const unresolved = [];
for (const moduleUrl of queue) {
  if (!/\\.[cm]?[jt]sx?$/u.test(new URL(moduleUrl).pathname)) continue;
  const source = await readFile(new URL(moduleUrl), "utf8");
  const specifiers = [
    /(?:^|[\\s;{(])(?:import|export)\\s[^'"();]*?from\\s*["']([^"']+)["']/gmu,
    /(?:^|[^.\\w])import\\s*\\(\\s*["']([^"']+)["']/gmu,
    /^\\s*import\\s+["']([^"']+)["']/gmu,
  ].flatMap((pattern) => [...source.matchAll(pattern)].map((match) => match[1]));
  for (const specifier of new Set(specifiers)) {
    try {
      const resolved = import.meta.resolve(specifier, moduleUrl);
      // import.meta.resolve answers with an address for a file that does not exist instead of throwing.
      if (resolved.startsWith("file:") && !statSync(new URL(resolved), { throwIfNoEntry: false })?.isFile()) {
        throw Object.assign(new Error("no such file"), { code: "ERR_MODULE_NOT_FOUND" });
      }
      if (resolved.startsWith(root) && !resolved.includes("/node_modules/") && !seen.has(resolved)) {
        seen.add(resolved);
        queue.push(resolved);
      }
    } catch (error) {
      unresolved.push(moduleUrl.slice(root.length) + " imports " + specifier + ": " + error.code);
    }
  }
}
console.log(JSON.stringify({ modules: seen.size, unresolved }));
`;
const wrapperPattern =
  /^import \{ register \} from "node:module";\r?\n\r?\nregister\("\.\/typescript-resolver\.mjs", import\.meta\.url\);\r?\n$/u;
const temporaryRoots = [];
let harness;

beforeAll(async () => {
  harness = await createCountingHarness();
});

afterAll(async () => {
  await Promise.all(temporaryRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe("TypeScript resolver register wrapper", () => {
  it("contains only the import and one direct registration call", async () => {
    const source = await readFile(wrapperPath, "utf8");
    expect(wrapperPattern.test(source)).toBe(true);
    for (const siblingControl of [
      'import { register } from "node:module";\n',
      `${source}process.on("exit", () => undefined);\n`,
      source.replace("typescript-resolver.mjs", "typescript-resolver-register.mjs"),
      source.replace("import.meta.url", 'new URL(".", import.meta.url)'),
    ]) {
      expect(wrapperPattern.test(siblingControl)).toBe(false);
    }
  });

  it.each([
    ["eager --import", "eager"],
    ["lazy import", "lazy"],
    ["eager plus lazy", "combined"],
    ["file-URL eager plus relative lazy", "file-url-combined"],
  ])("registers once under %s", async (_label, shape) => {
    await unlink(harness.counterPath).catch(() => undefined);
    const result = await runCountingShape(shape);
    expect(result.stderr).toBe("");
    expect(result.stdout.trim()).toBe("1");
  });

  it("adds no SIGTERM, SIGINT, or exit listeners", async () => {
    const source = `const signals = ["SIGTERM", "SIGINT", "exit"];
const before = Object.fromEntries(signals.map((signal) => [signal, process.listenerCount(signal)]));
await import(${JSON.stringify(pathToFileURL(wrapperPath).href)});
const after = Object.fromEntries(signals.map((signal) => [signal, process.listenerCount(signal)]));
console.log(JSON.stringify({ before, after }));
`;
    const result = await runNode(["--input-type=module", "--eval", source], repositoryRoot);
    expect(result.stderr).toBe("");
    const counts = JSON.parse(result.stdout.trim());
    expect(counts.after).toEqual(counts.before);
  });
});

describe("scripts that register the TypeScript resolver", () => {
  it("are found by what they contain", () => {
    expect(registeringScripts).toContain("scripts/discovery-search-identity-terms-populate.mjs");
  });

  it.each(registeringScripts)("%s registers the real resolver", (file) => {
    const source = readFileSync(path.join(repositoryRoot, file), "utf8");
    const [, registered] = /\bregister\(\s*"([^"]+)",\s*import\.meta\.url\s*\)/u.exec(source) ?? [];
    expect(registered, "register the resolver by its path from this script").toBeDefined();
    expect(path.resolve(repositoryRoot, path.dirname(file), registered)).toBe(resolverPath);
  });

  it.each(registeringScripts)("%s and everything it imports resolves", async (file) => {
    const { modules, unresolved } = await walkImports(repositoryRoot, path.join(repositoryRoot, file));
    expect(unresolved).toEqual([]);
    expect(modules).toBeGreaterThan(1);
  });

  it("names an import that no longer resolves, wherever it is reached from", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "typescript-resolver-walk-"));
    temporaryRoots.push(root);
    await mkdir(path.join(root, "parts"));
    await writeFile(path.join(root, "caller.mjs"), 'export const run = () => import("./parts");\n');
    await writeFile(
      path.join(root, "parts/index.ts"),
      'export { kept } from "./kept";\nimport "./gone";\nthrow new Error("the walk must not run modules");\n',
    );
    await writeFile(path.join(root, "parts/kept.ts"), "export const kept: boolean = true;\n");
    expect(await walkImports(root, path.join(root, "caller.mjs"))).toEqual({
      modules: 3,
      unresolved: ["parts/index.ts imports ./gone: ERR_MODULE_NOT_FOUND"],
    });
  });
});

async function walkImports(root, file) {
  const walker = path.join(harness.root, "walk-imports.mjs");
  await writeFile(walker, walkerSource);
  const { stdout } = await runNode(
    ["--experimental-import-meta-resolve", "--import", pathToFileURL(wrapperPath).href, walker, root, file],
    root,
  );
  return JSON.parse(stdout);
}

async function createCountingHarness() {
  const root = await mkdtemp(path.join(tmpdir(), "typescript-resolver-register-"));
  temporaryRoots.push(root);
  const counterPath = path.join(root, "registrations.txt");
  const wrapperCopyPath = path.join(root, "typescript-resolver-register.mjs");
  const hookPath = path.join(root, "typescript-resolver.mjs");
  const lazyChildPath = path.join(root, "lazy-child.mjs");
  const combinedChildPath = path.join(root, "combined-child.mjs");
  await writeFile(wrapperCopyPath, await readFile(wrapperPath, "utf8"));
  await writeFile(
    hookPath,
    `import { appendFileSync } from "node:fs";
export function initialize() { appendFileSync(${JSON.stringify(counterPath)}, "registered\\n"); }
export async function resolve(specifier, context, nextResolve) { return nextResolve(specifier, context); }
`,
  );
  await writeFile(
    lazyChildPath,
    `import { readFileSync } from "node:fs";
await import("./typescript-resolver-register.mjs");
await import("node:path");
console.log(readFileSync(${JSON.stringify(counterPath)}, "utf8").trim().split(/\\r?\\n/u).length);
`,
  );
  await writeFile(
    combinedChildPath,
    `import { readFileSync } from "node:fs";
await import("./typescript-resolver-register.mjs");
await import("node:path");
console.log(readFileSync(${JSON.stringify(counterPath)}, "utf8").trim().split(/\\r?\\n/u).length);
`,
  );
  return { root, counterPath, wrapperCopyPath, lazyChildPath, combinedChildPath };
}

async function runCountingShape(shape) {
  const wrapperUrl = pathToFileURL(harness.wrapperCopyPath).href;
  const wrapperSpecifier = "./typescript-resolver-register.mjs";
  if (shape === "lazy") return runNode([harness.lazyChildPath], harness.root);
  if (shape === "combined") {
    return runNode(["--import", wrapperSpecifier, harness.combinedChildPath], harness.root);
  }
  if (shape === "file-url-combined") {
    return runNode(["--import", wrapperUrl, harness.combinedChildPath], harness.root);
  }
  const source = `import { readFileSync } from "node:fs";
await import("node:path");
console.log(readFileSync(${JSON.stringify(harness.counterPath)}, "utf8").trim().split(/\\r?\\n/u).length);
`;
  return runNode(["--import", wrapperSpecifier, "--input-type=module", "--eval", source], harness.root);
}

function trackedScripts() {
  return execFileSync("git", ["ls-files", "scripts/*.mjs"], {
    cwd: repositoryRoot,
    encoding: "utf8",
    maxBuffer: GIT_LISTING_MAX_BUFFER,
  })
    .split(/\r?\n/u)
    .filter((file) => file && !file.endsWith(".test.mjs"));
}

async function runNode(arguments_, cwd) {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, arguments_, {
      cwd,
      encoding: "utf8",
      env: process.env,
    });
    return { status: 0, stdout, stderr };
  } catch (error) {
    throw new Error(`Node child failed (${arguments_.join(" ")}):\n${error.stderr ?? error.message}`);
  }
}
