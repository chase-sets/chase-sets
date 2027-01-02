import { describe, expect, it } from "vitest";
import { isKnownPictureUrl } from "../picture-hosts";
import { isPrintPicture, printPicture } from "./print-pictures";
import prints from "./scrydex-print-pictures.json" with { type: "json" };

describe("pictures of single prints", () => {
  const charizard = (variantKey: string, languageCode = "en") =>
    printPicture({ setId: "base1", number: "4", variantKey, languageCode });
  const at = (file: string) => `https://images.scrydex.com/pokemon/${file}/large`;

  it("names the print's own, the card's where that shows it, or the one most like it", () => {
    expect(charizard("holofoil")).toEqual({ url: at("base1-4u"), isOfThisPrint: true });
    expect(charizard("shadowless", "EN")).toEqual({ url: at("base1-4s"), isOfThisPrint: true });
    expect(charizard("1st-edition")).toEqual({ url: null, isOfThisPrint: true });
    expect(charizard("1999-2000-print")).toEqual({ url: at("base1-4u"), isOfThisPrint: false });
  });

  it("names none for another variant, another card, another set or another language", () => {
    expect(charizard("reverse-holo")).toBeNull();
    expect(charizard("holofoil", "de")).toBeNull();
    expect(printPicture({ setId: "base1", number: "400", variantKey: "holofoil", languageCode: "en" })).toBeNull();
    expect(printPicture({ setId: "base2", number: "4", variantKey: "holofoil", languageCode: "en" })).toBeNull();
  });

  it("lists only files that Catalog may ask for", () => {
    for (const [setId, cards] of Object.entries(prints))
      for (const [number, variants] of Object.entries(cards))
        for (const variantKey of Object.keys(variants)) {
          const url = printPicture({ setId, number, variantKey, languageCode: "en" })?.url;
          if (url === null) continue;
          expect(isPrintPicture(url), `${setId} ${number} ${variantKey}`).toBe(true);
          expect(isKnownPictureUrl("tcgdex", url!), url).toBe(true);
        }
  });
});
