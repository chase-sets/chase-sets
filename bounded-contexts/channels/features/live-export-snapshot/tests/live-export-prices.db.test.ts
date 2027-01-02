import { expect, it } from "vitest";
import { readLiveExportPrices } from "../read-model/export-prices";
import {
  admitExport,
  connectionId,
  describeDb,
  liveExport,
  liveExportDatabase,
  liveExportRuntime,
  seedConnection,
  type SyntheticListing,
} from "./test-support";

describeDb("TCGplayer's market prices in the seller's newest Live export", () => {
  const h = liveExportDatabase("live_export_prices");
  const accountId = "synthetic-account";
  const card = (productId: string, market: string): SyntheticListing => ({
    productId,
    market,
    quantity: "1",
    price: "9.99",
    condition: "Near Mint",
  });
  const take = async (
    name: string,
    capturedAt: string,
    cards: readonly SyntheticListing[],
    connection = connectionId,
  ) => {
    await admitExport(h.db, name, liveExport(capturedAt, cards), connection);
    expect(await liveExportRuntime(h.db).consumeConnection(connection)).toBe(1);
  };
  const read = (skuIds: readonly string[], account = accountId, asOf = new Date().toISOString()) =>
    readLiveExportPrices(h.db, { accountId: account, skuIds, asOf });

  it("reads the asked SKUs of this seller, to the nearest cent, and says when the export was taken", async () => {
    const capturedAt = new Date(Date.now() - 3_600_000).toISOString();
    await take("first", capturedAt, [
      card("101", "4.2549"),
      card("102", ""),
      card("103", "not a price"),
      card("104", "1.00"),
    ]);
    const rows = await read(["101", "102", "103", "999"]);
    expect([...rows].sort((left, right) => left.skuId.localeCompare(right.skuId))).toEqual([
      { skuId: "101", marketAmount: "4.25", exportedAt: capturedAt },
      { skuId: "102", marketAmount: null, exportedAt: capturedAt },
      { skuId: "103", marketAmount: null, exportedAt: capturedAt },
    ]);
    expect(await read(["101"], "another-account")).toEqual([]);
    expect(await read([])).toEqual([]);
  });

  it("forgets a card the newest export no longer lists, and a disconnected seller's prices", async () => {
    await take("older", new Date(Date.now() - 7_200_000).toISOString(), [card("101", "4.25"), card("102", "2.00")]);
    await take("newer", new Date(Date.now() - 3_600_000).toISOString(), [card("102", "2.50")]);
    expect((await read(["101", "102"])).map(({ skuId, marketAmount }) => [skuId, marketAmount])).toEqual([
      ["102", "2.50"],
    ]);
    // As a preview that began between the two exports reads them.
    const between = new Date(Date.now() - 5_400_000).toISOString();
    expect((await read(["101", "102"], accountId, between)).map(({ marketAmount }) => marketAmount)).toEqual([
      "4.25",
      "2.00",
    ]);
    await h.db.query("UPDATE channel_connections SET status='disconnected' WHERE connection_id=$1", [connectionId]);
    expect(await read(["102"])).toEqual([]);
  });

  it("takes the newer export when a seller has two connections", async () => {
    await seedConnection(h.db, "synthetic-second-connection");
    await take(
      "second",
      new Date(Date.now() - 3_600_000).toISOString(),
      [card("101", "5.00")],
      "synthetic-second-connection",
    );
    await take("first", new Date(Date.now() - 7_200_000).toISOString(), [card("101", "4.25")]);
    expect((await read(["101"])).map(({ marketAmount }) => marketAmount)).toEqual(["5.00"]);
  });
});
