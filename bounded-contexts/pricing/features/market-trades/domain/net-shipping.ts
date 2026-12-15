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

// Running sums of subtotal (in whole currency units, to keep squares small) and net cost over
// orders sorted by subtotal, so any subtotal range is a difference of two entries.
function runningSums(orders: readonly Observed[]) {
  const sorted = [...orders].sort((a, b) => a.subtotal - b.subtotal);
  const sums = [[0, 0, 0, 0, 0, 0]];
  for (const { subtotal, netCents } of sorted) {
    const [n, x, y, xx, xy, yy] = sums.at(-1)!;
    const at = subtotal / 100;
    sums.push([n! + 1, x! + at, y! + netCents, xx! + at * at, xy! + at * netCents, yy! + netCents * netCents]);
  }
  const index = (cents: number) => {
    let [low, high] = [0, sorted.length];
    while (low < high) {
      const middle = (low + high) >> 1;
      if (sorted[middle]!.subtotal < cents) low = middle + 1;
      else high = middle;
    }
    return low;
  };
  return { sums, index };
}

// A straight line through the orders with subtotals in [from, to), read at `at`: what an order
// right at that subtotal costs judging from that side alone, the variance of that reading, and
// the squared distance of the orders from the line.
function edgeCost(running: ReturnType<typeof runningSums>, from: number, to: number, at: number, minimum: number) {
  const [i, j] = [running.index(from), running.index(to)];
  const n = j - i;
  if (n < Math.max(minimum, 3)) return null;
  const [, sx, sy, sxx, sxy, syy] = running.sums[j]!.map((value, k) => value - running.sums[i]![k]!);
  const edge = at / 100;
  const meanX = sx! / n - edge;
  const meanY = sy! / n;
  const cxx = sxx! - sx! ** 2 / n;
  const cxy = sxy! - (sx! * sy!) / n;
  const cyy = Math.max(syy! - sy! ** 2 / n, 0);
  // Orders all at one subtotal have no trend to adjust for; their mean is the reading.
  if (cxx <= 1e-9 * n) return { cost: meanY, variance: cyy / (n - 1) / n, squares: cyy };
  const slope = cxy / cxx;
  const squares = Math.max(cyy - slope * cxy, 0);
  return { cost: meanY - slope * meanX, variance: (squares / (n - 2)) * (1 / n + meanX ** 2 / cxx), squares };
}

// How far cost jumps at `threshold`, fitting a line on each side from half the threshold up to it
// and from it up to twice it, and that jump in standard errors. A cost that rises smoothly with
// order value has no jump, only a slope.
function jumpAt(running: ReturnType<typeof runningSums>, threshold: number, minimum: number) {
  const below = edgeCost(running, Math.ceil(threshold / 2), threshold, threshold, minimum);
  const above = below && edgeCost(running, threshold, threshold * 2 + 1, threshold, minimum);
  if (!below || !above) return null;
  const jump = above.cost - below.cost;
  const error = Math.sqrt(below.variance + above.variance);
  return { jump, score: error > 0 ? jump / error : jump > 0 ? Infinity : -Infinity };
}

// Where in whole currency units, within two of `threshold`, the orders break, or null when they
// do not pin it to one unit. Lines are fitted on each side of each candidate over one shared
// range; the break must fit strictly better than the unit on either side, by about what three
// orders on the wrong side would cost. Orders spread so that neighboring units split them the
// same way fit equally well, and suggest nothing.
function locate(running: ReturnType<typeof runningSums>, threshold: number) {
  const [from, to] = [Math.ceil(Math.max(threshold - 300, 100) / 2), (threshold + 300) * 2 + 1];
  const fit = (at: number) => {
    if (at < 100) return Infinity;
    const [below, above] = [edgeCost(running, from, at, at, 3), edgeCost(running, at, to, at, 3)];
    return below && above ? below.squares + above.squares : Infinity;
  };
  const fits = new Map(
    [-300, -200, -100, 0, 100, 200, 300].map((offset) => [threshold + offset, fit(threshold + offset)]),
  );
  const [at, squares] = [...fits].slice(1, -1).reduce((a, b) => (b[1] < a[1] ? b : a));
  if (!Number.isFinite(squares)) return null;
  const noise = squares / Math.max(running.index(to) - running.index(from) - 4, 1);
  const next = [fits.get(at - 100)!, fits.get(at + 100)!];
  return next.every((other) => other > squares && other - squares >= 9 * noise) ? at : null;
}

/** Which half of a seller's orders an order is in, by its id alone: adding orders never moves one. */
export function evidenceHalf(orderId: string) {
  // FNV-1a, then a 32-bit finalizer so the low bit depends on every character.
  let hash = 0x811c9dc5;
  for (let i = 0; i < orderId.length; i++) hash = Math.imul(hash ^ orderId.charCodeAt(i), 0x01000193);
  hash = Math.imul(hash ^ (hash >>> 16), 0x85ebca6b);
  hash = Math.imul(hash ^ (hash >>> 13), 0xc2b2ae35);
  return ((hash ^ (hash >>> 16)) & 1) as 0 | 1;
}

/**
 * A shipping threshold the seller's own orders show, or null. A wrong suggestion costs more than
 * none. The orders are split in two by id (`evidenceHalf`), and the threshold has to pass:
 *
 * 1. In the first half, a jump in net shipping cost per order at a whole-currency subtotal, on
 *    lines fitted to each side so a smooth rise with order value is not mistaken for a step: at
 *    least `minimumStepCents` and four standard errors, the clearest one scanned.
 * 2. Each half on its own must pin the break to the same unit (`locate`), and at that unit the
 *    first half's jump must still pass test 1 and the second half, which the search never saw,
 *    must show a jump of at least `minimumStepCents` and three standard errors.
 * 3. The saved rule compares the average cost of all recent orders below the threshold with all
 *    at or above it (`shippingBands`). That step must agree: at least `minimumStepCents`, and
 *    between half and twice the jump on all orders. The suggestion reports those averages, which
 *    are what the rule would use.
 */
export function suggestedShippingThreshold(
  observations: readonly (Observed & Readonly<{ orderId: string }>)[],
  minimum = 20,
  minimumStepCents = 25,
) {
  const orders = observations.filter(
    (order) => Number.isSafeInteger(order.subtotal) && order.subtotal > 0 && Number.isSafeInteger(order.netCents),
  );
  const [search, check] = [0, 1].map((half) =>
    runningSums(orders.filter((order) => evidenceHalf(order.orderId) === half)),
  ) as [ReturnType<typeof runningSums>, ReturnType<typeof runningSums>];
  const highest = Math.min(
    orders.reduce((max, order) => Math.max(max, order.subtotal), 0),
    suggestionCeilingCents,
  );
  const passes = (jump: ReturnType<typeof jumpAt>, score: number): jump is NonNullable<typeof jump> =>
    !!jump && jump.jump >= minimumStepCents && jump.score >= score;
  let best: { threshold: number; jump: number; score: number } | null = null;
  for (let threshold = 100; threshold <= highest; threshold += 100) {
    const found = jumpAt(search, threshold, minimum);
    if (!passes(found, 4)) continue;
    if (!best || found.score > best.score || (found.score === best.score && found.jump > best.jump))
      best = { threshold, ...found };
  }
  if (!best) return null;
  const threshold = locate(search, best.threshold);
  if (threshold === null || locate(check, threshold) !== threshold) return null;
  if (!passes(jumpAt(search, threshold, minimum), 4) || !passes(jumpAt(check, threshold, minimum), 3)) return null;
  const whole = jumpAt(runningSums(orders), threshold, minimum);
  const rule = shippingBands(orders, threshold).netCostCents;
  if (!whole || !rule) return null;
  const step = rule[1]! - rule[0]!;
  if (step < minimumStepCents || step < whole.jump / 2 || step > whole.jump * 2) return null;
  return { thresholdCents: threshold, netCostCents: [rule[0]!, rule[1]!] as const };
}
