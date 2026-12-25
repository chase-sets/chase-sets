import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import { isTransientProjectionError } from "@chase-sets/event-core/projector";
import { withPgTransaction, type PgQueryable } from "@chase-sets/event-core-postgres";
import { createConnectionEpochs } from "../../connections/api/owner-epochs";
import {
  describeDb,
  seller,
  target,
  transportContext,
  transportDatabase,
} from "../../connector-feed/tests/transport-test-support";
import {
  deriveTrackingWriteBackOperationId,
  enqueueTrackingWriteBack,
  reserveTrackingWriteBack,
} from "../../outbound-sync/api/tracking-writeback";
import { syntheticAuthority } from "../../outbound-sync/tests/order-pull-fixtures";
import { channelProviderRegistry } from "../../publication-port/api/registry";
import { persistTcgplayerExportSnapshot } from "../../tcgplayer-csv/api/runtime";
import { parseTcgplayerFullExport } from "../../tcgplayer-csv/domain/csv";
import { historyHeader, parseHistoryFile } from "../../tcgplayer-orders/domain/history-file";
import { recordHistoryFile } from "../../tcgplayer-orders/read-model/history";
import { createAccountClosure } from "../api/account-closure";
import { createTcgplayerAccountClosure } from "../api/tcgplayer";

type Shop = typeof target;
const second: Shop = { accountId: target.accountId, connectionId: "connection_second" };
const other: Shop = { accountId: "acc_other", connectionId: "connection_other" };
const closedAt = new Date("2026-10-07T12:00:00.000Z");
const liveExports = { capabilities: ["tcgplayer-live-export", "tcgplayer-order-pull"] };

describeDb("TCGplayer data of a closed Chase Sets account", () => {
  const h = transportDatabase("tcgplayer_account_closure", {
    resolveTcgplayerOrderPullAuthority: async () => syntheticAuthority,
    readChannelHealthHold: async () => false,
  });
  // The worker closes accounts, with its own pool and without the connector service the API has.
  const close = (accountId = target.accountId) =>
    h.singleConnectionServices("worker").services.closeAccountConnections(accountId, closedAt);
  const rows = async (sql: string, values: readonly unknown[] = []) => (await h.db.query(sql, values)).rows;
  const disconnects = async (connectionId: string) =>
    (
      await rows(
        `SELECT event_type FROM event_store_events WHERE stream_id=$1 AND event_type='channels.connection.disconnected'`,
        [`channels.connection-${connectionId}`],
      )
    ).length;

  /** One order the extension sent, with its buyer's address. */
  async function order(connectionId: string, reference: string) {
    const id = JSON.stringify([connectionId, "order", reference]);
    await h.db.query(
      `INSERT INTO channel_connector_inbound_events
         (provider_event_id,provider_name,event_kind,provider_object_reference,received_at)
       VALUES ($1,'tcgplayer','order',$2,now())`,
      [id, reference],
    );
    await h.db.query(
      `INSERT INTO channel_connector_inbound_payloads (provider_event_id,inbound_kind,received_at,payload)
       VALUES ($1,'order',now(),'{"version":1,"records":[{"kind":"order","shipTo":{"name":"Synthetic Recipient"}}]}')`,
      [id],
    );
  }
  function snapshot(db: PgQueryable, connectionId: string) {
    const parsed = parseTcgplayerFullExport(
      {
        surface: "staged",
        csv: "TCGplayer Id,Condition,Total Quantity,Add to Quantity,TCG Marketplace Price\r\n90000001,Near Mint,1,0,0.26",
      },
      { maxRecords: 1 },
    );
    if (parsed.kind !== "parsed") throw new Error("The export did not parse.");
    return persistTcgplayerExportSnapshot(db, {
      snapshotId: `snapshot_${connectionId}`,
      connectionId,
      surface: "staged",
      parsed,
      ingestedAt: closedAt.toISOString(),
      capturedAt: closedAt.toISOString(),
      capturedAtSource: "ingest",
    });
  }
  const history = (db: PgQueryable, accountId: string) =>
    recordHistoryFile(
      db,
      accountId,
      parseHistoryFile(`${historyHeader}\nSHOP-1,2026-08-02T20:30:40Z,completed,101,1,1.01`),
      randomUUID(),
      "a".repeat(64),
    );
  async function store(shop: Shop) {
    await order(shop.connectionId, "order.v1:a");
    await withPgTransaction(h.db, (db) => snapshot(db, shop.connectionId));
  }
  async function left(shop: Shop) {
    const counted: Record<string, number> = {};
    for (const [table, where] of [
      ["channel_connector_inbound_payloads", "provider_event_id::jsonb->>0=$1"],
      ["channel_inventory_snapshots", "connection_id=$1"],
      ["channel_inventory_snapshot_rows", "connection_id=$1"],
      ["channel_export_schema_pins", "connection_id=$1"],
      ["channel_order_history", "account_id=$1"],
      ["channel_order_history_files", "account_id=$1"],
    ] as const)
      counted[table] = (
        await rows(`SELECT 1 FROM ${table} WHERE ${where}`, [
          where.startsWith("account_id") ? shop.accountId : shop.connectionId,
        ])
      ).length;
    return counted;
  }
  const full = {
    channel_connector_inbound_payloads: 1,
    channel_inventory_snapshots: 1,
    channel_inventory_snapshot_rows: 1,
    channel_export_schema_pins: 1,
    channel_order_history: 1,
    channel_order_history_files: 1,
  };
  const empty = Object.fromEntries(Object.keys(full).map((table) => [table, 0]));

  it("clears every connection of the account once and leaves another seller alone", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    await h.connection(second.connectionId);
    await h.connection(other.connectionId, other.accountId);
    for (const shop of [target, second, other]) await store(shop);
    for (const { accountId } of [target, other]) await withPgTransaction(h.db, (db) => history(db, accountId));
    expect([await left(target), await left(second), await left(other)]).toEqual([full, full, full]);

    await close();
    await close();

    expect([await left(target), await left(second), await left(other)]).toEqual([empty, empty, full]);
    expect([await disconnects(target.connectionId), await disconnects(second.connectionId)]).toEqual([1, 1]);
    expect(await disconnects(other.connectionId)).toBe(0);
    expect(
      await rows("SELECT account_id FROM channel_tcgplayer_seller_binding_accounts WHERE closed_at IS NOT NULL"),
    ).toEqual([{ account_id: target.accountId }]);
    // The order's number stays, so the same message can't be read as new.
    expect(await rows("SELECT 1 FROM channel_connector_inbound_events")).toHaveLength(3);
    expect(warn.mock.calls.filter(([text]) => String(text).includes("forgets unread TCGplayer orders"))).toEqual([
      [expect.any(String), { connectionId: second.connectionId, orders: 1 }],
      [expect.any(String), { connectionId: target.connectionId, orders: 1 }],
    ]);
  });

  it("clears an account whose seller had already disconnected", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    await store(target);
    await h.services.connections.disconnectChannelConnection(target, transportContext);
    expect((await left(target)).channel_connector_inbound_payloads).toBe(1);
    await close();
    expect(await left(target)).toEqual(empty);
    expect(await disconnects(target.connectionId)).toBe(1);
  });

  it("ends the extension's access and refuses what it or the seller sends later", async () => {
    await h.services.outboundSync.scheduleDueLiveExports({ registry: channelProviderRegistry });
    vi.setSystemTime(new Date(Date.now() + 30_000));
    const claimed = await h.request("claim", liveExports);
    expect(claimed.status).toBe(200);
    const { reservation } = (await claimed.json()) as {
      reservation: { reservationId: string; operations: readonly { operationKind: string }[] };
    };
    expect(reservation.operations.map((operation) => operation.operationKind)).toEqual(["tcgplayer-live-export"]);

    await close();
    await h.projectConnection();

    for (const [operation, body, status] of [
      ["claim", liveExports, 401],
      ["report", { reservationId: reservation.reservationId, outcomes: [] }, 403],
      [
        "ingest",
        { inboundKind: "order", externalReference: "order.v1:late", payload: { version: 1, records: [] } },
        403,
      ],
    ] as const)
      expect((await h.request(operation, body)).status, operation).toBe(status);
    expect(await rows("SELECT state FROM channel_connector_pairings")).toEqual([{ state: "closed" }]);
    for (const table of ["channel_live_export_operations", "channel_live_export_schedules"])
      expect(await rows(`SELECT 1 FROM ${table}`), table).toEqual([]);

    await h.services.outboundSync.scheduleDueLiveExports({ registry: channelProviderRegistry });
    expect(await rows("SELECT 1 FROM channel_live_export_operations")).toEqual([]);
    await expect(h.services.connectorFeed.createPairingCode(target, seller)).rejects.toThrow();
    await expect(h.connection("connection_late")).rejects.toMatchObject({ code: "invalid-transition" });
    await expect(withPgTransaction(h.db, (db) => snapshot(db, target.connectionId))).resolves.toBeNull();
    await expect(withPgTransaction(h.db, (db) => history(db, target.accountId))).resolves.toBeNull();
    expect(await left(target)).toEqual(empty);
  });

  it("closes waiting work as not done and claimed work as unknown", async () => {
    await h.enqueue("waiting");
    const shippedMark = (name: string) => ({
      kind: "ship-without-tracking" as const,
      version: 1 as const,
      connectionId: target.connectionId,
      packageId: `pkg_${name}`,
      recordId: `record_${name}`,
      externalOrderReference: `TCG-${name}`,
      providerKey: "tcgplayer" as const,
      labelReference: `label_${name}`,
      attemptKey: `attempt_${name}`,
      shippedMessage: null,
    });
    const at = (seconds: number) => new Date(closedAt.getTime() + seconds * 1000).toISOString();
    for (const [index, name] of ["held", "waiting"].entries())
      await enqueueTrackingWriteBack(h.db, {
        tenantId: transportContext.tenantId as never,
        sellerAccountId: target.accountId as never,
        payload: shippedMark(name),
        at: at(index),
      });
    const claim = await reserveTrackingWriteBack(h.db, {
      connectionId: target.connectionId,
      providerIdentity: { providerKey: "tcgplayer", environment: "production" },
      claimant: { claimantKind: "connector", claimantId: "connector_closing" },
      reservationId: "reservation_closing",
      reservedAt: at(2),
      leaseExpiresAt: at(60),
      attemptId: "attempt_closing",
      operationKinds: ["tcgplayer-ship-without-tracking"],
    });
    const id = (name: string) =>
      deriveTrackingWriteBackOperationId({
        kind: "ship-without-tracking",
        connectionId: target.connectionId,
        attemptKey: `attempt_${name}`,
      });
    expect(claim?.operationId).toBe(id("held"));
    const marks = async () =>
      Object.fromEntries(
        (await rows("SELECT operation_id,status,outcome FROM channel_tracking_writeback_operations")).map((row) => [
          row.operation_id === id("held") ? "held" : "waiting",
          [row.status, row.outcome],
        ]),
      );
    const reported = async () =>
      (
        await rows(
          `SELECT payload->>'recordId' AS record,payload->>'state' AS state,payload->>'reason' AS reason
           FROM event_store_events WHERE event_type='channels.tracking-writeback.reported' ORDER BY global_position`,
        )
      ).map((row) => [row.record, row.state, row.reason]);

    await close();
    await h.projectConnection();
    vi.setSystemTime(new Date(at(30)));
    await h.services.outboundSync.recoverExpiredClaimedOperations();

    const notConnected = { kind: "rejected", reason: "not-connected" };
    expect(await marks()).toEqual({ held: ["in-flight", null], waiting: ["failed", notConnected] });
    expect(await reported()).toEqual([["record_waiting", "rejected", "not-connected"]]);
    expect(await rows("SELECT status,terminal_reason FROM channel_outbound_operations")).toEqual([
      { status: "failed", terminal_reason: "connection-disconnected" },
    ]);

    vi.setSystemTime(new Date(at(61)));
    await h.services.outboundSync.recoverExpiredClaimedOperations();
    await h.services.outboundSync.recoverExpiredClaimedOperations();
    expect((await marks()).held).toEqual(["failed", { kind: "outcome-unknown", reason: "lease-expired" }]);
    expect(await reported()).toEqual([
      ["record_waiting", "rejected", "not-connected"],
      ["record_held", "unknown", "lease-expired"],
    ]);
  });

  it("keeps no inventory that was being stored while the account closed", async () => {
    const storing = withPgTransaction(h.db, (db) =>
      snapshot(
        {
          query: (async (sql: string, values?: readonly unknown[]) => {
            // The rows are written but not committed, so the closure can't see them to delete them.
            if (sql.includes("FOR SHARE")) await close();
            return db.query(sql, values as unknown[]);
          }) as PgQueryable["query"],
        },
        target.connectionId,
      ),
    );
    await expect(storing).rejects.toThrow("ended while its snapshot was stored");
    expect(await left(target)).toEqual(empty);
  });

  it("deletes order history that was being imported when the account closed", async () => {
    let closing: Promise<void> | undefined;
    await withPgTransaction(h.db, async (db) => {
      expect(await history(db, target.accountId)).toBe(1);
      // Waits for the account's lock, which this import holds until it commits.
      closing = close();
      await new Promise((resolve) => setTimeout(resolve, 250));
    });
    await closing;
    expect(await left(target)).toEqual(empty);
  });

  it("goes on where it stopped when one delivery can't delete everything", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    for (const reference of ["order.v1:a", "order.v1:b", "order.v1:c"]) await order(target.connectionId, reference);
    const small = createAccountClosure({
      db: h.db,
      parts: [
        createTcgplayerAccountClosure({
          db: h.db,
          connectionEpochs: createConnectionEpochs(h.db),
          connectorFeed: h.services.connectorFeed,
          context: () => transportContext,
          batchRows: 1,
          maxBatches: 2,
        }),
      ],
    });
    const error = await small(target.accountId, closedAt).catch((caught: unknown) => caught);
    expect(isTransientProjectionError(error)).toBe(true);
    expect(await rows("SELECT 1 FROM channel_connector_inbound_payloads")).toHaveLength(1);
    await close();
    expect(await left(target)).toEqual(empty);
    expect(await disconnects(target.connectionId)).toBe(1);
  });
});
