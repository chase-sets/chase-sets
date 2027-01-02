import type { Bench } from "./bench";
import { accounts, id, refusal, type CallerName } from "./callers";
import type { Door } from "./compare";
import { sides, type Side } from "./databases";
import { after } from "./freshness";
import { says } from "./inventory-locations";
import { channel, created, published, type Told } from "./marketplace-histories";
import { held, schedule } from "./marketplace-previews";
import {
  account,
  begin,
  bought,
  card,
  choices,
  correct,
  corrected,
  details,
  doors,
  drafted,
  draftOf,
  fresh,
  heard,
  kept,
  offered,
  photos,
  product,
  receipt,
  refusedFor,
  remake,
  seen,
  seller,
  slabbed,
  storing,
  unknownCard,
  unmeasured,
  unpaid,
  view,
  type Company,
  type Grade,
} from "./slab-cards";

const nobodys = id("inv", 999_999);
const right = details("psa", "ten");

export async function callers(bench: Bench) {
  await begin(bench);
  const { compare, at } = bench;
  for (const [name, caller] of Object.entries(bench.fixture.callers)) {
    const sees = refusal(caller, "inventory.view");
    const changes = refusal(caller, "inventory.manage") ?? refusal(caller, "listings.manage");
    for (const [method, path, status, body] of [
      ["GET", "", sees ?? 404, undefined],
      ["HEAD", "", sees ?? 404, undefined],
      ["POST", "", changes ?? 400, {}],
      ["POST", "", changes ?? 404, right],
      ["POST", "/draft", changes ?? 404, undefined],
    ] as const) {
      const ask = at(`/items/${nobodys}/slab-correction${path}`, name as CallerName, {
        method,
        ...(body === undefined ? {} : { body }),
      });
      await compare.same(`${method} ${path} ${JSON.stringify(body)} by ${name}`, status, ask);
    }
  }
}

/** An item that is no graded card. */
const ofRaw = {
  productId: `${card}::form:raw`,
  selectedOptions: [{ dimensionId: "form", optionId: "raw" }],
  gradedCard: null,
};

/** Nothing is stored for what cannot be, and what is wrong first is told first. */
export async function refusals(bench: Bench) {
  await begin(bench);
  const { compare } = bench;
  const item = await slabbed(bench);
  const foreign = await slabbed(bench, { more: { accountId: accounts.owner } });
  const raw = await slabbed(bench, { more: ofRaw });
  const long = "x".repeat(200);
  await storing(bench, "corrections that are refused", [0, 0], async () => {
    for (const of of [item, nobodys])
      for (const body of [
        undefined,
        "",
        "{",
        "[]",
        "7",
        '"text"',
        "null",
        {},
        { companyOptionId: "psa" },
        { gradeOptionId: "ten" },
        { ...right, other: 1 },
        { ...right, companyOptionId: 7 },
        { ...right, gradeOptionId: null },
        { ...right, certificationNumber: 7 },
        { ...right, certificationNumber: ["1"] },
        details(`${long}x`, "ten"),
        details("psa", `${long}x`),
        details("psa", "ten", `${long}x`),
        details("psa", "ten", "\u{1f409}".repeat(101)),
      ]) {
        const name = `a correction of ${of} to ${JSON.stringify(body)?.slice(0, 80)}`;
        const answers = await compare.same(name, 400, correct(bench, of, body));
        says(bench, name, answers, "Choose the grading company and grade again.");
      }
    for (const [name, body] of [
      ["the longest company", details(long, "ten")],
      ["the longest grade", details("psa", "\u{1f409}".repeat(100))],
      ["the longest number of a company nobody knows", details("other", "ten", long)],
      ["no number at all", { companyOptionId: "psa", gradeOptionId: "other" }],
    ] as const)
      await refusedFor(bench, name, correct(bench, item, body), "card");
    for (const [name, of] of [
      ["an item nobody has", nobodys],
      ["an item of another", foreign],
      ["an item by an odd name", "inv_odd"],
    ] as const) {
      await compare.same(`what is seen of ${name}`, 404, view(bench, of));
      await compare.same(`a correction of ${name}`, 404, correct(bench, of, right));
      await compare.same(`a draft of ${name}`, 404, remake(bench, of));
    }
    await compare.same("what is seen of a card in no slab", 404, view(bench, raw));
    await compare.same("a draft of a card in no slab", 404, remake(bench, raw));
    await refusedFor(bench, "a card in no slab", correct(bench, raw, right), "not-graded");
  });
}

const more = { quantityDelta: 1 };
const less = { quantityDelta: -1 };

/** What a seller sees of a card, and why it can't be corrected. */
export async function states(bench: Bench) {
  await begin(bench);
  const { compare } = bench;
  const free = await slabbed(bench);
  const answers = await seen(bench, "a card in stock", free, {
    title: "Dragonite",
    subtitle: "Fossil",
    company: "PSA",
    grade: "9",
    refusal: null,
    listing: { listingId: null, unfinished: false },
    channels: { ownListing: false, ebayConnectionId: null },
  });
  const shown = answers.native.json<Readonly<{ choices: readonly Readonly<{ current: boolean }>[] }>>().choices;
  const current = shown.findIndex((choice) => choice.current);
  const isRight = shown.length === choices.length && choices[current]?.join() === "psa,nine";
  compare.note("what a card can be", isRight ? null : `is ${current} of ${shown.length}`);

  const several = await slabbed(bench, { more: { totalQuantity: 2 } });
  const gained = await slabbed(bench, { changes: [more] });
  const sold = await slabbed(bench, { changes: [less] });
  const promised = await slabbed(bench);
  await kept(bench, promised);
  const nameless = await slabbed(bench, { number: null });
  for (const [name, of, reason] of [
    ["two cards", several, "several"],
    ["a card and one more", gained, "several"],
    ["a card that is gone", sold, "none-in-stock"],
    ["a card that is kept for somebody", promised, "held"],
  ] as const) {
    await seen(bench, name, of, { refusal: reason });
    await refusedFor(bench, `${name}, corrected`, correct(bench, of, right), reason);
  }
  await compare.same("a draft of a card that is gone", 404, remake(bench, sold));

  const number = fresh();
  const numbered = await slabbed(bench, { number });
  for (const [name, of, body] of [
    ["the same details", numbered, details("psa", "nine", number)],
    ["the same details with spaces", numbered, details("psa", "nine", ` ${number}\t`)],
    ["the same details without a number", nameless, details("psa", "nine")],
    ["the same details with an empty number", nameless, details("psa", "nine", " ")],
  ] as const)
    await refusedFor(bench, name, correct(bench, of, body), "unchanged");

  const unheard = await slabbed(bench, {
    more: { catalogItemId: unknownCard, productId: product("psa", "nine", unknownCard) },
  });
  await seen(bench, "a card that can be nothing else", unheard, { title: "Nobody knows", subtitle: null, choices: [] });
  const lost = id("cat", 998);
  const uncatalogued = await slabbed(bench, { more: { catalogItemId: lost, productId: product("psa", "nine", lost) } });
  await seen(bench, "a card Catalog does not know", uncatalogued, { title: null, subtitle: null, choices: [] });
  for (const [name, of, body] of [
    ["a grade the company does not give", free, details("psa", "half")],
    ["a company nobody knows", free, details("sgc", "ten")],
    ["a company by its name", free, details("PSA", "ten")],
    ["no company", free, details("", "")],
    ["a card that can be nothing else, corrected", unheard, right],
    ["a card Catalog does not know, corrected", uncatalogued, right],
  ] as const)
    await refusedFor(bench, name, correct(bench, of, body), "card");

  // A number names one card of a company.
  const taken = fresh();
  await slabbed(bench, { company: "cgc", number: taken });
  await bench.sync();
  const spelled = `# ${taken.slice(0, 3)} ${taken.slice(3)}`;
  for (const [door] of doors)
    for (const [name, as] of [
      ["the number of another card", taken],
      ["the number of another card, spelled otherwise", spelled],
    ] as const)
      await refusedFor(bench, `${name}, ${door}`, correct(bench, free, details("cgc", "ten", as)), "certificate", {
        door,
      });
  await corrected(bench, "the number of another company's card", correct(bench, free, details("bgs", "ten", taken)));
  // What names no card may be on many.
  const unnamed = "N/A";
  await slabbed(bench, { number: unnamed });
  await bench.sync();
  const beside = await slabbed(bench);
  await corrected(bench, "a number that names no card", correct(bench, beside, details("psa", "ten", unnamed)));
  // The stock list has not heard of this one. Storing it asks once more, when the listing has ended already.
  const unlisted = fresh();
  const first = await slabbed(bench);
  await corrected(bench, "the first of two with one number", correct(bench, first, details("psa", "ten", unlisted)));
  const second = await slabbed(bench);
  await offered(bench, second, { told: onSale });
  const ask = correct(bench, second, details("psa", "ten", unlisted));
  await refusedFor(bench, "the second of two with one number", ask, "certificate", { ended: 1 });

  const unreadable = await slabbed(bench);
  await kept(bench, unreadable, { other: 1 });
  for (const [name, asked] of [
    ["what is seen of a card with a hold nobody can read", view(bench, unreadable)],
    ["a card with a hold nobody can read", correct(bench, unreadable, right)],
  ] as const)
    says(bench, name, await compare.same(name, 400, asked), "Inventory stock history is unavailable");
  await bench.sync();
}

const estimated = (estimate?: Readonly<Record<string, unknown>>) =>
  receipt({ status: "estimated", ...(estimate ? { estimate } : {}) });
const costing = (cents: string, currencyCode = "USD") =>
  receipt({ currencyCode, totalCents: cents, allocation: [{ unitCents: cents, quantity: 1 }] });

/** A card takes along what it cost, when it was bought and where it is. */
export async function moves(bench: Bench) {
  await begin(bench);
  const cases: readonly (readonly [name: string, stock: Parameters<typeof slabbed>[1]])[] = [
    ["nobody knows what of", {}],
    ["an item from before receipts", { more: { acquisitionCostAmount: "12.34", acquisitionCostCurrencyCode: "USD" } }],
    ["an item with an amount alone", { more: { acquisitionCostAmount: "12.34" } }],
    ["a cost that is known", { more: { receipt: receipt(), acquisitionOccurrence: bought() } }],
    ["a cost in another currency", { more: { receipt: costing("99", "EUR") } }],
    ["nothing at all", { more: { receipt: costing("0") } }],
    ["a cost below nothing", { more: { receipt: costing("-500") } }],
    ["about a cost", { more: { receipt: estimated(), acquisitionOccurrence: bought("import-supplied") } }],
    [
      "a part of the market",
      {
        more: {
          receipt: estimated({
            preset: "market-rate-v2",
            marketUnitAmount: "15.43",
            rateBps: 8_000,
            deductionCents: 0,
          }),
        },
      },
    ],
    ["a cost nobody knows", { more: { receipt: unpaid() } }],
    ["a cost that was corrected", { more: { receipt: unpaid() }, costs: [[0, receipt()]] }],
    [
      "a cost that was corrected twice",
      {
        more: { receipt: receipt() },
        costs: [
          [0, costing("200")],
          [0, costing("300")],
        ],
      },
    ],
    [
      "the one that came last",
      {
        more: { receipt: costing("100"), acquisitionOccurrence: bought() },
        changes: [
          less,
          {
            ...more,
            receipt: costing("700", "EUR"),
            acquisitionOccurrence: bought("import-supplied", "2026-04-01T00:00:00.000Z"),
          },
        ],
      },
    ],
  ];
  for (const [n, [what, stock]] of cases.entries()) {
    const number = fresh();
    const item = await slabbed(bench, { ...stock, number });
    const ids = await corrected(bench, `a card for ${what}`, correct(bench, item, details("psa", "ten", number)), {
      door: doors[n % 2]![0],
    });
    await bench.sync();
    await seen(bench, `what is left of a card for ${what}`, item, (side) => ({
      refusal: "already-corrected",
      laterItemId: ids[side],
      earlierItemId: null,
    }));
    await seen(bench, `what became of a card for ${what}`, ids, {
      refusal: null,
      grade: "10",
      laterItemId: null,
      earlierItemId: item,
    });
  }
  const number = fresh();
  for (const [n, [what, had, company, grade, gets]] of (
    [
      ["another number", fresh(), "psa", "nine", fresh()],
      ["a number at last", null, "psa", "nine", fresh()],
      ["no number", fresh(), "psa", "nine", null],
      ["a number spelled otherwise", number, "psa", "nine", `# ${number.slice(0, 4)} ${number.slice(4)}`],
      ["another company", fresh(), "bgs", "nine", fresh()],
      ["half a grade", fresh(), "bgs", "half", fresh()],
    ] as const satisfies readonly (readonly [string, string | null, Company, Grade, string | null])[]
  ).entries()) {
    const item = await slabbed(bench, { number: had });
    await corrected(bench, `a card with ${what}`, correct(bench, item, details(company, grade, gets)), {
      door: doors[n % 2]![0],
    });
  }
  await bench.sync();
}

/** Each correction makes another item, and the first names the next. */
export async function chains(bench: Bench) {
  await begin(bench);
  const [number, first] = [fresh(), details("psa", "ten")];
  const asked = { ...first, certificationNumber: number };
  const item = await slabbed(bench, { number });
  const source = await offered(bench, item, { told: onSale });
  const one = await corrected(bench, "a card at first", correct(bench, item, asked), { source, stored: [2, 3] });
  for (const [door] of doors)
    await refusedFor(
      bench,
      `another correction of what it was, ${door}`,
      correct(bench, item, details("cgc", "ten", number)),
      "already-corrected",
      { door, itemId: one },
    );
  // The draft of the first correction ends, and the next is made of it.
  const draft = { typescript: draftOf(one.typescript, source), native: draftOf(one.native, source) };
  await heard(bench, draft, one);
  const two = await corrected(bench, "a card once more", correct(bench, one, details("cgc", "nine", number)), {
    door: "back",
    source: draft,
    stored: [2, 3],
  });
  await bench.sync();
  // The first request again: it did happen, and what is left belongs to the later item.
  await corrected(bench, "the first correction after the second", correct(bench, item, asked), { stored: [0, 0] });
  await seen(bench, "the card in the middle", one, (side) => ({
    refusal: "already-corrected",
    earlierItemId: item,
    laterItemId: two[side],
  }));
  await seen(bench, "the card at the end", two, (side) => ({
    refusal: null,
    earlierItemId: one[side],
    company: "CGC",
  }));
  await bench.sync();
}

const ended: Told = ["withdrawn", {}];
export const onSale = (n: number) => [published(n)];
const over = (n: number) => [published(n), ended];
/** It sells whatever there is. */
const capped = (n: number): readonly Told[] => {
  const [, said] = created(n);
  const names = [
    "marketplaceSalesFeeUnitAmount",
    "sellerNetUnitAmount",
    "shippingAllowancePercentageBps",
    "termsScheduleId",
    "termsAgreementId",
    "termsResolvedAt",
    "feeQuoteFingerprint",
    "feeLocks",
    "purchaseLimits",
  ];
  const terms = Object.fromEntries(names.map((name) => [name, said[name]]));
  return [published(n), ["quantity-cap-updated", { ...terms, quantityCap: 1, followsStock: true }]];
};
const takenDown = (n: number): readonly Told[] => [
  published(n),
  [
    "operator-unlisted",
    {
      listingEnforcement: {
        version: 1,
        listingEnforcementActionId: id("lea", 60),
        accountId: account,
        source: "operator-unlist",
        sourceActionId: id("rca", 60),
        occurredAt: "2026-11-05T00:00:00.000Z",
      },
    },
  ],
];
/** One that was never offered on Marketplace. */
const elsewhere = {
  priceAmount: null,
  priceCurrencyCode: null,
  marketplaceSalesFeeUnitAmount: null,
  sellerNetUnitAmount: null,
  shippingAllowancePercentageBps: null,
  termsScheduleId: null,
  termsAgreementId: null,
  termsResolvedAt: null,
  feeQuoteFingerprint: null,
  feeLocks: [],
};
const onChannel = (n: number): readonly Told[] => [
  [
    "target-price-accepted",
    {
      schemaVersion: 1,
      acceptedTargetPrice: {
        accountId: account,
        listingId: created(n)[1].listingId,
        target: channel(1),
        targetPriceRevision: 1,
        priceAmount: "11.00",
        priceCurrencyCode: "USD",
        connectionAuthority: { connectionId: "chc_1" },
        acceptedByUserId: id("usr", 1),
        acceptedAt: "2026-11-03T00:00:00.000Z",
        sourceEventId: id("evt", 1),
        decision: { kind: "seller-reference" },
      },
    },
  ],
];

/** A card's listings end before it moves, and a draft is made like the one that ended last. */
export async function listings(bench: Bench) {
  await begin(bench);
  const { compare } = bench;
  type Offer = NonNullable<Parameters<typeof offered>[2]>;
  /** Makes a card with these listings, corrects it, and looks at it. */
  const follows = async (
    name: string,
    offers: readonly Offer[],
    {
      of,
      brought = [],
      events,
      door = "front",
    }: Readonly<{
      /** Which of them a draft is made of. */
      of: number | null;
      brought?: readonly number[];
      events: number;
      door?: Door;
    }>,
  ) => {
    const number = fresh();
    const item = await slabbed(bench, { number });
    const made: string[] = [];
    for (const offer of offers) made.push(await offered(bench, item, offer));
    const source = of === null ? undefined : made[of];
    const ids = await corrected(bench, name, correct(bench, item, details("psa", "ten", number)), {
      ...(source ? { source } : {}),
      photos: brought,
      stored: [2, events],
      door,
    });
    await seen(bench, `${name}, after it`, ids, (side) => ({
      listing: { listingId: source ? draftOf(ids[side], source) : null, unfinished: false },
    }));
    return ids;
  };
  for (const [door] of doors) {
    const shown = photos(2);
    await follows(`a card that is for sale with photos, ${door}`, [{ told: onSale, photos: shown }], {
      of: 0,
      brought: shown,
      events: 4,
      door,
    });
  }
  await follows("a card with a draft", [{}], { of: 0, events: 3 });
  await follows("a card whose listing its seller ended", [{ told: over }], { of: 0, events: 2, door: "back" });
  await follows("a card with a listing that ended and one that is for sale", [{ told: onSale }, { told: over }], {
    of: 0,
    events: 3,
  });
  await follows(
    "a card with two listings that ended",
    [{ told: over }, { told: over, more: { priceAmount: "9.99" } }],
    {
      of: 1,
      events: 2,
    },
  );
  await follows("a card that is for sale twice", [{ told: onSale }, { told: onSale }], { of: 1, events: 4 });
  await follows("a card whose listing sells all there is", [{ told: capped }], { of: 0, events: 3 });
  await follows(
    "a card whose listing has limits",
    [
      {
        told: onSale,
        more: { purchaseLimits: { maxUnitsPerOrder: 1, maxUnitsPerDay: 1, maxUnitsPerCustomerAccount: 1 } },
      },
    ],
    { of: 0, events: 3 },
  );
  await follows("a card that was never offered here", [{ told: onChannel, more: elsewhere }], { of: null, events: 1 });
  await follows("a card whose listing was taken down", [{ told: takenDown }], { of: null, events: 1 });
  const theirs = { told: onSale, more: { accountId: accounts.owner } };
  await follows("a card with another seller's listing", [theirs], { of: null, events: 0 });

  const [one, other] = photos(2) as [number, number];
  const pair = [one, other];
  await follows("a photo that lost a file", [{ told: onSale, photos: pair, lost: [one] }], {
    of: 0,
    brought: [other],
    events: 4,
  });
  const gone = photos(2);
  await follows("photos that lost their files", [{ told: onSale, photos: gone, lost: gone }], { of: 0, events: 3 });
  const [stays, removed] = photos(2) as [number, number];
  await follows(
    "a photo its seller took away",
    [{ told: onSale, photos: [stays, removed], change: { [removed]: { status: "removed" } } }],
    { of: 0, brought: [stays], events: 4 },
  );

  // Nobody measured this one, so that there is no draft of it.
  const unfit = await slabbed(bench);
  const last = await offered(bench, unfit, { told: onSale });
  const ids = await corrected(
    bench,
    "a card that no draft can be made of",
    correct(bench, unfit, details(...unmeasured)),
    {
      source: last,
      isUnfinished: true,
      stored: [2, 1],
    },
  );
  await seen(bench, "a card that no draft was made of", ids, { listing: { listingId: null, unfinished: true } });
  const undone = "the draft of a card that no draft can be made of";
  await storing(bench, undone, [0, 0], () => compare.same(undone, 400, remake(bench, ids)));

  // The channels have to hear of the end before the card moves.
  const shown = photos(1);
  const number = fresh();
  const unheard = await slabbed(bench, { number });
  const source = await offered(bench, unheard, { told: onSale, photos: shown, isHeard: false });
  const ask = correct(bench, unheard, details("psa", "ten", number));
  await refusedFor(bench, "a card whose end the channels did not hear of", ask, "unconfirmed", { ended: 1 });
  await refusedFor(bench, "the same, once more", ask, "unconfirmed", { door: "back" });
  await heard(bench, source, unheard);
  await corrected(bench, "a card whose end the channels heard of", ask, { source, photos: shown, stored: [2, 3] });
  await bench.sync();
}

/** A draft can be asked for by itself, and finished when it was not. */
export async function drafts(bench: Bench) {
  await begin(bench);
  const { compare, pictures } = bench;
  const plain = await slabbed(bench);
  await drafted(bench, "a draft of a card that was never listed", plain);
  for (const [door] of doors) {
    const shown = photos(1);
    const item = await slabbed(bench);
    const source = await offered(bench, item, { told: over, photos: shown });
    await seen(bench, `a card whose listing ended, ${door}`, item, { listing: { listingId: null, unfinished: true } });
    await drafted(bench, `a draft of a card whose listing ended, ${door}`, item, {
      source,
      photos: shown,
      stored: [0, 3],
      door,
    });
  }
  const again = await slabbed(bench);
  await offered(bench, again, { told: over });
  const open = await offered(bench, again, { told: onSale });
  await seen(bench, "a card that is listed again", again, { listing: { listingId: open, unfinished: false } });
  await drafted(bench, "a draft of a card that is listed again", again, { open });

  // The bucket takes nothing for a while.
  const shown = photos(2);
  const item = await slabbed(bench);
  const source = await offered(bench, item, { told: onSale, photos: shown });
  pictures.before(async () => false);
  const ids = await corrected(bench, "a card whose photos cannot be kept", correct(bench, item, right), {
    source,
    photos: shown,
    isUnfinished: true,
    stored: [2, 3],
    isRepeated: false,
  });
  await seen(bench, "a card whose photos were not kept", ids, (side) => ({
    listing: { listingId: draftOf(ids[side], source), unfinished: true },
  }));
  const failed = "the photos once more while nothing is kept";
  for (const [door] of doors)
    await storing(bench, `${failed}, ${door}`, [0, 0], () =>
      compare.same(`${failed}, ${door}`, 500, remake(bench, ids), { door }),
    );
  pictures.before();
  await drafted(bench, "the photos once they can be kept", ids, { source, photos: shown, stored: [0, 1] });
  await seen(bench, "a card whose photos were kept at last", ids, (side) => ({
    listing: { listingId: draftOf(ids[side], source), unfinished: false },
  }));

  // Without terms there is no draft. The two say so in different ways.
  const unpriced = await slabbed(bench);
  const withdrawn = await offered(bench, unpriced, { told: over });
  const settle = () => new Promise((resolve) => setTimeout(resolve, 1_100));
  await held(bench, []);
  await settle();
  const without = "a draft without terms";
  await storing(bench, without, [0, 0], async () => {
    for (const [side, status] of [
      ["typescript", 400],
      ["native", 500],
    ] as const)
      await compare.alone(`${without}, ${side}`, side, remake(bench, unpriced)(side), "front", status);
  });
  const untold = await slabbed(bench);
  const before = await offered(bench, untold, { told: over });
  await corrected(bench, "a card that is corrected without terms", correct(bench, untold, right), {
    source: before,
    isUnfinished: true,
  });
  await held(bench, [schedule(1)]);
  await settle();
  await drafted(bench, "a draft once there are terms", unpriced, { source: withdrawn, stored: [0, 2] });
  await bench.sync();
}

/** A read that names what was just stored waits for it. */
export async function readAfterWrite(bench: Bench) {
  await begin(bench);
  const { compare, databases } = bench;
  const item = await slabbed(bench);
  const ids = await corrected(bench, "a card that is read at once", correct(bench, item, right));
  const last = await Promise.all(
    sides.map(async (side) => {
      const sql = "SELECT max(global_position)::text AS last FROM event_store_events";
      return Number((await databases.on(side, "inventory").query<{ last: string }>(sql)).rows[0]!.last);
    }),
  );
  const read = (side: Side) =>
    after(bench, `/items/${ids[side]}/slab-correction`, { inventory: last[sides.indexOf(side)]! }, seller);
  await compare.same("the card before the worker saw it", 503, read);
  await bench.sync();
  await compare.same("the card once the worker saw it", 200, read);
}
