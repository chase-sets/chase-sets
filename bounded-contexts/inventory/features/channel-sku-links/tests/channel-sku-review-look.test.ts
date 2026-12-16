import { describe, expect, it } from "vitest";
import {
  completesChannelSkuReviewLook,
  continuesChannelSkuReviewLook,
  partitionHeldChannelSkus,
  recordChannelSkuReviewPage,
  type ChannelSkuReviewLook,
} from "../domain/review-look";

const scope = { accountId: "acc_seller", actorId: "usr_1", assertionRevision: 2 };
const look = (over: Partial<ChannelSkuReviewLook> = {}): ChannelSkuReviewLook => ({
  lookId: "look_1",
  ...scope,
  seen: { "7002001": 1, "7002002": 1 },
  nextCursor: "7002002",
  ...over,
});
/** A page of one listing each, as the held list shows it with a page size of one. */
const page = (cursor: string | null, sku: string, last = false) => ({
  cursor,
  seen: { [sku]: 1 },
  nextCursor: last ? null : sku,
});

describe("a reviewer's look through the listings held on the form question", () => {
  it("continues only the reviewer's own look, from a listing it showed them, under the same statement", () => {
    expect(continuesChannelSkuReviewLook(look(), scope, "7002002")).toBe(true);
    // A page again (Back, or a redraw after an answer), and the first page again.
    expect(continuesChannelSkuReviewLook(look(), scope, "7002001")).toBe(true);
    expect(continuesChannelSkuReviewLook(look(), scope, null)).toBe(true);
    // Another manager's link to the last page, a skipped page, a changed statement or no look continue nothing.
    expect(continuesChannelSkuReviewLook(look(), { ...scope, actorId: "usr_2" }, "7002002")).toBe(false);
    expect(continuesChannelSkuReviewLook(look(), { ...scope, accountId: "acc_other" }, "7002002")).toBe(false);
    expect(continuesChannelSkuReviewLook(look(), scope, "7002004")).toBe(false);
    expect(continuesChannelSkuReviewLook(look(), { ...scope, assertionRevision: 3 }, "7002002")).toBe(false);
    expect(continuesChannelSkuReviewLook(null, scope, "7002002")).toBe(false);
  });

  it("never costs the reviewer their progress when they read the first page or an earlier page again", () => {
    let current = recordChannelSkuReviewPage(null, scope, page(null, "7002001"), "look_1")!;
    current = recordChannelSkuReviewPage(current, scope, page("7002001", "7002002"), "look_2")!;
    // A hover, Back or "Check again" reads the first page again: the same look, as far as it reached.
    const again = recordChannelSkuReviewPage(current, scope, page(null, "7002001"), "look_3")!;
    expect(again).toMatchObject({ lookId: "look_1", nextCursor: "7002002" });
    expect(recordChannelSkuReviewPage(again, scope, page("7002001", "7002002"), "look_4")).toMatchObject({
      lookId: "look_1",
      nextCursor: "7002002",
    });
    const done = recordChannelSkuReviewPage(again, scope, page("7002002", "7002003", true), "look_5")!;
    expect(completesChannelSkuReviewLook(done, scope)).toBe(true);
    // Once complete, reading any page again keeps it complete.
    for (const read of [page(null, "7002001"), page("7002001", "7002002")])
      expect(completesChannelSkuReviewLook(recordChannelSkuReviewPage(done, scope, read, "look_6"), scope)).toBe(true);
    expect(done.seen).toEqual({ "7002001": 1, "7002002": 1, "7002003": 1 });
  });

  it("is no longer complete once a page shows the list goes on past the last listing it showed", () => {
    // Three listings were seen to the end; four more were held after, so the first page is now full.
    const done = look({ seen: { "7002001": 1, "7002002": 1, "7002003": 1 }, nextCursor: null });
    const grown = { cursor: null, seen: { "7002001": 1, "7002002": 1, "7002003": 1, "7002004": 1, "7002005": 1 } };
    const again = recordChannelSkuReviewPage(done, scope, { ...grown, nextCursor: "7002005" }, "x")!;
    expect(again.nextCursor).toBe("7002005");
    expect(completesChannelSkuReviewLook(again, scope)).toBe(false);
    // Reading on to the end completes it again.
    const end = recordChannelSkuReviewPage(again, scope, page("7002005", "7002007", true), "x")!;
    expect(completesChannelSkuReviewLook(end, scope)).toBe(true);
    // A full page that ends at or before the last listing it showed says nothing new.
    expect(recordChannelSkuReviewPage(done, scope, page(null, "7002002"), "x")!.nextCursor).toBeNull();
    expect(recordChannelSkuReviewPage(done, scope, page("7002002", "7002003"), "x")!.nextCursor).toBeNull();
  });

  it("starts a look only from the first page, and leaves a look as it was for a page it cannot continue", () => {
    expect(recordChannelSkuReviewPage(null, scope, page("7002002", "7002003", true), "look_1")).toBeNull();
    expect(recordChannelSkuReviewPage(look(), scope, page("7002003", "7002004", true), "look_2")).toBeNull();
    // Another reviewer's look, or one under an older statement, is not theirs: the first page starts their own.
    expect(
      recordChannelSkuReviewPage(look({ assertionRevision: 1 }), scope, page(null, "7002001"), "look_3"),
    ).toMatchObject({ lookId: "look_3", seen: { "7002001": 1 }, nextCursor: "7002001" });
    expect(
      recordChannelSkuReviewPage(look({ actorId: "usr_2" }), scope, page("7002002", "7002003", true), "look_4"),
    ).toBeNull();
  });

  it("is complete only for its reviewer, under its statement, once the last page was shown", () => {
    const done = look({ nextCursor: null });
    expect(completesChannelSkuReviewLook(done, scope)).toBe(true);
    expect(completesChannelSkuReviewLook(look(), scope)).toBe(false);
    expect(completesChannelSkuReviewLook(done, { ...scope, actorId: "usr_2" })).toBe(false);
    expect(completesChannelSkuReviewLook(done, { ...scope, assertionRevision: 3 })).toBe(false);
    expect(completesChannelSkuReviewLook(null, scope)).toBe(false);
  });

  it("orders SKUs as the list does, shortest first, so a longer id is further on", () => {
    const short = look({ seen: { "999": 1 }, nextCursor: "999" });
    expect(recordChannelSkuReviewPage(short, scope, page("999", "1000"), "x")!.nextCursor).toBe("1000");
    expect(recordChannelSkuReviewPage(look({ nextCursor: "1000" }), scope, page(null, "999"), "x")!.nextCursor).toBe(
      "1000",
    );
  });
});

describe("splitting the held listings for a raw answer", () => {
  const held = [
    { skuId: "7002001", revision: 1, ignored: false },
    { skuId: "7002002", revision: 2, ignored: false },
    { skuId: "7002003", revision: 1, ignored: false },
    { skuId: "7002004", revision: 1, ignored: true },
  ];

  it("confirms only what the reviewer was shown, unchanged, asks about what changed, and names what they never saw", () => {
    // 7002002 changed after it was shown; 7002003 was never shown, so the answer is refused.
    expect(partitionHeldChannelSkus(held, { "7002001": 1, "7002002": 1, "7002004": 1 })).toEqual({
      confirm: ["7002001"],
      ask: ["7002002"],
      unseen: ["7002003"],
    });
  });

  it("never moves a listing the seller set aside, for either raw answer", () => {
    expect(partitionHeldChannelSkus(held, null)).toEqual({
      confirm: ["7002001", "7002002", "7002003"],
      ask: [],
      unseen: [],
    });
    expect(partitionHeldChannelSkus(held, { "7002004": 1 }).confirm).not.toContain("7002004");
  });
});
