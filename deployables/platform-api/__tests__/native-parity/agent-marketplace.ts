import { sameKept, throwAway } from "./agent-call-logs";
import { call, expected, read, same, wrong } from "./agent-calls";
import { during, minted, throughMemberships } from "./agent-operators";
import {
  content,
  counts,
  internal,
  invalid,
  is,
  misfitting,
  nobody,
  pagesOf,
  said,
  statusOf,
  unavailable,
  type Row,
} from "./agent-reads";
import type { Bench } from "./bench";
import { accounts, id, type CallerName } from "./callers";
import type { Ask } from "./compare";
import { sides } from "./databases";
import { everywhere } from "./marketplace-offer-changes";
import { offer, offers } from "./marketplace-offers";
import { review, reviews } from "./marketplace-reviews";
import { card, cards, listing, listings, ownWords, product } from "./marketplace-words";

const listListings = "marketplace.list-listings";
const getInsights = "marketplace.get-seller-insights";
const listOffers = "marketplace.list-offers";
const getReputation = "marketplace.get-reputation-summary";
const listReviews = "marketplace.list-reviews";
const getUnlisted = "marketplace.get-unlisted-stock-review";
const getPolicy = "marketplace.get-listing-evidence-policy-overview";
const getSelectors = "marketplace.get-listing-evidence-policy-selectors";
const listingAt = (accountId: string, listingId: string) =>
  `chase-sets://marketplace/${accountId}/listings/${listingId}`;
const offerAt = (accountId: string, offerId: string) => `chase-sets://marketplace/${accountId}/offers/${offerId}`;
const reputationAt = (accountId: string, subjectId: string) =>
  `chase-sets://marketplace/${accountId}/reputation/summaries/${subjectId}`;
const reviewAt = (accountId: string, reviewId: string) => `chase-sets://marketplace/${accountId}/reviews/${reviewId}`;

const { owner, stranger, recovery, platform } = accounts;
const another = "MCP tool accountId must match the authenticated actor account.";

export async function everybody(bench: Bench) {
  const { fixture, compare } = bench;
  const selling = ["listings.view", "listings:read"] as const;
  const offering = ["offers.view", "offers:read"] as const;
  const standing = ["reputation.view", "account:read"] as const;
  for (const [name, { headers, may }] of Object.entries(fixture.callers)) {
    for (const accountId of [owner, stranger]) {
      const tool = (named: string, more: Row = {}) => call(named, { accountId, ...more }, headers);
      for (const [what, [permission, scope], ask] of [
        ["the listings", selling, tool(listListings)],
        ["how the seller stands", selling, tool(getInsights)],
        ["a listing", selling, read(listingAt(accountId, listing(listings.full)), headers)],
        ["the unlisted stock", selling, tool(getUnlisted)],
        ["the offers", offering, tool(listOffers)],
        ["what could be filled", offering, tool(listOffers, { side: "matched" })],
        ["an offer", offering, read(offerAt(accountId, offer(offers.whole)), headers)],
        ["the reputation", standing, tool(getReputation)],
        ["the reputation, by its address", standing, read(reputationAt(accountId, recovery), headers)],
        ["the reviews", standing, tool(listReviews)],
        ["a review", standing, read(reviewAt(accountId, review(reviews.replied)), headers)],
      ] as const) {
        const its = `${what} of ${accountId} for ${name}`;
        const status = statusOf(bench, name, permission, scope);
        const answers = await same(compare, its, status, ask);
        if (may === null) expected(bench, its, answers, nobody);
        else if (name === "owner") {
          const words =
            what.startsWith("a") || what.endsWith("address") ? another.replace("tool", "resource") : another;
          expected(bench, its, answers, accountId === owner ? null : words);
        }
      }
    }
    for (const tool of [getPolicy, getSelectors]) {
      const its = `${tool} for ${name}`;
      const answers = await same(compare, its, may === null ? 401 : 200, call(tool, {}, headers));
      expected(bench, its, answers, may === null ? nobody : unavailable);
    }
  }
  await sameKept(bench, "what was kept of every caller", 480);
}

const its = { accountId: owner };

export async function misfits(bench: Bench) {
  const { headers } = bench.fixture.callers.owner;
  const tools = [listListings, getInsights, listOffers, getReputation, listReviews, getUnlisted];
  await misfitting(bench, Object.fromEntries(tools.map((tool) => [tool, its])), headers);
  for (const accountId of ["", " ", ` ${owner} `, id("usr", 1), owner.toLowerCase(), "nothing"])
    for (const tool of tools) {
      const what = `${tool} of ${JSON.stringify(accountId)}`;
      await said(bench, what, call(tool, { accountId }, headers), another);
    }
  await sameKept(bench, "what was kept of accounts that do not fit", 36);
}

/** Asks as somebody, and is told how many there are. */
async function page(bench: Bench, tool: string, given: Row, caller: CallerName, right: string | readonly number[]) {
  const { headers } = bench.fixture.callers[caller];
  const what = `${tool} for ${caller} given ${JSON.stringify(given)}`;
  const ask = call(tool, { accountId: ownOf[caller], ...given }, headers);
  const answers = await said(bench, what, ask, typeof right === "string" ? right : null);
  if (typeof right !== "string") is(bench, what, counts(content(answers)), right);
  return content(answers);
}
const ownOf: Readonly<Partial<Record<CallerName, string>>> = { owner, stranger, recovery, viewer: owner };

export async function listed(bench: Bench) {
  await page(bench, listListings, {}, "owner", [13, 13, 13]);
  await page(bench, listListings, {}, "stranger", [50, 54, 50]);
  await page(bench, listListings, {}, "recovery", [2, 2, 2]);
  await page(bench, listListings, { status: "all" }, "owner", [13, 13, 13]);
  let known = 0;
  for (const status of ["draft", "active", "paused", "withdrawn"]) {
    const what = `the listings that are ${status}`;
    const { headers } = bench.fixture.callers.owner;
    const told = content(await said(bench, what, call(listListings, { ...its, status, limit: 1 }, headers), null));
    const total = Number(told?.total);
    bench.compare.note(what, total > 0 ? null : `are ${total}`);
    is(bench, `${what}, one at a time`, told?.count, 1);
    known += total;
  }
  is(bench, "the listings of every status", known, 13);
  for (const status of ["sold", "Draft", " draft", "", null, 1]) {
    const { headers } = bench.fixture.callers.owner;
    const what = `the listings that are ${JSON.stringify(status)}`;
    const words = wrong(await same(bench.compare, what, 200, call(listListings, { ...its, status }, headers)));
    bench.compare.note(what, words?.startsWith(invalid) ? null : `says ${words}`);
  }
  for (const [given, right] of pagesOf(54, 250)) await page(bench, listListings, given, "stranger", right);

  const { headers } = bench.fixture.callers.owner;
  const missing = "Listing not found.";
  for (const [name, listingId, words] of [
    ...Object.entries(listings)
      .filter(([name]) => !["ofStranger", "ofAway", "ofUnnamed", "usedUp", "eventsAlone"].includes(name))
      .map(([name, n]) => [name, listing(n), null] as const),
    ["another's", listing(listings.ofStranger), missing],
    ["without a page", listing(listings.eventsAlone), missing],
    ["none", listing(999), missing],
    ["beside spaces", `%20${listing(listings.full)}`, missing],
    ["blank", "%20", missing],
    ["odd", "%F0%9F%90%89", missing],
    ["of a letter no text has", "%00", internal],
  ] as const) {
    const what = `a listing: ${name}`;
    const answers = await said(bench, what, read(listingAt(owner, listingId), headers), words);
    const told = content(answers) ?? {};
    is(bench, what, ["publication_scope" in told, "evidence_readiness" in told], [false, false]);
  }
  for (const uri of [listingAt(owner, ""), listingAt("", listing(1))])
    await same(bench.compare, `the address ${uri}`, 200, read(uri, headers));
  const more = read(`${listingAt(owner, listing(1))}/more`, headers);
  await same(bench.compare, "an address below a listing", 200, more, { relayed: true });
  await sameKept(bench, "what was kept of listings", 30);
}

export async function insights(bench: Bench) {
  type Told = Readonly<Record<"listings" | "feeLockReport" | "supply", unknown>>;
  const { headers } = bench.fixture.callers.owner;
  const stock = async (given: Row, listed: readonly number[] | string, items?: number) => {
    const what = `how the owner stands given ${JSON.stringify(given)}`;
    const words = typeof listed === "string" ? listed : null;
    const answers = await said(bench, what, call(getInsights, { ...its, ...given }, headers), words);
    const told = content(answers) as Told | undefined;
    if (told === undefined || words !== null) return;
    is(bench, what, [counts(told.listings), counts(told.feeLockReport)], [listed, listed]);
    if (items !== undefined) is(bench, what, counts(told.supply)[1], items);
  };
  await stock({}, [13, 13, 13]);
  for (const [given, right] of pagesOf(13, 250)) await stock(given, right);
  await stock({ catalogItemId: "" }, [13, 13, 13]);
  await stock({ catalogItemId: ` ${card(cards.whole)} ` }, [13, 13, 13]);
  await stock({ catalogItemId: card(cards.unknown) }, [13, 13, 13], 2);
  await stock({ catalogItemId: "cat_" }, [13, 13, 13], 0);
  await stock({ catalogItemId: "nothing" }, "catalogItemId must start with cat_.");
  await stock({ catalogItemId: "nothing", offset: -1 }, "offset must be a non-negative integer.");
  await stock({ catalogItemId: "cat_a\u0000b" }, internal);
  for (const caller of ["stranger", "recovery"] as const) {
    const ask = call(getInsights, { accountId: ownOf[caller] }, bench.fixture.callers[caller].headers);
    await said(bench, `how ${caller} stands`, ask, null);
  }
  await sameKept(bench, "what was kept of how sellers stand", 18);
}

export async function offered(bench: Bench) {
  const { headers } = bench.fixture.callers.owner;
  for (const side of [undefined, "submitted"]) {
    const given = side === undefined ? {} : { side };
    await page(bench, listOffers, given, "owner", [2, 2, 2]);
    await page(bench, listOffers, given, "viewer", [2, 2, 2]);
    await page(bench, listOffers, given, "recovery", [50, 54, 50]);
  }
  // Only what could be filled is narrowed.
  const every = [28, 28, 28];
  await page(bench, listOffers, { status: "submitted", canFulfill: true, productIds: "x" }, "stranger", every);
  for (const [given, right] of pagesOf(54, 250)) await page(bench, listOffers, given, "recovery", right);

  const side = "matched";
  const all = await page(bench, listOffers, { side }, "owner", [22, 22, 22]);
  await page(bench, listOffers, { side }, "stranger", [50, 54, 50]);
  await page(bench, listOffers, { side }, "recovery", [4, 4, 4]);
  await page(
    bench,
    listOffers,
    { side, status: "submitted", canFulfill: false, productIds: "" },
    "owner",
    [22, 22, 22],
  );
  const able =
    (all?.items as readonly Row[] | undefined)?.filter(({ can_fulfill }) => can_fulfill === true).length ?? 0;
  await page(bench, listOffers, { side, canFulfill: true }, "owner", [able, able, able]);
  for (const productIds of [product(cards.mixed), ` ${product(cards.mixed)} ,, ${product(cards.plain)}`, "nothing"]) {
    const ask = call(listOffers, { ...its, side, productIds, canFulfill: true }, headers);
    await said(bench, `what could be filled of ${productIds}`, ask, null);
  }
  for (const [given, right] of pagesOf(54, 250)) await page(bench, listOffers, { side, ...given }, "stranger", right);

  const missing = "Offer not found.";
  for (const [caller, n, words] of [
    ...Object.values(offers).map((n) => ["stranger", n, undefined] as const),
    ...Object.values(offers).map((n) => ["owner", n, undefined] as const),
    ["owner", offers.ofOwner, null],
    ["owner", offers.whole, null],
    ["owner", offers.unknown, missing],
    ["recovery", offers.ofOwner, missing],
  ] as const) {
    const what = `the offer ${n} for ${caller}`;
    const ask = read(offerAt(ownOf[caller]!, offer(n)), bench.fixture.callers[caller].headers);
    const answers = await same(bench.compare, what, 200, ask);
    if (words !== undefined) expected(bench, what, answers, words);
    is(bench, what, "offers_away" in (content(answers) ?? {}), false);
    for (const word of [ownWords, "78701"])
      bench.compare.note(what, answers.native.text.includes(word) ? `tells ${word}` : null);
  }
  for (const offerId of ["nothing", "%20", `%20${offer(offers.ofOwner)}`, "off_"])
    await said(bench, `the offer ${offerId}`, read(offerAt(owner, offerId), headers), missing);
  await said(bench, "an offer of a letter no text has", read(offerAt(owner, "%00"), headers), internal);
  await same(bench.compare, "an offer without a name", 200, read(offerAt(owner, ""), headers));
  await sameKept(bench, "what was kept of offers", 100);
}

export async function reviewed(bench: Bench) {
  const { headers } = bench.fixture.callers.owner;
  const named = "UPDATE marketplace_review_account_sources SET slug = $1 WHERE account_id = $2";
  await everywhere(bench, named, ["the-stranger", stranger]);
  for (const [given, caller, right] of [
    [{}, "owner", [15, 15, 15]],
    [{ side: "received" }, "viewer", [15, 15, 15]],
    [{ side: "written" }, "owner", [4, 4, 4]],
    [{ side: "written" }, "stranger", [50, 67, 50]],
    [{ side: "public" }, "owner", [8, 8, 8]],
    [{ side: "public", subjectAccountId: stranger }, "owner", [4, 4, 4]],
    [{ side: "public", subjectAccountId: ` ${recovery} ` }, "owner", [50, 53, 50]],
    [{ side: "public", subjectAccountId: platform }, "owner", [0, 0, 0]],
    [{ side: "public", subjectAccountSlug: " the-stranger " }, "owner", [4, 4, 4]],
    [{ side: "public", subjectAccountId: recovery, subjectAccountSlug: "nobody" }, "owner", [50, 53, 50]],
    [{ side: "public", subjectAccountId: " ", subjectAccountSlug: "the-stranger" }, "owner", [4, 4, 4]],
    [{ side: "public", subjectAccountSlug: "No One" }, "owner", 'No account found for subjectAccountSlug "No One".'],
    [{ side: "public", subjectAccountId: "nothing" }, "owner", "subjectAccountId must start with acc_."],
    // Nobody else is looked for on the other sides.
    [{ side: "written", subjectAccountId: "nothing", subjectAccountSlug: "nobody" }, "owner", [4, 4, 4]],
  ] as const)
    await page(bench, listReviews, given, caller, right);
  for (const [given, right] of pagesOf(53, 250)) {
    await page(bench, listReviews, given, "recovery", right);
    await page(bench, listReviews, { side: "public", subjectAccountId: recovery, ...given }, "owner", right);
  }
  const own = await page(bench, listReviews, { side: "public" }, "owner", [8, 8, 8]);
  is(
    bench,
    "one's own as anybody reads them",
    "order_id" in ((own?.items as readonly Row[] | undefined)?.[0] ?? {}),
    false,
  );

  for (const [given, subject] of [
    [{}, owner],
    [{ subjectAccountId: stranger }, stranger],
    [{ subjectAccountId: platform }, platform],
    [{ subjectAccountId: "acc_" }, "acc_"],
    [{ subjectAccountSlug: "the-stranger" }, stranger],
    [{ subjectAccountSlug: "nobody" }, null],
    [{ subjectAccountSlug: 'a "b"' }, null],
    [{ subjectAccountId: "nothing" }, null],
    [{ subjectAccountSlug: "a\u0000b" }, null],
  ] as const) {
    const what = `a reputation given ${JSON.stringify(given)}`;
    const answers = await same(bench.compare, what, 200, call(getReputation, { ...its, ...given }, headers));
    is(bench, what, content(answers)?.subjectAccountId ?? null, subject);
  }
  for (const subject of [owner, stranger, recovery, platform, "nobody", "%20", "%F0%9F%90%89"])
    await said(bench, `the reputation of ${subject}`, read(reputationAt(owner, subject), headers), null);
  await same(bench.compare, "the reputation of no name", 200, read(reputationAt(owner, ""), headers));
  const missing = "Review not found.";
  for (const [name, n] of Object.entries(reviews))
    for (const caller of ["owner", "stranger"] as const) {
      const asker = bench.fixture.callers[caller].headers;
      const ask = read(reviewAt(ownOf[caller]!, review(n)), asker);
      const answers = await same(bench.compare, `a review: ${name}, to ${caller}`, 200, ask);
      if (name === "unknown") expected(bench, `a review: ${name}, to ${caller}`, answers, missing);
      if (name === "replied") expected(bench, `a review: ${name}, to ${caller}`, answers, null);
    }
  for (const reviewId of ["nothing", "%20"])
    await said(bench, `the review ${reviewId}`, read(reviewAt(owner, reviewId), headers), missing);
  await same(bench.compare, "a review without a name", 200, read(reviewAt(owner, ""), headers));
  await sameKept(bench, "what was kept of reviews", 70);
}

export async function notListed(bench: Bench) {
  const { headers } = bench.fixture.callers.owner;
  const asked = async (given: Row, view: string | null, items?: number) => {
    const what = `the unlisted stock given ${JSON.stringify(given)}`;
    const answers = await same(bench.compare, what, 200, call(getUnlisted, { ...its, ...given }, headers));
    const told = content(answers) ?? {};
    is(bench, what, [told.view ?? null, (told.items as readonly Row[] | undefined)?.length], [view, items]);
  };
  await asked({}, "ready", 3);
  for (const [view, items] of [
    ["ready", 3],
    ["needs-price", 2],
    ["left-out", 1],
    ["cannot-list", 1],
    ["listed", 1],
    ["not-listed", 1],
  ] as const)
    await asked({ view }, view, items);
  await asked({ limit: 2, offset: 2 }, "ready", 1);
  await asked({ limit: 200 }, "ready", 3);
  await asked({ offset: Number.MAX_SAFE_INTEGER }, "ready", 0);
  for (const given of [
    { limit: 0 },
    { limit: 201 },
    { limit: 201, offset: -1 },
    { limit: -1e300, offset: 1e300 },
    { limit: 1e300, offset: -1e300 },
    { offset: 9_007_199_254_740_992 },
  ])
    await asked(given, null);
  for (const caller of ["stranger", "recovery"] as const) {
    const ask = call(getUnlisted, { accountId: ownOf[caller] }, bench.fixture.callers[caller].headers);
    await said(bench, `the unlisted stock of ${caller}`, ask, null);
  }
  await sameKept(bench, "what was kept of unlisted stock", 18);
}

/** Whoever operates the platform reads what a listing must show. */
export async function operating(bench: Bench) {
  await throughMemberships(bench, async (when, callers, operates) => {
    for (const [name, headers] of Object.entries(callers))
      for (const tool of [getPolicy, getSelectors]) {
        const what = `${tool} for the ${name} ${when}`;
        const words = operates && name !== "agent without operations" ? null : unavailable;
        await said(bench, what, call(tool, {}, headers), words);
      }
    if (when === during)
      for (const tool of [getPolicy, getSelectors])
        for (const given of [undefined, null, [], { more: 1 }]) {
          const what = `${tool} given ${JSON.stringify(given)}`;
          await same(bench.compare, what, 200, call(tool, given, callers["platform admin"]));
        }
    if (when === during)
      for (const search of ["card", " CARD ", "", "nobody's", 7]) {
        const what = `${getSelectors} searched for ${JSON.stringify(search)}`;
        await same(bench.compare, what, 200, call(getSelectors, { search }, callers["platform admin"]));
      }
    await sameKept(bench, `what was kept of operators ${when}`);
  });
}

/** What the host needs, and what is left to the TypeScript API. */
export async function settings(bench: Bench) {
  const { compare, fixture, restart } = bench;
  const { headers } = fixture.callers.owner;
  const relay = { relayed: true };
  for (const [name, ask] of [
    ["what a seller has to look at", call("marketplace.get-seller-attention-queue", its, headers)],
    ["a tool of another context", call("pricing.recommend-price", { ...its, catalogItemId: card(1) }, headers)],
  ] as const)
    await same(compare, name, 200, ask, relay);
  const asks: Readonly<Record<string, Ask>> = {
    listings: call(listListings, its, headers),
    insights: call(getInsights, its, headers),
    "a listing": read(listingAt(owner, listing(listings.full)), headers),
    offers: call(listOffers, its, headers),
  };
  for (const [name, setting, left] of [
    ["without Marketplace", { PLATFORM_API_NATIVE_CONTEXTS: "agent-tools" }, Object.keys(asks)],
    [
      "with the list of listings left",
      { PLATFORM_API_NATIVE_EXCEPT: "GET /api/marketplace/account/listings" },
      ["listings", "insights"],
    ],
    [
      "with what could be filled left",
      { PLATFORM_API_NATIVE_EXCEPT: "GET /api/marketplace/account/offers/matches" },
      ["offers"],
    ],
    [
      "with time away left",
      { PLATFORM_API_NATIVE_EXCEPT: "GET /api/marketplace/account/listing-availability" },
      ["insights"],
    ],
    ["with every change left", { PLATFORM_API_NATIVE_EXCEPT: "marketplace:writes" }, []],
    ["without photos", { MARKETPLACE_LISTING_PHOTO_PUBLIC_BASE_URL: "" }, null],
  ] as const) {
    await restart(setting);
    for (const [what, ask] of Object.entries(asks)) {
      // One without that setting says less than the TypeScript API that has it.
      if (left === null) expected(bench, `${what} ${name}`, await alone(bench, `${what} ${name}`, ask), null);
      else await same(compare, `${what} ${name}`, 200, ask, (left as readonly string[]).includes(what) ? relay : {});
    }
    if (left === null) await throwAway(bench);
    else await sameKept(bench, `what was kept ${name}`, 4);
  }
  await restart();
}

const alone = async ({ compare }: Bench, name: string, ask: Ask) => {
  const native = await compare.alone(name, "native", ask, "front", 200);
  return { native, typescript: native };
};

/** Where something cannot be read, the caller is told no more than that. */
export async function failures(bench: Bench) {
  const { databases, fixture } = bench;
  const { headers } = fixture.callers.owner;
  const move = async (from: string, to: string) => {
    for (const side of sides) await databases.on(side, "marketplace").query(`ALTER TABLE ${from} RENAME TO ${to}`);
  };
  for (const [table, asks] of Object.entries({
    marketplace_listing_pages: [
      call(listListings, its, headers),
      call(getInsights, its, headers),
      read(listingAt(owner, listing(listings.full)), headers),
      call(getUnlisted, its, headers),
    ],
    marketplace_offer_pages: [
      call(listOffers, its, headers),
      call(listOffers, { ...its, side: "matched" }, headers),
      read(offerAt(owner, offer(offers.whole)), headers),
    ],
    marketplace_review_account_sources: [
      call(getReputation, { ...its, subjectAccountSlug: "the-stranger" }, headers),
      read(reputationAt(owner, stranger), headers),
      call(listReviews, its, headers),
      read(reviewAt(owner, review(reviews.replied)), headers),
    ],
  })) {
    await move(table, `${table}_away`);
    for (const [n, ask] of asks.entries()) await said(bench, `${table} is away: ${n}`, ask, internal);
    await move(`${table}_away`, table);
    await sameKept(bench, `what was kept without ${table}`, asks.length);
  }
}

/** Past the last row a table could have, the TypeScript API asks for what the database refuses. */
export async function beyond(bench: Bench) {
  const { headers } = bench.fixture.callers.owner;
  for (const [tool, given] of [
    [listListings, {}],
    [listOffers, { side: "matched" }],
    [listReviews, {}],
  ] as const) {
    const what = `${tool} far past the end`;
    const ask = call(tool, { ...its, ...given, offset: 1e300 }, headers);
    const typescript = await bench.compare.alone(what, "typescript", ask, "front", 200);
    expected(bench, `${what} there`, { native: typescript, typescript }, internal);
    const answers = await alone(bench, what, ask);
    expected(bench, what, answers, null);
    is(bench, what, counts(content(answers))[0], 0);
  }
  await throwAway(bench);
}

/** No log says who somebody is, how they are reached or what only a seller may see. */
export async function logs({ compare, fixture, hosts }: Bench) {
  for (const [name, text] of [
    ["the logs", hosts.logs()],
    ["what was exported", hosts.exported()],
  ] as const)
    for (const one of [...fixture.secrets, ...minted, ownWords])
      compare.note(name, text.includes(one) ? "holds what it must not" : null);
}
