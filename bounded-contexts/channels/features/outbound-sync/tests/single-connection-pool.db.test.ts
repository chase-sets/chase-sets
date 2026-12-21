import { expect, it, vi } from "vitest";
import type { ConnectorTransportServices } from "../../connector-feed/api/transport";
import type { ConnectorTransportRouteServices } from "../../connector-feed/api/transport-routes";
import {
  describeDb,
  target,
  transportContext,
  transportDatabase,
} from "../../connector-feed/tests/transport-test-support";
import { channelProviderRegistry, createChannelProviderRegistry } from "../../publication-port/api/registry";
import type { ClaimedOperationReservation, ClaimedOutboundOperation } from "../domain/contracts";
import { syntheticAuthority } from "./order-pull-fixtures";
import { canonicalManualClaimLeasePolicySnapshotDigest } from "../../tcgplayer-csv/domain/validation";

function manualLeaseSnapshot(leaseMs: number) {
  const tuple = {
    policyKey: "channels.tcgplayer-manual-claim-lease" as const,
    value: { leaseMs },
    source: "fallback" as const,
    documentId: null,
    effectiveFrom: null,
    effectiveUntil: null,
    resolvedAt: "2026-10-07T12:00:00Z",
  };
  return { ...tuple, digest: canonicalManualClaimLeasePolicySnapshotDigest(tuple) };
}

// Channels' PgBouncer transaction pool has one server connection. Every path here holds a Channels transaction
// while it reads the outbound hold or settles a report; each runs on a one-connection client pool, where a second
// checkout from the same pool can only wait for the acquisition timeout.
describeDb("channels outbound paths on a single-connection pool", { timeout: 30_000 }, () => {
  const h = transportDatabase("single_connection_12536", {
    resolveTcgplayerOrderPullAuthority: async () => syntheticAuthority,
  });
  async function claim(
    service: ConnectorTransportRouteServices = h.services.connectorFeed,
    db = h.db,
  ): Promise<ClaimedOperationReservation<ClaimedOutboundOperation> | null> {
    const response = await h.request("claim", { capabilities: ["publish"] }, { service, db });
    expect(response.status).toBe(200);
    const value: Awaited<ReturnType<ConnectorTransportServices["claim"]>> = await response.json();
    return value.reservation as ClaimedOperationReservation<ClaimedOutboundOperation> | null;
  }
  async function operationStatus(listingId: string) {
    const result = await h.db.query<{ status: string }>(
      "SELECT status FROM channel_outbound_operations WHERE listing_id = $1",
      [listingId],
    );
    return result.rows.map((row) => row.status);
  }

  it("reserves a connector claim with the outbound hold read on the reservation transaction", async () => {
    await h.enqueue("single_claim");
    const single = h.singleConnectionServices();

    const reservation = await claim(single.services.connectorFeed, single.pool);

    expect(reservation?.operations.map((operation) => operation.listingId)).toEqual(["single_claim"]);
    expect(await operationStatus("single_claim")).toEqual(["in-flight"]);
  });

  it("settles a connector report and its replay on the authority transaction", async () => {
    await h.enqueue("single_report");
    const reservation = await claim();
    if (!reservation) throw new Error("missing-fixture-reservation");
    const single = h.singleConnectionServices();
    const body = {
      reservationId: reservation.reservationId,
      outcomes: reservation.operations.map((operation) => ({
        operationId: operation.operationId,
        attemptId: operation.attemptId,
        claimGeneration: operation.claimGeneration,
        desiredStateSequence: operation.desiredStateSequence,
        outcome: {
          kind: "applied",
          result: { kind: "succeeded", externalListingId: `external_${operation.listingId}` },
        },
      })),
    };
    const report = () => h.request("report", body, { service: single.services.connectorFeed, db: single.pool });

    expect((await report()).status).toBe(200);
    expect(await operationStatus("single_report")).toEqual(["succeeded"]);
    expect((await report()).status).toBe(200);
  });

  it("composes a manual TCGplayer CSV run with the outbound hold read on the run transaction", async () => {
    await h.db.query(
      `INSERT INTO channels_listing_publication_facts
      (listing_id,account_id,inventory_item_id,catalog_item_id,price_amount,price_currency_code,quantity_cap,
       selected_options,selected_option_key,listing_status,updated_at,listing_stream_version)
      VALUES ('manual',$1,'item_manual','catalog_manual','1.00','USD',10,'[]','','active',now(),7)`,
      [target.accountId],
    );
    await h.db.query(
      `INSERT INTO channels_external_product_reference_facts VALUES ('tcgplayer','sku:2001','catalog_manual','[]','','linked',now(),1)`,
    );
    await h.db.query(
      `INSERT INTO channels_external_catalog_item_reference_facts VALUES ('tcgplayer','product:1001','catalog_manual','linked',now(),1)`,
    );
    const at = new Date().toISOString();
    const staged = await h.services.tcgplayerCsv.ingestTcgplayerExportSnapshot({
      snapshotId: "snapshot_single_connection",
      connectionId: target.connectionId,
      surface: "staged",
      csv: "TCGplayer Id,Total Quantity,Add to Quantity,TCG Marketplace Price\n1001,0,0,1.00",
      limits: { maxRecords: 1 },
      ingestedAt: at,
      capturedAt: at,
      capturedAtSource: "operator-declared",
    });
    expect(staged.kind).toBe("parsed");
    await h.enqueue("manual");
    const single = h.singleConnectionServices();

    const composed = await single.services.tcgplayerCsv.composeTcgplayerSyncRun(
      {
        runId: "run_single_connection",
        connectionId: target.connectionId,
        claimant: { claimantKind: "manual", claimantId: transportContext.audit.performedByUserId },
        leaseMs: 60_000,
        manualClaimLeasePolicySnapshot: manualLeaseSnapshot(60_000),
        resolvedPolicy: { maxRowsPerBatch: 100 },
        composedAt: new Date().toISOString(),
      },
      transportContext,
    );

    expect(composed?.run.state).toBe("composed");
    expect(await operationStatus("manual")).toEqual(["in-flight"]);
  });

  it("schedules a live export with the outbound hold read on the schedule transaction", async () => {
    const single = h.singleConnectionServices();

    await expect(
      single.services.outboundSync.scheduleDueLiveExports({ registry: channelProviderRegistry }),
    ).resolves.toBe(1);
  });

  it("schedules an order pull with the outbound hold read on the schedule transaction", async () => {
    const single = h.singleConnectionServices();

    await expect(
      single.services.outboundSync.scheduleDueOrderPulls({ registry: channelProviderRegistry }),
    ).resolves.toBe(1);
  });

  it("claims inline work with the outbound hold read on the claim transaction", async () => {
    await h.enqueue("single_inline");
    const single = h.singleConnectionServices();
    const providerCall = vi.fn(async () => ({ kind: "succeeded" as const, externalListingId: "external_inline" }));
    const registry = createChannelProviderRegistry([
      {
        identity: { providerKey: "tcgplayer", environment: "sandbox" },
        setup: {
          providerKey: "tcgplayer",
          environment: "sandbox",
          requirements: { credential: "not-required", requiredPolicyKeys: [], binding: "one-or-more-current" },
        },
        publication: {
          execution: "inline",
          publishListing: providerCall,
          updatePriceQuantity: providerCall,
          delistListing: providerCall,
          fetchChannelState: async () => ({
            kind: "complete",
            items: [],
            collectedCount: 0,
            authorityTotal: 0,
            pageCount: 1,
          }),
          fetchSales: async () => ({ kind: "complete", lines: [], collectedCount: 0, authorityTotal: 0, pageCount: 1 }),
        },
      },
    ]);

    await expect(
      single.services.outboundSync.processNextInlineOperation({ registry, claimOwnerId: "single-connection-inline" }),
    ).resolves.toBe(1);
    expect(providerCall).toHaveBeenCalledTimes(1);
    expect(await operationStatus("single_inline")).toEqual(["succeeded"]);
  });
});
