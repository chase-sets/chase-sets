import { cp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { isBuiltin } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import ts from "@chase-sets/typescript-compiler-api";
import { acquireHeavySlot } from "./lib/heavy-slot.mjs";

const defaultRepoRoot = fileURLToPath(new URL("../", import.meta.url));
// Each service lists the sources of the one-shot commands that releases start beside it, each built to dist/<name>.js.
const services = new Map([
  [
    "platform-api",
    [
      "src/bootstrap.ts",
      "src/representative-commerce-state.ts",
      "src/admin-qa-actor-fixtures.ts",
      "scripts/activate-agent-grant-revocation.mts",
    ],
  ],
  ["platform-worker", []],
]);
const assetCopies = [
  {
    source: "bounded-contexts/platform-operations/features/support-requests/api/evidence-canonicalization.ts",
    reference: "./__fixtures__/evidence/",
    destination: "__fixtures__/evidence",
  },
  // Standalone API builds can run without the widgets. Docker builds Agent Apps first.
  ...["product-cards", "cart-review", "checkout-handoff"].map((widget) => ({
    source: "deployables/platform-api/src/main.ts",
    reference: `../../agent-apps/build/${widget}.html`,
    destination: `${widget}.html`,
    optional: true,
  })),
];
const portable = (value) => value.replaceAll("\\", "/");

// `import.meta.url === pathToFileURL(process.argv[1]).href`, the check that runs a command when Node starts its file.
function isMainGuard(node) {
  const comparison = node.parent;
  return (
    ts.isBinaryExpression(comparison) &&
    comparison.left === node &&
    comparison.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken &&
    comparison.right.getText() === "pathToFileURL(process.argv[1]).href"
  );
}

function relocateAssetReferences(contents, source, usedAssets, guards) {
  const file = ts.createSourceFile(source, contents, ts.ScriptTarget.Latest, true);
  const replacements = [];
  function visit(node) {
    if (
      ts.isPropertyAccessExpression(node) &&
      node.name.text === "url" &&
      ts.isMetaProperty(node.expression) &&
      node.expression.keywordToken === ts.SyntaxKind.ImportKeyword &&
      node.expression.name.text === "meta"
    ) {
      if (guards.has(source) && isMainGuard(node)) {
        guards.set(source, true);
        return;
      }
      const parent = node.parent;
      const literal =
        ts.isNewExpression(parent) &&
        ts.isIdentifier(parent.expression) &&
        parent.expression.text === "URL" &&
        parent.arguments?.[1] === node &&
        ts.isStringLiteral(parent.arguments[0])
          ? parent.arguments[0]
          : undefined;
      const copy = literal && assetCopies.find((copy) => copy.source === source && copy.reference === literal.text);
      if (!copy) {
        throw new Error(
          `Unlisted import.meta.url asset reference in ${source}:${file.getLineAndCharacterOfPosition(node.pos).line + 1}`,
        );
      }
      usedAssets.add(copy);
      const bundledReference = `./${copy.destination}${copy.reference.endsWith("/") ? "/" : ""}`;
      if (bundledReference !== literal.text) {
        replacements.push({ start: literal.getStart(file), end: literal.end, text: JSON.stringify(bundledReference) });
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(file);
  for (const { start, end, text } of replacements.reverse()) {
    contents = contents.slice(0, start) + text + contents.slice(end);
  }
  return contents;
}

export async function bundleNodeService({ repoRoot = defaultRepoRoot, deployable }) {
  const commands = services.get(deployable);
  if (!commands) throw new Error(`Unknown Node service: ${deployable}`);
  const root = path.resolve(repoRoot);
  const service = path.join(root, "deployables", deployable);
  const outdir = path.join(service, "dist");
  // The closed service names above keep cleanup inside the selected service's dist.
  await rm(outdir, { recursive: true, force: true });
  const usedAssets = new Set();
  const { metafile, externals } = await bundle({
    root,
    outdir,
    usedAssets,
    entryPoints: {
      "observability-prelude": path.join(service, "src/observability-prelude.ts"),
      service: path.join(service, "src/main.ts"),
    },
  });
  if (commands.length) await bundleCommands({ root, service, outdir, usedAssets, commands });
  for (const copy of usedAssets) {
    const source = path.resolve(root, path.dirname(copy.source), copy.reference);
    const destination = path.join(outdir, copy.destination);
    await mkdir(path.dirname(destination), { recursive: true });
    try {
      await cp(source, destination, { recursive: true });
    } catch (error) {
      if (!copy.optional || error.code !== "ENOENT" || error.path !== source) throw error;
    }
  }
  // Static service imports must not run until the prelude has installed instrumentation.
  await writeFile(
    path.join(outdir, "main.js"),
    'import "./observability-prelude.js";\nawait import("./service.js");\n',
  );
  await writeFile(path.join(outdir, "metafile.json"), JSON.stringify({ ...metafile, externals }, null, 2) + "\n");
  return { metafile, externals };
}

// Commands share chunks with each other but not with the service, whose own bundle they must not change.
async function bundleCommands({ root, service, outdir, usedAssets, commands }) {
  const entryPoints = Object.fromEntries(
    commands.map((source) => [path.parse(source).name, path.join(service, source)]),
  );
  const guards = new Map(Object.values(entryPoints).map((entry) => [portable(path.relative(root, entry)), false]));
  const { metafile } = await bundle({ root, outdir, usedAssets, entryPoints, guards });
  for (const [source, guarded] of guards) {
    // A command that another one imports moves to a shared chunk, where its guard never matches the started file.
    const output = Object.values(metafile.outputs).find((candidate) => candidate.entryPoint === source);
    if (!guarded || !output?.inputs[source]) {
      throw new Error(`${source} would do nothing when started: its entry file has no main guard`);
    }
  }
}

async function bundle({ root, outdir, usedAssets, entryPoints, guards = new Map() }) {
  const externals = [];
  const result = await build({
    absWorkingDir: root,
    entryPoints,
    outdir,
    bundle: true,
    splitting: true,
    format: "esm",
    platform: "node",
    target: "node24",
    conditions: ["node"],
    mainFields: ["main"],
    sourcemap: true,
    metafile: true,
    logLevel: "silent",
    plugins: [
      {
        name: "workspace-code-only",
        setup(bundler) {
          bundler.onResolve({ filter: /.*/ }, async (args) => {
            if (args.pluginData?.resolved || isBuiltin(args.path)) return;
            const resolved = await bundler.resolve(args.path, {
              resolveDir: args.resolveDir,
              kind: args.kind,
              importer: args.importer,
              pluginData: { resolved: true },
            });
            if (resolved.errors.length) return { errors: resolved.errors };
            if (!portable(resolved.path).includes("/node_modules/")) return resolved;
            const external = portable(path.relative(outdir, resolved.path));
            const specifier = external.startsWith(".") ? external : `./${external}`;
            externals.push({
              importer: args.importer,
              specifier: args.path,
              resolved: resolved.path,
              external: specifier,
            });
            return { path: specifier, external: true };
          });
          bundler.onLoad({ filter: /\.[cm]?[jt]sx?$/ }, async (args) => {
            const source = portable(path.relative(root, args.path));
            const contents = await readFile(args.path, "utf8");
            const relocated = relocateAssetReferences(contents, source, usedAssets, guards);
            if (relocated !== contents) {
              return {
                contents: relocated,
                loader: path.extname(args.path).replace(/^\.[cm]?/, ""),
                resolveDir: path.dirname(args.path),
              };
            }
          });
        },
      },
    ],
  });
  return { metafile: result.metafile, externals };
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  acquireHeavySlot("build");
  await bundleNodeService({ deployable: process.argv[2] });
}
