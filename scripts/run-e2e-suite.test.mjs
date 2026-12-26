import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, posix } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, it, vi } from "vitest";
import * as channelsClient from "../bounded-contexts/channels/client.ts";
import {
  batchE2eSuiteIds,
  chromiumProbeCallerViolations,
  cortenAdminBrowserSelectedByChangedFile,
  cortenMarketplaceBrowserSelectedByChangedFile,
  e2eNoSuiteExclusionForChangedFile,
  e2eSuiteIdsForChangedFile,
  e2eSuites,
  estimatedE2eSuiteDurationSeconds,
  isE2eSpecFile,
  isRouteFile,
} from "./e2e-suites.mjs";
import { buildSuiteGrep, commandSuiteInvocation, parseSuiteArgs } from "./run-e2e-suite.mjs";
import * as suiteRegistry from "./e2e-suites.mjs";
import {
  TCGPLAYER_CONNECTOR_EXTENSION_ID,
  TCGPLAYER_CONNECTOR_EXTENSION_KEY,
  TCGPLAYER_CONNECTOR_REDIRECT_URI,
} from "../bounded-contexts/channels/features/connector-client/domain/identity.ts";

// admin-web's browser suites retired with it; the Corten Admin Browser Tests job runs the admin coverage.
function expectCortenAdmin(filePath) {
  expect(e2eSuiteIdsForChangedFile(filePath), filePath).toEqual([]);
  expect(cortenAdminBrowserSelectedByChangedFile(filePath), filePath).toBe(true);
}

function walkFiles(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const entryPath = join(dir, entry.name);
    return entry.isDirectory() ? walkFiles(entryPath) : [entryPath.replace(/\\/g, "/")];
  });
}

// Planner at the implementation base; expectations never come from the planner under test.
const PINNED_PLANNER_SHA = "4024691b0120fe169f79fa1f6dbbe3e0e314a07f";

async function importPinnedPlanner() {
  const source = execFileSync("git", ["show", `${PINNED_PLANNER_SHA}:scripts/e2e-suites.mjs`], {
    encoding: "utf8",
    timeout: 30_000,
  }).replace('"./lib/risk-policy-v1.mjs"', JSON.stringify(new URL("./lib/risk-policy-v1.mjs", import.meta.url).href));
  const directory = mkdtempSync(join(tmpdir(), "e2e-planner-baseline-"));
  try {
    const file = join(directory, "e2e-suites.mjs");
    writeFileSync(file, source);
    return await import(pathToFileURL(file).href);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

describe("unpaired connector extension batching", () => {
  const extension = "tcgplayer_connector_extension";
  const suitesIn = (batches) => batches.flatMap((batch) => batch.split(","));

  it("declares isolation on the registry entry and honors it without a suite literal in the planner", () => {
    expect(e2eSuites.filter((suite) => suite.unpaired === true).map(({ id }) => id)).toEqual([extension]);
    expect(estimatedE2eSuiteDurationSeconds(extension)).toBeGreaterThanOrEqual(1002);
    for (const { id } of e2eSuites) expect(batchE2eSuiteIds.toString()).not.toContain(id);
  });

  it.each([
    { name: "empty input", input: [], expected: [] },
    { name: "the extension only", input: [extension], expected: [extension] },
    { name: "a duplicated extension", input: [extension, extension], expected: [extension] },
    {
      name: "the reversed MCP pair",
      input: [extension, "platform_mcp_sdk"],
      expected: ["platform_mcp_sdk", extension],
    },
    {
      name: "a duplicated MCP pair",
      input: ["platform_mcp_sdk", extension, "platform_mcp_sdk", extension],
      expected: ["platform_mcp_sdk", extension],
    },
    {
      name: "the reversed agent and MCP selection",
      input: [extension, "agent_apps", "platform_mcp_sdk"],
      expected: ["platform_mcp_sdk,agent_apps", extension],
    },
    {
      name: "the other command suites",
      input: ["tcgplayer_operator_extension", extension, "platform_mcp_sdk"],
      expected: ["platform_mcp_sdk,tcgplayer_operator_extension", extension],
    },
  ])("batches $name", ({ input, expected }) => {
    expect(batchE2eSuiteIds(input)).toEqual(expected);
  });

  it.each(e2eSuites.map(({ id }) => id).filter((id) => id !== extension))(
    "keeps the connector extension alone beside %s in either order",
    (companion) => {
      for (const input of [
        [companion, extension],
        [extension, companion],
        [extension, companion, companion, extension],
      ]) {
        expect(batchE2eSuiteIds(input)).toEqual([companion, extension]);
      }
    },
  );

  it("keeps the connector extension alone in the full registered roster, reversed and duplicated", () => {
    const roster = ["platform_mcp_sdk", "agent_apps", extension, "tcgplayer_operator_extension"];
    expect([...roster].sort()).toEqual(e2eSuites.map(({ id }) => id).sort());
    for (const input of [roster, [...roster].reverse(), [...roster, ...roster]]) {
      expect(batchE2eSuiteIds(input)).toEqual([
        "platform_mcp_sdk",
        "agent_apps,tcgplayer_operator_extension",
        extension,
      ]);
    }
  });

  it.each([1, 2, 3, 8, 15, 16, 100])("never pairs the connector extension at batch size %i", (batchSize) => {
    const roster = e2eSuites.map(({ id }) => id);
    const batches = batchE2eSuiteIds([...roster].reverse(), batchSize);
    expect(batches.filter((batch) => batch.split(",").includes(extension))).toEqual([extension]);
    expect(suitesIn(batches).sort()).toEqual([...roster].sort());
    expect(batchE2eSuiteIds(roster, batchSize)).toEqual(batches);
  });

  it("dispatches each connector project alone, once, even beside other suites", () => {
    const legs = [`${extension}_authority`, `${extension}_restart_probe`];
    expect(suiteRegistry.batchBrowserE2eSuiteIds([extension, extension])).toEqual(legs);
    expect(suiteRegistry.batchBrowserE2eSuiteIds([extension, "platform_mcp_sdk"])).toEqual([
      "platform_mcp_sdk",
      ...legs,
    ]);
  });

  it("partitions the former Chromium selection by whole spec without dropping or repeating serial groups", async () => {
    vi.doMock("./lib/heavy-slot.mjs", () => ({ acquireHeavySlot: vi.fn() }));
    try {
      const { default: config } = await import("../deployables/tcgplayer-connector-extension/playwright.config.ts");
      expect(config).toMatchObject({ testDir: ".", fullyParallel: false, workers: 1, retries: 0 });
      const root = "deployables/tcgplayer-connector-extension/";
      const files = [...walkFiles(root + "e2e"), ...walkFiles(root + "__tests__")].map((file) =>
        file.slice(root.length),
      );
      const restart = "__tests__/extension-restart-probe-chromium.spec.ts";
      const original = files.filter((file) => posix.matchesGlob(file, "e2e/**/*.spec.ts") || file === restart);
      const [suite] = parseSuiteArgs([extension]);
      const legs = suiteRegistry.batchBrowserE2eSuiteIds([extension]).map((batch) => {
        const [leg] = parseSuiteArgs([batch]);
        expect(leg.requiresDisplay).toBe(true);
        const project = config.projects.find(({ name }) => leg.command.at(-1) === `--project=${name}`);
        expect(leg.command).toEqual([...suite.command, `--project=${project.name}`]);
        return files.filter((file) => posix.matchesGlob(file, project.testMatch));
      });
      expect(legs[0].length).toBeGreaterThan(0);
      expect(legs[1]).toEqual([restart]);
      expect(legs.flat().sort()).toEqual(original.sort());
      expect(new Set(legs.flat()).size).toBe(legs.flat().length);
    } finally {
      vi.doUnmock("./lib/heavy-slot.mjs");
    }
  });

  it("matches the pinned planner for small and near-complete selections and appends the extension alone", async () => {
    const pinned = await importPinnedPlanner();
    // The pinned roster still names the retired marketplace and admin suites; compare the suites registered now.
    const registered = new Set(e2eSuites.map(({ id }) => id));
    const companions = pinned.e2eSuites.map(({ id }) => id).filter((id) => id !== extension && registered.has(id));
    expect(companions).toHaveLength(2);
    const mismatches = [];
    let checked = 0;
    for (let mask = 0; mask < 2 ** companions.length; mask++) {
      const selected = companions.filter((_id, index) => (mask & (2 ** index)) !== 0);
      if (selected.length > 3 && selected.length < companions.length - 3) continue;
      checked++;
      const expected = pinned.batchE2eSuiteIds(selected);
      for (const [input, output] of [
        [selected, expected],
        [
          [...selected, extension],
          [...expected, extension],
        ],
      ]) {
        if (JSON.stringify(batchE2eSuiteIds(input)) !== JSON.stringify(output)) mismatches.push({ input, output });
      }
    }
    expect(checked).toBe(4);
    expect(mismatches).toEqual([]);
  });
});

describe("run e2e suite", () => {
  it("claims one playwright root before dispatching registered command suites through the production entrypoint", async () => {
    const events = [];
    const commandSuites = e2eSuites.filter((suite) => Array.isArray(suite.command));
    const argv = process.argv;
    vi.resetModules();
    vi.doMock("./lib/heavy-slot.mjs", () => ({
      acquireHeavySlot: (kind) => events.push({ admission: kind }),
    }));
    vi.doMock("./lib/process.mjs", async () => ({
      ...(await vi.importActual("./lib/process.mjs")),
      runCommand: async (command, args, options) => events.push({ command, args, options }),
    }));
    vi.doMock("./validate-responsive-evidence-artifacts.mjs", () => ({
      validateResponsiveEvidenceArtifacts: async (options) => {
        events.push({ artifacts: options });
        return { violations: [], expectedClaimIds: [], manifests: [] };
      },
    }));
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      process.argv = [
        process.execPath,
        fileURLToPath(new URL("./run-e2e-suite.mjs", import.meta.url)),
        "--",
        ...commandSuites.map((suite) => suite.id),
      ];
      await import("./run-e2e-suite.mjs");
      await vi.dynamicImportSettled();
      const rootDir = fileURLToPath(new URL("../", import.meta.url));
      const options = { cwd: rootDir, stdio: "inherit" };
      // Every registered suite is a command suite now, so no Playwright grep run or artifact check happens.
      expect(events).toEqual([
        { admission: "playwright" },
        ...commandSuites.map((suite) => ({ ...commandSuiteInvocation(suite), options })),
      ]);
    } finally {
      process.argv = argv;
      log.mockRestore();
      vi.doUnmock("./lib/heavy-slot.mjs");
      vi.doUnmock("./lib/process.mjs");
      vi.doUnmock("./validate-responsive-evidence-artifacts.mjs");
      vi.resetModules();
    }
  });

  it("provides a display for the headed Chromium command on Linux without changing package scripts", () => {
    const suite = e2eSuites.find((entry) => entry.id === "tcgplayer_connector_extension");
    const ordinary = commandSuiteInvocation(suite, "win32", {});
    expect(commandSuiteInvocation(suite, "linux", {})).toEqual({
      command: "xvfb-run",
      args: ["--auto-servernum", ordinary.command, ...ordinary.args],
    });
    expect(commandSuiteInvocation(suite, "linux", { DISPLAY: ":99" })).toEqual(ordinary);
    expect(commandSuiteInvocation({ ...suite, requiresDisplay: false }, "linux", {})).toEqual(ordinary);
  });
  it("pins the Chromium probe package to its root caller and kills the caller-removed mutant", () => {
    const packageJson = JSON.parse(readFileSync("deployables/tcgplayer-connector-extension/package.json", "utf8"));
    expect(chromiumProbeCallerViolations([{ packageJson }])).toEqual([]);
    expect(
      chromiumProbeCallerViolations(
        [{ packageJson }],
        e2eSuites.filter((suite) => suite.id !== "tcgplayer_connector_extension"),
      ),
    ).toEqual([
      "@chase-sets/app-tcgplayer-connector-extension test:chromium must have exactly one registered E2E command caller",
    ]);
    expect(e2eSuites.find((suite) => suite.id === "tcgplayer_connector_extension")?.command).toEqual([
      "--filter",
      "@chase-sets/app-tcgplayer-connector-extension",
      "run",
      "test:chromium",
    ]);
  });

  it("pins the product identity to the Channels client contract", () => {
    // The Move to Live names, the lane defaults, the recorded Staged qualification and the strict JSON reader
    // are what the founder's qualification probe shares with the product through its one Channels module.
    expect(Object.keys(channelsClient).sort()).toEqual([
      "TCGPLAYER_CONNECTOR_EXTENSION_ID",
      "TCGPLAYER_CONNECTOR_EXTENSION_KEY",
      "TCGPLAYER_CONNECTOR_REDIRECT_URI",
      "acknowledgeTcgplayerStagedImportHop",
      "assertConnectorRunSettlement",
      "assertTcgplayerOrderRecord",
      "buildConnectorManifest",
      "buildTcgplayerStagedImportEnvelope",
      "composeChannelOrderFulfillmentInbound",
      "composeChannelOrderFulfillmentReference",
      "composeTcgplayerOrderInbound",
      "composeTcgplayerOrderObservation",
      "createConnectorBackground",
      "createConnectorOperationCoordinator",
      "createConnectorRetentionStore",
      "createReadyToShipCanaryExecutor",
      "createRecordedTcgplayerMoveToLiveStage",
      "createTcgplayerLiveExportExecutor",
      "createTcgplayerScheduler",
      "createTcgplayerShipWithoutTrackingExecutor",
      "createTcgplayerStagedImportExecutor",
      "createTcgplayerStagedImportReleaseGate",
      "createTcgplayerTrackingWriteBackExecutor",
      "decodeTcgplayerMoveToLiveQualification",
      "decodeTcgplayerStagedImportFieldClassification",
      "decodeTcgplayerStagedImportQualification",
      "decodeTcgplayerStagedImportReadback",
      "deriveTcgplayerStagedImportReadbackVerdict",
      "isLiveExportAuthorityRequest",
      "measureStagedExportOnce",
      "parseStrictJson",
      "parseTcgplayerLiveMoveRead",
      "parseTcgplayerStagedImportReadback",
      "preflightTcgplayerStagedImport",
      "recordedTcgplayerStagedImportQualification",
      "stagedImportMembershipDigest",
      "stagedImportQualifiedReadPath",
      "tcgplayerLaneDefaults",
      "tcgplayerLiveExportAuthority",
      "tcgplayerLiveMoveMaxMembers",
      "tcgplayerLiveMoveReadbackCeilings",
      "tcgplayerMoveToLiveAcknowledgementMaxBytes",
      "tcgplayerMoveToLiveAdmittedFormKeys",
      "tcgplayerMoveToLiveAuthority",
      "tcgplayerMoveToLiveGrammarVersion",
      "tcgplayerMoveToLiveVisibilityCeilingMs",
      "tcgplayerOrderLimits",
      "tcgplayerSaleKey",
      "tcgplayerStagedImportCandidateClassification",
      "tcgplayerStagedImportGrammarVersion",
      "tcgplayerStagedImportReadbackLimits",
      "tcgplayerStagedImportRunSettlement",
      "translateOrderShippingType",
      "translateOrderStatus",
    ]);
    expect(channelsClient).toMatchObject({
      TCGPLAYER_CONNECTOR_EXTENSION_ID,
      TCGPLAYER_CONNECTOR_EXTENSION_KEY,
      TCGPLAYER_CONNECTOR_REDIRECT_URI,
    });
  });

  it("routes the Chromium probe package and owning Channels slice to the registered caller", () => {
    expect(e2eSuiteIdsForChangedFile("deployables/tcgplayer-connector-extension/src/background.ts")).toEqual([
      "tcgplayer_connector_extension",
    ]);
    expect(
      e2eSuiteIdsForChangedFile(
        "bounded-contexts/channels/features/connector-client/domain/derive-chrome-extension-id.ts",
      ),
    ).toEqual(["tcgplayer_connector_extension"]);
  });

  it("rejects missing and unknown suites", () => {
    expect(() => parseSuiteArgs([])).toThrow("Usage:");
    expect(() => parseSuiteArgs(["unknown_suite"])).toThrow("Unknown E2E suite 'unknown_suite'");
  });

  it("accepts comma-separated and positional suite ids", () => {
    const suites = parseSuiteArgs([
      "platform_mcp_sdk,agent_apps",
      "tcgplayer_operator_extension tcgplayer_connector_extension",
    ]);

    expect(suites.map((suite) => suite.id)).toEqual([
      "platform_mcp_sdk",
      "agent_apps",
      "tcgplayer_operator_extension",
      "tcgplayer_connector_extension",
    ]);
  });

  it("builds one Playwright grep expression for selected suites", () => {
    // No registered suite is a Playwright grep suite since admin-web retired, so synthetic entries stand in.
    expect(buildSuiteGrep([{ grep: "@synthetic-one" }, { grep: "@synthetic-two" }])).toBe(
      "@synthetic-one|@synthetic-two",
    );
  });

  it("selects the tagged responsive journeys in the existing Chromium suites", () => {
    const manifest = JSON.parse(
      readFileSync(
        new URL("../infrastructure/playwright-evidence/responsive-evidence-manifest.json", import.meta.url),
        "utf8",
      ),
    );
    // The admin's responsive journeys run in the Corten Admin Browser Tests job.
    const tablet = manifest.claims.find((claim) => claim.id === "tablet-import-review-bulk-actions");
    expect(tablet.file).toBe("deployables/corten-pilot/e2e/admin/catalog-integrations.spec.ts");
    expect(tablet.testTitle.split(" ")).toContain("@tablet");
    expectCortenAdmin(tablet.file);
    // The marketplace's responsive journeys run in the Corten Marketplace Browser Tests job.
    const mobile = manifest.claims.find((claim) => claim.id === "mobile-buy-cart-quantity");
    expect(mobile.file).toBe("deployables/corten-pilot/e2e/buyer-purchase-journey.spec.ts");
    expect(mobile.testTitle.split(" ")).toContain("@mobile");
    expect(e2eSuiteIdsForChangedFile(mobile.file)).toEqual([]);
    expect(cortenMarketplaceBrowserSelectedByChangedFile(mobile.file)).toBe(true);
    // marketplace-web's own claims stay with its specs until the tree is deleted, and no suite runs them.
    const marketplaceWebClaims = manifest.claims.filter((claim) => claim.file.startsWith("deployables/marketplace/"));
    expect(marketplaceWebClaims.flatMap((claim) => e2eSuiteIdsForChangedFile(claim.file))).toEqual([]);
  });

  it("balances selected suites for CI by estimated duration", () => {
    expect(batchE2eSuiteIds(["platform_mcp_sdk", "agent_apps", "tcgplayer_operator_extension"])).toEqual([
      "platform_mcp_sdk",
      "agent_apps,tcgplayer_operator_extension",
    ]);
  });

  it("runs the connector extension alone beside a command pair", () => {
    expect(batchE2eSuiteIds(["agent_apps", "tcgplayer_connector_extension"])).toEqual([
      "agent_apps",
      "tcgplayer_connector_extension",
    ]);
    expect(batchE2eSuiteIds(["platform_mcp_sdk", "agent_apps", "tcgplayer_connector_extension"])).toEqual([
      "platform_mcp_sdk,agent_apps",
      "tcgplayer_connector_extension",
    ]);
  });

  it.each([
    "docker-compose.dev.yml",
    "scripts/lib/sandbox.mjs",
    "scripts/dev-system.mjs",
    "scripts/dev-system-config.mjs",
  ])("shared sandbox runtime %s selects the Corten admin and marketplace jobs", (file) => {
    expectCortenAdmin(file);
    expect(cortenMarketplaceBrowserSelectedByChangedFile(file)).toBe(true);
  });

  it("routes deployable Playwright spec changes to their owning suites", () => {
    expect(e2eSuiteIdsForChangedFile("deployables/corten-pilot/e2e/critical-flows.spec.ts")).toEqual([]);
    expect(cortenMarketplaceBrowserSelectedByChangedFile("deployables/corten-pilot/e2e/critical-flows.spec.ts")).toBe(
      true,
    );
    expectCortenAdmin("deployables/corten-pilot/e2e/admin/access-api-keys.spec.ts");
    expectCortenAdmin("deployables/corten-pilot/e2e/admin/catalog-scopes.spec.ts");
    expect(e2eSuiteIdsForChangedFile("deployables/corten-pilot/e2e/responsive-evidence-contract.spec.ts")).toEqual([]);
    expect(
      cortenMarketplaceBrowserSelectedByChangedFile(
        "deployables/corten-pilot/e2e/responsive-evidence-contract.spec.ts",
      ),
    ).toBe(true);
    expect(
      e2eSuiteIdsForChangedFile("deployables/corten-pilot/e2e/admin/catalog-staging-provider-sync.uat.spec.ts"),
    ).toEqual([]);
    expect(
      e2eNoSuiteExclusionForChangedFile("deployables/corten-pilot/e2e/admin/catalog-staging-provider-sync.uat.spec.ts"),
    ).toMatchObject({ reason: expect.stringContaining("Manual staging UAT") });
  });

  it("owns public-web specs as deployed-target coverage instead of a PR browser suite", () => {
    const publicWebSpec = "deployables/corten-pilot/e2e/public/privacy-policy.spec.ts";

    expect(isE2eSpecFile(publicWebSpec)).toBe(true);
    expect(e2eSuiteIdsForChangedFile(publicWebSpec)).toEqual([]);
    expect(e2eNoSuiteExclusionForChangedFile(publicWebSpec)).toMatchObject({
      reason: expect.stringContaining("PUBLIC_WEB_URL"),
    });
    // No catalog suite may claim public-web coverage: the PR browser-e2e system
    // boots admin-web and marketplace only, so a selected public-web suite would
    // grep for tests no running host can serve.
    expect(e2eSuites.filter((suite) => suite.deployable === "public-web")).toEqual([]);
  });

  it("keeps the privacy policy candidate on the public-web host", () => {
    // Negative control for the reroute: no marketplace spec may claim the
    // /privacy route the marketplace host does not serve. The marketplace specs are the top-level ones
    // marketplace-chromium runs; the kept public specs sit beneath them in public/.
    expect(existsSync("deployables/corten-pilot/e2e/public/privacy-policy.spec.ts")).toBe(true);

    const marketplaceSpecs = walkFiles("deployables/corten-pilot/e2e").filter((filePath) =>
      /^deployables\/corten-pilot\/e2e\/[^/]+\.spec\.ts$/.test(filePath),
    );
    expect(marketplaceSpecs.length).toBeGreaterThan(0);
    const marketplaceSpecsVisitingPrivacy = marketplaceSpecs.filter((filePath) =>
      /["'`]\/privacy(?:[?#/"'`]|$)/.test(readFileSync(filePath, "utf8")),
    );

    expect(marketplaceSpecsVisitingPrivacy).toEqual([]);
    expect(readFileSync("deployables/corten-pilot/e2e/public/privacy-policy.spec.ts", "utf8")).toContain(
      "public-web-chromium",
    );
  });

  it("routes shared auth changes to marketplace and admin auth coverage", () => {
    expectCortenAdmin("bounded-contexts/auth/features/sign-in/ui/sign-in-page.tsx");
    expect(
      cortenMarketplaceBrowserSelectedByChangedFile("bounded-contexts/auth/features/sign-in/ui/sign-in-page.tsx"),
    ).toBe(true);
  });

  it("routes the Auth seed to its owning suites without widening runtime support", () => {
    const seedPath = "bounded-contexts/auth/support/runtime-support/seed.ts";
    expectCortenAdmin(seedPath);
    expectCortenAdmin(seedPath.replaceAll("/", "\\"));
    expect(cortenMarketplaceBrowserSelectedByChangedFile(seedPath)).toBe(true);

    for (const filePath of [
      "bounded-contexts/auth/support/runtime-support/seed.db.test.ts",
      "bounded-contexts/auth/support/runtime-support/seed.test.ts",
      "bounded-contexts/auth/support/runtime-support/seed.ts.bak",
      "bounded-contexts/auth/support/runtime-support/retention-policy.ts",
      "bounded-contexts/unknown/support/runtime-support/seed.ts",
      "bounded-contexts/auth/features/sessions/ui/session-list-page.test.tsx",
      "bounded-contexts/auth/routes/access-admin/sessions.test.ts",
      "bounded-contexts/auth/routes/access-admin/sessions-detail.test.ts",
    ]) {
      expect(e2eSuiteIdsForChangedFile(filePath), filePath).toEqual([]);
    }

    expectCortenAdmin("scripts/e2e-suites.mjs");
  });

  it("routes shared responsive evidence contract changes to both Corten browser jobs", () => {
    for (const file of [
      "infrastructure/playwright-evidence/index.ts",
      "infrastructure/playwright-evidence/package.json",
      "infrastructure/playwright-evidence/responsive-evidence-manifest.json",
      "scripts/validate-responsive-evidence-artifacts.mjs",
    ]) {
      expectCortenAdmin(file);
      expect(cortenMarketplaceBrowserSelectedByChangedFile(file), file).toBe(true);
    }
  });

  it("routes catalog admin integration routes to the Corten admin job", () => {
    expectCortenAdmin("bounded-contexts/catalog/routes/admin/integrations.tsx");
  });

  it("routes catalog admin modeling routes to the Corten admin job", () => {
    expectCortenAdmin("bounded-contexts/catalog/routes/admin/dimensions.tsx");
    expectCortenAdmin("bounded-contexts/catalog/routes/admin/dimensions-detail.tsx");
    expectCortenAdmin("bounded-contexts/catalog/features/dimensions/ui/dimension-list-page.tsx");
  });

  it("routes promo bar admin routes to the Corten admin job", () => {
    expectCortenAdmin("bounded-contexts/public-presence/routes/admin/promo-bar.tsx");
  });

  it("routes Google Shopping and waitlist admin routes to the Corten admin job", () => {
    expectCortenAdmin("bounded-contexts/discovery/routes/admin/google-shopping.tsx");
    expectCortenAdmin(
      "bounded-contexts/discovery/features/google-shopping-operations/ui/google-shopping-operations-page.tsx",
    );
    expectCortenAdmin("bounded-contexts/public-presence/routes/admin/waitlist.tsx");
    expectCortenAdmin("bounded-contexts/public-presence/features/waitlist/ui/admin-pages.tsx");
  });

  it("routes postage policy admin routes to the Corten admin job", () => {
    expectCortenAdmin("bounded-contexts/ordering/routes/admin/postage-policies.tsx");
    expectCortenAdmin("bounded-contexts/ordering/features/postage-policies/ui/postage-policy-detail-drawer.tsx");
  });

  it("routes facility return intake to the Corten admin job", () => {
    expectCortenAdmin("bounded-contexts/fulfillment/routes/admin/return-intake.tsx");
    expectCortenAdmin("bounded-contexts/fulfillment/features/return-shipments/ui/facility-intake-page.tsx");
  });

  it("routes recovered inventory admin routes to the Corten admin job", () => {
    expectCortenAdmin("bounded-contexts/inventory/routes/admin/recovered-items.tsx");
    expectCortenAdmin("bounded-contexts/inventory/features/recovered-items/ui/recovered-items-page.tsx");
  });

  it("routes commercial terms admin routes to the Corten admin job", () => {
    expectCortenAdmin("bounded-contexts/commercial-terms/routes/admin/schedules.tsx");
    expectCortenAdmin("bounded-contexts/commercial-terms/routes/admin/agreements.tsx");
    expectCortenAdmin("bounded-contexts/commercial-terms/features/schedules/ui/schedule-list-page.tsx");
    expectCortenAdmin("bounded-contexts/commercial-terms/features/agreements/api/runtime.ts");
  });

  it("routes platform feedback admin routes to the Corten admin job", () => {
    expectCortenAdmin("bounded-contexts/platform-operations/routes/admin/platform-feedback.tsx");
  });

  it("routes support request admin routes to the Corten admin job", () => {
    expectCortenAdmin("bounded-contexts/platform-operations/routes/admin/requests.tsx");
    expectCortenAdmin("bounded-contexts/platform-operations/routes/admin/request-detail.tsx");
    expectCortenAdmin("bounded-contexts/platform-operations/features/support-requests/ui/support-operations-page.tsx");
  });

  it("routes projection operations admin routes to the Corten admin job", () => {
    expectCortenAdmin("bounded-contexts/platform-operations/routes/admin/projection-operations.tsx");
  });

  it("routes Listing Evidence Policy administration to the Corten admin job", () => {
    expectCortenAdmin("bounded-contexts/marketplace/routes/admin/listing-evidence-policy.tsx");
    expect(e2eSuiteIdsForChangedFile("bounded-contexts/marketplace/routes/account-desk.tsx")).toEqual([]);
    expect(cortenMarketplaceBrowserSelectedByChangedFile("bounded-contexts/marketplace/routes/account-desk.tsx")).toBe(
      true,
    );
    expectCortenAdmin(
      "bounded-contexts/marketplace/features/listing-evidence-policy/ui/listing-evidence-policy-page.tsx",
    );
  });

  it("routes account admin routes to the Corten admin job", () => {
    expectCortenAdmin("bounded-contexts/identity/routes/admin/accounts-detail.tsx");
    expectCortenAdmin("bounded-contexts/identity/features/accounts/ui/account-detail-page.tsx");
  });

  it("routes invitation admin routes to the Corten admin job", () => {
    expectCortenAdmin("bounded-contexts/identity/routes/admin/invitations.tsx");
    expectCortenAdmin("bounded-contexts/identity/features/invitations/ui/invitation-detail-page.tsx");
  });

  it("routes API key admin routes to the Corten admin job", () => {
    expectCortenAdmin("bounded-contexts/identity/routes/admin/api-keys.tsx");
    expectCortenAdmin("bounded-contexts/identity/routes/admin/api-keys-detail.tsx");
    expectCortenAdmin("bounded-contexts/identity/features/api-keys/ui/api-key-detail-page.tsx");
  });

  it("keeps route E2E ownership complete or explicitly excluded", () => {
    const routeFiles = walkFiles("bounded-contexts").filter(isRouteFile).sort();

    const unownedRoutes = routeFiles.filter(
      (filePath) =>
        e2eSuiteIdsForChangedFile(filePath).length === 0 &&
        !cortenMarketplaceBrowserSelectedByChangedFile(filePath) &&
        !cortenAdminBrowserSelectedByChangedFile(filePath) &&
        !e2eNoSuiteExclusionForChangedFile(filePath),
    );

    expect(unownedRoutes).toEqual([]);
  });

  it("owns seller shipping setup without selecting test files or unclaimed siblings", () => {
    const route = "bounded-contexts/fulfillment/routes/seller-shipping-setup.tsx";
    expect(e2eSuiteIdsForChangedFile(route)).toEqual([]);
    expect(cortenMarketplaceBrowserSelectedByChangedFile(route)).toBe(true);
    expect(e2eNoSuiteExclusionForChangedFile(route)).toBeNull();
    for (const file of [route.replace(".tsx", ".test.tsx"), route.replace("setup.tsx", "setup-unclaimed.tsx")]) {
      expect(e2eSuiteIdsForChangedFile(file), file).toEqual([]);
      expect(cortenMarketplaceBrowserSelectedByChangedFile(file), file).toBe(false);
    }
  });

  it("keeps the Discovery analytics route ownership without selecting tests or unclaimed siblings", async () => {
    const route = "bounded-contexts/discovery/routes/item-detail-rail-analytics.tsx";
    // The route module was deleted with marketplace-web; the Corten marketplace serves the item page, and the
    // ownership pattern still selects its browser tests if the module returns.
    expect(existsSync(route)).toBe(false);
    expect(e2eSuiteIdsForChangedFile(route)).toEqual([]);
    expect(cortenMarketplaceBrowserSelectedByChangedFile(route)).toBe(true);
    expect(e2eNoSuiteExclusionForChangedFile(route)).toBeNull();
    for (const file of [
      route.replace(".tsx", ".test.ts"),
      route.replace(".tsx", ".spec.tsx"),
      route.replace("rail-analytics.tsx", "rail-analytics-unclaimed.tsx"),
    ]) {
      expect(e2eSuiteIdsForChangedFile(file), file).toEqual([]);
      expect(cortenMarketplaceBrowserSelectedByChangedFile(file), file).toBe(false);
    }
    for (const sibling of ["item-detail.tsx", "item-detail-market-history.tsx"]) {
      expect(cortenMarketplaceBrowserSelectedByChangedFile(`bounded-contexts/discovery/routes/${sibling}`)).toBe(true);
    }

    const source = readFileSync(new URL("./e2e-suites.mjs", import.meta.url), "utf8");
    const owned = "item-detail(?:\\.|-market-history\\.|-rail-analytics\\.)";
    const omitted = "item-detail(?:\\.|-market-history\\.)";
    expect(source.split(owned)).toHaveLength(2);
    const mutant = source
      .replace(owned, omitted)
      .replace('"./lib/risk-policy-v1.mjs"', JSON.stringify(new URL("./lib/risk-policy-v1.mjs", import.meta.url).href));
    const selector = await import(`data:text/javascript;base64,${Buffer.from(mutant).toString("base64")}`);
    expect(selector.cortenMarketplaceBrowserSelectedByChangedFile(route), "omit-analytics-ownership").toBe(false);
    expect(selector.e2eNoSuiteExclusionForChangedFile(route)).toBeNull();
    for (const sibling of ["item-detail.tsx", "item-detail-market-history.tsx"]) {
      expect(
        selector.cortenMarketplaceBrowserSelectedByChangedFile(`bounded-contexts/discovery/routes/${sibling}`),
      ).toBe(true);
    }
  });

  it("channels-e2e-suite-ownership", () => {
    expectCortenAdmin("bounded-contexts/channels/routes/admin/ebay-account-deletion.tsx");
    // Both Channels ownership keys must independently select the Corten marketplace
    // job, so deleting either one fails here instead of silently selecting nothing.
    for (const file of [
      "bounded-contexts/channels/features/listing-composition/ui/localization/locales/en.ts",
      "bounded-contexts/channels/routes/marketplace/account-channels.tsx",
      "bounded-contexts/channels/routes/marketplace/account-channels-connection.tsx",
    ]) {
      expect(e2eSuiteIdsForChangedFile(file), file).toEqual([]);
      expect(cortenMarketplaceBrowserSelectedByChangedFile(file), file).toBe(true);
    }
  });

  it("routes the Channels account connection detail to the Corten marketplace job", () => {
    for (const file of [
      "bounded-contexts/channels/routes/marketplace/account-channels-connection.tsx",
      "bounded-contexts/channels/routes/marketplace/account-channel-connection-manual-sync-download.tsx",
    ]) {
      expect(e2eSuiteIdsForChangedFile(file), file).toEqual([]);
      expect(cortenMarketplaceBrowserSelectedByChangedFile(file), file).toBe(true);
    }
  });
});
