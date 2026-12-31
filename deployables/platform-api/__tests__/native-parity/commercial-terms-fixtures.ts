import type { Fixture } from "./bench";
import { accounts, id, insert, seedCallers } from "./callers";
import type { ContextUrls } from "./databases";
import { noteEvents } from "./freshness";
import { composeTypeScriptApi } from "./hosts";
import { ago, day, hour } from "./times";

type Row = Readonly<Record<string, unknown>>;

/** How many events each context has that Commercial Terms follows, without the last one of its own. */
export const noted = { identity: 3, "commercial-terms": 2 } as const;

/** What an operator wrote, which no log may hold. */
export const ownWords = "Übereinkunft 🐉 'agreed' \\ \"quietly\"";
export const large = 2_147_483_647;

export const keys = {
  checkout: "commercial-terms.checkout-processing-fee",
  authenticity: "commercial-terms.authenticity-fee",
  published: "commercial-terms.marketplace-sales-fee-schedule",
} as const;

export const document = (documentId: string, policyKey: string, value: unknown, change: Row = {}): Row => ({
  document_id: documentId,
  policy_key: policyKey,
  context_name: "commercial-terms",
  schema_summary: "{ label }",
  status: "active",
  value,
  effective_from: ago(10 * day),
  effective_until: null,
  created_at: ago(20 * day),
  updated_at: ago(5 * day),
  stream_version: 1,
  ...change,
});

const terms = (label: string | null, more: Row = {}): Row => ({
  ...(label === null ? {} : { label }),
  marketplaceSalesFeePercentageBps: 850,
  marketplaceSalesFeeFixedAmount: "0.10",
  shippingAllowancePercentageBps: 500,
  ...more,
});
const schedule = (documentId: string, accountType: string, change: Row = {}, more: Row = {}) =>
  document(
    documentId,
    `commercial-terms.schedule.${accountType}`,
    terms(`Schedule ${documentId}`, { accountType, ...more }),
    change,
  );
/** Schedules, by what is special about each. */
export const schedules = {
  held: id("cts", 1),
  next: id("cts", 2),
  ended: id("cts", 3),
  stopped: id("cts", 4),
  earlier: id("cts", 5),
  odd: id("cts", 6),
  untyped: id("cts", 7),
  bare: id("cts", 8),
  /** Of one time, and told apart by the order of their ids alone. */
  alike: ["cts_b", "cts_B", "cts_a", "cts_ä"],
} as const;
const scheduleRows: readonly Row[] = [
  schedule(schedules.held, "business", { effective_until: ago(-10 * day) }, { label: ownWords, extra: [1.5] }),
  schedule(schedules.next, "business", { effective_from: ago(-day) }),
  schedule(schedules.ended, "business", { effective_from: ago(9 * day), effective_until: ago(hour) }),
  schedule(schedules.stopped, "business", { status: "inactive", effective_from: ago(day) }),
  // Begun with the one that holds, and revised before it.
  schedule(schedules.earlier, "business", { updated_at: ago(6 * day) }),
  ...schedules.alike.map((one) => schedule(one, "personal")),
  schedule(schedules.odd, "guild", {}, { marketplaceSalesFeePercentageBps: large }),
  document(schedules.untyped, "commercial-terms.schedule.none", terms(null, { accountType: null })),
  document(schedules.bare, "commercial-terms.schedule.none", {}, { updated_at: ago(4 * day) }),
  schedule(id("cts", 9), "enterprise", { effective_from: ago(-day), effective_until: ago(-2 * day) }),
];

const agreement = (n: number, accountId: string | undefined, change: Row = {}, more: Row = {}) =>
  document(
    id("cag", n),
    `commercial-terms.agreement.${String(accountId).toLowerCase().replaceAll("_", "-")}`,
    terms(`Agreement ${n}`, { ...(accountId === undefined ? {} : { accountId }), ...more }),
    change,
  );
/** Agreements, by what is special about each. */
export const agreements = {
  running: 1,
  ending: 2,
  next: 3,
  ofOwner: 4,
  ofUnknown: 5,
  ofNobody: 6,
  stopped: 7,
  ofFollower: 8,
} as const;
const agreementRows: readonly Row[] = [
  agreement(agreements.running, accounts.platform),
  // Revised at the same time as the one before.
  agreement(agreements.ending, accounts.platform, { effective_until: ago(-day) }, { label: ownWords }),
  agreement(agreements.next, accounts.platform, { effective_from: ago(-day), updated_at: ago(day) }),
  agreement(agreements.ofOwner, accounts.owner, { updated_at: ago(hour) }),
  agreement(agreements.ofUnknown, id("acc", 77)),
  agreement(agreements.ofNobody, undefined),
  agreement(agreements.stopped, accounts.owner, { status: "inactive" }),
  agreement(agreements.ofFollower, accounts.stranger, {}, { shippingAllowancePercentageBps: null }),
];

/** Fee policies, by what is special about each. */
export const policies = {
  checkout: id("pol", 1),
  checkoutBefore: id("pol", 2),
  checkoutNext: id("pol", 3),
  checkoutStopped: id("pol", 4),
  authenticity: id("pol", 5),
  published: id("pol", 6),
} as const;
export const checkoutValue = {
  methodAdjustments: [{ fixedAmountDelta: "-0.1", percentageBpsDelta: -10, paymentMethodCategory: "platform-credit" }],
  enabledJurisdictions: [" us", "de"],
  base: { fixedAmount: 0.3, percentageBps: "250" },
  extra: true,
};
export const authenticityValue = {
  optInThresholdAmount: "75",
  bands: [
    { minOrderValueAmount: "0", category: "any", flatAmount: "5", percentageBps: 100, capAmount: "20" },
    { minOrderValueAmount: "0", category: "raw", flatAmount: "5", percentageBps: 100, capAmount: "20" },
    { minOrderValueAmount: 500, category: "any", flatAmount: 7.5, percentageBps: "50", capAmount: "40.5" },
  ],
};
export const publishedValue = {
  label: ` ${ownWords} `,
  marketplaceSalesFeePercentageBps: 450,
  marketplaceSalesFeeFixedAmount: "0.05",
  marketplaceSalesFeeCapAmount: "30",
};
const policyRows: readonly Row[] = [
  document(policies.checkout, keys.checkout, checkoutValue, { effective_until: ago(-day) }),
  document(policies.checkoutBefore, keys.checkout, { base: null }, { effective_from: ago(11 * day) }),
  document(policies.checkoutNext, keys.checkout, checkoutValue, { effective_from: ago(-day) }),
  document(policies.checkoutStopped, keys.checkout, [], { effective_from: ago(day), status: "inactive" }),
  document(policies.authenticity, keys.authenticity, authenticityValue),
  document(policies.published, keys.published, publishedValue),
];

export const accountRows: readonly Row[] = [
  [accounts.owner, "Zoë's Cards", "personal", "active"],
  [accounts.stranger, "ångström", "business", "active"],
  [accounts.platform, "Zoe's Cards", "enterprise", "active"],
  [accounts.recovery, "Zoe's Cards", "personal", "active"],
  [accounts.suspended, "Aardvark", "personal", "suspended"],
  [id("acc", 6), "", "guild", "active"],
].map(([accountId, name, accountType, status]) => ({
  account_id: accountId,
  name: `${name} (legal)`,
  display_name: name,
  account_type: accountType,
  status,
  updated_at: ago(day),
}));

/** A revision. The numbers below 80 are left to those the projection writes. */
const revision = (n: number | string, documentId: string, policyKey: string, change: Row = {}): Row => ({
  history_id: n,
  event_id: `evt_${n}`,
  document_id: documentId,
  policy_key: policyKey,
  event_type: "platform-policy.document.revised",
  actor_user_id: id("usr", 9),
  status: "active",
  value: { label: ownWords, n: 1.5, more: [null, { b: 1, a: 2 }] },
  effective_from: ago(10 * day),
  effective_until: null,
  recorded_at: ago(5 * day),
  ...change,
});
const ofSchedule = "commercial-terms.schedule.business";
const ofAgreement = "commercial-terms.agreement.any";
const revisionRows: readonly Row[] = [
  revision(81, schedules.held, ofSchedule, { recorded_at: ago(8 * day) }),
  // Two of one time are told by their numbers, not by the text of those.
  revision(90, schedules.held, ofSchedule),
  revision(100, schedules.held, ofSchedule, { effective_until: ago(day) }),
  revision(111, id("cag", agreements.ending), ofAgreement),
  revision(112, id("cag", agreements.ending), ofAgreement, { recorded_at: ago(hour), value: [] }),
  revision(113, policies.checkout, keys.checkout, { value: checkoutValue }),
  revision("9007199254740993", policies.checkout, keys.checkout, { value: '"a text"' }),
  revision(114, policies.authenticity, keys.authenticity, { status: "inactive" }),
  revision(115, policies.checkoutBefore, keys.checkout),
];

export async function seedCommercialTerms(urls: ContextUrls): Promise<Fixture> {
  const { pools, close } = composeTypeScriptApi(urls);
  try {
    const { callers, tokens } = await seedCallers(pools.auth!, pools.identity!);
    const db = pools["commercial-terms"]!;
    for (const [table, rows] of [
      ["platform_policy_documents", [...scheduleRows, ...agreementRows, ...policyRows]],
      ["platform_policy_document_history", revisionRows],
      ["commercial_terms_account_pages", accountRows],
    ] as const)
      for (const row of rows) await insert(db, table, row);
    for (const [source, count] of Object.entries(noted) as [keyof typeof noted, number][])
      await noteEvents(pools[source]!, source, source === "identity" ? count : count + 1);
    return { callers, secrets: [...tokens, ownWords] };
  } finally {
    await close();
  }
}
