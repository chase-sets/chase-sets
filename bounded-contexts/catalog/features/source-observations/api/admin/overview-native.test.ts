import { execFileSync } from "node:child_process";
import { isAbsolute } from "node:path";
import { expect, it } from "vitest";
import {
  incumbentOverview,
  listedExtensionIssueCount,
  nativeOverviewInput,
  overviewCases,
} from "./overview-native.test-support";

const binary = process.env.CATALOG_OVERVIEW_PARITY_BINARY;

it("pins the long and daily activity windows, distinct active authority, and safe diagnostics", () => {
  const full = incumbentOverview(overviewCases[0]!.input);
  const daily = incumbentOverview(overviewCases[1]!.input);
  const diagnostics = incumbentOverview(overviewCases[5]!.input);
  const unit = (view: typeof full) => view.unitActivity.units.find(({ unitKey }) => unitKey === "first");
  expect(unit(full)?.recentJobs).toHaveLength(12);
  expect(unit(daily)?.recentJobs).toHaveLength(10);
  expect(full.activeJobs).toMatchObject({ completeness: "incomplete", items: [{ jobId: "running-{total}" }, {}, {}] });
  expect(full.activeJobs.items[0]?.summary).toContain("running-{total}");
  const jobs = unit(diagnostics)?.recentJobs ?? [];
  expect(jobs).toHaveLength(2);
  expect(jobs[0]?.result?.redactedFailureReasons).toEqual([
    "http://example.test/ api key = [redacted]",
    "Bearer:[redacted]",
    "bad [redacted-url] and secret = [redacted]",
  ]);
  const clipped = jobs[1]?.result?.redactedFailureReasons[0];
  expect(clipped?.length).toBe(240);
  expect(clipped?.charCodeAt(239)).toBe(0xd83d);
});

it("keeps profile audit history partial, stable at timestamp ties, and free of raw diagnostics", () => {
  const fullCase = overviewCases.find(({ name }) => name.startsWith("full audit timeline"))!;
  const dailyCase = overviewCases.find(({ name }) => name.startsWith("daily audit is unavailable"))!;
  const { auditLifecycle } = incumbentOverview(fullCase.input);
  const { entries } = auditLifecycle;
  expect(auditLifecycle.projectionStatus).toBe("partial");
  expect(entries.slice(0, 7).map(({ eventName }) => eventName)).toEqual([
    "profile-created",
    "profile-section-edited",
    "profile-activated",
    "profile-retired",
    "profile-section-edited",
    "import-job-started",
    "reapply-run-executed",
  ]);
  const find = (id: string) => entries.find(({ eventId }) => eventId === id);
  expect(find("profile-activated:scrydex:active-v1")).toMatchObject({
    actorUserId: "fixture-editor",
    unitKey: "first",
    diagnosticCodes: ["invalid-profile", "invalid-profile"],
    summary: "Source {profileVersion} profile active-v1 is active.",
  });
  expect(find("profile-deprecated:tcgdex:deprecated-v1")).toMatchObject({
    actorUserId: "fixture-creator",
    occurredAt: "2026-06-25T11:00:02.000Z",
    unitKey: "free",
  });
  expect(find("profile-retired:tcgdex:retired-v1")).toMatchObject({
    unitKey: null,
    actorUserId: null,
    occurredAt: auditLifecycle.generatedAt,
  });
  expect(find("job:audit-import")).toMatchObject({ diagnosticCodes: [], actorUserId: null });
  expect(find("job:audit-reapply")).toMatchObject({
    diagnosticCodes: ["job-error"],
    profileVersion: "v1",
    unitKey: "required",
  });
  expect(find("job:explicit-unregistered")).toMatchObject({ unitKey: null });
  expect(find("job:running-{total}")).toBeUndefined();
  expect(JSON.stringify(entries)).not.toMatch(/raw-profile-diagnostic|raw-actor-account|raw diagnostic/);
  expect(incumbentOverview(dailyCase.input).auditLifecycle).toMatchObject({
    projectionStatus: "unavailable",
    entries: [],
  });
});

it("keeps only valid spend at the overview clock, preserves order and caps before filtering", () => {
  const read = (prefix: string) => incumbentOverview(overviewCases.find(({ name }) => name.startsWith(prefix))!.input);
  const scrydex = (view: ReturnType<typeof read>) =>
    view.providerReadiness.providers.find(({ providerKey }) => providerKey === "scrydex");
  const onlyValid = read("Count Spend is strict");
  expect(scrydex(onlyValid)?.countSpend?.map(({ debitId }) => debitId)).toEqual([
    "offset-observation",
    "past-expiry",
    "exact-response-clock",
  ]);
  expect(scrydex(onlyValid)?.usageBudget).toMatchObject({ freshness: "fresh", creditBalance: 0 });
  expect(onlyValid.providerSendWindow).toEqual({ state: "disabled" });
  expect(onlyValid.providerReadiness.providers.find(({ providerKey }) => providerKey === "tcgdex")).not.toHaveProperty(
    "countSpend",
  );
  expect(scrydex(read("Count Spend caps positions"))?.countSpend?.map(({ debitId }) => debitId)).toEqual(["hundredth"]);
  expect(scrydex(read("Count Spend invalid response clock"))?.countSpend).toEqual([]);
  expect(scrydex(read("Count Spend non-array"))?.countSpend).toEqual([]);
  expect(scrydex(read("Count Spend never creates"))).toBeUndefined();
});

it("keeps every listed extension diagnostic and drops each token outside the vocabularies", () => {
  const diagnostics = (prefix: string) =>
    incumbentOverview(overviewCases.find(({ name }) => name.startsWith(prefix))!.input)
      .unitActivity.units.find(({ unitKey }) => unitKey === "first")!
      .recentJobs.map(({ jobId, result }) => [jobId, result?.extensionDiagnostics]);
  const listed = [
    ...diagnostics("operator-extension diagnostics: every listed path, first"),
    ...diagnostics("operator-extension diagnostics: every listed path, remaining"),
  ];
  // Each job: its origin, its endpoint code, then one line per issue.
  expect(listed.flatMap(([, lines]) => (lines as string[]).slice(2))).toHaveLength(listedExtensionIssueCount);
  expect(Object.fromEntries(listed)["extension-listed-0"]).toEqual(
    expect.arrayContaining(["recheck-refused", "endpoint http-not-success", "search $ invalid_type (missing)"]),
  );
  expect(Object.fromEntries(diagnostics("operator-extension diagnostics: refused"))).toEqual({
    "extension-refused-tokens": ["detail skus[].sku too_big (string)"],
    "extension-capped": undefined,
    "extension-first-truthy": undefined,
    "extension-later-detail": ["sealed-parts-abandoned", "endpoint refused"],
    "extension-array-detail": undefined,
    "extension-empty-detail": undefined,
    "extension-absent": undefined,
  });
});

it.skipIf(binary === undefined)("assembles the complete incumbent overview response in Rust", () => {
  if (!binary || !isAbsolute(binary)) throw new Error("Expected an absolute Catalog overview parity binary path.");
  const actual = JSON.parse(
    execFileSync(binary, [], {
      input: JSON.stringify(overviewCases.map(({ input }) => nativeOverviewInput(input))),
      encoding: "utf8",
      timeout: 10_000,
      maxBuffer: 512 * 1024,
    }),
  );
  expect(actual).toHaveLength(overviewCases.length);
  overviewCases.forEach(({ name, input }, index) =>
    expect(actual[index], name).toStrictEqual(incumbentOverview(input)),
  );
});
