import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { executorFixture, row, standInProvider } from "./staged-import-executor-test-support";

/**
 * The bracket end to end, through the real coordinator and executor, against a stand-in whose Staged inventory is a
 * sparse list of staged rows as the founder's account showed it (2026-12-21): 34 Staged rows against a much larger
 * Live inventory, most of them someone else's pending price changes, two equal to Live and one Live does not list.
 * Member 101 is already in Staged; member 102 is not, so its basis is the stored Live export.
 * Issue: https://github.com/chase-sets/chase-sets/issues/12625
 */
const provider = standInProvider();
let origin: string;
beforeAll(async () => {
  origin = await provider.start();
});
afterAll(() => provider.stop());

const foreignPending = () => Array.from({ length: 30 }, (_, i) => row(String(2001 + i), "foreign", 1 + i, "9.99"));
const equalToLive = () => [row("2031", "equal", 2, "1.00"), row("2032", "equal", 4, "3.00")];
const notOnLive = () => [row("2033", "not on Live", 0, "5.00")];
beforeEach(() => {
  Object.assign(provider.state, standInProvider().state);
  provider.state.rows = [row("101", "member", 3, "1.15"), ...foreignPending(), ...equalToLive(), ...notOnLive()];
  provider.state.live = [
    row("101", "member", 3, "1.15"),
    row("102", "absent member", 2, "0.90"),
    ...foreignPending().map((item) => ({ ...item, "TCG Marketplace Price": "0.50" })),
    ...equalToLive(),
    ...Array.from({ length: 5_000 }, (_, i) => row(String(10_000 + i), "live only", 1, "0.25")),
  ];
});

const readPath = "/Admin/Pricing/DownloadStagedInventoryExportCSV";
const read = `GET ${readPath}`;
const bracket = [
  read,
  read,
  "POST /admin/pricing/initializeexportcsv",
  "POST /admin/pricing/uploadexportcsv",
  "POST /admin/pricing/finalizeexportcsv",
  read,
];
const foreignState = () => JSON.stringify(provider.state.rows.filter((item) => Number(item["TCGplayer Id"]) >= 2001));

describe("a staged import over a sparse Staged list", () => {
  it("stages the member already listed and adds the absent one, leaving every foreign row as it was", async () => {
    const before = foreignState();
    const f = await executorFixture(origin, provider);
    expect((await f.run()).outcome).toBe("ok");
    expect(provider.state.log).toEqual(bracket);
    expect(f.decisions).toEqual([
      expect.objectContaining({
        kind: "staged",
        readback: { kind: "applied", counts: { preRows: 34, postRows: 35, members: 2 } },
      }),
    ]);
    expect(provider.state.uploads[0]!.get("data[1][ProductConditionId]")).toBe("102");
    expect(provider.state.uploads[0]!.get("data[1][AddToQuantity]")).toBe("-1");
    expect(provider.state.rows.find((item) => item["TCGplayer Id"] === "102")).toMatchObject({
      "Total Quantity": "1",
      "Add to Quantity": "-1",
      "TCG Marketplace Price": "1.00",
    });
    expect(foreignState()).toBe(before);
    // The run the server binds carries the same members, with the Live basis for the absent one.
    expect(f.binds).toHaveLength(1);
  });

  it("never overwrites a member someone staged after its Live basis was read", async () => {
    provider.state.beforeRead.set(2, (rows) => rows.push(row("102", "staged elsewhere", 2, "0.95")));
    const f = await executorFixture(origin, provider);
    const result = await f.run();
    expect(result.outcome).toBe("ok");
    expect(provider.state.log).toEqual([read, read]);
    expect(provider.state.uploads).toEqual([]);
    expect(f.reports.some((report) => report.includes('"staged-basis-diverged"'))).toBe(false);
    expect(f.decisions).toEqual([]);
  });

  it("holds only the member with someone else's pending price, and writes nothing", async () => {
    provider.state.rows[0]!["TCG Marketplace Price"] = "1.50";
    const f = await executorFixture(origin, provider);
    const result = await f.run();
    expect(result.stagedHold).toMatchObject({ heldListings: 1 });
    expect(provider.state.log).toEqual([read]);
    expect(provider.state.rows[0]!["TCG Marketplace Price"]).toBe("1.50");
  });

  it("leaves a bracket unknown when Live moved since its stored export, and never settles it applied", async () => {
    // A sale since the export: Staged adds the delta to the quantity Live holds now.
    provider.state.beforeRead.set(2, () => {
      provider.state.live.find((item) => item["TCGplayer Id"] === "102")!["Total Quantity"] = "1";
    });
    const f = await executorFixture(origin, provider);
    // The extension's Live basis was read before the sale; the stand-in answers the basis from the old export.
    f.settings.liveBasis.set("operation-2", {
      state: "fresh",
      totalQuantity: 2,
      priceAmountMinor: 90,
      referenceColumns: Object.fromEntries(
        Object.entries(row("102", "absent member", 2, "0.90")).filter(
          ([key]) => key !== "Add to Quantity" && key !== "TCG Marketplace Price",
        ),
      ),
    });
    expect((await f.run()).outcome).toBe("unknown");
    expect(provider.state.log).toEqual(bracket);
    expect(f.decisions).toEqual([]);
    const settled = await f.restart();
    expect(settled.outcome).toBe("ok");
    expect(f.decisions).toEqual([
      expect.objectContaining({
        kind: "unknown",
        readback: expect.objectContaining({ reason: "member-projection-mismatch" }),
      }),
    ]);
  });

  it("leaves a bracket unknown when a foreign row changed during the write", async () => {
    provider.state.beforeRead.set(3, (rows) => {
      rows.find((item) => item["TCGplayer Id"] === "2001")!["TCG Marketplace Price"] = "8.99";
    });
    const f = await executorFixture(origin, provider);
    expect((await f.run()).outcome).toBe("unknown");
    await f.restart();
    expect(f.decisions).toEqual([
      expect.objectContaining({ kind: "unknown", readback: expect.objectContaining({ reason: "non-member-drift" }) }),
    ]);
  });

  it("proves an unread bracket with one reconciliation read under the same sparse rules", async () => {
    provider.state.framing.set(3, "no-length");
    const f = await executorFixture(origin, provider);
    expect((await f.run()).outcome).toBe("unknown");
    expect((await f.restart()).outcome).toBe("ok");
    expect(provider.state.log).toEqual([...bracket, read]);
    expect(f.decisions).toEqual([
      expect.objectContaining({
        kind: "staged",
        readback: { kind: "applied", counts: { preRows: 34, postRows: 35, members: 2 } },
      }),
    ]);
  });

  it("keeps a reconciliation unknown when the added row is missing", async () => {
    provider.state.framing.set(3, "no-length");
    provider.state.beforeRead.set(4, (rows) => {
      rows.splice(
        rows.findIndex((item) => item["TCGplayer Id"] === "102"),
        1,
      );
    });
    const f = await executorFixture(origin, provider);
    expect((await f.run()).outcome).toBe("unknown");
    await f.restart();
    expect(f.decisions).toEqual([
      expect.objectContaining({ kind: "unknown", readback: expect.objectContaining({ reason: "id-set-changed" }) }),
    ]);
  });
});
