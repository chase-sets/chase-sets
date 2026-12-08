import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  collectFreshWriteHelperUsage,
  collectMutationConsistencySurfaces,
  collectReadAfterWriteRouteIndexes,
  validateReadAfterWriteRouteInventory,
} from "./read-after-write-inventory.mjs";
import { findFeatureRouteReexports } from "./feature-route-reexports.mjs";
import { METADATA_ONLY_WEB_HOSTS } from "../lib/repo.mjs";

const tempRoots = [];

function createTempRepo() {
  const root = mkdtempSync(path.join(tmpdir(), "cs-raw-inventory-"));
  tempRoots.push(root);
  mkdirSync(path.join(root, "bounded-contexts", "checkout", "routes"), { recursive: true });
  mkdirSync(path.join(root, "bounded-contexts", "checkout", "features", "sessions", "api"), { recursive: true });
  writeFileSync(
    path.join(root, "bounded-contexts", "checkout", "api.ts"),
    [
      'import { Hono } from "hono";',
      "export function buildCheckoutApi() {",
      "  const app = new Hono();",
      '  app.route("/account", sessionRoutes());',
      "  return app;",
      "}",
      "",
    ].join("\n"),
    "utf8",
  );
  writeFileSync(
    path.join(root, "bounded-contexts", "checkout", "features", "sessions", "api", "route.ts"),
    [
      'import { Hono } from "hono";',
      "export function sessionRoutes() {",
      "  const app = new Hono();",
      '  app.get("/checkout-sessions/:sessionId", async (c) => c.json({}));',
      "  return app;",
      "}",
      "",
    ].join("\n"),
    "utf8",
  );
  return root;
}

function writeRoute(root, relativeFile, helpers) {
  const absolute = path.join(root, relativeFile);
  mkdirSync(path.dirname(absolute), { recursive: true });
  const platformRuntimeHelpers = new Set(["loadAfterWrite", "navigateAfterWrite"]);
  const importModule = helpers.some((helper) => platformRuntimeHelpers.has(helper))
    ? "@chase-sets/platform-runtime/http"
    : "@chase-sets/http/responses";
  const exportName = helpers.some((helper) => helper === "loadFreshlyWrittenResource" || helper === "loadAfterWrite")
    ? "loader"
    : "action";
  writeFileSync(
    absolute,
    [
      `import { ${helpers.join(", ")} } from "${importModule}";`,
      `export async function ${exportName}() {`,
      ...helpers.map((helper) => {
        if (helper === "loadAfterWrite") {
          return `  return ${helper}<{ ok: boolean }>({ request: new Request("http://test"), load: async () => ({ ok: true }), isNotFound: () => false });`;
        }

        return helper === "loadFreshlyWrittenResource"
          ? `  return ${helper}({ request: new Request("http://test"), load: async () => ({ ok: true }) });`
          : platformRuntimeHelpers.has(helper)
            ? `  return ${helper}({ context: "checkout", globalPosition: "1" }, "/next");`
            : `  return ${helper}("/next", { context: "checkout", globalPosition: "1" });`;
      }),
      "}",
      "",
    ].join("\n"),
    "utf8",
  );
}

function writeBareRedirectAction(root, relativeFile, destination = "/checkout/buy/session/chk_123") {
  const absolute = path.join(root, relativeFile);
  mkdirSync(path.dirname(absolute), { recursive: true });
  writeFileSync(
    absolute,
    [
      'import { redirect } from "react-router";',
      "export async function action() {",
      `  return redirect("${destination}");`,
      "}",
      "",
    ].join("\n"),
    "utf8",
  );
}

function writeMutationBaseline(root, surfaces) {
  const absolute = path.join(root, "scripts", "check-structure", "mutation-consistency-baseline.json");
  mkdirSync(path.dirname(absolute), { recursive: true });
  writeFileSync(
    absolute,
    JSON.stringify(
      {
        issue: "#1809",
        owner: "bounded-context owners",
        reviewBy: "2026-07-31",
        reason: "Test mutation consistency audit baseline.",
        surfaces,
      },
      null,
      2,
    ),
    "utf8",
  );
}

function recovery(kinds, behavior = "temporary checkout recovery") {
  return { kinds, behavior };
}

function semanticSessionHandoff(overrides = {}) {
  return {
    kind: "checkout.cart.add-line",
    expectation: "collection-non-empty",
    surface: "account-cart",
    sourceContextName: "checkout",
    receiptSourceContextName: "checkout",
    actorOwnership: "The Checkout command receipt belongs to the actor continuing to the destination route.",
    destinationRead: {
      apiContextName: "checkout",
      apiRoutePath: "/account/checkout-sessions/:sessionId",
      readModelTables: ["checkout_session_pages"],
    },
    ...overrides,
  };
}

function createContextManifest(root, overrides = {}) {
  const manifest = {
    contextName: "checkout",
    packageName: "@chase-sets/checkout",
    projectionGroups: [
      {
        projectionName: "checkout.session-projection",
        sourceContextNames: ["checkout"],
        ownedTables: ["checkout_session_pages"],
      },
    ],
    apiMounts: [
      {
        mountPath: "/api/marketplace",
        kind: "primary",
        requiresAuth: true,
        readFreshnessRoutes: [
          {
            routePath: "/account/checkout-sessions/:sessionId",
            methods: ["GET", "HEAD"],
            dependencies: [{ readModelTable: "checkout_session_pages" }],
          },
        ],
      },
    ],
    deployableContributions: [
      {
        deployable: "marketplace-web",
        routes: [
          {
            routeId: "buy-checkout-readiness",
            routePath: "checkout/buy/readiness",
            fileExport: "./routes/checkout-start",
          },
          {
            routeId: "buy-checkout-session",
            routePath: "checkout/buy/session/:sessionId",
            fileExport: "./routes/checkout-session",
          },
        ],
      },
    ],
    readAfterWriteRouteInventory: [
      {
        id: "checkout.session-start-to-detail",
        owner: "checkout",
        risk: "critical",
        freshnessSlo: {
          flowClass: "critical-customer-handoff",
          p95Ms: 1000,
          p99Ms: 2250,
        },
        source: {
          routeId: "buy-checkout-readiness",
          helperUses: ["appendFreshWriteToken"],
        },
        destination: {
          routeId: "buy-checkout-session",
          apiContextName: "checkout",
          apiRoutePath: "/account/checkout-sessions/:sessionId",
          readModelTables: ["checkout_session_pages"],
          helperUses: ["loadFreshlyWrittenResource"],
          transientRecovery: recovery("refreshable-catching-up"),
        },
      },
    ],
    mutationConsistencyInventory: [
      {
        id: "checkout.session-start-action",
        owner: "checkout",
        risk: "critical",
        strategy: "fresh-read",
        surfaces: ["route-action:bounded-contexts/checkout/routes/checkout-start.tsx"],
        visibleDestination: {
          routeId: "buy-checkout-session",
          apiContextName: "checkout",
          apiRoutePath: "/account/checkout-sessions/:sessionId",
          readModelTables: ["checkout_session_pages"],
          transientRecovery: recovery("refreshable-catching-up"),
        },
      },
    ],
    ...overrides,
  };

  return new Map([
    [
      "bounded-contexts/checkout",
      {
        root: "bounded-contexts/checkout",
        rootAbs: path.join(root, "bounded-contexts", "checkout"),
        manifest,
        packageName: manifest.packageName,
      },
    ],
  ]);
}

// The synthetic manifests contribute real route modules under marketplace-web,
// so they validate with no metadata-only hosts unless a test opts in.
async function validate(root, contextManifests, options = {}) {
  return validateReadAfterWriteRouteInventory({
    repoRoot: root,
    contextManifests,
    reportOutputPath: "artifacts/test-read-after-write-route-inventory.md",
    metadataOnlyHosts: [],
    ...options,
  });
}

afterEach(() => {
  while (tempRoots.length > 0) {
    rmSync(tempRoots.pop(), { recursive: true, force: true });
  }
});

describe("read-after-write route inventory guard", () => {
  it("requires a real API mutation and its source projection for API receipts without browser routes", async () => {
    const root = createTempRepo();
    const sourceFile = "bounded-contexts/checkout/features/sessions/api/start.ts";
    const surface = `api-route:${sourceFile}:POST /start`;
    const previewSurface = `api-route:${sourceFile}:POST /preview`;
    const receiptTest = "bounded-contexts/checkout/features/sessions/api/start.test.ts";
    writeFileSync(
      path.join(root, sourceFile),
      'import { Hono } from "hono"; export function startRoutes() { const app = new Hono(); app.post("/start", (c) => appendSessionAndRespond(c)); app.post("/preview", (c) => c.json({})); return app; }',
    );
    writeFileSync(path.join(root, receiptTest), "// Represents a mounted commit-receipt test.");
    const entry = {
      id: "checkout.start-api-receipt",
      kind: "api-receipt",
      owner: "checkout",
      risk: "important",
      freshnessSlo: { flowClass: "important-self-refresh", p95Ms: 1000, p99Ms: 2500 },
      source: { apiContextName: "checkout", mutationSurface: surface },
      destination: {
        apiContextName: "checkout",
        apiMountPath: "/api/marketplace",
        apiRoutePath: "/account/checkout-sessions/:sessionId",
        readModelTables: ["checkout_session_pages"],
        transientRecovery: recovery("refreshable-catching-up"),
      },
    };
    const snapshot = {
      id: "checkout.start-api-snapshot",
      owner: "checkout",
      risk: "important",
      strategy: "snapshot-return",
      surfaces: [surface, previewSurface],
      visibleDestination: { description: "Session snapshot or computed preview." },
      proof: {
        authoritativeResponse: "Returns the committed session or computed preview",
        tests: [receiptTest],
        commitReceiptTests: { [surface]: [receiptTest] },
      },
    };
    const check = async (candidate, overrides = {}, extraContexts = []) => {
      const contexts = createContextManifest(root, {
        readAfterWriteRouteInventory: [candidate],
        mutationConsistencyInventory: [snapshot],
        ...overrides,
      });
      for (const context of extraContexts) contexts.set(context.root, context);
      return (await validate(root, contexts)).violations;
    };
    const missingCoverage = expect.stringContaining("must be referenced by readAfterWriteRouteInventory");
    expect(await check(entry)).toEqual([]);
    for (const source of [
      {},
      { ...entry.source, apiContextName: "unknown" },
      { ...entry.source, mutationSurface: `${surface}-not-mounted` },
    ]) {
      expect(await check({ ...entry, source })).toEqual(
        expect.arrayContaining([
          expect.stringContaining("API receipt source must name a discovered mutating API route in its source context"),
          missingCoverage,
        ]),
      );
    }
    expect(await check({ ...entry, source: { ...entry.source, mutationSurface: previewSurface } })).toEqual(
      expect.arrayContaining([expect.stringContaining("source-owned commitReceiptTests"), missingCoverage]),
    );
    const projectionGroups = [
      {
        projectionName: "checkout.session-projection",
        sourceContextNames: ["catalog"],
        ownedTables: ["checkout_session_pages"],
      },
    ];
    expect(await check(entry, { projectionGroups })).toEqual(
      expect.arrayContaining([
        expect.stringContaining("API receipt source context does not feed destination table 'checkout_session_pages'"),
        missingCoverage,
      ]),
    );
    expect(await check({ ...entry, destination: { ...entry.destination, readModelTables: ["wrong_pages"] } })).toEqual(
      expect.arrayContaining([expect.stringContaining("matching readFreshnessRoutes dependencies do not")]),
    );
    expect(await check({ ...entry, destination: { ...entry.destination, readModelTables: [] } })).toEqual(
      expect.arrayContaining([
        expect.stringContaining("API receipt destination must declare its exact readModelTables"),
        missingCoverage,
      ]),
    );
    expect(
      await check({
        ...entry,
        destination: { ...entry.destination, transientRecovery: recovery("pending-projection") },
      }),
    ).toEqual(
      expect.arrayContaining([expect.stringContaining("requires refreshable-catching-up recovery"), missingCoverage]),
    );

    const [{ manifest }] = createContextManifest(root).values();
    const [mount] = manifest.apiMounts;
    const [route] = mount.readFreshnessRoutes;
    expect(await check(entry, { apiMounts: [mount, { ...mount, mountPath: "/api/another" }] })).toEqual([
      missingCoverage,
    ]);
    expect(await check(entry, { apiMounts: [mount, mount] })).toEqual(
      expect.arrayContaining([
        expect.stringContaining("must identify one exact context, apiMountPath and readFreshnessRoutes entry"),
        missingCoverage,
      ]),
    );
    expect(
      await check(
        entry,
        {
          apiMounts: [
            {
              ...mount,
              readFreshnessRoutes: [
                {
                  ...route,
                  dependencies: [{ readModelTable: "checkout_session_pages", targetContextName: "another" }],
                },
              ],
            },
          ],
        },
        [
          {
            root: "bounded-contexts/another",
            rootAbs: path.join(root, "bounded-contexts/another"),
            manifest: { contextName: "another", projectionGroups },
          },
        ],
      ),
    ).toEqual(
      expect.arrayContaining([
        expect.stringContaining("must match its mounted readFreshnessRoutes dependencies and target context exactly"),
        missingCoverage,
      ]),
    );

    writeRoute(root, "bounded-contexts/checkout/routes/checkout-start.tsx", ["appendFreshWriteToken"]);
    const browserMutation = manifest.mutationConsistencyInventory[0];
    expect(
      await check(
        {
          ...entry,
          source: { ...entry.source, routeId: "buy-checkout-readiness", helperUses: ["appendFreshWriteToken"] },
        },
        { mutationConsistencyInventory: [snapshot, browserMutation] },
      ),
    ).toEqual(
      expect.arrayContaining([
        expect.stringContaining("API receipt source cannot declare browser route or helper coverage"),
        expect.stringContaining(
          "fresh-write helper(s) appendFreshWriteToken on route 'buy-checkout-readiness' must be declared",
        ),
        expect.stringContaining("without a declared afterWrite receipt source"),
        missingCoverage,
      ]),
    );
    expect(await check({ ...entry, source: { ...entry.source, routeIds: 7 } })).toEqual(
      expect.arrayContaining([expect.stringContaining("API receipt source cannot declare browser"), missingCoverage]),
    );
    const { kind: _api, ...browser } = entry;
    expect(await check(browser)).toEqual(
      expect.arrayContaining([
        expect.stringContaining("source.routeId must reference a deployable route"),
        expect.stringContaining("destination.routeId must reference a deployable route"),
      ]),
    );
  });

  it("attributes helpers and actions behind a same-context feature route re-export", async () => {
    const root = createTempRepo();
    const adapter = "bounded-contexts/checkout/routes/checkout-start.tsx";
    const implementation = "bounded-contexts/checkout/features/sessions/ui/routes/checkout-start.tsx";
    writeRoute(root, implementation, ["appendFreshWriteToken"]);
    writeFileSync(
      path.join(root, adapter),
      'export { action } from "../features/sessions/ui/routes/checkout-start";\n',
    );
    const options = { repoRoot: root, contextManifests: createContextManifest(root) };
    expect(await collectFreshWriteHelperUsage(options)).toContainEqual({
      file: implementation,
      helpers: ["appendFreshWriteToken"],
      routeIds: ["buy-checkout-readiness"],
    });
    const routeActions = (await collectMutationConsistencySurfaces(options)).filter(
      ({ kind }) => kind === "route-action",
    );
    expect(routeActions).toMatchObject([{ file: implementation, routeIds: ["buy-checkout-readiness"] }]);

    writeRoute(root, "bounded-contexts/other/features/sessions/ui/routes/checkout-start.tsx", [
      "appendFreshWriteToken",
    ]);
    const nonRouteExports = [
      'export type { action } from "../features/sessions/ui/routes/checkout-start";',
      'export { action } from "../features/sessions/api/route";',
      'export { action } from "../../other/features/sessions/ui/routes/checkout-start";',
      'export { action } from "../features/sessions/ui/routes/missing";',
    ];
    for (const content of nonRouteExports) expect(findFeatureRouteReexports(root, adapter, content)).toEqual([]);
  });

  it("discovers Review mutation POST forms alongside canonical forms without including GET forms", async () => {
    const root = createTempRepo();
    const relative = "bounded-contexts/checkout/routes/review.tsx";
    writeFileSync(
      path.join(root, relative),
      [
        '<Form spacing="none" method="post" />',
        '<ReviewMutationForm spacing="none" method="post" />',
        '<ReviewMutationForm method="get" />',
      ].join("\n"),
      "utf8",
    );
    const surfaces = await collectMutationConsistencySurfaces({
      repoRoot: root,
      contextManifests: createContextManifest(root),
    });
    expect(
      surfaces
        .filter((surface) => surface.kind === "post-form")
        .map((surface) => surface.id)
        .sort(),
    ).toEqual([`post-form:${relative}:H14b7ab8ab869#1`, `post-form:${relative}:H2df726441e2a#1`]);
  });

  it("issue-7171-complete-caller-census rejects added or removed raw fetches outside the shipped inventory", async () => {
    const root = createTempRepo();
    const relative = "bounded-contexts/checkout/features/sessions/ui/recovery.ts";
    const absolute = path.join(root, relative);
    mkdirSync(path.dirname(absolute), { recursive: true });
    writeFileSync(
      absolute,
      'export async function recover() {\n  return fetch("/recovery", { method: "GET" });\n}\n',
      "utf8",
    );
    const baseManifests = createContextManifest(root, {
      rawFetchCensus: "complete",
      readAfterWriteRouteInventory: [],
      mutationConsistencyInventory: [],
    });
    const [surface] = (
      await collectMutationConsistencySurfaces({ repoRoot: root, contextManifests: baseManifests })
    ).filter((candidate) => candidate.kind === "raw-fetch");
    expect(surface).toBeDefined();
    const classified = createContextManifest(root, {
      rawFetchCensus: "complete",
      readAfterWriteRouteInventory: [],
      mutationConsistencyInventory: [
        {
          id: "checkout.owner-recovery-read",
          owner: "checkout",
          risk: "important",
          strategy: "snapshot-return",
          surfaces: [surface.id],
          visibleDestination: { description: "The recovery GET returns the owner snapshot." },
          proof: { authoritativeResponse: "The owner route returns its receipt.", tests: [relative] },
        },
      ],
    });
    const classifiedResult = await validate(root, classified);
    expect(classifiedResult.violations.some((violation) => violation.includes("raw-fetch is unclassified"))).toBe(
      false,
    );

    writeFileSync(
      absolute,
      'export async function recover() {\n  await fetch("/recovery", { method: "GET" });\n  return fetch("/retry", { method: "POST" });\n}\n',
      "utf8",
    );
    const addedResult = await validate(root, classified);
    expect(addedResult.violations.some((violation) => violation.includes("raw-fetch is unclassified"))).toBe(true);

    rmSync(absolute);
    const removedResult = await validate(root, classified);
    expect(removedResult.violations).toEqual(
      expect.arrayContaining([
        expect.stringContaining(`surface '${surface.id}' was not discovered by the mutation inventory scanner`),
      ]),
    );
  });

  it("accepts helper usage represented by exact freshness inventory", async () => {
    const root = createTempRepo();
    writeRoute(root, "bounded-contexts/checkout/routes/checkout-start.tsx", ["appendFreshWriteToken"]);
    writeRoute(root, "bounded-contexts/checkout/routes/checkout-session.tsx", ["loadFreshlyWrittenResource"]);

    const result = await validate(root, createContextManifest(root));

    expect(result.violations).toEqual([]);
    expect(result.reportEntries).toHaveLength(1);
    expect(result.reportEntries[0]).toMatchObject({
      flowClass: "critical-customer-handoff",
      freshnessSlo: "critical-customer-handoff p95<=1000ms p99<=2250ms",
    });
    expect(result.mutationRows).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: "route-action:bounded-contexts/checkout/routes/checkout-start.tsx",
          strategy: "fresh-read",
          dependencies: ["checkout_session_pages"],
        }),
      ]),
    );
  });

  it("accepts read-model table dependencies resolved through single-owner projection ownership", async () => {
    const root = createTempRepo();
    writeRoute(root, "bounded-contexts/checkout/routes/checkout-start.tsx", ["appendFreshWriteToken"]);
    writeRoute(root, "bounded-contexts/checkout/routes/checkout-session.tsx", ["loadFreshlyWrittenResource"]);

    const result = await validate(root, createContextManifest(root));

    expect(result.violations).toEqual([]);
    expect(result.reportEntries[0].dependencies).toEqual(["checkout_session_pages"]);
  });

  it.each(["valid", "unowned-table", "missing-route"])(
    "validates a cross-context API freshness declaration against its API owner: %s",
    async (scenario) => {
      const root = createTempRepo();
      writeRoute(root, "bounded-contexts/auth/routes/checkout-start.tsx", ["appendFreshWriteToken"]);
      writeRoute(root, "bounded-contexts/auth/routes/checkout-session.tsx", ["loadFreshlyWrittenResource"]);
      const contexts = createContextManifest(root);
      const checkout = contexts.get("bounded-contexts/checkout");
      contexts.set("bounded-contexts/auth", {
        root: "bounded-contexts/auth",
        rootAbs: path.join(root, "bounded-contexts/auth"),
        packageName: "@chase-sets/auth",
        manifest: {
          ...checkout.manifest,
          contextName: "auth",
          packageName: "@chase-sets/auth",
          apiMounts: [],
          projectionGroups: [],
          mutationConsistencyInventory: checkout.manifest.mutationConsistencyInventory.map((entry) => ({
            ...entry,
            surfaces: entry.surfaces.map((surface) =>
              surface.replace("bounded-contexts/checkout/", "bounded-contexts/auth/"),
            ),
          })),
        },
      });
      checkout.manifest = {
        ...checkout.manifest,
        deployableContributions: [],
        readAfterWriteRouteInventory: [],
        mutationConsistencyInventory: [],
      };
      if (scenario === "unowned-table") {
        checkout.manifest.projectionGroups = [];
      }
      if (scenario === "missing-route") {
        writeFileSync(
          path.join(root, "bounded-contexts/checkout/features/sessions/api/route.ts"),
          "export function sessionRoutes() { return new Hono(); }\n",
          "utf8",
        );
      }

      const result = await validate(root, contexts);

      if (scenario === "valid") {
        expect(result.violations).toEqual([]);
      } else {
        expect(result.violations).toContain(
          scenario === "unowned-table"
            ? "bounded-contexts/checkout/context.json readFreshnessRoutes /account/checkout-sessions/:sessionId dependencies[0]: readModelTable 'checkout.checkout_session_pages' is not owned by a declared projection group"
            : "bounded-contexts/checkout/context.json readFreshnessRoutes /account/checkout-sessions/:sessionId: routePath '/account/checkout-sessions/:sessionId' does not match a discovered GET/HEAD API route",
        );
      }
    },
  );

  it("fails when a live freshness route omits runtime dependencies", async () => {
    const root = createTempRepo();
    writeRoute(root, "bounded-contexts/checkout/routes/checkout-start.tsx", ["appendFreshWriteToken"]);
    writeRoute(root, "bounded-contexts/checkout/routes/checkout-session.tsx", ["loadFreshlyWrittenResource"]);

    const result = await validate(
      root,
      createContextManifest(root, {
        apiMounts: [
          {
            mountPath: "/api/marketplace",
            kind: "primary",
            requiresAuth: true,
            readFreshnessRoutes: [
              {
                routePath: "/account/checkout-sessions/:sessionId",
                methods: ["GET", "HEAD"],
              },
            ],
          },
        ],
      }),
    );

    expect(result.violations).toContain(
      "bounded-contexts/checkout/context.json readFreshnessRoutes /account/checkout-sessions/:sessionId: readFreshnessRoutes entry '/account/checkout-sessions/:sessionId' must declare dependencies",
    );
    expect(result.violations).toContain(
      "bounded-contexts/checkout/context.json readAfterWriteRouteInventory[0]: destination.readModelTables includes 'checkout_session_pages' but the matching readFreshnessRoutes dependencies do not",
    );
  });

  it("accepts explicit projection dependencies when inventory explains the multi-group exception", async () => {
    const root = createTempRepo();
    writeRoute(root, "bounded-contexts/checkout/routes/checkout-start.tsx", ["appendFreshWriteToken"]);
    writeRoute(root, "bounded-contexts/checkout/routes/checkout-session.tsx", ["loadFreshlyWrittenResource"]);

    const result = await validate(
      root,
      createContextManifest(root, {
        projectionGroups: [
          {
            projectionName: "checkout.session-projection",
            sourceContextNames: ["checkout"],
            ownedTables: ["checkout_session_pages"],
          },
          {
            projectionName: "checkout.payment-input-projection",
            sourceContextNames: ["payments"],
            ownedTables: ["checkout_payment_inputs"],
          },
        ],
        apiMounts: [
          {
            mountPath: "/api/marketplace",
            kind: "primary",
            requiresAuth: true,
            readFreshnessRoutes: [
              {
                routePath: "/account/checkout-sessions/:sessionId",
                methods: ["GET", "HEAD"],
                dependencies: [
                  { projectionName: "checkout.session-projection" },
                  { projectionName: "checkout.payment-input-projection" },
                ],
              },
            ],
          },
        ],
        readAfterWriteRouteInventory: [
          {
            id: "checkout.session-start-to-detail",
            owner: "checkout",
            risk: "critical",
            freshnessSlo: {
              flowClass: "critical-customer-handoff",
              p95Ms: 1000,
              p99Ms: 2250,
            },
            source: {
              routeId: "buy-checkout-readiness",
              helperUses: ["appendFreshWriteToken"],
            },
            destination: {
              routeId: "buy-checkout-session",
              apiContextName: "checkout",
              apiRoutePath: "/account/checkout-sessions/:sessionId",
              projectionDependencies: ["checkout.session-projection", "checkout.payment-input-projection"],
              freshnessDependencyReason:
                "The session detail route reads two projection groups before either exposes one canonical owned table for the whole read.",
              helperUses: ["loadFreshlyWrittenResource"],
              transientRecovery: recovery("refreshable-catching-up"),
            },
          },
        ],
        mutationConsistencyInventory: [
          {
            id: "checkout.session-start-action",
            owner: "checkout",
            risk: "critical",
            strategy: "fresh-read",
            surfaces: ["route-action:bounded-contexts/checkout/routes/checkout-start.tsx"],
            visibleDestination: {
              routeId: "buy-checkout-session",
              apiContextName: "checkout",
              apiRoutePath: "/account/checkout-sessions/:sessionId",
              projectionDependencies: ["checkout.session-projection", "checkout.payment-input-projection"],
              freshnessDependencyReason:
                "The session detail route reads two projection groups before either exposes one canonical owned table for the whole read.",
              transientRecovery: recovery("refreshable-catching-up"),
            },
          },
        ],
      }),
    );

    expect(result.violations).toEqual([]);
  });

  it("fails when derived freshness dependencies have ambiguous table ownership", async () => {
    const root = createTempRepo();
    writeRoute(root, "bounded-contexts/checkout/routes/checkout-start.tsx", ["appendFreshWriteToken"]);
    writeRoute(root, "bounded-contexts/checkout/routes/checkout-session.tsx", ["loadFreshlyWrittenResource"]);

    const result = await validate(
      root,
      createContextManifest(root, {
        projectionGroups: [
          {
            projectionName: "checkout.session-projection",
            sourceContextNames: ["checkout"],
            ownedTables: ["checkout_session_pages"],
          },
          {
            projectionName: "checkout.duplicate-session-projection",
            sourceContextNames: ["checkout"],
            ownedTables: ["checkout_session_pages"],
          },
        ],
      }),
    );

    expect(result.violations).toContain(
      "bounded-contexts/checkout/context.json readAfterWriteRouteInventory[0]: destination: readModelTable 'checkout.checkout_session_pages' is owned by multiple projection groups (checkout.duplicate-session-projection, checkout.session-projection)",
    );
  });

  it("fails when explicit projection dependencies omit the structure justification", async () => {
    const root = createTempRepo();
    writeRoute(root, "bounded-contexts/checkout/routes/checkout-start.tsx", ["appendFreshWriteToken"]);
    writeRoute(root, "bounded-contexts/checkout/routes/checkout-session.tsx", ["loadFreshlyWrittenResource"]);

    const result = await validate(
      root,
      createContextManifest(root, {
        apiMounts: [
          {
            mountPath: "/api/marketplace",
            kind: "primary",
            requiresAuth: true,
            readFreshnessRoutes: [
              {
                routePath: "/account/checkout-sessions/:sessionId",
                methods: ["GET", "HEAD"],
                dependencies: [{ projectionName: "checkout.session-projection" }],
              },
            ],
          },
        ],
        readAfterWriteRouteInventory: [
          {
            id: "checkout.session-start-to-detail",
            owner: "checkout",
            risk: "critical",
            source: {
              routeId: "buy-checkout-readiness",
              helperUses: ["appendFreshWriteToken"],
            },
            destination: {
              routeId: "buy-checkout-session",
              apiContextName: "checkout",
              apiRoutePath: "/account/checkout-sessions/:sessionId",
              projectionDependencies: ["checkout.session-projection"],
              helperUses: ["loadFreshlyWrittenResource"],
              transientRecovery: recovery("refreshable-catching-up"),
            },
          },
        ],
      }),
    );

    expect(result.violations).toContain(
      "bounded-contexts/checkout/context.json readAfterWriteRouteInventory[0]: destination.freshnessDependencyReason is required when declaring projectionDependencies instead of readModelTables",
    );
  });

  it("accepts the default-safe platform runtime helpers in freshness inventory", async () => {
    const root = createTempRepo();
    writeRoute(root, "bounded-contexts/checkout/routes/checkout-start.tsx", ["navigateAfterWrite"]);
    writeRoute(root, "bounded-contexts/checkout/routes/checkout-session.tsx", ["loadAfterWrite"]);

    const result = await validate(
      root,
      createContextManifest(root, {
        readAfterWriteRouteInventory: [
          {
            id: "checkout.session-start-to-detail",
            owner: "checkout",
            risk: "critical",
            freshnessSlo: {
              flowClass: "critical-customer-handoff",
              p95Ms: 1000,
              p99Ms: 2250,
            },
            source: {
              routeId: "buy-checkout-readiness",
              helperUses: ["navigateAfterWrite"],
            },
            destination: {
              routeId: "buy-checkout-session",
              apiContextName: "checkout",
              apiRoutePath: "/account/checkout-sessions/:sessionId",
              readModelTables: ["checkout_session_pages"],
              helperUses: ["loadAfterWrite"],
              transientRecovery: recovery("refreshable-catching-up"),
            },
          },
        ],
      }),
    );

    expect(result.violations).toEqual([]);
    expect(result.helperUsages).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          file: "bounded-contexts/checkout/routes/checkout-start.tsx",
          helpers: ["navigateAfterWrite"],
        }),
        expect.objectContaining({
          file: "bounded-contexts/checkout/routes/checkout-session.tsx",
          helpers: ["loadAfterWrite"],
        }),
      ]),
    );
  });

  it("fails when transient recovery declares an unknown recovery kind", async () => {
    const root = createTempRepo();
    writeRoute(root, "bounded-contexts/checkout/routes/checkout-start.tsx", ["appendFreshWriteToken"]);
    writeRoute(root, "bounded-contexts/checkout/routes/checkout-session.tsx", ["loadFreshlyWrittenResource"]);

    const manifest = createContextManifest(root);
    manifest.get("bounded-contexts/checkout").manifest.readAfterWriteRouteInventory[0].destination.transientRecovery =
      recovery("temporary checkout recovery");

    const result = await validate(root, manifest);

    expect(result.violations).toContain(
      "bounded-contexts/checkout/context.json readAfterWriteRouteInventory[0]: destination.transientRecovery.kinds must be a canonical post-write recovery kind or non-empty array of kinds (action-required, expired-handoff, pending-projection, refreshable-catching-up, stale-projection, terminal-failure)",
    );
  });

  it("fails when a migrated route omits freshness SLO classification", async () => {
    const root = createTempRepo();
    writeRoute(root, "bounded-contexts/checkout/routes/checkout-start.tsx", ["appendFreshWriteToken"]);
    writeRoute(root, "bounded-contexts/checkout/routes/checkout-session.tsx", ["loadFreshlyWrittenResource"]);

    const manifest = createContextManifest(root);
    delete manifest.get("bounded-contexts/checkout").manifest.readAfterWriteRouteInventory[0].freshnessSlo;

    const result = await validate(root, manifest);

    expect(result.violations).toContain(
      "bounded-contexts/checkout/context.json readAfterWriteRouteInventory[0]: freshnessSlo with flowClass, p95Ms, and p99Ms is required",
    );
  });

  it("maps route-support helper usage to the matching deployable route id", async () => {
    const root = createTempRepo();
    writeRoute(root, "bounded-contexts/checkout/support/route-support/buy-checkout-readiness/action.ts", [
      "appendFreshWriteToken",
    ]);
    writeRoute(root, "bounded-contexts/checkout/routes/checkout-session.tsx", ["loadFreshlyWrittenResource"]);

    const result = await validate(
      root,
      createContextManifest(root, {
        mutationConsistencyInventory: [
          {
            id: "checkout.session-start-action",
            owner: "checkout",
            risk: "critical",
            strategy: "fresh-read",
            surfaces: ["route-action:bounded-contexts/checkout/support/route-support/buy-checkout-readiness/action.ts"],
            visibleDestination: {
              routeId: "buy-checkout-session",
              apiContextName: "checkout",
              apiRoutePath: "/account/checkout-sessions/:sessionId",
              readModelTables: ["checkout_session_pages"],
              transientRecovery: recovery("refreshable-catching-up"),
            },
          },
        ],
      }),
    );

    expect(result.violations).toEqual([]);
    expect(result.helperUsages).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          file: "bounded-contexts/checkout/support/route-support/buy-checkout-readiness/action.ts",
          helpers: ["appendFreshWriteToken"],
          routeIds: ["buy-checkout-readiness"],
        }),
      ]),
    );
  });

  it("accepts semantic post-write handoff helpers represented by the same freshness inventory", async () => {
    const root = createTempRepo();
    writeRoute(root, "bounded-contexts/checkout/routes/checkout-start.tsx", ["appendPostWriteHandoff"]);
    writeRoute(root, "bounded-contexts/checkout/routes/checkout-session.tsx", [
      "loadFreshlyWrittenResource",
      "evaluatePostWriteHandoff",
    ]);

    const result = await validate(
      root,
      createContextManifest(root, {
        readAfterWriteRouteInventory: [
          {
            id: "checkout.session-start-to-detail",
            owner: "checkout",
            risk: "critical",
            freshnessSlo: {
              flowClass: "critical-customer-handoff",
              p95Ms: 1000,
              p99Ms: 2250,
            },
            source: {
              routeId: "buy-checkout-readiness",
              helperUses: ["appendPostWriteHandoff"],
              postWriteHandoffs: [semanticSessionHandoff()],
            },
            destination: {
              routeId: "buy-checkout-session",
              apiContextName: "checkout",
              apiRoutePath: "/account/checkout-sessions/:sessionId",
              readModelTables: ["checkout_session_pages"],
              helperUses: ["loadFreshlyWrittenResource", "evaluatePostWriteHandoff"],
              postWriteHandoffs: [semanticSessionHandoff()],
              transientRecovery: recovery(["refreshable-catching-up", "pending-projection"]),
            },
          },
        ],
      }),
    );

    expect(result.violations).toEqual([]);
    expect(result.helperUsages).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          file: "bounded-contexts/checkout/routes/checkout-start.tsx",
          helpers: ["appendPostWriteHandoff"],
        }),
        expect.objectContaining({
          file: "bounded-contexts/checkout/routes/checkout-session.tsx",
          helpers: ["evaluatePostWriteHandoff", "loadFreshlyWrittenResource"],
        }),
      ]),
    );
  });

  it("discovers API freshness routes registered through nested route support modules", async () => {
    const root = createTempRepo();
    writeFileSync(
      path.join(root, "bounded-contexts", "checkout", "api.ts"),
      [
        'import { Hono } from "hono";',
        "export function buildCheckoutApi() {",
        "  const app = new Hono();",
        "  registerSessionApiRoutes(app);",
        "  return app;",
        "}",
        "",
      ].join("\n"),
      "utf8",
    );
    mkdirSync(path.join(root, "bounded-contexts", "checkout", "support", "api-support"), { recursive: true });
    writeFileSync(
      path.join(root, "bounded-contexts", "checkout", "support", "api-support", "session-routes.ts"),
      ["export function registerSessionApiRoutes(app) {", '  app.route("/sessions", sessionRoutes());', "}", ""].join(
        "\n",
      ),
      "utf8",
    );
    writeFileSync(
      path.join(root, "bounded-contexts", "checkout", "features", "sessions", "api", "route.ts"),
      [
        'import { Hono } from "hono";',
        "export function sessionRoutes() {",
        "  const app = new Hono();",
        '  app.get("/:sessionId", async (c) => c.json({}));',
        "  return app;",
        "}",
        "",
      ].join("\n"),
      "utf8",
    );
    writeRoute(root, "bounded-contexts/checkout/routes/checkout-start.tsx", ["appendFreshWriteToken"]);
    writeRoute(root, "bounded-contexts/checkout/routes/checkout-session.tsx", ["loadFreshlyWrittenResource"]);

    const result = await validate(
      root,
      createContextManifest(root, {
        apiMounts: [
          {
            mountPath: "/api/marketplace",
            kind: "primary",
            requiresAuth: true,
            readFreshnessRoutes: [
              {
                routePath: "/sessions/:sessionId",
                methods: ["GET", "HEAD"],
                dependencies: [{ readModelTable: "checkout_session_pages" }],
              },
            ],
          },
        ],
        readAfterWriteRouteInventory: [
          {
            id: "checkout.session-self-refresh",
            owner: "checkout",
            risk: "critical",
            freshnessSlo: {
              flowClass: "critical-customer-handoff",
              p95Ms: 1000,
              p99Ms: 2250,
            },
            source: {
              routeId: "buy-checkout-readiness",
              helperUses: ["appendFreshWriteToken"],
            },
            destination: {
              routeId: "buy-checkout-session",
              apiContextName: "checkout",
              apiRoutePath: "/sessions/:sessionId",
              readModelTables: ["checkout_session_pages"],
              helperUses: ["loadFreshlyWrittenResource"],
              transientRecovery: recovery("refreshable-catching-up"),
            },
          },
        ],
        mutationConsistencyInventory: [
          {
            id: "checkout.session-start-action",
            owner: "checkout",
            risk: "critical",
            strategy: "fresh-read",
            surfaces: ["route-action:bounded-contexts/checkout/routes/checkout-start.tsx"],
            visibleDestination: {
              routeId: "buy-checkout-session",
              apiContextName: "checkout",
              apiRoutePath: "/sessions/:sessionId",
              readModelTables: ["checkout_session_pages"],
              transientRecovery: recovery("refreshable-catching-up"),
            },
          },
        ],
      }),
    );

    expect(result.violations).toEqual([]);
  });

  it("discovers chained Hono GET routes and chained mount prefixes", async () => {
    const root = createTempRepo();
    writeFileSync(
      path.join(root, "bounded-contexts", "checkout", "api.ts"),
      [
        'import { Hono } from "hono";',
        "export function buildCheckoutApi() {",
        '  return new Hono<CheckoutEnv>().route("/account", sessionRoutes());',
        "}",
        "",
      ].join("\n"),
      "utf8",
    );
    writeFileSync(
      path.join(root, "bounded-contexts", "checkout", "features", "sessions", "api", "route.ts"),
      [
        'import { Hono } from "hono";',
        "export function sessionRoutes() {",
        '  return new Hono<CheckoutEnv>().get(\n    "/checkout-sessions/:sessionId",\n    async (c) => c.json({}),\n  );',
        "}",
        "",
      ].join("\n"),
      "utf8",
    );
    writeRoute(root, "bounded-contexts/checkout/routes/checkout-start.tsx", ["appendFreshWriteToken"]);
    writeRoute(root, "bounded-contexts/checkout/routes/checkout-session.tsx", ["loadFreshlyWrittenResource"]);

    const result = await validate(root, createContextManifest(root));
    expect(result.violations).toEqual([]);
    expect([
      ...collectReadAfterWriteRouteIndexes(createContextManifest(root)).apiRoutePathsByContext.get("checkout"),
    ]).toEqual(expect.arrayContaining(["/account/checkout-sessions/:sessionId"]));

    writeFileSync(
      path.join(root, "bounded-contexts", "checkout", "features", "sessions", "api", "route.ts"),
      "export function sessionRoutes() { return new Hono<CheckoutEnv>(); }\n",
      "utf8",
    );
    const missingRoute = await validate(root, createContextManifest(root));
    expect(missingRoute.violations.length).toBeGreaterThan(0);
  });

  it("discovers chained Hono mutation routes with statement-form surface ids", async () => {
    const root = createTempRepo();
    writeFileSync(path.join(root, "bounded-contexts", "checkout", "api.ts"), "", "utf8");
    writeFileSync(
      path.join(root, "bounded-contexts", "checkout", "features", "sessions", "api", "route.ts"),
      [
        'import { Hono } from "hono";',
        "export function sessionRoutes() {",
        '  return new Hono<CheckoutEnv>().post(\n    "/payments",\n    async (c) => c.json({}),\n  );',
        "}",
        "",
      ].join("\n"),
      "utf8",
    );
    const surfaces = await collectMutationConsistencySurfaces({
      repoRoot: root,
      contextManifests: createContextManifest(root),
    });
    expect(surfaces.map((surface) => surface.id)).toContain(
      "api-route:bounded-contexts/checkout/features/sessions/api/route.ts:POST /payments",
    );
  });

  it.each([
    ["constructor arguments", 'return new Hono({ strict: false }).post("/payments", h);'],
    [
      "nested type arguments",
      'return new Hono<{ Variables: { actor: ReturnType<typeof f> } }>().post("/payments", h);',
    ],
    ["multiline type arguments", 'return new Hono<{\n    Variables: { actor: Actor };\n  }>().post("/payments", h);'],
    ["middleware link", 'return new Hono<Env>()\n    .use("/payments", mw)\n    .post("/payments", h);'],
    ["app middleware link", 'const app = new Hono();\napp.use("/payments", mw).post("/payments", h);\nreturn app;'],
  ])("discovers chained Hono mutation routes on a %s chain", async (_shape, source) => {
    const root = createTempRepo();
    writeFileSync(path.join(root, "bounded-contexts", "checkout", "api.ts"), "", "utf8");
    writeFileSync(
      path.join(root, "bounded-contexts", "checkout", "features", "sessions", "api", "route.ts"),
      [`import { Hono } from "hono";`, "export function sessionRoutes() {", `  ${source}`, "}", ""].join("\n"),
      "utf8",
    );

    const surfaces = await collectMutationConsistencySurfaces({
      repoRoot: root,
      contextManifests: createContextManifest(root),
    });
    expect(surfaces.map((surface) => surface.id)).toContain(
      "api-route:bounded-contexts/checkout/features/sessions/api/route.ts:POST /payments",
    );
  });

  it("keeps statement-form routes whose handler call-end scan cannot close", async () => {
    const root = createTempRepo();
    writeFileSync(path.join(root, "bounded-contexts", "checkout", "api.ts"), "", "utf8");
    writeFileSync(
      path.join(root, "bounded-contexts", "checkout", "features", "sessions", "api", "route.ts"),
      [
        'import { Hono } from "hono";',
        "const app = new Hono();",
        `app.post("/payments", async (c) => c.text(String(c.req.query("q")).replace(/'/g, "")));`,
        "",
      ].join("\n"),
      "utf8",
    );
    const surfaces = await collectMutationConsistencySurfaces({
      repoRoot: root,
      contextManifests: createContextManifest(root),
    });
    expect(surfaces.map((surface) => surface.id)).toContain(
      "api-route:bounded-contexts/checkout/features/sessions/api/route.ts:POST /payments",
    );
  });

  it("walks every link of a multi-link Hono chain", async () => {
    const root = createTempRepo();
    writeFileSync(
      path.join(root, "bounded-contexts", "checkout", "api.ts"),
      [
        'import { Hono } from "hono";',
        "export function buildCheckoutApi() {",
        "  const app = new Hono();",
        '  return app\n    .route("/account", sessionRoutes())\n    .route("/ops", sessionRoutes());',
        "}",
        "",
      ].join("\n"),
      "utf8",
    );
    writeFileSync(
      path.join(root, "bounded-contexts", "checkout", "features", "sessions", "api", "route.ts"),
      [
        'import { Hono } from "hono";',
        "export function sessionRoutes() {",
        "  return new Hono<CheckoutEnv>()",
        '    .post("/payments", async (c) => {',
        "      const body = parse(await c.req.json());",
        "      return c.json({ id: create(body) });",
        "    })",
        '    .get("/checkout-sessions/:sessionId", async (c) => c.json(load(c.req.param("sessionId"))))',
        "    .delete(",
        '      "/payments/:id",',
        "      async (c) => c.json({}),",
        "    );",
        "}",
        "",
      ].join("\n"),
      "utf8",
    );

    const contextManifests = createContextManifest(root);
    const indexes = collectReadAfterWriteRouteIndexes(contextManifests);
    expect([...indexes.apiRoutePathsByContext.get("checkout")]).toEqual(
      expect.arrayContaining(["/account/checkout-sessions/:sessionId", "/ops/checkout-sessions/:sessionId"]),
    );
    const surfaces = await collectMutationConsistencySurfaces({ repoRoot: root, contextManifests });
    expect(surfaces.map((surface) => surface.id)).toEqual(
      expect.arrayContaining([
        "api-route:bounded-contexts/checkout/features/sessions/api/route.ts:POST /payments",
        "api-route:bounded-contexts/checkout/features/sessions/api/route.ts:DELETE /payments/:id",
      ]),
    );
  });

  it("ignores get and post calls whose chain is not rooted at a Hono app", async () => {
    const root = createTempRepo();
    writeFileSync(
      path.join(root, "bounded-contexts", "checkout", "features", "sessions", "api", "route.ts"),
      ['new URLSearchParams(query).get("a");', 'clients.api.post("/v1/x", body);', 'cache.get("/k");', ""].join("\n"),
      "utf8",
    );
    const indexes = collectReadAfterWriteRouteIndexes(createContextManifest(root));
    const surfaces = await collectMutationConsistencySurfaces({
      repoRoot: root,
      contextManifests: createContextManifest(root),
    });
    const checkoutPaths = [...indexes.apiRoutePathsByContext.get("checkout")];
    expect(checkoutPaths.filter((routePath) => /\/(?:a|k|v1\/x)$/.test(routePath))).toEqual([]);
    expect(surfaces.filter((surface) => surface.kind === "api-route")).toEqual([]);
  });

  it("fails when a helper-using route is missing inventory coverage", async () => {
    const root = createTempRepo();
    writeRoute(root, "bounded-contexts/checkout/routes/checkout-start.tsx", ["appendFreshWriteToken"]);
    writeRoute(root, "bounded-contexts/checkout/routes/checkout-session.tsx", ["loadFreshlyWrittenResource"]);

    const result = await validate(
      root,
      createContextManifest(root, {
        readAfterWriteRouteInventory: [],
      }),
    );

    expect(result.violations).toContain(
      "bounded-contexts/checkout/routes/checkout-start.tsx: fresh-write helper(s) appendFreshWriteToken on route 'buy-checkout-readiness' must be declared in readAfterWriteRouteInventory or an exception",
    );
  });

  it("fails when semantic handoff helper usage is missing inventory coverage", async () => {
    const root = createTempRepo();
    writeRoute(root, "bounded-contexts/checkout/routes/checkout-start.tsx", ["appendPostWriteHandoff"]);
    writeRoute(root, "bounded-contexts/checkout/routes/checkout-session.tsx", ["loadFreshlyWrittenResource"]);

    const result = await validate(
      root,
      createContextManifest(root, {
        readAfterWriteRouteInventory: [],
      }),
    );

    expect(result.violations).toContain(
      "bounded-contexts/checkout/routes/checkout-start.tsx: fresh-write helper(s) appendPostWriteHandoff on route 'buy-checkout-readiness' must be declared in readAfterWriteRouteInventory or an exception",
    );
  });

  it("fails when semantic handoff helper coverage omits the portable receipt declaration", async () => {
    const root = createTempRepo();
    writeRoute(root, "bounded-contexts/checkout/routes/checkout-start.tsx", ["appendPostWriteHandoff"]);
    writeRoute(root, "bounded-contexts/checkout/routes/checkout-session.tsx", [
      "loadFreshlyWrittenResource",
      "evaluatePostWriteHandoff",
    ]);

    const result = await validate(
      root,
      createContextManifest(root, {
        readAfterWriteRouteInventory: [
          {
            id: "checkout.session-start-to-detail",
            owner: "checkout",
            risk: "critical",
            freshnessSlo: {
              flowClass: "critical-customer-handoff",
              p95Ms: 1000,
              p99Ms: 2250,
            },
            source: {
              routeId: "buy-checkout-readiness",
              helperUses: ["appendPostWriteHandoff"],
            },
            destination: {
              routeId: "buy-checkout-session",
              apiContextName: "checkout",
              apiRoutePath: "/account/checkout-sessions/:sessionId",
              readModelTables: ["checkout_session_pages"],
              helperUses: ["loadFreshlyWrittenResource", "evaluatePostWriteHandoff"],
              postWriteHandoffs: [semanticSessionHandoff()],
              transientRecovery: recovery(["refreshable-catching-up", "pending-projection"]),
            },
          },
        ],
      }),
    );

    expect(result.violations).toContain(
      "bounded-contexts/checkout/context.json readAfterWriteRouteInventory[0]: source.postWriteHandoffs must declare portable handoff receipts when using appendPostWriteHandoff",
    );
  });

  it("fails when semantic handoff receipt declarations do not match the portable contract", async () => {
    const root = createTempRepo();
    writeRoute(root, "bounded-contexts/checkout/routes/checkout-start.tsx", ["appendPostWriteHandoff"]);
    writeRoute(root, "bounded-contexts/checkout/routes/checkout-session.tsx", [
      "loadFreshlyWrittenResource",
      "evaluatePostWriteHandoff",
    ]);

    const result = await validate(
      root,
      createContextManifest(root, {
        readAfterWriteRouteInventory: [
          {
            id: "checkout.session-start-to-detail",
            owner: "checkout",
            risk: "critical",
            freshnessSlo: {
              flowClass: "critical-customer-handoff",
              p95Ms: 1000,
              p99Ms: 2250,
            },
            source: {
              routeId: "buy-checkout-readiness",
              helperUses: ["appendPostWriteHandoff"],
              postWriteHandoffs: [
                semanticSessionHandoff({
                  kind: "checkout cart add line",
                  expectation: "cart-has-line",
                  payload: "line-id",
                }),
              ],
            },
            destination: {
              routeId: "buy-checkout-session",
              apiContextName: "checkout",
              apiRoutePath: "/account/checkout-sessions/:sessionId",
              readModelTables: ["checkout_session_pages"],
              helperUses: ["loadFreshlyWrittenResource", "evaluatePostWriteHandoff"],
              postWriteHandoffs: [semanticSessionHandoff()],
              transientRecovery: recovery(["refreshable-catching-up", "pending-projection"]),
            },
          },
        ],
      }),
    );

    expect(result.violations).toEqual(
      expect.arrayContaining([
        "bounded-contexts/checkout/context.json readAfterWriteRouteInventory[0]: source.postWriteHandoffs[0] contains unsupported field(s): payload",
        "bounded-contexts/checkout/context.json readAfterWriteRouteInventory[0]: source.postWriteHandoffs[0].kind must use portable handoff text",
        "bounded-contexts/checkout/context.json readAfterWriteRouteInventory[0]: source.postWriteHandoffs[0].expectation must be one of collection-non-empty, resource-absent, resource-present, resource-updated",
      ]),
    );
  });

  it("fails when semantic handoff receipt declarations omit route-read binding evidence", async () => {
    const root = createTempRepo();
    writeRoute(root, "bounded-contexts/checkout/routes/checkout-start.tsx", ["appendPostWriteHandoff"]);
    writeRoute(root, "bounded-contexts/checkout/routes/checkout-session.tsx", [
      "loadFreshlyWrittenResource",
      "evaluatePostWriteHandoff",
    ]);

    const result = await validate(
      root,
      createContextManifest(root, {
        readAfterWriteRouteInventory: [
          {
            id: "checkout.session-start-to-detail",
            owner: "checkout",
            risk: "critical",
            freshnessSlo: {
              flowClass: "critical-customer-handoff",
              p95Ms: 1000,
              p99Ms: 2250,
            },
            source: {
              routeId: "buy-checkout-readiness",
              helperUses: ["appendPostWriteHandoff"],
              postWriteHandoffs: [semanticSessionHandoff({ actorOwnership: "" })],
            },
            destination: {
              routeId: "buy-checkout-session",
              apiContextName: "checkout",
              apiRoutePath: "/account/checkout-sessions/:sessionId",
              readModelTables: ["checkout_session_pages"],
              helperUses: ["loadFreshlyWrittenResource", "evaluatePostWriteHandoff"],
              postWriteHandoffs: [
                semanticSessionHandoff({
                  destinationRead: {
                    apiContextName: "marketplace",
                    apiRoutePath: "/account/cart",
                    readModelTables: ["checkout_cart_line_pages"],
                  },
                }),
              ],
              transientRecovery: "temporary checkout recovery from projection lag or unmet semantic handoff",
            },
          },
        ],
      }),
    );

    expect(result.violations).toEqual(
      expect.arrayContaining([
        "bounded-contexts/checkout/context.json readAfterWriteRouteInventory[0]: source.postWriteHandoffs[0].actorOwnership must describe the actor/account ownership guard",
        "bounded-contexts/checkout/context.json readAfterWriteRouteInventory[0]: destination.postWriteHandoffs[0].destinationRead.apiContextName must match destination.apiContextName",
        "bounded-contexts/checkout/context.json readAfterWriteRouteInventory[0]: destination.postWriteHandoffs[0].destinationRead.apiRoutePath must match destination.apiRoutePath",
        "bounded-contexts/checkout/context.json readAfterWriteRouteInventory[0]: destination.postWriteHandoffs[0].destinationRead.readModelTables includes 'checkout_cart_line_pages' not declared by destination.readModelTables",
      ]),
    );
  });

  it("fails when production code writes raw postWriteHandoff metadata without the shared response helper", async () => {
    const root = createTempRepo();
    writeRoute(root, "bounded-contexts/checkout/routes/checkout-start.tsx", ["appendFreshWriteToken"]);
    writeRoute(root, "bounded-contexts/checkout/routes/checkout-session.tsx", ["loadFreshlyWrittenResource"]);
    mkdirSync(path.join(root, "bounded-contexts", "checkout", "support", "request-support"), { recursive: true });
    writeFileSync(
      path.join(root, "bounded-contexts", "checkout", "support", "request-support", "raw-handoff.ts"),
      [
        "export function unsafeHandoff(path) {",
        "  const url = new URL(path, 'https://chase-sets.local');",
        "  url.searchParams.set('postWriteHandoff', '{}');",
        "  return url.pathname + url.search;",
        "}",
        "",
      ].join("\n"),
      "utf8",
    );

    const result = await validate(root, createContextManifest(root));

    expect(result.violations).toContain(
      "bounded-contexts/checkout/support/request-support/raw-handoff.ts: raw postWriteHandoff query metadata is not allowed; use appendPostWriteHandoff",
    );
  });

  it("fails when a mutating route action lacks mutation consistency classification", async () => {
    const root = createTempRepo();
    writeRoute(root, "bounded-contexts/checkout/routes/checkout-start.tsx", ["appendFreshWriteToken"]);
    writeRoute(root, "bounded-contexts/checkout/routes/checkout-session.tsx", ["loadFreshlyWrittenResource"]);
    writeFileSync(
      path.join(root, "bounded-contexts", "checkout", "routes", "unclassified.tsx"),
      ["export async function action() {", "  return null;", "}", ""].join("\n"),
      "utf8",
    );

    const result = await validate(root, createContextManifest(root));

    expect(result.violations).toContain(
      "bounded-contexts/checkout/routes/unclassified.tsx: mutating route-action is unclassified; add mutationConsistencyInventory with strategy proof",
    );
  });

  it("fails when a fresh-read route action lacks a declared afterWrite receipt source", async () => {
    const root = createTempRepo();
    writeBareRedirectAction(root, "bounded-contexts/checkout/routes/checkout-start.tsx");
    writeRoute(root, "bounded-contexts/checkout/routes/checkout-session.tsx", ["loadFreshlyWrittenResource"]);

    const result = await validate(
      root,
      createContextManifest(root, {
        readAfterWriteRouteInventory: [
          {
            id: "checkout.session-start-to-detail",
            owner: "checkout",
            risk: "critical",
            source: {
              routeId: "buy-checkout-readiness",
            },
            destination: {
              routeId: "buy-checkout-session",
              apiContextName: "checkout",
              apiRoutePath: "/account/checkout-sessions/:sessionId",
              readModelTables: ["checkout_session_pages"],
              helperUses: ["loadFreshlyWrittenResource"],
              transientRecovery: recovery("refreshable-catching-up"),
            },
          },
        ],
      }),
    );

    expect(result.violations).toContain(
      "bounded-contexts/checkout/routes/checkout-start.tsx: fresh-read route action 'buy-checkout-readiness' redirects to projection-backed destination 'checkout./account/checkout-sessions/:sessionId' without a declared afterWrite receipt source; use navigateAfterWrite or appendFreshWriteToken on the redirect/redirectDocument and cover it in readAfterWriteRouteInventory, or classify the mutation with a non-fresh-read mutationConsistencyInventory strategy and proof. See docs/architecture/read-after-write-route-author-checklist.md",
    );
  });

  it("accepts a fresh-read route action with a declared default-safe receipt source", async () => {
    const root = createTempRepo();
    writeRoute(root, "bounded-contexts/checkout/routes/checkout-start.tsx", ["navigateAfterWrite"]);
    writeRoute(root, "bounded-contexts/checkout/routes/checkout-session.tsx", ["loadFreshlyWrittenResource"]);

    const result = await validate(
      root,
      createContextManifest(root, {
        readAfterWriteRouteInventory: [
          {
            id: "checkout.session-start-to-detail",
            owner: "checkout",
            risk: "critical",
            freshnessSlo: {
              flowClass: "critical-customer-handoff",
              p95Ms: 1000,
              p99Ms: 2250,
            },
            source: {
              routeId: "buy-checkout-readiness",
              helperUses: ["navigateAfterWrite"],
            },
            destination: {
              routeId: "buy-checkout-session",
              apiContextName: "checkout",
              apiRoutePath: "/account/checkout-sessions/:sessionId",
              readModelTables: ["checkout_session_pages"],
              helperUses: ["loadFreshlyWrittenResource"],
              transientRecovery: recovery("refreshable-catching-up"),
            },
          },
        ],
      }),
    );

    expect(result.violations).toEqual([]);
  });

  it("does not require afterWrite receipt sources for non-fresh-read route action strategies", async () => {
    const root = createTempRepo();
    writeRoute(root, "bounded-contexts/checkout/routes/checkout-start.tsx", ["appendFreshWriteToken"]);
    writeRoute(root, "bounded-contexts/checkout/routes/checkout-session.tsx", ["loadFreshlyWrittenResource"]);
    writeBareRedirectAction(root, "bounded-contexts/checkout/routes/snapshot.tsx");

    const manifest = createContextManifest(root);
    manifest.get("bounded-contexts/checkout").manifest.mutationConsistencyInventory.push({
      id: "checkout.snapshot-route",
      owner: "checkout",
      risk: "important",
      strategy: "snapshot-return",
      surfaces: ["route-action:bounded-contexts/checkout/routes/snapshot.tsx"],
      visibleDestination: {
        description: "The action response carries the committed checkout snapshot without a projection read.",
      },
      proof: {
        authoritativeResponse: "The action returns the command result snapshot and does not navigate to a read model.",
        tests: ["bounded-contexts/checkout/routes/checkout-session-loader.test.ts"],
      },
    });

    const result = await validate(root, manifest);

    expect(result.violations).toEqual([]);
  });

  it("fails when a new discovered mutation surface is added to the frozen baseline", async () => {
    const root = createTempRepo();
    writeRoute(root, "bounded-contexts/checkout/routes/checkout-start.tsx", ["appendFreshWriteToken"]);
    writeRoute(root, "bounded-contexts/checkout/routes/checkout-session.tsx", ["loadFreshlyWrittenResource"]);
    writeFileSync(
      path.join(root, "bounded-contexts", "checkout", "routes", "unclassified.tsx"),
      ["export async function action() {", "  return null;", "}", ""].join("\n"),
      "utf8",
    );
    writeMutationBaseline(root, ["route-action:bounded-contexts/checkout/routes/unclassified.tsx"]);

    const result = await validate(root, createContextManifest(root), { frozenBaselineSurfaces: new Set() });

    expect(result.violations).toContain(
      "scripts/check-structure/mutation-consistency-baseline.json: mutation baseline surface 'route-action:bounded-contexts/checkout/routes/unclassified.tsx' is not in the frozen #1809 baseline; classify the surface in mutationConsistencyInventory instead of adding migration debt",
    );
  });

  it("allows existing frozen baseline rows to cover migration debt until they are burned down", async () => {
    const root = createTempRepo();
    writeRoute(root, "bounded-contexts/checkout/routes/checkout-start.tsx", ["appendFreshWriteToken"]);
    writeRoute(root, "bounded-contexts/checkout/routes/checkout-session.tsx", ["loadFreshlyWrittenResource"]);
    writeFileSync(
      path.join(root, "bounded-contexts", "checkout", "routes", "unclassified.tsx"),
      ["export async function action() {", "  return null;", "}", ""].join("\n"),
      "utf8",
    );
    writeMutationBaseline(root, ["route-action:bounded-contexts/checkout/routes/unclassified.tsx"]);

    const result = await validate(root, createContextManifest(root), {
      frozenBaselineSurfaces: new Set(["route-action:bounded-contexts/checkout/routes/unclassified.tsx"]),
    });

    expect(result.violations).toEqual([]);
    expect(result.mutationRows).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: "route-action:bounded-contexts/checkout/routes/unclassified.tsx",
          strategy: "migration",
          issueOrException: "#1809",
        }),
      ]),
    );
  });

  it("allows the baseline to shrink without changing the frozen baseline", async () => {
    const root = createTempRepo();
    writeRoute(root, "bounded-contexts/checkout/routes/checkout-start.tsx", ["appendFreshWriteToken"]);
    writeRoute(root, "bounded-contexts/checkout/routes/checkout-session.tsx", ["loadFreshlyWrittenResource"]);
    writeMutationBaseline(root, []);

    const result = await validate(root, createContextManifest(root), {
      frozenBaselineSurfaces: new Set(["route-action:bounded-contexts/checkout/routes/removed.tsx"]),
    });

    expect(result.violations).toEqual([]);
  });

  it("still fails when a baseline row no longer maps to discovered code", async () => {
    const root = createTempRepo();
    writeRoute(root, "bounded-contexts/checkout/routes/checkout-start.tsx", ["appendFreshWriteToken"]);
    writeRoute(root, "bounded-contexts/checkout/routes/checkout-session.tsx", ["loadFreshlyWrittenResource"]);
    writeMutationBaseline(root, ["route-action:bounded-contexts/checkout/routes/removed.tsx"]);

    const result = await validate(root, createContextManifest(root), {
      frozenBaselineSurfaces: new Set(["route-action:bounded-contexts/checkout/routes/removed.tsx"]),
    });

    expect(result.violations).toContain(
      "scripts/check-structure/mutation-consistency-baseline.json: stale mutation baseline surface 'route-action:bounded-contexts/checkout/routes/removed.tsx' was not discovered",
    );
  });

  it("accepts declared optimistic-with-correction mutations with reconciliation proof", async () => {
    const root = createTempRepo();
    writeRoute(root, "bounded-contexts/checkout/routes/checkout-start.tsx", ["appendFreshWriteToken"]);
    writeRoute(root, "bounded-contexts/checkout/routes/checkout-session.tsx", ["loadFreshlyWrittenResource"]);
    writeFileSync(
      path.join(root, "bounded-contexts", "checkout", "routes", "cart.tsx"),
      ["export async function action() {", "  return null;", "}", ""].join("\n"),
      "utf8",
    );

    const manifest = createContextManifest(root);
    manifest.get("bounded-contexts/checkout").manifest.mutationConsistencyInventory.push({
      id: "checkout.cart-quantity",
      owner: "checkout",
      risk: "important",
      strategy: "optimistic-with-correction",
      surfaces: ["route-action:bounded-contexts/checkout/routes/cart.tsx"],
      visibleDestination: {
        routeId: "account-cart",
        description:
          "Cart quantity and subtotal are updated optimistically, then reconciled from the authoritative cart read.",
      },
      proof: {
        correction: "The route revalidates after submit and rolls back to server quantity on mismatch.",
        tests: ["bounded-contexts/checkout/routes/account-cart-route.test.ts"],
      },
    });

    const result = await validate(root, manifest);

    expect(result.violations).toEqual([]);
  });

  it("fails when optimistic-with-correction proof fields are missing", async () => {
    const root = createTempRepo();
    writeRoute(root, "bounded-contexts/checkout/routes/checkout-start.tsx", ["appendFreshWriteToken"]);
    writeRoute(root, "bounded-contexts/checkout/routes/checkout-session.tsx", ["loadFreshlyWrittenResource"]);
    writeFileSync(
      path.join(root, "bounded-contexts", "checkout", "routes", "cart.tsx"),
      ["export async function action() {", "  return null;", "}", ""].join("\n"),
      "utf8",
    );

    const manifest = createContextManifest(root);
    manifest.get("bounded-contexts/checkout").manifest.mutationConsistencyInventory.push({
      id: "checkout.cart-quantity",
      owner: "checkout",
      risk: "important",
      strategy: "optimistic-with-correction",
      surfaces: ["route-action:bounded-contexts/checkout/routes/cart.tsx"],
      visibleDestination: {
        routeId: "account-cart",
      },
    });

    const result = await validate(root, manifest);

    expect(result.violations).toContain(
      "bounded-contexts/checkout/context.json mutationConsistencyInventory[1]: optimistic-with-correction requires visibleDestination.description",
    );
    expect(result.violations).toContain(
      "bounded-contexts/checkout/context.json mutationConsistencyInventory[1]: optimistic-with-correction requires proof.correction",
    );
    expect(result.violations).toContain(
      "bounded-contexts/checkout/context.json mutationConsistencyInventory[1]: optimistic-with-correction requires proof.tests",
    );
  });

  it("accepts realtime-correction mutations with fallback proof", async () => {
    const root = createTempRepo();
    writeRoute(root, "bounded-contexts/checkout/routes/checkout-start.tsx", ["appendFreshWriteToken"]);
    writeRoute(root, "bounded-contexts/checkout/routes/checkout-session.tsx", ["loadFreshlyWrittenResource"]);
    writeFileSync(
      path.join(root, "bounded-contexts", "checkout", "features", "sessions", "api", "commands.ts"),
      [
        'import { Hono } from "hono";',
        "export function commands() {",
        "  const app = new Hono();",
        '  app.post("/checkout-sessions/:sessionId/realtime-refresh", async (c) => c.json({ ok: true }));',
        "  return app;",
        "}",
        "",
      ].join("\n"),
      "utf8",
    );

    const manifest = createContextManifest(root);
    manifest.get("bounded-contexts/checkout").manifest.mutationConsistencyInventory.push({
      id: "checkout.session-realtime-refresh",
      owner: "checkout",
      risk: "important",
      strategy: "realtime-correction",
      surfaces: [
        "api-route:bounded-contexts/checkout/features/sessions/api/commands.ts:POST /checkout-sessions/:sessionId/realtime-refresh",
      ],
      visibleDestination: {
        description: "Checkout session realtime panel updates from a patch stream.",
      },
      proof: {
        fallback: "The route reloads the session when the realtime channel is unavailable.",
        tests: ["bounded-contexts/checkout/routes/checkout-session-loader.test.ts"],
      },
    });

    const result = await validate(root, manifest);

    expect(result.violations).toEqual([]);
  });

  it("accepts non-user-visible classifications with dated remediation evidence", async () => {
    const root = createTempRepo();
    writeRoute(root, "bounded-contexts/checkout/routes/checkout-start.tsx", ["appendFreshWriteToken"]);
    writeRoute(root, "bounded-contexts/checkout/routes/checkout-session.tsx", ["loadFreshlyWrittenResource"]);
    writeFileSync(
      path.join(root, "bounded-contexts", "checkout", "features", "sessions", "api", "webhook.ts"),
      [
        'import { Hono } from "hono";',
        "export function webhook() {",
        "  const app = new Hono();",
        '  app.post("/provider/webhook", async (c) => c.json({ ok: true }));',
        "  return app;",
        "}",
        "",
      ].join("\n"),
      "utf8",
    );

    const manifest = createContextManifest(root);
    manifest.get("bounded-contexts/checkout").manifest.mutationConsistencyInventory.push({
      id: "checkout.provider-webhook",
      owner: "checkout",
      risk: "internal",
      strategy: "non-user-visible",
      surfaces: ["api-route:bounded-contexts/checkout/features/sessions/api/webhook.ts:POST /provider/webhook"],
      exception: {
        owner: "checkout",
        reason: "Provider webhook has no immediate browser-visible destination.",
        reviewBy: "2026-07-31",
        issue: "#1809",
      },
    });

    const result = await validate(root, manifest);

    expect(result.violations).toEqual([]);
  });

  it("fails when a readFreshnessRoutes dependency points at an unowned table", async () => {
    const root = createTempRepo();
    writeRoute(root, "bounded-contexts/checkout/routes/checkout-start.tsx", ["appendFreshWriteToken"]);
    writeRoute(root, "bounded-contexts/checkout/routes/checkout-session.tsx", ["loadFreshlyWrittenResource"]);

    const result = await validate(
      root,
      createContextManifest(root, {
        apiMounts: [
          {
            mountPath: "/api/marketplace",
            kind: "primary",
            requiresAuth: true,
            readFreshnessRoutes: [
              {
                routePath: "/account/checkout-sessions/:sessionId",
                methods: ["GET", "HEAD"],
                dependencies: [{ readModelTable: "missing_session_pages" }],
              },
            ],
          },
        ],
      }),
    );

    expect(result.violations).toContain(
      "bounded-contexts/checkout/context.json apiMounts[0] readFreshnessRoutes[0] dependencies[0]: readModelTable 'checkout.missing_session_pages' is not owned by a declared projection group",
    );
  });

  it("fails when inventory claims a loader helper the destination route module does not use", async () => {
    const root = createTempRepo();
    writeRoute(root, "bounded-contexts/checkout/routes/checkout-start.tsx", ["appendFreshWriteToken"]);
    writeFileSync(
      path.join(root, "bounded-contexts", "checkout", "routes", "checkout-session.tsx"),
      ["export async function loader() {", "  return { ok: true };", "}", ""].join("\n"),
      "utf8",
    );

    const result = await validate(root, createContextManifest(root));

    expect(result.violations).toContain(
      "bounded-contexts/checkout/context.json readAfterWriteRouteInventory[0]: destination.helperUses claims 'loadFreshlyWrittenResource' on route 'buy-checkout-session' but no production route module for that route uses it",
    );
  });

  describe("metadata-only hosts", () => {
    const metadataOnly = { metadataOnlyHosts: ["marketplace-web"] };

    it("defaults to the shared metadata-only host list", () => {
      expect(METADATA_ONLY_WEB_HOSTS).toEqual(["marketplace-web", "public-web"]);
      const root = createTempRepo();
      const indexes = collectReadAfterWriteRouteIndexes(createContextManifest(root));
      expect([...indexes.metadataOnlyRouteIds].sort()).toEqual(["buy-checkout-readiness", "buy-checkout-session"]);
      expect(
        collectReadAfterWriteRouteIndexes(createContextManifest(root), undefined, { metadataOnlyHosts: [] })
          .metadataOnlyRouteIds.size,
      ).toBe(0);
    });

    it("skips helper claims on routes only a metadata-only host contributes", async () => {
      const root = createTempRepo();
      for (const file of ["checkout-start.tsx", "checkout-session.tsx"]) {
        writeFileSync(
          path.join(root, "bounded-contexts", "checkout", "routes", file),
          ["export async function loader() {", "  return { ok: true };", "}", ""].join("\n"),
          "utf8",
        );
      }
      const unclaimed = (violations) =>
        violations.filter((violation) => violation.includes("but no production route module"));

      const checked = await validate(root, createContextManifest(root));
      const skipped = await validate(root, createContextManifest(root), metadataOnly);

      expect(unclaimed(checked.violations).length).toBeGreaterThan(0);
      expect(unclaimed(skipped.violations)).toEqual([]);
    });
    it("still checks helper claims on a route that another host serves with a module", async () => {
      const root = createTempRepo();
      writeRoute(root, "bounded-contexts/checkout/routes/checkout-start.tsx", ["appendFreshWriteToken"]);
      writeFileSync(
        path.join(root, "bounded-contexts", "checkout", "routes", "checkout-session.tsx"),
        ["export async function loader() {", "  return { ok: true };", "}", ""].join("\n"),
        "utf8",
      );
      const contextManifests = createContextManifest(root);
      const { manifest } = contextManifests.get("bounded-contexts/checkout");
      manifest.deployableContributions = [
        { deployable: "marketplace-web", routes: [manifest.deployableContributions[0].routes[0]] },
        { deployable: "admin-web", routes: [manifest.deployableContributions[0].routes[1]] },
      ];

      const result = await validate(root, contextManifests, metadataOnly);

      expect(result.violations).toContain(
        "bounded-contexts/checkout/context.json readAfterWriteRouteInventory[0]: destination.helperUses claims 'loadFreshlyWrittenResource' on route 'buy-checkout-session' but no production route module for that route uses it",
      );
    });
  });

  it("fails when a file-level exception claims a helper the file does not use", async () => {
    const root = createTempRepo();
    writeRoute(root, "bounded-contexts/checkout/routes/checkout-start.tsx", ["appendFreshWriteToken"]);
    writeFileSync(
      path.join(root, "bounded-contexts", "checkout", "routes", "checkout-session.tsx"),
      ["export async function loader() {", "  return { ok: true };", "}", ""].join("\n"),
      "utf8",
    );
    mkdirSync(path.join(root, "bounded-contexts", "checkout", "support"), { recursive: true });
    writeFileSync(
      path.join(root, "bounded-contexts", "checkout", "support", "forwarding.ts"),
      ["export function forward() {", "  return null;", "}", ""].join("\n"),
      "utf8",
    );

    const result = await validate(
      root,
      createContextManifest(root, {
        apiMounts: [
          {
            mountPath: "/api/marketplace",
            kind: "primary",
            requiresAuth: true,
            readFreshnessRoutes: [],
          },
        ],
        readAfterWriteRouteInventory: [
          {
            id: "checkout.token-carrier",
            owner: "checkout",
            risk: "important",
            source: {
              routeId: "buy-checkout-readiness",
              helperUses: ["appendFreshWriteToken"],
            },
            destination: {
              routeId: "buy-checkout-session",
              transientRecovery: recovery("terminal-failure"),
            },
            exception: {
              status: "not-post-write-read",
              owner: "checkout",
              reviewBy: "2026-07-31",
              reason: "This context only carries the token to another owning destination.",
              files: ["bounded-contexts/checkout/support/forwarding.ts"],
              helperUses: ["appendFreshWriteToken"],
            },
          },
        ],
      }),
    );

    expect(result.violations).toContain(
      "bounded-contexts/checkout/context.json readAfterWriteRouteInventory[0]: exception.helperUses claims 'appendFreshWriteToken' for file 'bounded-contexts/checkout/support/forwarding.ts' but the file does not use it",
    );
  });

  it("fails when an accepted helper exception lacks a current remediation issue", async () => {
    const root = createTempRepo();
    writeRoute(root, "bounded-contexts/checkout/routes/checkout-start.tsx", ["appendFreshWriteToken"]);
    writeRoute(root, "bounded-contexts/checkout/routes/checkout-session.tsx", ["loadFreshlyWrittenResource"]);

    const result = await validate(
      root,
      createContextManifest(root, {
        readAfterWriteRouteInventory: [
          {
            id: "checkout.cart-self-refresh",
            owner: "checkout",
            risk: "important",
            source: {
              routeId: "buy-checkout-readiness",
              helperUses: ["appendFreshWriteToken"],
            },
            destination: {
              routeId: "buy-checkout-session",
              transientRecovery: recovery("action-required"),
            },
            exception: {
              status: "accepted",
              owner: "checkout",
              reviewBy: "2026-07-31",
              reason: "Self-refreshing cart projection migration is tracked by a stale closed issue.",
            },
          },
        ],
      }),
    );

    expect(result.violations).toContain(
      "bounded-contexts/checkout/context.json readAfterWriteRouteInventory[0]: accepted exceptions must reference a current remediation issue",
    );
  });

  it("fails when a freshness route is not referenced by inventory metadata", async () => {
    const root = createTempRepo();
    writeRoute(root, "bounded-contexts/checkout/routes/checkout-start.tsx", ["appendFreshWriteToken"]);
    writeRoute(root, "bounded-contexts/checkout/routes/checkout-session.tsx", ["loadFreshlyWrittenResource"]);

    const result = await validate(
      root,
      createContextManifest(root, {
        apiMounts: [
          {
            mountPath: "/api/marketplace",
            kind: "primary",
            requiresAuth: true,
            readFreshnessRoutes: [
              {
                routePath: "/account/checkout-sessions/:sessionId",
                methods: ["GET", "HEAD"],
                dependencies: [{ readModelTable: "checkout_session_pages" }],
              },
              {
                routePath: "/account/cart",
                methods: ["GET"],
                dependencies: [{ readModelTable: "checkout_session_pages" }],
              },
            ],
          },
        ],
      }),
    );

    expect(result.violations).toContain(
      "bounded-contexts/checkout/context.json: readFreshnessRoutes '/account/cart' must be referenced by readAfterWriteRouteInventory",
    );
  });

  it("fails when a freshness route does not match a discovered API route", async () => {
    const root = createTempRepo();
    writeRoute(root, "bounded-contexts/checkout/routes/checkout-start.tsx", ["appendFreshWriteToken"]);
    writeRoute(root, "bounded-contexts/checkout/routes/checkout-session.tsx", ["loadFreshlyWrittenResource"]);

    const result = await validate(
      root,
      createContextManifest(root, {
        apiMounts: [
          {
            mountPath: "/api/marketplace",
            kind: "primary",
            requiresAuth: true,
            readFreshnessRoutes: [
              {
                routePath: "/account/missing/:id",
                methods: ["GET"],
                dependencies: [{ readModelTable: "checkout_session_pages" }],
              },
            ],
          },
        ],
        readAfterWriteRouteInventory: [
          {
            id: "checkout.missing-route",
            owner: "checkout",
            risk: "critical",
            freshnessSlo: {
              flowClass: "critical-customer-handoff",
              p95Ms: 1000,
              p99Ms: 2250,
            },
            source: {
              routeId: "buy-checkout-readiness",
              helperUses: ["appendFreshWriteToken"],
            },
            destination: {
              routeId: "buy-checkout-session",
              apiContextName: "checkout",
              apiRoutePath: "/account/missing/:id",
              readModelTables: ["checkout_session_pages"],
              helperUses: ["loadFreshlyWrittenResource"],
              transientRecovery: recovery("refreshable-catching-up"),
            },
          },
        ],
      }),
    );

    expect(result.violations).toContain(
      "bounded-contexts/checkout/context.json apiMounts[0] readFreshnessRoutes[0]: routePath '/account/missing/:id' does not match a discovered GET/HEAD API route",
    );
  });
});
