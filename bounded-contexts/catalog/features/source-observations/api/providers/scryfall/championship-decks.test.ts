import { describe, expect, it, vi } from "vitest";

import {
  createMtgjsonProviderAdapter,
  MTGJSON_MTG_SET_REFERENCE_DATA_UNIT_KEY as mtgjsonSets,
  MTGJSON_MTG_SINGLE_CARD_REFERENCE_DATA_UNIT_KEY as mtgjsonCards,
} from "../mtgjson/adapter";
import { createScryfallProviderAdapter, SCRYFALL_MTG_SINGLE_CARD_REFERENCE_DATA_UNIT_KEY as unitKey } from "./adapter";
import deckCards from "./championship-deck-cards.json" with { type: "json" };
import { championshipDeckOfCard, championshipDecksOf } from "./championship-decks";

const yearsSets = ["ptc", "wc97", "wc98", "wc99", "wc00", "wc01", "wc02", "wc03", "wc04"];
const decks = yearsSets.flatMap((set) => championshipDecksOf(set));
const bySet = "https://api.scryfall.com/cards/search?q=set%3Awc99&unique=prints";

const card = (id: string, collector_number: string, given: object = {}) => ({
  ...{ id, name: `Card ${id}`, set: "wc99", set_id: "set-wc99", set_name: "World Championship Decks 1999" },
  ...{ collector_number, finishes: ["nonfoil"], tcgplayer_id: 1000, ...given },
});
const sent = [
  card("a", "ml347a", { tcgplayer_id: 1 }),
  card("b", "mlp121", { tcgplayer_id: 2 }),
  card("c", "ml12sb", { tcgplayer_id: 3 }),
  ...[card("d", "ml0a"), card("e", "ml0b"), card("f", "0"), card("g", "00a")],
];

function adapterOver(answers: Readonly<Record<string, unknown>>) {
  const fetch = vi.fn<typeof globalThis.fetch>(async (input) => {
    const answer = answers[String(input)];
    return answer ? Response.json(answer) : new Response(null, { status: 404 });
  });
  const adapter = createScryfallProviderAdapter({ fetch });
  const imported = async (values: Readonly<Record<string, string>>) => {
    const payloads = [];
    const plan = await adapter.planImport({ unitKey, scopeKey: "set", values });
    for await (const payload of adapter.fetchPayloads(plan)) payloads.push(payload);
    return { plan, payloads };
  };
  return { adapter, fetch, imported };
}

describe("the decks of the Magic World Championships", () => {
  it("has the 40 decks of the nine sets, each with a code and a name of its own", () => {
    expect(yearsSets.map((set) => championshipDecksOf(set).length)).toEqual([8, 4, 4, 4, 4, 4, 4, 4, 4]);
    expect(new Set(decks.map((deck) => deck.code)).size).toBe(40);
    expect(new Set(decks.map((deck) => deck.name)).size).toBe(40);
    // Scryfall's set codes are letters and digits only, so none can be a deck's.
    for (const deck of decks) expect(deck.code).toMatch(/^[a-z0-9]+-[a-z]+$/u);
    expect(championshipDecksOf("tsp")).toEqual([]);
  });

  it.each([
    ["wc97", "jk352", "World Championship Decks 1997: Janosch K\u00fchn, Red-White-Blue Speed Control"],
    ["wc97", "js122sb", "World Championship Decks 1997: Jakub \u0160lemr, Prismatic Black Aggro"],
    ["wc99", "ml347a", "World Championship Decks 1999: Matt Linde, Mono-Green Stompy"],
    ["wc99", "mlp121", "World Championship Decks 1999: Mark Le Pine, Sped Red"],
    ["wc01", "ar128", "World Championship Decks 2001: Antoine Ruel, Blue-Black-Red Nether-Go"],
    ["ptc", "bl16csb", "Pro Tour Collector Set 1996: Bertrand Lestree, Finalist"],
  ])("finds the deck of %s %s", (set, number, name) => {
    expect(championshipDeckOfCard(set, number)?.name).toBe(name);
  });

  // One card of each deck as Scryfall numbers it, with the player its bio names. The decks of 1996 have no bios.
  it("has each deck under its own player", () => {
    const found = deckCards.map(([set, number]) => championshipDeckOfCard(set, number));
    expect(found.map((deck) => deck?.code)).toEqual(deckCards.map(([, , code]) => code));
    expect(new Set(found).size).toBe(40);
    for (const [at, [, , , player]] of deckCards.entries()) expect(found[at]?.name).toContain(`: ${player}, `);
  });

  it("knows no deck for bios, deck lists, blank cards, adverts and cards of other sets", () => {
    for (const number of ["jk0a", "jk0b", "0", "00", "00a", "xx12", undefined])
      expect(championshipDeckOfCard("wc97", number)).toBeUndefined();
    expect(championshipDeckOfCard("tsp", "jk352")).toBeUndefined();
  });

  it("imports one deck with its sideboard, and keeps each card's number, key and TCGplayer product", async () => {
    const { fetch, imported } = adapterOver({ [bySet]: { data: sent, has_more: false } });
    const { plan, payloads } = await imported({ setName: "wc99-ml" });
    expect(plan).toMatchObject({ planKey: "scryfall:card:set:wc99-ml", scope: { values: { setCode: "wc99-ml" } } });
    expect(fetch.mock.calls.map(([url]) => String(url))).toEqual([bySet]);
    const name = "World Championship Decks 1999: Matt Linde, Mono-Green Stompy";
    const own = { set: "wc99-ml", set_id: "wc99-ml", set_name: name };
    expect(payloads.map(({ externalKey, payload }) => [externalKey, payload])).toEqual([
      ["card:a", { kind: "single-card", card: { ...sent[0], ...own } }],
      ["card:c", { kind: "single-card", card: { ...sent[2], ...own } }],
    ]);
  });

  it("refuses a whole year before it asks Scryfall, and lists its decks", async () => {
    const { adapter, fetch, imported } = adapterOver({});
    const refusal =
      "World Championship Decks 1999 (wc99) is imported one deck at a time, because each deck is a set of its own. " +
      "Choose one of wc99-js, wc99-kb, wc99-mlp, wc99-ml.";
    await expect(imported({ setCode: "WC99" })).rejects.toThrow(refusal);
    const cards = { unitKey, optionKind: "cards", parentValues: { setCode: "wc99" } };
    await expect(adapter.listOptions(cards)).rejects.toThrow(refusal);
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each(['"wc97"', "wc97,ptc", "(wc97)", "wc97-xx", "Time Spiral"])(
    "refuses %s, which is no set code, before it asks Scryfall",
    async (setName) => {
      const { adapter, fetch, imported } = adapterOver({});
      const refusal = `'${setName}' is not a Scryfall set code.`;
      await expect(imported({ setName })).rejects.toThrow(refusal);
      const cards = { unitKey, optionKind: "cards", parentValues: { setCode: setName } };
      await expect(adapter.listOptions(cards)).rejects.toThrow(refusal);
      expect(fetch).not.toHaveBeenCalled();
    },
  );

  it("records nothing of another set whose answer has a card of a year", async () => {
    const url = "https://api.scryfall.com/cards/search?q=set%3Atsp&unique=prints";
    const data = [card("t", "1", { set: "tsp" }), card("a", "ml347a")];
    const { imported } = adapterOver({ [url]: { data, has_more: false } });
    await expect(imported({ setCode: "tsp" })).rejects.toThrow("World Championship Decks 1999 (wc99) is imported one");
  });

  it("places a card asked for by its id in its deck, and refuses what is no card of one", async () => {
    const url = "https://api.scryfall.com/cards/";
    const { imported } = adapterOver({ [url + "b"]: sent[1], [url + "d"]: sent[3] });
    const { payloads } = await imported({ cardId: "b" });
    expect(payloads).toMatchObject([{ externalKey: "card:b", payload: { card: { set: "wc99-mlp" } } }]);
    await expect(imported({ cardId: "d" })).rejects.toThrow("a player's bio, a deck list, a blank card or an advert");
  });

  it("offers only a deck's own cards", async () => {
    const { adapter } = adapterOver({ [bySet]: { data: sent, has_more: false } });
    const offered = await adapter.listOptions({
      ...{ unitKey, optionKind: "cards", parentValues: { setCode: "wc99-mlp" } },
    });
    expect(offered.items.map(({ value, label }) => [value, label])).toEqual([["b", "Card b - WC99-MLP - mlp121"]]);
  });
});

describe("MTGJSON's sets of the decks", () => {
  const refusal =
    "MTGJSON keeps World Championship Decks 1997 (wc97) in one set, but here each deck is a set of its own. " +
    "Import its decks from Scryfall: wc97-js, wc97-jk, wc97-pm, wc97-sg.";
  const year = { code: "WC97", name: "World Championship Decks 1997", cards: [{ uuid: "u1", number: "jk352" }] };
  const over = () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () => Response.json({ data: year }));
    const adapter = createMtgjsonProviderAdapter({ fetch });
    const imported = async (unit: typeof mtgjsonCards, values: Readonly<Record<string, string>>) => {
      const payloads = [];
      const plan = await adapter.planImport({ unitKey: unit, scopeKey: "set", values });
      for await (const payload of adapter.fetchPayloads(plan)) payloads.push(payload);
      return payloads;
    };
    return { adapter, fetch, imported };
  };

  it.each<Readonly<Record<string, string>>>([
    { setName: "WC97" },
    { setCode: " wc97 " },
    { setCode: "WC97-JK" },
    { setCode: "WC97", uuid: "u1" },
  ])("gives no cards for %o, and is not asked", async (values) => {
    const { fetch, imported } = over();
    await expect(imported(mtgjsonCards, values)).rejects.toThrow(refusal);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("gives no cards of any of the nine, and still gives each as a set", async () => {
    const { adapter, imported } = over();
    for (const setCode of yearsSets.map((set) => set.toUpperCase())) {
      const plan = (unit: typeof mtgjsonCards) =>
        adapter.planImport({ unitKey: unit, scopeKey: "set", values: { setCode } });
      await expect(plan(mtgjsonCards)).rejects.toThrow("Import its decks from Scryfall");
      await expect(plan(mtgjsonSets)).resolves.toMatchObject({ planKey: `mtgjson:set:${setCode}` });
    }
    await expect(imported(mtgjsonSets, { setCode: "WC97" })).resolves.toMatchObject([{ externalKey: "set:WC97" }]);
  });

  it("gives no cards where the file of another set turns out to be a year's", async () => {
    await expect(over().imported(mtgjsonCards, { setCode: "TSP" })).rejects.toThrow(refusal);
  });
});
