import { setTimeout as pause } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import type { PlatformApiContextName } from "../../src/config";
import { atOnce, everyCaller, type Bench } from "./bench";
import type { Answer } from "./compare";
import { sides, type Side } from "./databases";
import { expected } from "./payments-reads";
import { all, documentOf, forget, known, one, operator, type Overview, type Policy, type Row } from "./policy-console";
import { kept } from "./policy-console-subject";
import { deaths, writesIn } from "./writes";

type Door = "front" | "back";
type Made = Readonly<{ id: string; version: number; scheduled: boolean }>;

const more = { more: 'Tr\u00e8s \u{1f409} \\ "quietly"' };
/** One that is activated, for which every part has to be known. */
const cohort = {
  activated: true,
  currencyCode: "USD",
  qualifyingTransactionCount: 200,
  qualifyingGrossCents: 500_000,
  disclosureGrossCents: "0002000000",
  windowMonths: 12,
  lookbackMonths: 24,
  comparisonIsInclusive: true,
  saleUnit: "captured-order",
  qualifyingGrossBasis: "item-gross-plus-shipping",
  refundTreatment: "count-refunded",
  postCaptureCancellationTreatment: "exclude-if-fully-refunded",
  mixedLineTreatment: "exclude-mixed",
  unclassifiableTreatment: "count-unclassifiable",
  classificationRules: [
    { source: "productId", value: " one ", ...more },
    { value: "two", source: "gradedCard" },
  ],
};
/** By its key each policy the native host sets, and what else it can be than at launch, in words of its own. */
const others: Readonly<Record<string, (launch: Row) => Row>> = {
  "platform-operations.rate-limits": (launch) => ({ ...launch, incidentMultiplier: " 1.5 ", ...more }),
  "platform-operations.support-deadlines": (launch) => ({
    ...launch,
    "product-not-received": { sellerResponseHours: "72", supportReviewHours: [336], ...more },
  }),
  "platform-operations.platform-remedies": (launch) => ({
    ...launch,
    ...more,
    eligibleReasonCodes: [" one ", 7, "one"],
    maximumAmountByCapability: { approveElevated: 1e3, approve: " 7.5 ", propose: "99999999999" },
    maximumPercentageByCapability: { propose: "0x10", approve: 12.5, approveElevated: [100] },
    reservationExpiryHours: "24",
    splitFundingAllowed: 1,
  }),
  "payments.wallet-funding-limits": (launch) => ({ ...launch, minimumAmount: "6.00" }),
  "payments.card-authentication": (launch) => ({ ...launch, highPaymentAmount: "99999999.99" }),
  "identity.terms-of-service-active-version": () => ({ version: " v12\n" }),
  "public-presence.beta-waves": ({ waves, operationsGates }) => ({
    operationsGates: { ...(operationsGates as Row), maxCheckoutFailureRatePercent: " 2.5 ", ...more },
    publicLaunchAt: "2026-09-01",
    waves: [
      { ...(waves as Row[])[0], waveNumber: [1], inviteCount: "0x10", ...more },
      { ...(waves as Row[])[1], opensAt: "2026-08-07 02:00+02:00" },
      { ...(waves as Row[])[2], rolloutExposurePercent: "50" },
    ],
    ...more,
  }),
  "public-presence.waitlist-emails": () => ({ postalAddress: " 1 Example\n\tStreet,\u00a0 Testville\ufeff ", ...more }),
  "settlement.clearance-window": () => ({
    baseClearanceDays: "3",
    extendedClearanceDays: [8],
    highValueThresholdAmount: " 99.5 ",
    ...more,
  }),
  "settlement.payout-bounds": () => ({ minimumAmount: 7, maximumAmount: "0500.5", ...more }),
  "settlement.payout-fee": (launch) => ({ ...launch, label: " Fee ", percentageBps: 30 }),
  "settlement.wallet-adjustment-limits": (launch) => ({
    ...launch,
    ...more,
    haltNewActions: null,
    perAdjustmentMaxAmount: " 10.5 ",
    windowHours: "12",
  }),
  "settlement.wallet-adjustment-controls": (launch) => ({
    ...launch,
    ...more,
    highValueCreditThresholdAmount: 5,
    recentAuthMaxAgeMinutes: "0x10",
  }),
  "settlement.account-linkage-flags": (launch) => ({
    ...launch,
    ...more,
    minimumClusterSize: " 0x10 ",
    sharedAddressEnabled: false,
  }),
  "commercial-terms.marketplace-sales-fee-schedule": (launch) => ({
    ...launch,
    ...more,
    label: " Terms ",
    marketplaceSalesFeePercentageBps: "600",
    marketplaceSalesFeeFixedAmount: 0.2,
  }),
  "commercial-terms.checkout-processing-fee": (launch) => ({ ...launch, ...more, enabledJurisdictions: [" us", "US"] }),
  "commercial-terms.authenticity-fee": (launch) => ({ ...launch, ...more, optInThresholdAmount: 100 }),
  "marketplace.listing-gate": (launch) => ({
    ...launch,
    ...more,
    maxActiveAnonymousListingDrafts: "25",
    maxListingEvidenceCount: null,
  }),
  "marketplace.listing-bulk-price-update": () => ({ chunkSize: "0x10", yieldIntervalMs: null, ...more }),
  "marketplace.listing-report-auto-unlist": () => ({ windowDays: 90, distinctReporterThreshold: 2 }),
  "marketplace.seller-behavioral-metrics": () => ({
    ...more,
    buyerFacingChipsEnabled: true,
    dispatchWindowHours: [" 72 "],
    minDisplayOrderCount: true,
    windowDays: "365",
  }),
  "platform-operations.risk-alert-thresholds": (launch) => ({
    "": 1,
    ...launch,
    newSellerListingValueCurrencyCode: " eur ",
    newSellerListingValue24hCents: "",
    reviewWindowHours: ["168"],
  }),
  "platform-operations.seller-compliance-cohort": () => ({ ...cohort, ...more }),
  "discovery.query-vocabulary": () => ({ expansions: { zard: " Shiny  Charizard ", bb: "booster box" } }),
  "ordering.shipping-rates": (launch) => ({ ...launch, letterAmount: "0.00", parcelIncludedOunces: 1000 }),
  "pricing.bulk-reprice-ingestion": (launch) => ({
    ...launch,
    ...more,
    enabled: true,
    chunkSize: " 50 ",
    yieldIntervalMs: null,
    maxActiveJobsPerAccount: [1],
    createJobRateLimitMax: null,
  }),
  "pricing.economics": (launch) => ({
    ...launch,
    sellerHandlingCapPerUnitAmount: "1.25",
    costBasisDiscountPerUnitAmount: "-0.05",
    defaultDailyReturnHurdle: -1e-7,
  }),
  "pricing.forecast-ledger": () => ({ horizonsDays: [7, 90], adoptedForecastKind: "own-2", adoptionHorizonDays: 7 }),
  "pricing.demand-curve": ({ freshForHours: _, ...launch }) => ({
    ...launch,
    conditionOrder: ["Tr\u00e8s", "near"],
    percentiles: [1, 99],
    zipfExponentBounds: { minimum: 0.1, maximum: 0.1 },
  }),
  "pricing.market-estimate": ({ outlierPriceRatio: _, ...launch }) => ({
    ...launch,
    ...more,
    lookbackDays: "0x10",
    minimumEffectiveSampleSize: " 1.5 ",
    sourceWeights: { platformVerifiedTrade: true, platformTrade: 0.5, externalComp: "0.5", ...more },
  }),
  "pricing.market-analytics-display": (launch) => ({ ...launch, ...more, publicPageHistoryWindowDays: "30" }),
  "pricing.market-stat-hygiene": (launch) => ({ ...launch, ...more, lookbackDays: { short: [7], long: 7 } }),
  "pricing.provider-observation": (launch) => ({
    ...launch,
    freeShippingThreshold: "99999999999.00",
    sales: { ...(launch.sales as Row), conditions: [1, 1, 0], listingType: "All" },
  }),
  "pricing.repricing-management": () => ({ digestSettleMinutes: 120 }),
  "pricing.repricing-engine": ({ shippingBasketHistoryDays: _, ...launch }) => ({
    ...launch,
    ...more,
    repauseCooldownHours: null,
    lastSoldFreshForDays: "1.5",
  }),
  "pricing.price-signal": () => ({ productsPerPass: 1 }),
  "marketplace.offer-payment-consent": () => ({ approvedConsentVersion: "offer-automatic-charge-v1" }),
  "channels.tcgplayer-staged-import-dispatch": () => ({ minimumRequestStartIntervalSeconds: 600 }),
  "channels.outbound-kill-switch": () => ({
    heldConnectionIds: ["chc_one", "\u{1f409}", "\uffee"],
    heldProviderKeys: ["ebay"],
  }),
  "channels.tcgplayer-staged-import": () => ({ maxRowsPerBatch: 1 }),
  "channels.tcgplayer-manual-claim-lease": () => ({ leaseMs: 60_000 }),
  "channels.connector-transport": ({ liveExportIntervalSeconds: _, ...launch }) => ({ ...launch, leaseMs: 7_200_000 }),
  "channels.outbound-operation-budget": () => ({
    providers: {
      "tcgplayer:production": { disabled: true, maxBackoffMs: 86_400_000, windowMs: 1_000 },
      "ebay:sandbox": {},
    },
    incidentMultiplier: 0.1,
  }),
  "channels.reconciliation": ({ snapshotMaxAgeMs: _, ...launch }) => ({ ...launch, backdatingAttentionAfterMs: 0 }),
  "channels.connection-health": () => ({
    failureBudgetCount: 1,
    windowSeconds: 1,
    consecutiveFailureThreshold: 2_592_000,
  }),
  // It has one value, whichever way that is written.
  "channels.ebay-seller-setup-reconciliation": ({ cadenceSeconds, ...launch }) => ({ ...launch, cadenceSeconds }),
};
const keys = Object.keys(others);
/** The policies set here, and the contexts that have them. */
const governed = async () => {
  const policies = (await known()).filter(({ policyKey }) => keys.includes(policyKey));
  const contexts = [...new Set(policies.map(({ contextName }) => contextName))];
  return { policies, contexts };
};
const launched = ({ defaultValue }: Policy) => defaultValue as Row;

const post = ({ at }: Bench, key: string, body: unknown) =>
  at(`${one(key)}/revisions`, operator, { method: "POST", body });

/** Every page has what was stored, and the TypeScript API looks at it again, which it does once a second. */
async function seen(bench: Bench, contexts: readonly PlatformApiContextName[]) {
  for (const context of contexts) await bench.sync(context, kept);
  await pause(1_100);
}

const unheard = "Policy effective-from must be an ISO timestamp.";
const changed = "This policy was changed a moment ago. Look at it again, then repeat your change.";
const unreadable = "The value in effect cannot be read. Replace it now before you schedule a later one.";

function says({ compare }: Bench, name: string, answer: Answer, message: string) {
  const { error } = answer.json<{ error?: Row }>();
  compare.note(name, error?.message === message ? null : `is refused with ${String(error?.message)}`);
}

/** What a part of a value can be instead, which some policies take and others do not. */
const oddities: readonly unknown[] = [
  undefined,
  null,
  true,
  "",
  " 7 ",
  "0x10",
  "1e2",
  "-1",
  "x",
  -1,
  0,
  1,
  7.25,
  1e21,
  99_999_999_999,
  [],
  [7],
  [1, 2],
  ["a", "a", " "],
  {},
  { toString: 1, valueOf: 1 },
];

/** A value with one of its parts, or a part of that, replaced by each of the oddities. */
function* bent(value: unknown, deep = 2): Generator<unknown> {
  if (typeof value !== "object" || value === null || deep === 0) return;
  for (const [name, part] of Object.entries(value)) {
    const instead = (one: unknown) => {
      if (!Array.isArray(value)) return { ...value, [name]: one };
      return value.map((was: unknown, n) => (`${n}` === name ? one : was));
    };
    for (const oddity of oddities) yield instead(oddity);
    for (const one of bent(part, deep - 1)) yield instead(one);
  }
}

/** What else is tried of some policies: names they do not know, and what one part may be beside another. */
const othersTried: Readonly<Record<string, (launch: Row) => Iterable<unknown>>> = {
  "identity.terms-of-service-active-version": (launch) => [
    ...named(launch),
    ...["v0", "v02", "V2", "v2.0", "v2 3", `v${"1".repeat(100)}`, ["v2"]].map((version) => ({ version })),
  ],
  "marketplace.listing-report-auto-unlist": named,
  "platform-operations.risk-alert-thresholds": named,
  "public-presence.beta-waves": wavesTried,
  "public-presence.waitlist-emails": () =>
    ["a", "\u{1f409}", " a"].flatMap((word) => [150, 151, 300, 301].map((n) => ({ postalAddress: word.repeat(n) }))),
  "platform-operations.seller-compliance-cohort": () => [
    ...bent(cohort, 3),
    { ...cohort, activated: false, currencyCode: null, lookbackMonths: 11 },
    { ...cohort, activated: false, currencyCode: null, disclosureGrossCents: 499_999 },
    { ...cohort, currencyCode: "usd", lookbackMonths: 11, disclosureGrossCents: 1 },
    { ...cohort, lookbackMonths: 12, disclosureGrossCents: "500000" },
    { ...cohort, disclosureGrossCents: "0999999999999" },
    { ...cohort, disclosureGrossCents: 1_000_000_000_000 },
    { ...cohort, currencyCode: "\u00df" },
  ],
  "channels.tcgplayer-staged-import-dispatch": (launch) =>
    around(launch, { minimumRequestStartIntervalSeconds: [60, 600] }),
  "channels.outbound-kill-switch": holdsTried,
  "channels.tcgplayer-staged-import": (launch) => around(launch, { maxRowsPerBatch: [1, 1_000_000] }),
  "channels.tcgplayer-manual-claim-lease": (launch) => around(launch, { leaseMs: [60_000, 7_200_000] }),
  "channels.connector-transport": (launch) =>
    around(launch, {
      leaseMs: [60_000, 7_200_000],
      pollWindowSeconds: [1, 3_600],
      maxOperationsPerClaim: [1, 1_000_000],
      maxIngestBytes: [1_048_576, 134_217_728],
      maxIngestRecords: [1, 1_000_000],
      liveExportIntervalSeconds: [60, 86_400],
    }),
  "channels.outbound-operation-budget": budgetsTried,
  "channels.reconciliation": (launch) =>
    around(launch, {
      cadenceMs: [60_000, 86_400_000],
      saleLookbackMs: [3_600_000, 7_776_000_000],
      backdatingAttentionAfterMs: [0, 7_776_000_000],
      gapPersistenceRuns: [1, 100],
      maxListingsPerRun: [1, 100_000],
      maxSaleLinesPerRun: [1, 100_000],
      attentionListingLimit: [1, 1_000],
      snapshotMaxAgeMs: [1, 7_776_000_000],
    }),
  "channels.connection-health": (launch) =>
    around(launch, {
      windowSeconds: [1, 2_592_000],
      consecutiveFailureThreshold: [1, 2_592_000],
      failureBudgetCount: [1, 2_592_000],
    }),
  "channels.ebay-seller-setup-reconciliation": named,
};
/** Names a policy does not know, and each of its numbers at its bounds and just beyond them. */
function around(launch: Row, bounds: Readonly<Record<string, readonly [number, number]>>): readonly unknown[] {
  const numbers = Object.entries(bounds).flatMap(([name, [least, most]]) =>
    [least - 1, least, most, most + 1].map((number) => ({ ...launch, [name]: number })),
  );
  return [...named(launch), ...numbers];
}
/** Lists that are too long, hold what is no name, or have their names twice or in another order. */
function holdsTried(launch: Row) {
  const many = Array.from({ length: 1_001 }, (_, n) => String(n).padStart(4, "0"));
  const lists = [many, many.slice(1), ["b", "a"], ["a", "a"], ["a", "A"], ["A", "a"], ["b", "a", 1], ["a", "b", ""]];
  const longest = ["a".repeat(128), "a".repeat(129), "\u{1f409}".repeat(64), "\u{1f409}".repeat(65)];
  // JavaScript puts the halves of a character before the last ones that have none.
  const halves = [
    ["\u{1f409}", "\uffee"],
    ["\uffee", "\u{1f409}"],
  ];
  const tried = [...lists, ...longest.map((name) => [name]), ...halves];
  return [
    ...named(launch),
    ...tried.flatMap((names) => [
      { heldProviderKeys: names, heldConnectionIds: [] },
      { heldProviderKeys: [], heldConnectionIds: names },
    ]),
  ];
}
/** Providers by names there are and by others, and what each may have instead of the usual budget. */
function budgetsTried(launch: Row) {
  const of = (providers: unknown) => ({ ...launch, providers });
  const limits = {
    maxRequestsPerWindow: 1_000_000,
    windowMs: 1_000,
    maxInFlightPerConnection: 1,
    maxAttempts: 50,
    baseBackoffMs: 1,
    maxBackoffMs: 1,
    disabled: false,
  };
  const one = (part: Row) => of({ "ebay:sandbox": { ...limits, ...part } });
  const names = ["ebay", "ebay:staging", "eBay:sandbox", "1a:sandbox", ":sandbox", "a_b:sandbox", "a-1:production"];
  return [
    ...named(launch),
    ...[0.09, 0.1, 10, 10.1].map((incidentMultiplier) => ({ ...launch, incidentMultiplier })),
    ...bent(one({}), 3),
    ...[...names, `${"a".repeat(100)}:sandbox`, `${"a".repeat(101)}:sandbox`].map((name) => of({ [name]: {} })),
    ...named({ "ebay:sandbox": [] }).map(of),
    ...named(limits).map((more) => of({ "ebay:sandbox": more })),
    of({ "ebay:sandbox": { baseBackoffMs: 300_000 } }),
    of({ "ebay:sandbox": { baseBackoffMs: 300_001 } }),
    of({ "ebay:sandbox": { maxBackoffMs: 1_000 } }),
    of({ "ebay:sandbox": { maxBackoffMs: 999 } }),
    one({ maxAttempts: 51, windowMs: 999 }),
    one({ disabled: "no", maxAttempts: 0 }),
  ];
}
/** Waves and a launch in another order, and ones in a day of their own form that both hosts read. */
function wavesTried(launch: Row) {
  const waves = launch.waves as Row[];
  const on = (at: number, part: Row) => ({
    ...launch,
    waves: waves.map((wave, n) => (n === at ? { ...wave, ...part } : wave)),
  });
  const gates = (part: Row) => ({ ...launch, operationsGates: { ...(launch.operationsGates as Row), ...part } });
  return [
    ...bent(launch, 3),
    { ...launch, waves: [...waves].reverse() },
    { ...launch, waves: [...waves, waves[0]] },
    on(1, { opensAt: waves[0]!.opensAt }),
    on(1, { opensAt: waves[2]!.opensAt }),
    on(0, { opensAt: "2026-08-07T01:00:00+01:00" }),
    on(0, { opensAt: "2026-08-07T00:00:00.5+01:00" }),
    on(0, { opensAt: "soon", inviteCount: 0 }),
    on(0, { rolloutExposurePercent: 11, opensAt: 1 }),
    on(2, { inviteCount: 100_000 }),
    on(2, { inviteCount: 100_001 }),
    { ...launch, publicLaunchAt: waves[2]!.opensAt },
    gates({ maxCheckoutFailureRatePercent: 100 }),
    gates({ maxCheckoutFailureRatePercent: 100.5 }),
    gates({ maxCheckoutFailureRatePercent: 0.001 }),
  ];
}
/**
 * The first wave, or the launch, that is on a day JavaScript makes up of a text that is no ISO timestamp. The native host
 * sets none of them.
 */
function onDayMadeUp(value: unknown) {
  const { waves, publicLaunchAt } = (value ?? {}) as Row;
  const opens = Array.isArray(waves) ? waves.map((wave) => (wave as Row | null)?.opensAt) : [];
  const days = [...opens.map((day, n) => [`Wave ${n + 1} opensAt`, day] as const), ["Public launch", publicLaunchAt]];
  return days.find(([, day]) => typeof day === "string" && /\d/u.test(day) && !/^\d{4}-/u.test(day))?.[0];
}
/** Names a policy does not know. JavaScript walks those that are a place in a list before the others. */
function named(launch: Row) {
  return [{ b: 1, a: 1 }, { b: 1, "01": 1, "12": 1, "3": 1 }, { "": 1, b: 1 }, { b: 1, "": 1 }, { constructor: 1 }].map(
    (names) => ({ ...names, ...launch }),
  );
}

/** Every value a policy refuses is refused with the same words, and nothing is stored of one it takes either. */
export async function refusals(bench: Bench) {
  const { compare } = bench;
  await forget(bench);
  await pause(1_100);
  const { policies, contexts } = await governed();
  const count = () => Promise.all(contexts.map((context) => writesIn(context).stored(bench)));
  const before = (await count()).join();
  for (const policy of policies) {
    const { policyKey: key } = policy;
    const launch = launched(policy);
    // It is the time that is refused where the value is not.
    const never = { effectiveFrom: "soon" };
    const taken = new Set<string>();
    const further = othersTried[key]?.(launch) ?? [];
    const tried = [{ ...launch, ...more }, others[key]!(launch), ...bent(launch), ...further];
    for (const [n, value] of [...oddities, launch, ...tried].entries()) {
      const ask = post(bench, key, { value, ...never });
      const madeUp = key === "public-presence.beta-waves" ? onDayMadeUp(value) : undefined;
      if (madeUp) {
        const answer = await compare.alone(`${key}: day ${n}`, "native", ask, "front", 400);
        says(bench, `${key}: day ${n}`, answer, `${String(madeUp)} must be an ISO timestamp.`);
        continue;
      }
      const { native } = await compare.same(`${key}: value ${n}`, 400, ask);
      if (native.status === 400) taken.add(String(native.json<{ error: Row }>().error.message));
    }
    compare.note(`${key}: what is said`, taken.has(unheard) && taken.size > 1 ? null : [...taken].join(" | "));
    const full = { value: launch };
    for (const [part, message] of [
      [{ effectiveFrom: "" }, unheard],
      [{ effectiveUntil: "later" }, "Policy effective-until must be an ISO timestamp."],
      [
        { effectiveFrom: "2040-01-01T00:00:00Z", effectiveUntil: "2040-01-01T01:00:00+01:00" },
        "Policy effective-until must be after effective-from.",
      ],
    ] as const) {
      const name = `${key} with ${JSON.stringify(part)}`;
      const { native } = await compare.same(name, 400, post(bench, key, { ...full, ...part }));
      says(bench, name, native, message);
    }
    for (const body of ["[]", '"x"', "7", "{}"]) await compare.same(`${key} of ${body}`, 400, post(bench, key, body));
    // The TypeScript API is asked for what this host cannot read or no database stores.
    for (const [body, status] of [
      ["", 500],
      ["{", 500],
      ["null", 500],
      [`{"value":1e999,"effectiveFrom":"soon"}`, 400],
      [JSON.stringify({ ...full, effectiveFrom: "a\u0000" }), 400],
    ] as const)
      await compare.same(`${key} of ${JSON.stringify(body)}`, status, post(bench, key, body), { relayed: true });
  }
  await compare.same("no such policy is set", 404, post(bench, "parity.none", "{"));
  compare.note("what was refused", (await count()).join() === before ? null : "was stored");
  // One whose values no rule here can judge.
  const other = (await known()).find(({ policyKey }) => !keys.includes(policyKey))!;
  const ask = post(bench, other.policyKey, { value: [], effectiveFrom: "soon" });
  await compare.same("a policy the other host has to judge", 400, ask, { relayed: true });
}

/** Each policy is set, changed, scheduled and ended, in turn by either host. */
export async function setting(bench: Bench) {
  const { compare, at, databases } = bench;
  await forget(bench);
  const { policies, contexts } = await governed();
  await seen(bench, contexts);
  type Right = Readonly<{ status: number; door?: Door; made?: Omit<Made, "id">; told?: (key: string) => RegExp }>;
  const step = async (when: string, bodyOf: (policy: Policy) => Row, { status, door, made, told }: Right) => {
    const answers = new Map<string, Readonly<Record<Side, Answer>>>();
    for (const policy of policies) {
      const { policyKey: key } = policy;
      const name = `${key} ${when}`;
      const answer = await compare.same(name, status, post(bench, key, bodyOf(policy)), door && { door });
      answers.set(key, answer);
      const own = () => answer.native.json<Made & { error?: Row }>();
      if (made) expected(bench, name, answer.native, () => [own().version, own().scheduled], Object.values(made));
      if (told) compare.note(name, told(key).test(String(own().error?.message)) ? null : answer.native.text);
    }
    await seen(bench, contexts);
    for (const { policyKey: key } of policies) {
      const name = `${key} ${when}`;
      await compare.same(`${name}, as it is told`, 200, at(one(key), operator));
      if (status !== 201) continue;
      const path = (side: Side) => documentOf(key, answers.get(key)![side].json<Made>().id);
      await compare.same(`${name}, whole`, 200, (side) => at(path(side), operator));
    }
    await compare.same(`the policies when each ${when}`, 200, at(all, operator));
  };
  const launch = (policy: Policy) => ({ value: launched(policy) });
  const other = (policy: Policy) => ({ value: others[policy.policyKey]!(launched(policy)) });
  const covered = (key: string) =>
    new RegExp(`^Active policy document pol_\\w+ already covers policy '${key}' for that effective window\\.$`, "u");
  const words = (right: string) => () => new RegExp(`^${right}$`, "u");

  await step("is set", (policy) => ({ ...launch(policy), effectiveFrom: "2026-01-01T00:00:00Z" }), {
    status: 201,
    made: { version: 1, scheduled: false },
  });
  const from = "2026-02-01T00:00:00+02:00";
  await step("is changed by the other host", (policy) => ({ ...other(policy), effectiveFrom: from }), {
    status: 201,
    door: "back",
    made: { version: 2, scheduled: false },
  });
  // What is in force is written down anew, as it is read, when it gets an end.
  const year = { effectiveFrom: "2031-01-01T00:00:00Z", effectiveUntil: "2032-01-01T00:00:00Z" };
  await step("is to change", (policy) => ({ ...launch(policy), ...year }), {
    status: 201,
    made: { version: 1, scheduled: true },
  });
  const within = { effectiveFrom: "2031-06-01T00:00:00Z", effectiveUntil: " " };
  await step("is to change at the same time", (policy) => ({ ...other(policy), ...within }), {
    status: 400,
    told: covered,
  });
  await step("is to change to one out of force", (policy) => ({ ...other(policy), ...within, status: "inactive" }), {
    status: 201,
    made: { version: 1, scheduled: true },
  });
  const sooner = { effectiveFrom: "2030-01-01T00:00:00Z", effectiveUntil: "2030-06-01T00:00:00Z" };
  await step("is to change sooner", (policy) => ({ ...launch(policy), ...sooner }), {
    status: 201,
    door: "back",
    made: { version: 1, scheduled: true },
  });
  // It runs into the sooner one alone: of several, either host names whichever it reads first.
  const into = { effectiveFrom: from, effectiveUntil: "2030-03-01T00:00:00Z" };
  await step("is changed into the next", (policy) => ({ ...launch(policy), ...into }), {
    status: 400,
    told: covered,
  });

  // One that no longer reads as such a policy can be replaced, and nothing can be put after it before that.
  for (const context of contexts)
    for (const side of sides)
      await databases.on(side, context).query(
        `UPDATE platform_policy_documents SET value = '[]'
          WHERE policy_key = ANY($1) AND effective_from < now() AND status = 'active'`,
        [keys],
      );
  await pause(1_100);
  for (const door of ["front", "back"] as const)
    await step(`is to change from one nobody can read, ${door}`, (policy) => ({ ...launch(policy), ...within }), {
      status: 400,
      door,
      told: words(unreadable),
    });
  const until = { effectiveFrom: from, effectiveUntil: "2029-01-01T00:00:00Z" };
  await step("is changed from one nobody can read", (policy) => ({ ...other(policy), ...until }), {
    status: 201,
    made: { version: 5, scheduled: false },
  });
  // A page that is behind is not written over.
  for (const policy of policies) {
    const { policyKey: key, contextName } = policy;
    await compare.same(`${key} is changed twice, first`, 201, post(bench, key, { ...launch(policy), ...until }));
    for (const door of ["front", "back"] as const) {
      const name = `${key} is to change while its page is behind, ${door}`;
      const last = { ...launch(policy), effectiveFrom: "2033-01-01T00:00:00Z" };
      const { native } = await compare.same(name, 400, post(bench, key, last), { door });
      says(bench, name, native, changed);
    }
    // What is refused after it was begun takes a position there, and here it may not.
    await writesIn(contextName).align(bench);
  }
  await seen(bench, contexts);
  await step("is out of force", (policy) => ({ ...launch(policy), status: "inactive", effectiveFrom: from }), {
    status: 201,
    made: { version: 7, scheduled: false },
  });
  for (const { policyKey: key } of policies) {
    const { native } = await compare.same(`${key} at the end`, 200, at(one(key), operator));
    const told = () => [native.json<Overview>().current.source, native.json<Overview>().upcoming.length];
    expected(bench, `${key} at the end`, native, told, ["fallback", 2]);
  }
}

/** Both sides have the same documents, with the same histories, and the same events. */
export async function alike({ compare, databases }: Bench) {
  const { contexts } = await governed();
  for (const context of contexts)
    for (const [table, order] of [
      ["platform_policy_documents", "document_id"],
      ["platform_policy_document_history", "history_id"],
      ["event_store_events", "global_position"],
      ["event_store_streams", "stream_id"],
    ] as const) {
      const on = (side: Side) => databases.on(side, context);
      const sql = `SELECT to_jsonb(row)::text AS row FROM ${table} row ORDER BY ${order}`;
      const rows = await compare.rows(`${context} ${table}`, on, sql);
      compare.note(`${context} ${table} at all`, rows > 0 ? null : "none");
    }
}

/** The host dies before or while a policy is set, and many set one at once. */
export async function troubled(bench: Bench) {
  const { compare, at } = bench;
  const { policies, contexts } = await governed();
  await seen(bench, contexts);
  let year = 2_040;
  for (const context of ["settlement", "platform-operations", "channels"] as const) {
    const { dies, leaves, crowd, align, gaps } = writesIn(context);
    const policy = policies.find(({ contextName }) => contextName === context)!;
    const { policyKey: key } = policy;
    const next = () => {
      year += 1;
      return {
        value: launched(policy),
        effectiveFrom: `${year}-01-01T00:00:00Z`,
        effectiveUntil: `${year + 1}-01-01T00:00:00Z`,
      };
    };
    const made = deaths("platform-policy.document.created");
    for (const death of made) {
      const body = next();
      await dies(bench, death, post(bench, key, body), 400, 201);
      if (death[2]) {
        const { native } = await compare.same(`${key} set again at once`, 400, post(bench, key, body));
        says(bench, `${key} set again at once`, native, changed);
      } else await compare.same(`${key} set again`, 201, post(bench, key, body));
      await align(bench);
      await seen(bench, [context]);
      await compare.same(`${key} set once more`, 400, post(bench, key, body));
    }
    await leaves(bench, made[0][1], post(bench, key, next()), 1, 201);
    await align(bench);
    await seen(bench, [context]);
    const wanted = next();
    const many = Array.from({ length: 12 }, () => post(bench, key, wanted));
    const told = await crowd(bench, `${key} set by many`, [201, 400], many, (done) => done);
    const done = told.filter(({ status }) => status === 201).length;
    compare.note(`${key} set by many`, done === 1 ? null : `${done} are stored`);
    // All of them asked of one side's rows.
    await compare.alone(`${key} set on the other side`, "typescript", post(bench, key, wanted), "front", 201);
    await align(bench);
    await seen(bench, [context]);
    await gaps(bench);
  }
  const reads = policies.map(({ policyKey }) => at(one(policyKey), operator));
  await atOnce(bench, "the policies after it", [200], reads);
}

/** Many publish the first document of a policy at once, each another value, and the one that is told so holds. */
export async function first(bench: Bench) {
  const { compare, at, databases } = bench;
  const context = "channels";
  const { crowd, align, gaps } = writesIn(context);
  const tables = ["platform_policy_document_history", "platform_policy_documents"];
  for (const side of sides)
    for (const table of [...tables, "event_store_events", "event_store_streams"])
      await databases.on(side, context).query(`DELETE FROM ${table}`);
  await align(bench);
  await pause(1_100);
  const policies = (await governed()).policies.filter(({ contextName }) => contextName === context);
  const source = (answer: Answer) => answer.json<Overview>().current.source;
  const held = new Map<string, unknown>();
  for (const policy of policies) {
    const { policyKey: key } = policy;
    const { native } = await compare.same(`${key} that nobody has set`, 200, at(one(key), operator));
    expected(bench, `${key} that nobody has set`, native, () => source(native), "fallback");
    const values = [launched(policy), others[key]!(launched(policy))];
    const bodies = Array.from({ length: 12 }, (_, n) => ({
      value: values[n % 2],
      effectiveFrom: "2026-01-01T00:00:00Z",
    }));
    const asks = bodies.map((body) => post(bench, key, body));
    const told = await crowd(bench, `${key} first set by many`, [201, 400], asks, (done) => done);
    const done = bodies.filter((_, n) => told[n]!.status === 201);
    compare.note(`${key} first set by many`, done.length === 1 ? null : `${done.length} are stored`);
    for (const answer of told) if (answer.status === 400) says(bench, `${key} first set by another`, answer, changed);
    // All of them asked of one side's rows.
    await compare.alone(`${key} first set on the other side`, "typescript", post(bench, key, done[0]), "front", 201);
    await align(bench);
    held.set(key, done[0]!.value);
  }
  await seen(bench, [context]);
  for (const { policyKey: key } of policies) {
    const { native } = await compare.same(`${key} that one has set`, 200, at(one(key), operator));
    expected(bench, `${key} that one has set`, native, () => source(native), "policy");
    const value = native.json<Overview>().current.value;
    compare.note(`${key} that one has set`, isDeepStrictEqual(value, held.get(key)) ? null : "holds another value");
  }
  await gaps(bench);
}

/** Only who manages policies sets one. */
export async function setters(bench: Bench) {
  const [policy] = (await governed()).policies;
  const body = { value: launched(policy!), effectiveFrom: "soon" };
  await everyCaller(bench, "platform-policy.manage", [
    ["POST", `${one(policy!.policyKey)}/revisions`, 400, { body }],
    ["POST", `${one("parity.none")}/revisions`, 404, { body }],
  ]);
}
