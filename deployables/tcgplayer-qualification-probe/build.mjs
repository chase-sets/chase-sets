import { cp, mkdir, rm } from "node:fs/promises";
import { build } from "esbuild";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
const root = dirname(fileURLToPath(import.meta.url));
// An explicit output directory serves the worker integration tests. Only the package's own dist is ever cleared.
const out = process.argv[2];
const dist = out ? resolve(out) : resolve(root, "dist");
if (!out) await rm(dist, { recursive: true, force: true });
await mkdir(dist, { recursive: true });
for (const file of ["manifest.json", "worker.js", "options.html", "options.js"])
  await cp(resolve(root, file), resolve(dist, file));
console.log(`qualification-probe-built=${dist}`);
await build({
  entryPoints: [resolve(root, "src/product-runtime.ts")],
  bundle: true,
  format: "esm",
  platform: "browser",
  outfile: resolve(dist, "product-runtime.js"),
  target: "es2022",
});
