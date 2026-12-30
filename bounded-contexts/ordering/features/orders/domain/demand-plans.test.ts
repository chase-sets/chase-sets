import { describe, expect, it, vi } from "vitest";
import {
  bestDemandPlans,
  demandAllocations,
  fitsStock,
  maxAllocationsPriced,
  type DemandAllocation,
  type DemandPlan,
  type OpenDemand,
} from "./demand-plans";
import type { MarketplaceDemand, MarketplaceSupplyCandidate } from "./policies";

type Listing = Readonly<{
  id: string;
  seller: string;
  cents: number;
  available: number;
  item?: string;
  unheld?: number;
  own?: readonly number[];
}>;

const candidate = (listing: Listing) =>
  ({
    listingId: listing.id,
    sellerAccountId: listing.seller,
    inventoryItemId: listing.item ?? `inv_${listing.id}`,
    priceAmount: String(listing.cents),
    availableQuantity: listing.available,
    itemStock: { unheldQuantity: listing.unheld ?? listing.available, ownHoldQuantities: listing.own ?? [] },
  }) as unknown as MarketplaceSupplyCandidate;

const open = (
  quantity: number,
  listings: readonly Listing[],
  locked: readonly DemandAllocation[] = [],
): OpenDemand => ({
  demand: { quantity } as MarketplaceDemand,
  candidates: listings.map(candidate),
  locked,
});

const taken = (allocations: readonly DemandAllocation[]) =>
  allocations.map(({ candidate, quantity }) => `${candidate.listingId}:${quantity}`).join(" ");

/** Items at their price and 499 for every seller who ships some. */
const quote = (chosen: readonly DemandPlan[]) => {
  const all = chosen.flatMap((plan) => plan.allocations);
  const items = all.reduce((sum, { candidate, quantity }) => sum + Number(candidate.priceAmount) * quantity, 0);
  const sellers = new Set(all.map(({ candidate }) => candidate.sellerAccountId)).size;
  return { total: items + sellers * 499, sellers, taken: chosen.map((plan) => taken(plan.allocations)).join(" | ") };
};
type Quote = ReturnType<typeof quote>;
const cheaper = (plan: Quote, than: Quote) => plan.total < than.total;

/** Every way, looked through without leaving anything out. */
function* everyAllocation(
  quantity: number,
  candidates: readonly MarketplaceSupplyCandidate[],
  locked: readonly DemandAllocation[],
  chosen: readonly DemandAllocation[] = [],
): Generator<readonly DemandAllocation[]> {
  if (quantity === 0) {
    if (fitsStock([...locked, ...chosen])) yield chosen;
    return;
  }
  const [first, ...rest] = candidates;
  if (!first) return;
  for (let part = Math.min(first.availableQuantity, quantity); part >= 0; part -= 1) {
    const next = part > 0 ? [...chosen, { candidate: first, quantity: part }] : chosen;
    yield* everyAllocation(quantity - part, rest, locked, next);
  }
}

/** The same numbers on every run. */
function numbers(seed: number) {
  let state = seed;
  return (below: number) => {
    state = (state * 48271) % 2147483647;
    return state % below;
  };
}

describe("ways to meet a demand", () => {
  it("finds the same ways in the same order as looking through all of them", () => {
    const next = numbers(7);
    let found = 0;
    for (let round = 0; round < 400; round += 1) {
      const stock = Array.from({ length: 3 }, () => ({
        unheld: next(4),
        own: next(3) === 0 ? [1 + next(4)] : [],
      }));
      const listings = Array.from({ length: 1 + next(5) }, (_, index): Listing => {
        const item = next(3);
        return { id: `l${index}`, seller: "s", cents: 1, available: 1 + next(4), item: `i${item}`, ...stock[item]! };
      });
      const locked = next(3) === 0 ? [{ candidate: candidate(listings[0]!), quantity: 1 + next(2) }] : [];
      const { candidates } = open(1, listings);
      const quantity = 1 + next(7);
      const ways = [...demandAllocations(quantity, candidates, locked)].map(taken);
      expect(ways).toEqual([...everyAllocation(quantity, candidates, locked)].map(taken));
      found += ways.length;
    }
    expect(found).toBeGreaterThan(400);
  });

  it("says at once that listings of the same few copies cannot meet a larger demand", () => {
    const listings = Array.from({ length: 60 }, (_, index) => ({
      id: `l${index}`,
      seller: "s",
      cents: 1,
      available: 3,
      unheld: 3,
      item: `i${index % 20}`,
    }));
    const asked = open(61, listings);
    expect([...demandAllocations(61, asked.candidates, [])]).toEqual([]);
    expect(demandAllocations(60, asked.candidates, []).next().done).toBe(false);
  });
});

describe("the best plan for all demands", () => {
  it("prices every way of a small cart and keeps the first best one", () => {
    const next = numbers(11);
    for (let round = 0; round < 60; round += 1) {
      const cart = Array.from({ length: 1 + next(3) }, (_, product) =>
        open(
          1 + next(3),
          Array.from({ length: 3 + next(2) }, (_, index) => ({
            id: `p${product}l${index}`,
            seller: `s${next(4)}`,
            cents: 100 + next(5) * 100,
            available: 1 + next(3),
          })),
        ),
      );
      let expected: Quote | null = null;
      const search = (chosen: readonly DemandPlan[]) => {
        const demand = cart[chosen.length];
        if (!demand) {
          const plan = quote(chosen);
          if (!expected || cheaper(plan, expected)) expected = plan;
          return;
        }
        for (const allocations of everyAllocation(demand.demand.quantity, demand.candidates, [])) {
          search([...chosen, { demand: demand.demand, allocations }]);
        }
      };
      search([]);
      expect(bestDemandPlans(cart, quote, cheaper)).toEqual(expected);
    }
  });

  it("keeps a locked line as it is and has no plan without demands", () => {
    const locked = { candidate: candidate({ id: "locked", seller: "s", cents: 900, available: 1 }), quantity: 1 };
    const only: readonly DemandPlan[] = [{ demand: { quantity: 1 } as MarketplaceDemand, allocations: [locked] }];
    expect(bestDemandPlans([only], quote, cheaper)?.taken).toBe("locked:1");
    expect(bestDemandPlans([[]], quote, cheaper)).toBeNull();
  });

  it("does a bounded amount of work for a large cart, and never does worse than the cheapest copies", () => {
    const next = numbers(3);
    // Every product is listed by thirty sellers. One of them has every product, a little above the others.
    const cart = Array.from({ length: 40 }, (_, product) =>
      open(
        1 + next(4),
        Array.from({ length: 30 }, (_, seller) => ({
          id: `p${product}l${seller}`,
          seller: `s${seller === 0 ? "all" : next(200)}`,
          cents: seller === 0 ? 1100 : 1000 + next(300),
          available: seller === 0 ? 4 : 1 + next(3),
        })).sort((left, right) => left.cents - right.cents),
      ),
    );
    let priced = 0;
    const counted = vi.fn((chosen: readonly DemandPlan[]) => {
      priced += chosen.reduce((sum, plan) => sum + plan.allocations.length, 0);
      return quote(chosen);
    });
    const best = bestDemandPlans(cart, counted, cheaper)!;
    const largest = cart.reduce((sum, demand) => sum + demand.demand.quantity, 0);
    expect(priced).toBeLessThan(maxAllocationsPriced + largest);

    const greedy = quote(
      cart.map(({ demand, candidates }) => ({
        demand,
        allocations: demandAllocations(demand.quantity, candidates, []).next().value!,
      })),
    );
    const oneSeller = cart.reduce((sum, { demand }) => sum + demand.quantity * 1100, 499);
    expect(best.total).toBeLessThanOrEqual(Math.min(greedy.total, oneSeller));
    expect(bestDemandPlans(cart, quote, cheaper)).toEqual(best);
  });

  it("adds a product to a parcel that a locked line already pays for", () => {
    const locked = { candidate: candidate({ id: "locked", seller: "s299", cents: 900, available: 1 }), quantity: 1 };
    const line: readonly DemandPlan[] = [{ demand: { quantity: 1 } as MarketplaceDemand, allocations: [locked] }];
    const listings = Array.from({ length: 300 }, (_, seller) => ({
      id: `l${seller}`,
      seller: `s${seller}`,
      cents: 1000 + Math.min(seller, 100),
      available: 2,
    }));
    const best = bestDemandPlans([line, open(2, listings)], quote, cheaper)!;
    expect(best.taken).toBe("locked:1 | l299:2");
    expect(best.sellers).toBe(1);
  });
});
