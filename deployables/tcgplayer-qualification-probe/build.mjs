import { cp, mkdir, rm } from "node:fs/promises";
import { build } from "esbuild";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
const root = dirname(fileURLToPath(import.meta.url));
const dist = resolve(root, "dist");
await rm(dist, { recursive: true, force: true });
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
