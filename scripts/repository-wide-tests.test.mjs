import { execFile, execFileSync, spawnSync } from "node:child_process";
import { existsSync, globSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { recordRepositoryReads } from "./lib/repository-read-guard.mjs";
import { gitListingOptions } from "./lib/git-listing.mjs";
import { unselectedReads } from "./lib/repository-read-scope.mjs";
import { repoRoot } from "./lib/repo.mjs";
import { repositoryReadGuardPath } from "../vitest.shared.mjs";
import { repositoryWideTests, repositoryWideTestsCoveredElsewhere } from "./repository-wide-tests.mjs";

const read = (test, reads) => unselectedReads({ test, files: [], directories: [], scans: [], imports: [], ...reads });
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
    expect(read("contracts/http/cookies.test.ts", { scans: [{ cwd: "", pathspecs: ["bounded-contexts"] }] })).toEqual([
      "bounded-contexts/added-file.ts",
      "bounded-contexts/added-file.rs",
    ]);
    expect(read("contracts/http/cookies.test.ts", { scans: [{ cwd: "", pathspecs: [] }] })).toEqual([
      "added-file.ts",
      "added-file.rs",
    ]);
  });

  it("finds an imported script whose change would not run the test", () => {
    const script = "scripts/db-test-preflight.mjs";
    const unitTest = "deployables/platform-api/__tests__/database-pools.test.ts";
    const dbTest = "infrastructure/event-core-postgres/terraform-database-grant-tls.db.test.ts";
    const renderer = "scripts/render-platform-helm-values.mjs";
    for (const test of [unitTest, dbTest]) {
      expect(read(test, { imports: [script] })).toEqual([script]);
      expect(read(test, { imports: [renderer] })).toEqual([]);
    }
    // Only a unit test imports this one, so a change to it runs no DB tests.
    const keyMode = "scripts/stripe-key-mode.mjs";
    expect(read("infrastructure/platform-runtime/config-schema.test.ts", { imports: [keyMode] })).toEqual([]);
    expect(read("infrastructure/platform-runtime/any.db.test.ts", { imports: [keyMode] })).toEqual([keyMode]);
  });

  it("finds a workspace's own Rust, which does not run that workspace's tests", () => {
    const test = "bounded-contexts/marketplace/features/offers/read-model/offer-runner-sql.test.ts";
    const crate = "bounded-contexts/marketplace/features/offers/read-model/offer-runner";
    expect(read(test, { files: [`${crate}/src/matches.rs`, `${crate}/Cargo.toml`] })).toEqual([
      `${crate}/src/matches.rs`,
      `${crate}/Cargo.toml`,
    ]);
    expect(read(test, { scans: [{ cwd: "", pathspecs: [crate] }] })).toEqual([`${crate}/added-file.rs`]);
    expect(read(test, { scans: [{ cwd: "", pathspecs: [`${crate}/**/*.sql`] }] })).toEqual([]);
    // A listing alone does not show that the test wants Rust: many walk past crates to TypeScript.
    expect(read(test, { directories: [`${crate}/src`] })).toEqual([]);
  });

  it("accepts what Change Scope already runs the test for, and files that are not in the repository", () => {
    expect(
      read("deployables/platform-api/__tests__/app.test.ts", {
        files: ["bounded-contexts/ordering/index.ts", "package.json", "artifacts/not-tracked.json"],
        directories: ["bounded-contexts", "artifacts/not-tracked"],
        scans: [
          { cwd: "deployables/platform-api/src", pathspecs: [] },
          { cwd: "", pathspecs: [":(glob)deployables/platform-api/**/*.ts", ":!deployables/platform-api/dist"] },
          // A workspace it depends on.
          { cwd: "", pathspecs: ["contracts/http"] },
        ],
      }),
    ).toEqual([]);
    // Every change runs Public Presence.
    expect(
      read("bounded-contexts/public-presence/features/policies/domain/privacy-policy.test.ts", {
        files: [orderingSpec],
        scans: [{ cwd: "", pathspecs: [] }],
      }),
    ).toEqual([]);
  });

  it("records reads, directory listings, globs and Git scans of the repository", async () => {
    const record = recordRepositoryReads();
    readFileSync(new URL("../contracts/http/cookies.ts", import.meta.url), "utf8");
    readdirSync(path.join(repoRoot, "contracts/http"));
    globSync("contracts/http/*.ts", { cwd: repoRoot });
    execFileSync("git", ["ls-files", "--", "contracts/http"], gitListingOptions({ cwd: repoRoot }));
    execFileSync("git", ["ls-files", "-z", "contracts/money"], gitListingOptions({ cwd: repoRoot }));
    execFileSync("git", ["rev-parse", "HEAD"], { cwd: repoRoot });
    const { stdout } = await promisify(execFile)(
      "git",
      ["ls-files", "--", "package.json"],
      gitListingOptions({ cwd: repoRoot }),
    );
    expect(stdout.trim()).toBe("package.json");
    expect([...record.files]).toEqual(["contracts/http/cookies.ts"]);
    expect([...record.directories]).toContain("contracts/http");
    expect(record.scans).toEqual([
      { cwd: "", pathspecs: ["contracts/http/*.ts"] },
      { cwd: "", pathspecs: ["contracts/http"] },
      { cwd: "", pathspecs: ["contracts/money"] },
      { cwd: "", pathspecs: ["package.json"] },
    ]);
  });

  it.each(["forks", "vmThreads"])("fails a test file that is not listed for its scan and its import, in %s", (pool) => {
    const directory = mkdtempSync(path.join(tmpdir(), "repository-read-guard-"));
    try {
      // A listed test that really scans, run as if the list were empty.
      const list = path.join(directory, "list.mjs");
      writeFileSync(
        list,
        "export const repositoryWideTests = [];\nexport const repositoryWideTestsCoveredElsewhere = new Map();\n",
      );
      // Stands for a test that builds a script's path from parts: Change Scope cannot find that import.
      const importer = path.join(directory, "importer.mjs");
      writeFileSync(
        importer,
        `await import(${JSON.stringify(pathToFileURL(path.join(repoRoot, "scripts/lib/synthetic-account-invitations.mjs")).href)});\n`,
      );
      const config = path.join(directory, "vitest.config.mjs");
      const settings = {
        root: path.join(repoRoot, "contracts/http"),
        test: { pool, include: ["cookies.test.ts"], setupFiles: [repositoryReadGuardPath, importer] },
      };
      writeFileSync(
        config,
        `export default { ...${JSON.stringify(settings)}, resolve: { alias: [{ find: /^.*\\/repository-wide-tests\\.mjs$/, replacement: ${JSON.stringify(list)} }] } };\n`,
      );
      const vitest = path.join(repoRoot, "node_modules/vitest/vitest.mjs");
      const result = spawnSync(process.execPath, [vitest, "run", "--config", config], {
        cwd: repoRoot,
        encoding: "utf8",
        windowsHide: true,
        // Vitest colors its output in CI, and options for this run are not meant for the child.
        env: { ...process.env, NO_COLOR: "1", FORCE_COLOR: undefined, NODE_OPTIONS: "" },
      });
      expect(result.status, result.stdout + result.stderr).toBe(1);
      expect(result.stderr).toContain("contracts/http/cookies.test.ts depends on files that Change Scope does not run");
      expect(result.stderr).toContain("  scripts/lib/synthetic-account-invitations.mjs\n");
      // A script that the script imports.
      expect(result.stderr).toContain("  scripts/lib/cli-options.mjs\n");
      expect(result.stderr).toContain("added-file");
      expect(result.stdout).toMatch(/Tests\s+\S*\d+ passed/);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
