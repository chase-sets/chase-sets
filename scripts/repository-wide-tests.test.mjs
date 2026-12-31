import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { recordRepositoryReads } from "./lib/repository-read-guard.mjs";
import { unselectedReads } from "./lib/repository-read-scope.mjs";
import { repoRoot } from "./lib/repo.mjs";
import { repositoryWideTests, repositoryWideTestsCoveredElsewhere } from "./repository-wide-tests.mjs";

const read = (test, reads) => unselectedReads({ test, files: [], directories: [], gitScans: [], ...reads });
const orderingSpec = "bounded-contexts/ordering/features/orders/api/payment-deadline-native-runner-parity.db.test.ts";

describe("repository-wide tests", () => {
  it("lists existing unit tests once each, in order", () => {
    expect(repositoryWideTests).toEqual([...new Set(repositoryWideTests)].sort());
    for (const file of [...repositoryWideTests, ...repositoryWideTestsCoveredElsewhere.keys()]) {
      expect(file).toMatch(/^(?:bounded-contexts|contracts|deployables|infrastructure|packages)\/.+\.test\.tsx?$/);
      expect(file).not.toContain(".db.test.");
      expect(existsSync(path.join(repoRoot, file)), file).toBe(true);
    }
  });

  it("finds a file whose change would not run the test that read it", () => {
    // The change that broke main: Platform API's list of every caller did not run for a new Ordering spec.
    expect(read("deployables/platform-api/__tests__/app.test.ts", { files: [orderingSpec] })).toEqual([orderingSpec]);
    expect(read("contracts/http/cookies.test.ts", { directories: ["bounded-contexts/ordering/features"] })).toEqual([
      "bounded-contexts/ordering/features/added-file.ts",
    ]);
    expect(
      read("contracts/http/cookies.test.ts", { gitScans: [{ cwd: "", pathspecs: ["bounded-contexts"] }] }),
    ).toEqual(["added-file.ts"]);
  });

  it("accepts what Change Scope already runs the test for, and files that are not in the repository", () => {
    expect(
      read("deployables/platform-api/__tests__/app.test.ts", {
        files: ["bounded-contexts/ordering/index.ts", "package.json", "artifacts/not-tracked.json"],
        directories: ["bounded-contexts", "artifacts/not-tracked"],
        gitScans: [
          { cwd: "deployables/platform-api", pathspecs: [] },
          { cwd: "", pathspecs: [":(glob)deployables/platform-api/**/*.ts", ":!deployables/platform-api/dist"] },
        ],
      }),
    ).toEqual([]);
    // Every change runs Public Presence.
    expect(
      read("bounded-contexts/public-presence/features/policies/domain/privacy-policy.test.ts", {
        files: [orderingSpec],
        gitScans: [{ cwd: "", pathspecs: [] }],
      }),
    ).toEqual([]);
  });

  it("records reads, directory listings and Git scans of the repository", () => {
    const record = recordRepositoryReads();
    readFileSync(new URL("../contracts/http/cookies.ts", import.meta.url), "utf8");
    readdirSync(path.join(repoRoot, "contracts/http"));
    execFileSync("git", ["ls-files", "--", "contracts/http"], { cwd: repoRoot });
    execFileSync("git", ["rev-parse", "HEAD"], { cwd: repoRoot });
    expect([...record.files]).toEqual(["contracts/http/cookies.ts"]);
    expect([...record.directories]).toEqual(["contracts/http"]);
    expect(record.gitScans).toEqual([{ cwd: "", pathspecs: ["contracts/http"] }]);
  });
});
