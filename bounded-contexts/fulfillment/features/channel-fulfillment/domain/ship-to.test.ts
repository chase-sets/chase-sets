import { describe, expect, it } from "vitest";
import {
  changedShipToFields,
  correctedShipTo,
  identicalShipTo,
  sameShipTo,
  shipToBasis,
  shipToCorrectable,
  usStateCodes,
} from "./ship-to";

const entered = {
  name: "Synthetic Recipient",
  line1: "12 Corrected Ave",
  line2: "Unit 3",
  city: "Chicago",
  state: "il",
  postalCode: "60601-1234",
};
const marketplace = {
  name: "Synthetic Recipient",
  line1: "1 Test St",
  city: "Chicago",
  state: "IL",
  postalCode: "60601",
  country: "US",
};

describe("a corrected ship-to address", () => {
  it("is kept as one-line parts of a US address, without a phone number or anything else sent", () => {
    expect(
      correctedShipTo({ ...entered, name: "  Synthetic \t Recipient ", phone: "5550100", country: "CA", extra: 1 }),
    ).toEqual({
      shipTo: {
        name: "Synthetic Recipient",
        line1: "12 Corrected Ave",
        line2: "Unit 3",
        city: "Chicago",
        state: "IL",
        postalCode: "60601-1234",
        country: "US",
      },
    });
  });

  it("leaves out a second line that was not entered", () => {
    for (const line2 of [undefined, null, "", "   "]) {
      const result = correctedShipTo({ ...entered, line2 });
      expect(result).not.toHaveProperty("invalid");
      expect(result).not.toHaveProperty("shipTo.line2");
    }
  });

  it("names every part that is missing, too long or not text", () => {
    expect(correctedShipTo(null)).toEqual({ invalid: ["name", "line1", "city", "state", "postalCode"] });
    expect(correctedShipTo([entered])).toEqual({ invalid: ["name", "line1", "city", "state", "postalCode"] });
    expect(correctedShipTo({ ...entered, name: " ", line1: 12, line2: "x".repeat(81), city: "c".repeat(51) })).toEqual({
      invalid: ["name", "line1", "line2", "city"],
    });
    expect(correctedShipTo({ ...entered, name: "n".repeat(80), line1: "l".repeat(80) })).toHaveProperty("shipTo");
  });

  it("takes a state, territory or military code the Postal Service uses, and a ZIP code of five digits or five and four", () => {
    for (const state of ["Illinois", "I", "1L", "I L", "ZZ", "XX", "UK", "ON"]) {
      expect(correctedShipTo({ ...entered, state })).toEqual({ invalid: ["state"] });
    }
    // A marketplace order to a territory or a military address gets its label here, so its correction does too.
    for (const state of ["il", "DC", "ak", "HI", "PR", "gu", "VI", "AS", "MP", "AA", "AE", "ap", "FM", "MH", "PW"]) {
      expect(correctedShipTo({ ...entered, state })).toMatchObject({ shipTo: { state: state.toUpperCase() } });
    }
    expect(usStateCodes).toHaveLength(62);
    expect(new Set(usStateCodes).size).toBe(62);
    for (const postalCode of ["6060", "606011234", "60601-12", "6O601", "60601 1234", "K1A 0B1"]) {
      expect(correctedShipTo({ ...entered, postalCode })).toEqual({ invalid: ["postalCode"] });
    }
    expect(correctedShipTo({ ...entered, postalCode: " 60601 " })).toMatchObject({ shipTo: { postalCode: "60601" } });
  });

  it("refuses text that is not well-formed Unicode, which the database would reject by quoting it", () => {
    // Half of a surrogate pair on its own, at the start, in the middle and at the end.
    for (const broken of ["\uD83D12 Corrected Ave", "12 Corrected\uDC00 Ave", "12 Corrected Ave\uD83D"]) {
      expect(correctedShipTo({ ...entered, line1: broken })).toEqual({ invalid: ["line1"] });
    }
    expect(correctedShipTo({ ...entered, name: "\uDE00\uD83D", city: "Chi\uD800cago" })).toEqual({
      invalid: ["name", "city"],
    });
    // A whole pair is ordinary text.
    const paired = correctedShipTo({ ...entered, name: "Synthetic \uD83D\uDE00 Recipient" });
    expect(paired).toMatchObject({ shipTo: { name: "Synthetic \uD83D\uDE00 Recipient" } });
  });

  it("tells the same correction from one that differs in any part as kept", () => {
    const kept = (correctedShipTo(entered) as { shipTo: Parameters<typeof identicalShipTo>[0] }).shipTo!;
    expect(identicalShipTo(kept, { ...kept })).toBe(true);
    expect(identicalShipTo(null, null)).toBe(true);
    expect(identicalShipTo(kept, null)).toBe(false);
    expect(identicalShipTo(null, kept)).toBe(false);
    expect(identicalShipTo(kept, { ...kept, line1: "12 CORRECTED AVE" })).toBe(false);
    const { line2, ...without } = kept;
    expect(line2).toBe("Unit 3");
    expect(identicalShipTo(kept, without)).toBe(false);
    expect(identicalShipTo(without, { ...without })).toBe(true);
  });

  it("refuses a control character that is not spacing", () => {
    expect(correctedShipTo({ ...entered, line1: "12 Corrected\u0000Ave" })).toEqual({ invalid: ["line1"] });
    expect(correctedShipTo({ ...entered, line1: "12 Corrected\nAve" })).toMatchObject({
      shipTo: { line1: "12 Corrected Ave" },
    });
  });
});

describe("comparing a correction with the marketplace's address", () => {
  it("treats case and spacing as the same address, and any other part as a change", () => {
    const same = { ...marketplace, line1: " 1  test st", city: "CHICAGO", country: "US" as const };
    expect(sameShipTo(marketplace, same)).toBe(true);
    expect(changedShipToFields(marketplace, same)).toEqual([]);

    const moved = { ...marketplace, line1: "12 Corrected Ave", line2: "Unit 3", country: "US" as const };
    expect(sameShipTo(marketplace, moved)).toBe(false);
    expect(changedShipToFields(marketplace, moved)).toEqual(["line1", "line2"]);
  });

  it("names a marketplace address by a value that changes with any part of it and holds none of it", () => {
    const basis = shipToBasis(marketplace);
    expect(basis).toMatch(/^[0-9a-f]{64}$/);
    expect(shipToBasis({ ...marketplace, line1: "1 TEST ST " })).toBe(basis);
    expect(shipToBasis({ ...marketplace, postalCode: "60602" })).not.toBe(basis);
    expect(shipToBasis({ ...marketplace, name: "Another Recipient" })).not.toBe(basis);
  });
});

describe("which orders' addresses can be corrected here", () => {
  it("is an order whose address the seller's own read holds and whose label is bought here", () => {
    expect(shipToCorrectable({ providerKey: "tcgplayer", label: "tracked" })).toBe(true);
    expect(shipToCorrectable({ providerKey: "tcgplayer" })).toBe(true);
    expect(shipToCorrectable({ providerKey: "tcgplayer", label: "channel" })).toBe(false);
    expect(shipToCorrectable({ providerKey: "ebay", label: "tracked" })).toBe(false);
  });
});
