import { afterEach, describe, expect, it, vi } from "vitest";
import { withListingNames, type SellerListingNamesReader } from "./activity-listings";

const rows = [{ listingId: "lst_1" }, { listingId: "lst_gone" }, { listingId: "lst_2" }];
const airBalloon = { title: "Air Balloon", subtitle: null, productSummary: "Form: Raw | Condition: Near Mint" };
const untitled = { title: null, subtitle: null, productSummary: null };

describe("the listings a page of repricing activity is about", () => {
  afterEach(() => vi.restoreAllMocks());

  it("names every row in one read of the seller's listings and says which are missing", async () => {
    const readNames = vi.fn<SellerListingNamesReader>(
      async () =>
        new Map<string, typeof airBalloon | typeof untitled>([
          ["lst_1", airBalloon],
          ["lst_2", untitled],
        ]),
    );

    expect(await withListingNames("acc_1", rows, readNames)).toEqual([
      { listingId: "lst_1", listing: { status: "found", ...airBalloon } },
      { listingId: "lst_gone", listing: { status: "missing" } },
      { listingId: "lst_2", listing: { status: "found", ...untitled } },
    ]);
    expect(readNames).toHaveBeenCalledExactlyOnceWith("acc_1", ["lst_1", "lst_gone", "lst_2"]);
  });

  it("reads no names for an empty page", async () => {
    const readNames = vi.fn<SellerListingNamesReader>();
    expect(await withListingNames("acc_1", [], readNames)).toEqual([]);
    expect(readNames).not.toHaveBeenCalled();
  });

  it("keeps the activity without calling a listing missing when the names cannot be read", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const failing: SellerListingNamesReader = async () => {
      throw Object.assign(new Error("synthetic outage"), { code: "42703" });
    };
    const unnamed = rows.map((row) => ({ ...row, listing: { status: "unavailable" } }));

    expect(await withListingNames("acc_1", rows, failing)).toEqual(unnamed);
    expect(warn).toHaveBeenCalledExactlyOnceWith("pricing.repricing-activity.listing-names-read-failed", {
      errorName: "Error",
      errorCode: "42703",
    });
    expect(await withListingNames("acc_1", rows, undefined)).toEqual(unnamed);
  });
});
