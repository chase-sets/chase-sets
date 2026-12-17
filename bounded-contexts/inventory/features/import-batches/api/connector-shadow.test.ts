import { describe, expect, it, vi } from "vitest";
import type { PgQueryResult, PgQueryable } from "@chase-sets/event-core-postgres";
import { InventoryDomainError } from "../../../support/runtime-support/common";
import {
  connectorShadowIdentity,
  ingestConnectorLiveSnapshot,
  type ConnectorShadowDependencies,
  type InventoryConnectorLiveSnapshot,
} from "./connector-shadow";
import { prepareInventoryImportSnapshot } from "./safe-snapshot";

type Shadow = {
  batch_id: string;
  connection_id: string;
  export_sequence: number;
  superseded: boolean;
  refusal: string | null;
};

/** The marker table only, as the ingest reads and writes it; the batch itself is the enqueue fake's. */
class ShadowDb implements PgQueryable {
  shadows: Shadow[] = [];
  locations: string[] = ["loc_shelf"];
  removals = 0;
  log: string[] = [];
  queries: string[] = [];
  async query<Row = Record<string, unknown>>(
    sql: string,
    values: readonly unknown[] = [],
  ): Promise<PgQueryResult<Row>> {
    this.queries.push(sql);
    const result = (rows: unknown[]) => ({ rows: rows as Row[], rowCount: rows.length });
    if (sql.includes("pg_advisory_xact_lock")) {
      this.log.push(`lock ${String(values[0])}`);
      return result([]);
    }
    if (sql.includes("INSERT INTO inventory_import_connector_shadows")) this.log.push("marker");
    if (sql.includes("INSERT INTO inventory_import_connector_shadows")) {
      if (!this.shadows.some((shadow) => shadow.batch_id === values[0]))
        this.shadows.push({
          batch_id: String(values[0]),
          connection_id: String(values[2]),
          export_sequence: Number(values[4]),
          superseded: false,
          refusal: null,
        });
      return result([]);
    }
    if (sql.includes("SET superseded_at = now()")) {
      const mine = this.shadows.filter((shadow) => shadow.connection_id === values[1]);
      const newest = Math.max(...mine.map((shadow) => shadow.export_sequence));
      for (const shadow of mine) if (shadow.export_sequence < newest) shadow.superseded = true;
      return result([]);
    }
    if (sql.includes("superseded_at IS NOT NULL AS superseded"))
      return result(
        this.shadows.filter((shadow) => shadow.batch_id === values[0]).map(({ superseded }) => ({ superseded })),
      );
    if (sql.includes("SET refusal = $3")) {
      for (const shadow of this.shadows) if (shadow.batch_id === values[0]) shadow.refusal = String(values[2]);
      return result([]);
    }
    if (sql.includes("FROM inventory_storage_locations"))
      return result(this.locations.map((storage_location_id) => ({ storage_location_id })));
    if (sql.includes("INSERT INTO inventory_import_source_cleanup")) {
      this.removals += 1;
      return result([]);
    }
    throw new Error(`unexpected query: ${sql}`);
  }
}

const header = [
  "TCGplayer Id",
  "Product Line",
  "Set Name",
  "Product Name",
  "Title",
  "Number",
  "Rarity",
  "Condition",
  "TCG Market Price",
  "TCG Direct Low",
  "TCG Low Price With Shipping",
  "TCG Low Price",
  "Total Quantity",
  "Add to Quantity",
  "TCG Marketplace Price",
  "Photo URL",
];
const liveRow = (rowNumber: number, sku: string, total: string) => ({
  rowNumber,
  values: Object.fromEntries(
    header.map((column) => [
      column,
      (
        {
          "TCGplayer Id": sku,
          "Product Line": "Pokemon",
          "Product Name": "Eevee ex",
          Condition: "Near Mint",
          "Total Quantity": total,
          "Add to Quantity": "0",
          "TCG Marketplace Price": "1.25",
        } as Record<string, string>
      )[column] ?? "",
    ]),
  ),
});

function snapshot(overrides: Partial<InventoryConnectorLiveSnapshot> = {}): InventoryConnectorLiveSnapshot {
  return {
    accountId: "acc_seller",
    connectionId: "conn_tcgplayer",
    snapshotId: "cisn_one",
    exportSequence: "4",
    capturedAt: "2026-12-16T12:00:00.000Z",
    contentSha256: "a".repeat(64),
    rows: [liveRow(2, "7001001", "3"), liveRow(3, "7001002", "0")],
    ...overrides,
  };
}

function enqueueFake(log?: string[]) {
  return vi.fn<ConnectorShadowDependencies["enqueue"]>(async (params) => {
    log?.push("enqueue");
    // The same preparation enqueueCreateBatchJob runs first, so a refused Live file fails here too.
    prepareInventoryImportSnapshot(params);
    return undefined;
  });
}

describe("connector Live export shadow imports (issue 12490 criterion 4)", () => {
  it("queues a replace-mode TCGplayer batch under a snapshot-derived identity that a replay reuses", async () => {
    const db = new ShadowDb();
    const enqueue = enqueueFake();
    const first = await ingestConnectorLiveSnapshot({ db, enqueue }, snapshot());
    const replay = await ingestConnectorLiveSnapshot({ db, enqueue }, snapshot());

    const identity = connectorShadowIdentity(snapshot());
    // Workers before this release claim only create, create-snapshot-v1 and commit, so they never run a shadow.
    expect(identity.jobKind).toBe("create-connector-shadow-v1");
    expect(first).toEqual({ batchId: identity.batchId, outcome: "queued" });
    expect(replay).toEqual(first);
    expect(db.shadows).toHaveLength(1);
    expect(enqueue).toHaveBeenCalledTimes(2);
    for (const call of enqueue.mock.calls) {
      expect(call[0]).toMatchObject({
        accountId: "acc_seller",
        sourceKey: "tcgplayer-csv",
        quantityMode: "replace",
        defaultStorageLocationId: "loc_shelf",
      });
      expect(call[2]).toEqual(identity);
      expect(call[1].audit.forAccountId).toBe("acc_seller");
    }
    expect(prepareInventoryImportSnapshot(enqueue.mock.calls[0]![0]).header.quantityMode).toBe("replace");
  });

  it("takes the connection's lock before any marker is written or read, and creates the batch only after its marker", async () => {
    const db = new ShadowDb();
    const enqueue = enqueueFake(db.log);
    await ingestConnectorLiveSnapshot({ db, enqueue }, snapshot());
    expect(db.log).toEqual(["lock inventory-import-connector-shadow/acc_seller/conn_tcgplayer", "marker", "enqueue"]);
    expect(db.queries.findIndex((sql) => sql.includes("pg_advisory_xact_lock"))).toBe(0);
    expect(db.queries.some((sql) => sql.includes("FOR UPDATE"))).toBe(true);
  });

  it("never recreates a batch for a replayed snapshot whose marker a newer export superseded or removed", async () => {
    const db = new ShadowDb();
    const enqueue = enqueueFake();
    await ingestConnectorLiveSnapshot({ db, enqueue }, snapshot({ snapshotId: "cisn_x", exportSequence: "3" }));
    await ingestConnectorLiveSnapshot({ db, enqueue }, snapshot({ snapshotId: "cisn_y", exportSequence: "4" }));
    // Cleanup removed X's marker with its batch; its replay must not bring the batch back.
    db.shadows = db.shadows.filter((shadow) => shadow.export_sequence !== 3);
    enqueue.mockClear();
    expect(
      await ingestConnectorLiveSnapshot({ db, enqueue }, snapshot({ snapshotId: "cisn_x", exportSequence: "3" })),
    ).toMatchObject({ outcome: "superseded" });
    expect(enqueue).not.toHaveBeenCalled();
  });

  it("names a different batch for each snapshot, connection and account, and pins the job to the export content", () => {
    const base = connectorShadowIdentity(snapshot());
    for (const other of [
      snapshot({ snapshotId: "cisn_two" }),
      snapshot({ connectionId: "conn_other" }),
      snapshot({ accountId: "acc_other" }),
    ])
      expect(connectorShadowIdentity(other).batchId).not.toBe(base.batchId);
    const changed = connectorShadowIdentity(snapshot({ contentSha256: "b".repeat(64) }));
    expect(changed.batchId).toBe(base.batchId);
    expect(changed.inputFingerprint).not.toBe(base.inputFingerprint);
  });

  it("supersedes older shadows of the connection and never queues an export older than one it already has", async () => {
    const db = new ShadowDb();
    const enqueue = enqueueFake();
    const older = await ingestConnectorLiveSnapshot(
      { db, enqueue },
      snapshot({ snapshotId: "cisn_a", exportSequence: "4" }),
    );
    const newer = await ingestConnectorLiveSnapshot(
      { db, enqueue },
      snapshot({ snapshotId: "cisn_b", exportSequence: "6" }),
    );
    const late = await ingestConnectorLiveSnapshot(
      { db, enqueue },
      snapshot({ snapshotId: "cisn_c", exportSequence: "5" }),
    );
    const otherConnection = await ingestConnectorLiveSnapshot(
      { db, enqueue },
      snapshot({ snapshotId: "cisn_d", connectionId: "conn_other", exportSequence: "1" }),
    );

    expect([older.outcome, newer.outcome, late.outcome, otherConnection.outcome]).toEqual([
      "queued",
      "queued",
      "superseded",
      "queued",
    ]);
    expect(db.shadows.map((shadow) => [shadow.export_sequence, shadow.superseded])).toEqual([
      [4, true],
      [6, false],
      [5, true],
      [1, false],
    ]);
    expect(enqueue).toHaveBeenCalledTimes(3);
    expect(db.removals).toBe(4);
  });

  it("records an export Inventory refuses on its marker and passes it, but lets any other failure retry", async () => {
    const db = new ShadowDb();
    const refused = vi.fn<ConnectorShadowDependencies["enqueue"]>(async () => {
      throw new InventoryDomainError("TCGplayer Live snapshots require a separate replace import.");
    });
    expect(await ingestConnectorLiveSnapshot({ db, enqueue: refused }, snapshot())).toMatchObject({
      outcome: "refused",
    });
    expect(db.shadows[0]!.refusal).toBe("TCGplayer Live snapshots require a separate replace import.");

    const broken = vi.fn<ConnectorShadowDependencies["enqueue"]>(async () => {
      throw new Error("connection reset");
    });
    await expect(
      ingestConnectorLiveSnapshot({ db, enqueue: broken }, snapshot({ snapshotId: "cisn_two", exportSequence: "5" })),
    ).rejects.toThrow("connection reset");
  });

  it("still checks the listings when the seller has no storage location yet", async () => {
    const db = new ShadowDb();
    db.locations = [];
    const enqueue = enqueueFake();
    expect(await ingestConnectorLiveSnapshot({ db, enqueue }, snapshot())).toMatchObject({ outcome: "queued" });
    expect(enqueue.mock.calls[0]![0].defaultStorageLocationId).toBeNull();
  });

  it.each([
    ["exportSequence", "0"],
    ["contentSha256", "not-a-digest"],
    ["capturedAt", "yesterday"],
    ["accountId", ""],
  ] as const)("refuses a malformed snapshot (%s) before writing anything", async (field, value) => {
    const db = new ShadowDb();
    await expect(
      ingestConnectorLiveSnapshot({ db, enqueue: enqueueFake() }, snapshot({ [field]: value })),
    ).rejects.toThrow("malformed");
    expect(db.shadows).toEqual([]);
  });
});
