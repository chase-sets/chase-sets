import { afterEach, describe, expect, it, vi } from "vitest";
import type { ChannelFulfillmentRecordSnapshot } from "@chase-sets/event-core/public-event-payloads";
import type { ChannelPickPorts } from "../api/pick-contract";
import { listedCard, readSlipLines } from "../read-model/card-details";
import { accepted, unlinkedLine } from "./fixtures";

const record = (lines: unknown[], channelFulfillmentRecordId = "cfr_1") =>
  ({ ...accepted, channelFulfillmentRecordId, lines }) as unknown as ChannelFulfillmentRecordSnapshot;

describe("what a packing slip says a card is", () => {
  afterEach(() => vi.restoreAllMocks());

  it("splits an unlinked card's title only when its set and number are certain", () => {
    const listing = { condition: "Near Mint", singleCard: true };
    const card = (itemTitle: string, singleCard = true) =>
      listedCard({ itemTitle, listing: { ...listing, singleCard } });
    expect(card("Umbreon · Neo Discovery · 13/75")).toEqual({
      itemTitle: "Umbreon",
      setName: "Neo Discovery",
      number: "13/75",
    });
    for (const [title, singleCard] of [
      ["Umbreon · 13/75", true],
      ["Umbreon · Dark · Neo Discovery · 13/75", true],
      ["Umbreon (Oversized) · Neo Discovery · 13/75", false],
      ["TCGplayer 204", false],
    ] as const)
      expect(card(title, singleCard)).toEqual({ itemTitle: title, setName: null, number: null });
  });

  it("asks once for each card, and leaves out what nobody recorded or confirmed", async () => {
    const line = accepted.lines[0]!;
    const sealed = { ...line, productId: "prod_box", itemTitle: "Booster Box" };
    const slab = { ...line, productId: "prod_slab", itemTitle: "Charizard" };
    const unproven = { ...line, catalogItemId: "cat_unproven", productId: "prod_unproven", itemTitle: "Unproven" };
    const gone = { ...line, catalogItemId: "cat_gone", productId: "prod_gone", itemTitle: "Gone" };
    const facts: Record<string, object> = {
      prod_1: { condition: "Near Mint", printing: null, language: null, setName: "Jungle", number: "60/64" },
      prod_box: { condition: "", printing: "", language: "English", setName: "Jungle", number: null },
      prod_slab: {
        condition: "PSA Gem Mint 10",
        printing: "Holofoil",
        language: "English",
        setName: "Base Set",
        number: "4",
      },
    };
    const products = vi.fn<ChannelPickPorts["channelPickProductResolver"]>(async (_, asked) =>
      asked
        .filter((product) => facts[product.productId])
        .map((product) => ({
          ...product,
          ...(facts[product.productId] as { condition: string; printing: null; language: null }),
        })),
    );
    const sets = vi.fn<ChannelPickPorts["channelItemSetResolver"]>(async () => [
      { catalogItemId: "cat_gone", setName: "Fossil", number: "2/62" },
    ]);
    const { lines: read, incomplete } = await readSlipLines(
      [record([line, sealed, slab, unproven, unlinkedLine(), gone]), record([line], "cfr_2")],
      accepted.accountId,
      {
        channelSoldSkuResolver: (_, lines) => lines.map((_line, index) => (index === 3 ? null : "101")),
        channelPickProductResolver: products,
        channelItemSetResolver: sets,
      },
    );
    expect(incomplete).toBe(false);
    const none = { setName: null, number: null, condition: null, printing: null, language: null };
    const single = {
      ...none,
      itemTitle: "Synthetic item",
      setName: "Jungle",
      number: "60/64",
      condition: "Near Mint",
      quantity: 2,
    };
    expect(read.get("cfr_1")).toEqual([
      single,
      { ...none, itemTitle: "Booster Box", setName: "Jungle", language: "English", quantity: 2 },
      { itemTitle: "Charizard", ...facts.prod_slab, quantity: 2 },
      { ...none, itemTitle: "Unproven", quantity: 2 },
      { ...none, itemTitle: "Umbreon", setName: "Neo Discovery", number: "13/75", condition: "Near Mint", quantity: 1 },
      // Its SKU no longer names the product that sold, but the order still names the item.
      { ...none, itemTitle: "Gone", setName: "Fossil", number: "2/62", quantity: 2 },
    ]);
    expect(read.get("cfr_2")).toEqual([single]);
    expect(products).toHaveBeenCalledOnce();
    expect(products.mock.calls[0]![1].map((product) => product.productId)).toEqual([
      "prod_1",
      "prod_box",
      "prod_slab",
      "prod_gone",
    ]);
    expect(sets.mock.calls).toEqual([[["cat_unproven", "cat_gone"]]]);
  });

  it("keeps what the order says when a source fails, says so, and logs no more than the failure's kind", async () => {
    const warned = vi.spyOn(console, "warn").mockImplementation(() => {});
    const failure = Object.assign(new Error("connect postgres://seller@catalog refused"), { code: "ECONNREFUSED" });
    const none = { setName: null, number: null, condition: null, printing: null, language: null };
    const line = accepted.lines[0]!;
    const read = (ports: Parameters<typeof readSlipLines>[2]) =>
      readSlipLines([record([line, unlinkedLine()])], accepted.accountId, {
        channelSoldSkuResolver: (_, lines) => lines.map(() => "101"),
        ...ports,
      });
    const unlinked = {
      ...none,
      itemTitle: "Umbreon",
      setName: "Neo Discovery",
      number: "13/75",
      condition: "Near Mint",
      quantity: 1,
    };
    for (const ports of [
      { channelPickProductResolver: () => Promise.reject(failure) },
      { channelPickProductResolver: async () => [], channelItemSetResolver: () => Promise.reject(failure) },
    ])
      expect(await read(ports)).toEqual({
        lines: new Map([["cfr_1", [{ ...none, itemTitle: "Synthetic item", quantity: 2 }, unlinked]]]),
        incomplete: true,
      });
    expect(warned.mock.calls).toEqual(
      Array(2).fill(["Packing slip card details could not be read.", { name: "Error", code: "ECONNREFUSED" }]),
    );
  });
});
