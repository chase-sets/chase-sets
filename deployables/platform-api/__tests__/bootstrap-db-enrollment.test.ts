import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import ts from "@chase-sets/typescript-compiler-api";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  bootstrapDbEnrollmentManifest,
  checkBootstrapDbEnrollment,
  deriveBootstrapDbCaseIdentities,
  derivePlatformApiDbTestCensus,
  formatBootstrapDbEnrollmentResult,
  platformApiNonBootstrapDbCensus,
  platformApiProductDbProofCensus,
  type BootstrapDbEnrollmentPartition,
  type PlatformApiNonBootstrapDbCensus,
} from "../scripts/check-bootstrap-db-enrollment.mjs";

const testDirectory = dirname(fileURLToPath(import.meta.url));
// Pins one DB file's bytes.
const seedCommandSourceSha256 = "b4a6b6fc3cf6b122d5ae9fe918e0e29cecd23cb96f4048984faefe937e1802b4";
// Generate fixture code, not an environment read by this non-DB test module.
const syntheticDatabaseUrlKey = ["TEST", "DATABASE", "URL"].join("_");
const syntheticDatabaseUrlRead = `process.env.${syntheticDatabaseUrlKey}`;

const temporaryRoots: string[] = [];

type FixtureCase = Readonly<{ name: string; body: string; timeoutMs?: number }>;
type FixtureFile = Readonly<{
  fileName: string;
  databaseSuffix: string;
  executionUnit: string;
  cases: readonly FixtureCase[];
}>;
type FixtureManifest = Record<string, BootstrapDbEnrollmentPartition>;
type Fixture = Readonly<{
  root: string;
  manifest: FixtureManifest;
  nonBootstrapCensus: PlatformApiNonBootstrapDbCensus;
}>;

function partitionSource(file: FixtureFile): string {
  const cases = file.cases.map((testCase) => {
    const timeout = testCase.timeoutMs === undefined ? "" : `, ${testCase.timeoutMs}`;
    return `it(${JSON.stringify(testCase.name)}, async () => {\n${testCase.body}\n}${timeout});`;
  });
  return [
    'import { expect, it } from "vitest";',
    'import { createPlatformApiBootstrapTestHarness } from "./bootstrap-db-test-support";',
    `createPlatformApiBootstrapTestHarness(${JSON.stringify(file.databaseSuffix)});`,
    ...cases,
  ].join("\n");
}

/**
 * Builds a real workspace root on disk — sources, a vitest configuration, and a
 * package manifest — so every control below is planted through the guard's own
 * discovery rather than by calling an internal helper. Identity values are
 * derived from the fixture's own parsed sources and frozen into the fixture
 * manifest, which is exactly how the shipped manifest was produced.
 */
async function createFixture(
  files: readonly FixtureFile[],
  options: Readonly<{
    extraSources?: Readonly<Record<string, string>>;
    mutatePackageJson?: (packageJson: { scripts: Record<string, string> }) => void;
  }> = {},
): Promise<Fixture> {
  const root = await mkdtemp(join(tmpdir(), "platform-api-bootstrap-enrollment-"));
  temporaryRoots.push(root);
  const testDirectory = join(root, "__tests__");
  await mkdir(testDirectory);

  await writeFile(
    join(root, "vitest.config.ts"),
    ["export default {", "  test: {", '    include: ["__tests__/**/*.test.ts"],', "  },", "};", ""].join("\n"),
  );
  await writeFile(
    join(testDirectory, "bootstrap-db-test-support.ts"),
    "export function createPlatformApiBootstrapTestHarness(_suffix: string): void {}\n",
  );
  for (const [fileName, source] of Object.entries(options.extraSources ?? {})) {
    await writeFile(join(testDirectory, fileName), source);
  }
  for (const file of files) {
    await writeFile(join(testDirectory, file.fileName), partitionSource(file));
  }

  const unitNames = [...new Set(files.map((file) => file.executionUnit))].sort((left, right) =>
    left.localeCompare(right, "en", { numeric: true }),
  );
  const excludeArguments = files.map((file) => `--exclude __tests__/${file.fileName}`).join(" ");
  const packageJson = {
    scripts: {
      "test:fast": `vitest run ${excludeArguments}`,
      "test:unit": `vitest run ${excludeArguments}`,
      ...Object.fromEntries(
        unitNames.map((unitName) => [
          unitName,
          `vitest run ${files
            .filter((file) => file.executionUnit === unitName)
            .map((file) => `__tests__/${file.fileName}`)
            .join(" ")} --maxWorkers=3`,
        ]),
      ),
    },
  };
  options.mutatePackageJson?.(packageJson);
  await writeFile(join(root, "package.json"), JSON.stringify(packageJson, null, 2));

  const identities = new Map<string, string>();
  for (const file of files) {
    for (const { name, identity } of deriveBootstrapDbCaseIdentities(file.fileName, partitionSource(file))) {
      if (!identities.has(name)) identities.set(name, identity);
    }
  }

  return {
    root,
    manifest: buildManifest(files, (name) => identities.get(name) ?? "0000000000000000"),
    nonBootstrapCensus: { entries: {} },
  };
}

function buildManifest(files: readonly FixtureFile[], identityFor: (caseName: string) => string): FixtureManifest {
  return Object.fromEntries(
    files.map((file) => [
      file.fileName,
      {
        executionUnit: file.executionUnit as BootstrapDbEnrollmentPartition["executionUnit"],
        databaseSuffix: file.databaseSuffix,
        cases: file.cases.map((testCase) => ({
          name: testCase.name,
          identity: identityFor(testCase.name),
        })),
      } satisfies BootstrapDbEnrollmentPartition,
    ]),
  );
}

function runFixture(fixture: Fixture) {
  return checkBootstrapDbEnrollment({
    platformApiRoot: fixture.root,
    manifest: fixture.manifest,
    nonBootstrapCensus: fixture.nonBootstrapCensus,
  });
}

async function editScripts(fixture: Fixture, edit: (scripts: Record<string, string>) => void) {
  const path = join(fixture.root, "package.json");
  const packageJson = JSON.parse(await readFile(path, "utf8"));
  edit(packageJson.scripts);
  await writeFile(path, JSON.stringify(packageJson));
}

async function writeEntry(fixture: Fixture, entry: string, source: string) {
  const path = join(fixture.root, entry);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, source);
}

async function createDbCensusFixture(): Promise<Fixture> {
  const fixture = await createFixture(shippedShapedFiles());
  const entries = platformApiNonBootstrapDbCensus.entries;
  for (const entry of Object.keys(entries)) {
    await writeEntry(fixture, entry, `const url = ${syntheticDatabaseUrlRead};\n`);
  }
  await editScripts(fixture, (scripts) => {
    for (const [entry, unit] of Object.entries(entries)) {
      scripts[unit] += ` ${entry}`;
      for (const name of ["test:unit", "test:fast"]) scripts[name] += ` --exclude ${entry}`;
    }
  });
  return { ...fixture, nonBootstrapCensus: { entries } };
}

/** The shipped files, suffixes, units and case names, with synthetic bodies. */
function shippedShapedFiles(): FixtureFile[] {
  return Object.entries(bootstrapDbEnrollmentManifest).map(([fileName, partition]) => ({
    fileName,
    databaseSuffix: partition.databaseSuffix,
    executionUnit: partition.executionUnit,
    cases: partition.cases.map((testCase, index) => ({
      name: testCase.name,
      body: `  expect(${index}).toBe(${index});`,
    })),
  }));
}

// The composition proof's frozen case identities.
const listingCompositionCases = [
  {
    name: "composes the real owner ports and committed target routes",
    identity: "077c865065782d56",
  },
  {
    name: "fails closed before a missing listing can produce a business event",
    identity: "6eac2895190ee3bd",
  },
  {
    name: "case 1: class C grants and class M original-terminal CAS commit acceptance then activation",
    identity: "7882b1c7af0471b2",
  },
  {
    name: "accepts a channel price for a Listing that was paused when its stock ran out",
    identity: "5f841fba0aec51d0",
  },
  {
    name: "case 2: class C committed request replay survives lost reply and authority loss; changed command conflicts",
    identity: "5f7c1a6ced480561",
  },
  {
    name: "case 3a: class C account CLOSED-THROUGH refuses zero events",
    identity: "97cfba4e29b36750",
  },
  {
    name: "case 3a: class C user CLOSED-THROUGH refuses zero events",
    identity: "687aa35b35021b4e",
  },
  {
    name: "case 3a: class C membership CLOSED-THROUGH refuses zero events",
    identity: "d9f60b54951b86bf",
  },
  {
    name: "case 3a: class C session CLOSED-THROUGH refuses zero events",
    identity: "a0fc4c07de699ed2",
  },
  {
    name: "case 3a: class C token CLOSED-THROUGH refuses zero events",
    identity: "4c1759ef2e922fbe",
  },
  {
    name: "case 3a: class C connection CLOSED-THROUGH refuses zero events",
    identity: "479e36e909871708",
  },
  {
    name: "case 4a: class M item abort-first CAS refuses zero events",
    identity: "4bb995f769f7ab63",
  },
  {
    name: "case 4a: class M allocation abort-first CAS refuses zero events",
    identity: "2870b059f044d068",
  },
  {
    name: "case 3b: class C account terminal-first SHARED lock holds through COMMIT",
    identity: "34ce5a935ef1baa5",
  },
  {
    name: "case 3b: class C user terminal-first SHARED lock holds through COMMIT",
    identity: "d506703783dd54dd",
  },
  {
    name: "case 3b: class C membership terminal-first SHARED lock holds through COMMIT",
    identity: "02bd3a15ce9c78ec",
  },
  {
    name: "case 3b: class C session terminal-first SHARED lock holds through COMMIT",
    identity: "d627a1a0e3af28a0",
  },
  {
    name: "case 3b: class C token terminal-first SHARED lock holds through COMMIT",
    identity: "bc3e28ea30ea0f06",
  },
  {
    name: "case 3b: class C connection terminal-first SHARED lock holds through COMMIT",
    identity: "3e51e626d83d8748",
  },
  {
    name: "case 3c: class C every predicate refuses durable CLOSING before recapture",
    identity: "964600a771a024f3",
  },
  {
    name: "case 3d: class C every unavailable consumer remains BLOCKED with zero owner effects",
    identity: "9eb620ff0b0df60f",
  },
  {
    name: "case 3e: class C old consumer incarnation after capture refuses zero events",
    identity: "dc5733f35227598b",
  },
  {
    name: "case 3e: class C expired Session token grant after capture refuses zero events",
    identity: "b251d00e26f2bb7a",
  },
  {
    name: "case 3f: class C every partial consumer journal refuses zero events",
    identity: "50ed6c08658acde4",
  },
  {
    name: "case 3g: class C failed COMMIT rolls back Listing and request together without owner rereads",
    identity: "cf876a0929f4c3e9",
  },
  {
    name: "case 4b: class M terminal-first COMMIT precedes stock mutation without owner rereads",
    identity: "349d325c96273591",
  },
  {
    name: "case 4c: class M unknown original terminal blocks owner effects and resumes through durable abort",
    identity: "bd4f4ba1fc7209ef",
  },
  {
    name: "case 4c: a repeated request whose stock changed reserves nothing while its first terminal is %s",
    identity: "86c2143fcfc7efa3",
  },
  {
    name: "case 4c: a request that stopped before it reserved anything finishes under its own open terminal",
    identity: "e5fd904636690575",
  },
  {
    name: "case 4d: class M pre-COMMIT failure rolls back terminal CAS and both event streams",
    identity: "cd92270ee6480506",
  },
  {
    name: "case 4f: a listing repriced again and again keeps going on sale while its stock does not change",
    identity: "4469dfac64ea9361",
  },
  {
    name: "case 4g: two sends of one activation at the same moment both answer that it is on sale",
    identity: "97b0095e1eb5c7ba",
  },
  {
    name: "case 4g: sends of one activation that race from the start never end each other",
    identity: "67ae86ab8c3dfbfd",
  },
  {
    name: "case 4h: a %s whose COMMIT gets no answer is told as unknown, and the same request then finishes",
    identity: "04edfb496b7d9683",
  },
  {
    name: "case 4e: class M replaced consumer incarnation cannot commit captured stock authority",
    identity: "82606cdd7f35c86c",
  },
  {
    name: "case 6: class C account command physical-writer omission",
    identity: "6cc4cce0ace3a8b7",
  },
  {
    name: "case 6: class C user command physical-writer omission",
    identity: "82fa92dfabaa2495",
  },
  {
    name: "case 6: class C membership command physical-writer omission",
    identity: "00bb4786decd50f9",
  },
  {
    name: "case 6: class C atomic identity batch physical-writer omission",
    identity: "22d46fc54c2ef34e",
  },
  {
    name: "case 6: class C identity transaction append physical-writer omission",
    identity: "8ace004d6af78d79",
  },
  {
    name: "case 6: class C session revoke physical-writer omission",
    identity: "2642fe03d7f30790",
  },
  {
    name: "case 6: class C session logout physical-writer omission",
    identity: "5ed7c2a181e9c840",
  },
  {
    name: "case 6: class C session switch physical-writer omission",
    identity: "dc64361210430d9e",
  },
  {
    name: "case 6: class C session expiry physical-writer omission",
    identity: "08de497723b45c73",
  },
  {
    name: "case 6: class C session recovery append physical-writer omission",
    identity: "a6f258f300869bf5",
  },
  {
    name: "case 6: class C token rotation physical-writer omission",
    identity: "5624e138106b6482",
  },
  {
    name: "case 6: class C seed token physical-writer omission",
    identity: "f426bd550e9a7dec",
  },
  {
    name: "case 6: class C connection disconnect physical-writer omission",
    identity: "c64c73aec6843ce3",
  },
  {
    name: "case 6: class C installed disconnect physical-writer omission",
    identity: "d9e2ab16b6ab0229",
  },
  {
    name: "case 6: class C connection pause physical-writer omission",
    identity: "e1329bc600b32b0e",
  },
  {
    name: "case 6: class C connection resume physical-writer omission",
    identity: "5276403d1e7007c0",
  },
  {
    name: "case 6: class C connection activation physical-writer omission",
    identity: "767c4cf4b22ce811",
  },
  {
    name: "case 6: class C connection replay physical-writer omission",
    identity: "4db6d89250e27ba0",
  },
  {
    name: "case 6: class M item command physical-writer omission",
    identity: "f2247a0d02610a7f",
  },
  {
    name: "case 6: class M positive adjustment physical-writer omission",
    identity: "957370a67bffb319",
  },
  {
    name: "case 6: class M negative adjustment physical-writer omission",
    identity: "21547503367ea73b",
  },
  {
    name: "case 6: class M atomic hold physical-writer omission",
    identity: "c3f4fb9a1c398023",
  },
  {
    name: "case 6: class M hold plan append physical-writer omission",
    identity: "4f7ece0acc48d515",
  },
  {
    name: "case 6: class M hold release physical-writer omission",
    identity: "d52100db40c2937b",
  },
  {
    name: "case 6: class M ordering reservation physical-writer omission",
    identity: "f507f7e7fe261998",
  },
  {
    name: "case 6: class M collision batch physical-writer omission",
    identity: "2bf8ab02ae55ccae",
  },
  {
    name: "case 6: class M offline sale physical-writer omission",
    identity: "0349d8d9df703a01",
  },
  {
    name: "case 6: class M allocation set physical-writer omission",
    identity: "a363862e9c003e44",
  },
  {
    name: "case 6: class M aliased replay physical-writer omission",
    identity: "b35000ef41afefd6",
  },
  {
    name: "case 6: class M inbound sale physical-writer omission",
    identity: "68b8815a599dd997",
  },
  {
    name: "case 6: class M retained migration physical-writer omission",
    identity: "d1287623d9cbb931",
  },
  {
    name: "case 6: REMOVE_SHARED_LOCK makes the real-host closure-wait oracle red",
    identity: "9354242b914e2872",
  },
  {
    name: "case 6: REMOVE_CLOSED_THROUGH_WAIT makes the real-host closure-wait oracle red",
    identity: "49a26a304dd0cbad",
  },
  {
    name: "case 6: REMOVE_ABORT_CAS makes the real-host durable-abort oracle red",
    identity: "d8c80babdf4ab7c4",
  },
  {
    name: "case 5: uncomposed Pricing class C/M participants refuse with zero events",
    identity: "b0ec4e7e6fda9c01",
  },
  {
    name: "commits the exact Pricing pair and original terminal without native price, fee, or anchor feedback",
    identity: "d8b26bb7dc68d1ec",
  },
  {
    name: "refuses a real decision when standing closes first and accepts only on a fresh epoch",
    identity: "e756d02fa3c96e11",
  },
  {
    name: "holds real Pricing standing until terminal-first COMMIT before installing the halt",
    identity: "e9d64db8f323f14f",
  },
  {
    name: "orders a real Listing withdrawal ahead of the open Pricing terminal without accepting a target",
    identity: "b92e85c120679f4a",
  },
  {
    name: "orders enrolled Catalog removal %s for P on both categories (terminal first: %s)",
    identity: "9fdb2f9907dda494",
  },
];

afterEach(async () => {
  await Promise.all(temporaryRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe("Platform API bootstrap DB enrollment", () => {
  it("enrolls the repository's exact case-to-file and database-suffix manifest", () => {
    const result = checkBootstrapDbEnrollment();

    expect(result.violations).toEqual([]);
    expect(result.expectedCaseCount).toBe(82);
    expect(result.caseCount).toBe(result.expectedCaseCount);
    expect(result.fileCount).toBe(13);
    expect(result.partitionUnitCount).toBe(2);
  });

  it("preserves all 75 non-bootstrap composition case identities and their DB enrollment", () => {
    const fileName = "listing-channel-activation-composition.db.test.ts";
    const entry = `__tests__/${fileName}`;
    const census = derivePlatformApiDbTestCensus();
    expect(census.dbEntries).toContain(entry);
    expect(census.bootstrapEntries).not.toContain(entry);
    expect(platformApiNonBootstrapDbCensus.entries[entry]).toBe("test:db:1");
    expect(listingCompositionCases).toHaveLength(75);
    expect(deriveBootstrapDbCaseIdentities(fileName, readFileSync(join(testDirectory, fileName), "utf8"))).toEqual(
      listingCompositionCases,
    );
  });

  it("enrolls the owner predicate product proof once as non-bootstrap membership", () => {
    const entry = "__tests__/owner-predicate-enrollment.db.test.ts";
    const census = derivePlatformApiDbTestCensus();
    expect(census.dbEntries).toContain(entry);
    expect(census.bootstrapEntries).not.toContain(entry);
    expect(platformApiNonBootstrapDbCensus.entries[entry]).toBe("test:db:1");
    expect(platformApiProductDbProofCensus.entries[entry]).toBe("test:db:1");
    expect(checkBootstrapDbEnrollment().violations).toEqual([]);
  });

  it("preserves the complete frozen seed-command file and both separate case identities", () => {
    const fileName = "seed-command-full-pools.db.test.ts";
    const source = readFileSync(join(testDirectory, fileName));
    expect(createHash("sha256").update(source).digest("hex")).toBe(seedCommandSourceSha256);
    expect(deriveBootstrapDbCaseIdentities(fileName, source.toString()).map((testCase) => testCase.identity)).toEqual([
      "461226b7d876abba",
      "9e7b99abfd2756ab",
    ]);
  });

  it.each([
    ["deletion", (source: string, caseName: string) => source.replace(extractCaseDeclaration(source, caseName), "")],
    ["duplication", (source: string, caseName: string) => `${source}\n${extractCaseDeclaration(source, caseName)}`],
    ["unexpected case", (source: string) => `${source}\nit("unmanifested bootstrap behavior", async () => {\n});`],
  ])("rejects case %s", async (_label, mutate) => {
    const files = shippedShapedFiles();
    const fixture = await createFixture(files);
    const target = files[0]!;
    const path = join(fixture.root, "__tests__", target.fileName);
    await writeFile(path, mutate(await readFile(path, "utf8"), target.cases[0]!.name));

    expect(runFixture(fixture).violations).not.toEqual([]);
  });

  it("names the case, its file, and its execution unit when a manifest case is dropped", async () => {
    const files = shippedShapedFiles();
    const fixture = await createFixture(files);
    const target = files[0]!;
    const caseName = target.cases[0]!.name;
    const path = join(fixture.root, "__tests__", target.fileName);
    const source = await readFile(path, "utf8");
    await writeFile(path, source.replace(extractCaseDeclaration(source, caseName), ""));

    expect(runFixture(fixture).violations).toEqual(
      expect.arrayContaining([
        `missing bootstrap DB case '${caseName}' from ${target.fileName} in ${target.executionUnit}`,
      ]),
    );
  });

  it("rejects a mapped case routed to the wrong partition", async () => {
    const files = shippedShapedFiles();
    const fixture = await createFixture(files);
    const [source, target] = [files[0]!, files[1]!];
    const caseName = source.cases[0]!.name;
    const sourcePath = join(fixture.root, "__tests__", source.fileName);
    const targetPath = join(fixture.root, "__tests__", target.fileName);
    const declaration = extractCaseDeclaration(await readFile(sourcePath, "utf8"), caseName);
    await writeFile(sourcePath, (await readFile(sourcePath, "utf8")).replace(declaration, ""));
    await writeFile(targetPath, `${await readFile(targetPath, "utf8")}\n${declaration}`);

    expect(runFixture(fixture).violations).toEqual(
      expect.arrayContaining([expect.stringContaining(`belongs in ${source.fileName}, not ${target.fileName}`)]),
    );
  });

  it.each(["omitted", "duplicated"])("rejects a DB file %s across package-script partitions", async (mutation) => {
    const files = shippedShapedFiles();
    const fixture = await createFixture(files);
    const packageJsonPath = join(fixture.root, "package.json");
    const packageJson = JSON.parse(await readFile(packageJsonPath, "utf8"));
    const fileName = files[0]!.fileName;
    const executionUnit = files[0]!.executionUnit;
    if (mutation === "omitted") {
      packageJson.scripts[executionUnit] = packageJson.scripts[executionUnit].replace(`__tests__/${fileName}`, "");
    } else {
      packageJson.scripts["test:db:1"] += ` __tests__/${fileName}`;
    }
    await writeFile(packageJsonPath, JSON.stringify(packageJson));

    expect(runFixture(fixture).violations).toEqual(expect.arrayContaining([expect.stringContaining(fileName)]));
  });

  it("rejects a manifested file whose package script disagrees with its declared execution unit", async () => {
    const files = shippedShapedFiles();
    const fixture = await createFixture(files);
    const packageJsonPath = join(fixture.root, "package.json");
    const packageJson = JSON.parse(await readFile(packageJsonPath, "utf8"));
    const moved = files.find((file) => file.executionUnit === "test:db:1")!;
    packageJson.scripts["test:db:1"] = packageJson.scripts["test:db:1"].replace(`__tests__/${moved.fileName}`, "");
    packageJson.scripts["test:db:2"] += ` __tests__/${moved.fileName}`;
    await writeFile(packageJsonPath, JSON.stringify(packageJson));

    expect(runFixture(fixture).violations).toEqual(
      expect.arrayContaining([`${moved.fileName} belongs in test:db:1, not test:db:2`]),
    );
  });

  it.each(["test:unit", "test:fast"])("rejects a DB file missing from the %s exclude list", async (scriptName) => {
    const files = shippedShapedFiles();
    const fixture = await createFixture(files);
    const packageJsonPath = join(fixture.root, "package.json");
    const packageJson = JSON.parse(await readFile(packageJsonPath, "utf8"));
    const fileName = files[0]!.fileName;
    packageJson.scripts[scriptName] = packageJson.scripts[scriptName].replace(`--exclude __tests__/${fileName}`, "");
    await writeFile(packageJsonPath, JSON.stringify(packageJson));

    expect(runFixture(fixture).violations).toEqual(
      expect.arrayContaining([`${scriptName} must exclude __tests__/${fileName}`]),
    );
  });

  it.each([
    ["method listener", 'const server = { listen(_port: number) {} }; server["listen"](6182);'],
    ["serve import alias", 'import { serve as startHttp } from "http-runtime"; startHttp({ port: 6182 });'],
    ["destructured serve alias", "const { serve: startHttp } = { serve() {} }; startHttp();"],
  ])("rejects a %s start in partition-local support", async (_label, listenerSource) => {
    const fixture = await createFixture(shippedShapedFiles());
    const path = join(fixture.root, "__tests__", "bootstrap-db-test-support.ts");
    await writeFile(path, `${await readFile(path, "utf8")}\n${listenerSource}`);

    expect(runFixture(fixture).violations).toEqual(expect.arrayContaining([expect.stringContaining("listener start")]));
  });

  it("rejects an incorrect or duplicated database suffix declaration", async () => {
    const files = shippedShapedFiles();
    const fixture = await createFixture(files);
    const path = join(fixture.root, "__tests__", files[0]!.fileName);
    const declaration = `createPlatformApiBootstrapTestHarness(${JSON.stringify(files[0]!.databaseSuffix)});`;
    await writeFile(
      path,
      (await readFile(path, "utf8")).replace(
        declaration,
        `createPlatformApiBootstrapTestHarness("wrong_suffix");\n${declaration}`,
      ),
    );

    expect(runFixture(fixture).violations).toEqual(
      expect.arrayContaining([expect.stringContaining("must declare exactly one bootstrap database suffix")]),
    );
  });

  it("rejects DB files in two execution units that share one database suffix, naming both files", async () => {
    const files = shippedShapedFiles();
    const owner = files[0]!;
    const duplicate = files.find((file) => file.executionUnit !== owner.executionUnit)!;
    const fixture = await createFixture(
      files.map((file) => (file === duplicate ? { ...file, databaseSuffix: owner.databaseSuffix } : file)),
    );

    expect(runFixture(fixture).violations).toContain(
      `${duplicate.fileName} declares databaseSuffix '${owner.databaseSuffix}' already declared by ${owner.fileName}`,
    );
  });

  // -- executable discovery ------------------------------------------------

  it("rejects an executable test entry that stands up a bootstrap database outside every execution unit", async () => {
    // Deliberately not named `*.db.test.ts`: the guard selects this file because
    // the workspace's own vitest include glob would execute it and its import
    // graph reaches the bootstrap harness, never because of its file name.
    const fixture = await createFixture(shippedShapedFiles(), {
      extraSources: {
        "seed-resume-extra.test.ts": [
          'import { it } from "vitest";',
          'import { createPlatformApiBootstrapTestHarness } from "./bootstrap-db-test-support";',
          'createPlatformApiBootstrapTestHarness("platform_api_seed_resume_extra");',
          'it("runs outside every execution unit", async () => {});',
        ].join("\n"),
      },
    });

    expect(runFixture(fixture).violations).toEqual(
      expect.arrayContaining([
        expect.stringContaining(
          "__tests__/seed-resume-extra.test.ts is an executable test entry that stands up a bootstrap database " +
            "but is not manifested in any numbered test:db:* execution unit",
        ),
      ]),
    );
  });

  it("accepts a test entry that never reaches the bootstrap harness", async () => {
    const fixture = await createFixture(shippedShapedFiles(), {
      extraSources: {
        "plain-unit.test.ts": ['import { it } from "vitest";', 'it("needs no database", () => {});'].join("\n"),
      },
    });

    expect(runFixture(fixture).violations).toEqual([]);
    await writeEntry(
      fixture,
      "__tests__/plain-unit.test.ts",
      [
        'import { createPlatformApiBootstrapTestHarness } from "./bootstrap-db-test-support";',
        'createPlatformApiBootstrapTestHarness("synthetic_plain_importer");',
      ].join("\n"),
    );
    expect(runFixture(fixture).violations).toContain(
      "__tests__/plain-unit.test.ts is an executable test entry that stands up a bootstrap database " +
        "but is not manifested in any numbered test:db:* execution unit",
    );
  });

  it("rejects a bootstrap importer at the real operator-session path when no DB unit executes it", async () => {
    const fixture = await createFixture(shippedShapedFiles());
    const directory = join(fixture.root, "__tests__", "operator-session");
    const channelsTestSupport = ["@chase-sets", "channels", "test-support"].join("/");
    await mkdir(directory);
    await writeFile(
      join(directory, "operator-session-push.db.test.ts"),
      [
        'import { it } from "vitest";',
        'import { createPlatformApiBootstrapTestHarness } from "../bootstrap-db-test-support";',
        'import { prepareConnectorBoundSettlement } from "' + channelsTestSupport + '";',
        "void prepareConnectorBoundSettlement;",
        'createPlatformApiBootstrapTestHarness("synthetic_operator_boot");',
        'it("undiscovered bootstrap importer", async () => {});',
      ].join("\n"),
    );
    expect(runFixture(fixture).violations).toContain(
      "__tests__/operator-session/operator-session-push.db.test.ts is an executable test entry that stands up a bootstrap database " +
        "but is not manifested in any numbered test:db:* execution unit",
    );
  });

  // -- code-shaped DB census ----------------------------------------------

  it("derives the complete frozen seven-entry non-bootstrap census independently of suffixes", async () => {
    const fixture = await createDbCensusFixture();
    const census = derivePlatformApiDbTestCensus({ platformApiRoot: fixture.root });
    expect(census.dbEntries).toHaveLength(20);
    expect(census.bootstrapEntries).toHaveLength(13);
    expect(census.dbEntries).toEqual(census.suffixEntries);
    expect(census.dbEntries.filter((entry) => !census.bootstrapEntries.includes(entry)).sort()).toEqual(
      Object.keys(fixture.nonBootstrapCensus.entries).sort(),
    );
    expect(runFixture(fixture).violations).toEqual([]);
  });

  it.each(["test:unit", "test:fast"])("rejects Catalog and nested DB leaks from %s (N1)", async (name) => {
    for (const entry of [
      "__tests__/seed-command-catalog.db.test.ts",
      "__tests__/operator-session/operator-session-push.db.test.ts",
    ]) {
      const fixture = await createDbCensusFixture();
      await editScripts(fixture, (scripts) => {
        scripts[name] = scripts[name]!.replace(`--exclude ${entry}`, "");
      });
      expect(runFixture(fixture).violations).toContain(`${name} must exclude ${entry}`);
    }
  });

  it("requires Catalog execution exactly once and accepts restoration (N4/N5)", async () => {
    const fixture = await createDbCensusFixture();
    const entry = "__tests__/seed-command-catalog.db.test.ts";
    await editScripts(fixture, (scripts) => {
      scripts["test:db:2"] = scripts["test:db:2"]!.replace(` ${entry}`, "");
    });
    expect(runFixture(fixture).violations).toContain(`${entry} is not selected by any numbered unit`);
    await editScripts(fixture, (scripts) => {
      scripts["test:db:2"] += ` ${entry}`;
    });
    expect(runFixture(fixture).violations).toEqual([]);
    await editScripts(fixture, (scripts) => {
      scripts["test:db:1"] += ` ${entry}`;
    });
    expect(runFixture(fixture).violations).toContain(
      `${entry} must appear in exactly one numbered test:db:* partition script; found 2 (test:db:1, test:db:2)`,
    );
  });

  it.each(["selected", "excluded"])("rejects a nested unmanifested harness importer when %s (N6)", async (mode) => {
    const fixture = await createDbCensusFixture();
    const entry = "__tests__/nested/renamed.db.test.ts";
    await writeEntry(
      fixture,
      entry,
      'import { createPlatformApiBootstrapTestHarness } from "../bootstrap-db-test-support";',
    );
    await editScripts(fixture, (scripts) => {
      scripts["test:db:2"] += ` ${entry}${mode === "excluded" ? ` --exclude ${entry}` : ""}`;
    });
    expect(runFixture(fixture).violations).toContain(
      mode === "selected"
        ? `test:db:2 references unmanifested bootstrap DB file '${entry}'`
        : `test:db:2 excludes selected DB test entry '${entry}'`,
    );
    if (mode === "excluded")
      expect(runFixture(fixture).violations).toContain(`${entry} is not selected by any numbered unit`);
  });

  it.each([
    ["absent-entry", 0],
    ["operator-session", 3],
  ] as const)("rejects filter %s resolving to %i entries (N7)", async (filter, count) => {
    const fixture = await createDbCensusFixture();
    await editScripts(fixture, (scripts) => {
      scripts["test:db:2"] += ` ${filter}`;
    });
    expect(runFixture(fixture).violations).toContain(
      `test:db:2 filter '${filter}' must select exactly one test entry; found ${count}`,
    );
  });

  it("parses option values and case-insensitive path-contains filters without treating them as entries", async () => {
    const fixture = await createDbCensusFixture();
    await editScripts(fixture, (scripts) => {
      scripts["test:db:2"] =
        scripts["test:db:2"]!.replace("__tests__/seed-command-catalog.db.test.ts", "SEED-COMMAND-CATALOG") +
        " --config ./vitest.config.ts";
      for (const name of ["test:unit", "test:fast"]) {
        for (const entry of Object.keys(fixture.nonBootstrapCensus.entries))
          scripts[name] = scripts[name]!.replace(`--exclude ${entry}`, "");
        scripts[name] += " --exclude __tests__/**/*.db.test.ts";
      }
    });
    expect(runFixture(fixture).violations).toEqual([]);
  });

  it.each(["add", "move", "delete", "rename"])("refuses a non-bootstrap census %s (N9)", async (mode) => {
    const fixture = await createDbCensusFixture();
    const entry = "__tests__/seed-command-catalog.db.test.ts";
    if (mode === "add" || mode === "rename") {
      await writeEntry(fixture, "__tests__/nested/seventh.db.test.ts", `const url = ${syntheticDatabaseUrlRead};`);
    }
    if (mode === "delete" || mode === "rename") await rm(join(fixture.root, entry));
    if (mode === "move")
      await editScripts(fixture, (scripts) => {
        scripts["test:db:2"] = scripts["test:db:2"]!.replace(entry, "");
        scripts["test:db:1"] += ` ${entry}`;
      });
    expect(runFixture(fixture).violations).toEqual(
      expect.arrayContaining([expect.stringContaining("does not match the non-bootstrap DB census")]),
    );
  });

  it("classifies Catalog as unmanifested bootstrap after a harness import (N11)", async () => {
    const fixture = await createDbCensusFixture();
    const entry = "__tests__/seed-command-catalog.db.test.ts";
    await writeEntry(
      fixture,
      entry,
      'import { createPlatformApiBootstrapTestHarness } from "./bootstrap-db-test-support";',
    );
    expect(derivePlatformApiDbTestCensus({ platformApiRoot: fixture.root }).bootstrapEntries).toContain(entry);
    expect(runFixture(fixture).violations).toContain(`test:db:2 references unmanifested bootstrap DB file '${entry}'`);
  });

  it.each([syntheticDatabaseUrlRead, `process["env"]["${syntheticDatabaseUrlKey}"]`])(
    "keeps literal mixed-fixture reachability in both directions for %s (N2/N8)",
    async (read) => {
      const fixture = await createDbCensusFixture();
      const ordinary = "__tests__/renamed/deep/ordinary.test.ts";
      const db = "__tests__/renamed/deep/consumer.db.test.ts";
      const common = "__tests__/renamed/deep/common.ts";
      const support = "__tests__/renamed/deep/db-support.ts";
      const pure = `export const harmless = 1; // ${syntheticDatabaseUrlRead}\n`;
      const setup = `const url = ${read}; export function setup() { return url; }\n`;
      await writeEntry(fixture, common, pure + setup);
      await writeEntry(fixture, ordinary, 'import { harmless } from "./common"; void harmless;');
      await writeEntry(fixture, db, 'import { setup } from "./common"; setup();');
      const census = () => derivePlatformApiDbTestCensus({ platformApiRoot: fixture.root });
      expect(census().dbEntries).toEqual(expect.arrayContaining([ordinary, db]));
      for (const entry of [ordinary, db]) {
        expect(runFixture(fixture).violations).toContain(`${entry} is not selected by any numbered unit`);
        for (const name of ["test:unit", "test:fast"])
          expect(runFixture(fixture).violations).toContain(`${name} must exclude ${entry}`);
      }
      expect(census().violations).toContain(
        `${ordinary} DB census disagrees with *.db.test.ts suffix (code-shaped DB entry: true)`,
      );

      await writeEntry(fixture, common, pure);
      await writeEntry(fixture, support, setup);
      await writeEntry(fixture, db, 'import { setup } from "./db-support"; setup();');
      const split = {
        ...fixture,
        nonBootstrapCensus: {
          entries: { ...fixture.nonBootstrapCensus.entries, [db]: "test:db:2" as const },
        },
      };
      await editScripts(fixture, (scripts) => {
        scripts["test:db:2"] += ` ${db}`;
        for (const name of ["test:unit", "test:fast"]) scripts[name] += ` --exclude ${db}`;
      });
      expect(census().entries).toContain(ordinary);
      expect(census().dbEntries).not.toContain(ordinary);
      expect(census().dbEntries).toContain(db);
      expect(runFixture(split).violations).toEqual([]);
      const scripts = JSON.parse(await readFile(join(fixture.root, "package.json"), "utf8")).scripts;
      for (const name of ["test:unit", "test:fast"]) expect(scripts[name]).not.toContain(ordinary);

      await writeEntry(fixture, db, 'import { harmless } from "./common"; void harmless;');
      expect(census().dbEntries).not.toContain(db);
      expect(runFixture(split).violations).toContain(`test:db:2 selects non-DB test entry '${db}'`);
      expect(census().violations).toContain(
        `${db} DB census disagrees with *.db.test.ts suffix (code-shaped DB entry: false)`,
      );
      await writeEntry(fixture, ordinary, 'import { setup } from "./db-support"; setup();');
      expect(census().dbEntries).toContain(ordinary);
      expect(census().violations).toContain(
        `${ordinary} DB census disagrees with *.db.test.ts suffix (code-shaped DB entry: true)`,
      );

      await writeEntry(fixture, ordinary, 'import { harmless } from "./common"; void harmless;');
      for (const source of [pure + setup, pure + 'export { setup } from "./db-support";']) {
        await writeEntry(fixture, common, source);
        expect(census().dbEntries).toContain(ordinary);
        expect(census().violations).toContain(
          `${ordinary} DB census disagrees with *.db.test.ts suffix (code-shaped DB entry: true)`,
        );
      }
    },
  );

  it("follows cyclic re-exports to the bootstrap harness without a path exemption", async () => {
    const fixture = await createDbCensusFixture();
    await writeEntry(
      fixture,
      "__tests__/nested/a.ts",
      'export * from "./b"; export * from "../bootstrap-db-test-support";',
    );
    await writeEntry(fixture, "__tests__/nested/b.ts", 'export * from "./a";');
    for (const name of ["a", "b"]) {
      const entry = `__tests__/nested/${name}.db.test.ts`;
      await writeEntry(
        fixture,
        entry,
        `import { createPlatformApiBootstrapTestHarness as importedHarness } from "./${name}"; function createPlatformApiBootstrapTestHarness() { return importedHarness; }`,
      );
      await editScripts(fixture, (scripts) => {
        scripts["test:db:2"] += ` ${entry}`;
      });
    }
    const census = derivePlatformApiDbTestCensus({ platformApiRoot: fixture.root });
    for (const name of ["a", "b"]) {
      const entry = `__tests__/nested/${name}.db.test.ts`;
      expect(census.bootstrapEntries).toContain(entry);
      expect(runFixture(fixture).violations).toContain(
        `test:db:2 references unmanifested bootstrap DB file '${entry}'`,
      );
    }
  });

  it("refuses an include-selected DB importer excluded by the actual Vitest config", async () => {
    const fixture = await createDbCensusFixture();
    const entry = "__tests__/seed-command-catalog.db.test.ts";
    await writeFile(
      join(fixture.root, "vitest.config.ts"),
      `export default { test: { include: ["__tests__/**/*.test.ts"], exclude: ["${entry}"] } };`,
    );
    expect(derivePlatformApiDbTestCensus({ platformApiRoot: fixture.root }).dbEntries).toContain(entry);
    expect(runFixture(fixture).violations).toContain(`test:db:2 excludes selected DB test entry '${entry}'`);
    expect(runFixture(fixture).violations).toContain(`${entry} is not selected by any numbered unit`);
  });

  it.each(["--config other.config.ts", "--root elsewhere", "--testNamePattern subset", "--shard 1/2"])(
    "rejects a DB invocation that narrows or changes execution with %s",
    async (option) => {
      const fixture = await createDbCensusFixture();
      await editScripts(fixture, (scripts) => {
        scripts["test:db:2"] += ` ${option}`;
      });
      expect(runFixture(fixture).violations).toContain(
        "test:db:2 changes the canonical Vitest discovery or case selection; complete DB entry execution is required",
      );
    },
  );

  it("rejects an unknown manifest field rather than ignoring it", async () => {
    const files = shippedShapedFiles();
    const fixture = await createFixture(files);
    const [fileName, partition] = Object.entries(fixture.manifest)[0]!;
    fixture.manifest[fileName] = { ...partition, cadence: "weekly" } as never;

    expect(runFixture(fixture).violations).toEqual(
      expect.arrayContaining([`${fileName} manifest entry declares unknown field 'cadence'`]),
    );
  });

  it("fails naming a numbered unit hosted CI executes that owns no manifested DB file", async () => {
    // The hidden unit is a real `test:db:3` script the `test:db*` selector runs.
    // It pays for its own boot, so it has to own manifested executable entries.
    const fixture = await createFixture(shippedShapedFiles(), {
      extraSources: {
        "plain-unit.test.ts": ['import { it } from "vitest";', 'it("needs no database", () => {});'].join("\n"),
      },
      mutatePackageJson: (packageJson) => {
        packageJson.scripts["test:db:3"] = "vitest run __tests__/plain-unit.test.ts --maxWorkers=3";
      },
    });
    const result = runFixture(fixture);

    expect(result.partitionUnitCount).toBe(3);
    expect(result.violations).toEqual([
      "test:db:3 selects non-DB test entry '__tests__/plain-unit.test.ts'",
      "test:db:3 is executed by hosted CI but owns no manifested bootstrap DB file; every numbered execution " +
        "unit must own manifested executable DB entries",
    ]);
    await editScripts(fixture, (scripts) => {
      delete scripts["test:db:3"];
    });
    expect(runFixture(fixture).violations).toEqual([]);
  });

  it("rejects a selector-matching execution unit whose name is not numbered", async () => {
    const fixture = await createFixture(shippedShapedFiles(), {
      extraSources: {
        "plain-unit.test.ts": ['import { it } from "vitest";', 'it("needs no database", () => {});'].join("\n"),
      },
      mutatePackageJson: (packageJson) => {
        packageJson.scripts["test:db:extra"] = "vitest run __tests__/plain-unit.test.ts --maxWorkers=3";
      },
    });

    expect(runFixture(fixture).violations).toEqual([
      "test:db:extra is selected and executed by the test:db* workspace selector but is not a numbered " +
        "test:db:<number> execution unit",
      "test:db:extra selects non-DB test entry '__tests__/plain-unit.test.ts'",
    ]);
    await editScripts(fixture, (scripts) => {
      delete scripts["test:db:extra"];
    });
    expect(runFixture(fixture).violations).toEqual([]);
  });

  it("declares exactly the units hosted CI selects", () => {
    const packageScripts = JSON.parse(readFileSync(join(testDirectory, "..", "package.json"), "utf8"))
      .scripts as Record<string, string>;
    const selected = Object.keys(packageScripts)
      .filter((name) => name.startsWith("test:db:") && typeof packageScripts[name] === "string")
      .sort((left, right) => left.localeCompare(right, "en", { numeric: true }));

    const declared = new Set(Object.values(bootstrapDbEnrollmentManifest).map(({ executionUnit }) => executionUnit));
    expect(selected).toEqual([...declared].sort());
    expect(packageScripts["test:db"]).toBe(selected.map((name) => `pnpm run ${name}`).join(" && "));
  });

  // -- per-case semantic identity ------------------------------------------

  it("fails closed naming the case when a frozen identity value drifts", async () => {
    const files = shippedShapedFiles();
    const fixture = await createFixture(files);
    const [fileName, partition] = Object.entries(fixture.manifest)[0]!;
    const caseName = partition.cases[0]!.name;
    fixture.manifest[fileName] = {
      ...partition,
      cases: partition.cases.map((testCase, index) =>
        index === 0 ? { ...testCase, identity: "0123456789abcdef" } : testCase,
      ),
    };

    expect(runFixture(fixture).violations).toEqual(
      expect.arrayContaining([
        expect.stringContaining(
          `bootstrap DB case '${caseName}' has semantic identity '${partition.cases[0]!.identity}' but the ` +
            "manifest freezes '0123456789abcdef'",
        ),
      ]),
    );
  });

  it("fails closed naming the case when a manifested case carries no frozen identity", async () => {
    const files = shippedShapedFiles();
    const fixture = await createFixture(files);
    const [fileName, partition] = Object.entries(fixture.manifest)[0]!;
    const caseName = partition.cases[0]!.name;
    fixture.manifest[fileName] = {
      ...partition,
      cases: partition.cases.map((testCase, index) => (index === 0 ? ({ name: testCase.name } as never) : testCase)),
    };

    expect(runFixture(fixture).violations).toEqual(
      expect.arrayContaining([`${fileName} case '${caseName}' must declare a frozen 16-character identity value`]),
    );
  });

  it("fails closed naming the case when exactly one assertion's semantics change", async () => {
    const files: FixtureFile[] = [
      {
        fileName: "semantic-assertion.db.test.ts",
        databaseSuffix: "platform_api_semantic_assertion",
        executionUnit: "test:db:1",
        cases: [
          { name: "asserts the seeded count", body: "  expect(await count()).toBe(3);" },
          { name: "asserts the sibling count", body: "  expect(await count()).toBe(7);" },
        ],
      },
    ];
    const fixture = await createFixture(files);
    const path = join(fixture.root, "__tests__", "semantic-assertion.db.test.ts");
    // Name, file, database suffix, and execution unit all stay byte-identical.
    await writeFile(path, (await readFile(path, "utf8")).replace("toBe(3)", "toBe(4)"));

    expect(runFixture(fixture).violations).toEqual(
      expect.arrayContaining([
        expect.stringContaining("bootstrap DB case 'asserts the seeded count' has semantic identity"),
      ]),
    );
    expect(runFixture(fixture).violations).not.toEqual(
      expect.arrayContaining([expect.stringContaining("'asserts the sibling count' has semantic identity")]),
    );
  });

  it("fails closed naming the case when exactly one data-profile selection changes", async () => {
    const files: FixtureFile[] = [
      {
        fileName: "semantic-profile.db.test.ts",
        databaseSuffix: "platform_api_semantic_profile",
        executionUnit: "test:db:1",
        cases: [
          {
            name: "seeds under the non-production profile shapes",
            body: "  await seed({ enabledDataProfiles: nonProductionDataProfiles });\n  expect(true).toBe(true);",
          },
          {
            name: "seeds under the production-like profile shapes",
            body: "  await seed({ enabledDataProfiles: productionLikeDataProfiles });\n  expect(true).toBe(true);",
          },
        ],
      },
    ];
    const fixture = await createFixture(files);
    const path = join(fixture.root, "__tests__", "semantic-profile.db.test.ts");
    const source = await readFile(path, "utf8");
    await writeFile(
      path,
      source.replace(
        "await seed({ enabledDataProfiles: nonProductionDataProfiles });",
        "await seed({ enabledDataProfiles: productionLikeDataProfiles });",
      ),
    );

    const violations = runFixture(fixture).violations;
    expect(violations).toEqual(
      expect.arrayContaining([
        expect.stringContaining(
          "bootstrap DB case 'seeds under the non-production profile shapes' has semantic identity",
        ),
      ]),
    );
    expect(violations).not.toEqual(
      expect.arrayContaining([
        expect.stringContaining("'seeds under the production-like profile shapes' has semantic identity"),
      ]),
    );
  });

  it("keeps every identity value unchanged when a byte-identical case moves file and execution unit", async () => {
    const body = "  await seed();\n  expect(await count()).toBe(3);";
    const stay: FixtureCase = { name: "stays put", body: "  expect(1).toBe(1);" };
    const travelling: FixtureCase = { name: "travels between units", body };
    const resident: FixtureCase = { name: "already there", body: "  expect(2).toBe(2);" };

    const before = await createFixture([
      {
        fileName: "relocation-origin.db.test.ts",
        databaseSuffix: "platform_api_relocation_origin",
        executionUnit: "test:db:1",
        cases: [stay, travelling],
      },
      {
        fileName: "relocation-target.db.test.ts",
        databaseSuffix: "platform_api_relocation_target",
        executionUnit: "test:db:2",
        cases: [resident],
      },
    ]);
    const after = await createFixture([
      {
        fileName: "relocation-origin.db.test.ts",
        databaseSuffix: "platform_api_relocation_origin",
        executionUnit: "test:db:1",
        cases: [stay],
      },
      {
        fileName: "relocation-target.db.test.ts",
        databaseSuffix: "platform_api_relocation_target",
        executionUnit: "test:db:2",
        cases: [resident, travelling],
      },
    ]);

    const beforeResult = runFixture(before);
    const afterResult = runFixture(after);

    expect(beforeResult.violations).toEqual([]);
    expect(afterResult.violations).toEqual([]);
    expect(afterResult.caseIdentities).toEqual(beforeResult.caseIdentities);
  });

  it("derives identity from the case body rather than from its name, file, or unit", async () => {
    const body = "  expect(await count()).toBe(3);";
    const fixture = await createFixture([
      {
        fileName: "identity-shape-one.db.test.ts",
        databaseSuffix: "platform_api_identity_shape_one",
        executionUnit: "test:db:1",
        cases: [{ name: "first name for this body", body }],
      },
      {
        fileName: "identity-shape-two.db.test.ts",
        databaseSuffix: "platform_api_identity_shape_two",
        executionUnit: "test:db:2",
        cases: [{ name: "second name for the same body", body }],
      },
    ]);
    const { caseIdentities, violations } = runFixture(fixture);

    expect(violations).toEqual([]);
    expect(caseIdentities["first name for this body"]).toBe(caseIdentities["second name for the same body"]);
  });

  it("fails closed when a per-case timeout changes", async () => {
    const fixture = await createFixture([
      {
        fileName: "timeout-identity.db.test.ts",
        databaseSuffix: "platform_api_timeout_identity",
        executionUnit: "test:db:1",
        cases: [
          {
            name: "runs under its declared timeout",
            body: "  expect(1).toBe(1);",
            timeoutMs: 300_000,
          },
        ],
      },
    ]);
    const path = join(fixture.root, "__tests__", "timeout-identity.db.test.ts");
    await writeFile(path, (await readFile(path, "utf8")).replace("300000", "600000"));

    expect(runFixture(fixture).violations).toEqual(
      expect.arrayContaining([
        expect.stringContaining("bootstrap DB case 'runs under its declared timeout' has semantic identity"),
      ]),
    );
  });

  it("derives the shipped authoritative-seed-resume identities from the pre-split single-file layout", () => {
    // The three `authoritative-seed-resume-*` files were carved out of one file.
    // Reassembling their case declarations into a single source and re-deriving
    // every identity reproduces the frozen values, which is the executable form
    // of "relocation changed ownership, not semantics".
    const manifested = Object.entries(bootstrapDbEnrollmentManifest).filter(([fileName]) =>
      fileName.startsWith("authoritative-seed-resume-"),
    );
    expect(manifested).toHaveLength(3);

    const reassembled = manifested
      .flatMap(([fileName]) => caseDeclarationsOf(join(testDirectory, fileName)))
      .join("\n\n");
    const derived = new Map(
      deriveBootstrapDbCaseIdentities(
        "authoritative-seed-resume.db.test.ts",
        `import { describe, expect, it } from "vitest";\n${reassembled}\n`,
      ).map((entry) => [entry.name, entry.identity]),
    );

    for (const [, partition] of manifested) {
      for (const testCase of partition.cases) {
        expect(derived.get(testCase.name)).toBe(testCase.identity);
      }
    }
    expect(derived.size).toBe(10);
  });

  it("preserves the Catalog split's original case identities, helpers, profiles, and state plumbing", () => {
    const files = ["catalog-seed-aggregate-state.db.test.ts", "catalog-seed-interruption-resume.db.test.ts"];
    const sources = files.map((file) => readFileSync(join(testDirectory, file), "utf8"));
    const expected = [
      {
        name: "reconciles all required aggregates for a clean scenario-seed-only module seed",
        identity: "171a60b463165ad5",
      },
      {
        name: "does not re-author unchanged Product Measures facts on scenario-seed repeat",
        identity: "119d53278b4453d7",
      },
      {
        name: "NC-1 resumes an undrained Dimension seed without duplicate creation",
        identity: "ddeee7bac7384389",
      },
      {
        name: "NC-2 resumes a Component committed at created version one across two ordinary boots",
        identity: "d6b487fe4780b81f",
      },
      {
        name: "NC-3 restores lagging projections without re-authoring active aggregates",
        identity: "5370dfdb151548b6",
      },
      {
        name: "rebuilds lost Catalog Item projections from retained streams without appending item events",
        identity: "d13e8aaa5d473b16",
      },
      {
        name: "NC-4 ignores populated containers when required aggregates have zero events",
        identity: "31ea7ebe99c1ec04",
      },
      {
        name: "NC-5a repairs a draft partial aggregate rather than skipping it",
        identity: "da4c8d1fc71a5c6b",
      },
      {
        name: "NC-5b rejects conflicting retained identity metadata on both boots",
        identity: "220cd5f763d298b2",
      },
      {
        name: "NC-5c rejects a terminal retained aggregate on both boots",
        identity: "547ba56539985bfc",
      },
      {
        name: "resumes after Dimensions under scenario-seed and production-like profiles",
        identity: "b006b495c2b4a662",
      },
      {
        name: "resumes after Fields under scenario-seed and production-like profiles",
        identity: "13b82872bb3ba0b8",
      },
      {
        name: "resumes after Reference Data under scenario-seed and production-like profiles",
        identity: "3cfe7d19f03127f2",
      },
      {
        name: "resumes after Components under scenario-seed and production-like profiles",
        identity: "7ef841ec166b46d3",
      },
      {
        name: "resumes after Blueprints under scenario-seed and production-like profiles",
        identity: "9a1c524b0483b012",
      },
      {
        name: "resumes after the final Category under scenario-seed and production-like profiles",
        identity: "cb5ecec3a418a82a",
      },
      {
        name: "resumes mid catalog.component.created under scenario-seed and production-like profiles",
        identity: "ea939096e104ab7e",
      },
      {
        name: "keeps the required aggregate set equal to the base aggregate streams authored by the seed",
        identity: "2be8f4782fdbd9eb",
      },
      {
        name: "preserves duplicate CreateDimension rejection through the non-seed command handler",
        identity: "b21990765232df57",
      },
    ];
    expect(sources.map((source, index) => deriveBootstrapDbCaseIdentities(files[index]!, source).length)).toEqual([
      10, 9,
    ]);
    const actual = sources.flatMap((source, index) => deriveBootstrapDbCaseIdentities(files[index]!, source));
    expect(actual).toEqual(expected);
    expect(deriveBootstrapDbCaseIdentities("catalog-before-split.ts", sources.join("\n"))).toEqual(expected);
    const support = readFileSync(join(testDirectory, "catalog-seed-test-support.ts"), "utf8");
    // Historical AST digests exclude export plumbing; the deny-all host adaptation is pinned and stripped below.
    const expectedHelpers = {
      CatalogServices: "a8e89b7f2c21b03bc9f44258e94d22397bd36823e944e9c8a3a7c8a5743e6872",
      InterruptionSite: "c4dadca6244573816136cb34ca52f186a2b47b8e32dcf3d6302940783a75d4b2",
      catalogApiContextRegistry: "18182c8373dbd2f5e45173269916afa76b01ff26fdabedeea967a79732cf656c",
      testProjectionGroupLeasePort: "005ed74d59af1085a7238bfed38279869abb0b2118ce4cfa35158ac3eb106301",
      profileShapes: "3ac53db3762c52cfff690dc427bea3cdaa82f4b585095736995aab43c1ac00f6",
      databaseUrls: "14168e4de456370321f00dbba9697c134df3470f0fa860257723d60bd2282ff1",
      pools: "5260c751c5ee88b848ffa1899726fad225c3283d06d00721d9c04f5cc43de6f9",
      createCatalogSeedHost: "595a21d28805159ba5dccd4f756f478b16780895bc545bd73adab76cf89fbf70",
      prepareCatalog: "7fb847531b8b855767631e51c953bfdb3c1b1afae463f6d63a0c62b6fe22a140",
      catalogServices: "d46e45a440d6e719db7d53d9a6e9e6368733a6e6472b68f11d185ce25e5a4b1a",
      bootstrapOptions: "ae267a1c374c97b50a36d36b62227575cfdd7ee1b3aa693f15bb220b9f18760f",
      ordinaryBoot: "af77dd4e0a44542cdd59f540162671b5aa43a41854540b059645805e3ef46dd2",
      directCatalogSeed: "5f92569adbd12cdf93563627604d131d61a35ebf0869b1bfce692d540fbbddc0",
      interruptCatalogSeed: "7320441f318dc4297dd1b47ce05347702ee40af10b4b8afcc10331cfe16596c7",
      requiredEventCounts: "c18ab0d0f7a0e8d2898fe5f377ddecf41afd678d4a0c9ffe36df80c5f75de869",
      scenarioCatalogItemIds: "36c6b74cf24896748bc58547d830d1207d6223e34762339f5cbff569bbb0f628",
      scenarioCatalogItemEventCount: "f3addf065f08c6a453e0950421de0d8a917e981eaa21849faacbe17d437ae1c8",
      scenarioCatalogItemProjectionCount: "6363da0f59ce702d229f9fd80b1c0201fb91754daa2f29324f1de8c2423aed1a",
      expectAllRequiredAggregatesActive: "369a626a2fab08da27aceb6c2f7d9b02b335a9403c17c3d2fc45a7296c124c89",
      expectInterruptionSiteResumes: "196253203c6359a242ccc1b93ebb7e09c6ac3eefb051466617a109350ca6f7b9",
      createSingleCardIdentityDraft: "ec3f0d976f232c1b91d2e4d4f6ea3f3b85e48af4755c73f0d904e562c4348650",
      countEventType: "8e6bce9f27100dc8908b423c891fba220966ecb25053e543773e78fa87603063",
      productMeasuresResolvedEventCount: "e2e782cabf3e69987cfef01b5945a395d0dc7dafc886b8921b62bed2c39640ad",
      expectCatalogOnlyHarnessConnections: "7ce28cb4755d99aba314249129ef512dbdd446e511b8b73077c5018cd8538474",
    };
    const { assignCatalogSeedState, ...helpers } = catalogDeclarationDigests(support);
    expect(helpers).toEqual(expectedHelpers);
    const tree = sourceFileOf(support);
    const removals: { start: number; end: number }[] = [];
    function visit(node: ts.Node) {
      if (ts.isPropertyAssignment(node) && node.name.getText(tree) === "capabilityAdministrationAuthority") {
        expect(node.initializer.getText(tree)).toBe('{ kind: "deny-all", diagnostic: "authority_absent" }');
        let end = node.end;
        while (/\s/.test(support[end] ?? "") && end < support.length) end++;
        if (support[end] === ",") end++;
        removals.push({ start: node.getStart(tree), end });
      }
      ts.forEachChild(node, visit);
    }
    visit(tree);
    expect(removals).toHaveLength(1);
    let historicalShape = support;
    for (const removal of removals.sort((a, b) => b.start - a.start)) {
      historicalShape = historicalShape.slice(0, removal.start) + historicalShape.slice(removal.end);
    }
    expect(catalogDeclarationDigests(historicalShape).createCatalogSeedHost).toBe(
      "25c315bf2f227c021c59f158afaaea76469224c41997e0a9a92b22b9e51abe52",
    );
    expect(assignCatalogSeedState).toBeTruthy();
    for (const [index, source] of sources.entries()) {
      const suffix = index === 0 ? "aggregate_state" : "interruption_resume";
      expect(catalogHarnessDeclarations(source)).toEqual(
        catalogHarnessDeclarations(
          `createPlatformApiBootstrapTestHarness("platform_api_catalog_seed_${suffix}", assignCatalogSeedState, { activeContextNames: ["catalog"] });`,
        ),
      );
    }
    expect(support).toContain("databaseUrls = state.databaseUrls;\n  pools = state.pools;");
    expect(support).not.toContain("createPlatformApiBootstrapTestHarness(");

    // Each independent red control changes only its named variable, never the frozen identity or helper input.
    const assertion = sources[0]!.replace(".toBe(139)", ".toBe(140)");
    const profile = sources[0]!.replace(
      'enabledDataProfiles: ["scenario-seed"]',
      'enabledDataProfiles: ["integration-seed"]',
    );
    const declaration = extractCaseDeclaration(sources[1]!, expected[10]!.name);
    const timeout = sources[1]!.replace(declaration, declaration.replace(/\);$/u, ", 600000);"));
    for (const [index, mutant] of [
      [0, assertion],
      [0, profile],
      [1, timeout],
    ] as const) {
      expect(mutant).not.toBe(sources[index]);
      const observed = deriveBootstrapDbCaseIdentities(files[index]!, mutant);
      const frozen = index === 0 ? expected.slice(0, 10) : expected.slice(10);
      expect(observed.map((entry) => entry.name)).toEqual(frozen.map((entry) => entry.name));
      expect(observed.filter((entry, offset) => entry.identity !== frozen[offset]!.identity)).toHaveLength(1);
    }
    expect(deriveBootstrapDbCaseIdentities(files[1]!, sources[1]!.replace(declaration, ""))).toHaveLength(8);
    expect(deriveBootstrapDbCaseIdentities(files[1]!, sources[1]! + "\n" + declaration)).toHaveLength(10);
    const helperBypass = support.replace("await ordinaryBoot(runtime, profile);", "await Promise.resolve();");
    expect(helperBypass).not.toBe(support);
    expect(catalogDeclarationDigests(helperBypass).expectInterruptionSiteResumes).not.toBe(
      expectedHelpers.expectInterruptionSiteResumes,
    );
    expect(catalogDeclarationDigests(helperBypass).profileShapes).toBe(expectedHelpers.profileShapes);
  });

  // -- fail-closed discovery inputs ----------------------------------------

  it("fails closed when the workspace vitest configuration cannot supply an include glob", async () => {
    const fixture = await createFixture(shippedShapedFiles());
    await rm(join(fixture.root, "vitest.config.ts"));

    expect(runFixture(fixture).violations).toEqual(
      expect.arrayContaining([
        expect.stringContaining("vitest.config.ts is required to derive the executable test-entry set"),
      ]),
    );
  });
});

describe("bootstrap DB evidence", () => {
  const syntheticHead = "0000000000000000000000000000000000007993";
  const syntheticMerge = "0000000000000000000000000000000000007994";
  const syntheticBase = "0000000000000000000000000000000000007992";
  const syntheticHash = "a".repeat(64);
  const unit = "test:db:1";
  const file = "synthetic-evidence.db.test.ts";
  const manifest = {
    [file]: {
      executionUnit: unit,
      sourceSha256: syntheticHash,
      cases: [{ name: "synthetic case", identity: "synthetic-identity" }],
    },
  };
  const validator = () =>
    import(pathToFileURL(join(testDirectory, "../scripts/validate-bootstrap-db-evidence.mjs")).href);

  async function fixture(merge = false) {
    const directory = await mkdtemp(join(tmpdir(), "bootstrap-db-evidence-"));
    temporaryRoots.push(directory);
    const start: Record<string, unknown> = {
      kind: "runStart",
      unit,
      startedAt: "2026-01-01T00:00:01.000Z",
      pid: 1,
      node: "synthetic-node",
      checkoutSha: merge ? syntheticMerge : syntheticHead,
      githubSha: merge ? syntheticMerge : syntheticHead,
      event: merge ? "pull_request" : "push",
      eventHeadSha: merge ? syntheticHead : null,
      headParents: [merge ? syntheticMerge : syntheticHead],
      rawParents: [syntheticBase, syntheticHead],
      runId: "synthetic-run",
      runAttempt: "1",
      job: "synthetic-job",
    };
    const module: Record<string, unknown> = {
      kind: "module",
      file,
      sourceSha256: syntheticHash,
      identities: [{ name: "synthetic case", identity: "synthetic-identity" }],
      state: "passed",
      diagnostic: { duration: 500 },
      errors: [],
      cases: [
        {
          name: "synthetic case",
          fullName: "synthetic suite > synthetic case",
          result: { state: "passed" },
          diagnostic: { duration: 400 },
          durationMs: 400,
        },
      ],
    };
    const end: Record<string, unknown> = {
      kind: "runEnd",
      finishedAt: "2026-01-01T00:00:02.000Z",
      wallMs: 1000,
      moduleCount: 1,
      errors: [],
      reason: "passed",
    };
    const rows = [start, module, end];
    const path = join(directory, "test-db-1.jsonl");
    const write = () => writeFile(path, rows.map((row) => JSON.stringify(row)).join("\n") + "\n");
    await write();
    return { directory, path, start, module, end, rows, write };
  }

  it("keeps the guard prefix and both reporters on every numbered DB script", () => {
    const { scripts } = JSON.parse(readFileSync(join(testDirectory, "../package.json"), "utf8"));
    const units = Object.keys(scripts).filter((name) => /^test:db:\d+$/.test(name));
    expect(units).toEqual(["test:db:1", "test:db:2"]);
    for (const name of units) {
      expect(scripts[name]).toMatch(/^node \.\/scripts\/check-bootstrap-db-enrollment\.mjs && vitest run /);
      expect(scripts[name]).toContain(
        "--maxWorkers=3 --reporter=default --reporter=./scripts/bootstrap-db-evidence-reporter.mjs",
      );
    }
  });

  it("refuses empty evidence even with an empty manifest override", async () => {
    const data = await fixture();
    await rm(data.path);
    const { validateBootstrapDbEvidence } = await validator();
    expect(
      validateBootstrapDbEvidence({ directory: data.directory, manifest: {}, expectedHead: syntheticHead }),
    ).toMatchObject({ valid: false });
  });

  it.each([false, true])(
    "binds complete synthetic push/PR evidence (merge=%s), including shallow parents",
    async (merge) => {
      const data = await fixture(merge);
      const { validateBootstrapDbEvidence } = await validator();
      expect(
        validateBootstrapDbEvidence({ directory: data.directory, manifest, expectedHead: syntheticHead }),
      ).toMatchObject({ valid: true, violations: [] });
    },
  );

  const corruptions: [string, (data: Awaited<ReturnType<typeof fixture>>) => void][] = [
    [
      "missing runStart",
      (data) => {
        data.rows.shift();
      },
    ],
    [
      "duplicate runStart",
      (data) => {
        data.rows.splice(1, 0, data.start);
      },
    ],
    [
      "missing unit identity",
      (data) => {
        delete data.start.unit;
      },
    ],
    [
      "unknown unit identity",
      (data) => {
        data.start.unit = "test:db:99";
      },
    ],
    [
      "missing checkoutSha",
      (data) => {
        delete data.start.checkoutSha;
      },
    ],
    [
      "missing rawParents",
      (data) => {
        delete data.start.rawParents;
      },
    ],
    [
      "wrong second parent",
      (data) => {
        data.start.rawParents = [syntheticHead, syntheticBase];
      },
    ],
    [
      "missing eventHeadSha",
      (data) => {
        delete data.start.eventHeadSha;
      },
    ],
    [
      "wrong eventHeadSha",
      (data) => {
        data.start.eventHeadSha = syntheticBase;
      },
    ],
    [
      "single parent",
      (data) => {
        data.start.rawParents = [syntheticHead];
      },
    ],
    [
      "checkout differs from GITHUB_SHA",
      (data) => {
        data.start.githubSha = syntheticBase;
      },
    ],
    [
      "push with another checkout",
      (data) => {
        data.start.event = "push";
      },
    ],
    [
      "missing wallMs",
      (data) => {
        delete data.end.wallMs;
      },
    ],
    [
      "missing finishedAt",
      (data) => {
        delete data.end.finishedAt;
      },
    ],
    [
      "negative wall",
      (data) => {
        data.end.wallMs = -1;
      },
    ],
    [
      "inconsistent wall",
      (data) => {
        data.end.wallMs = 50;
      },
    ],
    [
      "missing runEnd",
      (data) => {
        data.rows.pop();
      },
    ],
    [
      "missing module",
      (data) => {
        data.rows.splice(1, 1);
        data.end.moduleCount = 0;
      },
    ],
    [
      "unknown module",
      (data) => {
        data.module.file = "unmanifested-connector.db.test.ts";
      },
    ],
    [
      "duplicate module",
      (data) => {
        data.rows.splice(1, 0, data.module);
        data.end.moduleCount = 2;
      },
    ],
    [
      "case count differs",
      (data) => {
        data.module.cases = [];
      },
    ],
    [
      "sourceSha256 mismatch",
      (data) => {
        data.module.sourceSha256 = "b".repeat(64);
      },
    ],
    [
      "case identity changed",
      (data) => {
        data.module.identities = [{ name: "synthetic case", identity: "changed" }];
      },
    ],
    [
      "failed run",
      (data) => {
        data.end.reason = "failed";
      },
    ],
    [
      "unhandled run errors",
      (data) => {
        data.end.errors = [{ message: "synthetic error" }];
      },
    ],
    [
      "module count differs",
      (data) => {
        data.end.moduleCount = 2;
      },
    ],
    [
      "failed module",
      (data) => {
        data.module.state = "failed";
      },
    ],
    [
      "module errors",
      (data) => {
        data.module.errors = [{ message: "synthetic error" }];
      },
    ],
    [
      "missing module duration",
      (data) => {
        data.module.diagnostic = {};
      },
    ],
    [
      "skipped case",
      (data) => {
        data.module.cases = [
          {
            name: "synthetic case",
            fullName: "synthetic case",
            result: { state: "skipped" },
            diagnostic: { duration: 0 },
            durationMs: 0,
          },
        ];
      },
    ],
    [
      "failed case",
      (data) => {
        data.module.cases = [
          {
            name: "synthetic case",
            fullName: "synthetic case",
            result: { state: "failed" },
            diagnostic: { duration: 400 },
            durationMs: 400,
          },
        ];
      },
    ],
    [
      "unknown row",
      (data) => {
        data.rows.splice(1, 0, { kind: "unexpected" });
      },
    ],
  ];
  it.each(corruptions)("refuses %s", async (_name, corrupt) => {
    const data = await fixture(true);
    corrupt(data);
    await data.write();
    const { validateBootstrapDbEvidence } = await validator();
    const result = validateBootstrapDbEvidence({ directory: data.directory, manifest, expectedHead: syntheticHead });
    expect(result.valid).toBe(false);
    expect(result.violations.length).toBeGreaterThan(0);
  });

  it.each(["missing directory", "missing unit file", "unknown unit file", "malformed line", "null row"])(
    "refuses %s",
    async (kind) => {
      const data = await fixture();
      if (kind === "missing unit file") await rm(data.path);
      if (kind === "unknown unit file") await writeFile(join(data.directory, "test-db-99.jsonl"), "{}\n");
      if (kind === "malformed line") await writeFile(data.path, "{\n");
      if (kind === "null row") await writeFile(data.path, "null\n");
      const { validateBootstrapDbEvidence } = await validator();
      expect(
        validateBootstrapDbEvidence({
          directory: kind === "missing directory" ? join(data.directory, "absent") : data.directory,
          manifest,
          expectedHead: syntheticHead,
        }).valid,
      ).toBe(false);
    },
  );

  const workspace = "@chase-sets/app-platform-api";
  const lines = [
    `2026-01-01T00:00:00.000Z Running test:db:1 in ${workspace}...`,
    `2026-01-01T00:00:02.000Z [${workspace}] first unit done`,
    "2026-01-01T00:00:03.000Z [@chase-sets/pricing] other workspace",
    `2026-01-01T00:00:04.000Z Running test:db:2 in ${workspace}...`,
    `2026-01-01T00:00:06.000Z [${workspace}] second unit done`,
    "2026-01-01T00:00:09.000Z [@chase-sets/pricing] longer tail",
    "2026-01-01T00:00:10.000Z step ended",
  ];
  const runEnds = { "test:db:1": "2026-01-01T00:00:02.000Z", "test:db:2": "2026-01-01T00:00:06.000Z" };
  it("derives workspace-only unit walls without billing another workspace or step tail", async () => {
    const { deriveUnitWallsFromStepLog } = await validator();
    expect(deriveUnitWallsFromStepLog({ lines, workspace, units: Object.keys(runEnds), runEnds })).toEqual([
      {
        unit: "test:db:1",
        runningAt: Date.parse("2026-01-01T00:00:00Z"),
        lastPrefixedAt: Date.parse("2026-01-01T00:00:02Z"),
        endAt: Date.parse("2026-01-01T00:00:02Z"),
        wallMs: 2000,
      },
      {
        unit: "test:db:2",
        runningAt: Date.parse("2026-01-01T00:00:04Z"),
        lastPrefixedAt: Date.parse("2026-01-01T00:00:06Z"),
        endAt: Date.parse("2026-01-01T00:00:06Z"),
        wallMs: 2000,
      },
    ]);
  });
  it("uses a later reporter end for the last or aborted unit", async () => {
    const { deriveUnitWallsFromStepLog } = await validator();
    expect(
      deriveUnitWallsFromStepLog({
        lines: lines.slice(0, 3),
        workspace,
        units: [unit],
        runEnds: { [unit]: "2026-01-01T00:00:03.000Z" },
      })[0].wallMs,
    ).toBe(3000);
  });
  it.each(["missing", "duplicate"])("refuses a %s Running line", async (kind) => {
    const { deriveUnitWallsFromStepLog } = await validator();
    expect(() =>
      deriveUnitWallsFromStepLog({
        lines: kind === "missing" ? lines.slice(1) : [lines[0], ...lines],
        workspace,
        units: Object.keys(runEnds),
        runEnds,
      }),
    ).toThrow(/missing or duplicate Running/);
  });

  it("reporter refuses an unidentified unit and preserves incremental failure rows", async () => {
    const { default: Reporter } = await import(
      pathToFileURL(join(testDirectory, "../scripts/bootstrap-db-evidence-reporter.mjs")).href
    );
    const data = await fixture();
    const sourcePath = join(data.directory, file);
    await writeFile(sourcePath, 'it("synthetic case", () => {});');
    try {
      vi.stubEnv("BOOTSTRAP_DB_EVIDENCE_UNIT", "invalid");
      expect(() => new Reporter()).toThrow(/numbered test:db unit/);
      vi.stubEnv("BOOTSTRAP_DB_EVIDENCE_UNIT", unit);
      vi.stubEnv("GITHUB_EVENT_PATH", "");
      const reporter = new Reporter();
      reporter.output = data.path;
      reporter.onTestRunStart();
      const startRows = (await readFile(data.path, "utf8"))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      expect(startRows).toHaveLength(1);
      expect(startRows[0]).toMatchObject({ kind: "runStart", unit });
      expect(startRows[0].rawParents).toBeInstanceOf(Array);
      const module = {
        moduleId: sourcePath,
        state: () => "failed",
        diagnostic: () => ({ duration: 20 }),
        errors: () => [{ message: "synthetic failure" }],
        children: {
          allTests: () => [
            {
              name: "synthetic case",
              fullName: "synthetic case",
              result: () => ({ state: "failed" }),
              diagnostic: () => ({ duration: 10 }),
            },
          ],
        },
      };
      reporter.onTestModuleEnd(module);
      expect((await readFile(data.path, "utf8")).trim().split("\n")).toHaveLength(2);
      reporter.onTestRunEnd([module], [], "failed");
      const rows = (await readFile(data.path, "utf8"))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      expect(rows).toHaveLength(3);
      expect(rows[1]).toMatchObject({
        kind: "module",
        state: "failed",
        cases: [{ durationMs: 10, result: { state: "failed" } }],
      });
      expect(rows[1].sourceSha256).toBe(
        createHash("sha256")
          .update(await readFile(sourcePath))
          .digest("hex"),
      );
      expect(rows[2]).toMatchObject({ kind: "runEnd", reason: "failed", moduleCount: 1 });
      expect(rows[2].wallMs).toBe(Date.parse(rows[2].finishedAt) - Date.parse(rows[0].startedAt));
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

function sourceFileOf(source: string) {
  return ts.createSourceFile("fixture.ts", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
}

function caseCallExpressions(source: string) {
  const sourceFile = sourceFileOf(source);
  const found: { node: ts.CallExpression; name: string }[] = [];
  function visit(node: ts.Node) {
    if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === "it" &&
      node.arguments[0] &&
      ts.isStringLiteralLike(node.arguments[0])
    ) {
      found.push({ node, name: node.arguments[0].text });
    }
    ts.forEachChild(node, visit);
  }
  visit(sourceFile);
  return { sourceFile, found };
}

function extractCaseDeclaration(source: string, caseName: string): string {
  const { sourceFile, found } = caseCallExpressions(source);
  const match = found.find((entry) => entry.name === caseName);
  if (!match) throw new Error(`fixture has no case named ${caseName}`);
  const statement = match.node.parent;
  return source.slice(statement.getStart(sourceFile), statement.getEnd());
}

function caseDeclarationsOf(filePath: string): string[] {
  const source = readFileSync(filePath, "utf8");
  const { sourceFile, found } = caseCallExpressions(source);
  return found.map((entry) => source.slice(entry.node.parent.getStart(sourceFile), entry.node.parent.getEnd()));
}

function catalogDeclarationDigests(source: string): Record<string, string> {
  const parsed = sourceFileOf(source);
  const printer = ts.createPrinter({ removeComments: true });
  return Object.fromEntries(
    parsed.statements.flatMap((statement) => {
      const name =
        ts.isFunctionDeclaration(statement) || ts.isTypeAliasDeclaration(statement)
          ? statement.name?.text
          : ts.isVariableStatement(statement)
            ? statement.declarationList.declarations[0]?.name.getText(parsed)
            : undefined;
      if (!name) return [];
      const text = printer.printNode(ts.EmitHint.Unspecified, statement, parsed).replace(/^export /u, "");
      return [[name, createHash("sha256").update(text).digest("hex")]];
    }),
  );
}

function catalogHarnessDeclarations(source: string): string[] {
  const parsed = sourceFileOf(source);
  function shape(node: ts.Node): unknown {
    const children: unknown[] = [];
    ts.forEachChild(node, (child) => {
      children.push(shape(child));
    });
    return [node.kind, ts.isIdentifier(node) || ts.isStringLiteralLike(node) ? node.text : null, children];
  }
  return parsed.statements
    .filter(
      (statement) =>
        ts.isExpressionStatement(statement) &&
        ts.isCallExpression(statement.expression) &&
        statement.expression.expression.getText(parsed) === "createPlatformApiBootstrapTestHarness",
    )
    .map((statement) => JSON.stringify(shape(statement)));
}
