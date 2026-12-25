import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { WebContextRegistry } from "./web";

export function loadLinkIntentContexts(): WebContextRegistry {
  const root = fileURLToPath(new URL("../../", import.meta.url));
  return execFileSync("git", ["ls-files", "-z", "bounded-contexts/*/context.json"], {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 8 * 1024 * 1024,
  })
    .split("\0")
    .filter(Boolean)
    .map((path) => {
      const manifest = JSON.parse(readFileSync(`${root}/${path}`, "utf8"));
      return { contextName: manifest.contextName, packageName: manifest.packageName, manifest };
    });
}
