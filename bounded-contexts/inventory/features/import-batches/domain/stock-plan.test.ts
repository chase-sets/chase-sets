import { describe, expect, it } from "vitest";
import { planReplaceStock, type ReplaceStockRow, type StockEntry } from "./stock-plan";

const row = (rowNumber: number, quantity: number, more: Partial<ReplaceStockRow> = {}): ReplaceStockRow => ({
  row_id: `imr_${rowNumber}`,
  row_number: rowNumber,
  imported: false,
  quantity,
  one_card: false,
  certified: false,
  own_item_id: `inv_${rowNumber}`,
  ...more,
});
const card = (rowNumber: number, quantity: number, more: Partial<ReplaceStockRow> = {}) =>
  row(rowNumber, quantity, { one_card: true, ...more });
const entry = (id: string, total: number, more: Partial<StockEntry> = {}): StockEntry => ({
  item_id: id,
  total_quantity: total,
  held_quantity: 0,
  names_card: false,
  ...more,
});

/** Each row's plan in short: what it does, and to which entries or in which words. */
function plan(rows: readonly ReplaceStockRow[], entries: readonly StockEntry[]) {
  const plans = planReplaceStock(rows, entries);
  return rows.map(({ row_id }) => {
    const decided = plans.get(row_id)!;
    switch (decided.kind) {
      case "refuse":
        return decided.message;
      case "create":
        return "create";
      case "keep":
        return `keep ${decided.entry?.item_id ?? "nothing"}`;
      case "set":
        return `set ${decided.entries.map(({ item_id }) => item_id).join(" ")}`;
    }
  });
}

const several = expect.stringMatching(/^You have more than one stock entry/);

describe("Replace rows for one item, printing and location", () => {
  it.each([
    { name: "a first copy", rows: [row(2, 3)], entries: [], plans: ["create"] },
    { name: "a new total", rows: [row(2, 3)], entries: [entry("a", 1)], plans: ["set a"] },
    { name: "a sold-out row for stock the seller never had", rows: [row(2, 0)], entries: [], plans: ["keep nothing"] },
    {
      name: "an unedited export of several entries, each on the entry it came from",
      rows: [row(3, 1), row(2, 2)],
      entries: [entry("a", 1), entry("b", 2)],
      plans: ["keep a", "keep b"],
    },
    {
      name: "one row with the total of several entries, on the fullest",
      rows: [row(2, 3)],
      entries: [entry("a", 1), entry("b", 2)],
      plans: ["keep b"],
    },
    {
      name: "rows that add up to one entry",
      rows: [row(2, 1), row(3, 2)],
      entries: [entry("a", 3)],
      plans: ["keep a", "keep a"],
    },
    {
      name: "a sold-out row for several entries",
      rows: [row(2, 0)],
      entries: [entry("a", 1), entry("b", 2)],
      plans: ["set a b"],
    },
  ])("takes $name", ({ rows, entries, plans }) => {
    expect(plan(rows, entries)).toEqual(plans);
  });

  it("refuses a total that several entries don't have, as nothing says which one to change", () => {
    expect(plan([row(2, 4)], [entry("a", 1), entry("b", 2)])).toEqual([several]);
    expect(plan([row(2, 1), row(3, 1)], [entry("a", 1), entry("b", 2)])).toEqual([several, several]);
  });

  it("asks for one row only when the seller has at most one entry and no row names one card", () => {
    const oneRow = expect.stringMatching(/^Rows 2 and 3 set the stock .* Put the total in one row/);
    expect(plan([row(2, 3), row(3, 0)], [])).toEqual([oneRow, oneRow]);
    expect(plan([row(2, 3), row(3, 0)], [entry("a", 1)])).toEqual([oneRow, oneRow]);
    const cards = expect.stringMatching(
      /^Rows 2 and 3 are graded cards .* Change the stock from the item's stock page/,
    );
    expect(plan([card(2, 1), card(3, 1)], [entry("a", 1)])).toEqual([cards, cards]);
    const certificates = expect.stringMatching(
      /^Rows 2 and 3 are for the same graded item .* a grader and a certificate number/,
    );
    expect(plan([card(2, 1), row(3, 1)], [])).toEqual([certificates, certificates]);
  });

  it("names the row already imported against the one that is not", () => {
    expect(plan([row(2, 3, { imported: true }), row(3, 2)], [entry("a", 3)])[1]).toMatch(
      /^Row 2 already set the stock .* so this row was not imported/,
    );
  });

  describe("when every entry is empty", () => {
    const empty = [entry("a", 0), entry("b", 0), entry("c", 0, { names_card: true })];

    it("restocks the newest entry that isn't one named card's", () => {
      expect(plan([row(2, 3)], empty)).toEqual(["set b"]);
      expect(plan([row(2, 3)], [entry("b", 3), empty[0]!, empty[2]!])).toEqual(["keep b"]);
    });

    it("starts a new entry when each of them is one named card's", () => {
      const named = empty.map((each) => ({ ...each, names_card: true }));
      for (const entries of [named, named.slice(0, 1)]) {
        expect(plan([row(2, 3)], entries)).toEqual(["create"]);
        expect(plan([card(2, 1)], entries)).toEqual(["create"]);
        expect(plan([row(2, 0)], entries)).toEqual([`keep ${entries[0]!.item_id}`]);
      }
    });

    it("restocks the only entry when it isn't one named card's", () => {
      expect(plan([row(2, 3)], empty.slice(0, 1))).toEqual(["set a"]);
      expect(plan([card(2, 1)], empty.slice(0, 1))).toEqual(["set a"]);
    });

    it("starts a new entry for a card whose certificate is kept, as the empty one was another card", () => {
      expect(plan([card(2, 1, { certified: true })], empty.slice(0, 1))).toEqual(["create"]);
      expect(plan([card(2, 1, { certified: true })], [empty[0]!, entry("d", 1)])).toEqual(["keep d"]);
    });

    it("gives each card its own entry, also after the first one is imported", () => {
      expect(plan([card(2, 1)], empty)).toEqual(["create"]);
      expect(plan([card(2, 1), card(3, 1)], empty)).toEqual(["create", "create"]);
      for (const before of [empty, empty.slice(0, 1)]) {
        expect(plan([card(2, 1), card(3, 1)], before)).toEqual(["create", "create"]);
        expect(plan([card(2, 1, { imported: true }), card(3, 1)], [...before, entry("inv_2", 1)])).toEqual([
          "set inv_2",
          "create",
        ]);
      }
    });

    it("asks for one row, as that can be imported", () => {
      const oneRow = expect.stringMatching(/Put the total in one row/);
      expect(plan([row(2, 1), row(3, 2)], empty)).toEqual([oneRow, oneRow]);
    });

    it("asks for the certificates that are missing", () => {
      const certificates = expect.stringMatching(/not every row has a grader and a certificate number/);
      expect(plan([card(2, 1), row(3, 1)], empty)).toEqual([certificates, certificates]);
    });
  });

  it("tells graded cards without a certificate how each can be its own", () => {
    const graded = (entries: readonly StockEntry[]) =>
      [...planReplaceStock([row(2, 1), row(3, 1)], entries).values()].map((each) =>
        each.kind === "refuse" ? each.graded_message : each.kind,
      );
    const certificates = expect.stringMatching(/Check that each row has a grader and a certificate number/);
    expect(graded([])).toEqual([certificates, certificates]);
    const stockPage = expect.stringMatching(/Change the stock from the item's stock page/);
    expect(graded([entry("a", 1)])).toEqual([stockPage, stockPage]);
  });

  describe("that each name one card", () => {
    it("gives each new card its own entry, also after the first one is imported", () => {
      expect(plan([card(2, 1), card(3, 1)], [])).toEqual(["create", "create"]);
      expect(plan([card(2, 1, { imported: true }), card(3, 1)], [entry("inv_2", 1)])).toEqual(["set inv_2", "create"]);
    });

    it("leaves the same cards as they are", () => {
      expect(plan([card(2, 1), card(3, 1)], [entry("a", 1), entry("b", 1)])).toEqual(["keep a", "keep b"]);
    });

    it("doesn't clear cards the file doesn't name", () => {
      const entries = [entry("a", 1), entry("b", 1)];
      expect(plan([card(2, 0)], entries)).toEqual([several]);
      expect(plan([card(2, 0), card(3, 0)], entries)).toEqual(["set a b", "set a b"]);
    });

    it("doesn't clear one entry that holds more cards than the file names", () => {
      expect(plan([card(2, 0)], [entry("a", 3)])).toEqual([
        expect.stringMatching(/^This row is one graded card, but your stock entry holds more than one/),
      ]);
      const cards = expect.stringMatching(/^Rows 2 and 3 are graded cards .* they don't add up to the stock you have/);
      expect(plan([card(2, 0), card(3, 0)], [entry("a", 3)])).toEqual([cards, cards]);
      expect(plan([card(2, 0)], [entry("a", 1)])).toEqual(["set a"]);
    });
  });
});
