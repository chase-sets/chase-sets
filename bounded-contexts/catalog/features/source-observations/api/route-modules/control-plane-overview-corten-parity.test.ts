import { execFileSync } from "node:child_process";
import { isAbsolute } from "node:path";
import { expect, it, vi } from "vitest";
import type { CountSpend } from "../../../scope-sync-batches/domain/count-acquisition";
import { nativeOverviewInput, overviewCases } from "../admin/overview-native.test-support";
import { listCatalogProviderProfileVersionReviews } from "../providers/provider-profile-review";
import type { SourceObservationRouteServices } from "../route";
import { buildApp, context, mutableProfileStore, profileVersion } from "./route-test-harness";

const path = "/source-observations/integration-control-plane/overview";
const seed = overviewCases[0]!.input;
const active = seed.activeJobs;
if (!active || !("items" in active)) throw new Error("Expected the retained overview job snapshot.");
const activeJobs = active.items;
const profile = profileVersion("scrydex", {
  profileVersion: "overview-wire-v1",
  lifecycle: "active",
  authoringAudit: {
    createdAt: "2026-06-25T11:58:00.000Z",
    updatedAt: "2026-06-25T11:59:00.000Z",
    createdByUserId: "fixture-profile-owner",
    updatedForAccountId: "fixture-private-account",
  },
});
const visibleDebit: CountSpend = {
  debitId: "fixture-visible-debit",
  quoteId: "fixture-quote",
  kind: "cards",
  credits: 1,
  outcome: "complete",
  debitedAt: "2026-06-25T11:59:59.000Z",
  observedAt: seed.generatedAt,
  expiresAt: null,
};
const countSpend = [
  visibleDebit,
  { ...visibleDebit, debitId: "fixture-future-debit", debitedAt: "2026-06-25T12:00:01.001Z" },
];

type Window = Awaited<ReturnType<NonNullable<SourceObservationRouteServices["getProviderSendWindow"]>>>;
type Case = Readonly<{
  name: string;
  method: "GET" | "HEAD";
  query: string;
  permissions: ["catalog.view"] | ["catalog.manage"] | null;
  window: Window | null;
  legacy: boolean;
  installedSources: boolean;
  expectedStatus: number;
  expectedReads: readonly string[];
}>;
const full = {
  method: "GET",
  query: "",
  permissions: ["catalog.view"],
  window: { state: "disabled" },
  legacy: false,
  installedSources: false,
  expectedStatus: 200,
  expectedReads: ["active", "readiness", "recent", "window"],
} as const satisfies Omit<Case, "name">;

const cases: readonly Case[] = [
  {
    ...full,
    name: "anonymous ignores spoofed authority headers",
    permissions: null,
    installedSources: true,
    expectedStatus: 401,
    expectedReads: [],
  },
  {
    ...full,
    name: "manage in isolation does not imply view",
    permissions: ["catalog.manage"],
    expectedStatus: 403,
    expectedReads: [],
  },
  {
    ...full,
    name: "window absence refuses without loading overview",
    query: "?provider-send-window=true&provider-send-window=false",
    window: null,
    expectedStatus: 503,
    expectedReads: [],
  },
  {
    ...full,
    name: "a stored unavailable window preserves its refusal",
    query: "?provider-send-window=tr%75e",
    window: { state: "unavailable", refusal: "authority-unavailable" },
    expectedStatus: 503,
    expectedReads: ["window"],
  },
  {
    ...full,
    name: "first true selects only the provider window",
    query: "?provider-send-window=true&provider-send-window=false",
    expectedReads: ["window"],
  },
  {
    ...full,
    name: "first false selects the full overview",
    query: "?provider-send-window=false&provider-send-window=true",
  },
  {
    ...full,
    name: "encoded daily wins over a later duplicate",
    query: "?audience=d%61ily&audience=full",
  },
  {
    ...full,
    name: "wrong case chooses the full audit view",
    query: "?audience=Daily&provider-send-window=TRUE",
  },
  {
    ...full,
    name: "missing active snapshot uses the legacy source",
    legacy: true,
    expectedReads: ["legacyActive", "readiness", "recent", "window"],
  },
  {
    ...full,
    name: "installed profile and spend contribute to the full overview",
    installedSources: true,
    expectedReads: ["active", "profiles", "readiness", "recent", "spend", "window"],
  },
  {
    ...full,
    name: "installed profiles are not exposed in the daily audit",
    query: "?audience=daily",
    installedSources: true,
    expectedReads: ["active", "profiles", "readiness", "recent", "spend", "window"],
  },
  {
    ...full,
    name: "window-only request bypasses installed profile and spend sources",
    query: "?provider-send-window=true",
    installedSources: true,
    expectedReads: ["window"],
  },
  { ...full, name: "HEAD remains bodyless", method: "HEAD" },
  {
    ...full,
    name: "HEAD refusal remains bodyless",
    method: "HEAD",
    permissions: ["catalog.manage"],
    expectedStatus: 403,
    expectedReads: [],
  },
];

function body(text: string): unknown {
  return text === "" ? null : JSON.parse(text);
}

async function hono(test: Case) {
  const reads: string[] = [];
  const services = {
    ...(test.window === null
      ? {}
      : {
          getProviderSendWindow: async () => {
            reads.push("window");
            return test.window;
          },
        }),
    getCatalogIntegrationControlPlaneReadiness: async () => {
      reads.push("readiness");
      return seed.readiness;
    },
    listRecentIntegrationJobs: async (input: unknown) => {
      expect(input).toEqual({ context });
      reads.push("recent");
      return seed.recentJobs;
    },
    ...(test.legacy
      ? {
          listActiveIntegrationJobs: async (input: unknown) => {
            expect(input).toEqual({ context });
            reads.push("legacyActive");
            return activeJobs;
          },
        }
      : {
          listActiveIntegrationJobSnapshot: async (input: unknown) => {
            expect(input).toEqual({ context });
            reads.push("active");
            return { items: activeJobs, completeness: "complete" };
          },
        }),
  } as unknown as SourceObservationRouteServices;
  const store = mutableProfileStore([profile]);
  const response = await buildApp(
    services,
    test.installedSources
      ? {
          ...store,
          listProfileVersions: async (providerKey) => {
            reads.push("profiles");
            return store.listProfileVersions(providerKey);
          },
        }
      : undefined,
    test.permissions === null ? null : { permissions: test.permissions },
    undefined,
    undefined,
    undefined,
    test.installedSources
      ? async () => {
          reads.push("spend");
          return countSpend;
        }
      : undefined,
  ).request(path + test.query, {
    method: test.method,
    headers: { "x-catalog-permission": "catalog.view", "x-user-id": "usr_test" },
  });
  const value = body(await response.text());
  expect(response.status, test.name).toBe(test.expectedStatus);
  expect(reads.sort(), test.name).toEqual(test.expectedReads);
  if (test.method === "HEAD") expect(value, test.name).toBeNull();
  else if (test.query === "?audience=daily" || test.query.startsWith("?audience=d%61ily")) {
    expect(value, test.name).toMatchObject({ auditLifecycle: { projectionStatus: "unavailable", entries: [] } });
  }
  if (test.expectedReads.includes("spend")) {
    expect(value, test.name).toMatchObject({
      providerReadiness: {
        providers: expect.arrayContaining([
          expect.objectContaining({ providerKey: "scrydex", countSpend: [visibleDebit] }),
        ]),
      },
    });
  }
  if (test.installedSources && test.query === "" && test.expectedStatus === 200) {
    expect(value, test.name).toMatchObject({
      auditLifecycle: {
        entries: expect.arrayContaining([
          expect.objectContaining({
            eventName: "profile-activated",
            profileVersion: profile.profileVersion,
            actorUserId: "fixture-profile-owner",
          }),
        ]),
      },
    });
    expect(JSON.stringify(value), test.name).not.toContain("fixture-private-account");
  }
  return { status: response.status, contentType: response.headers.get("content-type"), body: value, reads };
}

const binary = process.env.CATALOG_CONTROL_PLANE_OVERVIEW_WIRE_BINARY;

it.skipIf(binary === undefined)("matches actual Hono overview and detached Corten GET/HEAD wire behavior", async () => {
  if (!binary || !isAbsolute(binary) || /^[/\\]{2}/u.test(binary))
    throw new Error("Expected an absolute local Catalog overview probe.");

  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(seed.generatedAt));
  try {
    const expected = await Promise.all(cases.map(hono));
    const profiles = await listCatalogProviderProfileVersionReviews(mutableProfileStore([profile]));
    const nativeControls = [
      { ...full, scopeMissing: true },
      { ...full, failReadiness: true },
    ];
    const responses = JSON.parse(
      execFileSync(binary, [], {
        input: JSON.stringify({
          generatedAt: seed.generatedAt,
          readiness: seed.readiness,
          recentJobs: seed.recentJobs,
          activeJobs,
          profiles: nativeOverviewInput({ ...seed, profiles }).profiles,
          countSpend,
          jobSummary: seed.jobSummaryTemplate,
          profileCreated: seed.profileAuditTemplates.created,
          profileEdited: seed.profileAuditTemplates.edited,
          profileLifecycle: seed.profileAuditTemplates.lifecycle,
          cases: [...cases, ...nativeControls],
        }),
        env: {},
        encoding: "utf8",
        timeout: 10_000,
        maxBuffer: 512 * 1024,
        stdio: ["pipe", "pipe", "pipe"],
      }),
    ) as Array<{ status: number; contentType: string; body: string; reads: string[] }>;
    expect(responses).toHaveLength(cases.length + nativeControls.length);
    cases.forEach((test, index) => {
      const response = responses[index]!;
      expect({ ...response, body: body(response.body) }, test.name).toStrictEqual(expected[index]);
    });
    expect(responses[cases.length]).toMatchObject({ status: 200, reads: ["readiness", "window"] });
    const failed = responses.at(-1)!;
    expect(failed.status).toBe(500);
    expect(body(failed.body)).toEqual({ error: { code: "internal_error", message: "Internal server error." } });
  } finally {
    vi.useRealTimers();
  }
});
