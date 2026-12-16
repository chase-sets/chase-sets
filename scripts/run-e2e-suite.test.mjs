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
  cortenMarketplaceBrowserSelectedByChangedFile,
  e2eNoSuiteExclusionForChangedFile,
  e2eSuiteIdsForChangedFile,
  e2eSuites,
  estimatedE2eSuiteDurationSeconds,
  isE2eSpecFile,
  isRouteFile,
} from "./e2e-suites.mjs";
import { buildSuiteGrep, commandSuiteInvocation, parseSuiteArgs } from "./run-e2e-suite.mjs";
import * as renderedCopyRunner from "./run-e2e-suite.mjs";
import * as suiteRegistry from "./e2e-suites.mjs";
import {
  attributeRenderedCopy,
  buildCapturePart,
  classifyRenderedCopy,
  finalRenderedCopyObservations,
  renderedCopyClasses,
  renderedCopyTupleKey,
  renderedCopyTuples,
  sweepRenderedCopy,
  validateCapturePart,
} from "../infrastructure/playwright-evidence/rendered-copy.ts";
import {
  TCGPLAYER_CONNECTOR_EXTENSION_ID,
  TCGPLAYER_CONNECTOR_EXTENSION_KEY,
  TCGPLAYER_CONNECTOR_REDIRECT_URI,
} from "../bounded-contexts/channels/features/connector-client/domain/identity.ts";

describe("dedicated rendered-copy substrate", () => {
  it("isolates the dedicated entry without changing ordinary batching", () => {
    const ordinary = ["admin_support", "admin_access", "admin_growth"];
    expect(suiteRegistry.batchBrowserE2eSuiteIds([...ordinary, "rendered_copy"])).toEqual([
      ...batchE2eSuiteIds(ordinary),
      "rendered_copy",
    ]);
    expect(() => parseSuiteArgs(["rendered_copy,admin_access"])).toThrow("unpaired");
  });

  it("rejects missing, extra, duplicate, owning-tagged, filtered and reordered listings", () => {
    const order = renderedCopyRunner.expectedRenderedCopyListing();
    expect(order).toHaveLength(17);
    expect(() => renderedCopyRunner.assertRenderedCopyListing(order)).not.toThrow();
    const owning = structuredClone(order);
    owning[0].title = owning[0].title.replace("@rendered-copy", "@admin-access");
    for (const mutant of [
      order.slice(1),
      [...order, order[0]],
      [...order.slice(0, -1), order[0]],
      owning,
      order.filter((_, index) => index % 2),
      [...order].reverse(),
    ]) {
      expect(() => renderedCopyRunner.assertRenderedCopyListing(mutant)).toThrow("exact listed set");
    }
    const owningGrep = new RegExp(buildSuiteGrep(e2eSuites.filter((suite) => suite.id !== "rendered_copy")));
    for (const entry of order) expect(owningGrep.test(entry.title), entry.title).toBe(false);
    for (const spec of new Set(order.map((entry) => entry.path))) {
      const source = readFileSync(spec, "utf8");
      expect(source).toContain("@rendered-copy @browser-e2e-seed");
      expect(source).not.toContain("${tuple.tag}");
    }
  });

  const observations = () =>
    renderedCopyTuples.map((tuple) => ({
      schema: "rendered-copy-observation/v1",
      tuple,
      retry: 0,
      durationMs: 10,
      witness: "populated",
      counts: Object.fromEntries(renderedCopyClasses.map((kind) => [kind, 0])),
      fields: [],
    }));
  const attempts = () =>
    renderedCopyTuples.map((tuple) => ({ key: renderedCopyTupleKey(tuple), retry: 0, status: "passed" }));
  const input = () => ({
    candidate: { commit: "a".repeat(40), tree: "b".repeat(40), sourceHead: "c".repeat(40) },
    run: {
      workflow: "platform-pr.yml",
      event: "pull_request",
      id: 1,
      attempt: 2,
      jobIndex: 3,
      batch: "rendered_copy",
      capturedAt: "2026-10-19T00:00:00.000Z",
    },
    observations: observations(),
    attempts: attempts(),
  });

  it("records a classified unattributed occurrence without a baseline or toggle", async () => {
    expect(classifyRenderedCopy("ord_seed_visible")).toEqual([{ class: "seed-id", text: "ord_seed_visible" }]);
    const data = input();
    const { fields, violations } = attributeRenderedCopy(
      data.observations[0].tuple.page,
      [
        {
          class: "seed-id",
          text: "ord_seed_visible",
          region: "main",
          label: null,
          path: "body > main",
          within: [],
        },
      ],
      [],
    );
    expect(violations).toEqual([]);
    data.observations[0].fields = fields;
    data.observations[0].counts["seed-id"] = 1;
    const part = buildCapturePart(data);
    expect(part.observations[0].fields[0]).toMatchObject({ token: null, count: 1, samples: ["ord_seed_visible"] });
    expect(validateCapturePart(part)).toEqual([]);
    expect(validateCapturePart({ ...part, run: { ...part.run, event: "merge_group" } })).toContain(
      "run: invalid producer identity",
    );
    const directory = mkdtempSync(join(tmpdir(), "rendered-copy-observe-"));
    try {
      const observed = await sweepRenderedCopy(
        {
          evaluate: async () => ({
            total: ["seed-id"],
            occurrences: [
              {
                class: "seed-id",
                text: "ord_seed_visible",
                region: "main",
                label: null,
                path: "body > main",
                within: [],
              },
            ],
          }),
        },
        renderedCopyTuples[0],
        { retry: 0, startedAt: Date.now(), witness: "populated" },
        directory,
      );
      expect(observed.fields[0]).toMatchObject({ token: null, count: 1 });
      data.observations[0] = observed;
      expect(validateCapturePart(buildCapturePart(data))).toEqual([]);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("emits only final observations, lists retries, and rejects missing/conflicting terminal attempts and failed finals", () => {
    const data = input();
    data.attempts[0].status = "failed";
    data.attempts.push({ ...data.attempts[0], retry: 1, status: "passed" });
    data.observations.push({ ...data.observations[0], retry: 1, durationMs: 20 });
    data.observations[0] = { ...data.observations[0], counts: { ...data.observations[0].counts, "seed-id": 7 } };
    const part = buildCapturePart(data);
    expect(part.retriedTuples).toEqual([renderedCopyTupleKey(renderedCopyTuples[0])]);
    expect(part.observations[0].retry).toBe(1);
    expect(part.observations[0].counts["seed-id"]).toBe(0);
    expect(part.observations).toHaveLength(renderedCopyTuples.length);
    expect(validateCapturePart(part)).toEqual([]);
    const missing = data.attempts.filter((entry) => !(entry.key === data.attempts[0].key && entry.retry === 0));
    expect(() => finalRenderedCopyObservations(data.observations, missing)).toThrow(
      "missing or conflicting terminal attempt",
    );
    expect(() =>
      finalRenderedCopyObservations(data.observations, [...data.attempts, { ...data.attempts[0], status: "passed" }]),
    ).toThrow("conflicting terminal attempt");
    expect(() => finalRenderedCopyObservations(data.observations, data.attempts.slice(0, -1))).toThrow("final attempt");
    expect(() => finalRenderedCopyObservations(data.observations.slice(0, -1), data.attempts)).toThrow(
      "missing final observation",
    );
    expect(() => finalRenderedCopyObservations([...data.observations, data.observations[0]], data.attempts)).toThrow(
      "conflicting observation",
    );
  });

  it("derives attempts from the actual terminal reporter, not observation presence", () => {
    const order = renderedCopyRunner.expectedRenderedCopyListing();
    const report = {
      config: { projects: [{ name: "marketplace-chromium" }, { name: "admin-web-chromium" }] },
      suites: [...new Set(order.map((entry) => entry.path))].map((path) => ({
        specs: order
          .filter((entry) => entry.path === path)
          .map((entry, index) => ({
            file: path,
            title: entry.title,
            line: index,
            column: 1,
            tests: [{ projectName: entry.project, results: [{ retry: 0, status: "passed" }] }],
          })),
      })),
    };
    expect(renderedCopyRunner.renderedCopyAttempts(report)).toEqual(attempts());
    const unknown = structuredClone(report);
    unknown.suites[0].specs[0].tests.push({ projectName: "synthetic-unknown", results: [] });
    expect(() => renderedCopyRunner.renderedCopyAttempts(unknown)).toThrow("unknown project");
    report.suites[0].specs[0].tests[0].results = [{ retry: 0, status: "failed" }];
    expect(() =>
      finalRenderedCopyObservations(observations(), renderedCopyRunner.renderedCopyAttempts(report)),
    ).toThrow("final attempt 0 failed");
  });
});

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
      name: "the reversed access pair",
      input: [extension, "admin_access"],
      expected: ["admin_access", extension],
    },
    {
      name: "a duplicated access pair",
      input: ["admin_access", extension, "admin_access", extension],
      expected: ["admin_access", extension],
    },
    {
      name: "the reversed access and auth selection",
      input: [extension, "admin_access", "admin_auth"],
      expected: ["admin_auth,admin_access", extension],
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
    const roster = [
      "catalog_admin_integrations",
      "catalog_admin_modeling",
      "admin_growth",
      "admin_commerce",
      "admin_support",
      "admin_platform",
      "admin_auth",
      "admin_access",
      "platform_mcp_sdk",
      "agent_apps",
      extension,
      "tcgplayer_operator_extension",
      "rendered_copy",
    ];
    expect([...roster].sort()).toEqual(e2eSuites.map(({ id }) => id).sort());
    for (const input of [roster, [...roster].reverse(), [...roster, ...roster]]) {
      expect(batchE2eSuiteIds(input)).toEqual([
        "tcgplayer_operator_extension,rendered_copy",
        "catalog_admin_integrations,agent_apps",
        "catalog_admin_modeling,platform_mcp_sdk",
        "admin_commerce,admin_auth",
        "admin_growth,admin_platform",
        "admin_support,admin_access",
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
    expect(suiteRegistry.batchBrowserE2eSuiteIds(["admin_access", extension])).toEqual([
      "admin_access",
      ...legs,
      "rendered_copy",
    ]);
    expect(suiteRegistry.batchBrowserE2eSuiteIds(["rendered_copy", extension, "platform_mcp_sdk"])).toEqual([
      "platform_mcp_sdk",
      ...legs,
      "rendered_copy",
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
    // The pinned roster still names the four retired marketplace suites; compare the suites registered now.
    const registered = new Set(e2eSuites.map(({ id }) => id));
    const companions = pinned.e2eSuites.map(({ id }) => id).filter((id) => id !== extension && registered.has(id));
    expect(companions).toHaveLength(11);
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
    expect(checked).toBe(464);
    expect(mismatches).toEqual([]);
  });
});

describe("run e2e suite", () => {
  it("claims one playwright root before dispatching registered suites through the production entrypoint", async () => {
    const events = [];
    const commandSuites = e2eSuites.filter((suite) => Array.isArray(suite.command));
    const grepSuites = parseSuiteArgs(["admin_commerce,admin_support"]);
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
        ...grepSuites.map((suite) => suite.id),
        ...commandSuites.map((suite) => suite.id),
      ];
      await import("./run-e2e-suite.mjs");
      await vi.dynamicImportSettled();
      const { buildPackageManagerInvocation } = await vi.importActual("./lib/process.mjs");
      const rootDir = fileURLToPath(new URL("../", import.meta.url));
      const options = { cwd: rootDir, stdio: "inherit" };
      expect(events).toEqual([
        { admission: "playwright" },
        {
          ...buildPackageManagerInvocation(["exec", "playwright", "test", "--grep", buildSuiteGrep(grepSuites)]),
          options,
        },
        { artifacts: { repoRoot: rootDir, selectedGreps: grepSuites.map((suite) => suite.grep) } },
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
    expect(Object.keys(channelsClient).sort()).toEqual([
      "TCGPLAYER_CONNECTOR_EXTENSION_ID",
      "TCGPLAYER_CONNECTOR_EXTENSION_KEY",
      "TCGPLAYER_CONNECTOR_REDIRECT_URI",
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
      "createTcgplayerLiveExportExecutor",
      "createTcgplayerStagedImportReleaseGate",
      "decodeTcgplayerStagedImportFieldClassification",
      "decodeTcgplayerStagedImportReadback",
      "deriveTcgplayerStagedImportReadbackVerdict",
      "isLiveExportAuthorityRequest",
      "parseTcgplayerStagedImportReadback",
      "preflightTcgplayerStagedImport",
      "stagedImportMembershipDigest",
      "tcgplayerLiveExportAuthority",
      "tcgplayerOrderLimits",
      "tcgplayerSaleKey",
      "tcgplayerStagedImportCandidateClassification",
      "tcgplayerStagedImportReadbackLimits",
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
      "catalog_admin_integrations,catalog_admin_modeling",
      "admin_growth admin_commerce",
      "admin_support",
      "admin_platform",
      "admin_auth",
      "admin_access",
    ]);

    expect(suites.map((suite) => suite.id)).toEqual([
      "catalog_admin_integrations",
      "catalog_admin_modeling",
      "admin_growth",
      "admin_commerce",
      "admin_support",
      "admin_platform",
      "admin_auth",
      "admin_access",
    ]);
  });

  it("builds one Playwright grep expression for selected suites", () => {
    const suites = parseSuiteArgs(["admin_commerce,admin_support"]);

    expect(buildSuiteGrep(suites)).toBe("@admin-commerce|@admin-support");
  });

  it("selects the tagged responsive journeys in the existing Chromium suites", () => {
    const manifest = JSON.parse(
      readFileSync(
        new URL("../infrastructure/playwright-evidence/responsive-evidence-manifest.json", import.meta.url),
        "utf8",
      ),
    );
    const tablet = manifest.claims.find((claim) => claim.id === "tablet-import-review-bulk-actions");
    expect(e2eSuiteIdsForChangedFile(tablet.file)).toEqual(["catalog_admin_integrations"]);
    expect(tablet.testTitle.split(" ")).toContain("@tablet");
    expect(tablet.testTitle).toMatch(new RegExp(buildSuiteGrep(parseSuiteArgs(["catalog_admin_integrations"]))));
    expect(tablet.testTitle).not.toMatch(new RegExp(buildSuiteGrep(parseSuiteArgs(["rendered_copy"]))));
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
    expect(
      batchE2eSuiteIds([
        "catalog_admin_integrations",
        "catalog_admin_modeling",
        "admin_growth",
        "admin_commerce",
        "admin_support",
        "admin_platform",
        "admin_auth",
        "admin_access",
      ]),
    ).toEqual([
      "catalog_admin_integrations,admin_auth",
      "catalog_admin_modeling,admin_platform",
      "admin_commerce,admin_support",
      "admin_growth,admin_access",
    ]);
  });

  it("runs the connector extension alone beside an admin pair", () => {
    expect(batchE2eSuiteIds(["admin_access", "tcgplayer_connector_extension"])).toEqual([
      "admin_access",
      "tcgplayer_connector_extension",
    ]);
    expect(batchE2eSuiteIds(["admin_auth", "admin_access", "tcgplayer_connector_extension"])).toEqual([
      "admin_auth,admin_access",
      "tcgplayer_connector_extension",
    ]);
  });

  it.each([
    "docker-compose.dev.yml",
    "scripts/lib/sandbox.mjs",
    "scripts/dev-system.mjs",
    "scripts/dev-system-config.mjs",
  ])("shared sandbox runtime %s covers admin suites in normal batches and the Corten marketplace job", (file) => {
    const selected = e2eSuiteIdsForChangedFile(file);
    const batched = batchE2eSuiteIds(selected).flatMap((batch) => batch.split(","));
    expect(selected).toContain("admin_auth");
    expect(selected).toContain("catalog_admin_integrations");
    expect(batched).toEqual(expect.arrayContaining(["admin_auth", "catalog_admin_integrations"]));
    expect(new Set(batched).size).toBe(selected.length);
    expect(cortenMarketplaceBrowserSelectedByChangedFile(file)).toBe(true);
  });

  it("routes deployable Playwright spec changes to their owning suites", () => {
    expect(e2eSuiteIdsForChangedFile("deployables/corten-pilot/e2e/critical-flows.spec.ts")).toEqual([]);
    expect(cortenMarketplaceBrowserSelectedByChangedFile("deployables/corten-pilot/e2e/critical-flows.spec.ts")).toBe(
      true,
    );
    expect(e2eSuiteIdsForChangedFile("deployables/corten-pilot/e2e/admin/access-api-keys.spec.ts")).toEqual([
      "admin_access",
    ]);
    expect(e2eSuiteIdsForChangedFile("deployables/corten-pilot/e2e/admin/catalog-scopes.spec.ts")).toEqual([
      "catalog_admin_integrations",
    ]);
    expect(e2eSuiteIdsForChangedFile("deployables/corten-pilot/e2e/responsive-evidence-contract.spec.ts")).toEqual([]);
    expect(
      cortenMarketplaceBrowserSelectedByChangedFile(
        "deployables/corten-pilot/e2e/responsive-evidence-contract.spec.ts",
      ),
    ).toBe(true);
    expect(e2eSuiteIdsForChangedFile("deployables/admin-web/e2e/catalog-staging-provider-sync.uat.spec.ts")).toEqual(
      [],
    );
    expect(
      e2eNoSuiteExclusionForChangedFile("deployables/admin-web/e2e/catalog-staging-provider-sync.uat.spec.ts"),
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
    expect(e2eSuiteIdsForChangedFile("bounded-contexts/auth/features/sign-in/ui/sign-in-page.tsx")).toEqual([
      "admin_auth",
    ]);
    expect(
      cortenMarketplaceBrowserSelectedByChangedFile("bounded-contexts/auth/features/sign-in/ui/sign-in-page.tsx"),
    ).toBe(true);
  });

  it("routes the Auth seed to its owning suites without widening runtime support", () => {
    const seedPath = "bounded-contexts/auth/support/runtime-support/seed.ts";
    const owningSuites = ["admin_auth", "rendered_copy"];
    expect(e2eSuiteIdsForChangedFile(seedPath)).toEqual(owningSuites);
    expect(e2eSuiteIdsForChangedFile(seedPath.replaceAll("/", "\\"))).toEqual(owningSuites);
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

    expect(e2eSuiteIdsForChangedFile("scripts/e2e-suites.mjs")).toEqual(
      e2eSuites
        .filter((suite) => suite.id !== "rendered_copy" && suite.deployable === "admin-web")
        .map((suite) => suite.id),
    );
  });

  it("routes shared responsive evidence contract changes to every browser suite", () => {
    const expected = [
      "catalog_admin_integrations",
      "catalog_admin_modeling",
      "admin_growth",
      "admin_commerce",
      "admin_support",
      "admin_platform",
      "admin_auth",
      "admin_access",
    ];

    expect(e2eSuiteIdsForChangedFile("infrastructure/playwright-evidence/index.ts")).toEqual(expected);
    expect(e2eSuiteIdsForChangedFile("infrastructure/playwright-evidence/package.json")).toEqual(expected);
    expect(e2eSuiteIdsForChangedFile("infrastructure/playwright-evidence/responsive-evidence-manifest.json")).toEqual(
      expected,
    );
    expect(e2eSuiteIdsForChangedFile("scripts/validate-responsive-evidence-artifacts.mjs")).toEqual(expected);
    for (const file of [
      "infrastructure/playwright-evidence/index.ts",
      "infrastructure/playwright-evidence/responsive-evidence-manifest.json",
      "scripts/validate-responsive-evidence-artifacts.mjs",
    ]) {
      expect(cortenMarketplaceBrowserSelectedByChangedFile(file), file).toBe(true);
    }
  });

  it("routes catalog admin integration routes to admin coverage", () => {
    expect(e2eSuiteIdsForChangedFile("bounded-contexts/catalog/routes/admin/integrations.tsx")).toEqual([
      "catalog_admin_integrations",
    ]);
  });

  it("routes catalog admin modeling routes to modeling admin coverage", () => {
    expect(e2eSuiteIdsForChangedFile("bounded-contexts/catalog/routes/admin/dimensions.tsx")).toEqual([
      "catalog_admin_modeling",
    ]);
    expect(e2eSuiteIdsForChangedFile("bounded-contexts/catalog/routes/admin/dimensions-detail.tsx")).toEqual([
      "catalog_admin_modeling",
    ]);
    expect(
      e2eSuiteIdsForChangedFile("bounded-contexts/catalog/features/dimensions/ui/dimension-list-page.tsx"),
    ).toEqual(["catalog_admin_modeling"]);
  });

  it("routes promo bar admin routes to growth admin coverage", () => {
    expect(e2eSuiteIdsForChangedFile("bounded-contexts/public-presence/routes/admin/promo-bar.tsx")).toEqual([
      "admin_growth",
    ]);
  });

  it("routes Google Shopping and waitlist admin routes to growth admin coverage", () => {
    expect(e2eSuiteIdsForChangedFile("bounded-contexts/discovery/routes/admin/google-shopping.tsx")).toEqual([
      "admin_growth",
    ]);
    expect(
      e2eSuiteIdsForChangedFile(
        "bounded-contexts/discovery/features/google-shopping-operations/ui/google-shopping-operations-page.tsx",
      ),
    ).toEqual(["admin_growth"]);
    expect(e2eSuiteIdsForChangedFile("bounded-contexts/public-presence/routes/admin/waitlist.tsx")).toEqual([
      "admin_growth",
    ]);
    expect(e2eSuiteIdsForChangedFile("bounded-contexts/public-presence/features/waitlist/ui/admin-pages.tsx")).toEqual([
      "admin_growth",
    ]);
  });

  it("routes postage policy admin routes to commerce admin coverage", () => {
    expect(e2eSuiteIdsForChangedFile("bounded-contexts/ordering/routes/admin/postage-policies.tsx")).toEqual([
      "admin_commerce",
    ]);
    expect(
      e2eSuiteIdsForChangedFile(
        "bounded-contexts/ordering/features/postage-policies/ui/postage-policy-detail-drawer.tsx",
      ),
    ).toEqual(["admin_commerce"]);
  });

  it("routes facility return intake to commerce admin coverage", () => {
    expect(e2eSuiteIdsForChangedFile("bounded-contexts/fulfillment/routes/admin/return-intake.tsx")).toEqual([
      "admin_commerce",
    ]);
    expect(
      e2eSuiteIdsForChangedFile("bounded-contexts/fulfillment/features/return-shipments/ui/facility-intake-page.tsx"),
    ).toEqual(["admin_commerce"]);
  });

  it("routes recovered inventory admin routes to commerce admin coverage", () => {
    expect(e2eSuiteIdsForChangedFile("bounded-contexts/inventory/routes/admin/recovered-items.tsx")).toEqual([
      "admin_commerce",
    ]);
    expect(
      e2eSuiteIdsForChangedFile("bounded-contexts/inventory/features/recovered-items/ui/recovered-items-page.tsx"),
    ).toEqual(["admin_commerce"]);
  });

  it("routes commercial terms admin routes to commerce admin coverage", () => {
    expect(e2eSuiteIdsForChangedFile("bounded-contexts/commercial-terms/routes/admin/schedules.tsx")).toEqual([
      "admin_commerce",
    ]);
    expect(e2eSuiteIdsForChangedFile("bounded-contexts/commercial-terms/routes/admin/agreements.tsx")).toEqual([
      "admin_commerce",
    ]);
    expect(
      e2eSuiteIdsForChangedFile("bounded-contexts/commercial-terms/features/schedules/ui/schedule-list-page.tsx"),
    ).toEqual(["admin_commerce"]);
    expect(e2eSuiteIdsForChangedFile("bounded-contexts/commercial-terms/features/agreements/api/runtime.ts")).toEqual([
      "admin_commerce",
    ]);
  });

  it("routes platform feedback admin routes to support admin coverage", () => {
    expect(
      e2eSuiteIdsForChangedFile("bounded-contexts/platform-operations/routes/admin/platform-feedback.tsx"),
    ).toEqual(["admin_support"]);
  });

  it("routes support request admin routes to support admin coverage", () => {
    expect(e2eSuiteIdsForChangedFile("bounded-contexts/platform-operations/routes/admin/requests.tsx")).toEqual([
      "admin_support",
    ]);
    expect(e2eSuiteIdsForChangedFile("bounded-contexts/platform-operations/routes/admin/request-detail.tsx")).toEqual([
      "admin_support",
    ]);
    expect(
      e2eSuiteIdsForChangedFile(
        "bounded-contexts/platform-operations/features/support-requests/ui/support-operations-page.tsx",
      ),
    ).toEqual(["admin_support"]);
  });

  it("routes projection operations admin routes to platform admin coverage", () => {
    expect(
      e2eSuiteIdsForChangedFile("bounded-contexts/platform-operations/routes/admin/projection-operations.tsx"),
    ).toEqual(["admin_platform"]);
  });

  it("routes Listing Evidence Policy administration to platform admin coverage", () => {
    expect(e2eSuiteIdsForChangedFile("bounded-contexts/marketplace/routes/admin/listing-evidence-policy.tsx")).toEqual([
      "admin_platform",
    ]);
    expect(e2eSuiteIdsForChangedFile("bounded-contexts/marketplace/routes/account-desk.tsx")).toEqual([]);
    expect(cortenMarketplaceBrowserSelectedByChangedFile("bounded-contexts/marketplace/routes/account-desk.tsx")).toBe(
      true,
    );
    expect(
      e2eSuiteIdsForChangedFile(
        "bounded-contexts/marketplace/features/listing-evidence-policy/ui/listing-evidence-policy-page.tsx",
      ),
    ).toEqual(["admin_platform"]);
  });

  it("routes account admin routes to access admin coverage", () => {
    expect(e2eSuiteIdsForChangedFile("bounded-contexts/identity/routes/admin/accounts-detail.tsx")).toEqual([
      "admin_access",
    ]);
    expect(e2eSuiteIdsForChangedFile("bounded-contexts/identity/features/accounts/ui/account-detail-page.tsx")).toEqual(
      ["admin_access"],
    );
  });

  it("routes invitation admin routes to access admin coverage", () => {
    expect(e2eSuiteIdsForChangedFile("bounded-contexts/identity/routes/admin/invitations.tsx")).toEqual([
      "admin_access",
    ]);
    expect(
      e2eSuiteIdsForChangedFile("bounded-contexts/identity/features/invitations/ui/invitation-detail-page.tsx"),
    ).toEqual(["admin_access"]);
  });

  it("routes API key admin routes to access admin coverage", () => {
    expect(e2eSuiteIdsForChangedFile("bounded-contexts/identity/routes/admin/api-keys.tsx")).toEqual(["admin_access"]);
    expect(e2eSuiteIdsForChangedFile("bounded-contexts/identity/routes/admin/api-keys-detail.tsx")).toEqual([
      "admin_access",
    ]);
    expect(e2eSuiteIdsForChangedFile("bounded-contexts/identity/features/api-keys/ui/api-key-detail-page.tsx")).toEqual(
      ["admin_access"],
    );
  });

  it("keeps route E2E ownership complete or explicitly excluded", () => {
    const routeFiles = [...walkFiles("bounded-contexts"), ...walkFiles("deployables/admin-web/app/routes")]
      .filter(isRouteFile)
      .sort();

    const unownedRoutes = routeFiles.filter(
      (filePath) =>
        e2eSuiteIdsForChangedFile(filePath).length === 0 &&
        !cortenMarketplaceBrowserSelectedByChangedFile(filePath) &&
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
    expect(e2eSuiteIdsForChangedFile("bounded-contexts/channels/routes/admin/ebay-account-deletion.tsx")).toEqual([
      "admin_support",
    ]);
    // Both Channels ownership keys must independently select the Corten marketplace
    // job, so deleting either one fails here instead of silently selecting nothing.
    for (const file of [
      "bounded-contexts/channels/features/connections/ui/connection-pages.tsx",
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
