import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import ts from "@chase-sets/typescript-compiler-api";
import { listContextManifests, repoRoot } from "../lib/repo.mjs";
import { syncWorkspaceMetadata } from "../sync-workspace-metadata.mjs";
import {
  findTestSupportImportViolations,
  hasValidTestSupportDeclaration,
  isAllowedDeployableBoundedContextImport,
  isAllowedPublicExportName,
  walk,
} from "./run.mjs";
import { runImportBoundaryValidation } from "./phases.mjs";
import { workspaceScriptNames } from "../run-workspaces.mjs";

const channelsRoot = path.join(repoRoot, "bounded-contexts/channels");
const manifestPath = path.join(channelsRoot, "context.json");
const packagePath = path.join(channelsRoot, "package.json");
const tempRoots = [];

// The structure check already compares context.json with the directories, package exports, registries and
// projections. Only rules that are narrower for Channels than for every other context belong here.
const allowedContextDependencies = ["@chase-sets/marketplace", "@chase-sets/inventory", "@chase-sets/auth"];
const allowedSeedRequirements = ["inventory"];
const narrowerSlices = [
  {
    slice: "connector-client",
    allowed: /^(?:(?:domain|tests)\/|integrations\/(?:raw-export|connector)-indexeddb\.ts$)/,
    rule: "connector-client runs in the seller's browser: domain, tests and its two IndexedDB stores only, so no other code that reaches TCGplayer can live here",
  },
  {
    slice: "publication-port",
    allowed: /^(?:api|domain|tests)\//,
    rule: "publication-port is the provider-neutral contract: api, domain and tests only",
  },
  {
    slice: "manual-sync",
    allowed: /^(?:api|domain|read-model|tests|ui)\//,
    rule: "manual-sync works on files the seller moves by hand: no provider integration",
  },
];

function readJson(filePath) {
  return JSON.parse(readFileSync(filePath, "utf8"));
}

function databaseTestArguments(scripts) {
  return workspaceScriptNames({ packageJson: { scripts } }, "test:db*").flatMap((name) => scripts[name].split(/\s+/));
}

function writeJson(filePath, value) {
  mkdirSync(path.dirname(filePath), { recursive: true });
  writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

function writeSource(root, relativePath, content) {
  const target = path.join(root, relativePath);
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, content, "utf8");
}

function createTempRepo(prefix) {
  const root = mkdtempSync(path.join(tmpdir(), prefix));
  tempRoots.push(root);
  return root;
}

function listFiles(root, directory = root) {
  return readdirSync(directory, { withFileTypes: true })
    .flatMap((entry) => {
      const absolute = path.join(directory, entry.name);
      return entry.isDirectory() ? listFiles(root, absolute) : [path.relative(root, absolute).replaceAll("\\", "/")];
    })
    .sort();
}

function findChannelsRuleViolations(manifest, relativeFiles) {
  const manifestFile = "bounded-contexts/channels/context.json";
  const violations = [];
  for (const dependency of manifest.allowedContextDependencies) {
    if (!allowedContextDependencies.includes(dependency)) {
      violations.push(`${manifestFile}: Channels must not depend on ${dependency}`);
    }
  }
  for (const requirement of manifest.seedRequirements) {
    if (!allowedSeedRequirements.includes(requirement)) {
      violations.push(`${manifestFile}: Channels must not need ${requirement} seeded`);
    }
  }
  for (const { slice, allowed, rule } of narrowerSlices) {
    const prefix = `features/${slice}/`;
    for (const file of relativeFiles) {
      if (file.startsWith(prefix) && !allowed.test(file.slice(prefix.length))) {
        violations.push(`bounded-contexts/channels/${file}: ${rule}`);
      }
    }
  }
  const sellerRoutes = manifest.deployableContributions
    .filter(({ deployable }) => deployable === "marketplace-web")
    .flatMap(({ routes }) => routes);
  for (const { routeId, routePath, delivery, authorization } of sellerRoutes) {
    // Connecting eBay and downloading an upload file act on the account; pages only show it.
    const acts = delivery === "web-resource-only" || routePath.startsWith("account/channels/ebay");
    const accepted = acts ? ["channels.manage"] : ["channels.view", "channels.manage"];
    const permissions = authorization?.requiredPermissions ?? [];
    if (authorization?.kind !== "authenticated" || !permissions.some((entry) => accepted.includes(entry))) {
      violations.push(`${manifestFile}: route ${routeId} must require sign-in and ${accepted.join(" or ")}`);
    }
  }
  return violations;
}

afterEach(() => {
  for (const root of tempRoots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("channels-context-foundation", () => {
  it("partitions every channels DB file exactly once and excludes the same union from unit runs", () => {
    const scripts = readJson(packagePath).scripts;
    const partitions = workspaceScriptNames({ packageJson: { scripts } }, "test:db*");
    expect(partitions).toEqual(["test:db:1", "test:db:2"]);
    expect(scripts["test:db"]).toBe(partitions.map((name) => `pnpm run ${name}`).join(" && "));
    const dbFiles = databaseTestArguments(scripts).filter((argument) => argument.endsWith(".db.test.ts"));
    expect(dbFiles).toHaveLength(new Set(dbFiles).size);
    expect([...dbFiles].sort()).toEqual(listFiles(channelsRoot).filter((file) => file.endsWith(".db.test.ts")));
    const unitExclusions = [...scripts["test:unit"].matchAll(/--exclude\s+(\S+)/g)].map((match) => match[1]);
    expect(unitExclusions.sort()).toEqual([...dbFiles].sort());
  });

  it("keeps the Channels dependency, slice and permission rules", () => {
    const files = listFiles(channelsRoot);
    expect(findChannelsRuleViolations(readJson(manifestPath), files)).toEqual([]);
    // A renamed slice must take its narrower rule along.
    const unmatched = narrowerSlices.filter(
      ({ slice }) => !files.some((file) => file.startsWith(`features/${slice}/`)),
    );
    expect(unmatched.map(({ slice }) => `bounded-contexts/channels/features/${slice} has no files`)).toEqual([]);
  });

  const syntheticManifest = () => ({
    allowedContextDependencies: [...allowedContextDependencies],
    seedRequirements: [...allowedSeedRequirements],
    deployableContributions: [
      {
        deployable: "marketplace-web",
        routes: [
          ["page", "account/channels", "server-only", "channels.view"],
          ["download", "account/channels/:connectionId/file", "web-resource-only", "channels.manage"],
          ["ebay", "account/channels/ebay", "server-only", "channels.manage"],
        ].map(([routeId, routePath, delivery, permission]) => ({
          routeId,
          routePath,
          delivery,
          authorization: { kind: "authenticated", requiredPermissions: [permission] },
        })),
      },
    ],
  });
  const authorizeRoute = (index, authorization) => (manifest) => {
    manifest.deployableContributions[0].routes[index].authorization = authorization;
  };
  const viewers = { kind: "authenticated", requiredPermissions: ["channels.view"] };

  it("accepts a manifest and files that keep the rules", () => {
    expect(
      findChannelsRuleViolations(syntheticManifest(), [
        "features/connector-client/integrations/connector-indexeddb.ts",
        "features/connector-client/integrations/raw-export-indexeddb.ts",
        "features/publication-port/domain/contracts.ts",
        "features/manual-sync/tests/fixture.ts",
      ]),
    ).toEqual([]);
  });

  it.each([
    "connector-client/integrations/operation-indexeddb.ts",
    "connector-client/integrations/connector-indexeddb.ts.backup",
    "connector-client/integrations/connector-indexeddb.ts/extra.ts",
    "connector-client/integrations/prefix-connector-indexeddb.ts",
    "connector-client/integrations/nested/raw-export-indexeddb.ts",
    "connector-client/integrations/order-authority-probe/worker.js",
    "connector-client/integrations/order-detection-pagination-probe/worker.js",
    "connector-client/api/fetch.ts",
    "connector-client/ui/popup.ts",
    "connector-client/loose.ts",
    "publication-port/integrations/provider.ts",
    "publication-port/read-model/schema.ts",
    "manual-sync/integrations/provider.ts",
    "manual-sync/support/fixture.ts",
    "manual-sync/tests-sibling/fixture.ts",
    "manual-sync/tests.ts",
  ])("rejects features/%s and names it", (file) => {
    expect(findChannelsRuleViolations(syntheticManifest(), [`features/${file}`])).toEqual([
      expect.stringContaining(`bounded-contexts/channels/features/${file}: `),
    ]);
  });

  it.each([
    [
      "a new context dependency",
      (manifest) => manifest.allowedContextDependencies.push("@chase-sets/identity"),
      "Channels must not depend on @chase-sets/identity",
    ],
    [
      "a new seed requirement",
      (manifest) => manifest.seedRequirements.push("identity"),
      "Channels must not need identity seeded",
    ],
    [
      "a page anyone can open",
      authorizeRoute(0, { kind: "public" }),
      "route page must require sign-in and channels.view or channels.manage",
    ],
    [
      "a page without a Channels permission",
      authorizeRoute(0, { kind: "authenticated", requiredPermissions: [] }),
      "route page must require sign-in and channels.view or channels.manage",
    ],
    [
      "a download open to viewers",
      authorizeRoute(1, viewers),
      "route download must require sign-in and channels.manage",
    ],
    [
      "an eBay connection open to viewers",
      authorizeRoute(2, viewers),
      "route ebay must require sign-in and channels.manage",
    ],
  ])("rejects %s", (_label, change, message) => {
    const manifest = syntheticManifest();
    change(manifest);
    expect(findChannelsRuleViolations(manifest, [])).toEqual([`bounded-contexts/channels/context.json: ${message}`]);
  });
});

describe("channels-client-deployable-import-fence", () => {
  it("admits the exact client surface throughout the extension deployable", () => {
    expect(
      isAllowedDeployableBoundedContextImport(
        "deployables/tcgplayer-connector-extension/arbitrary/nested/composition-root.ts",
        "@chase-sets/channels/client",
      ),
    ).toBe(true);
  });

  it("kills an arbitrary-path sibling importer instead of relying on filename vocabulary", () => {
    expect(
      isAllowedDeployableBoundedContextImport(
        "deployables/synthetic-neutral-sibling/arbitrary/nested/connector-looking-file.ts",
        "@chase-sets/channels/client",
      ),
    ).toBe(false);
  });
});

describe("deployable-browser-test-support-import-fence", () => {
  const specifier = "@chase-sets/neutral-package/seed-support/neutral";
  const eligible = [
    "deployables/corten-pilot/e2e/admin/access-api-keys.spec.ts",
    "deployables/corten-pilot/e2e/arbitrary/nested/neutral.multi.spec.ts",
    "deployables/corten-pilot/e2e/critical-flows.spec.ts",
    "deployables/corten-pilot/e2e/public/privacy-policy.spec.ts",
  ];
  const ineligible = [
    // marketplace-web's and admin-web's browser specs left with those deployables.
    "deployables/admin-web/e2e/neutral.spec.ts",
    "deployables/admin-web/e2e/arbitrary/nested/neutral.multi.spec.ts",
    "deployables/marketplace/e2e/manual-sync-recovery.spec.ts",
    "deployables/marketplace/e2e/neutral.spec.ts",
    "deployables/admin-web/app/neutral.ts",
    "deployables/marketplace/server/neutral.ts",
    "deployables/platform-api/src/neutral.ts",
    "deployables/platform-worker/src/neutral.ts",
    "deployables/admin-web/e2e/support/neutral.ts",
    "deployables/marketplace/e2e/neutral.test.ts",
    "deployables/corten-pilot/marketplace/src/neutral.spec.ts",
    "deployables/corten-pilot/e2e/support/neutral.ts",
    "deployables/corten-pilot/e2e/neutral.spec.tsx",
    "deployables/corten-pilot/e2e/neutral.spec.js",
    "deployables/admin-web/arbitrary/neutral.spec.ts",
    "deployables/public-web/e2e/privacy-policy.spec.ts",
    "deployables/tcgplayer-connector-extension/e2e/chromium-authority.spec.ts",
    "deployables/synthetic-neutral-sibling/e2e/neutral.spec.ts",
    "deployables/corten-pilot/e2e//neutral.spec.ts",
    "deployables/corten-pilot/e2e/./neutral.spec.ts",
    "deployables/corten-pilot/e2e/../neutral.spec.ts",
    "/deployables/corten-pilot/e2e/neutral.spec.ts",
    "prefix/deployables/corten-pilot/e2e/neutral.spec.ts",
    "C:/deployables/corten-pilot/e2e/neutral.spec.ts",
  ];

  function declaredTarget() {
    const rootAbs = createTempRepo("browser-seed-support-");
    writeSource(rootAbs, "support/alternate-support/neutral.ts", "export const neutral = true;\n");
    return {
      rootAbs,
      packageName: "@chase-sets/neutral-package",
      manifest: {
        contextName: "neutral-context",
        packageName: "@chase-sets/neutral-package",
        publicExports: ["./seed-support/*"],
      },
      packageJson: {
        name: "@chase-sets/neutral-package",
        exports: { "./seed-support/*": "./support/alternate-support/*.ts" },
      },
    };
  }

  it.each(eligible)("admits declared support from %s with either path separator", (file) => {
    const target = declaredTarget();
    expect(isAllowedDeployableBoundedContextImport(file, specifier, target)).toBe(true);
    expect(isAllowedDeployableBoundedContextImport(file.replaceAll("/", "\\"), specifier, target)).toBe(true);
  });

  it.each(ineligible)("rejects declared support from %s with either path separator", (file) => {
    const target = declaredTarget();
    expect(isAllowedDeployableBoundedContextImport(file, specifier, target)).toBe(false);
    expect(isAllowedDeployableBoundedContextImport(file.replaceAll("/", "\\"), specifier, target)).toBe(false);
  });

  it.each([
    [
      "package export absent",
      (target) => {
        target.packageJson.exports = {};
      },
    ],
    [
      "manifest declaration absent",
      (target) => {
        target.manifest.publicExports = [];
      },
    ],
    [
      "another context's metadata",
      (target) => {
        target.packageName = target.manifest.packageName = target.packageJson.name = "@chase-sets/sibling";
      },
    ],
    [
      "package name disagrees",
      (target) => {
        target.packageJson.name = "@chase-sets/sibling";
      },
    ],
    [
      "manifest name disagrees",
      (target) => {
        target.manifest.packageName = "@chase-sets/sibling";
      },
    ],
    [
      "non-string export",
      (target) => {
        target.packageJson.exports["./seed-support/*"] = { default: "./support/alternate-support/*.ts" };
      },
    ],
    [
      "mapped target missing",
      (target) => {
        target.packageJson.exports["./seed-support/*"] = "./support/seed-support/*.ts";
      },
    ],
    [
      "mapped target traversal",
      (target) => {
        target.packageJson.exports["./seed-support/*"] = "./support/../support/alternate-support/*.ts";
      },
    ],
    [
      "target root absent",
      (target) => {
        delete target.rootAbs;
      },
    ],
  ])("rejects %s while keeping the other inputs valid", (_label, change) => {
    const target = declaredTarget();
    expect(isAllowedDeployableBoundedContextImport(eligible[0], specifier, target)).toBe(true);
    change(target);
    expect(isAllowedDeployableBoundedContextImport(eligible[0], specifier, target)).toBe(false);
  });

  it("rejects absent target metadata", () => {
    expect(isAllowedDeployableBoundedContextImport(eligible[0], specifier)).toBe(false);
  });

  it.each([
    "seed-support",
    "seed-support/",
    "seed-support/.",
    "seed-support/..",
    "seed-support/../neutral",
    "seed-support/./neutral",
    "seed-support//neutral",
    "seed-support/nested/../neutral",
    "seed-support/neutral/",
    "seed-support/missing",
    "seed-support/..\\neutral",
    "test-support/neutral",
    "support/alternate-support/neutral",
  ])("rejects the invalid package subpath %s", (subpath) => {
    expect(
      isAllowedDeployableBoundedContextImport(eligible[0], `@chase-sets/neutral-package/${subpath}`, declaredTarget()),
    ).toBe(false);
  });

  it("rejects a context-name lookalike and a relative deep import", () => {
    const target = declaredTarget();
    expect(
      isAllowedDeployableBoundedContextImport(eligible[0], "@chase-sets/neutral-context/seed-support/neutral", target),
    ).toBe(false);
    expect(
      isAllowedDeployableBoundedContextImport(
        eligible[0],
        "../../../bounded-contexts/neutral-context/support/alternate-support/neutral",
        target,
      ),
    ).toBe(false);
  });

  it.each([
    ["deployables/admin-web/app/neutral.ts", false, true],
    ["deployables/platform-api/src/neutral.ts", true, false],
    ["deployables/admin-web/tests/neutral.test.ts", true, true],
    // These two moved out of admin-web's e2e tree, so they take the Corten pilot's deployable fence, which, unlike a
    // web host's, admits the root entrypoint. Both import only "@chase-sets/catalog/server".
    ["deployables/corten-pilot/e2e/admin/catalog-staging-provider-sync.uat.spec.ts", true, true],
    ["deployables/corten-pilot/e2e/admin/support/representative-catalog-evidence.ts", true, true],
  ])("retains public-entrypoint results for %s", (file, rootAllowed, webSurfacesAllowed) => {
    expect(isAllowedDeployableBoundedContextImport(file, "@chase-sets/catalog")).toBe(rootAllowed);
    expect(isAllowedDeployableBoundedContextImport(file, "@chase-sets/catalog/server")).toBe(true);
    for (const surface of ["context", "host-config", "web", "routes/neutral"]) {
      expect(isAllowedDeployableBoundedContextImport(file, `@chase-sets/catalog/${surface}`)).toBe(webSurfacesAllowed);
    }
    expect(isAllowedDeployableBoundedContextImport(file, "@chase-sets/catalog/private/neutral")).toBe(false);
  });
});

describe("declared-api-db-test-support", () => {
  const specifier = "@chase-sets/neutral-package/test-support";
  const witness = "deployables/platform-api/__tests__/connector-mount-gate-isolation.db.test.ts";
  const nested = "deployables/platform-api/__tests__/neutral/nested/neutral.db.test.ts";
  const seedHarnessEntry = "deployables/marketplace-seed-testing/index.ts";
  const seedHarnessTest = "deployables/marketplace-seed-testing/tests/neutral/nested/neutral.test.ts";
  const mapping = "./features/neutral-slice/tests/neutral.ts";

  function declaredTarget() {
    const root = createTempRepo("api-db-support-");
    const rootAbs = path.join(root, "bounded-contexts/neutral-context");
    writeSource(rootAbs, mapping, "export const neutral = true;\n");
    return {
      rootAbs,
      packageName: "@chase-sets/neutral-package",
      manifest: {
        contextName: "neutral-context",
        packageName: "@chase-sets/neutral-package",
        publicExports: ["./test-support"],
      },
      packageJson: { name: "@chase-sets/neutral-package", exports: { "./test-support": mapping } },
    };
  }

  function check(file, target, imported = specifier) {
    return isAllowedDeployableBoundedContextImport(file, imported, target);
  }

  it("admits only the exact vocabulary entry and the actual declared Channels witness", () => {
    expect(isAllowedPublicExportName("./test-support")).toBe(true);
    expect(isAllowedPublicExportName("./test-support/*")).toBe(false);
    expect(isAllowedPublicExportName("./test-support/extra")).toBe(false);
    const target = {
      rootAbs: channelsRoot,
      packageName: "@chase-sets/channels",
      manifest: readJson(manifestPath),
      packageJson: readJson(packagePath),
    };
    expect(check(witness, target, "@chase-sets/channels/test-support")).toBe(true);
    expect(
      findTestSupportImportViolations(witness, readFileSync(path.join(repoRoot, witness), "utf8"), [target]),
    ).toEqual([]);
  });

  it.each([
    `import "${specifier}";`,
    `void import("${specifier}");`,
    `export * from "${specifier}";`,
    `const fixture = require("${specifier}");`,
  ])("discovers denied side effects, dynamic imports and re-exports: %s", (content) => {
    expect(
      findTestSupportImportViolations("bounded-contexts/channels/server.ts", content, [declaredTarget()]),
    ).toHaveLength(1);
  });

  async function discover(file, target, imported = specifier) {
    const root = createTempRepo("api-db-consumer-");
    writeSource(
      root,
      file,
      `import { neutral } from ${JSON.stringify(imported)};\nexport { neutral } from ${JSON.stringify(imported)};\n`,
    );
    const found = [];
    const violations = [];
    await runImportBoundaryValidation({
      roots: [root],
      walk,
      onDirectory() {},
      onFile(filePath) {
        const relative = path.relative(root, filePath).replaceAll("\\", "/");
        found.push(relative);
        violations.push(
          ...findTestSupportImportViolations(relative, readFileSync(filePath, "utf8"), [target].values()),
        );
      },
    });
    expect(found).toEqual([file]);
    return violations;
  }

  it.each([witness, nested, seedHarnessEntry, seedHarnessTest])(
    "admits %s by declaration, not context directory name",
    async (file) => {
      const target = declaredTarget();
      expect(hasValidTestSupportDeclaration(target)).toBe(true);
      expect(check(file, target)).toBe(true);
      expect(check(file.replaceAll("/", "\\"), target)).toBe(true);
      expect(await discover(file, target)).toEqual([]);
    },
  );

  const deniedConsumers = [
    "deployables/platform-api/src/neutral.ts",
    "deployables/platform-api/server.ts",
    "deployables/platform-api/__tests__/neutral.test.ts",
    "deployables/platform-api/__tests__/neutral.db.spec.ts",
    "deployables/platform-api/__tests__/neutral.db.test.tsx",
    "deployables/platform-api/__tests__/neutral.db.test.js",
    "deployables/platform-api/__tests__/neutral.ts",
    "deployables/platform-api/neutral.db.test.ts",
    "deployables/marketplace-seed-testing/neutral.ts",
    "deployables/marketplace-seed-testing/src/neutral.ts",
    "deployables/marketplace-seed-testing/tests/neutral.ts",
    "deployables/marketplace-seed-testing/tests/neutral.spec.ts",
    "deployables/marketplace-seed-testing/tests/neutral.test.tsx",
    "deployables/marketplace-seed-testing/index.test.ts",
    "deployables/marketplace-seed-testing-sibling/index.ts",
    ...[
      "platform-worker",
      "admin-web",
      "marketplace",
      "public-web",
      "tcgplayer-operator-extension",
      "tcgplayer-connector-extension",
    ].map((name) => `deployables/${name}/__tests__/neutral.db.test.ts`),
    "bounded-contexts/neutral-context/features/neutral-slice/tests/neutral.db.test.ts",
    "bounded-contexts/other/features/neutral/tests/neutral.db.test.ts",
    "bounded-contexts/other/support/seed-support/neutral.ts",
    "bounded-contexts/other/seed.ts",
    "infrastructure/platform-runtime/tests/neutral.test.ts",
    "contracts/neutral/tests/neutral.test.ts",
    "packages/neutral/tests/neutral.test.ts",
    "scripts/neutral.test.mjs",
    "bounded-contexts/channels/server.ts",
  ];
  it.each(deniedConsumers)("refuses %s through predicate and real discovery", async (file) => {
    const target = declaredTarget();
    expect(check(witness, target)).toBe(true);
    expect(check(file, target)).toBe(false);
    expect(check(file.replaceAll("/", "\\"), target)).toBe(false);
    expect(await discover(file, target)).toHaveLength(2);
  });

  it.each([
    "deployables/platform-api/__tests__//neutral.db.test.ts",
    "deployables/platform-api/__tests__/./neutral.db.test.ts",
    "deployables/platform-api/__tests__/../neutral.db.test.ts",
    "/deployables/platform-api/__tests__/neutral.db.test.ts",
    "prefix/deployables/platform-api/__tests__/neutral.db.test.ts",
    "C:/deployables/platform-api/__tests__/neutral.db.test.ts",
    "deployables/platform-api/__tests__/C:/neutral.db.test.ts",
    "deployables/marketplace-seed-testing/tests/../index.ts",
    "deployables/marketplace-seed-testing/tests/./neutral.test.ts",
    "prefix/deployables/marketplace-seed-testing/index.ts",
    `${witness}/`,
    `${witness}?query`,
    `${witness}#fragment`,
    "",
  ])("rejects unnormalized importer %s without collapsing it", (file) => {
    const target = declaredTarget();
    expect(check(file, target)).toBe(false);
    expect(check(file.replaceAll("/", "\\"), target)).toBe(false);
    expect(findTestSupportImportViolations(file, `import "${specifier}";`, [target])).toHaveLength(1);
  });

  const declarationMutations = [
    [
      "package declaration absent",
      (t) => {
        delete t.packageJson.exports["./test-support"];
      },
    ],
    [
      "context declaration absent",
      (t) => {
        t.manifest.publicExports = [];
      },
    ],
    [
      "package identity mismatch",
      (t) => {
        t.packageJson.name = "@chase-sets/other";
      },
    ],
    [
      "context identity mismatch",
      (t) => {
        t.manifest.packageName = "@chase-sets/other";
      },
    ],
    [
      "root absent",
      (t) => {
        delete t.rootAbs;
      },
    ],
    [
      "root missing",
      (t) => {
        t.rootAbs += "-missing";
      },
    ],
    [
      "conditional export",
      (t) => {
        t.packageJson.exports["./test-support"] = { default: mapping };
      },
    ],
    [
      "non-string export",
      (t) => {
        t.packageJson.exports["./test-support"] = [mapping];
      },
    ],
    ...[
      "./features/neutral-slice/tests/*.ts",
      "./features/neutral-slice/tests/missing.ts",
      "./features/neutral-slice/tests",
      "./features/neutral-slice/api/neutral.ts",
      "./features/neutral-slice/tests//neutral.ts",
      "./features/neutral-slice/tests/./neutral.ts",
      "./features/neutral-slice/tests/../tests/neutral.ts",
      "./features/neutral-slice/tests/..\\tests/neutral.ts",
      "/features/neutral-slice/tests/neutral.ts",
      "C:/features/neutral-slice/tests/neutral.ts",
      "./features/neutral-slice/tests/neutral.ts?query",
      "./features/neutral-slice/tests/neutral.ts#fragment",
      "features/neutral-slice/tests/neutral.ts",
      "./../features/neutral-slice/tests/neutral.ts",
    ].map((value) => [
      value,
      (t) => {
        t.packageJson.exports["./test-support"] = value;
      },
    ]),
  ];
  it.each(declarationMutations)("refuses %s with all other inputs fixed", async (_label, mutate) => {
    const target = declaredTarget();
    writeSource(target.rootAbs, "features/neutral-slice/api/neutral.ts", "export const neutral = true;");
    expect(check(witness, target)).toBe(true);
    mutate(target);
    expect(hasValidTestSupportDeclaration(target)).toBe(false);
    expect(check(witness, target)).toBe(false);
    expect(await discover(witness, target)).toHaveLength(2);
  });

  it("refuses absent metadata and a different actual target package", async () => {
    expect(check(witness, undefined)).toBe(false);
    const target = declaredTarget();
    const wrong = "@chase-sets/neutral-context/test-support";
    expect(check(witness, target, wrong)).toBe(false);
    target.packageName = target.packageJson.name = target.manifest.packageName = "@chase-sets/other";
    expect(check(witness, target)).toBe(false);
    expect(await discover(witness, target, "@chase-sets/other/test-support/extra")).toHaveLength(2);
  });

  it("rejects an existing directory and symlink escaping its owner tests tree", async () => {
    const target = declaredTarget();
    const outside = createTempRepo("outside-fixture-");
    writeSource(outside, "neutral.ts", "export const neutral = true;");
    const link = path.join(target.rootAbs, "features/neutral-slice/tests/link");
    symlinkSync(outside, link, process.platform === "win32" ? "junction" : "dir");
    target.packageJson.exports["./test-support"] = "./features/neutral-slice/tests/link/neutral.ts";
    expect(check(witness, target)).toBe(false);
    expect(await discover(witness, target)).toHaveLength(2);
    mkdirSync(path.join(target.rootAbs, "features/neutral-slice/tests/directory.ts"));
    target.packageJson.exports["./test-support"] = "./features/neutral-slice/tests/directory.ts";
    expect(check(witness, target)).toBe(false);
    expect(await discover(witness, target)).toHaveLength(2);
  });

  it.each(["/extra", "/../server", "/./neutral", "//neutral", "/", "?query", "#fragment", "\\extra"])(
    "rejects malformed specifier suffix %s",
    async (suffix) => {
      const target = declaredTarget();
      expect(check(witness, target, `${specifier}${suffix}`)).toBe(false);
      expect(await discover(witness, target, `${specifier}${suffix}`)).toHaveLength(2);
    },
  );

  it("retains seed-support refusal and relative deep-import refusal for API DB witnesses", () => {
    const target = declaredTarget();
    target.manifest.publicExports.push("./seed-support/*");
    target.packageJson.exports["./seed-support/*"] = "./features/neutral-slice/tests/*.ts";
    expect(check(witness, target, "@chase-sets/neutral-package/seed-support/neutral")).toBe(false);
    expect(
      check(witness, target, "../../../bounded-contexts/neutral-context/features/neutral-slice/tests/neutral"),
    ).toBe(false);
    const source = readFileSync(path.join(repoRoot, "scripts/check-structure/run.mjs"), "utf8");
    expect(source).toContain("addViolation(file, `deployables must use package imports (${specifier})`)");
  });
});

describe.each([
  [
    "browser seed",
    "./seed-support/*",
    "./support/seed-support/*.ts",
    "seed-support/neutral",
    "support/seed-support/neutral.ts",
    ["deployables/corten-pilot/e2e/neutral.spec.ts", "deployables/marketplace/e2e/nested/neutral.probe.spec.ts"],
  ],
  [
    "API DB",
    "./test-support",
    "./features/neutral/tests/neutral.ts",
    "test-support",
    "features/neutral/tests/neutral.ts",
    [
      "deployables/platform-api/__tests__/neutral.db.test.ts",
      "deployables/platform-api/__tests__/nested/neutral.db.test.ts",
    ],
  ],
])("declared %s support resolution", (_label, exportKey, mapping, subpath, modulePath, specPaths) => {
  it("resolves both specs through generated package exports and loses resolution when only the export is removed", () => {
    const root = createTempRepo("browser-seed-resolution-");
    const contextRoot = "bounded-contexts/neutral-context";
    const target = `${contextRoot}/${modulePath}`;
    const specifier = `@chase-sets/neutral-package/${subpath}`;
    writeJson(path.join(root, "tsconfig.base.json"), {
      compilerOptions: { moduleResolution: "Bundler", module: "ESNext", paths: {} },
    });
    writeJson(path.join(root, contextRoot, "context.json"), {
      contextName: "neutral-context",
      packageName: "@chase-sets/neutral-package",
      publicExports: [exportKey],
    });
    const packageJson = {
      name: "@chase-sets/neutral-package",
      exports: { [exportKey]: mapping },
    };
    writeJson(path.join(root, contextRoot, "package.json"), packageJson);
    writeSource(root, target, "export const neutral = true;\n");
    for (const file of specPaths) writeSource(root, file, `import { neutral } from "${specifier}";\nvoid neutral;\n`);
    const workspace = {
      name: packageJson.name,
      dir: path.join(root, contextRoot),
      dirName: "neutral-context",
      root: "bounded-contexts",
      packageJson,
    };
    const trackedLocaleFile = "contracts/localization/locales/en/neutral.ts";
    writeSource(root, trackedLocaleFile, 'export const neutral = { "neutral.example": "Example" } as const;\n');
    const sync = () =>
      syncWorkspaceMetadata({ rootDir: root, workspaces: [workspace], trackedLocaleFiles: [trackedLocaleFile] });
    const readConfig = () => {
      const config = ts.readConfigFile(path.join(root, "tsconfig.base.json"), ts.sys.readFile);
      expect(config.error).toBeUndefined();
      return config.config;
    };
    const resolve = (file) => {
      const parsed = ts.parseJsonConfigFileContent(readConfig(), ts.sys, root);
      expect(parsed.errors).toEqual([]);
      return ts.resolveModuleName(specifier, path.join(root, file), parsed.options, ts.sys).resolvedModule;
    };

    sync();
    expect(readJson(path.join(root, contextRoot, "package.json")).exports[exportKey]).toBe(mapping);
    const alias = `@chase-sets/neutral-package/${exportKey.slice(2)}`;
    expect(readConfig().compilerOptions.paths[alias]).toEqual([`./${contextRoot}/${mapping.slice(2)}`]);
    for (const file of specPaths) expect(path.resolve(resolve(file).resolvedFileName)).toBe(path.join(root, target));

    delete packageJson.exports[exportKey];
    writeJson(path.join(root, contextRoot, "package.json"), packageJson);
    sync();
    expect(readConfig().compilerOptions.paths).not.toHaveProperty(alias);
    for (const file of specPaths) expect(resolve(file)).toBeUndefined();
  });
});

describe("channels-glossary-ownership", () => {
  const stockTerms = [
    "Channel Stock Allocation",
    "Channel Allocation Mode",
    "Channel Allocation",
    "Channel Reservation",
    "Channel Fulfillment Rule",
  ];
  // Marketplace defines its own half of the clamp under the same name.
  const sharedTerms = { "Channel Inbound Clamp": ["channels", "marketplace"] };
  const definesTerm = (source, term) =>
    source.split(/\r?\n/).some((line) => /^#{2,6}\s/.test(line) && line.replace(/^#+\s+/, "") === term);

  function findOwnershipViolations(documents, master) {
    const row = master.split(/\r?\n/).find((line) => line.startsWith("| m116-m121 sales channels |"));
    if (!row?.includes("[Channels](../bounded-contexts/channels/GLOSSARY.md)")) {
      return ["docs/GLOSSARY.md: the sales channels row must point at the Channels glossary"];
    }
    const channelTerms = row
      .split("|")[3]
      .split(";")
      .map((term) => term.trim().replace(/\.$/, ""));
    const expected = [
      ...channelTerms.map((term) => [term, sharedTerms[term] ?? ["channels"]]),
      ...stockTerms.map((term) => [term, ["inventory"]]),
    ];
    return expected.flatMap(([term, owners]) => {
      const actual = documents.filter(({ source }) => definesTerm(source, term)).map(({ name }) => name);
      return actual.sort().join() === owners.join()
        ? []
        : [
            `${term} must be defined in ${owners.map((name) => `bounded-contexts/${name}/GLOSSARY.md`).join(" and ")} only, found in: ${actual.join(", ") || "none"}`,
          ];
    });
  }

  it("gives each sales channel term to Channels and each channel stock term to Inventory", () => {
    const documents = listContextManifests().map(({ dir, manifest }) => ({
      name: manifest.contextName,
      source: readFileSync(path.join(dir, "GLOSSARY.md"), "utf8"),
    }));
    expect(findOwnershipViolations(documents, readFileSync(path.join(repoRoot, "docs/GLOSSARY.md"), "utf8"))).toEqual(
      [],
    );
  });

  it("names a term that a second context defines, that its owner lost, or that Channels took from Inventory", () => {
    const master =
      "| m116-m121 sales channels | [Channels](../bounded-contexts/channels/GLOSSARY.md) | Channel Connection; Channel Health. |";
    const channels = { name: "channels", source: "## Channel Connection\n## Channel Health\n" };
    const inventory = { name: "inventory", source: stockTerms.map((term) => `## ${term}\n`).join("") };
    const connection = "Channel Connection must be defined in bounded-contexts/channels/GLOSSARY.md only, found in:";
    expect(findOwnershipViolations([channels, inventory], master)).toEqual([]);
    expect(
      findOwnershipViolations([channels, inventory, { name: "sibling", source: "## Channel Connection\n" }], master),
    ).toEqual([`${connection} channels, sibling`]);
    expect(findOwnershipViolations([{ ...channels, source: "## Channel Health\n" }, inventory], master)).toEqual([
      `${connection} none`,
    ]);
    expect(
      findOwnershipViolations(
        [{ ...channels, source: `${channels.source}### Channel Reservation\n` }, inventory],
        master,
      ),
    ).toEqual([
      "Channel Reservation must be defined in bounded-contexts/inventory/GLOSSARY.md only, found in: channels, inventory",
    ]);
    expect(findOwnershipViolations([channels, inventory], "")).toEqual([
      "docs/GLOSSARY.md: the sales channels row must point at the Channels glossary",
    ]);
  });
});
