import { readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export function repositoryRootFromTests() {
  return join(dirname(fileURLToPath(import.meta.url)), "../../..");
}

export function collectRepositorySourceFiles(root: string): string[] {
  const skipped = new Set([".git", ".cache", ".next", ".turbo", ".vite", "artifacts", "dist", "node_modules", "out"]);
  const files: string[] = [];
  const walk = (directory: string) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        if (!skipped.has(entry.name)) {
          walk(join(directory, entry.name));
        }
        continue;
      }
      if (entry.name.endsWith(".ts") || entry.name.endsWith(".mts")) {
        files.push(join(directory, entry.name));
      }
    }
  };
  walk(root);
  return files.map((file) => file.split("\\").join("/"));
}
