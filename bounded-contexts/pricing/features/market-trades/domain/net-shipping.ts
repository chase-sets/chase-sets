import { roundRational } from "@chase-sets/primitives/money";

type Member = Readonly<{ lineId: string; quantity: number }>;
export type BasketLine = Member & Readonly<{ sku: string; unitCents: number; shipmentId: string }>;
export type OrderFact =
  | { kind: "order"; seller: string; subtotal: number; buyerShipping: number; lines: number }
  | { kind: "payout"; seller: string; currency: string; shipping: number }
  | { kind: "excluded" }
  | { kind: "package"; seller: string; shipmentId: string; packageId: string | null; members: Member[] };
export type ShipmentFact = Readonly<{ shipmentId: string }> &
  (
    | { kind: "count"; count: number }
    | { kind: "label"; label: string; cents: number; currency: string; version: number }
    | { kind: "void"; version: number }
    | { kind: "refund"; label: string; refunded: boolean }
    | { kind: "excluded" }
  );

export type ShippingOrder = Readonly<{
  lines: BasketLine[];
  facts: OrderFact[];
  postage: ShipmentFact[];
}>;

function postageCents(facts: ShipmentFact[], currency: string) {
  const labels = new Map<string, number>();
  const refunds = new Map<string, boolean>();
  let lastVoid = 0;
  let lastPurchase = 0;
  for (const fact of facts) {
    if (fact.kind === "excluded" || (fact.kind === "count" && fact.count !== 1)) return null;
    if (fact.kind === "void") lastVoid = Math.max(lastVoid, fact.version);
    if (fact.kind === "label") {
      lastPurchase = Math.max(lastPurchase, fact.version);
      if (!fact.label || fact.currency !== currency || !Number.isSafeInteger(fact.cents) || fact.cents <= 0)
        return null;
      if (labels.has(fact.label) && labels.get(fact.label) !== fact.cents) return null;
      labels.set(fact.label, fact.cents);
    }
    if (fact.kind === "refund") {
      if (refunds.has(fact.label) && refunds.get(fact.label) !== fact.refunded) return null;
      refunds.set(fact.label, fact.refunded);
    }
  }
  // A void names the shipment but not the label. Only a later attachment
  // on that same stream supplies postage for the delivered package.
  if (!(lastPurchase > lastVoid)) return null;
  // A replacement cannot stand in for a pending refund. A rejected refund
  // leaves the original charge on the seller's bill.
  if (
    [...refunds.keys()].some((id) => !labels.has(id)) ||
    labels.size - refunds.size > 1 ||
    ![...labels.keys()].some((id) => !refunds.get(id))
  )
    return null;
  return [...labels].reduce((sum, [id, cents]) => sum + (refunds.get(id) ? 0 : cents), 0);
}

// Split each package's postage among its units, and the order's shipping
// payout once across all units. Stable line order assigns every spare cent.
function shares(lines: BasketLine[], cents: number) {
  const units = lines.reduce((sum, line) => sum + line.quantity, 0);
  const each = Math.floor(cents / units);
  let extra = cents % units;
  return lines.map((line) => {
    const remainder = Math.min(extra, line.quantity);
    extra -= remainder;
    return each * line.quantity + remainder;
  });
}

export function netShipping(order: ShippingOrder, seller: string, currency: string) {
  const { facts, postage } = order;
  if (facts.some((fact) => fact.kind === "excluded" || fact.seller !== seller)) return null;
  const sales = facts.filter((fact) => fact.kind === "order");
  const payouts = facts.filter((fact) => fact.kind === "payout");
  const sale = sales[0];
  const payout = payouts[0];
  if (
    !sale ||
    !payout ||
    sales.length !== 1 ||
    payouts.length !== 1 ||
    payout.currency !== currency ||
    payout.shipping > sale.buyerShipping ||
    payout.shipping < 0 ||
    !Number.isSafeInteger(payout.shipping) ||
    !Number.isSafeInteger(sale.buyerShipping)
  )
    return null;
  const lines = [...order.lines].sort((a, b) => (a.lineId < b.lineId ? -1 : a.lineId > b.lineId ? 1 : 0));
  if (
    !lines.length ||
    lines.length !== sale.lines ||
    new Set(lines.map((line) => line.lineId)).size !== lines.length ||
    lines.some(
      (line) =>
        !line.sku ||
        !Number.isSafeInteger(line.quantity) ||
        line.quantity < 1 ||
        !Number.isSafeInteger(line.unitCents) ||
        line.unitCents <= 0,
    ) ||
    lines.reduce((sum, line) => sum + line.unitCents * line.quantity, 0) !== sale.subtotal
  )
    return null;
  const packages = facts.filter((fact) => fact.kind === "package");
  if (packages.length !== new Set(lines.map((line) => line.shipmentId)).size) return null;
  const assigned = new Map<string, string>();
  for (const fact of postage) {
    if (fact.kind !== "label") continue;
    if (assigned.has(fact.label) && assigned.get(fact.label) !== fact.shipmentId) return null;
    assigned.set(fact.label, fact.shipmentId);
  }
  const credits = shares(lines, payout.shipping);
  const perLine = new Map<string, number>();
  for (const pack of packages) {
    const contents = lines.filter((line) => line.shipmentId === pack.shipmentId);
    if (
      !pack.packageId ||
      !contents.length ||
      contents.length !== pack.members.length ||
      !contents.every((line) =>
        pack.members.some((member) => member.lineId === line.lineId && member.quantity === line.quantity),
      )
    )
      return null;
    const cost = postageCents(
      postage.filter((fact) => fact.shipmentId === pack.shipmentId),
      currency,
    );
    if (cost === null) return null;
    const allocated = shares(contents, cost);
    for (const [i, line] of contents.entries()) {
      if (perLine.has(line.lineId)) return null;
      perLine.set(line.lineId, allocated[i]!);
    }
  }
  const allocations = lines.map((line, i) => ({ sku: line.sku, netCents: perLine.get(line.lineId)! - credits[i]! }));
  return { subtotal: sale.subtotal, allocations, netCents: allocations.reduce((sum, line) => sum + line.netCents, 0) };
}

export type ShippingObservation = NonNullable<ReturnType<typeof netShipping>>;
type Observed = Pick<ShippingObservation, "subtotal" | "netCents">;

// The mean net cost in whole cents, keeping its sign.
function meanCents(orders: readonly Observed[]) {
  const total = orders.reduce((sum, order) => sum + BigInt(order.netCents), 0n);
  return Math.sign(Number(total)) * Number(roundRational(total < 0n ? -total : total, orders.length, "nearest"));
}

export function shippingBands(observations: readonly Observed[], threshold: number) {
  const below = observations.filter((order) => order.subtotal < threshold);
  const above = observations.filter((order) => order.subtotal >= threshold);
  return {
    below: below.length,
    above: above.length,
    netCostCents: below.length >= 20 && above.length >= 20 ? [meanCents(below), meanCents(above)] : null,
  };
}

/** The largest order subtotal scanned for a suggested threshold: 1,000 in the currency's units. */
const suggestionCeilingCents = 100_000;

/**
 * The whole-currency subtotal where the seller's own net shipping cost per order steps up most
 * clearly, or null when no step stands out. Each candidate compares orders from half the
 * threshold up to it with orders from it up to twice it, the same window the snap guardrail
 * reads nearby sales from. A step must rest on `minimum` orders on each side, be at least
 * `minimumStepCents`, and be at least three standard errors, so noise and a smooth rise in
 * cost with order value suggest nothing. The clearest step wins; ties keep the larger step,
 * then the lower threshold.
 */
export function suggestedShippingThreshold(observations: readonly Observed[], minimum = 20, minimumStepCents = 25) {
  const orders = observations.filter(
    (order) => Number.isSafeInteger(order.subtotal) && order.subtotal > 0 && Number.isSafeInteger(order.netCents),
  );
  const highest = Math.min(
    orders.reduce((max, order) => Math.max(max, order.subtotal), 0),
    suggestionCeilingCents,
  );
  const spread = (side: readonly Observed[], mean: number) =>
    side.reduce((sum, order) => sum + (order.netCents - mean) ** 2, 0) / (side.length - 1) / side.length;
  let best: { thresholdCents: number; step: number; score: number; below: Observed[]; above: Observed[] } | null = null;
  for (let threshold = 100; threshold <= highest; threshold += 100) {
    const low = Math.ceil(threshold / 2);
    const below = orders.filter((order) => order.subtotal >= low && order.subtotal < threshold);
    const above = orders.filter((order) => order.subtotal >= threshold && order.subtotal <= threshold * 2);
    if (below.length < minimum || above.length < minimum) continue;
    const [belowMean, aboveMean] = [below, above].map(
      (side) => side.reduce((sum, order) => sum + order.netCents, 0) / side.length,
    ) as [number, number];
    const step = aboveMean - belowMean;
    const error = Math.sqrt(spread(below, belowMean) + spread(above, aboveMean));
    if (step < minimumStepCents || step < 3 * error) continue;
    const score = error === 0 ? Number.POSITIVE_INFINITY : step / error;
    if (!best || score > best.score || (score === best.score && step > best.step))
      best = { thresholdCents: threshold, step, score, below, above };
  }
  if (!best) return null;
  const { thresholdCents, below, above } = best;
  return {
    thresholdCents,
    stepCents: meanCents(above) - meanCents(below),
    below: below.length,
    above: above.length,
  };
}
