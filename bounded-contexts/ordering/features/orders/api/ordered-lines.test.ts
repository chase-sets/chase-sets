import { describe, expect, it } from "vitest";
import { orderedCheckoutLines } from "./ordered-lines";

const asked = (lineKey: string, listingId: string | null, quantity = 1, productId = "p") => ({
  lineKey,
  listingId,
  quantity,
  productId,
});
const ordered = (listingId: string, quantity = 1, productId = "p") => ({ listingId, quantity, productId });

const held = (lineKey: string, quantity = 1) => ({ lineKey, quantity });

describe("the lines a checkout's orders hold", () => {
  it("names every line in the order it was asked for", () => {
    expect(
      orderedCheckoutLines(
        [asked("a", null), asked("b", "lst_1"), asked("c", null, 1, "q")],
        [ordered("lst_1", 2), ordered("lst_2", 1, "q")],
      ),
    ).toEqual([held("a"), held("b"), held("c")]);
  });

  it("leaves out the line of a listing that was not ordered, though its product was", () => {
    expect(orderedCheckoutLines([asked("a", "lst_1"), asked("b", "lst_2")], [ordered("lst_1")])).toEqual([held("a")]);
  });

  it("gives a chosen listing its copies before a line that takes any listing", () => {
    expect(orderedCheckoutLines([asked("any", null), asked("chosen", "lst_1")], [ordered("lst_1")])).toEqual([
      held("chosen"),
    ]);
  });

  it("counts the copies of a line that was ordered in part", () => {
    expect(orderedCheckoutLines([asked("a", null, 3), asked("b", null, 1)], [ordered("lst_1", 2)])).toEqual([
      held("a", 2),
    ]);
  });

  it("adds up the copies of one listing in several orders", () => {
    expect(orderedCheckoutLines([asked("a", "lst_1", 3)], [ordered("lst_1", 2), ordered("lst_1", 1)])).toEqual([
      held("a", 3),
    ]);
  });
});
