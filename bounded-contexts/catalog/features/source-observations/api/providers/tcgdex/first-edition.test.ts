import { describe, expect, it } from "vitest";
import { tcgdexCardReferencesByVariant, tcgdexCardVariants } from "./card-variants";
import { importJapaneseCard, japaneseCards } from "./first-edition.test-support";
import { tcgdexPokemonTcgProviderProfile as profile } from "./profiles";

const labels = (card: Parameters<typeof tcgdexCardVariants>[1]) =>
  tcgdexCardVariants(profile, card).map(({ displayName, isPrimaryImage }) => displayName + (isPrimaryImage ? "*" : ""));

describe("the 1st Edition of a Japanese card", () => {
  it.each(["E1-001", "E5-001", "ADV1-001", "E2-010"] as const)(
    "is one print of %s beside the ordinary one, which keeps the card's own key",
    async (id) => {
      const observations = await importJapaneseCard(id);

      const record = id.toLowerCase().replace("-", "_");
      expect(
        observations.map(({ observationId, externalKey, normalized }) => [
          observationId,
          externalKey,
          normalized.cardVariantLabel,
        ]),
      ).toEqual([
        [`tcgdex_ja_${record}`, id, "Standard Set"],
        [`tcgdex_ja_${record}_1st_edition`, `${id}:1st-edition`, "1st Edition"],
      ]);
      // Both keep TCGdex's own marks.
      expect(observations[0]?.normalized.variants).toEqual(japaneseCards[id].variants);
    },
  );

  it("is not made up for a card TCGdex lists without the stamp", async () => {
    const observations = await importJapaneseCard("E2-003");

    expect(observations.map(({ externalKey }) => externalKey)).toEqual(["E2-003"]);
  });

  const normal = { firstEdition: false, normal: true };
  const plain = { type: "normal", size: "standard" };

  it.each([
    ["an error print", { ...plain, stamp: ["1st-edition-error"] }],
    ["another stamp", { ...plain, stamp: ["1st-movie"] }],
    ["a second stamp", { ...plain, stamp: ["1st edition", "staff"] }],
    ["another foil", { ...plain, stamp: ["1st edition"], foil: "cosmos" }],
    ["another size", { ...plain, stamp: ["1st edition"], size: "jumbo" }],
  ])("is not read from %s", (_what, detail) => {
    expect(labels({ variants: normal, variants_detailed: [plain, detail] })).toEqual(["Standard Set*"]);
  });

  it("never takes the card's own key, whatever else TCGdex leaves out", () => {
    const details = [{ ...plain, stamp: ["1st Edition"] }];
    expect(labels({ variants: normal, variants_detailed: details })).toEqual(["Standard Set*", "1st Edition"]);
    expect(labels({ variants_detailed: details })).toEqual(["Standard Set*", "1st Edition"]);
  });

  it.each([true, false])("shares the card's products the same way whether the mark is %s", (firstEdition) => {
    const source = japaneseCards["ADV1-001"];
    const card = { ...source, variants: { ...source.variants, firstEdition } };
    const cardVariants = tcgdexCardVariants(profile, card);
    const references = tcgdexCardReferencesByVariant({ profile, card, cardVariants, languageCode: "ja" });
    // Cardmarket does not tell the editions apart, so its product names neither.
    expect([...references]).toEqual([
      ["standard", [{ providerKey: "tcgplayer", externalKey: "product:613042" }]],
      ["1st-edition", [{ providerKey: "tcgplayer", externalKey: "product:613042:1st-edition" }]],
    ]);
  });

  it("keeps both prints of a card TCGdex details only with the stamp", () => {
    // TCGdex BW8a-001.
    const details = [{ ...plain, stamp: ["1st-edition"] }];
    const marked = { firstEdition: true, normal: true };
    expect(labels({ variants: marked, variants_detailed: details })).toEqual(["Standard Set*", "1st Edition"]);
  });
});
