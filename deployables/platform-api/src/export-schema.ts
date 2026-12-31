import { rename, writeFile } from "node:fs/promises";
import { apiContextRegistry } from "./context-registry";
import { exportSchema } from "./schema-export";

/** Writes every database's schema to the file named, whole or not at all. */
const [target, ...more] = process.argv.slice(2);
if (!target || more.length > 0) throw new Error("usage: export-schema <file>");
const text = exportSchema({ contexts: apiContextRegistry });
await writeFile(`${target}.partial`, text);
await rename(`${target}.partial`, target);
console.log(`Exported the schema of ${apiContextRegistry.length} contexts and the control plane.`);
