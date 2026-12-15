import { describe, expect, it } from "vitest";
import {
  completesChannelSkuReviewLook,
  continuesChannelSkuReviewLook,
  partitionHeldChannelSkus,
  type ChannelSkuReviewLook,
} from "../domain/review-look";

const scope = { accountId: "acc_seller", actorId: "usr_1", assertionRevision: 2 };
const look = (over: Partial<ChannelSkuReviewLook> = {}): ChannelSkuReviewLook => ({
  lookId: "look_1",
  ...scope,
  seen: { "7002001": 1, "7002002": 1 },
  pageCursor: null,
  nextCursor: "7002002",
  ...over,
});

describe("a reviewer's look through the listings held on the form question", () => {
  it("continues only the reviewer's own look, page by page from the first, under the same statement", () => {
    expect(continuesChannelSkuReviewLook(look(), scope, "7002002")).toBe(true);
    // The latest page again, as an answer redraws it.
    expect(continuesChannelSkuReviewLook(look({ pageCursor: "7002002", nextCursor: null }), scope, "7002002")).toBe(
      true,
    );
    // Another manager's link to the last page, a skipped page, a changed statement or no look start nothing.
    expect(continuesChannelSkuReviewLook(look(), { ...scope, actorId: "usr_2" }, "7002002")).toBe(false);
    expect(continuesChannelSkuReviewLook(look(), { ...scope, accountId: "acc_other" }, "7002002")).toBe(false);
    expect(continuesChannelSkuReviewLook(look(), scope, "7002004")).toBe(false);
    expect(continuesChannelSkuReviewLook(look(), { ...scope, assertionRevision: 3 }, "7002002")).toBe(false);
    expect(continuesChannelSkuReviewLook(null, scope, "7002002")).toBe(false);
  });

  it("is complete only for its reviewer, under its statement, once the last page was shown", () => {
    const done = look({ pageCursor: "7002002", nextCursor: null });
    expect(completesChannelSkuReviewLook(done, scope)).toBe(true);
    expect(completesChannelSkuReviewLook(look(), scope)).toBe(false);
    expect(completesChannelSkuReviewLook(done, { ...scope, actorId: "usr_2" })).toBe(false);
    expect(completesChannelSkuReviewLook(done, { ...scope, assertionRevision: 3 })).toBe(false);
    expect(completesChannelSkuReviewLook(null, scope)).toBe(false);
  });
});

describe("splitting the held listings for a raw answer", () => {
  const held = [
    { skuId: "7002001", revision: 1, ignored: false },
    { skuId: "7002002", revision: 2, ignored: false },
    { skuId: "7002003", revision: 1, ignored: false },
    { skuId: "7002004", revision: 1, ignored: true },
  ];

  it("confirms only what the reviewer was shown, unchanged, and asks about the rest by themselves", () => {
    // 7002002 changed after it was shown; 7002003 was never shown.
    expect(partitionHeldChannelSkus(held, { "7002001": 1, "7002002": 1, "7002004": 1 })).toEqual({
      confirm: ["7002001"],
      ask: ["7002002", "7002003"],
    });
  });

  it("never moves a listing the seller set aside, for either raw answer", () => {
    expect(partitionHeldChannelSkus(held, null)).toEqual({ confirm: ["7002001", "7002002", "7002003"], ask: [] });
    expect(partitionHeldChannelSkus(held, { "7002004": 1 }).confirm).not.toContain("7002004");
  });
});
