// Issue: https://github.com/chase-sets/chase-sets/issues/15574
import { describe, expect, it, vi } from "vitest";
import { sha256 } from "../../repricing-policies/domain/portfolio/portfolio";
import type { ShippingBaskets } from "../../repricing-policies/domain/guardrails/shipping-threshold-snap";
import { goalDirective } from "../tests/curve-objective-fixture";
import { readChannelUnitsSoldTogether, type ChannelUnitsSoldTogetherReader } from "./channel-units-sold-together";
import type { RepricingRoundListing } from "./queries";

const window = { since: "2026-09-01T00:00:00.000Z", asOf: "2026-12-01T00:00:00.000Z" };
const listing = (sellerAccountId: string, guard: object, priceCurrencyCode = "USD") =>
  ({
    sellerAccountId,
    priceCurrencyCode,
    rules: [
      {
        conditions: [],
        directive: goalDirective({
          guardrails: [{ kind: "shipping-threshold-snap", minimumSamples: 20, rangeBps: 1000, ...guard } as never],
        }),
      },
    ],
  }) as unknown as RepricingRoundListing;
const costs = (...thresholdsCents: number[]) => ({ thresholdsCents, netCostCents: [0, ...thresholdsCents] });
const sold = [
  { unitCents: 600, remainingCents: 200, units: 3 },
  { unitCents: 4_999, remainingCents: 0, units: 1 },
  { unitCents: 20_000, remainingCents: 0, units: 2 },
];
const own: ShippingBaskets = {
  sellerAccountId: "acc_a",
  currencyCode: "USD",
  samples: [
    { unitCents: 500, remainingCents: 0, units: 1 },
    { unitCents: 600, remainingCents: 200, units: 4 },
  ],
  version: "own",
};

describe("units sold together on TCGplayer", () => {
  it("reads each seller once and gives each listing only the units near its own thresholds", async () => {
    const read = vi.fn<ChannelUnitsSoldTogetherReader>(async () => sold);
    const low = listing("acc_a", costs(500));
    const founder = listing("acc_a", { thresholdsCents: "founder-usd", netCostCents: [0, 1, 2, 3] });
    const other = listing("acc_b", costs(500));
    const add = await readChannelUnitsSoldTogether(read, [low, founder, other], window);
    expect(read.mock.calls.map(([input]) => [input.accountId, input.unitCents])).toEqual([
      [
        "acc_a",
        [
          { minimum: 250, maximum: 1_000 },
          { minimum: 2_500, maximum: 10_000 },
          { minimum: 12_500, maximum: 50_000 },
        ],
      ],
      ["acc_b", [{ minimum: 250, maximum: 1_000 }]],
    ]);
    const samples = [
      { unitCents: 500, remainingCents: 0, units: 1 },
      { unitCents: 600, remainingCents: 200, units: 7 },
    ];
    expect(add(low, own)).toEqual({ ...own, samples, version: sha256(["acc_a", "USD", samples]) });
    expect(add(founder, null)).toEqual({
      sellerAccountId: "acc_a",
      currencyCode: "USD",
      samples: sold,
      version: sha256(["acc_a", "USD", sold]),
    });
  });

  it("keeps observed shipping only for a listing whose own rules use it", async () => {
    const observed = {
      ...own,
      observations: [{ subtotal: 500, netCents: 20 }],
      observedSamples: [{ unitCents: 500, remainingCents: 0, units: 1 }],
    };
    const named = listing("acc_a", costs(500));
    const mixed = {
      ...named,
      rules: [
        ...named.rules,
        ...listing("acc_a", { costSource: "orders", thresholdsCents: [700], netCostCents: [] }).rules,
      ],
    };
    const add = await readChannelUnitsSoldTogether(async () => sold.slice(0, 1), [named, mixed], window);
    const samples = [own.samples[0], { unitCents: 600, remainingCents: 200, units: 7 }];
    // The listing that only names its own costs reads the same as when it is priced alone.
    expect(add(named, observed)).toEqual(add(named, own));
    expect(add(mixed, observed)).toEqual({
      ...observed,
      samples,
      version: sha256(["acc_a", "USD", samples, observed.observations, observed.observedSamples]),
    });
  });

  it.each([
    [
      "takes its costs from orders",
      listing("acc_a", { costSource: "orders", thresholdsCents: [500], netCostCents: [] }),
    ],
    ["is turned off", listing("acc_a", { ...costs(500), enabled: false })],
    ["prices in another currency", listing("acc_a", costs(500), "CAD")],
  ])("asks for nothing when the rule %s", async (_why, target) => {
    const read = vi.fn<ChannelUnitsSoldTogetherReader>();
    const add = await readChannelUnitsSoldTogether(read, [target], window);
    expect(read).not.toHaveBeenCalled();
    expect(add(target, own)).toBe(own);
    expect(add(target, null)).toBeNull();
  });
});
