import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import { createInMemoryEventStore } from "@chase-sets/event-core/test-support";
import { defaultPostagePolicy, type PostagePolicy } from "@chase-sets/product-measures";
import { storeThatLosesAnswers } from "@chase-sets/platform-runtime/commit-outcome-test-support";
import type { FulfillmentApiEnv } from "../../../api";
import { createChannelShippingPreferencesMcpHandlers } from "../api/mcp";
import { createChannelShippingPreferences, type ChannelShippingPreferencesView } from "../api/shipping-preferences";
import { createChannelShippingPreferencesRoutes } from "../api/shipping-preferences-route";
import {
  overLimit,
  parseShippingPreferences,
  preferredPolicy,
  shippingLimits,
  standardShippingPreferences,
} from "../domain/shipping-preferences";

const mine = {
  maxLetterCards: 15,
  envelopeWeightOunces: 0.5,
  parcelPackingWeightOunces: 2.5,
  expeditedService: "GroundAdvantage",
} as const;

function setup(policy: (() => Promise<PostagePolicy>) | undefined = async () => defaultPostagePolicy) {
  const { eventStore: store } = createInMemoryEventStore();
  const services = createChannelShippingPreferences({ store, policy });
  const as = (accountId = "acc_seller", permissions = ["fulfillment.view", "fulfillment.manage"]) => {
    const actor = { accountId, tenantId: "tnt_1", userId: "usr_1", permissions };
    const app = new Hono<FulfillmentApiEnv>()
      .use("*", async (c, next) => {
        c.set("actor", actor as never);
        c.set("context", {
          tenantId: "tnt_1",
          audit: { performedByUserId: "usr_1", forAccountId: accountId },
        } as never);
        await next();
      })
      .route("/", createChannelShippingPreferencesRoutes(services));
    return {
      get: () => app.request("/"),
      put: (body: unknown) =>
        app.request("/", {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        }),
    };
  };
  return { store, services, as };
}

describe("channel shipping preferences", () => {
  it("shows today's rules and the carrier limits to a seller who saved nothing", async () => {
    const { as, store } = setup();
    const standard = {
      maxLetterCards: 8,
      envelopeWeightOunces: 0.4,
      parcelPackingWeightOunces: 2,
      expeditedService: "Priority",
    };
    expect(await (await as().get()).json()).toEqual({
      saved: false,
      version: 0,
      preferences: standard,
      standard,
      limits: {
        maxLetterCards: 20,
        envelopeWeightOunces: { min: 0.1, max: 3 },
        parcelPackingWeightOunces: { min: 0.1, max: 32 },
        letterWeightOunces: 3.5,
        letterThicknessInches: 0.25,
        trackedFromAmount: 50,
        signatureFromAmount: 250,
        insuranceFromAmount: 500,
      },
    });
    expect(await store.readAll()).toHaveLength(0);
  });

  it("saves once per change, for that account alone, and answers a repeated save", async () => {
    const { as, store } = setup();
    const saved = await as().put({ version: 0, preferences: mine });
    expect(saved.status).toBe(200);
    const view = (await saved.json()) as ChannelShippingPreferencesView;
    expect(view).toMatchObject({ saved: true, preferences: mine, standard: { maxLetterCards: 8 } });
    expect(await (await as().get()).json()).toEqual(view);
    // The same save again, as a retry sends it, changes nothing.
    expect(await (await as().put({ version: 0, preferences: mine })).json()).toEqual(view);
    expect(await store.readAll()).toHaveLength(1);
    expect(await (await as("acc_other").get()).json()).toMatchObject({
      saved: false,
      preferences: { maxLetterCards: 8 },
    });
    const next = { ...mine, maxLetterCards: 12 };
    expect(await (await as().put({ version: view.version, preferences: next })).json()).toMatchObject({
      preferences: next,
    });
    // A save that never saw that change is refused rather than replacing it.
    const stale = await as().put({ version: view.version, preferences: { ...mine, maxLetterCards: 3 } });
    expect(stale.status).toBe(409);
    expect(await stale.json()).toMatchObject({ error: { code: "preferences_changed" } });
    expect(await store.readAll()).toHaveLength(2);
  });

  it("refuses values past what a letter or parcel allows, and anything malformed", async () => {
    const { as, store } = setup();
    for (const [change, field] of [
      [{ maxLetterCards: 21 }, "maxLetterCards"],
      [{ envelopeWeightOunces: 3.1 }, "envelopeWeightOunces"],
      [{ parcelPackingWeightOunces: 32.1 }, "parcelPackingWeightOunces"],
    ] as const) {
      const refused = await as().put({ version: 0, preferences: { ...mine, ...change } });
      expect(refused.status).toBe(400);
      expect(await refused.json()).toMatchObject({ error: { code: "over_limit", field } });
    }
    for (const change of [
      { maxLetterCards: 0 },
      { maxLetterCards: 8.5 },
      { maxLetterCards: "8" },
      { envelopeWeightOunces: 0 },
      { envelopeWeightOunces: 0.45 },
      { parcelPackingWeightOunces: null },
      { expeditedService: "First" },
      { flats: true },
    ])
      expect(parseShippingPreferences({ ...mine, ...change }), JSON.stringify(change)).toBeNull();
    const { expeditedService: _left, ...partial } = mine;
    for (const body of [
      null,
      [],
      { version: 0 },
      { preferences: mine },
      { version: -1, preferences: mine },
      { version: 0, preferences: partial },
      { version: 0, preferences: mine, extra: 1 },
    ])
      expect((await as().put(body)).status, JSON.stringify(body)).toBe(400);
    expect(await store.readAll()).toHaveLength(0);
  });

  it("lets anyone who sees shipments read them, and only a shipping manager save them", async () => {
    const { as } = setup();
    const viewer = as("acc_seller", ["fulfillment.view"]);
    expect((await viewer.get()).status).toBe(200);
    expect((await viewer.put({ version: 0, preferences: mine })).status).toBe(403);
    expect((await as("acc_seller", ["orders.view"]).get()).status).toBe(403);
  });

  it("reads and saves the same preferences for an agent, under the same permissions", async () => {
    const { as, services, store } = setup();
    const tools = createChannelShippingPreferencesMcpHandlers(services);
    const call = (
      name: "get" | "update",
      args: object = {},
      permissions = ["fulfillment.view", "fulfillment.manage"],
    ) =>
      tools[`fulfillment.${name}-channel-shipping-preferences`]!({
        actor: { accountId: "acc_seller", tenantId: "tnt_1", userId: "usr_1", permissions },
        arguments: { accountId: "acc_seller", ...args },
      } as never);
    expect(await call("get")).toEqual({ accountId: "acc_seller", ...(await (await as().get()).json()) });
    const saved = await call("update", { version: 0, preferences: mine });
    expect(saved).toEqual({ accountId: "acc_seller", ...(await (await as().get()).json()) });
    expect(saved).toMatchObject({ saved: true, preferences: mine });
    await expect(call("update", { version: 0, preferences: { ...mine, maxLetterCards: 3 } })).rejects.toThrow(
      "Someone else changed these settings. Your change wasn't saved. Check the current settings, then save again.",
    );
    await expect(call("update", { version: 1, preferences: { ...mine, maxLetterCards: 21 } })).rejects.toThrow(
      /^maxLetterCards: /,
    );
    await expect(call("update", { preferences: mine })).rejects.toThrow("Nothing was saved.");
    await expect(call("update", { version: 1, preferences: mine }, ["fulfillment.view"])).rejects.toThrow(
      "Missing required permission: fulfillment.manage.",
    );
    await expect(call("get", {}, ["orders.view"])).rejects.toThrow("Missing required permission: fulfillment.view.");
    await expect(call("get", { accountId: "acc_other" })).rejects.toThrow();
    expect(await store.readAll()).toHaveLength(1);
  });

  it("shows and saves nothing while the postage policy cannot be read", async () => {
    const { as, store } = setup(async () => {
      throw new Error("down");
    });
    expect((await as().get()).status).toBe(503);
    expect((await as().put({ version: 0, preferences: mine })).status).toBe(503);
    expect(await store.readAll()).toHaveLength(0);
  });

  it("changes only the seller's own packing in the policy, never a carrier or value rule", () => {
    expect(preferredPolicy(defaultPostagePolicy, mine)).toEqual({
      ...defaultPostagePolicy,
      maxLetterUnits: 15,
      letterEnvelopeWeightOunces: 0.5,
      parcelPackagingWeightOunces: 2.5,
    });
    expect(preferredPolicy(defaultPostagePolicy, undefined)).toEqual(defaultPostagePolicy);
    // Limits follow the active policy, and its own standard is always allowed.
    expect(shippingLimits({ ...defaultPostagePolicy, maxLetterThicknessInches: 0.1 }).maxLetterCards).toBe(8);
    expect(shippingLimits({ ...defaultPostagePolicy, maxLetterUnits: 30 }).maxLetterCards).toBe(30);
  });

  it("never lets a policy raise the carrier's letter weight, and follows it when it is lower", () => {
    const weight = (maxLetterWeightOunces: number) => {
      const policy = { ...defaultPostagePolicy, maxLetterWeightOunces };
      return [shippingLimits(policy).letterWeightOunces, preferredPolicy(policy, mine).maxLetterWeightOunces];
    };
    expect(weight(3)).toEqual([3, 3]);
    expect(weight(5)).toEqual([3.5, 3.5]);
  });

  it.each([
    [50, 50],
    [500, 50],
    [40, 40.01],
    [19.99, 20],
  ])("names the first value that ships tracked when the policy lets letters hold %d dollars", (allowed, first) => {
    const policy = { ...defaultPostagePolicy, maxLetterDeclaredValueAmount: allowed };
    expect(shippingLimits(policy).trackedFromAmount).toBe(first);
  });

  it("offers standard settings a seller can save, whatever the policy's own weights are", async () => {
    const policy = {
      ...defaultPostagePolicy,
      maxLetterUnits: 8.5,
      letterEnvelopeWeightOunces: 0.45,
      parcelPackagingWeightOunces: 32.01,
    };
    const standard = standardShippingPreferences(policy);
    expect(standard).toEqual({
      maxLetterCards: 8,
      envelopeWeightOunces: 0.5,
      parcelPackingWeightOunces: 32.1,
      expeditedService: "Priority",
    });
    expect(overLimit(standard, shippingLimits(policy))).toBeNull();
    const { as } = setup(async () => policy);
    expect((await as().put({ version: 0, preferences: standard })).status).toBe(200);
  });

  it("still reads what a later version saved with a field this one does not know", async () => {
    const { store, services, as } = setup();
    const append = (preferences: Record<string, string | number | boolean>) =>
      store.appendToStream({
        streamId: "fulfillment.channel-shipping-preferences-acc_seller",
        expectedVersion: "any",
        context: { tenantId: "tnt_1", audit: { performedByUserId: "usr_1", forAccountId: "acc_seller" } } as never,
        events: [{ eventType: "fulfillment.channel-shipping-preferences.set", payload: { preferences } }],
      });
    await append({ ...mine, mailFlats: true });
    expect((await services.saved("acc_seller"))?.preferences).toEqual(mine);
    expect(await (await as().get()).json()).toMatchObject({ saved: true, preferences: mine });
    // A field it does know is still checked: a value it cannot use is never guessed.
    await append({ ...mine, maxLetterCards: "many" });
    await expect(services.saved("acc_seller")).rejects.toThrow("cannot be read");
  });

  it("does not say that the preferences changed when this save may be stored", async () => {
    const store = storeThatLosesAnswers(createInMemoryEventStore().eventStore);
    const services = createChannelShippingPreferences({
      store: store.eventStore,
      policy: async () => defaultPostagePolicy,
    });
    const save = () =>
      services.save(
        {
          tenantId: "tnt_1" as never,
          audit: { performedByUserId: "usr_1" as never, forAccountId: "acc_seller" as never },
        },
        { version: 0, preferences: mine },
      );
    store.loseNextAnswer("under way");
    await expect(save()).rejects.toThrow("Retryable Postgres conflict.");
    await store.arrive();
    expect(await save()).toMatchObject({ saved: true, version: 1, preferences: mine });
  });
});
