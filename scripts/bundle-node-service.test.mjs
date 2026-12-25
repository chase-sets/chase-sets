import { execFileSync, spawnSync } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { bundleNodeService } from "./bundle-node-service.mjs";

const repoRoot = fileURLToPath(new URL("../", import.meta.url));
const roots = [];
const assetSource = "bounded-contexts/platform-operations/features/support-requests/api/evidence-canonicalization.ts";
const bundledDeployables = ["platform-api", "platform-worker"];
const apiCommands = ["bootstrap", "representative-commerce-state", "admin-qa-actor-fixtures"];
// The release script starts this one in the serving pod, so it has no package script.
const revocationCommand = "activate-agent-grant-revocation";

function commandSource(name, imports = "") {
  return `import { pathToFileURL } from "node:url";
${imports}
export async function run(args) { console.log(["${name} ran", ...args].join(" ")); }
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) void run(process.argv.slice(2));
`;
}

function start(f, file, ...args) {
  return execFileSync(process.execPath, [path.join(f.dist, file), ...args], { encoding: "utf8", timeout: 30_000 });
}

async function put(root, name, contents) {
  const target = path.join(root, name);
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, contents);
}

async function fixture(name = "platform-api") {
  const root = await mkdtemp(path.join(tmpdir(), "bundle-node-service-"));
  roots.push(root);
  const service = `deployables/${name}`;
  await put(root, "package.json", JSON.stringify({ type: "module" }));
  await put(
    root,
    `${service}/src/observability-prelude.ts`,
    "globalThis.preludeRuns = (globalThis.preludeRuns ?? 0) + 1;\n",
  );
  await put(root, `${service}/src/main.ts`, 'import "./observability-prelude";\nconsole.log("service started");\n');
  if (name === "platform-api") {
    for (const command of apiCommands) await put(root, `${service}/src/${command}.ts`, commandSource(command));
    await put(root, `${service}/scripts/${revocationCommand}.mts`, commandSource(revocationCommand));
  }
  return { root, service, dist: path.join(root, service, "dist"), name };
}

afterEach(async () => {
  // Only directories returned by mkdtemp above are removed.
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe("bundle-node-service", () => {
  it("build and start:production use the prebuilt bundle for both deployables", async () => {
    for (const name of bundledDeployables) {
      const manifest = JSON.parse(await readFile(path.join(repoRoot, "deployables", name, "package.json"), "utf8"));
      expect(manifest.scripts["start:production"]).toBe("node --enable-source-maps dist/main.js");
      expect(manifest.scripts.build).toBe(`node ../../scripts/bundle-node-service.mjs ${name}`);
    }
  });

  it.each(["platform-api", "platform-worker"])(
    "evaluates the observability prelude before any third-party module (%s)",
    async (name) => {
      const f = await fixture(name);
      await put(
        f.root,
        `${f.service}/node_modules/instrumented/package.json`,
        '{"type":"module","exports":"./index.js"}',
      );
      await put(
        f.root,
        `${f.service}/node_modules/instrumented/index.js`,
        'if (globalThis.preludeRuns !== 1) throw new Error("instrumentation must run exactly once before dependencies"); console.log("patched");',
      );
      await put(
        f.root,
        `${f.service}/src/main.ts`,
        'import "./observability-prelude"; import "instrumented"; console.log("started");',
      );
      const { metafile } = await bundleNodeService({ repoRoot: f.root, deployable: name });
      const launcher = await readFile(path.join(f.dist, "main.js"), "utf8");
      expect(launcher).toBe('import "./observability-prelude.js";\nawait import("./service.js");\n');
      const prelude = Object.values(metafile.outputs).find((output) =>
        output.entryPoint?.endsWith("observability-prelude.ts"),
      );
      expect(prelude.imports.filter((edge) => edge.path.includes("instrumented"))).toEqual([]);
      expect(
        execFileSync(process.execPath, [path.join(f.dist, "main.js")], { encoding: "utf8", timeout: 30_000 }),
      ).toBe("patched\nstarted\n");
    },
  );

  it("starts every production command of platform-api from its bundle", async () => {
    const { scripts } = JSON.parse(
      await readFile(path.join(repoRoot, "deployables/platform-api/package.json"), "utf8"),
    );
    const production = Object.keys(scripts).filter((name) => name.endsWith(":production") && !name.startsWith("start"));
    expect(production.sort()).toEqual(apiCommands.map((name) => `${name}:production`).sort());
    for (const name of apiCommands) {
      expect(scripts[`${name}:production`]).toBe(`node --enable-source-maps dist/${name}.js`);
    }
  });

  it("runs a bundled command with its arguments, and only the one Node started", async () => {
    const f = await fixture();
    await put(f.root, "infrastructure/shared/index.ts", 'console.log("shared loaded");');
    for (const name of apiCommands) {
      await put(
        f.root,
        `${f.service}/src/${name}.ts`,
        commandSource(name, 'import "../../../infrastructure/shared/index";'),
      );
    }
    await bundleNodeService({ repoRoot: f.root, deployable: f.name });
    for (const name of apiCommands) {
      expect(start(f, `${name}.js`, "--selector")).toBe(`shared loaded\n${name} ran --selector\n`);
    }
    expect(start(f, `${revocationCommand}.js`, "--status")).toBe(`${revocationCommand} ran --status\n`);
    expect(start(f, "main.js")).toBe("service started\n");
  });

  it("builds the revocation command where the release script looks for it in the serving pod", async () => {
    const f = await fixture();
    await bundleNodeService({ repoRoot: f.root, deployable: f.name });
    const release = await readFile(path.join(repoRoot, "scripts/agent-grant-revocation-release.mjs"), "utf8");
    const constant = (name) => new RegExp(`^const ${name} = "([^"]+)";$`, "m").exec(release)[1];
    const bundle = path.join(f.root, constant("apiDirectory"), constant("activationBundle"));
    expect(await readFile(bundle, "utf8")).toContain(`${revocationCommand} ran`);
    expect(
      await readFile(path.join(repoRoot, constant("apiDirectory"), constant("activationCommand")), "utf8"),
    ).toMatch(/"--status"/);
  });

  it("refuses a command that the service imports", async () => {
    const f = await fixture();
    await put(f.root, `${f.service}/src/main.ts`, 'import "./bootstrap"; console.log("service started");');
    await expect(bundleNodeService({ repoRoot: f.root, deployable: f.name })).rejects.toThrow(
      /Unlisted import.meta.url asset reference.*bootstrap.ts/,
    );
  });

  it("refuses a command whose guard another command's import moves out of its own file", async () => {
    const f = await fixture();
    await put(
      f.root,
      `${f.service}/src/representative-commerce-state.ts`,
      commandSource("other", 'import { run as bootstrap } from "./bootstrap"; export { bootstrap };'),
    );
    await expect(bundleNodeService({ repoRoot: f.root, deployable: f.name })).rejects.toThrow(
      /src\/bootstrap.ts would do nothing when started/,
    );
  });

  it("refuses a command without the main guard Node's started file satisfies", async () => {
    const f = await fixture();
    await put(f.root, `${f.service}/src/bootstrap.ts`, "export async function run() {}");
    await expect(bundleNodeService({ repoRoot: f.root, deployable: f.name })).rejects.toThrow(
      /bootstrap.ts would do nothing when started/,
    );
    await put(
      f.root,
      `${f.service}/src/bootstrap.ts`,
      commandSource("bootstrap").replace("import.meta.url ===", "import.meta.url !=="),
    );
    await expect(bundleNodeService({ repoRoot: f.root, deployable: f.name })).rejects.toThrow(
      /Unlisted import.meta.url asset reference.*bootstrap.ts/,
    );
  });

  it("keeps third-party packages external at the path each importer resolves", async () => {
    const f = await fixture();
    for (const [workspace, version] of [
      [f.service, "one"],
      ["infrastructure/adapter", "two"],
    ]) {
      await put(
        f.root,
        `${workspace}/node_modules/versioned/package.json`,
        '{"type":"module","exports":{"import":"./import.js","require":"./require.cjs"}}',
      );
      await put(f.root, `${workspace}/node_modules/versioned/import.js`, `export default ${JSON.stringify(version)};`);
      await put(f.root, `${workspace}/node_modules/versioned/require.cjs`, 'module.exports = "wrong condition";');
    }
    await put(f.root, "infrastructure/adapter/index.ts", 'export { default as second } from "versioned";');
    await put(
      f.root,
      `${f.service}/src/main.ts`,
      'import first from "versioned"; import { second } from "../../../infrastructure/adapter/index"; console.log(first, second);',
    );
    const { metafile, externals } = await bundleNodeService({ repoRoot: f.root, deployable: f.name });
    expect(Object.keys(metafile.inputs).some((input) => input.includes("node_modules"))).toBe(false);
    expect(externals.filter((edge) => edge.specifier === "versioned")).toHaveLength(2);
    for (const edge of externals) {
      expect(edge.resolved).toBe(
        path.join(path.dirname(createRequire(edge.importer).resolve("versioned")), "import.js"),
      );
      expect(path.resolve(f.dist, edge.external)).toBe(edge.resolved);
      expect(
        Object.values(metafile.outputs)
          .flatMap((output) => output.imports)
          .some((entry) => entry.external && entry.path === edge.external),
      ).toBe(true);
    }
    expect(execFileSync(process.execPath, [path.join(f.dist, "main.js")], { encoding: "utf8", timeout: 30_000 })).toBe(
      "one two\n",
    );
  });

  it("fails on an unlisted import.meta.url asset reference", async () => {
    const f = await fixture();
    await put(f.root, `${f.service}/src/main.ts`, 'console.log(new URL("./missing.json", import.meta.url));');
    await expect(bundleNodeService({ repoRoot: f.root, deployable: f.name })).rejects.toThrow(
      /Unlisted import.meta.url asset reference.*main.ts/,
    );
  });

  it("rejects an unlisted asset even inside the listed source file", async () => {
    const f = await fixture();
    await put(f.root, assetSource, 'console.log(new URL("./another.json", import.meta.url));');
    await put(f.root, `${f.service}/src/main.ts`, `import "../../../${assetSource}";`);
    await expect(bundleNodeService({ repoRoot: f.root, deployable: f.name })).rejects.toThrow(
      /Unlisted import.meta.url asset reference/,
    );
  });

  it("copies the support evidence golden fixtures beside the bundle", async () => {
    const f = await fixture();
    const sourceDirectory = path.dirname(assetSource);
    await mkdir(path.join(f.root, sourceDirectory), { recursive: true });
    await cp(path.join(repoRoot, sourceDirectory, "__fixtures__"), path.join(f.root, sourceDirectory, "__fixtures__"), {
      recursive: true,
    });
    await put(f.root, assetSource, 'export const fixtures = new URL("./__fixtures__/evidence/", import.meta.url);');
    await put(
      f.root,
      `${f.service}/src/main.ts`,
      `import { fixtures } from "../../../${assetSource}"; import { readdirSync } from "node:fs"; console.log(readdirSync(fixtures).sort().join("\\n"));`,
    );
    await bundleNodeService({ repoRoot: f.root, deployable: f.name });
    const { readdir } = await import("node:fs/promises");
    const originals = path.join(repoRoot, sourceDirectory, "__fixtures__/evidence");
    const files = (await readdir(originals)).sort();
    for (const file of files)
      expect(await readFile(path.join(f.dist, "__fixtures__/evidence", file))).toEqual(
        await readFile(path.join(originals, file)),
      );
    expect(
      execFileSync(process.execPath, [path.join(f.dist, "main.js")], { encoding: "utf8", timeout: 30_000 }).trim(),
    ).toBe(files.join("\n"));
  });

  it.each(
    ["product-cards", "cart-review", "checkout-handoff"].flatMap((widget) => [
      [widget, true],
      [widget, false],
    ]),
  )("loads the bundled %s HTML only when built (built: %s)", async (widget, built) => {
    const f = await fixture();
    const html = `<!doctype html><title>${widget}</title>`;
    const asset = `deployables/agent-apps/build/${widget}.html`;
    if (built) await put(f.root, asset, html);
    await put(
      f.root,
      `${f.service}/src/main.ts`,
      `import { readFile } from "node:fs/promises";
const html = await readFile(new URL("../../agent-apps/build/${widget}.html", import.meta.url), "utf8")
  .catch((error) => { if (error.code !== "ENOENT") throw error; });
console.log(html ?? "unavailable");`,
    );
    await bundleNodeService({ repoRoot: f.root, deployable: f.name });
    const copy = readFile(path.join(f.dist, `${widget}.html`), "utf8");
    if (built) {
      await expect(copy).resolves.toBe(html);
      await rm(path.join(f.root, asset));
    } else {
      await expect(copy).rejects.toMatchObject({ code: "ENOENT" });
    }
    expect(execFileSync(process.execPath, [path.join(f.dist, "main.js")], { encoding: "utf8", timeout: 30_000 })).toBe(
      `${built ? html : "unavailable"}\n`,
    );
  });

  it("maps bundled stack traces to TypeScript sources", async () => {
    const f = await fixture();
    await put(
      f.root,
      `${f.service}/src/failure.ts`,
      'export function fail(): never {\n  throw new Error("source-map-control");\n}\n',
    );
    await put(f.root, `${f.service}/src/main.ts`, 'import { fail } from "./failure";\nfail();\n');
    await bundleNodeService({ repoRoot: f.root, deployable: f.name });
    const result = spawnSync(process.execPath, ["--enable-source-maps", path.join(f.dist, "main.js")], {
      encoding: "utf8",
      timeout: 30_000,
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("source-map-control");
    expect(result.stderr).toMatch(/src[/\\]failure.ts:2:/);
  });

  it("builds and copies both service bundles in the runtime image", async () => {
    const dockerfile = await readFile(path.join(repoRoot, "Dockerfile"), "utf8");
    for (const name of bundledDeployables) {
      expect(dockerfile.split(" AS runtime")[0]).toContain(`pnpm --filter @chase-sets/app-${name} run build`);
      expect(dockerfile).toContain(
        `COPY --chown=node:node --from=build /app/deployables/${name}/dist ./deployables/${name}/dist`,
      );
    }
  });

  it("starts the revocation status bundle in the runtime image, because the next release depends on it", async () => {
    const dockerfile = await readFile(path.join(repoRoot, "Dockerfile"), "utf8");
    const runtime = dockerfile.split(" AS runtime")[1];
    expect(runtime.slice(runtime.indexOf("ENV NODE_ENV=production"))).toContain(
      "node --enable-source-maps dist/activate-agent-grant-revocation.js --support",
    );
  });

  it("builds the product cards HTML before bundling Platform API in the image", async () => {
    const dockerfile = await readFile(path.join(repoRoot, "Dockerfile"), "utf8");
    const [buildStage] = dockerfile.split(" AS runtime");
    const widget = buildStage.indexOf("pnpm --filter @chase-sets/app-agent-apps run build");
    const api = buildStage.indexOf("pnpm --filter @chase-sets/app-platform-api run build");
    expect(widget).toBeGreaterThanOrEqual(0);
    expect(api).toBeGreaterThan(widget);
  });
});
