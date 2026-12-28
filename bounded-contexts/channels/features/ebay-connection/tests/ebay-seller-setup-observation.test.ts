import { afterEach, describe, expect, it, vi } from "vitest";
import { createPostgresEventStore } from "@chase-sets/event-core-postgres";
import { observeSelectedSetup } from "../api/setup-observation";
import { createEbaySellerSetupReconciliation } from "../api/setup-reconciliation";
import { type SetupRead } from "../api/setup-listing";
import { materialFingerprint, parseLocationItem, parsePolicyItem } from "../domain/setup-material";
import {
  decodeChannelSellerSetupEligibility,
  ebaySellerSetupReconciliationPolicy,
  sellerSetupNextSchedule,
  sellerSetupWorkId,
} from "../domain/setup-reconciliation";
import { currentSetupProblems, type SetupProblem } from "../domain/setup-problems";
import { choice, grant, location, policy, setupRead } from "./setup-fixtures";

const baseline = {
  connectionId: "chn_synthetic",
  setupGeneration: 1,
  policies: choice().policies.map((p) => ({
    ...p,
    materialFingerprint: materialFingerprint(parsePolicyItem(p.policyType, policy(p.policyType))),
  })),
  locationPairs: choice().locationPairs.map((p) => ({
    ...p,
    materialFingerprint: materialFingerprint(parseLocationItem(location())),
  })),
};
const at = new Date("2026-11-20T00:00:00.000Z");
const token = "synthetic-token";
afterEach(() => vi.unstubAllGlobals());

describe("bounded eBay seller setup observation", () => {
  const answering =
    (part: string, answer: unknown): SetupRead =>
    (url, token, signal) =>
      url.includes(part) ? Promise.resolve(answer) : setupRead(url, token, signal);
  const payments = (item: unknown) => ({ total: 1, paymentPolicies: [item] });
  const locations = (...items: unknown[]) => ({ total: items.length, limit: 100, locations: items });

  it.each<[string, SetupRead]>([
    ["nothing", setupRead],
    ["a renamed policy", answering("payment_policy", payments(policy("payment", "renamed")))],
    [
      "a policy that also covers vehicles",
      answering(
        "payment_policy",
        payments({
          ...policy("payment"),
          categoryTypes: [{ name: "MOTORS_VEHICLES" }, { name: "ALL_EXCLUDING_MOTORS_VEHICLES" }],
        }),
      ),
    ],
    ["a policy without categories", answering("payment_policy", payments({ ...policy("payment"), categoryTypes: [] }))],
    [
      "a location nobody chose",
      answering("/location", locations(location(), { ...location("other"), merchantLocationStatus: "DISABLED" })),
    ],
    ["a location with a new field", answering("/location", locations({ ...location(), newField: true }))],
  ])("keeps the setup in use after %s", async (_change, read) => {
    await expect(observeSelectedSetup(baseline, grant(token), read)).resolves.toEqual({
      result: "current",
      problems: [],
    });
  });

  it.each<[string, SetupRead, object]>([
    [
      "covers only vehicles",
      answering("return_policy", {
        total: 1,
        returnPolicies: [{ ...policy("return"), categoryTypes: [{ name: "MOTORS_VEHICLES" }] }],
      }),
      { item: "return", key: "return-1", reason: "unusable" },
    ],
    [
      "is turned off",
      answering("/location", locations({ ...location(), merchantLocationStatus: "DISABLED" })),
      { item: "location", key: "warehouse-1", reason: "unusable" },
    ],
  ])("asks for the seller when what they chose %s", async (_change, read, problem) => {
    await expect(observeSelectedSetup(baseline, grant(token), read)).resolves.toEqual({
      result: "attention-required",
      problems: [problem],
    });
  });

  it.each(["count", "short-page", "429", "5xx", "deadline", "cap+1"])(
    "classifies %s alongside drift as unknown",
    async (mode) => {
      const controller = new AbortController();
      const fetch = vi.fn<typeof globalThis.fetch>(async (input) => {
        const url = new URL(String(input));
        if (url.pathname.includes("payment_policy")) return Response.json({ total: 0 });
        if (!url.pathname.includes("/location"))
          return Response.json(await setupRead(String(url), token, controller.signal));
        if (mode === "429" || mode === "5xx") return new Response(null, { status: mode === "429" ? 429 : 503 });
        if (mode === "deadline") controller.abort();
        if (mode === "cap+1") {
          const offset = Number(url.searchParams.get("offset"));
          return Response.json({
            total: 4701,
            offset,
            limit: 100,
            locations: Array.from({ length: 100 }, (_, i) =>
              location(i + offset === 0 ? "warehouse-1" : `unselected-${i + offset}`),
            ),
            next: `${url.origin}${url.pathname}?offset=${offset + 100}&limit=100`,
          });
        }
        return Response.json({
          total: mode === "count" ? 2 : mode === "short-page" ? 101 : 1,
          limit: 100,
          locations: [location()],
          ...(mode === "short-page"
            ? { next: "https://example.invalid/sell/inventory/v1/location?offset=100&limit=100" }
            : {}),
        });
      });
      vi.stubGlobal("fetch", fetch);
      await expect(observeSelectedSetup(baseline, grant(token), undefined, controller.signal)).resolves.toEqual({
        result: "unknown",
        problems: [],
      });
      expect(fetch.mock.calls.every(([url]) => new URL(String(url)).origin === "https://api.sandbox.ebay.com")).toBe(
        true,
      );
      expect(fetch).toHaveBeenCalledTimes(mode === "cap+1" ? 50 : 4);
    },
  );

  const notFound = {
    errorId: 20404,
    domain: "API_ACCOUNT",
    category: "REQUEST",
    message: "paymentPolicyId not found.",
  };
  it.each<[string, boolean, () => Response]>([
    ["not found with status 400", true, () => Response.json({ errors: [notFound] }, { status: 400 })],
    ["not found with status 404", true, () => Response.json({ errors: [notFound] }, { status: 404 })],
    ["the policy itself", false, () => Response.json(policy("payment"))],
    ["another error", false, () => Response.json({ errors: [{ ...notFound, errorId: 20403 }] }, { status: 400 })],
    [
      "another part of eBay",
      false,
      () => Response.json({ errors: [{ ...notFound, domain: "API_INVENTORY" }] }, { status: 404 }),
    ],
    ["two errors", false, () => Response.json({ errors: [notFound, notFound] }, { status: 400 })],
    ["a bare 404", false, () => new Response(null, { status: 404 })],
    ["not found with status 500", false, () => Response.json({ errors: [notFound] }, { status: 500 })],
  ])("takes an empty policy list for a deletion only when eBay answers %s: %s", async (_answer, gone, answer) => {
    const fetch = vi.fn<typeof globalThis.fetch>(async (input) => {
      const url = String(input);
      if (url.endsWith("/payment_policy/payment-1")) return answer();
      if (url.includes("payment_policy")) return Response.json({ total: 0 });
      return Response.json(await setupRead(url, token, AbortSignal.timeout(1000)));
    });
    vi.stubGlobal("fetch", fetch);
    await expect(observeSelectedSetup(baseline, grant(token))).resolves.toEqual(
      gone
        ? { result: "attention-required", problems: [{ item: "payment", key: "payment-1", reason: "missing" }] }
        : { result: "unknown", problems: [] },
    );
    expect(fetch).toHaveBeenCalledTimes(5);
  });

  it.each([25805, 25806])("requires captured deletion class %s with otherwise complete evidence", async (errorId) => {
    const fetch = vi.fn<typeof globalThis.fetch>(async (input) => {
      const url = String(input);
      if (url.endsWith("/location/warehouse-1"))
        return Response.json(
          {
            errors: [
              { errorId, domain: "API_INVENTORY", category: "REQUEST", message: "merchantLocationKey not found." },
            ],
          },
          { status: 404 },
        );
      if (url.includes("/location?")) return Response.json({ total: 0, limit: 100, locations: [] });
      return Response.json(await setupRead(url, token, AbortSignal.timeout(1000)));
    });
    vi.stubGlobal("fetch", fetch);
    await expect(observeSelectedSetup(baseline, grant(token))).resolves.toEqual(
      errorId === 25805
        ? { result: "attention-required", problems: [{ item: "location", key: "warehouse-1", reason: "missing" }] }
        : { result: "unknown", problems: [] },
    );
    expect(fetch).toHaveBeenCalledTimes(5);
  });
});

it("overrules what the check recorded only where eBay's full list shows the item working again", () => {
  const complete = (...items: ReturnType<typeof parsePolicyItem>[]) => ({ status: "complete", items });
  const lists = {
    fulfillment: complete(parsePolicyItem("fulfillment", policy("fulfillment"))),
    payment: complete(parsePolicyItem("payment", policy("payment"))),
    return: complete(parsePolicyItem("return", policy("return"))),
    locations: complete(parseLocationItem(location())),
  };
  const problem = (item: SetupProblem["item"], reason: SetupProblem["reason"]): SetupProblem => ({
    item,
    key: item === "location" ? "warehouse-1" : `${item}-1`,
    reason,
  });
  const gone = problem("payment", "missing");
  expect(currentSetupProblems([gone], baseline, lists)).toEqual({ problems: [], over: true });
  expect(currentSetupProblems([], baseline, lists)).toEqual({ problems: [], over: false });
  // An empty list neither confirms nor starts a deletion, and a partial one says nothing.
  const empty = { ...lists, payment: complete() };
  expect(currentSetupProblems([gone], baseline, empty)).toEqual({ problems: [gone], over: false });
  expect(currentSetupProblems([], baseline, empty)).toEqual({ problems: [], over: false });
  const partial = { ...lists, payment: { status: "incomplete", items: [] } };
  expect(currentSetupProblems([gone], baseline, partial)).toEqual({ problems: [gone], over: false });
  const vehicles = parsePolicyItem("payment", { ...policy("payment"), categoryTypes: [{ name: "MOTORS_VEHICLES" }] });
  expect(currentSetupProblems([gone], baseline, { ...lists, payment: complete(vehicles) })).toEqual({
    problems: [problem("payment", "unusable")],
    over: false,
  });
  expect(currentSetupProblems([problem("location", "unusable"), gone], baseline, empty)).toEqual({
    problems: [gone],
    over: true,
  });
});

it("pins the controller tuple, work identity and the closed eligibility discriminant", () => {
  const { defaultValue } = ebaySellerSetupReconciliationPolicy;
  expect(defaultValue).toEqual({ cadenceSeconds: 86400, retryBackoffSeconds: [60, 300, 1800, 7200], maxAttempts: 5 });
  expect(() =>
    ebaySellerSetupReconciliationPolicy.decodeValue({ ...defaultValue, retryBackoffSeconds: [1, 2, 3, 4] }),
  ).toThrow();
  const firstWork = sellerSetupWorkId(baseline.connectionId, 1, "fallback", 1);
  expect([
    sellerSetupWorkId(baseline.connectionId, 1, '["pol_synthetic","2"]', 1),
    sellerSetupWorkId(baseline.connectionId, 1, "fallback", 2),
    sellerSetupWorkId(baseline.connectionId, 2, "fallback", 1),
  ]).not.toContain(firstWork);
  expect(
    [1, 2, 3, 4, 5].map((n) => (sellerSetupNextSchedule("unknown", n, at).dueAt.getTime() - at.getTime()) / 1000),
  ).toEqual([60, 300, 1800, 7200, 86400]);
  const fact = {
    schemaVersion: "ChannelSellerSetupEligibility/v1",
    connectionId: baseline.connectionId,
    setupGeneration: 1,
    scheduleGeneration: 1,
    result: "unknown",
    eligible: false,
    observedAt: at.toISOString(),
  };
  expect(decodeChannelSellerSetupEligibility(fact)).toEqual(fact);
  const problems = [{ item: "payment", key: "payment-1", reason: "missing" }];
  expect(decodeChannelSellerSetupEligibility({ ...fact, problems })).toEqual({ ...fact, problems });
  for (const invalid of [
    { ...fact, problems: [] },
    { ...fact, problems: [{ ...problems[0], item: "billing" }] },
    { ...fact, problems: [{ ...problems[0], reason: "renamed" }] },
    { ...fact, result: "current", eligible: true, problems },
    { ...fact, eligible: true },
    { ...fact, setupGeneration: 0 },
    { ...fact, observedAt: "tomorrow" },
    { ...fact, providerMaterial: {} },
  ])
    expect(() => decodeChannelSellerSetupEligibility(invalid)).toThrow();
});

it("does no database or provider work where eBay is not configured", async () => {
  const unexpected = vi.fn(async (): Promise<never> => {
    throw new Error("synthetic work without eBay");
  });
  const db = { query: unexpected, connect: unexpected };
  const reconciliation = createEbaySellerSetupReconciliation({
    db,
    eventStore: createPostgresEventStore({ pool: db }),
    health: { readConnectionHealth: unexpected, submitObservation: unexpected },
    ebayConnection: { environment: null, withSellerSetupCredential: unexpected },
    read: unexpected,
  });
  await expect(reconciliation.sweep()).resolves.toBe(0);
  expect(unexpected).not.toHaveBeenCalled();
});
