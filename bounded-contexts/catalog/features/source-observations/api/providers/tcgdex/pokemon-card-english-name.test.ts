import { describe, expect, it } from "vitest";
import provenSpeciesNames from "../../__fixtures__/tcgdex/proven-species-names.json" with { type: "json" };
import { pokemonCardEnglishName } from "./pokemon-card-english-name";
import speciesNames from "./pokemon-species-names.json" with { type: "json" };

const card = (name: string, dexId: readonly number[] | null, category = "Pokemon") => ({ category, name, dexId });
const nameOf = (...given: Parameters<typeof card>) => pokemonCardEnglishName(card(...given))?.text ?? null;

describe("pokemonCardEnglishName", () => {
  it.each([
    ["ニャローテ", 907, "Floragato"],
    ["カプ・コケコ", 785, "Tapu Koko"],
    ["テツノワダチex", 990, "Iron Treads ex"],
    ["リザードンEX", 6, "Charizard EX"],
    ["リザードンGX", 6, "Charizard GX"],
    ["リザードンV", 6, "Charizard V"],
    ["リザードンVMAX", 6, "Charizard VMAX"],
    ["リザードンVSTAR", 6, "Charizard VSTAR"],
    ["カイリューBREAK", 149, "Dragonite BREAK"],
    ["ミュウツーV-UNION", 150, "Mewtwo V-UNION"],
    ["ポリゴンZ", 474, "Porygon-Z"],
    ["カモネギ", 83, "Farfetch'd"],
  ])("names %s from its number and its own suffix", (name, dexId, english) => {
    expect(nameOf(name, [dexId])).toBe(english);
  });

  it.each([
    ["two species", "ピカチュウ&ゼクロムGX", [25, 644]],
    ["two species with one number stated", "ピカチュウ&ゼクロムGX", [25]],
    ["a regional form", "アローラ ダグトリオ", [51]],
    ["a regional form", "パルデア ケンタロス", [128]],
    ["a form that is one word", "ヒートロトム", [479]],
    ["a form that is one word", "ブラックキュレムEX", [646]],
    ["a Mega form", "メガルカリオex", [448]],
    ["an owner", "ナンジャモのカイデン", [940]],
    ["an adjective", "かがやくリザードン", [6]],
    ["an unknown suffix", "リザードンLV.X", [6]],
    ["another species' number", "ニャローテ", [906]],
    ["a longer species name", "ミュウツー", [151]],
    ["a number no species has", "ニャローテ", [0]],
    ["no number", "ニャローテ", []],
    ["no number", "ニャローテ", null],
  ])("gives no name to a card with %s (%s)", (_, name, dexId) => {
    expect(nameOf(name, dexId)).toBeNull();
  });

  it("gives no name to a Trainer, with or without a number", () => {
    expect(nameOf("ミカンのまなざし", null, "Trainer")).toBeNull();
    expect(nameOf("ニャローテ", [907], "Trainer")).toBeNull();
  });

  it.each([null, "ニャローテ", {}, { category: "Pokemon", name: "ニャローテ", dexId: ["907"] }])(
    "gives no name to a record of another shape (%j)",
    (record) => {
      expect(pokemonCardEnglishName(record)).toBeNull();
    },
  );
});

describe("the species list", () => {
  const species = speciesNames.species as unknown as readonly (readonly [number, string, string])[];

  it("has every number from 1 to 1,025 once, with both names", () => {
    expect(species.map(([number]) => number)).toEqual(Array.from({ length: 1_025 }, (_, index) => index + 1));
    expect(species.filter((row) => row.length !== 3 || !row[1].trim() || !row[2].trim())).toEqual([]);
    expect(new Set(species.map(([, japanese]) => japanese)).size).toBe(species.length);
    expect(new Set(species.map(([, , english]) => english)).size).toBe(species.length);
  });

  it("says where it came from and carries its licence", () => {
    expect(speciesNames.source).toContain(speciesNames.commit);
    expect(speciesNames.license).toBe("BSD-3-Clause");
    expect(speciesNames.licenseText.join(" ")).toContain("Redistributions of source code must retain");
  });

  it("agrees with every species TCGdex cards already prove", () => {
    const listed = new Map(species.map((row) => [row[0], row]));
    expect(provenSpeciesNames).toHaveLength(219);
    expect(provenSpeciesNames.map(([number]) => listed.get(number as number))).toEqual(provenSpeciesNames);
  });
});
