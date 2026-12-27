import { drawFrom } from "../../../tests/seeded-draw";
import { economicsOverrideStreamId } from "../api/override-runtime";
import { economicsFactNames, type EconomicsFactName } from "../domain/contracts";
import { ECONOMICS_LAUNCH_POLICY_EFFECTIVE_AT, ECONOMICS_LAUNCH_POLICY_VALUE } from "../domain/policy";
import { economicsInventoryCheckpointKey, economicsSalesCheckpointKey } from "../read-model/evidence-queries";

type Row = Readonly<Record<string, unknown>>;
type RowsByKey = Readonly<Record<string, readonly Row[]>>;

/** Requests of one instant and the rows that answer them, as the native resolver takes both. */
export type EconomicsPage = Readonly<{
  at: string;
  requests: readonly Readonly<{
    account_id: string;
    catalog_item_id: string;
    inventory_item_id: string;
    unit_price: string;
    currency: string;
    quantity: number;
  }>[];
  evidence: Readonly<{
    documents: readonly Row[];
    checkpoints: Readonly<Record<string, readonly [position: number, updatedAt: string]>>;
    stock: Readonly<Record<string, Row>>;
    acquisitions: RowsByKey;
    sales: RowsByKey;
    accounts: Readonly<Record<string, Row>>;
    rates: RowsByKey;
    overrides: Readonly<Record<string, readonly (readonly [type: string, payload: Row])[]>>;
  }>;
}>;

/** What can be wrong with a page, and what it leads to: the code it is refused with, or no terms to sell at. */
export const defects = {
  "request-time": "request",
  "request-price": "request",
  "request-currency": "request",
  "request-quantity": "request",
  "request-identity": "request",
  "before-launch": "policy-not-yet-effective",
  "policy-value": "policy-document",
  "policy-identity": "policy-document",
  "checkpoint-position": "checkpoint",
  "checkpoint-time": "checkpoint",
  "lot-quantity": "history",
  "lot-time": "history",
  "sale-identity": "history",
  "stock-amount": "stock",
  "stock-version": "stock",
  "override-value": "override-history",
  "override-owner": "override-history",
  "override-time": "override-history",
  "order-total": "amount",
  "account-missing": "terms-unavailable",
  "account-prefix": "terms-unavailable",
  "account-status": "terms-unavailable",
  "account-type": "terms-unavailable",
  "founders-window": "terms-unavailable",
  "founders-time": "terms-unavailable",
  "agreement-identity": "terms-unavailable",
  "two-agreements": "terms-unavailable",
  "two-schedules": "terms-unavailable",
  "no-terms": "terms-unavailable",
  "fee-above-price": "terms-unavailable",
  "fee-amount": "terms-unavailable",
  "fee-share": "terms-unavailable",
} as const;

export type Defect = keyof typeof defects;
export type GeneratedPage = Readonly<{ defect: Defect | null; page: EconomicsPage }>;

const DAY = 86_400_000;
const LARGEST_CENTS = 999_999_999_999;
const SCHEDULE_KEY = "commercial-terms.marketplace-sales-fee-schedule";
export const agreementKey = (accountId: string): string =>
  `commercial-terms.agreement.${accountId.toLowerCase().replaceAll("_", "-")}`;
/** Starts of ids that sort one way by locale and another by code. */
const idPrefixes = ["evt_", "EVT_", "evt-", "evt.", "\u00e9vt", "f"];

const money = (cents: number): string => `${cents < 0 ? "-" : ""}${(Math.abs(cents) / 100).toFixed(2)}`;

/**
 * A page drawn from a seed: one or two sellers with their stock, history, terms and overrides. A quarter of the pages
 * have one defect, in what their first request reads; every other page resolves.
 */
export function generatePage(seed: number): GeneratedPage {
  const { chance, between, int, spread, pick, many, shuffled, decimal } = drawFrom(seed);
  const defect = chance(0.25) ? pick(Object.keys(defects) as Defect[]) : null;
  /** What replaces a part of the first request's rows, when that part is the defect. */
  const wrong = (own: Partial<Record<Defect, Row>>): Row | undefined => (defect ? own[defect] : undefined);

  const sinceLaunch = defect === "before-launch" ? -int(1, 90 * DAY) : chance(0.02) ? 0 : int(0, 400 * DAY);
  const now =
    Date.parse(ECONOMICS_LAUNCH_POLICY_EFFECTIVE_AT) +
    (chance(0.2) ? Math.floor(sinceLaunch / 1_000) * 1_000 : sinceLaunch);
  /** A time as a caller may write it. */
  const instant = (ms: number): string => {
    if (chance(0.7)) return new Date(ms).toISOString();
    const [zone, minutes] = pick([
      ["Z", 0],
      ["-00:00", 0],
      ["+05:30", 330],
      ["-06:00", -360],
      ["+14:00", 840],
    ] as const);
    const local = new Date(ms + minutes * 60_000).toISOString().slice(0, 23);
    return `${ms % 1_000 === 0 ? local.slice(0, 19) : `${local}${pick(["", "9", "999999"])}`}${zone}`;
  };
  /** A time as PostgreSQL writes it: to the microsecond, without the zeros that end it. */
  const stored = (ms: number): string => {
    const [date, time] = new Date(ms).toISOString().slice(0, 23).split("T");
    const micros = String(chance(0.5) ? 0 : int(0, 999)).padStart(3, "0");
    return `${date} ${`${time}${micros}`.replace(/\.?0+$/, "")}+00`;
  };
  const at = instant(now);

  const observationWindowDays = pick([180, int(20, 365), int(1, 3_650)]);
  const policy = {
    sellerHandlingRelativeBps: int(0, chance(0.9) ? 400 : 10_000),
    sellerHandlingFixedPerUnitAmount: money(int(0, 60)),
    sellerHandlingCapPerUnitAmount: chance(0.5) ? null : money(int(0, 500)),
    costBasisDiscountPerUnitAmount: money(int(-50, 50)),
    defaultCostBasisShareOfMarketBps: int(0, 10_000),
    minimumCostBasisCoverageBps: int(0, 10_000),
    defaultObservedHoldDays: int(1, 3_650),
    defaultTurnaroundDays: int(1, 3_650),
    defaultDailyReturnHurdle: decimal(between(-1, 1)),
    observationWindowDays,
    minimumHoldSamples: int(1, 8),
    minimumTurnaroundSamples: int(1, 8),
    observationStatistic: "median",
    maximumObservationDurationDays: Math.ceil(observationWindowDays * between(0.1, 1)),
  };
  const badPolicy = pick<Row>([
    { sellerHandlingRelativeBps: 10_001 },
    { sellerHandlingFixedPerUnitAmount: "0.3" },
    { sellerHandlingCapPerUnitAmount: undefined },
    { costBasisDiscountPerUnitAmount: "-0.00" },
    { defaultTurnaroundDays: 0 },
    { defaultDailyReturnHurdle: "0.005" },
    { minimumHoldSamples: 1.5 },
    { observationStatistic: "mean" },
    { observationWindowDays: 1, maximumObservationDurationDays: 2 },
    { zeal: 1 },
  ]);
  /** A policy document in force from and until a time from now. Only one in force is ever decoded. */
  const document = (from: number, until: number | null, value: unknown): Row => ({
    document_id: `pol_${int(0, 1e6)}`,
    value,
    effective_from: new Date(now + from).toISOString(),
    effective_until: until === null ? null : new Date(now + until).toISOString(),
  });
  const documented = defect?.startsWith("policy-") || (defect !== "before-launch" && chance(0.6));
  const documents = [
    ...(chance(0.2) ? [document(int(1, 60 * DAY), null, null)] : []),
    ...(documented
      ? [
          {
            ...document(chance(0.1) ? 0 : -int(1, 200 * DAY), chance(0.5) ? null : int(1, 90 * DAY), policy),
            ...wrong({
              "policy-value": { value: { ...policy, ...badPolicy } },
              "policy-identity": { document_id: pick(["", " pol_0"]) },
            }),
          },
        ]
      : []),
    ...(chance(0.2) ? [document(-int(201, 400) * DAY, chance(0.3) ? 0 : -int(1, 200 * DAY), null)] : []),
  ];
  const windowDays = documented ? observationWindowDays : ECONOMICS_LAUNCH_POLICY_VALUE.observationWindowDays;

  const cents = () =>
    chance(0.03) && defect !== "order-total"
      ? 0
      : Math.round(chance(0.03) ? spread(1e7, LARGEST_CENTS * 0.4) : spread(1, 200_000));
  const sellers = many(chance(0.7) ? 1 : 2, (index) => ({
    id: `${defect === "account-prefix" ? "usr" : "acc"}_${pick(["seller", "Seller_X", "SELLER"])}_${index}`,
    items: many(int(1, 3), (item) => ({ id: `itm_${index}_${item}`, catalogItemId: `cat_${item}`, cents: cents() })),
  }));
  const wanted = sellers.flatMap((seller) =>
    seller.items.flatMap((item) =>
      many(chance(0.7) ? 1 : 2, () => ({
        seller,
        item,
        currency: chance(0.93) ? "usd" : "eur",
        cents: chance(0.6) ? item.cents : cents(),
      })),
    ),
  );
  const [first] = wanted as [(typeof wanted)[number]];
  const requests = wanted.map((own) => ({
    account_id: own.seller.id,
    catalog_item_id: own.item.catalogItemId,
    inventory_item_id: own.item.id,
    unit_price: money(own.cents),
    currency: own.currency,
    // An order of the largest price stays a total that money can hold.
    quantity: Math.max(1, Math.min(int(1, 15), Math.floor(LARGEST_CENTS / 3 / own.cents))),
    ...(own === first &&
      wrong({
        "request-price": { unit_price: pick(["12.3", "-1.00", "1e3", ""]) },
        "request-currency": { currency: pick(["USD", "us", ""]) },
        "request-quantity": { quantity: pick([0, -1, 2 ** 53]) },
        "request-identity": pick<Row>([{ account_id: "" }, { catalog_item_id: " cat_0" }, { inventory_item_id: "" }]),
        "order-total": { quantity: 10 ** 12 },
      })),
  }));

  const stock = sellers.flatMap(({ id, items }) =>
    items.flatMap((item) => {
      const bad =
        item === first.item &&
        wrong({
          "stock-amount": {
            acquisition_cost_amount: pick(["12.3", "-0.01"]),
            acquisition_cost_currency_code: "USD",
          },
          "stock-version": { last_stream_version: 0 },
        });
      if (!bad && chance(0.06)) return [];
      return {
        item_id: item.id,
        seller_account_id: bad || chance(0.97) ? id : "acc_other",
        catalog_catalog_item_id: bad || chance(0.97) ? item.catalogItemId : "cat_other",
        total_quantity: int(1, 12),
        acquisition_cost_amount: chance(0.1) ? null : money(Math.round(item.cents * between(0, 1.2))),
        acquisition_cost_currency_code: chance(0.9) ? pick(["USD", "usd"]) : pick(["EUR", "US$", null]),
        updated_at: stored(now - int(0, 90 * DAY)),
        last_stream_version: int(1, 500),
        ...bad,
      };
    }),
  );

  const history = sellers.map(({ items }, index) => {
    // Some trades fall outside the policy's window, and a seller of few moments buys and sells within one.
    const moments = many(
      int(1, 12),
      () => now - (chance(0.04) ? pick([0, windowDays * DAY]) : int(0, Math.ceil(windowDays * 1.1 * DAY))),
    );
    const lots = many(
      chance(0.1) ? 0 : int(1, 25),
      (lot): Row => ({
        inventory_item_id: pick(items).id,
        quantity: int(1, 5),
        acquired_at: stored(pick(moments)),
        last_source_event_id: `${pick(idPrefixes)}${int(0, 99)}${lot}`,
      }),
    );
    const sales = many(
      chance(0.1) ? 0 : int(1, 25),
      (sale): Row => ({
        order_id: `${pick(idPrefixes)}${int(0, 99)}`,
        line_id: `line_${sale}`,
        inventory_item_id: chance(0.08) ? null : pick(items).id,
        quantity: int(1, 5),
        sold_at: stored(pick(moments)),
      }),
    );
    if (index > 0) return { lots, sales };
    const lot = wrong({ "lot-quantity": { quantity: 0 }, "lot-time": { acquired_at: "-infinity" } });
    const sale = wrong({ "sale-identity": pick([{ order_id: " ord_0" }, { line_id: "" }]) });
    const usual = { inventory_item_id: first.item.id, quantity: 1 };
    const time = stored(now);
    return {
      lots: [...lots, ...(lot ? [{ ...usual, acquired_at: time, last_source_event_id: "evt_bad", ...lot }] : [])],
      sales: [...sales, ...(sale ? [{ ...usual, order_id: "ord_0", line_id: "line_0", sold_at: time, ...sale }] : [])],
    };
  });

  // Commercial Terms refuses a fee above the price, so none here reaches the least price of the page.
  const least = Math.min(...wanted.map((own) => own.cents));
  const rates = (): Row => ({
    document_id: `ctp_${int(0, 1e6)}`,
    marketplace_sales_fee_percentage_bps: int(0, 2_500),
    marketplace_sales_fee_fixed_amount: money(chance(0.5) ? 0 : int(0, Math.floor(least * 0.3))),
    shipping_allowance_percentage_bps: int(0, 10_000),
  });
  const schedules = many(
    defect === "no-terms" ? 0 : defect === "two-schedules" ? 2 : chance(0.9) ? 1 : 0,
    (): Row => ({ ...rates(), marketplace_sales_fee_cap_amount: money(int(0, chance(0.5) ? 300 : 5_000)) }),
  );
  const nothing = { marketplace_sales_fee_percentage_bps: 0, marketplace_sales_fee_fixed_amount: "0.00" };
  const agreement = (): Row => ({
    ...rates(),
    ...(chance(0.2) ? { marketplace_sales_fee_percentage_bps: null } : {}),
    ...(chance(0.2) ? { marketplace_sales_fee_fixed_amount: null } : {}),
    ...(chance(0.4) ? { shipping_allowance_percentage_bps: null } : {}),
    // The whole price, which leaves its seller nothing.
    ...(chance(0.05) ? { ...nothing, marketplace_sales_fee_percentage_bps: 10_000 } : {}),
  });
  /** A time that has come, and one that has not. The nearest are a millisecond apart. */
  const before = (): string => stored(now - pick([0, int(0, DAY), int(0, 200 * DAY)]));
  const after = (): string => stored(now + pick([1, int(1, DAY), int(1, 200 * DAY)]));
  const accounts = sellers.map(({ id }, index) => {
    const own = index === 0 ? defect : null;
    const covered = own === "founders-window" || chance(0.1);
    // Its start is in a window and its end is not. The end is read once the window has begun.
    const windows =
      own === "founders-time"
        ? [
            [before(), "infinity"],
            ["-infinity", after()],
          ]
        : covered
          ? [[before(), after()]]
          : [
              [null, null],
              [before(), null],
              [null, after()],
              [before(), before()],
              [after(), after()],
              [after(), "infinity"],
            ];
    const [from, until] = pick(windows);
    const bad =
      index === 0 &&
      wrong({
        "founders-window": { marketplace_sales_fee_percentage_bps: 0, marketplace_sales_fee_fixed_amount: "0.01" },
        "agreement-identity": { document_id: pick(["", " ctp_0"]) },
        "fee-above-price": { ...nothing, marketplace_sales_fee_fixed_amount: money(first.cents + int(1, 500)) },
        "fee-amount": { marketplace_sales_fee_fixed_amount: pick(["0.1", ""]) },
        "fee-share": pick<Row>([
          { marketplace_sales_fee_percentage_bps: pick([-1, 10_001]) },
          { shipping_allowance_percentage_bps: pick([-1, 10_001]) },
        ]),
      });
    const unagreed = own === "no-terms" || (own === "founders-window" && chance(0.5));
    const agreed = bad || covered || own === "two-agreements" || schedules.length === 0 || chance(0.35);
    return {
      id,
      account: own !== "account-missing" && {
        account_type:
          own === "account-type" ? pick(["guest", "Personal"]) : pick(["personal", "business", "enterprise"]),
        status: own === "account-status" ? pick(["suspended", "Active"]) : "active",
        founders_window_started_at: from,
        founders_window_ends_at: until,
      },
      agreements: many(unagreed || !agreed ? 0 : own === "two-agreements" ? 2 : 1, () => ({
        ...agreement(),
        ...(covered && nothing),
        ...bad,
      })),
    };
  });

  const factValue = (name: EconomicsFactName, currency: string): unknown => {
    switch (name) {
      case "platformFeeFixedPerUnitAmount":
      case "sellerHandlingFixedPerUnitAmount":
        return { amount: money(int(0, 500)), currency };
      case "platformFeeCapPerUnitAmount":
      case "sellerHandlingCapPerUnitAmount":
        return chance(0.4) ? null : { amount: money(int(0, 500)), currency };
      case "costBasisDiscountPerUnitAmount":
        return { amount: money(int(-500, 500)), currency };
      case "turnaroundDays":
        return decimal(between(0, 90));
      case "dailyReturnHurdle":
        return decimal(between(-1, 1));
      default:
        return int(0, 10_000);
    }
  };
  const streams = [...new Set(wanted.map(({ seller, currency }) => `${seller.id} ${currency}`))].map(
    (stream, index) => {
      const [accountId, currency] = stream.split(" ") as [string, string];
      const key = { accountId, scopeKey: "native-marketplace", currency } as const;
      const change = (bad: Row = {}): readonly [string, Row] => {
        const set = "value" in bad || chance(0.8);
        const factName = pick(economicsFactNames);
        const occurredAt = instant(now + (chance(0.05) ? 0 : chance(0.1) ? int(1, DAY) : -int(0, 90 * DAY)));
        const value = set ? factValue(factName, currency) : null;
        return [
          `pricing.economics-fact-override-${set ? "set" : "cleared"}`,
          { ...key, factName, value, occurredAt, ...bad },
        ];
      };
      // The aggregate takes any order of times, as the replay does.
      const events = many(chance(0.5) ? 0 : int(1, 9), () => change());
      const past = { occurredAt: instant(now) };
      const bad =
        index === 0 &&
        wrong({
          "override-value": {
            ...past,
            ...pick([
              { factName: "turnaroundDays", value: -1 },
              { factName: "sellerHandlingRelativeBps", value: 10_001 },
              { factName: "platformFeeFixedPerUnitAmount", value: { amount: "1.5", currency } },
              { factName: "platformFeeCapPerUnitAmount", value: { amount: "1.50", currency: "gbp" } },
              { factName: "zeal", value: 1 },
            ]),
          },
          "override-owner": { ...past, ...pick<Row>([{ accountId: "acc_other" }, { scopeKey: "elsewhere" }]) },
          "override-time": { occurredAt: "2026-12-01" },
        });
      return [economicsOverrideStreamId(key), shuffled([...events, ...(bad ? [change(bad)] : [])])] as const;
    },
  );

  const checkpoint = (): readonly [number, string] => [int(0, 2 ** 40), stored(now - (chance(0.05) ? 0 : int(0, DAY)))];
  const checkpoints = [economicsInventoryCheckpointKey, economicsSalesCheckpointKey]
    .filter(() => chance(0.95) || defect?.startsWith("checkpoint-"))
    .map((key) => {
      const [position, updatedAt] = checkpoint();
      if (defect === "checkpoint-position") return [key, [-1, updatedAt]] as const;
      return [key, [position, defect === "checkpoint-time" ? "-infinity" : updatedAt]] as const;
    });

  const page: EconomicsPage = {
    at: defect === "request-time" ? pick(["2026-12-01", at.replace("T", " "), ""]) : at,
    requests: shuffled(requests),
    evidence: {
      documents,
      checkpoints: Object.fromEntries(checkpoints),
      stock: Object.fromEntries(stock.map((row) => [row.item_id, row])),
      acquisitions: Object.fromEntries(sellers.map(({ id }, index) => [id, history[index]!.lots])),
      sales: Object.fromEntries(sellers.map(({ id }, index) => [id, history[index]!.sales])),
      accounts: Object.fromEntries(accounts.flatMap(({ id, account }) => (account ? [[id, account]] : []))),
      rates: {
        [SCHEDULE_KEY]: schedules,
        ...Object.fromEntries(accounts.map(({ id, agreements }) => [agreementKey(id), agreements])),
      },
      overrides: Object.fromEntries(streams),
    },
  };
  return { defect, page: JSON.parse(JSON.stringify(page)) as EconomicsPage };
}
