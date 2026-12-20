import { describe, expect, it } from "vitest";
import { isTcgplayerCustomListingId, normalizeTcgplayerExportRow } from "./live-export";

describe("TCGplayer Live export row identifiers", () => {
  it.each(["C-0", "C-12345"])("recognizes seller custom listing id %s without treating it as a SKU", (id) => {
    expect(isTcgplayerCustomListingId(id)).toBe(true);
    expect(normalizeTcgplayerExportRow({ "TCGplayer Id": id })).toEqual({ kind: "custom", id });
  });

  it.each(["C-", "C-x", "c-1", "X-1", "0"])("refuses malformed or non-SKU id %s", (id) => {
    expect(isTcgplayerCustomListingId(id)).toBe(false);
    expect(normalizeTcgplayerExportRow({ "TCGplayer Id": id })).toEqual({ kind: "refused", reason: "invalid-input" });
  });
});
