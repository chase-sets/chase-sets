import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

const root = fileURLToPath(new URL("..", import.meta.url));
const skipped = new Set(["node_modules", "dist", "target", "coverage"]);

function sources(directory) {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return skipped.has(entry.name) ? [] : sources(path);
    return /\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name) ? [path] : [];
  });
}

// The message can reach logs, stored reasons and answers, so it names the value and leaves out what it holds.
it("names what no branch handles without its contents", () => {
  const checks = ["bounded-contexts", "contracts", "infrastructure"].flatMap((directory) =>
    sources(join(root, directory)).flatMap((path) =>
      [...readFileSync(path, "utf8").matchAll(/function assertNever\w*\((\w+): never\)[^{]*\{([\s\S]*?)\n\}/g)].map(
        ([, value, body]) => ({ path: relative(root, path).replaceAll("\\", "/"), value, body }),
      ),
    ),
  );
  expect(checks.length).toBeGreaterThan(20);
  const whole = checks.filter(({ value, body }) => body.includes(`JSON.stringify(${value})`));
  expect(whole.map(({ path }) => path)).toEqual([]);
});
