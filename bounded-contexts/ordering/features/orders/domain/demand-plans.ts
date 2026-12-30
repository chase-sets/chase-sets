import type { MarketplaceDemand, MarketplaceSupplyCandidate } from "./policies";

export type DemandAllocation = Readonly<{
  candidate: MarketplaceSupplyCandidate;
  quantity: number;
}>;

export type DemandPlan = Readonly<{
  demand: MarketplaceDemand;
  allocations: readonly DemandAllocation[];
}>;

/** Units of a product that may come from any of its candidates, beside what locked lines of that product take. */
export type OpenDemand = Readonly<{
  demand: MarketplaceDemand;
  candidates: readonly MarketplaceSupplyCandidate[];
  locked: readonly DemandAllocation[];
}>;

/**
 * How much work the search for one checkout may take, in allocations priced. Up to this a checkout is priced in
 * every way there is. Past it, `bestDemandPlans` prices a chosen part of them.
 */
export const maxAllocationsPriced = 10_000;
/** How many steps finding ways to meet one demand may take. Only stock that hardly fits together comes near it. */
const maxSearchSteps = 20_000;
/** How many sellers, besides the cheapest, are tried first for a product when not every way is priced. */
const maxPreferredSellers = 12;

/**
 * Whether Inventory can give a checkout all of these together. It turns a whole hold into an order's
 * reservation and takes anything else from stock nobody holds, and an order reserves an item once. So the
 * units of one item are either exactly one of the checkout's own holds or fit in that free stock.
 */
export function fitsStock(allocations: readonly DemandAllocation[]) {
  return allocations.every(({ candidate }) => {
    const units = (key: "listingId" | "inventoryItemId") => unitsOf(allocations, key, candidate[key]);
    const { unheldQuantity, ownHoldQuantities } = candidate.itemStock;
    const itemUnits = units("inventoryItemId");
    return (
      units("listingId") <= candidate.availableQuantity &&
      (itemUnits <= unheldQuantity || ownHoldQuantities.includes(itemUnits))
    );
  });
}

function unitsOf(allocations: readonly DemandAllocation[], key: "listingId" | "inventoryItemId", value: string) {
  return allocations.reduce((sum, other) => sum + (other.candidate[key] === value ? other.quantity : 0), 0);
}

/**
 * The ways to take `quantity` from the candidates beside what locked lines of the same product take, first those
 * with the most from the first candidate. It ends early after `maxSearchSteps`.
 */
export function* demandAllocations(
  quantity: number,
  candidates: readonly MarketplaceSupplyCandidate[],
  locked: readonly DemandAllocation[],
): Generator<readonly DemandAllocation[]> {
  const itemUnits = ({ itemStock }: MarketplaceSupplyCandidate) =>
    Math.max(itemStock.unheldQuantity, ...itemStock.ownHoldQuantities);
  /** The most units that the candidates from each one on can give together. */
  const left: number[] = Array.from({ length: candidates.length + 1 }, () => 0);
  const ofItem = new Map<string, number>();
  for (let index = candidates.length - 1; index >= 0; index -= 1) {
    const candidate = candidates[index]!;
    const known = ofItem.get(candidate.inventoryItemId) ?? 0;
    const together = Math.max(known, Math.min(known + candidate.availableQuantity, itemUnits(candidate)));
    ofItem.set(candidate.inventoryItemId, together);
    left[index] = left[index + 1]! + together - known;
  }
  let steps = 0;

  /** What a candidate can still give beside these. */
  const spare = (candidate: MarketplaceSupplyCandidate, taken: readonly DemandAllocation[]) =>
    Math.min(
      candidate.availableQuantity - unitsOf(taken, "listingId", candidate.listingId),
      itemUnits(candidate) - unitsOf(taken, "inventoryItemId", candidate.inventoryItemId),
    );

  function* take(
    units: number,
    from: number,
    chosen: readonly DemandAllocation[],
  ): Generator<readonly DemandAllocation[]> {
    if (units === 0) {
      if (fitsStock([...locked, ...chosen])) yield chosen;
      return;
    }
    for (let index = from; index < candidates.length && units <= left[index]!; index += 1) {
      const candidate = candidates[index]!;
      const most = Math.min(units, spare(candidate, [...locked, ...chosen]));
      for (let part = most; part > 0 && units - part <= left[index + 1]!; part -= 1) {
        yield* take(units - part, index + 1, [...chosen, { candidate, quantity: part }]);
        if (steps > maxSearchSteps) return;
      }
      steps += 1;
      if (steps > maxSearchSteps) return;
    }
  }

  // Locked lines that ask for more than there is do not fit beside anything.
  if (locked.every(({ candidate }) => spare(candidate, locked) >= 0)) yield* take(quantity, 0, []);
}

/** Every way to meet a demand, or null when pricing them all would be too much. */
function everyWay(choice: readonly DemandPlan[] | OpenDemand): readonly DemandPlan[] | null {
  if (!("candidates" in choice)) return choice;
  const plans: DemandPlan[] = [];
  let allocated = 0;
  for (const allocations of demandAllocations(choice.demand.quantity, choice.candidates, choice.locked)) {
    allocated += allocations.length;
    if (allocated > maxAllocationsPriced) return null;
    plans.push({ demand: choice.demand, allocations });
  }
  return plans;
}

/** The sellers to try for a checkout: those who already ship a part of it, then those with most of its products. */
function sellersToPrefer(choices: readonly (readonly DemandPlan[] | OpenDemand)[]) {
  const products = new Map<string, number>();
  for (const choice of choices) {
    const isOpen = "candidates" in choice;
    const candidates = isOpen
      ? choice.candidates
      : choice.flatMap((plan) => plan.allocations.map((allocation) => allocation.candidate));
    for (const seller of new Set(candidates.map((candidate) => candidate.sellerAccountId as string))) {
      products.set(seller, (products.get(seller) ?? 0) + (isOpen ? 1 : choices.length));
    }
  }
  return [...products].sort(([, left], [, right]) => right - left).map(([seller]) => seller);
}

/**
 * The best way to meet all demands together, as `quote` prices it and `isBetter` compares. Few enough ways are all
 * priced, and the first best one wins. Otherwise it starts from the cheapest copies, and from each of a few sellers
 * for as much as they have, and changes one product at a time for as long as that helps. That can miss the very best
 * plan. Every answer is still a plan that `quote` priced as a whole, and the same demands always have the same answer.
 *
 * Each demand must have a way to be met. Null means that there were no demands to choose from.
 */
export function bestDemandPlans<Plan>(
  choices: readonly (readonly DemandPlan[] | OpenDemand)[],
  quote: (chosen: readonly DemandPlan[]) => Plan,
  isBetter: (plan: Plan, than: Plan) => boolean,
): Plan | null {
  const all: (readonly DemandPlan[])[] = [];
  let combinations = 1;
  for (const choice of choices) {
    const ways = combinations <= maxAllocationsPriced ? everyWay(choice) : null;
    if (!ways) break;
    all.push(ways);
    combinations *= ways.length;
  }
  const allocated = all.reduce(
    (sum, ways) =>
      sum + (ways.reduce((units, way) => units + way.allocations.length, 0) * combinations) / (ways.length || 1),
    0,
  );
  return all.length === choices.length && allocated <= maxAllocationsPriced
    ? bestOfAll(all, quote, isBetter)
    : bestOfSome(choices, quote, isBetter);
}

function bestOfAll<Plan>(
  all: readonly (readonly DemandPlan[])[],
  quote: (chosen: readonly DemandPlan[]) => Plan,
  isBetter: (plan: Plan, than: Plan) => boolean,
) {
  let best: Plan | null = null;
  const chosen: DemandPlan[] = [];
  const search = (index: number) => {
    if (index >= all.length) {
      const plan = quote(chosen);
      if (!best || isBetter(plan, best)) best = plan;
      return;
    }
    for (const way of all[index]!) {
      chosen.push(way);
      search(index + 1);
      chosen.pop();
    }
  };
  search(0);
  return best as Plan | null;
}

function bestOfSome<Plan>(
  choices: readonly (readonly DemandPlan[] | OpenDemand)[],
  quote: (chosen: readonly DemandPlan[]) => Plan,
  isBetter: (plan: Plan, than: Plan) => boolean,
) {
  const sellers = sellersToPrefer(choices);
  const ways = choices.map((choice) => {
    if (!("candidates" in choice)) return { cheapest: choice[0]!, bySeller: new Map<string, DemandPlan>() };
    const { demand, candidates, locked } = choice;
    const first = (seller?: string): DemandPlan | null => {
      const isTheirs = (candidate: MarketplaceSupplyCandidate) => candidate.sellerAccountId === seller;
      const ordered = [...candidates.filter(isTheirs), ...candidates.filter((candidate) => !isTheirs(candidate))];
      const [allocations] = demandAllocations(demand.quantity, ordered, locked);
      return allocations ? { demand, allocations } : null;
    };
    const theirs = sellers.filter((seller) => candidates.some((candidate) => candidate.sellerAccountId === seller));
    const bySeller = theirs.slice(0, maxPreferredSellers).map((seller) => [seller, first(seller)] as const);
    return {
      cheapest: first(),
      bySeller: new Map(bySeller.flatMap(([seller, way]) => (way ? [[seller, way] as const] : []))),
    };
  });

  type Priced = Readonly<{ plan: Plan; chosen: readonly DemandPlan[] }>;
  let priced = 0;
  const price = (chosen: readonly DemandPlan[]): Priced => {
    priced += chosen.reduce((sum, way) => sum + way.allocations.length, 0);
    return { plan: quote(chosen), chosen };
  };
  /** Changes one product at a time for as long as that helps. */
  const improve = (start: Priced) => {
    let best = start;
    for (let improved = true; improved; ) {
      improved = false;
      for (const [index, way] of ways.entries()) {
        for (const other of [way.cheapest, ...way.bySeller.values()]) {
          if (priced >= maxAllocationsPriced) return best;
          if (!other || other === best.chosen[index]) continue;
          const changed = price(best.chosen.map((kept, at) => (at === index ? other : kept)));
          if (isBetter(changed.plan, best.plan)) {
            best = changed;
            improved = true;
          }
        }
      }
    }
    return best;
  };

  const cheapest = ways.flatMap((way) => way.cheapest ?? []);
  if (cheapest.length < ways.length) return null;
  const starts = [price(cheapest)];
  for (const seller of sellers.slice(0, maxPreferredSellers)) {
    if (priced >= maxAllocationsPriced) break;
    starts.push(price(ways.map((way, index) => way.bySeller.get(seller) ?? cheapest[index]!)));
  }
  const first = starts.reduce((best, start) => (isBetter(start.plan, best.plan) ? start : best));
  let best = improve(first);
  for (const start of starts) {
    if (start === first || priced >= maxAllocationsPriced) continue;
    const other = improve(start);
    if (isBetter(other.plan, best.plan)) best = other;
  }
  return best.plan;
}
