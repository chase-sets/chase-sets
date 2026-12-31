import { describe, expect, it } from "vitest";
import { englishPrintWithRarity, englishSetIdsOf, type TcgdexPrint } from "./english-print-rarity";

type Facts = Partial<TcgdexPrint>;

const print = (cardId: string, officialCount: number, facts: Facts): TcgdexPrint => ({
  cardId,
  setId: cardId.slice(0, cardId.lastIndexOf("-")),
  localId: cardId.slice(cardId.lastIndexOf("-") + 1),
  officialCount,
  totalCount: 1,
  category: "Pokemon",
  illustrator: null,
  rarity: null,
  hp: null,
  retreat: null,
  attacks: null,
  ...facts,
});

const gothorita: Facts = {
  illustrator: "SIE NANAHARA",
  hp: 90,
  retreat: 1,
  attacks: [
    { cost: ["Colorless"], damage: 20 },
    { cost: ["Psychic", "Colorless"], damage: 40 },
  ],
};
const japanese = (facts: Facts = {}) => print("SV2P-078", 71, { ...gothorita, ...facts });
const english = (cardId = "sv02-213", facts: Facts = {}) =>
  print(cardId, 193, { ...gothorita, rarity: "Illustration rare", ...facts });

describe("the rarity of a Japanese card from the English print of its artwork", () => {
  it("finds the English print", () => {
    const other = english("sv02-214", { illustrator: "Somebody Else", rarity: "Ultra Rare" });
    expect(englishPrintWithRarity(japanese(), [other, english()])?.cardId).toBe("sv02-213");
  });

  it("reads a name or a damage written differently as the same", () => {
    const attacks = [{ cost: ["Water"], damage: "30×" }];
    expect(
      englishPrintWithRarity(japanese({ illustrator: "sie  nanahara", retreat: null, attacks }), [
        english("sv02-213", { retreat: 0, attacks: [{ cost: ["Water"], damage: "30x" }] }),
      ])?.rarity,
    ).toBe("Illustration rare");
  });

  it.each<[string, TcgdexPrint, readonly TcgdexPrint[]]>([
    ["the card has its own rarity", japanese({ rarity: "Rare" }), [english()]],
    ["the card is numbered within the count", print("SV2P-071", 71, gothorita), [english()]],
    ["the card's number is not plain", print("SV2P-TG08", 71, gothorita), [english()]],
    ["the card is a Trainer", japanese({ category: "Trainer" }), [english()]],
    ["the card has no attacks", japanese({ attacks: [] }), [english("sv02-213", { attacks: [] })]],
    ["the card has no illustrator", japanese({ illustrator: null }), [english("sv02-213", { illustrator: null })]],
    ["another attack cost", japanese(), [english("sv02-213", { attacks: [{ cost: [], damage: 20 }] })]],
    ["another HP", japanese(), [english("sv02-213", { hp: 100 })]],
    ["the English print is within its count", japanese(), [english("sv02-083")]],
    ["the matches disagree", japanese(), [english(), english("sv02-250", { rarity: "Ultra Rare" })]],
    ["one match has no rarity", japanese(), [english(), english("sv02-250", { rarity: null })]],
    ["the English rarity is not a shared one", japanese(), [english("sv02-213", { rarity: "Hyper rare" })]],
    ["the English set is incomplete", japanese(), [english("sv02-213", { totalCount: 2 })]],
    ["the English set is not stored", japanese(), []],
    ["the match is in a set that is not this one's", japanese(), [english("sv03-213")]],
    [
      "a Sword & Shield card, whose English print is plain Rare",
      print("S9a-071", 67, gothorita),
      [print("swsh10tg-TG08", 30, { ...gothorita, rarity: "Rare" })],
    ],
  ])("gives none when %s", (_case, card, prints) => {
    expect(englishPrintWithRarity(card, prints)).toBeNull();
  });

  it("needs every English set a Japanese set went into", () => {
    const card = print("SV7a-070", 64, gothorita);
    const match = english("sv08-200");
    expect(englishPrintWithRarity(card, [match])).toBeNull();
    expect(englishPrintWithRarity(card, [match, english("sv07-150", { hp: 60 })])).toBe(match);
  });

  it("knows a card's English sets from its key", () => {
    expect(englishSetIdsOf("SV8a-207:reverse")).toEqual(["sv08.5"]);
    expect(englishSetIdsOf("S9a-071")).toEqual([]);
  });
});
