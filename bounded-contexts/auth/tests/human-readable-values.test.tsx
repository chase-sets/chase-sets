// @vitest-environment jsdom

import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const authRoot = path.resolve(import.meta.dirname, "..");
const rawValuePattern =
  /account_type|role_key|auth_methods|authentication_method|policy_key|recorded_at|withdrawn_at|updated_at|expires_at|last_used_at|[.]status/;

// Every line of an Auth page that names a stored code or time, by file. These only compare the value or send it
// back, so nobody reads it; a page that would draw one has no entry here and fails the census.
const machineOnlyHitsByFile = {
  "features/registration/ui/register-page.tsx": 7,
} as const;

type CensusHit = Readonly<{ file: string; line: number; source: string }>;

function productionSources(directory: string): string[] {
  return readdirSync(directory).flatMap((entry) => {
    const fullPath = path.join(directory, entry);
    if (statSync(fullPath).isDirectory()) {
      return ["tests", "node_modules"].includes(entry) ? [] : productionSources(fullPath);
    }
    return entry.endsWith(".tsx") && !entry.endsWith(".test.tsx") ? [fullPath] : [];
  });
}

function census(): CensusHit[] {
  return productionSources(authRoot).flatMap((file) =>
    readFileSync(file, "utf8")
      .split("\n")
      .flatMap((source, index) =>
        rawValuePattern.test(source)
          ? [
              {
                file: path.relative(authRoot, file).replaceAll("\\", "/"),
                line: index + 1,
                source: source.trim(),
              },
            ]
          : [],
      ),
  );
}

function assertClassified(hit: CensusHit): void {
  if (!(hit.file in machineOnlyHitsByFile)) {
    throw new Error(`Unclassified Auth raw-value hit: ${hit.file}:${hit.line}`);
  }
}

describe("Auth human-readable values", () => {
  it("accounts for every line of an Auth page that names a stored code or time", () => {
    const hits = census();
    hits.forEach(assertClassified);

    expect(
      Object.fromEntries(
        Object.keys(machineOnlyHitsByFile).map((file) => [file, hits.filter((hit) => hit.file === file).length]),
      ),
    ).toEqual(machineOnlyHitsByFile);
  });

  it("refuses a page nobody has classified", () => {
    expect(() =>
      assertClassified({ file: "features/sessions/ui/session-list-page.tsx", line: 999, source: "row.status" }),
    ).toThrow(/Unclassified Auth raw-value hit/);
  });
});
