import { describe, expect, it } from "vitest";
import {
  deriveTcgplayerStagedImportExpectedState,
  deriveTcgplayerStagedImportReadbackVerdict,
  deriveTcgplayerStagedImportReconciliationVerdict,
  isTcgplayerStagedImportExpectedState,
  preflightTcgplayerStagedImport,
  type TcgplayerStagedImportReadback,
  type TcgplayerStagedImportReadbackAuthority,
  type TcgplayerStagedImportReadbackRow,
} from "../domain/tcgplayer-staged-import-readback-verdict";

/**
 * TCGplayer's Staged inventory is a sparse list of staged rows, not a mirror of Live. These cases are shaped like the
 * founder's account (2026-12-21): 34 Staged rows against a much larger Live inventory, most of them someone else's
 * pending price changes, two equal to Live and one not on Live at all, every row with Add to Quantity 0. One member is
 * already in Staged; the other is not, and its basis came from the stored Live export.
 * Issue: https://github.com/chase-sets/chase-sets/issues/12625
 */
function row(id: string, total: number, add: string, price: string, title = `Title ${id}`) {
  return {
    id,
    sellerColumns: {
      "TCGplayer Id": id,
      Title: title,
      Condition: "Near Mint",
      "Total Quantity": String(total),
      "Add to Quantity": add,
      "TCG Marketplace Price": price,
    },
    marketColumns: { "TCG Market Price": "2.00" },
  } satisfies TcgplayerStagedImportReadbackRow;
}
const complete = (rows: readonly TcgplayerStagedImportReadbackRow[], expectedRows = rows.length) =>
  ({ rows, completeness: { kind: "complete", expectedRows } }) satisfies TcgplayerStagedImportReadback;

/** 30 foreign pending prices, 2 rows equal to Live and 1 row Live does not list. */
const foreign = () => [
  ...Array.from({ length: 30 }, (_, i) => row(String(2001 + i), 1 + i, "0", "9.99")),
  row("2031", 2, "0", "1.00"),
  row("2032", 4, "0", "3.00"),
  row("2033", 0, "0", "5.00"),
];
const pre = complete([row("101", 3, "0", "1.15"), ...foreign()]);
const present = {
  externalKey: "product:101",
  basisTotalQuantity: 3,
  basisPriceAmountMinor: 115,
  csvRow: { "Add to Quantity": "-2", "TCG Marketplace Price": "1.00" },
};
/** Live held 2 at 0.75; the target is 5 at 0.80. */
const absent = {
  externalKey: "product:102",
  basisTotalQuantity: 2,
  basisPriceAmountMinor: 75,
  basisAbsentFromStaged: true as const,
  csvRow: { "Add to Quantity": "3", "TCG Marketplace Price": "0.80" },
};
const members = [present, absent];
/** What the write must leave: the present member changed, the absent one added, every foreign row as it was. */
const applied = () => [
  row("101", 1, "-2", "1.00"),
  ...foreign(),
  row("102", 5, "3", "0.8000", "TCGplayer's own title"),
];
const worker: TcgplayerStagedImportReadbackAuthority = {
  origin: "worker",
  method: "GET",
  path: "/Admin/Pricing/DownloadStagedInventoryExportCSV",
  status: 200,
  contentType: "text/csv",
};
const verdict = (post: TcgplayerStagedImportReadback, before = pre, list: readonly unknown[] = members) =>
  deriveTcgplayerStagedImportReadbackVerdict({ pre: before, post, members: list, authority: worker });
const replace = (rows: TcgplayerStagedImportReadbackRow[], id: string, next: TcgplayerStagedImportReadbackRow) =>
  rows.map((item) => (item.id === id ? next : item));

describe("a bracket over a sparse Staged list", () => {
  it("proves a member already in Staged and a member it adds, with every foreign row unchanged", () => {
    expect(preflightTcgplayerStagedImport(pre, members)).toEqual({
      kind: "proceed",
      counts: { preRows: 34, members: 2 },
    });
    expect(verdict(complete(applied()))).toEqual({
      kind: "applied",
      counts: { preRows: 34, postRows: 35, members: 2 },
    });
  });

  it("holds a member staged by someone else since its Live basis was taken, before any write", () => {
    const taken = complete([...pre.rows, row("102", 2, "0", "0.90")]);
    expect(preflightTcgplayerStagedImport(taken, members).kind).toBe("basis-diverged");
    expect(verdict(complete([...applied()]), taken).kind).toBe("basis-diverged");
  });

  it("still requires a member that was in Staged to be there with its basis", () => {
    const gone = complete(foreign());
    expect(preflightTcgplayerStagedImport(gone, members).kind).toBe("basis-diverged");
  });

  it.each([
    ["an added member that never appeared", () => applied().filter((item) => item.id !== "102"), "id-set-changed"],
    ["a row nobody uploaded", () => [...applied(), row("103", 1, "0", "1.00")], "id-set-changed"],
    ["a foreign row that left Staged", () => applied().filter((item) => item.id !== "2033"), "id-set-changed"],
    [
      "a foreign row swapped for another",
      () => [...applied().filter((item) => item.id !== "2033"), row("103", 1, "0", "1.00")],
      "id-set-changed",
    ],
    [
      "an added delta that differs",
      () => replace(applied(), "102", row("102", 4, "2", "0.80")),
      "member-projection-mismatch",
    ],
    [
      "an added price that differs",
      () => replace(applied(), "102", row("102", 5, "3", "0.85")),
      "member-projection-mismatch",
    ],
    // Staged Total tracks Live: Live moved since the stored export, so the delta landed on another quantity.
    [
      "Live that moved since its export",
      () => replace(applied(), "102", row("102", 4, "3", "0.80")),
      "member-projection-mismatch",
    ],
    [
      "a present member short of its target",
      () => replace(applied(), "101", row("101", 2, "-1", "1.00")),
      "member-projection-mismatch",
    ],
    [
      "a foreign pending price that changed",
      () => replace(applied(), "2001", row("2001", 1, "0", "8.99")),
      "non-member-drift",
    ],
    [
      "a foreign row's quantity that moved",
      () => replace(applied(), "2031", row("2031", 1, "0", "1.00")),
      "non-member-drift",
    ],
  ])("keeps %s unknown", (_label, rows, reason) => {
    expect(verdict(complete(rows()))).toMatchObject({ kind: "outcome-unknown", reason });
  });

  it("reads an empty Staged list as a basis when every member is added", () => {
    const empty = complete([]);
    expect(preflightTcgplayerStagedImport(empty, [absent]).kind).toBe("proceed");
    expect(verdict(complete([row("102", 5, "3", "0.80")]), empty, [absent])).toEqual({
      kind: "applied",
      counts: { preRows: 0, postRows: 1, members: 1 },
    });
    // A present member cannot be composed against an empty list.
    expect(preflightTcgplayerStagedImport(empty, members).kind).toBe("basis-diverged");
  });

  it.each([
    ["an absent flag that is not true", { ...absent, basisAbsentFromStaged: false }],
    [
      "an absent member with a pending basis",
      { ...absent, basisPendingAddToQuantity: 1, csvRow: { ...absent.csvRow, "Add to Quantity": "-1" } },
    ],
  ])("refuses %s", (_label, member) => {
    expect(preflightTcgplayerStagedImport(pre, [present, member])).toMatchObject({
      kind: "outcome-unknown",
      reason: "member-projection-mismatch",
    });
  });
});

describe("one reconciliation read of a sparse Staged bracket", () => {
  async function expected() {
    const state = await deriveTcgplayerStagedImportExpectedState(pre, members);
    if (!state) throw new Error("expected state unavailable");
    return state;
  }
  const reconcile = async (rows: TcgplayerStagedImportReadbackRow[]) =>
    deriveTcgplayerStagedImportReconciliationVerdict({
      expected: await expected(),
      post: complete(rows),
      authority: worker,
    });

  it("proves the same post-state the bracket proves, without retaining a row", async () => {
    const state = await expected();
    expect(isTcgplayerStagedImportExpectedState(state)).toBe(true);
    expect(state).toMatchObject({ preRows: 34, members: 2, addedKeys: [expect.stringMatching(/^[a-f0-9]{64}$/)] });
    expect(JSON.stringify(state)).not.toMatch(/101|102|2001|Title|9\.99|0\.80/);
    expect(await reconcile(applied())).toEqual({ kind: "applied", counts: { preRows: 34, postRows: 35, members: 2 } });
  });

  it.each([
    ["the added member missing", () => applied().filter((item) => item.id !== "102"), "id-set-changed"],
    ["a foreign row that left", () => applied().filter((item) => item.id !== "2033"), "id-set-changed"],
    [
      "an added delta that differs",
      () => replace(applied(), "102", row("102", 4, "2", "0.80")),
      "member-projection-mismatch",
    ],
    [
      "the prior basis of the present member",
      () => replace(applied(), "101", row("101", 3, "0", "1.15")),
      "member-projection-mismatch",
    ],
    [
      "a foreign pending price that changed",
      () => replace(applied(), "2001", row("2001", 1, "0", "8.99")),
      "non-member-drift",
    ],
  ])("keeps %s unknown", async (_label, rows, reason) => {
    expect(await reconcile(rows())).toMatchObject({ kind: "outcome-unknown", reason });
  });

  it("proves an empty prior list once the added rows appear", async () => {
    const state = await deriveTcgplayerStagedImportExpectedState(complete([]), [absent]);
    expect(state && isTcgplayerStagedImportExpectedState(state)).toBe(true);
    expect(
      await deriveTcgplayerStagedImportReconciliationVerdict({
        expected: state!,
        post: complete([row("102", 5, "3", "0.80")]),
        authority: worker,
      }),
    ).toMatchObject({ kind: "applied" });
    expect(
      await deriveTcgplayerStagedImportReconciliationVerdict({
        expected: state!,
        post: complete([]),
        authority: worker,
      }),
    ).toMatchObject({ kind: "outcome-unknown", reason: "id-set-changed" });
  });

  it("accepts only a closed added set within the members, and keeps records without one valid", async () => {
    const state = await expected();
    const { addedKeys, addedMembers, ...withoutAdded } = state;
    const other = (await deriveTcgplayerStagedImportExpectedState(pre, [present]))!;
    expect(isTcgplayerStagedImportExpectedState(other)).toBe(true);
    expect(Object.hasOwn(other, "addedKeys")).toBe(false);
    for (const broken of [
      { ...state, addedKeys: [] },
      { ...state, addedKeys: ["f".repeat(64)] },
      { ...state, addedKeys: [...addedKeys!, ...addedKeys!] },
      { ...withoutAdded, addedKeys },
      { ...withoutAdded, addedMembers },
      { ...state, addedMembers: "not-a-digest" },
      // Without the added member, the present members outnumber the prior rows.
      { ...withoutAdded, preRows: 0 },
      { ...state, preRows: 0 },
    ])
      expect(isTcgplayerStagedImportExpectedState(broken)).toBe(false);
  });
});
