import { describe, expect, it } from "vitest";
import { catalogSeedIds } from "@chase-sets/catalog-seed/ids";
import { listingInput } from "../../listing-composition/tests/test-support";
import { saveEbayDraft, publishEbayOffer, readEbaySkuOffers } from "../api/provider";
import { judgeNewEbayListing, type NewListingFacts, type NewListingScope } from "../domain/new-listing";

const { dimensions, categories } = catalogSeedIds;
const { form, condition, gradingCompany, grade } = dimensions;
const choose = (dimensionId: string, optionId: string) => ({ dimensionId, optionId });
const raw = [
  choose(form.dimensionId, form.optionIds.raw),
  choose(condition.dimensionId, condition.optionIds.excellent),
];
const slab = [
  choose(form.dimensionId, form.optionIds.graded),
  choose(gradingCompany.dimensionId, gradingCompany.optionIds.psa),
  choose(grade.dimensionId, grade.optionIds.mint9),
];
const text = (value: string) => ({ kind: "present", value }) as const;

const synthetic = listingInput();
const connection = {
  ...synthetic.connection,
  providerKey: "ebay",
  publicationScopeState: { kind: "current" },
} as const;
const settings =
  synthetic.settings.kind === "configured" ? { ...synthetic.settings.settings, categoryAllowlist: null } : null;
const scope: NewListingScope = {
  setupProblems: [],
  connection,
  settings: settings!,
  setup: {
    connectionId: connection.connectionId,
    setupGeneration: 1,
    policies: (["fulfillment", "payment", "return"] as const).map((policyType) => ({
      policyType,
      policyId: `${policyType}-1`,
      materialFingerprint: "",
    })),
    locationPairs: [{ storageLocationId: "storage-1", merchantLocationKey: "warehouse-1", materialFingerprint: "" }],
  },
  scan: { heldItems: [], heldProducts: [], assigned: [] },
  listed: [],
};

type Listing = NewListingFacts["listing"];
function facts(
  identity: Partial<Listing["identity"]> = {},
  offer: Partial<Listing["offer"]> = {},
  changes: Partial<Omit<NewListingFacts, "listing">> & Partial<Listing> = {},
): NewListingFacts {
  const {
    inventoryItemId = "itm_01-A",
    storageLocationId = "storage-1",
    products = ["567"],
    ebayGameCategories,
    ...listing
  } = changes;
  const base = synthetic.listing as Listing;
  return {
    listing: {
      ...base,
      ...listing,
      identity: {
        ...base.identity,
        selectedOptions: raw,
        categoryIds: [categories.singles],
        itemTitle: text("Dragonite 4/62"),
        itemSubtitle: text("Fossil Holofoil Rare"),
        productSummary: text("Excellent"),
        ...identity,
      },
      offer: { ...base.offer, ...offer },
    },
    inventoryItemId,
    storageLocationId,
    products,
    ebayGameCategories,
  };
}
const graded = (certificationNumber: string | null) =>
  facts({
    selectedOptions: slab,
    gradedCard: {
      kind: "present",
      snapshot: { gradingCompany: "PSA", grade: "9", certificationNumber, population: null, conditionDescriptors: [] },
    },
  });
const problem = (value: string) => ({ kind: "problem", problem: value });
const ready = (input: NewListingFacts, within = scope) => {
  const judgement = judgeNewEbayListing(within, input);
  if (judgement.kind !== "ready") throw new Error(JSON.stringify(judgement));
  return judgement.listing;
};

describe("a card eBay does not have yet", () => {
  it("is described from what Chase Sets already knows", () => {
    expect(ready(facts())).toEqual({
      sku: "itm01A",
      title: "Dragonite 4/62 Fossil Holofoil Rare",
      description: "<p>Dragonite 4/62</p><p>Fossil Holofoil Rare</p><p>Excellent</p>",
      aspects: { Game: ["Pok\u00e9mon TCG"], "Card Name": ["Dragonite"], "Card Number": ["4/62"] },
      condition: { condition: "USED_VERY_GOOD", descriptors: [["40001", "400015"]] },
      certificate: null,
      categoryId: "183454",
      quantity: 3,
      price: { amountMinor: 2000, currency: "USD" },
      merchantLocationKey: "warehouse-1",
      policies: { fulfillment: "fulfillment-1", payment: "payment-1", return: "return-1" },
    });
  });

  it("names the grade and certificate of a slab, and claims no certificate that identifies nothing", () => {
    expect(ready(graded(" 1234 5678 "))).toMatchObject({
      title: "PSA 9 Dragonite 4/62 Fossil Holofoil Rare",
      condition: {
        condition: "LIKE_NEW",
        descriptors: [
          ["27501", "275010"],
          ["27502", "275022"],
        ],
      },
      certificate: "12345678",
    });
    for (const unknown of [null, "N/A", "1".repeat(31)]) expect(ready(graded(unknown)).certificate).toBeNull();
  });

  it("follows the price and quantity rules the seller set for eBay", () => {
    const listing = ready(facts(), { ...scope, settings: { ...scope.settings, priceIncreasePercent: 10 } });
    expect(listing.price).toEqual({ amountMinor: 2200, currency: "USD" });
  });

  it("keeps a long title whole words and within eBay's limit, and shows names as text", () => {
    const listing = ready(
      facts({ itemTitle: text(`${"Okina of the Hidden Sea ".repeat(3)}12`), itemSubtitle: text("Fire & <Ice>") }),
    );
    expect(listing.title.length).toBeLessThanOrEqual(80);
    expect(listing.title).toBe("Okina of the Hidden Sea Okina of the Hidden Sea Okina of the Hidden Sea 12 Fire");
    expect(listing.aspects["Card Name"]![0]!.length).toBeLessThanOrEqual(65);
    expect(listing.aspects["Card Number"]).toEqual(["12"]);
    expect(listing.description).toContain("<p>Fire &#38; &#60;Ice&#62;</p>");
    expect(ready(facts({ itemTitle: text("Dragonite") })).aspects).toEqual({
      Game: ["Pok\u00e9mon TCG"],
      "Card Name": ["Dragonite"],
    });
  });

  it.each([
    [categories.magicCardPrints, "Magic: The Gathering"],
    [categories.yugiohCardPrints, "Yu-Gi-Oh! TCG"],
    [categories.onePieceCardPrints, "One Piece CCG"],
    [categories.lorcanaCardPrints, "Disney Lorcana"],
  ])("names the game Catalog files it under (%s)", (category, game) => {
    expect(ready(facts({ categoryIds: ["another", category] })).aspects.Game).toEqual([game]);
  });

  it("uses the operator's Catalog game name for a category outside the legacy set", () => {
    expect(
      ready(
        facts(
          { categoryIds: ["category-flesh-and-blood"] },
          {},
          { ebayGameCategories: [{ categoryId: "category-flesh-and-blood", gameName: " Flesh and Blood " }] },
        ),
      ).aspects.Game,
    ).toEqual(["Flesh and Blood"]);
  });

  it("keeps the legacy game while its category fact has no operator name", () => {
    expect(
      ready(
        facts(
          { categoryIds: [categories.pokemonTcg] },
          {},
          {
            ebayGameCategories: [{ categoryId: categories.pokemonTcg, gameName: null }],
          },
        ),
      ).aspects.Game,
    ).toEqual(["Pokémon TCG"]);
  });

  it("lets an operator's name replace the legacy fallback for that category", () => {
    expect(
      ready(
        facts(
          { categoryIds: [categories.pokemonTcg] },
          {},
          {
            ebayGameCategories: [{ categoryId: categories.pokemonTcg, gameName: "Pokémon Trading Cards" }],
          },
        ),
      ).aspects.Game,
    ).toEqual(["Pokémon Trading Cards"]);
  });

  it("refuses a card whose categories name two different eBay games", () => {
    expect(
      judgeNewEbayListing(
        scope,
        facts(
          { categoryIds: ["one", "two"] },
          {},
          {
            ebayGameCategories: [
              { categoryId: "one", gameName: "Flesh and Blood" },
              { categoryId: "two", gameName: "Digimon Card Game" },
            ],
          },
        ),
      ),
    ).toEqual(problem("game"));
  });
});

describe("a card or sticker of no game", () => {
  const sticker = (identity: Partial<Listing["identity"]> = {}, games?: NewListingFacts["ebayGameCategories"]) =>
    facts(
      {
        categoryIds: [categories.collectibleCards],
        itemTitle: text("Pikachu 25"),
        itemSubtitle: text("1998 Merlin Pok\u00e9mon Stickers, Sticker"),
        ...identity,
      },
      {},
      { ebayGameCategories: games },
    );
  const slabOf = (company: string) => ({
    selectedOptions: [slab[0]!, choose(gradingCompany.dimensionId, company), slab[2]!],
    gradedCard: graded("12345678").listing.identity.gradedCard,
  });

  it("goes to eBay's category for such cards, and claims no game", () => {
    expect(ready(sticker(slabOf(gradingCompany.optionIds.psa)))).toMatchObject({
      title: "PSA 9 Pikachu 25 1998 Merlin Pok\u00e9mon Stickers, Sticker",
      categoryId: "183050",
      condition: {
        condition: "LIKE_NEW",
        descriptors: [
          ["27501", "275010"],
          ["27502", "275022"],
        ],
      },
      certificate: "12345678",
    });
    // Its number is optional, so nothing is taken from its name for one.
    for (const name of ["Apollo 11", "Queen of Hearts Q"])
      expect(ready(sticker({ itemTitle: text(name) })).aspects).toEqual({ "Card Name": [name] });
    expect(ready(sticker({}, [{ categoryId: categories.collectibleCards, gameName: null }])).categoryId).toBe("183050");
  });

  it("states a raw one on the scale that category has", () => {
    expect(ready(sticker()).condition).toEqual({ condition: "USED_VERY_GOOD", descriptors: [["40001", "400011"]] });
  });

  it("is not listed when it is filed anywhere else as well, or its grader is not one that category has", () => {
    for (const input of [
      sticker({ categoryIds: [categories.collectibleCards, categories.singles] }),
      // A game's category that does not name its game.
      sticker({ categoryIds: [categories.collectibleCards, categories.trainerCards] }),
      sticker({ categoryIds: [categories.trainerCards, categories.collectibleCards] }, [
        { categoryId: categories.trainerCards, gameName: null },
      ]),
      sticker({}, [{ categoryId: categories.collectibleCards, gameName: "Pok\u00e9mon TCG" }]),
      sticker(slabOf(gradingCompany.optionIds.ace)),
    ])
      expect(judgeNewEbayListing(scope, input)).toEqual(problem("game"));
  });
});

describe("a card the seller has to look at first", () => {
  it.each<[string, NewListingFacts, Partial<NewListingScope>?]>([
    ["matches", facts(), { scan: { ...scope.scan, heldItems: ["itm_01-A"] } }],
    ["matches", facts(), { scan: { ...scope.scan, heldProducts: ["567"] } }],
    [
      "matches",
      facts(),
      { scan: { ...scope.scan, assigned: [{ inventoryItemId: "itm_01-A", managed: false } as never] } },
    ],
    ["sealed", facts({ selectedOptions: [] })],
    ["game", facts({ categoryIds: ["another"] })],
    ["condition", facts({ selectedOptions: [raw[0]!, choose(condition.dimensionId, "another-scale")] })],
    ["price", facts({}, { price: { kind: "absent" } })],
    ["price", facts({}, { price: { kind: "present", amount: "0.98", currencyCode: "USD" } })],
    ["price", facts({}, { price: { kind: "present", amount: "20.00", currencyCode: "EUR" } })],
    ["location", facts({}, {}, { storageLocationId: "storage-2" })],
    ["location", facts({}, {}, { storageLocationId: null })],
    ["setup", facts(), { setupProblems: [{ item: "return", key: "return-1", reason: "missing" }] }],
    ["setup", facts(), { setupProblems: [{ item: "location", key: "warehouse-1", reason: "unusable" }] }],
    ["settings", facts(), { settings: { ...scope.settings, excludedListingIds: ["listing-synthetic"] } }],
    ["settings", facts(), { settings: { ...scope.settings, categoryAllowlist: ["another"] } }],
    ["settings", facts({}, { publishableQuantity: { kind: "low-stock-withheld" } })],
  ])("says what is wrong: %s", (expected, input, changes = {}) => {
    expect(judgeNewEbayListing({ ...scope, ...changes }, input)).toEqual(problem(expected));
  });

  it("names the eBay listing that already has this slab, and leaves every other card alone", () => {
    const listed = { certificate: "12345678", title: "Dragonite PSA 9" };
    const within = { ...scope, listed: [listed] };
    expect(judgeNewEbayListing(within, graded("# 1234 5678"))).toEqual({ ...problem("matches"), listed });
    for (const other of [graded("87654321"), graded("N/A"), graded(null), facts()])
      expect(judgeNewEbayListing(within, other).kind).toBe("ready");
  });

  it("lists from a location that works while another one does not", () => {
    const elsewhere = [{ item: "location", key: "warehouse-2", reason: "missing" }] as const;
    expect(ready(facts(), { ...scope, setupProblems: elsewhere }).merchantLocationKey).toBe("warehouse-1");
  });

  it("says nothing about a card that is not for sale or already kept up to date on eBay", () => {
    const linked = {
      inventoryItemId: "itm_01-A",
      connectionId: connection.connectionId,
      managed: true,
    } as never;
    const quiet = { kind: "unavailable" };
    expect(judgeNewEbayListing({ ...scope, scan: { ...scope.scan, assigned: [linked] } }, facts())).toEqual(quiet);
    expect(judgeNewEbayListing(scope, facts({}, { publishableQuantity: { kind: "resolved", value: 0 } }))).toEqual(
      quiet,
    );
    expect(judgeNewEbayListing(scope, facts({}, {}, { listingStatus: "paused", pauseReason: "seller" }))).toEqual(
      quiet,
    );
    expect(judgeNewEbayListing(scope, facts({ itemTitle: { kind: "absent" } }))).toEqual(quiet);
  });
});

describe("what eBay is sent", () => {
  const grant = { environment: "sandbox", accessToken: "synthetic-token" } as const;
  const photos = ["https://photos.example/1.webp"];

  function ebay(answers: Readonly<Record<string, () => Response>>) {
    const calls: { method: string; path: string; body: unknown }[] = [];
    const transport = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const url = new URL(String(input));
      const path = (url.pathname + url.search).replace("/sell/inventory/v1/", "");
      const method = init?.method ?? "GET";
      calls.push({ method, path, body: typeof init?.body === "string" ? JSON.parse(init.body) : null });
      const answer = answers[`${method} ${path}`];
      if (!answer) throw new Error(`Unexpected eBay call: ${method} ${path}`);
      return answer();
    }) as typeof fetch;
    return { calls, transport };
  }
  const empty = () => new Response(null, { status: 204 });

  it("stores the item with its photos before the offer, and sells nothing until it is published", async () => {
    const listing = ready(facts());
    const { calls, transport } = ebay({
      "PUT inventory_item/itm01A": empty,
      "POST offer": () => Response.json({ offerId: "900" }, { status: 201 }),
      "POST offer/900/publish": () => Response.json({ listingId: "123" }),
    });
    expect(await saveEbayDraft(transport, grant, listing, photos, null)).toBe("900");
    expect(calls).toEqual([
      {
        method: "PUT",
        path: "inventory_item/itm01A",
        body: {
          availability: { shipToLocationAvailability: { quantity: 3 } },
          condition: "USED_VERY_GOOD",
          conditionDescriptors: [{ name: "40001", values: ["400015"] }],
          product: {
            title: listing.title,
            description: listing.description,
            aspects: listing.aspects,
            imageUrls: photos,
          },
        },
      },
      {
        method: "POST",
        path: "offer",
        body: {
          sku: "itm01A",
          marketplaceId: "EBAY_US",
          format: "FIXED_PRICE",
          availableQuantity: 3,
          categoryId: "183454",
          merchantLocationKey: "warehouse-1",
          listingDuration: "GTC",
          pricingSummary: { price: { currency: "USD", value: "20.00" } },
          listingPolicies: {
            fulfillmentPolicyId: "fulfillment-1",
            paymentPolicyId: "payment-1",
            returnPolicyId: "return-1",
          },
        },
      },
    ]);
    expect(await publishEbayOffer(transport, grant, "900")).toBe("123");
  });

  it("updates the draft an earlier try left, and states a slab's certificate", async () => {
    const { calls, transport } = ebay({ "PUT inventory_item/itm01A": empty, "PUT offer/901": empty });
    const listing = { ...ready(facts()), certificate: "12345678" };
    expect(await saveEbayDraft(transport, grant, listing, photos, "901")).toBe("901");
    expect(calls[0]!.body).toMatchObject({
      conditionDescriptors: expect.arrayContaining([{ name: "27503", additionalInfo: "12345678" }]),
    });
    expect(calls[1]!.body).not.toHaveProperty("sku");
  });

  it("passes on eBay's own words when it refuses", async () => {
    const { transport } = ebay({
      "PUT inventory_item/itm01A": () =>
        Response.json(
          { errors: [{ errorId: 25002, message: "Short", longMessage: "Add a set name." }] },
          { status: 400 },
        ),
    });
    await expect(saveEbayDraft(transport, grant, ready(facts()), photos, null)).rejects.toMatchObject({
      code: "validation",
      detail: "Add a set name.",
    });
  });

  it("reads the offers a SKU has, and never takes a partial answer for none", async () => {
    const offer = { offerId: "900", sku: "itm01A", marketplaceId: "EBAY_US", format: "FIXED_PRICE" };
    const read = (answer: () => Response) =>
      readEbaySkuOffers(ebay({ "GET offer?sku=itm01A": answer }).transport, grant, "itm01A");
    await expect(
      read(() =>
        Response.json({ total: 1, offers: [{ ...offer, status: "PUBLISHED", listing: { listingId: "123" } }] }),
      ),
    ).resolves.toEqual([{ offerId: "900", listingId: "123", published: true, managedKind: true }]);
    await expect(
      read(() => Response.json({ errors: [{ errorId: 25713, message: "Not available" }] }, { status: 404 })),
    ).resolves.toEqual([]);
    for (const partial of [{}, { total: 2, offers: [offer] }, { total: 1, offers: [{ ...offer, sku: "other" }] }])
      await expect(read(() => Response.json(partial))).rejects.toMatchObject({ code: "provider-unavailable" });
  });
});
