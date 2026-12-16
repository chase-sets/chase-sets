import { describe, expect, it } from "vitest";
import { scaleOunces } from "../deployables/corten-pilot/marketplace/src/views/postage_page.js";

// The seller marketplace's USB scale reading (deployables/corten-pilot), checked here because the
// Corten pilot has no unit lane for its browser scripts. A weight is never understated: a letter
// read just over 3.5 oz must stay over it, or it would be bought as a letter.
const GRAM = 2;
const OUNCE = 11;
const POUND = 12;

describe("USB scale readings in ounces", () => {
  it("rounds any excess up to the next tenth", () => {
    expect(scaleOunces(9923, -2, GRAM)).toBe(3.6); // 99.23 g = 3.500235 oz
    expect(scaleOunces(9922, -2, GRAM)).toBe(3.5); // 99.22 g = 3.4998 oz
    expect(scaleOunces(351, -2, OUNCE)).toBe(3.6);
  });

  it("keeps an exact reading, whatever floating point makes of it", () => {
    expect(scaleOunces(35, -1, OUNCE)).toBe(3.5);
    expect(scaleOunces(3, -1, OUNCE)).toBe(0.3);
    expect(scaleOunces(1, 0, POUND)).toBe(16);
  });

  it("reads an empty scale as nothing and an unknown unit as no reading", () => {
    expect(scaleOunces(0, 0, OUNCE)).toBe(0);
    expect(scaleOunces(5, 0, 99)).toBeNull();
  });
});
