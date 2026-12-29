import { everyCaller, type Bench } from "./bench";
import { accounts, refusal, type CallerName } from "./callers";
import { agents, buyerPolicy, offer, offers, policies } from "./marketplace-offers";
import { card, cards, listing, listings, ownWords, product, type Row } from "./marketplace-words";
import { expected } from "./payments-reads";

type Items = Readonly<{ items: readonly Row[]; total: number; count: number }>;

export const submitted = "/account/offers/submitted";
export const submittedOne = (n: number) => `${submitted}/${offer(n)}`;
export const seen = (n: number) => `/account/offers/public/${offer(n)}`;
export const matches = "/account/offers/matches";
export const match = (n: number) => `${matches}/${offer(n)}`;
export const terms = (n: number) => `${match(n)}/terms-preview?listingId=${listing(listings.full)}`;
export const buyerPolicies = "/account/offer-policies";
export const policy = (n: number) => `${buyerPolicies}/${buyerPolicy(n)}`;
export const payment = "/account/offer-payment";

/** Where an offer is sent to, which none of these tells even its buyer. */
const hidden = [ownWords, "shipping", "78701"];

export async function submissions(bench: Bench) {
  const { compare, at } = bench;
  const told = async (name: string, path: string, caller: CallerName, right?: unknown) => {
    const { native } = await compare.same(name, 200, at(path, caller));
    for (const word of hidden) compare.note(name, native.text.includes(word) ? `tells ${word}` : null);
    if (right !== undefined)
      expected(
        bench,
        name,
        native,
        () => {
          const { items, total, count } = native.json<Items>();
          return [items.length, total, count];
        },
        right,
      );
    return native;
  };
  for (const [caller, right] of [
    ["owner", [2, 2, 2]],
    ["owner by bearer", [2, 2, 2]],
    ["viewer", [2, 2, 2]],
    ["stranger", [28, 28, 28]],
    ["recovery", [50, 54, 50]],
  ] as const)
    await told(`the offers of ${caller}`, submitted, caller, right);
  const first = await told("the stranger's offers", submitted, "stranger");
  type Page = Readonly<{ statusCounts: Row; items: readonly Row[] }>;
  const facts = () => {
    const { statusCounts, items } = first.json<Page>();
    return [statusCounts, items[0]!.offer_id, items[0]!.offers_away, items[0]!.selected_options];
  };
  expected(bench, "the stranger's offers", first, facts, [
    { submitted: 25, paused: 1, withdrawn: 1, accepted: 1 },
    offer(offers.whole),
    false,
    [
      { dimensionId: "dim_form", optionId: "opt_raw" },
      { dimensionId: "dim_condition", optionId: "opt_nm" },
      { dimensionId: "dim_other" },
      { dimensionId: "dim_form", optionId: "opt_raw" },
    ],
  ]);
  for (const [query, right] of [
    ["status=paused", [1, 1, 1]],
    ["status=accepted", [1, 1, 1]],
    ["status=submitted&limit=2", [2, 25, 2]],
    ["status=%20paused", [28, 28, 28]],
    ["status=PAUSED", [28, 28, 28]],
    ["status=", [28, 28, 28]],
    ["status=paused&status=accepted", [1, 1, 1]],
    ["limit=2", [2, 28, 2]],
    ["limit=2&offset=27", [1, 28, 1]],
    ["offset=28", [0, 28, 0]],
    ["limit=0", [1, 28, 1]],
    ["limit=-3&offset=-3", [1, 28, 1]],
    ["limit=1000", [28, 28, 28]],
    ["limit=&offset=", [1, 28, 1]],
    ["limit=0x2&offset=1e0", [2, 28, 2]],
    ["%6Cimit=2&limit=1", [2, 28, 2]],
  ] as const)
    await told(`offers by ${query}`, `${submitted}?${query}`, "stranger", right);
  await told("an accepted offer of the owner's", submittedOne(offers.ofOwnerAccepted), "owner");
  const away = await told("an offer of who is away", submittedOne(offers.ofOwner), "owner");
  expected(bench, "an offer of who is away", away, () => away.json<Row>().offers_away, true);
  for (const n of [offers.whole, offers.accepted, offers.withdrawn, offers.odd, offers.withoutCurrency, offers.dear])
    await told(`the offer ${n}`, submittedOne(n), "stranger");
  for (const [n, caller] of [
    [offers.whole, "owner"],
    [offers.ofOwner, "stranger"],
    [offers.unknown, "stranger"],
  ] as const)
    await compare.same(`the offer ${n}, asked by ${caller}`, 404, at(submittedOne(n), caller));

  // Anyone who may read offers reads one that is open.
  for (const caller of ["owner", "viewer", "stranger", "recovery"] as const) {
    const open = await told(`an open offer, to ${caller}`, seen(offers.whole), caller);
    expected(bench, `an open offer, to ${caller}`, open, () => "offers_away" in open.json<Row>(), false);
    await told(`another, to ${caller}`, seen(offers.ofRecovery), caller);
  }
  for (const name of [
    "paused",
    "withdrawn",
    "accepted",
    "withoutCurrency",
    "withoutVersion",
    "ofOwner",
    "ofPlatform",
    "unknown",
  ] as const)
    for (const caller of ["owner", "stranger"] as const)
      await compare.same(`an offer that is not open: ${name}, to ${caller}`, 404, at(seen(offers[name]), caller));
  for (const path of [submitted, "/account/offers/public", matches])
    for (const named of ["lst_1", "OFF_1", "off-1", "%20", "%F0%9F%90%89", "%20off_1%20", "off_"])
      await compare.same(
        `${path} called ${named}`,
        named.includes("off_") ? 404 : 400,
        at(`${path}/${named}`, "owner"),
      );
}

type Match = Readonly<{
  offer_id: string;
  fill_source: string;
  can_fulfill: boolean;
  managed_status: string | null;
}>;
/** How the owner could fill each offer. */
const fillable: Readonly<Partial<Record<keyof typeof offers, readonly [string, boolean, string | null]>>> = {
  graded: ["listing", true, null],
  euro: ["listing", true, null],
  dollar: ["listing", true, null],
  // Fewer are left than are asked for.
  more: ["listing", false, null],
  // The one that suits it best is sold out.
  whole: ["listing", false, null],
  dear: ["listing", false, null],
  odd: ["listing", false, null],
  ofRecovery: ["listing", false, null],
  stocked: ["inventory", false, null],
  nameless: ["inventory", false, null],
  unread: ["listing", false, "unavailable"],
  ofPaused: ["listing", false, "unavailable"],
  outdated: ["listing", false, "refresh_required"],
  unselected: ["listing", false, "unavailable"],
  held: ["listing", false, "held"],
  applied: ["listing", true, null],
  stale: ["listing", false, "refresh_required"],
  heldFromTheStart: ["listing", false, "held"],
  asAllowed: ["listing", true, null],
  boundUnseen: ["listing", false, "unavailable"],
  onlyShown: ["listing", true, null],
  long: ["listing", true, null],
};

export async function matched(bench: Bench) {
  const { compare, at } = bench;
  const list = async (name: string, query: string, caller: CallerName, right: readonly number[]) => {
    const { native } = await compare.same(name, 200, at(`${matches}${query}`, caller));
    for (const word of hidden) compare.note(name, native.text.includes(word) ? `tells ${word}` : null);
    const told = () => {
      const { items, total, count } = native.json<Items>();
      return [items.length, total, count];
    };
    expected(bench, name, native, told, right);
    return native;
  };
  const all = Object.keys(fillable).length;
  const every = await list("what the owner could fill", "", "owner", [all, all, all]);
  for (const [name, right] of Object.entries(fillable) as [keyof typeof offers, readonly unknown[]][]) {
    const told = () => {
      const one = every
        .json<{ items: readonly Match[] }>()
        .items.find(({ offer_id }) => offer_id === offer(offers[name]));
      return one && [one.fill_source, one.can_fulfill, one.managed_status];
    };
    expected(bench, `whether the owner could fill ${name}`, every, told, right);
    await compare.same(`a match: ${name}`, 200, at(match(offers[name]), "owner"));
  }
  await list("what the stranger could fill", "", "stranger", [50, 54, 50]);
  await list("what one who is away could fill", "", "recovery", [4, 4, 4]);
  const able = Object.values(fillable).filter(([, able]) => able).length;
  const mixed = encodeURIComponent(product(cards.mixed));
  const plain = encodeURIComponent(product(cards.plain));
  for (const [query, right] of [
    ["canFulfill=true", [able, able, able]],
    ["canFulfill=TRUE", [all, all, all]],
    ["canFulfill=false", [all, all, all]],
    ["canFulfill=true&limit=2&offset=1", [2, able, 2]],
    [`productIds=${mixed}`, [15, 15, 15]],
    [`productIds=${mixed},%20${plain}%20,,${mixed}`, [16, 16, 16]],
    [`productIds=${mixed}&canFulfill=true&limit=3`, [3, able - 1, 3]],
    ["productIds=%20,", [all, all, all]],
    ["productIds=nothing", [0, 0, 0]],
    [`productIds=${card(cards.mixed)}`, [0, 0, 0]],
    ["limit=0", [1, all, 1]],
    [`limit=2&offset=${all - 1}`, [1, all, 1]],
    [`offset=${all}`, [0, all, 0]],
    ["limit=1000&offset=-1", [all, all, all]],
    ["status=paused", [all, all, all]],
  ] as const)
    await list(`matches by ${query}`, `?${query}`, "owner", right);
  await list("the last matches of the stranger", "?limit=250&offset=49", "stranger", [5, 54, 5]);
  await list("what one who is away could fill now", "?canFulfill=true", "recovery", [0, 0, 0]);
  for (const [name, caller] of [
    ["paused", "owner"],
    ["accepted", "owner"],
    ["withoutCurrency", "owner"],
    ["withoutVersion", "owner"],
    ["declined", "owner"],
    ["ofNothing", "owner"],
    ["ofOwner", "owner"],
    ["ofPlatform", "owner"],
    ["unknown", "owner"],
    // The buyer is away.
    ["ofOwner", "stranger"],
    ["whole", "stranger"],
  ] as const)
    await compare.same(`no match: ${name}, for ${caller}`, 404, at(match(offers[name]), caller));
  await compare.same("a match another declined", 200, at(match(offers.declined), "recovery"));
}

type Policies = Readonly<{ items: readonly Row[]; offerVersions: Row; nextCursor: string | null }>;

export async function permissions(bench: Bench) {
  const { compare, at } = bench;
  const { active, outdated, paused, stopped, draft, shown, long, unlisted } = policies;
  const listed = [active, outdated, paused, stopped, draft, shown, long];
  const by = (...ids: readonly number[]) => ids.map((n) => `offerId=${offer(n)}`).join("&");
  for (const [query, right, versions = {}] of [
    ["", listed],
    ["limit=100&offset=-3", listed],
    ["limit=7", listed],
    ["limit=2", listed.slice(0, 2)],
    [`limit=2&after=${buyerPolicy(paused)}`, [stopped, draft]],
    ["limit=1e0&limit=3", [active]],
    [`after=${buyerPolicy(long)}`, []],
    ["after=0", listed],
    ["after=", listed],
    // What the read model has not seen yet is told by the offer.
    [by(offers.boundUnseen), [unlisted], { [offer(offers.boundUnseen)]: 2 }],
    [
      by(offers.ofPaused, offers.whole, offers.ofPaused),
      [paused, shown],
      { [offer(offers.whole)]: 2, [offer(offers.ofPaused)]: 2 },
    ],
    [
      `${by(offers.boundUnseen, offers.onlyShown)}&limit=2`,
      [outdated, long],
      { [offer(offers.boundUnseen)]: 2, [offer(offers.onlyShown)]: 1 },
    ],
    [by(offers.long), [shown], { [offer(offers.long)]: 501 }],
    // Those of another are told by nothing.
    [by(offers.ofOwner), []],
    [by(offers.unknown), []],
  ] as readonly (readonly [string, readonly number[], Row?])[]) {
    const name = `policies by ${query}`;
    const { native } = await compare.same(name, 200, at(`${buyerPolicies}${query && "?"}${query}`, "stranger"));
    const told = () => {
      const { items, offerVersions, nextCursor } = native.json<Policies>();
      const sorted = Object.fromEntries(
        Object.entries(offerVersions).sort(([left], [right]) => (left < right ? -1 : 1)),
      );
      return [items.map(({ policyId }) => policyId), sorted, nextCursor];
    };
    const limit = Number(new URLSearchParams(query).get("limit") ?? 100);
    const last = right.length === limit ? buyerPolicy(right.at(-1)!) : null;
    expected(bench, name, native, told, [right.map(buyerPolicy), versions, last]);
  }
  await compare.same("the owner's policies", 200, at(buyerPolicies, "owner"));
  await compare.same("the owner's policies, to a viewer", 200, at(buyerPolicies, "viewer"));
  await compare.same("no policies", 200, at(buyerPolicies, "platform admin"));
  // One that nobody made is not the caller's either, and hides no other.
  const one = await compare.same("policies with one nobody made", 200, at(buyerPolicies, "recovery"));
  expected(bench, "policies with one nobody made", one.native, () => one.native.json<Policies>().items, []);
  const last = await compare.same("a page of one nobody made", 200, at(`${buyerPolicies}?limit=1`, "recovery"));
  const next = () => last.native.json<Policies>().nextCursor;
  expected(bench, "a page of one nobody made", last.native, next, buyerPolicy(policies.pageAlone));
  const versions = { [offer(offers.whole)]: 2, [offer(offers.long)]: 501 };
  for (const n of [...listed, unlisted]) {
    const { native } = await compare.same(`the policy ${n}`, 200, at(policy(n), "stranger"));
    if (n === shown)
      expected(bench, "the offers of a policy", native, () => native.json<Policies>().offerVersions, versions);
  }
  for (const [n, caller] of [
    [active, "owner"],
    [policies.ofOwner, "stranger"],
    [policies.pageAlone, "recovery"],
    [policies.unknown, "stranger"],
  ] as const)
    await compare.same(`the policy ${n}, asked by ${caller}`, 404, at(policy(n), caller));
  for (const named of ["%20", "a%20b", "bop.1", "%F0%9F%90%89", "a".repeat(129)])
    await compare.same(`a policy called ${named.slice(0, 20)}`, 400, at(`${buyerPolicies}/${named}`, "stranger"));
  for (const [query, status] of [
    ["limit=0", 409],
    ["limit=101", 409],
    ["limit=1e300", 409],
    ["limit=", 409],
    ["limit=0&after=a%20b", 409],
    ["limit=1.5", 400],
    ["limit=ten&after=a%20b", 400],
    ["offset=0.5", 400],
    ["offset=9007199254740992", 400],
    ["after=a%20b", 400],
    [`after=${"a".repeat(129)}`, 400],
    ["offerId=", 400],
    [`${by(offers.whole)}&offerId=a%2Fb`, 400],
    [by(...Array.from({ length: 101 }, () => offers.whole)), 409],
  ] as const)
    await compare.same(`policies by ${query.slice(0, 60)}`, status, at(`${buyerPolicies}?${query}`, "stranger"));
  await compare.same(
    "policies by a hundred offers",
    200,
    at(`${buyerPolicies}?${by(...Array.from({ length: 100 }, (_, n) => n + 1))}`, "stranger"),
  );
}

type Payment = Readonly<{
  state: string;
  source: Row | null;
  eligibleInstruments: readonly Row[];
  policyActivation: Readonly<{ version: string | null }>;
}>;
export async function payments(bench: Bench) {
  const { compare, at } = bench;
  for (const [caller, right] of [
    ["stranger", ["active", "pm_1", ["pm_1", "pm_2", "pm_6"]]],
    ["owner", ["none", undefined, ["pm_8"]]],
    ["viewer", ["none", undefined, ["pm_8"]]],
    ["recovery", ["held", null, []]],
    ["platform admin", ["revoked", undefined, []]],
  ] as const) {
    const name = `what ${caller} pays with`;
    const { native } = await compare.same(name, 200, at(payment, caller));
    const told = () => {
      const { state, source, eligibleInstruments, policyActivation } = native.json<Payment>();
      return [
        state,
        source?.instrumentId,
        eligibleInstruments.map((one) => one.instrumentId),
        policyActivation.version,
      ];
    };
    expected(bench, name, native, told, [...right, "offer-automatic-charge-v1"]);
  }
}

export async function callers(bench: Bench) {
  const { compare, fixture, at } = bench;
  await everyCaller(bench, "offers.view", [
    ["GET", submitted, 200],
    ["GET", submittedOne(offers.unknown), 404],
    ["GET", seen(offers.unknown), 404],
    ["GET", buyerPolicies + "?limit=0", 409],
    ["GET", policy(policies.unknown), 404],
    ["GET", payment, 200],
  ]);
  // A match tells of the seller's listings too, so it takes two permissions.
  for (const [name, caller] of Object.entries(fixture.callers))
    for (const [path, status] of [
      [matches, 200],
      [match(offers.unknown), 404],
    ] as const)
      for (const method of ["GET", "HEAD"]) {
        const refused = refusal(caller, "offers.view") ?? refusal(caller, "listings.view");
        await compare.same(`${method} ${path} by ${name}`, refused ?? status, at(path, name as CallerName, { method }));
      }
  const none = offers.unknown;
  for (const [name, offered, matching] of [
    ["offers", true, false],
    ["listings", false, false],
    ["both", true, true],
  ] as const) {
    const headers = { authorization: `Bearer ${agents[name].secret}` };
    for (const [path, status, may] of [
      [submitted, 200, offered],
      [submittedOne(offers.ofOwner), 200, offered],
      [seen(offers.whole), 200, offered],
      [seen(none), 404, offered],
      [matches, 200, matching],
      [match(offers.graded), 200, matching],
      [match(none), 404, matching],
      [buyerPolicies, 200, offered],
      [policy(policies.ofOwner), 200, offered],
      [payment, 200, offered],
    ] as const)
      await compare.same(`${path} by an agent of ${name}`, may ? status : 403, at(path, "nobody", { headers }));
  }
}

/** What must never be in a log, besides what each caller sent. */
export const unspoken = [accounts.stranger, offer(offers.whole), buyerPolicy(policies.active), "pm_1"];
