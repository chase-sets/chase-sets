import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import ts from "@chase-sets/typescript-compiler-api";
import { describe, expect, it } from "vitest";
import { collectRepositorySourceFiles, repositoryRootFromTests } from "./repository-sources";

const PROVIDER_MODE_PATH = "/api/marketplace/payment-provider-mode";

function countConstructionCallSites(files: readonly string[], root: string, callee: string, declaration: string) {
  const callSites: { file: string; count: number }[] = [];
  for (const file of files) {
    const source = readFileSync(file, "utf8").split(declaration).join("");
    const count = source.split(`${callee}(`).length - 1;
    if (count > 0) {
      callSites.push({ file: file.slice(root.length + 1), count });
    }
  }
  return callSites;
}

const PRODUCTION_HOST_FILES = [
  "deployables/platform-api/src/admin-qa-actor-fixtures.ts",
  "deployables/platform-api/src/bootstrap.ts",
  "deployables/platform-api/src/main.ts",
  "deployables/platform-api/src/representative-commerce-state.ts",
  "scripts/replay-projection.ts",
];

it("supplies capability administration authority in every production platform API host", () => {
  const root = repositoryRootFromTests();
  for (const file of PRODUCTION_HOST_FILES) {
    const source = readFileSync(join(root, file), "utf8");
    const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
    const hostPorts: ts.ObjectLiteralExpression[] = [];
    function visit(node: ts.Node) {
      if (ts.isCallExpression(node) && node.expression.getText(tree) === "createPlatformApiHost") {
        const options = node.arguments[0];
        expect(options && ts.isObjectLiteralExpression(options), file).toBe(true);
        if (options && ts.isObjectLiteralExpression(options)) {
          const ports = options.properties.find(
            (property) => ts.isPropertyAssignment(property) && property.name.getText(tree) === "hostPorts",
          );
          expect(ports && ts.isPropertyAssignment(ports) && ts.isObjectLiteralExpression(ports.initializer), file).toBe(
            true,
          );
          if (ports && ts.isPropertyAssignment(ports) && ts.isObjectLiteralExpression(ports.initializer)) {
            hostPorts.push(ports.initializer);
          }
        }
      }
      ts.forEachChild(node, visit);
    }
    visit(tree);
    expect(hostPorts, file).toHaveLength(1);
    for (const ports of hostPorts) {
      expect(
        ports.properties.some(
          (property) =>
            (ts.isPropertyAssignment(property) &&
              property.name.getText(tree) === "capabilityAdministrationAuthority") ||
            (file.endsWith("/main.ts") &&
              ts.isSpreadAssignment(property) &&
              property.expression.getText(tree) === "capabilityAdministrationPorts"),
        ),
        `${file} must supply capabilityAdministrationAuthority`,
      ).toBe(true);
    }
  }
});

function verifyHostConstructionCensus(root: string, files = collectRepositorySourceFiles(root)) {
  const callSites = countConstructionCallSites(
    files,
    root,
    "createPlatformApiHost",
    "export function createPlatformApiHost",
  );
  const productionFiles = callSites.filter((entry) => !entry.file.includes("/__tests__/")).map((entry) => entry.file);
  expect(productionFiles.sort(), "the closed production host owner classification").toEqual(PRODUCTION_HOST_FILES);
  expect(callSites.filter((entry) => entry.file.includes("/__tests__/")).map((entry) => entry.file)).toEqual(
    expect.arrayContaining([
      "deployables/platform-api/__tests__/app.test.ts",
      "deployables/platform-api/__tests__/database-pools.test.ts",
    ]),
  );

  const mainSource = readFileSync(join(root, "deployables/platform-api/src/main.ts"), "utf8");
  expect(
    mainSource.includes("providerModeObservation: config.providerModeObservation"),
    "serving host provider observation wiring",
  ).toBe(true);
  const bootstrapSource = readFileSync(join(root, "deployables/platform-api/src/bootstrap.ts"), "utf8");
  expect(bootstrapSource.includes("providerModeObservation")).toBe(false);
  return callSites;
}

function withHostCensusCorpus(action: (root: string) => void) {
  const artifacts = join(repositoryRootFromTests(), "artifacts");
  mkdirSync(artifacts, { recursive: true });
  const root = mkdtempSync(join(artifacts, "host-census-control-")).split("\\").join("/");
  // A fixed fixture reenacts the old 26/21 census before adding an eligible sibling.
  const hostCall = ["createPlatformApiHost", "({});"].join("");
  const sources = [
    ...PRODUCTION_HOST_FILES.map((file) => ({
      file,
      source: `${hostCall}\n${file.endsWith("/main.ts") ? "providerModeObservation: config.providerModeObservation" : ""}`,
    })),
    { file: "deployables/platform-api/__tests__/app.test.ts", source: Array(20).fill(hostCall).join("\n") },
    { file: "deployables/platform-api/__tests__/database-pools.test.ts", source: hostCall },
  ];
  try {
    for (const { file, source } of sources) {
      mkdirSync(dirname(join(root, file)), { recursive: true });
      writeFileSync(join(root, file), source);
    }
    action(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

describe("platform API construction callers", () => {
  it("closes every platform host, Payments service and platform actor middleware consumer", () => {
    const repositoryRoot = repositoryRootFromTests().split("\\").join("/");
    const sourceFiles = collectRepositorySourceFiles(repositoryRoot);

    // Includes the shared-seed bootstrap host, whose owned pools close in finally.
    // AC2's caller-held/standalone seed host in bootstrap-lock-contention.db.test.ts closes its pools in finally.
    const hostCallSites = verifyHostConstructionCensus(repositoryRoot, sourceFiles);
    expect(hostCallSites.map((entry) => entry.file)).toContain(
      "deployables/platform-api/__tests__/bootstrap-lock-contention.db.test.ts",
    );

    const paymentsServiceCallSites = countConstructionCallSites(
      sourceFiles,
      repositoryRoot,
      "createPaymentsServices",
      "export function createPaymentsServices",
    ).map((entry) => entry.file);
    expect(paymentsServiceCallSites.sort()).toEqual([
      "bounded-contexts/ordering/features/orders/api/lost-dispute-native-runner-parity.db.test.ts",
      "bounded-contexts/ordering/features/orders/api/payment-deadline-native-runner-parity.db.test.ts",
      "bounded-contexts/payments/features/payments/api/evidence-window-disposition.test.ts",
      "bounded-contexts/payments/features/payments/api/saved-instrument-attempt.db.test.ts",
      "bounded-contexts/payments/features/payments/api/webhook-inbox.db.test.ts",
      "bounded-contexts/payments/features/wallet-funding/api/capture.db.test.ts",
      "bounded-contexts/payments/features/wallet-funding/api/runtime.test.ts",
      "bounded-contexts/payments/index.ts",
      "bounded-contexts/payments/support/runtime-support/seed.ts",
      "bounded-contexts/payments/tests/payment-creation-recovery.db.test.ts",
      "bounded-contexts/payments/tests/payment-readers-creation-root.db.test.ts",
      "bounded-contexts/payments/tests/payment-reconciliation-native-runner-parity.db.test.ts",
      "bounded-contexts/payments/tests/payment-reservation-sweep.db.test.ts",
      "bounded-contexts/payments/tests/payment-retry-routing.db.test.ts",
      "bounded-contexts/payments/tests/provider-journal.db.test.ts",
      "bounded-contexts/payments/tests/refund-effect-native-runner-parity.db.test.ts",
    ]);
    const seedSource = readFileSync(
      join(repositoryRoot, "bounded-contexts/payments/support/runtime-support/seed.ts"),
      "utf8",
    );
    expect(seedSource.includes("providerModeObservation"), "the seed caller omits the port").toBe(false);

    const middlewareCallSites = countConstructionCallSites(
      sourceFiles,
      repositoryRoot,
      "createPlatformActorMiddleware",
      "export function createPlatformActorMiddleware",
    ).filter((entry) => entry.file.startsWith("deployables/platform-api/src/"));
    expect(middlewareCallSites.map((entry) => entry.count)).toEqual([1]);

    // The manifest declares exactly the one exempt route, and no other context outside the auth
    // composition declares an anonymous route at all.
    const paymentsManifest = JSON.parse(
      readFileSync(join(repositoryRoot, "bounded-contexts/payments/context.json"), "utf8"),
    ) as Readonly<{ anonymousRoutes?: readonly unknown[]; hostPorts: readonly { portName: string }[] }>;
    expect(paymentsManifest.anonymousRoutes).toEqual([{ routePath: PROVIDER_MODE_PATH, methods: ["GET"] }]);
    expect(paymentsManifest.hostPorts.map((port) => port.portName)).toContain("providerModeObservation");
  });

  it("discovers and accepts a harmless test-only host construction in an arbitrary eligible sibling", () => {
    withHostCensusCorpus((root) => {
      const before = verifyHostConstructionCensus(root);
      const totalCalls = (sites: typeof before) => sites.reduce((total, entry) => total + entry.count, 0);
      expect(totalCalls(before), "fixed fixture starts at the retired host-call total").toBe(26);
      const sibling = "deployables/platform-api/__tests__/nested/new-host-control.mts";
      mkdirSync(dirname(join(root, sibling)), { recursive: true });
      writeFileSync(join(root, sibling), ["createPlatformApiHost", "({});"].join(""));

      const after = verifyHostConstructionCensus(root);
      expect(after).toContainEqual({ file: sibling, count: 1 });
      expect(totalCalls(after)).toBe(totalCalls(before) + 1);
      expect(() => expect(totalCalls(after)).toBe(26), "the addition rejects the retired literal").toThrow();
    });
  });

  it("discovers and rejects an unclassified production host owner", () => {
    withHostCensusCorpus((root) => {
      const file = join(root, "deployables/platform-api/src/unclassified-host.mts");
      writeFileSync(file, ["createPlatformApiHost", "({});"].join(""));
      expect(() => verifyHostConstructionCensus(root)).toThrow("closed production host owner classification");
    });
  });

  it("rejects a missing required production host owner", () => {
    withHostCensusCorpus((root) => {
      rmSync(join(root, "deployables/platform-api/src/bootstrap.ts"));
      expect(() => verifyHostConstructionCensus(root)).toThrow("closed production host owner classification");
    });
  });

  it("rejects missing provider observation wiring in the serving host", () => {
    withHostCensusCorpus((root) => {
      verifyHostConstructionCensus(root);
      writeFileSync(join(root, "deployables/platform-api/src/main.ts"), ["createPlatformApiHost", "({});"].join(""));
      expect(() => verifyHostConstructionCensus(root)).toThrow("serving host provider observation wiring");
    });
  });
});
