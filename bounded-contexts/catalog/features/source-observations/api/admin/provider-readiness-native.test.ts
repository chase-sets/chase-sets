import { execFileSync } from "node:child_process";
import { isAbsolute } from "node:path";
import { expect, it } from "vitest";
import { buildProviderReadiness } from "./admin-control-plane-overview";
import { incumbentProviderReadinessInput, providerReadinessCases } from "./provider-readiness-native.test-support";

const binary = process.env.CATALOG_PROVIDER_READINESS_PARITY_BINARY;

it("pins the incumbent's diagnostic precedence and aged balance boundary", () => {
  const cases = new Map(
    providerReadinessCases.map(({ name, input }) => [
      name,
      buildProviderReadiness(incumbentProviderReadinessInput(input)),
    ]),
  );
  const grouped = cases.get("grouping and diagnostics")!;
  expect(grouped.map(({ providerKey }) => providerKey)).toEqual(["reference-cards", "scrydex", "tcgdex"]);
  expect(grouped[1]).toMatchObject({
    unitKeys: ["first", "required", "blocked"],
    credentialReadiness: "blocked",
    credentialRequirement: "required",
    rateLimitStatus: { status: "degraded", diagnosticCodes: ["throttle", "throttle"] },
    optionQueryHealth: { status: "blocked", message: "Option fetch unavailable" },
  });
  expect(cases.get("fresh at boundary")![0]?.usageBudget).toMatchObject({ freshness: "fresh", creditBalance: 0 });
  expect(cases.get("stale at expiry boundary")![0]?.usageBudget).toMatchObject({
    freshness: "stale",
    creditBalance: 0,
  });
  expect(cases.get("unavailable after expiry")![0]?.usageBudget).toMatchObject({
    freshness: "unavailable",
    creditBalance: null,
    billingPeriod: null,
  });
});

it.skipIf(binary === undefined)("projects the same complete provider readiness rows in Rust", () => {
  if (!binary || !isAbsolute(binary)) throw new Error("Expected an absolute Catalog parity binary path.");
  const actual = JSON.parse(
    execFileSync(binary, [], {
      input: JSON.stringify(providerReadinessCases.map(({ input }) => input)),
      encoding: "utf8",
      timeout: 10_000,
      maxBuffer: 256 * 1024,
    }),
  );
  const expected = providerReadinessCases.map(({ input }) =>
    buildProviderReadiness(incumbentProviderReadinessInput(input)),
  );
  providerReadinessCases.forEach(({ name }, index) => expect(actual[index], name).toStrictEqual(expected[index]));
  expect(actual).toHaveLength(expected.length);
});
