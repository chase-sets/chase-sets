import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const producerDbTest = "features/outbound-sync/tests/order-pull-producer.db.test.ts";
// Built indirectly so this file does not match its own markers.
const databaseUrlMarker = ["TEST", "DATABASE", "URL"].join("_");
const transportHarnessMarker = ["transport", "test", "support"].join("-");
const dbHarnessMarker = new RegExp(`\\b${databaseUrlMarker}\\b|${transportHarnessMarker}`);

/** The file name decides whether a test gets a database, so one that reaches the DB harness must be a `.db.test.ts`. */
function misnamedDatabaseTests(files: ReadonlyMap<string, string>): string[] {
  return [...files]
    .filter(([file, source]) => !file.endsWith(".db.test.ts") && dbHarnessMarker.test(source))
    .map(([file]) => file);
}

function packageTestFiles(): Map<string, string> {
  const files = new Map<string, string>();
  const visit = (directory: string) => {
    for (const entry of readdirSync(path.join(packageRoot, directory), { withFileTypes: true })) {
      if (entry.name === "node_modules") continue;
      const relative = directory ? `${directory}/${entry.name}` : entry.name;
      if (entry.isDirectory()) visit(relative);
      else if (/\.test\.tsx?$/.test(entry.name))
        files.set(relative, readFileSync(path.join(packageRoot, relative), "utf8"));
    }
  };
  visit("");
  return files;
}

describe("order-pull-producer-schema-and-profiles", () => {
  it("names every test that reaches the DB harness .db.test.ts", () => {
    const files = packageTestFiles();
    expect(files.get(producerDbTest)).toContain("describeDb(");
    expect(misnamedDatabaseTests(files)).toEqual([]);
  });

  it("finds a test that reaches the DB harness under another name", () => {
    const misnamed = "features/outbound-sync/tests/order-pull-undiscovered.test.ts";
    for (const source of [
      `const url = process.env.${databaseUrlMarker};`,
      `import { describeDb } from "../../connector-feed/tests/${transportHarnessMarker}";`,
    ])
      expect(misnamedDatabaseTests(new Map([[misnamed, source]]))).toEqual([misnamed]);
  });
});
