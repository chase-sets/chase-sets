import { describe, expect, it } from "vitest";
import { decodeRepricingEnginePolicyValue, REPRICING_ENGINE_LAUNCH_POLICY_VALUE } from "./policy";

const storedRevision = {
  productRoundCooldownMinutes: 45,
  pauseResumeStableHours: 24,
  repauseCooldownHours: 2,
  lastSoldFreshForDays: 60,
  hardAskOutlierPriceRatio: 20,
};

describe("repricing engine policy", () => {
  it("preserves the shape of historical revisions and defaults only the two absent breaker keys", () => {
    expect(decodeRepricingEnginePolicyValue(storedRevision)).toEqual({
      ...storedRevision,
      spiralBreakerRounds: 3,
      spiralBreakerFreezeMinutes: 120,
    });
    expect(decodeRepricingEnginePolicyValue(REPRICING_ENGINE_LAUNCH_POLICY_VALUE)).toEqual(
      REPRICING_ENGINE_LAUNCH_POLICY_VALUE,
    );
  });
  it.each(Object.keys(storedRevision))("still rejects an absent existing key: %s", (key) => {
    expect(() =>
      decodeRepricingEnginePolicyValue(
        Object.fromEntries(Object.entries(storedRevision).filter(([name]) => name !== key)),
      ),
    ).toThrow(key);
  });
  it.each([
    ["shippingBasketHistoryDays", 0],
    ["shippingBasketHistoryDays", 366],
    ["shippingBasketHistoryDays", 1.5],
    ["shippingBasketHistoryDays", null],
    ["spiralBreakerRounds", 1],
    ["spiralBreakerRounds", 11],
    ["spiralBreakerRounds", 2.5],
    ["spiralBreakerRounds", null],
    ["spiralBreakerFreezeMinutes", 59],
    ["spiralBreakerFreezeMinutes", 1441],
    ["spiralBreakerFreezeMinutes", null],
  ] as const)("rejects %s=%s", (key, value) => {
    expect(() => decodeRepricingEnginePolicyValue({ ...storedRevision, [key]: value })).toThrow(key);
  });
  it.each([1, 365])("accepts a %i-day shipping basket history", (shippingBasketHistoryDays) => {
    expect(decodeRepricingEnginePolicyValue({ ...storedRevision, shippingBasketHistoryDays })).toMatchObject({
      shippingBasketHistoryDays,
    });
  });
  it.each([
    [2, 60],
    [10, 1440],
  ])("accepts the ruled boundaries %s/%s", (rounds, minutes) => {
    expect(
      decodeRepricingEnginePolicyValue({
        ...storedRevision,
        spiralBreakerRounds: rounds,
        spiralBreakerFreezeMinutes: minutes,
      }),
    ).toMatchObject({ spiralBreakerRounds: rounds, spiralBreakerFreezeMinutes: minutes });
  });
});
