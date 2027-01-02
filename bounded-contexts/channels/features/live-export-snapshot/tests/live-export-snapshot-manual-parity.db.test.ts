import { expect, it } from "vitest";
import { tcgplayerLiveExportHeader } from "@chase-sets/tcgplayer-market-observations/live-export";
import { module as channelsModule } from "../../../index";
import {
  admitExport,
  connectionId,
  describeDb,
  liveExport,
  liveExportDatabase,
  liveExportRuntime,
} from "./test-support";

describeDb("live-export-snapshot manual golden parity", () => {
  const h = liveExportDatabase("live_export_manual_parity");
  it.each(["operator-declared", "ingest"] as const)(
    "preserves the pre-split staged output and all persisted row fields for %s",
    async (capturedAtSource) => {
      const services = channelsModule.createServices(h.db, {
        channelSaleRecorder: async () => {
          throw new Error("unexpected-sale");
        },
      });
      const at = "2026-10-10T12:00:00.000Z";
      const header = ["TCGplayer Id", "Total Quantity", "Add to Quantity", "TCG Marketplace Price"];
      const snapshot = {
        snapshotId: "synthetic-golden",
        snapshotGeneration: 1,
        connectionId,
        providerKey: "tcgplayer",
        surface: "staged",
        parsedRowCount: 1,
        completeness: "unverified",
        ingestedAt: at,
        capturedAt: at,
        capturedAtSource,
      };
      const result = await services.tcgplayerCsv.ingestTcgplayerExportSnapshot({
        snapshotId: snapshot.snapshotId,
        connectionId,
        surface: "staged",
        csv: `${header.join(",")}\n123,2,-1,1.00`,
        limits: { maxRecords: 1 },
        ingestedAt: at,
        capturedAt: at,
        capturedAtSource,
      });
      expect(result).toEqual({
        kind: "parsed",
        surface: "staged",
        header,
        conditionColumn: "absent",
        parsedRowCount: 1,
        completeness: "unverified",
        rows: [
          {
            externalKey: "product:123",
            conditionText: null,
            totalQuantity: 2,
            pendingQuantityDelta: -1,
            priceAmountText: "1.00",
            priceAmountMinor: 100,
            referenceColumns: { "TCGplayer Id": "123", "Total Quantity": "2" },
            rowNumber: 2,
          },
        ],
        snapshot,
      });
      expect((await h.db.query("SELECT * FROM channel_inventory_snapshots")).rows).toEqual([
        {
          snapshot_id: snapshot.snapshotId,
          snapshot_generation: "1",
          connection_id: connectionId,
          provider_key: "tcgplayer",
          surface: "staged",
          parsed_row_count: 1,
          completeness: "unverified",
          ingested_at: new Date(at),
          captured_at: new Date(at),
          captured_at_source: capturedAtSource,
          custom_listings: null,
        },
      ]);
      expect((await h.db.query("SELECT * FROM channel_inventory_snapshot_rows")).rows).toEqual([
        {
          snapshot_id: snapshot.snapshotId,
          snapshot_generation: "1",
          connection_id: connectionId,
          provider_key: "tcgplayer",
          surface: "staged",
          external_key: "product:123",
          condition_text: null,
          condition_identity: "",
          total_quantity: 2,
          pending_quantity_delta: -1,
          price_amount_text: "1.00",
          price_amount_minor: "100",
          currency: "USD",
          reference_columns: { "TCGplayer Id": "123", "Total Quantity": "2" },
          row_number: 2,
          ingested_at: new Date(at),
          captured_at: new Date(at),
          captured_at_source: capturedAtSource,
        },
      ]);
      expect((await h.db.query("SELECT * FROM channel_export_schema_pins")).rows).toEqual([
        {
          connection_id: connectionId,
          provider_key: "tcgplayer",
          surface: "staged",
          header,
          condition_column: "absent",
          pinned_from_snapshot_id: snapshot.snapshotId,
          pinned_at: new Date(at),
        },
      ]);
      await expect(
        services.tcgplayerCsv.ingestTcgplayerExportSnapshot({
          snapshotId: "synthetic-invalid-manual",
          connectionId,
          surface: "live",
          csv: "unused",
          limits: { maxRecords: 1 },
          ingestedAt: at,
          capturedAt: at,
          // @ts-expect-error manual callers must not acquire connector capture authority.
          capturedAtSource: "connector-captured",
        }),
      ).rejects.toThrow("capturedAtSource is invalid");
    },
  );

  it("keeps a mixed numeric/custom Live export complete after persistence", async () => {
    const services = channelsModule.createServices(h.db, {
      channelSaleRecorder: async () => {
        throw new Error("unexpected-sale");
      },
    });
    const at = "2026-10-11T12:00:00.000Z";
    const header = tcgplayerLiveExportHeader;
    const row = (id: string, title = "0") =>
      header.map((column) =>
        column === "TCGplayer Id" ? id : column === "Total Quantity" ? "2" : column === "Title" ? title : "0",
      );
    const result = await services.tcgplayerCsv.ingestTcgplayerExportSnapshot({
      snapshotId: "cis_mixed_custom",
      connectionId,
      surface: "live",
      csv: [header.join(","), row("123").join(","), row("C-123", "Example\0Card").join(",")].join("\n"),
      limits: { maxRecords: 10 },
      ingestedAt: at,
      capturedAt: at,
      capturedAtSource: "ingest",
    });
    expect(result).toMatchObject({ kind: "parsed", parsedRowCount: 1 });
    const read = await services.tcgplayerCsv.readLatestSnapshotRows({ connectionId, surface: "live", maxRows: 10 });
    if (!read) {
      throw new Error("expected the mixed custom-row snapshot to be readable");
    }
    expect(read.membershipCompleteness).toEqual({ kind: "complete", total: 1 });
    expect(read.rows).toHaveLength(1);
    const kept = await h.db.query(
      "SELECT custom_listings FROM channel_inventory_snapshots WHERE snapshot_id='cis_mixed_custom'",
    );
    expect(kept.rows).toEqual([
      { custom_listings: [expect.objectContaining({ externalId: "C-123", title: "", quantity: 2, rowNumber: 3 })] },
    ]);
  });

  it("keeps the connector's listings with photos, and null where an extension sends none", async () => {
    const at = new Date(Date.now() - 3_600_000).toISOString();
    const older = liveExport(at);
    const listing = {
      externalId: "C-700",
      productLine: "Pokemon",
      setName: "Example Set",
      productName: "Example Card",
      title: "Example Card",
      number: "4/62",
      conditionText: "Near Mint",
      quantity: 1,
      priceAmountText: "120.00",
      priceAmountMinor: 12_000,
      photoUrl: "https://pictures.example/700.jpg",
      rowNumber: 900,
    };
    await admitExport(h.db, "older", older);
    await admitExport(h.db, "newer", { ...older, parsed: { ...older.parsed, customListings: [listing] } });
    expect(await liveExportRuntime(h.db).consumeConnection(connectionId)).toBe(2);
    const kept = await h.db.query(
      "SELECT custom_listings FROM channel_inventory_snapshots WHERE surface='live' ORDER BY snapshot_generation",
    );
    expect(kept.rows).toEqual([{ custom_listings: null }, { custom_listings: [listing] }]);
  });
});
