import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import ts from "@chase-sets/typescript-compiler-api";
import { repoRoot } from "../lib/repo.mjs";
import {
  ConsentAuthorizationGuardError,
  analyzeConsentAuthorizationSites,
  assertConsentAuthorizationCensusArmPartition,
  assertConsentAuthorizationCoveragePartition,
  assertConsentAuthorizationExtensionDisposition,
  assertConsentAuthorizationKeyCoverageIdentities,
  assertConsentAuthorizationSpecifierShapeDispositions,
  collectConsentAuthorizationCoverageViolations,
  collectConsentAuthorizationRegistryViolations,
  collectFrozenProvenanceViolations,
  consentAuthorizationExtensionDisposition,
  consentAuthorizationExtensionDispositions,
  consentAuthorizationKeyCoverageIdentities,
  consentAuthorizationSpecifierShapeDispositions,
  deriveConsentAuthorizationCensusArms,
  deriveConsentAuthorizationCoverageAxes,
  digestConsentAuthorizationPartition,
  enumerateConsentAuthorizationCorpus,
  expectedConsentAuthorizationImportIdentity,
  frozenProvenanceExpectations,
  isConsentAuthorizationTestSource,
  listConsentAuthorizationCensusFixtures,
  loadConsentAuthorizationCensusCoverage,
  loadConsentAuthorizationCensusCoverageSchema,
  loadConsentAuthorizationRegistry,
  loadConsentAuthorizationRegistrySchema,
  observeConsentAuthorizationCoverageRow,
  scanConsentAuthorizationSource,
} from "./consent-authorization-sites.mjs";
import { GuardCandidateProvenanceError, deriveGuardCandidateProvenance } from "./guard-candidate-provenance.mjs";
import { loadTypeScriptOwnerContextArtifact } from "./typescript-owner-context-derivation.mjs";

const registry = loadConsentAuthorizationRegistry();
const registrySchema = loadConsentAuthorizationRegistrySchema();
const coverage = loadConsentAuthorizationCensusCoverage();
const coverageSchema = loadConsentAuthorizationCensusCoverageSchema();
const ownerContexts = loadTypeScriptOwnerContextArtifact();
const guardSource = readFileSync(new URL("./consent-authorization-sites.mjs", import.meta.url), "utf8");
const coverageArms = deriveConsentAuthorizationCensusArms();
const coverageAxes = deriveConsentAuthorizationCoverageAxes();
const censusFixtureFiles = listConsentAuthorizationCensusFixtures();

const candidateHead = "c".repeat(40);
const consentFeature = "bounded-contexts/identity/features/consents";
const files = {
  declaration: `${consentFeature}/domain/consent-recording-authorization.ts`,
  owners: "bounded-contexts/identity/features/account-management/api/owners.ts",
  terms: `${consentFeature}/api/terms-route.ts`,
  route: `${consentFeature}/api/route.ts`,
  registration: "bounded-contexts/identity/api.ts",
  // Any path the registry does not name; two directories deep so that
  // canonicalSpecifier reaches the declaration module from it.
  other: "zz-unrelated/plain-directory/module.ts",
};
const canonicalSpecifier = `../../${consentFeature}/domain/consent-recording-authorization`;
const unregisteredCall = "function seventhProbe() { authorizeConsentForActor(context); }";

/** The smallest product surface that satisfies the committed registry. */
const surface = {
  [files.declaration]: [
    "export function authorizeConsentForActor(context) { return context; }",
    "export function authorizeConsentForSelfRegistration(userId, accountId) { return { userId, accountId }; }",
    "export function authorizeConsentForProvisioning(userId, accountId) { return { userId, accountId }; }",
  ].join("\n"),
  [files.owners]: [
    'import { authorizeConsentForActor } from "../../consents/domain/consent-recording-authorization";',
    "export function planOwnerMutation(context) { return authorizeConsentForActor(context); }",
  ].join("\n"),
  [files.terms]: [
    'import { authorizeConsentForActor } from "../domain/consent-recording-authorization";',
    "export function termsOfServiceConsentRoutes(app) {",
    '  app.post("/accept", (context) => authorizeConsentForActor(context));',
    "}",
  ].join("\n"),
  [files.route]: [
    'import { authorizeConsentForActor } from "../domain/consent-recording-authorization";',
    "export function consentRoutes(app) {",
    '  app.post("/:id/withdraw", (context) => authorizeConsentForActor(context));',
    "}",
  ].join("\n"),
  [files.registration]: [
    'import { authorizeConsentForSelfRegistration } from "./features/consents/domain/consent-recording-authorization";',
    "async function planPersonalIdentityRegistration(userId, accountId) {",
    "  return authorizeConsentForSelfRegistration(userId, accountId);",
    "}",
  ].join("\n"),
};

/** Answers exactly the Git questions the guard asks of a candidate commit, from memory. */
function gitOver(tree) {
  const names = Object.keys(tree);
  const objectId = (index) => index.toString(16).padStart(40, "0");
  return (args, options = {}) => {
    switch (args.join(" ")) {
      case `cat-file -e ${candidateHead}^{commit}`:
      case "ls-files --others --exclude-standard -z":
        return "";
      case `ls-tree -r -z ${candidateHead}`:
        return names.map((name, index) => `100644 blob ${objectId(index)}\t${name}\0`).join("");
      case "cat-file --batch --buffer":
        return options.input
          .toString("utf8")
          .trim()
          .split("\n")
          .map((id) => {
            const source = tree[names[Number.parseInt(id, 16)]];
            return `${id} blob ${Buffer.byteLength(source)}\n${source}\n`;
          })
          .join("");
      default:
        throw new Error(`unexpected git ${args.join(" ")}`);
    }
  };
}

const provenanceAt = (sha) => ({
  ok: true,
  provenance: { environment: "plain", roles: { landingCandidate: { sha, source: "test" } } },
});

function analyze(changes = {}, options = {}) {
  return analyzeConsentAuthorizationSites({
    execGit: gitOver({ ...surface, ...changes }),
    provenanceOutcome: provenanceAt(candidateHead),
    deriveOwnerContexts: () => ownerContexts,
    coverageArms,
    coverageAxes,
    censusFixtureFiles,
    ...options,
  });
}

const codes = ({ violations }) => violations.map(({ code }) => code.replace("consent-authorization-", "")).toSorted();

function edit(file, from, to) {
  expect(surface[file].split(from)).toHaveLength(2);
  return { [file]: surface[file].replace(from, () => to) };
}

/** One line per census-visible reference, for example "consumption Actor". */
function scan(source, file = files.other) {
  return scanConsentAuthorizationSource(file, source, ownerContexts).map((reference) =>
    [
      reference.referenceClass,
      (reference.constructor ?? reference.form ?? reference.axis).replace("authorizeConsentFor", ""),
    ].join(" "),
  );
}

const owners = (source) =>
  scanConsentAuthorizationSource(files.other, source, ownerContexts)
    .filter(({ referenceClass }) => referenceClass === "consumption")
    .map(({ owner }) => owner);

function guardFailure(run) {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(ConsentAuthorizationGuardError);
    return { code: error.code.replace("consent-authorization-", ""), clause: error.reachedClause, ...error.details };
  }
  throw new Error("the guard accepted this");
}

describe("the repository", () => {
  const result = analyzeConsentAuthorizationSites();

  it("matches the committed registry one for one", () => {
    expect(result.violations).toEqual([]);
    expect(result.drift).toBeNull();
    expect(result.partitionDigest).toBe(registry.partitionDigest);
    expect(result.partition.counts).toEqual({ actor: 3, "self-registration": 1, provisioning: 0 });
    const identity = ({ file, owner, constructor, ordinal, classification }) =>
      JSON.stringify({ file, owner, constructor, ordinal, classification });
    expect(result.partition.consumptions.map(identity).toSorted()).toEqual(registry.sites.map(identity).toSorted());
    expect(result.partition.declarations.map(({ file }) => file)).toEqual(Array(3).fill(files.declaration));
    expect(result.partition.imports).toHaveLength(4);
  });

  it("is what the guard scans", () => {
    expect(result.corpus.files).toEqual(expect.arrayContaining(Object.values(files).slice(0, -1)));
    for (const directory of ["bounded-contexts", "contracts", "deployables", "infrastructure", "scripts"]) {
      expect(result.corpus.files.filter((file) => file.startsWith(`${directory}/`)).length).toBeGreaterThan(10);
    }
    expect(result.surface.total).toBeGreaterThan(result.surface.scanned);
    // Keys and module names only known at run time are counted, never dropped.
    for (const axis of ["key", "specifier"]) {
      expect(result.census.admittedUnknowns).toContainEqual(
        expect.objectContaining({ axis, arm: coverageArms.residual[axis] }),
      );
    }
    expect(result.census.admittedUnknownTotal).toBeGreaterThan(0);
    const { counts, rows } = result.coverage;
    expect(rows).toBe(coverage.rows.length);
    expect(Object.values(counts).reduce((total, count) => total + count, 0)).toBe(rows);
  });

  it("carries a registry and a coverage matrix whose schemas are closed", () => {
    expect(collectConsentAuthorizationRegistryViolations(registry, registrySchema)).toEqual([]);
    expect(collectConsentAuthorizationCoverageViolations(coverage, coverageSchema, { censusFixtureFiles })).toEqual([]);
    const open = { type: "object", properties: {} };
    expect(collectConsentAuthorizationRegistryViolations(registry, open)).toContain(
      "#: schema object must be recursively closed",
    );
    expect(collectConsentAuthorizationCoverageViolations(coverage, open)).toContain(
      "#: schema object must be recursively closed",
    );
  });
});

describe("changes the guard accepts", () => {
  it.each([
    ["the registered calls alone", {}],
    ["a registered call on another line", { [files.owners]: `// moved\n\n${surface[files.owners]}` }],
    [
      "names in comments and ordinary strings",
      { [files.other]: '// authorizeConsentForActor\nlog("authorizeConsentForActor");' },
    ],
    ["a call in a test", { "arbitrary/module.test.ts": unregisteredCall }],
    ["a call in data", { "arbitrary/module.json": unregisteredCall, "arbitrary/x.tsbuildinfo": unregisteredCall }],
    ["a key only known at run time", { [files.other]: "authorization[runtimeKey](context);" }],
  ])("%s", (_name, changes) => {
    const result = analyze(changes);
    expect(codes(result)).toEqual([]);
    expect(result.drift).toBeNull();
  });
});

describe("changes the guard rejects", () => {
  const drift = "partition-drift";
  it.each([
    ["an unregistered call", { [files.other]: unregisteredCall }, [drift, "site-unregistered"]],
    [
      "an unregistered call in a directory with a test-like name",
      { "arbitrary/ordinary.test.data/module.ts": unregisteredCall },
      [drift, "site-unregistered"],
    ],
    [
      "a second call in a registered owner",
      edit(
        files.owners,
        "return authorizeConsentForActor(context);",
        "authorizeConsentForActor(a); return authorizeConsentForActor(b);",
      ),
      [drift, "site-unregistered"],
    ],
    [
      "a registered call that is gone",
      edit(files.owners, "return authorizeConsentForActor(context);", ""),
      [drift, "site-missing"],
    ],
    [
      "a registered call moved to another owner",
      edit(files.owners, "planOwnerMutation", "planOwnerMutationMoved"),
      [drift, "site-missing", "site-unregistered"],
    ],
    [
      "a registered call that uses another constructor",
      edit(files.owners, "return authorizeConsentForActor(", "return authorizeConsentForProvisioning("),
      [drift, "site-missing", "site-unregistered"],
    ],
    [
      "a provisioning call restored to the seed",
      {
        "bounded-contexts/identity/support/runtime-support/seed.ts":
          "async function reconcileRepresentativeConsent() { return authorizeConsentForProvisioning(a, b); }",
      },
      [drift, "site-unregistered"],
    ],
    [
      "a call without a stable owner",
      { [files.other]: "function outer() { (() => authorizeConsentForActor(context))(); }" },
      ["owner-ambiguous", drift],
    ],
    [
      "an owning import from another module",
      edit(files.terms, "../domain/consent-recording-authorization", "../domain/alternate"),
      ["import-invalid", drift],
    ],
    [
      "an owning import from a package",
      edit(files.terms, "../domain/consent-recording-authorization", "consent-recording-authorization"),
      ["import-invalid", drift],
    ],
    [
      "an owning import with a written extension",
      edit(files.terms, "consent-recording-authorization", "consent-recording-authorization.ts"),
      ["import-invalid", drift],
    ],
    [
      "an owning import renamed on the way in",
      edit(files.terms, "{ authorizeConsentForActor }", "{ permit as authorizeConsentForActor }"),
      ["import-invalid", drift],
    ],
    [
      "an owning import under a second name",
      edit(
        files.terms,
        "{ authorizeConsentForActor }",
        "{ authorizeConsentForActor, authorizeConsentForActor as permit }",
      ),
      ["import-invalid", "import-missing", drift],
    ],
    ["a type-only owning import", edit(files.terms, "import {", "import type {"), ["import-invalid", drift]],
    [
      "a type-only owning import specifier",
      edit(files.terms, "{ authorizeConsentForActor }", "{ type authorizeConsentForActor }"),
      ["import-invalid", drift],
    ],
    [
      "an owning import that is gone",
      edit(files.owners, surface[files.owners].split("\n")[0], ""),
      ["import-missing", drift],
    ],
    [
      "an owning import written twice",
      { [files.owners]: `${surface[files.owners].split("\n")[0]}\n${surface[files.owners]}` },
      ["import-missing", drift],
    ],
    [
      "an import in a file that owns no call",
      { [files.other]: `import { authorizeConsentForActor } from "${canonicalSpecifier}";` },
      ["import-invalid", drift],
    ],
    ["an alias", { [files.other]: "const permit = authorizeConsentForActor;" }, ["reference-unclassified"]],
    [
      "a constructor passed as a value",
      { [files.other]: "wrap(authorizeConsentForActor);" },
      ["reference-unclassified"],
    ],
    [
      "a re-export",
      { [files.other]: `export { authorizeConsentForActor } from "${canonicalSpecifier}";` },
      ["reference-unclassified"],
    ],
    [
      "a wrapper",
      { [files.other]: "const permit = (...args) => authorizeConsentForActor(...args);" },
      [drift, "site-unregistered"],
    ],
    [
      "a namespace import and a key taken through it",
      { [files.other]: `import * as consent from "${canonicalSpecifier}";\nconsent[key](context);` },
      ["noncanonical-module-access", "noncanonical-module-access"],
    ],
    [
      "a declaration that is not exported",
      edit(files.declaration, "export function authorizeConsentForActor", "function authorizeConsentForActor"),
      ["declaration-invalid"],
    ],
    [
      "a declaration written twice",
      edit(files.declaration, "return context; }", "return context; }\nexport function authorizeConsentForActor() {}"),
      ["declaration-missing", drift],
    ],
    [
      "a declaration that is gone",
      { [files.declaration]: surface[files.declaration].split("\n").slice(1).join("\n") },
      ["declaration-missing", drift],
    ],
    [
      "a declaration in another file",
      { [files.other]: "export function authorizeConsentForActor() {}" },
      ["declaration-invalid", drift],
    ],
  ])("%s", (_name, changes, expected) => {
    expect(codes(analyze(changes))).toEqual(expected);
  });

  // Where a file kind has syntax of its own, the call sits inside it, so parsing
  // the file as another kind is noticed as well as not reading it. The pairs are
  // written out here: taken from the guard's table, a wrong kind there would pick
  // the probe that matches it.
  const assertionProbe = "function seventhProbe() { return <Result>authorizeConsentForActor(context); }";
  const jsxProbe = "function seventhProbe() { return <p>{authorizeConsentForActor(context)}</p>; }";
  const probeByExtension = {
    ".ts": assertionProbe,
    ".d.ts": assertionProbe,
    ".tsx": jsxProbe,
    ".mts": assertionProbe,
    ".d.mts": assertionProbe,
    ".cts": assertionProbe,
    ".d.cts": assertionProbe,
    ".js": unregisteredCall,
    ".jsx": jsxProbe,
    ".mjs": unregisteredCall,
    ".cjs": unregisteredCall,
  };

  it("has a probe for every extension it reads", () => {
    const scanned = consentAuthorizationExtensionDispositions.filter((entry) => entry.scanned);
    expect(Object.keys(probeByExtension).sort()).toEqual(scanned.map(({ extension }) => extension).sort());
  });

  it.each(Object.entries(probeByExtension))("an unregistered call in a %s file", (extension, probe) => {
    const result = analyze({ [`arbitrary/module${extension}`]: probe });
    expect(codes(result)).toEqual(["partition-drift", "site-unregistered"]);
    expect(result.partition.consumptions[0].owner).toBe("seventhProbe");
  });

  it("says where an unregistered call is and what changed in the partition", () => {
    const { violations, drift: delta } = analyze({ [files.other]: `\n\n${unregisteredCall}` });
    expect(violations[0].message).toBe(
      `${files.other}:3 has unregistered authorizeConsentForActor consumption in seventhProbe ordinal 1`,
    );
    expect(delta).toEqual({
      added: [{ file: files.other, owner: "seventhProbe", constructor: "authorizeConsentForActor", ordinal: 1 }],
      removed: [],
      addedImports: [],
      removedImports: [],
      previousCounts: { actor: 3, "self-registration": 1, provisioning: 0 },
      currentCounts: { actor: 4, "self-registration": 1, provisioning: 0 },
      previousTotal: 4,
      currentTotal: 5,
      previousImportTotal: 4,
      currentImportTotal: 4,
      previousDigest: registry.partitionDigest,
      currentDigest: expect.stringMatching(/^[0-9a-f]{64}$/),
    });
  });

  it("names the expected and the observed import when an owning import is redirected", () => {
    const { drift: delta } = analyze(
      edit(files.terms, "../domain/consent-recording-authorization", "../domain/alternate"),
    );
    const expected = expectedConsentAuthorizationImportIdentity(
      registry.sites.find(({ file }) => file === files.terms),
    );
    expect(expected.source).toBe("../domain/consent-recording-authorization");
    expect(delta).toMatchObject({
      added: [],
      removed: [],
      addedImports: [{ ...expected, source: "../domain/alternate" }],
      removedImports: [expected],
    });
  });
});

describe("the owner of a call", () => {
  const call = "authorizeConsentForActor(context)";
  it.each([
    ["the module", call, ["<module>"]],
    ["a function", `function outer() { ${call}; }`, ["outer"]],
    ["a named function expression", `const other = function inner() { ${call}; };`, ["inner"]],
    ["an arrow function held by a constant", `const direct = () => ${call};`, ["direct"]],
    ["the nearest named function", `function outer() { ${call}; function inner() { ${call}; } }`, ["outer", "inner"]],
    [
      "nested constants",
      `function outer() { const worker = () => { const local = () => ${call}; }; }`,
      ["outer > worker > local"],
    ],
    [
      "class members",
      `class Box { constructor() { ${call}; } run() { ${call}; } get value() { return ${call}; } set value(next) { ${call}; } static make() { ${call}; } }`,
      ["Box.constructor", "Box.run()", "Box.get value", "Box.set value", "Box.static.make()"],
    ],
    ["a class held by a constant", `const Box = class { run() { ${call}; } };`, ["Box.run()"]],
    ["a nameless class", `register(class { run() { ${call}; } });`, [null]],
    [
      "a class member with a computed name",
      `class Box { [name]() { ${call}; } ["run"]() { ${call}; } }`,
      [null, "Box.run()"],
    ],
    [
      "object members",
      `const box = { inner: { run: () => ${call}, act() { ${call}; }, get value() { return ${call}; }, set value(next) { ${call}; } } };`,
      ["box.inner.run", "box.inner.act()", "box.inner.get value", "box.inner.set value"],
    ],
    ["an object member inside a function", `function outer() { const box = { run: () => ${call} }; }`, ["box.run"]],
    ["an object member with a computed name", `const box = { [name]: () => ${call} };`, [null]],
    ["an object member under a computed name", `const box = { [name]: { run: () => ${call} } };`, [null]],
    ["a prototype member", `const box = { __proto__: () => ${call} };`, [null]],
    [
      "a member of an object that is not held by a constant",
      `function outer() { return { run: () => ${call} }; }`,
      [null],
    ],
    ["a member of an object passed to a call", `function outer() { send({ run: () => ${call} }); }`, ["outer"]],
    ["a method of an object passed to a call", `function outer() { send({ run() { ${call}; } }); }`, [null]],
    [
      "a member of an object passed to a constructor",
      `function outer() { return new Sender({ nested: { run: () => ${call} } }); }`,
      ["outer"],
    ],
    [
      "the anonymous send callback the seed once used",
      `function buildReconcilers() { const consentReconciler = async () => { await reconcile({ send: () => plan(${call}) }); }; }`,
      ["buildReconcilers > consentReconciler"],
    ],
    ["a callback", `function outer() { run(() => ${call}); }`, ["outer"]],
    ["an immediately invoked function", `function outer() { (() => ${call})(); }`, [null]],
    ["a returned function", `function outer() { return () => ${call}; }`, [null]],
    ...["get", "post", "put", "patch", "delete"].map((method) => [
      `a ${method} route`,
      `function routes(app) { app.${method}("/x", () => ${call}); }`,
      [`routes > ${method.toUpperCase()} /x`],
    ]),
    ["a route at module level", `app.post("/x", function () { ${call}; });`, ["<module> > POST /x"]],
    ["a route in an ambiguous function", `(() => { app.post("/x", () => ${call}); })();`, [null]],
    ["a call that is no route", `function outer() { app.use("/x", () => ${call}); }`, ["outer"]],
    ["a route whose path is not written out", `function outer() { app.post(route, () => ${call}); }`, ["outer"]],
    ["a shorthand default", `function outer() { ({ worker = () => ${call} } = source); }`, [null]],
    ["a parameter default", `function outer(worker = () => ${call}) {}`, [null]],
    ["a destructuring default", `function outer() { const { worker = () => ${call} } = source; }`, [null]],
    ["a destructured constant", `const { worker } = () => ${call};`, [null]],
    ["a class field", `class Box { worker = () => ${call}; }`, [null]],
    ["an assignment", `function outer() { worker = () => ${call}; }`, [null]],
    ["a default export", `export default () => ${call};`, [null]],
  ])("%s", (_name, source, expected) => {
    expect(owners(source)).toEqual(expected);
  });
});

describe("a reference", () => {
  it.each([
    ["plain text", 'log("authorizeConsentForActor", `authorizeConsentForActor`); // authorizeConsentForActor', []],
    ["an escaped identifier", String.raw`\u0061uthorizeConsentForActor(context);`, ["consumption Actor"]],
    ["an escaped key", String.raw`a["\x61uthorizeConsentForActor"](context);`, ["unexpected Actor"]],
    ["an escaped name that is not a constructor", String.raw`a["\x61uthorizeConsentForNobody"](context);`, []],
    ["a member of any object", "a.authorizeConsentForActor(context);", ["unexpected Actor"]],
    [
      "a string import name",
      'import { "authorizeConsentForActor" as permit } from "./authority";',
      ["unexpected Actor"],
    ],
    [
      "a string export name",
      'export { "authorizeConsentForActor" as permit } from "./authority";',
      ["unexpected Actor"],
    ],
    ["a string parameter key", 'function f({ "authorizeConsentForActor": permit }) {}', ["unexpected Actor"]],
    ["a computed string key", 'const { ["authorizeConsentForActor"]: permit } = a;', ["unexpected Actor"]],
    ["a computed template key", "const { [`authorizeConsentForActor`]: permit } = a;", ["unexpected Actor"]],
    ["an object literal key", 'const a = { ["authorizeConsentForActor"]: permit };', []],
    ["a destructuring default", 'const { a = "authorizeConsentForActor" } = b;', []],
    ["a run-time destructuring key", "const { [key()]: permit } = a;", ["admitted-unknown key"]],
    ["an unrelated constant key", 'const key = "other"; a[key](context); const { [key]: permit } = a;', []],
    ["a key that is only partly constant", 'a["authorizeConsentFor" + who](context);', ["admitted-unknown key"]],
    ["a key whose start is not constant", 'a[who + "ForActor"](context);', ["admitted-unknown key"]],
    [
      "a template key that is only partly constant",
      "a[`authorizeConsentFor${who}`](context);",
      ["admitted-unknown key"],
    ],
    ["another operator", 'a["authorizeConsentFor" - "Actor"](context);', ["admitted-unknown key"]],
    [
      "a call, a condition and a member as key",
      "a[f()](x); a[b ? c : d](x); a[b.c](x);",
      Array(3).fill("admitted-unknown key"),
    ],
  ])("%s", (_name, source, expected) => {
    expect(scan(source)).toEqual(expected);
  });
});

describe("a constant key", () => {
  const actor = 'const key = "authorizeConsentForActor";';
  const use = "a[key](context);";
  const found = "unexpected Actor";
  const unknown = "admitted-unknown key";
  it.each([
    ["in the same scope", `${actor} ${use}`, [found]],
    ["declared after its use", `${use} ${actor}`, [found]],
    ["in sibling functions", `function f() { ${actor} ${use} } function g() { const key = "other"; ${use} }`, [found]],
    ["hidden by a nearer constant", `${actor} function f() { const key = "other"; ${use} }`, []],
    ["nearer than another constant", `const key = "other"; function f() { ${actor} ${use} }`, [found]],
    ["from the enclosing function", `function f() { ${actor} return () => { ${use} }; }`, [found]],
    [
      "through an alias, in the scope of the alias",
      `const target = "authorizeConsentForActor"; const key = target; function f() { const target = "other"; ${use} }`,
      [found],
    ],
    [
      "through an alias that repeats a name",
      `${actor} const alias = key; function f() { const key = alias; ${use} }`,
      [found],
    ],
    ["used twice in one key", 'const s = ""; a[s + "authorizeConsentForActor" + s](context);', [found]],
    ["defined by itself", `const key = key; ${use}`, [unknown]],
    ["declared twice", `${actor} const key = "other"; ${use}`, [unknown]],
    ["hidden by a variable", `${actor} function f() { let key = "other"; ${use} }`, [unknown]],
    ["hidden by a hoisted variable", `${actor} function f() { { var key = "other"; } ${use} }`, [unknown]],
    ["beside a hoisted variable", `${actor} { var key = "other"; } ${use}`, [unknown]],
    ["hidden by a parameter", `${actor} const f = (key) => ${use}`, [unknown]],
    ["hidden by a destructured name", `${actor} function f() { const { key } = source; ${use} }`, [unknown]],
    ["hidden by a function", `${actor} function f() { function key() {} ${use} }`, [unknown]],
    ["hidden by a class", `${actor} function f() { class key {} ${use} }`, [unknown]],
    ["hidden by an enum", `${actor} function f() { enum key {} ${use} }`, [unknown]],
    ["beside a default import", `import key from "./other"; ${actor} ${use}`, [unknown]],
    ["beside a namespace import", `import * as key from "./other"; ${actor} ${use}`, [unknown]],
    ["beside a named import", `import { key } from "./other"; ${actor} ${use}`, [unknown]],
    ["out of scope after a block", `{ ${actor} } ${use}`, [unknown]],
    ["out of scope after a namespace", `namespace N { ${actor} } ${use}`, [unknown]],
    ["out of scope after a switch", `switch (x) { case 1: ${actor} } ${use}`, [unknown]],
    ["out of scope after a function", `function f() { ${actor} } ${use}`, [unknown]],
    ["hidden inside a for loop only", `${actor} for (let key = 0; ; ) ${use} ${use}`, [unknown, found].toSorted()],
    ["hidden inside a for-of loop only", `${actor} for (const key of keys) ${use} ${use}`, [unknown, found].toSorted()],
    ["hidden inside a for-in loop only", `${actor} for (const key in keys) ${use} ${use}`, [unknown, found].toSorted()],
    ["hidden inside a catch clause only", `${actor} try {} catch (key) { ${use} } ${use}`, [unknown, found].toSorted()],
  ])("%s", (_name, source, expected) => {
    expect(scan(source).toSorted()).toEqual(expected);
  });
});

describe("the declaration module", () => {
  const module = JSON.stringify(canonicalSpecifier);
  const via = (form) => `noncanonical-module-access ${form}`;
  it.each([
    ["a namespace import", `import * as consent from ${module};`, [via("namespace-import")]],
    ["a default import", `import consent from ${module};`, [via("default-import")]],
    ["both at once", `import consent, * as all from ${module};`, [via("default-import"), via("namespace-import")]],
    ["a whole re-export", `export * from ${module};`, [via("namespace-re-export")]],
    ["a named whole re-export", `export * as consent from ${module};`, [via("namespace-re-export")]],
    ["an import assignment", `import consent = require(${module});`, [via("import-equals")]],
    ["a dynamic import", `import(${module});`, [via("dynamic-import")]],
    ["a dynamic import with options", `import(${module}, { with: {} });`, [via("dynamic-import")]],
    ["a require", `require(${module});`, [via("require")]],
    ["a require with options", `require(${module}, { paths: [] });`, [via("require")]],
    ["a constant specifier declared later", `require(target); const target = ${module};`, [via("require")]],
    ["a written extension", `require(${JSON.stringify(`${canonicalSpecifier}.ts`)});`, [via("require")]],
    ["a longer written extension", `require(${JSON.stringify(`${canonicalSpecifier}.d.mts`)});`, [via("require")]],
    ["another module beside it", `require(${JSON.stringify(`${canonicalSpecifier}-other`)});`, []],
    ["the same path without a relative start", `require("${files.declaration}");`, []],
    [
      "another module through every form",
      'import * as all from "./other"; import one from "./other"; export * from "./other"; import two = require("./other"); import("./other"); require("./other"); all[key]; sink(all);',
      ["admitted-unknown key"],
    ],
    ["another loader", `load(${module}); loader.require(${module}); require();`, []],
    [
      "a specifier only known at run time",
      "require(request.specifier); import(request.specifier, {});",
      ["admitted-unknown require", "admitted-unknown dynamic-import"],
    ],
    [
      "a substituted template specifier",
      'const target = "other"; import(`./${target}`);',
      ["admitted-unknown dynamic-import"],
    ],
    ["a constant that is not a string", "const target = load(); require(target);", ["admitted-unknown require"]],
    [
      "named imports of anything else",
      `import { ConsentAuthorization } from ${module}; export { ConsentAuthorization } from ${module}; import ${module};`,
      [],
    ],
  ])("%s", (_name, source, expected) => {
    expect(scan(source)).toEqual(expected);
  });

  it.each([
    ["an ordinary member", "consent.other(context);", []],
    ["a constructor member", "consent.authorizeConsentForActor(context);", ["unexpected Actor"]],
    ["a constructor key", 'consent["authorizeConsentForActor"](context);', ["unexpected Actor"]],
    [
      "a constant constructor key",
      'const key = "authorizeConsentForActor"; consent[key](context);',
      ["unexpected Actor"],
    ],
    ["an ordinary key", 'consent["other"](context);', []],
    ["a run-time key", "consent[key](context);", [via("dynamic-key"), "admitted-unknown key"]],
    ["the binding passed on", "sink(consent);", [via("escaping-binding")]],
    ["the binding used as a key", "a[consent](context);", [via("escaping-binding"), "admitted-unknown key"]],
    ["the same name elsewhere", "a.consent(context); sink({ consent: 1 }); let x: Types.consent;", []],
  ])("through a binding: %s", (_name, use, expected) => {
    for (const [form, binding] of [
      ["namespace-import", `import * as consent from ${module};`],
      ["default-import", `import consent from ${module};`],
      ["import-equals", `import consent = require(${module});`],
    ]) {
      const [first, ...rest] = scan(`${binding} ${use}`).toSorted(
        (left, right) => Number(right === via(form)) - Number(left === via(form)),
      );
      expect(first).toBe(via(form));
      expect(rest).toEqual(expected);
    }
  });
});

describe("the census coverage matrix", () => {
  const readFixture = (row) => readFileSync(path.join(repoRoot, row.fixture), "utf8");

  it.each(coverage.rows)("$rowId is observed as committed", (row) => {
    const observed = observeConsentAuthorizationCoverageRow(row, readFixture(row), ownerContexts);
    expect(observed.census).toBe(row.census);
    expect(observed.observedArms).toEqual(row.arm === undefined ? [] : [row.arm]);
    expect(observed.matchedReferences).toBe(row.census === "classified" ? 1 : 0);
  });

  it.each(coverage.rows)("$rowId cannot be deleted together with its fixture", (row) => {
    const failure = guardFailure(() =>
      analyze(
        {},
        {
          censusCoverage: { ...coverage, rows: coverage.rows.filter((other) => other !== row) },
          censusFixtureFiles: censusFixtureFiles.filter((file) => file !== row.fixture),
        },
      ),
    );
    expect(failure).toMatchObject({ code: "coverage-partition-partial", clause: "coverage.arm-partition" });
  });

  const [first] = coverage.rows;
  const specifier = coverage.rows.find(({ axis, census }) => axis === "specifier" && census === "classified");
  const silent = coverage.rows.find(({ census }) => census === "silent");
  const witness = coverage.rows.find(({ rowId }) => rowId === coverage.residualArms.specifier.witnessRow);
  const withRow = (row, change) => ({
    ...coverage,
    rows: coverage.rows.map((other) => (other === row ? { ...row, ...change } : other)),
  });

  it.each([
    [
      "an arm the guard cannot reach",
      withRow(first, { arm: "key:gone" }),
      [{ axis: "key", unwitnessed: [first.arm], underived: ["key:gone"] }],
    ],
    [
      "a specifier arm the guard cannot reach",
      withRow(specifier, { arm: "specifier:gone" }),
      [{ axis: "specifier", unwitnessed: [specifier.arm], underived: ["specifier:gone"] }],
    ],
    [
      "a missing outcome",
      { ...coverage, rows: coverage.rows.filter((row) => row !== silent) },
      [{ axis: "census-outcome", unwitnessed: ["silent"], underived: [] }],
    ],
    [
      "two rows with one identity",
      { ...coverage, rows: [...coverage.rows, { ...first, rowId: "copy" }] },
      [{ axis: "row-identity", unwitnessed: [], underived: [first.arm] }],
    ],
    [
      "a row that hides behind the open arm",
      { ...coverage, rows: [...coverage.rows, { ...first, rowId: "copy", arm: "key:runtime-unknown" }] },
      [{ axis: "key-residual-arm", unwitnessed: [], underived: ["copy"] }],
    ],
    [
      "another declared open arm",
      { ...coverage, residualArms: { ...coverage.residualArms, key: { arm: "key:other" } } },
      [{ axis: "key-residual-arm", unwitnessed: ["key:runtime-unknown"], underived: [] }],
    ],
    [
      "a missing witness of the open arm",
      { ...coverage, rows: coverage.rows.filter((row) => row !== witness) },
      [
        { axis: "specifier-residual-arm", unwitnessed: [witness.rowId], underived: [] },
        { axis: "census-outcome", unwitnessed: ["admitted-unknown"], underived: [] },
      ],
    ],
  ])("fails on %s", (_name, changed, differences) => {
    expect(guardFailure(() => assertConsentAuthorizationCensusArmPartition(changed, coverageArms))).toEqual({
      code: "coverage-partition-partial",
      clause: "coverage.arm-partition",
      differences,
    });
  });

  it("accepts two rows for one arm when their expression kinds differ", () => {
    const changed = {
      ...coverage,
      rows: [...coverage.rows, { ...first, rowId: "copy", expressionKind: "ThisKeyword" }],
    };
    expect(assertConsentAuthorizationCensusArmPartition(changed, coverageArms).key).toContain(first.arm);
  });

  it("fails without a derived open arm for each axis", () => {
    for (const residual of [undefined, { specifier: "x" }, { key: "x" }]) {
      expect(
        guardFailure(() => assertConsentAuthorizationCensusArmPartition(coverage, { ...coverageArms, residual })),
      ).toMatchObject({ clause: "coverage.arm-partition", differences: [{ axis: "residual-arm" }] });
    }
  });

  it("fails when its expression kinds and the guard's own branches differ", () => {
    const branch = "  if (ts.isIdentifier(node)) {\n    const bound = bindings.get(node.text);";
    const source = guardSource.replaceAll("\r\n", "\n");
    expect(source.split(branch)).toHaveLength(2);
    const narrowed = deriveConsentAuthorizationCoverageAxes({
      analyzerSource: source.replace(branch, branch.replace("ts.isIdentifier(node)", "node === null")),
    });
    expect(coverageAxes.key.filter((kind) => !narrowed.key.includes(kind))).toEqual(["Identifier"]);
    expect(guardFailure(() => assertConsentAuthorizationCoveragePartition(coverage, narrowed))).toEqual({
      code: "coverage-partition-partial",
      clause: "coverage.partition",
      differences: [{ axis: "key", unrowed: [], unbranched: ["Identifier"] }],
    });
    const widened = { ...coverageAxes, specifier: [...coverageAxes.specifier, "ConditionalExpression"] };
    expect(guardFailure(() => analyze({}, { coverageAxes: widened }))).toMatchObject({
      clause: "coverage.partition",
      differences: [{ axis: "specifier", unrowed: ["ConditionalExpression"], unbranched: [] }],
    });
  });

  it.each([
    ["resolveConsentAuthorizationConstantKey", "coverage.axis-authority"],
    ["collectCanonicalModuleBinding", "coverage.axis-authority"],
    ["valueTransparentExpressionKinds = new Set(", "coverage.axis-authority"],
    ["consentAuthorizationKeyCoverageIdentities = ", "coverage.arm-authority"],
    ["consentAuthorizationKeyRuntimeUnknownArm = ", "coverage.arm-authority"],
    ["noncanonicalAccess(", "coverage.arm-authority"],
    ["consentAuthorizationAcquisitionArms = ", "coverage.arm-authority"],
    ["consentAuthorizationSpecifierShapeDispositions = ", "coverage.arm-authority"],
    ["consentAuthorizationSpecifierRuntimeUnknownArm = ", "coverage.arm-authority"],
  ])("fails when %s can no longer be read out of the guard", (name, clause) => {
    expect(guardSource).toContain(name);
    const analyzerSource = guardSource.replaceAll(name, `renamed_${name}`);
    const derive = () => {
      deriveConsentAuthorizationCoverageAxes({ analyzerSource });
      deriveConsentAuthorizationCensusArms({ analyzerSource });
    };
    expect(guardFailure(derive).clause).toBe(clause);
  });

  it.each([
    ["another version", { ...coverage, version: 2 }, "coverage version must equal 1"],
    [
      "another authority for the key axis",
      { ...coverage, axisAuthorities: { ...coverage.axisAuthorities, key: "other" } },
      "coverage axis authorities must name this analyzer's own branch owners",
    ],
    [
      "another authority for the specifier axis",
      { ...coverage, axisAuthorities: { ...coverage.axisAuthorities, specifier: "other" } },
      "coverage axis authorities must name this analyzer's own branch owners",
    ],
    ["an unknown member", { ...coverage, note: "x" }, '<root>: unknown member "note"'],
    ["a repeated row", { ...coverage, rows: [first, first] }, "rows[1]: duplicate coverage row identifier"],
    ["a repeated fixture", { ...coverage, rows: [first, first] }, "rows[1]: duplicate coverage fixture"],
    [
      "another fixture",
      withRow(first, { fixture: silent.fixture }),
      "rows[0]: fixture must be the census fixture named for the row",
    ],
    [
      "a shallow planted path",
      withRow(first, { plantedAt: `arbitrary/${first.rowId}.ts` }),
      "rows[0]: plantedAt must be a two-directory path whose basename names the row",
    ],
    [
      "a planted path for another row",
      withRow(first, { plantedAt: "arbitrary/place/other.ts" }),
      "rows[0]: plantedAt must be a two-directory path whose basename names the row",
    ],
    [
      "a planted path that names the guard",
      withRow(first, { plantedAt: `arbitrary/consent/${first.rowId}.ts` }),
      "rows[0]: plantedAt directories must carry no guard vocabulary",
    ],
    [
      "an unknown syntax kind",
      withRow(first, { expressionKind: "Nothing" }),
      "rows[0]: expressionKind must name a compiler syntax kind",
    ],
    [
      "an unknown outcome",
      withRow(first, { census: "other" }),
      "rows[0]: census must be one recorded observable outcome",
    ],
    [
      "a disposition that disagrees with the outcome",
      withRow(first, { disposition: "silent-by-design" }),
      "rows[0]: disposition and recorded census outcome disagree",
    ],
    [
      "an open shape that is dropped",
      withRow(first, { disposition: "declared-open", census: "silent" }),
      "rows[0]: a declared-open shape must be admitted as an unknown rather than dropped in silence",
    ],
    [
      "an open shape without its issue",
      withRow(first, { disposition: "declared-open", census: "admitted-unknown" }),
      "rows[0]: a declared-open row must name its owning issue",
    ],
    [
      "a closed shape with an issue",
      withRow(first, { owner: "#6493" }),
      "rows[0]: only a declared-open row carries an owning issue",
    ],
    [
      "a row without its arm",
      withRow(first, { arm: undefined }),
      "rows[0]: exactly a non-silent row names the analyzer census arm that decides it",
    ],
    [
      "a silent row with an arm",
      withRow(silent, { arm: first.arm }),
      `rows[${coverage.rows.indexOf(silent)}]: exactly a non-silent row names the analyzer census arm that decides it`,
    ],
    [
      "a row without its fixture",
      {
        ...coverage,
        rows: [...coverage.rows, { ...first, rowId: "copy", fixture: first.fixture.replace(first.rowId, "copy") }],
      },
      "copy: coverage row names a census fixture the index does not carry",
    ],
    [
      "a fixture without its row",
      { ...coverage, rows: coverage.rows.slice(1) },
      `${first.fixture}: census fixture has no committed coverage row`,
    ],
  ])("rejects %s", (_name, changed, message) => {
    const violations = collectConsentAuthorizationCoverageViolations(changed, coverageSchema, { censusFixtureFiles });
    expect(violations).toContain(message);
  });

  it("is checked by the whole guard", () => {
    expect(codes(analyze({}, { censusCoverage: { ...coverage, version: 2 } }))).toEqual(["coverage-invalid"]);
    expect(codes(analyze({}, { censusFixtureFiles: censusFixtureFiles.slice(1) }))).toEqual(["coverage-invalid"]);
  });
});

describe("the site registry", () => {
  const withSite = (change) => ({
    ...registry,
    sites: [{ ...registry.sites[0], ...change }, ...registry.sites.slice(1)],
  });
  const partition = "registry partition must be exactly 3 actor / 1 self-registration / 0 provisioning";
  const provisioning = { constructor: "authorizeConsentForProvisioning", classification: "provisioning" };
  const badPath = "sites[0]: file must be a normalized repository-relative path";
  const permanent = "sites[0]: provisioning reason must name the #6120 permanent exemption";

  it.each([
    ["another version", { ...registry, version: 2 }, ["registry version must equal 1"]],
    [
      "fewer sites",
      { ...registry, sites: registry.sites.slice(1) },
      ["registry must contain exactly four sites", partition],
    ],
    ["a path outside the repository", withSite({ file: "a/../../x.ts" }), [badPath]],
    ["a path with an empty segment", withSite({ file: "a//x.ts" }), [badPath]],
    ["a path with a dot segment", withSite({ file: "a/./x.ts" }), [badPath]],
    [
      "another classification",
      withSite({ classification: "self-registration" }),
      ["sites[0]: constructor and classification disagree", partition],
    ],
    [
      "a blank reason",
      withSite({ reason: " " }),
      ["<root>/sites[0]/reason: expected a non-empty string", "sites[0]: reason must be non-empty"],
    ],
    ["a provisioning site", withSite({ ...provisioning, reason: "Seeds a member." }), [permanent, partition]],
    [
      "a provisioning site with half a reason",
      withSite({ ...provisioning, reason: "Permanent." }),
      [permanent, partition],
    ],
    [
      "a provisioning site with the permanent reason",
      withSite({ ...provisioning, reason: "Permanent #6120 exemption." }),
      [partition],
    ],
    [
      "the permanent reason the other way round",
      withSite({ ...provisioning, reason: "#6120 is permanent." }),
      [partition],
    ],
    [
      "a repeated site",
      withSite(registry.sites[1]),
      [
        "sites[1]: duplicate semantic site identity",
        "site ordinals must be contiguous within each semantic owner and constructor",
      ],
    ],
    [
      "an ordinal without its predecessor",
      withSite({ ordinal: 2 }),
      ["site ordinals must be contiguous within each semantic owner and constructor"],
    ],
    ["two ordinals in any order", withSite({ ...registry.sites[1], ordinal: 2 }), []],
  ])("%s", (_name, changed, expected) => {
    expect(collectConsentAuthorizationRegistryViolations(changed, registrySchema)).toEqual(expected);
  });

  it.each([
    ["a backslash", "a\\b.ts"],
    ["an absolute path", "/a/b.ts"],
    ["no path", 1],
  ])("rejects a file with %s", (_name, file) => {
    expect(collectConsentAuthorizationRegistryViolations(withSite({ file }), registrySchema)).toContain(badPath);
  });

  it("rejects unknown members at every level", () => {
    const { sites } = registry;
    expect(collectConsentAuthorizationRegistryViolations({ ...registry, sites, note: "x" }, registrySchema)).toEqual([
      '<root>: unknown member "note"',
    ]);
    expect(collectConsentAuthorizationRegistryViolations(withSite({ line: 3 }), registrySchema)).toEqual([
      '<root>/sites[0]: unknown member "line"',
    ]);
  });

  it("is checked by the whole guard, digest included", () => {
    expect(codes(analyze({}, { registry: { ...registry, version: 2 } }))).toEqual(["registry-invalid"]);
    expect(codes(analyze({}, { registry: { ...registry, partitionDigest: "0".repeat(64) } }))).toEqual([
      "partition-drift",
    ]);
  });

  it("has a digest that covers every part of the partition and no line number", () => {
    const observed = analyze().partition;
    const digest = (list, change) =>
      digestConsentAuthorizationPartition({
        ...observed,
        [list]: observed[list].map((entry, index) => (index === 0 ? { ...entry, ...change } : entry)),
      });
    expect(digestConsentAuthorizationPartition(observed)).toBe(registry.partitionDigest);
    expect(digest("consumptions", { line: 999, position: 999 })).toBe(registry.partitionDigest);
    for (const [list, fields] of [
      ["declarations", ["file", "constructor"]],
      ["imports", ["file", "constructor", "source", "localName", "importedName"]],
      ["consumptions", ["file", "owner", "constructor", "ordinal", "classification"]],
    ]) {
      for (const field of fields)
        expect(digest(list, { [field]: "changed" }), field).not.toBe(registry.partitionDigest);
    }
    expect(digest("imports", { aliased: true })).not.toBe(registry.partitionDigest);
    expect(digest("imports", { typeOnly: true })).not.toBe(registry.partitionDigest);
  });

  it("expects each owning file to import the declaration module by its relative path", () => {
    const expected = (file) =>
      expectedConsentAuthorizationImportIdentity({ file, constructor: "authorizeConsentForActor" });
    expect(expected(`${consentFeature}/domain/other.ts`).source).toBe("./consent-recording-authorization");
    expect(expected(files.registration)).toEqual({
      file: files.registration,
      constructor: "authorizeConsentForActor",
      source: "./features/consents/domain/consent-recording-authorization",
      localName: "authorizeConsentForActor",
      importedName: "authorizeConsentForActor",
      aliased: false,
      typeOnly: false,
    });
  });
});

describe("the guard's own tables", () => {
  it("covers every file extension the compiler knows", () => {
    const known = Object.values(ts.Extension);
    expect(assertConsentAuthorizationExtensionDisposition()).toBe(consentAuthorizationExtensionDispositions);
    expect(
      consentAuthorizationExtensionDispositions.filter(({ scanned }) => !scanned).map(({ extension }) => extension),
    ).toEqual([".json", ".tsbuildinfo"]);
    expect(guardFailure(() => assertConsentAuthorizationExtensionDisposition([...known, ".new"]))).toMatchObject({
      code: "extension-disposition-partial",
      undispositioned: [".new"],
      unenumerated: [],
    });
    expect(guardFailure(() => assertConsentAuthorizationExtensionDisposition(known.slice(1)))).toMatchObject({
      undispositioned: [],
      unenumerated: [known[0]],
    });
    expect(consentAuthorizationExtensionDisposition("a/x.d.mts").extension).toBe(".d.mts");
    expect(consentAuthorizationExtensionDisposition("a/x.md")).toBeNull();
    expect(guardFailure(() => scan(unregisteredCall, "a/x.json")).clause).toBe("parsing.script-kind");
    expect(guardFailure(() => scan(unregisteredCall, "a/x.md")).clause).toBe("parsing.script-kind");
  });

  it.each([
    ["a/x.test.ts", true],
    ["a/tests/x.ts", true],
    ["a\\tests\\x.ts", true],
    ["a/e2e/x.ts", true],
    ["scripts/check-structure/fixtures/x.ts", true],
    ["a/scripts/check-structure/fixtures/x.ts", false],
    ["a/x.test.data/x.ts", false],
    ["a/latests/x.ts", false],
  ])("treats %s as a test: %s", (file, expected) => {
    expect(isConsentAuthorizationTestSource(file)).toBe(expected);
  });

  it("names distinct, foldable specifier shapes", () => {
    const [shape, ...others] = consentAuthorizationSpecifierShapeDispositions;
    expect(assertConsentAuthorizationSpecifierShapeDispositions()).toHaveLength(4);
    for (const change of [{ syntaxKind: "Nothing" }, { shape: others[0].shape }, { folded: false }]) {
      expect(
        guardFailure(() => assertConsentAuthorizationSpecifierShapeDispositions([{ ...shape, ...change }, ...others]))
          .clause,
      ).toBe("coverage.specifier-shape-disposition");
    }
  });

  it("names one coverage identity for each distinct key position", () => {
    const [entry, ...others] = consentAuthorizationKeyCoverageIdentities;
    const { syntaxRole, expressionKind, constantKeyOutcome } = others[0];
    expect(assertConsentAuthorizationKeyCoverageIdentities()).toHaveLength(5);
    const runtime = [{ ...entry, constantKeyOutcome: "runtime" }, ...others];
    expect(assertConsentAuthorizationKeyCoverageIdentities(runtime)).toBe(runtime);
    for (const [problem, change] of [
      ["unresolvedKinds", { expressionKind: "Nothing" }],
      ["unnamedRoles", { syntaxRole: "other" }],
      ["unnamedOutcomes", { constantKeyOutcome: "other" }],
      ["duplicatedIdentities", { identity: others[0].identity }],
      ["duplicatedTriples", { syntaxRole, expressionKind, constantKeyOutcome }],
      ["residualCollisions", { identity: "key:runtime-unknown" }],
    ]) {
      const failure = guardFailure(() =>
        assertConsentAuthorizationKeyCoverageIdentities([{ ...entry, ...change }, ...others]),
      );
      expect(failure.clause).toBe("coverage.key-coverage-identity");
      expect(Object.keys(failure).filter((key) => Array.isArray(failure[key]) && failure[key].length > 0)).toEqual([
        problem,
      ]);
    }
    expect(guardFailure(() => assertConsentAuthorizationKeyCoverageIdentities([])).clause).toBe(
      "coverage.key-coverage-identity",
    );
  });

  it("counts a key under its own arm without changing what the key is", () => {
    const arms = (source) => scanConsentAuthorizationSource(files.other, source, ownerContexts).map(({ arm }) => arm);
    const hidden = 'const k = "a"; function f() { const k = "authorizeConsent"; ';
    expect(arms(`${hidden} a[k + "ForActor"](x); }`)).toEqual(["constant-key:BinaryExpression"]);
    expect(arms("a[k](x);")).toEqual(["key:runtime-unknown"]);
    expect(arms("let k = 1; function f() { let k = 2; a[k](x); }")).toEqual(["key:runtime-unknown"]);
    expect(arms("const k = load(); a[k](x);")).toEqual(["key:runtime-unknown"]);
    expect(arms("const { [k()]: x } = a;")).toEqual(["key:runtime-unknown"]);
    expect(arms('const k = "authorizeConsent"; const { [k + "ForActor"]: x } = a;')).toEqual([
      "constant-key:BinaryExpression",
    ]);
    expect(arms("const k = load(); const { [k]: x } = a;")).toEqual([
      "key:binding-element:lexical-constant:identifier",
    ]);
  });
});

describe("the compiler's owner contexts", () => {
  const changed = (change) => {
    const artifact = structuredClone(ownerContexts);
    change(artifact);
    return analyze({}, { deriveOwnerContexts: () => artifact });
  };

  it("must match the committed artifact in meaning", () => {
    const { violations } = changed((artifact) => artifact.runtimeKinds.pop());
    expect(violations).toHaveLength(1);
    expect(violations[0].code).toMatch(/^derivation-artifact-/);
    expect(violations[0].clause).toBe("derivation.owner-context-authority");
  });

  it("may differ in where the compiler was installed from", () => {
    const { violations, ownerContexts: report } = changed((artifact) => {
      artifact.resolution.lockfileKeys[0].occurrences += 1;
    });
    expect(violations).toEqual([]);
    expect(report.ok).toBe(true);
  });
});

describe("the candidate commit", () => {
  const failsWith = (options) => guardFailure(() => analyze({}, { provenanceOutcome: undefined, ...options }));

  it("comes from resolved provenance only", () => {
    const named = () => {
      throw new GuardCandidateProvenanceError("guard-provenance-invalid", "event-payload", "no payload");
    };
    expect(failsWith({ deriveProvenance: named })).toEqual({
      code: "provenance-unresolved",
      clause: "event-payload",
      provenanceCode: "guard-provenance-invalid",
    });
    const unexpected = () => {
      throw new Error("boom");
    };
    expect(failsWith({ deriveProvenance: unexpected })).toEqual({
      code: "provenance-unresolved",
      clause: "unexpected-failure",
      provenanceCode: "guard-provenance-unavailable",
    });
    const resolved = analyze(
      {},
      { provenanceOutcome: undefined, deriveProvenance: () => provenanceAt(candidateHead).provenance },
    );
    expect(resolved.violations).toEqual([]);
    expect(resolved.candidateHead).toBe(candidateHead);
  });

  it.each([null, undefined, 1, "HEAD", "C".repeat(40), "c".repeat(39), `${candidateHead}0`])(
    "must be a full commit id, not %s",
    (sha) => {
      expect(failsWith({ provenanceOutcome: provenanceAt(sha) })).toMatchObject({
        code: "candidate-head-invalid",
        clause: "candidate-head-role",
      });
      expect(
        guardFailure(() => enumerateConsentAuthorizationCorpus({ candidateHead: sha, execGit: gitOver(surface) })),
      ).toMatchObject({
        code: "candidate-head-invalid",
        clause: "candidate-head-argument",
      });
    },
  );

  it("is never replaced by HEAD when Git does not have it", () => {
    for (const answer of [
      () => ({ status: 128 }),
      () => {
        throw Object.assign(new Error("missing"), { status: 128 });
      },
      () => {
        throw new Error("no git");
      },
    ]) {
      const calls = [];
      const execGit = (args) => {
        calls.push(args.join(" "));
        return answer();
      };
      expect(failsWith({ provenanceOutcome: provenanceAt(candidateHead), execGit })).toEqual({
        code: "candidate-head-unresolved",
        clause: "candidate-head-object",
        candidateHead,
      });
      expect(calls).toEqual([`cat-file -e ${candidateHead}^{commit}`]);
    }
  });

  it.each([
    [
      "cannot be listed",
      "ls-tree -r",
      () => {
        throw new Error("broken");
      },
      "candidate-head-tree",
    ],
    ["lists nothing at all", "ls-tree -r", () => null, "candidate-head-tree"],
    ["has files that cannot be read", "cat-file --batch", () => undefined, "candidate-head-blob-batch"],
    ["has a missing file", "cat-file --batch", () => `${"0".repeat(40)} missing\n`, "candidate-head-blob-batch"],
    [
      "has a file that is not a blob",
      "cat-file --batch",
      () => `${"0".repeat(40)} tree 0\n\n`,
      "candidate-head-blob-batch",
    ],
    ["is cut short", "cat-file --batch", () => `${"0".repeat(40)} blob 0\n\n`, "candidate-head-blob-batch"],
  ])("fails the guard when it %s", (_name, command, answer, clause) => {
    const git = gitOver(surface);
    const execGit = (args, options) => (args.join(" ").startsWith(command) ? answer() : git(args, options));
    expect(failsWith({ provenanceOutcome: provenanceAt(candidateHead), execGit })).toMatchObject({
      code: "corpus-unavailable",
      clause,
    });
  });

  it("is never compared with a commit id written in the guard", () => {
    expect(frozenProvenanceExpectations).toEqual([]);
    const { provenance } = provenanceAt(candidateHead);
    const frozen = (sha) => collectFrozenProvenanceViolations(provenance, [{ role: "landingCandidate", sha }]);
    expect(frozen(candidateHead)).toEqual([]);
    expect(frozen("d".repeat(40)).map(({ code }) => code)).toEqual([
      "consent-authorization-provenance-frozen-mismatch",
    ]);
  });
});

describe("a Git checkout", () => {
  function checkout() {
    const root = mkdtempSync(path.join(tmpdir(), "consent-guard-"));
    onTestFinished(() => rmSync(root, { recursive: true, force: true }));
    const git = (...args) =>
      execFileSync(
        "git",
        [
          "-c",
          "user.name=guard",
          "-c",
          "user.email=guard@chase-sets.test",
          "-c",
          "commit.gpgsign=false",
          "-c",
          "core.autocrlf=false",
          ...args,
        ],
        {
          cwd: root,
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
        },
      ).trim();
    const write = (changes) => {
      for (const [file, source] of Object.entries(changes)) {
        mkdirSync(path.join(root, path.dirname(file)), { recursive: true });
        writeFileSync(path.join(root, file), source);
      }
    };
    const commit = (changes) => {
      write(changes);
      git("add", "-A");
      git("commit", "-q", "--no-verify", "-m", "change");
      return git("rev-parse", "HEAD");
    };
    const run = (env = {}, payload = {}) =>
      analyze(
        {},
        {
          repoRoot: root,
          registry,
          schema: registrySchema,
          execGit: undefined,
          provenanceOutcome: undefined,
          deriveProvenance: () =>
            deriveGuardCandidateProvenance({
              env,
              execGit: (args) => execFileSync("git", args, { cwd: root, stdio: ["ignore", "pipe", "pipe"] }),
              readEventPayload: () => payload,
            }),
        },
      );
    git("init", "-q", "--initial-branch=main");
    return { git, write, commit, run };
  }

  it("is read from the commit plus new files that are not ignored", () => {
    const { git, write, commit, run } = checkout();
    const head = commit({ ...surface, ".gitignore": "ignored/\n" });
    git("update-ref", "refs/remotes/origin/main", head);
    write({ "ignored/module.ts": unregisteredCall, [files.owners]: "// an edit nobody committed", "notes.md": "text" });
    const clean = run();
    expect(clean.violations).toEqual([]);
    expect(clean.candidateHead).toBe(head);
    expect(clean.corpus.files).toEqual(Object.keys(surface).toSorted());
    expect(clean.surface).toEqual({ scanned: 5, total: 5 });

    write({ "fresh/module.ts": unregisteredCall, "fresh/module.test.ts": unregisteredCall });
    const added = run();
    expect(codes(added)).toEqual(["partition-drift", "site-unregistered"]);
    expect(added.corpus.files).toEqual([...Object.keys(surface), "fresh/module.ts"].toSorted());
    expect(added.surface).toEqual({ scanned: 6, total: 7 });
  });

  it("is judged by the reviewed head in a pull request and by the merged result in the queue", () => {
    const { git, write, commit, run } = checkout();
    const base = commit(surface);
    git("checkout", "-q", "-b", "candidate");
    const head = commit({ "docs/note.md": "The reviewed head changes nothing the guard reads." });
    git("checkout", "-q", "main");
    const advanced = commit({ [files.other]: unregisteredCall });
    git("update-ref", "refs/remotes/origin/main", advanced);
    git("merge", "-q", "--no-ff", "--no-edit", "candidate");
    write({ "fresh/module.ts": unregisteredCall });

    const pullRequest = run(
      { GITHUB_EVENT_NAME: "pull_request" },
      { pull_request: { head: { sha: head }, base: { sha: base } } },
    );
    expect(pullRequest.violations).toEqual([]);
    expect(pullRequest.candidateHead).toBe(head);
    expect(pullRequest.provenance.roles.analyzedTree.sha).toBe(git("rev-parse", "HEAD"));

    git("checkout", "-q", "--detach", advanced);
    const queued = run({ GITHUB_EVENT_NAME: "merge_group" }, { merge_group: { head_sha: advanced, base_sha: base } });
    expect(queued.candidateHead).toBe(advanced);
    expect(queued.corpus.files).toEqual([...Object.keys(surface), files.other].toSorted());
    expect(codes(queued)).toEqual(["partition-drift", "site-unregistered"]);
  });
});
