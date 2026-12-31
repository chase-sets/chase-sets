import { createHash } from "node:crypto";
import { beforeEach, expect, it, vi } from "vitest";
import type { ClaimedOperationReservation, ClaimedOutboundOperation } from "../../outbound-sync/domain/contracts";
import { canonicalJson } from "../../outbound-sync/domain/validation";
import { enqueueTrackingWriteBack } from "../../outbound-sync/api/tracking-writeback";
import { tcgplayerExternalListingId } from "../../tcgplayer-csv/domain/composition";
import { formatTcgplayerMinorUnits } from "../../tcgplayer-csv/domain/csv";
import type { ConnectorTransportServices } from "../api/transport";
import { describeDb, seller, target, transportContext, transportDatabase } from "./transport-test-support";

// A seller moves the extension to another browser while the old one still has work.
// Issue: https://github.com/chase-sets/chase-sets/issues/14943
describeDb("unpairing a browser that has work under way (synthetic, no provider authority)", () => {
  const h = transportDatabase("connector_unpair_work_14943");
  const sellerDigest = "5".repeat(64);
  const listing = ["publish", "update", "delist"];
  const writeBacks = ["tcgplayer-tracking-writeback", "tcgplayer-ship-without-tracking"];

  beforeEach(() => h.allowRaises());

  /** What the page sends: the pairing it was drawn with. */
  async function unpair() {
    const { pairingId, revision } = await h.services.connectorFeed.detail(target);
    await h.services.connectorFeed.unpair(target, pairingId!, revision!, seller);
    expect((await h.services.connectorFeed.detail(target)).state).toBe("unpaired");
  }
  async function claim(capabilities: readonly string[], token = h.token) {
    const response = await h.request("claim", { capabilities }, { token });
    expect(response.status).toBe(200);
    return ((await response.json()) as Awaited<ReturnType<ConnectorTransportServices["claim"]>>).reservation;
  }
  async function claimListing(token = h.token) {
    return (await claim(listing, token)) as ClaimedOperationReservation | null;
  }
  /** Asks to write to TCGplayer for a reservation; answers whether it may. */
  async function begin(reservationId: string, token = h.token) {
    const nonce = crypto.randomUUID();
    const response = await h.request("claim", { providerWindow: { phase: "begin", nonce, reservationId } }, { token });
    expect(response.status).toBe(200);
    return response.headers.get("X-Channel-Provider-Window") === nonce;
  }
  const opensAt = async () =>
    new Date(
      (
        await h.db.query<{ not_before: Date }>(
          "SELECT not_before FROM channel_connector_dispatch_windows WHERE connection_id=$1",
          [target.connectionId],
        )
      ).rows[0]!.not_before,
    ).getTime();
  const recover = () => h.services.outboundSync.recoverExpiredClaimedOperations();

  const sku = (operation: ClaimedOutboundOperation) =>
    tcgplayerExternalListingId(`product:${operation.listingId}`, "Near Mint");
  /** The extension's own record of a one-listing upload, sent before it writes anything. */
  function binding(work: ClaimedOperationReservation, pairingId: string) {
    const operation = work.operations[0]!;
    if (operation.payload.kind !== "draft") throw new Error("missing-draft");
    const { quantity, price } = operation.payload.draft;
    const members = [
      {
        operationId: operation.operationId,
        attemptId: operation.attemptId,
        claimGeneration: operation.claimGeneration,
        desiredStateSequence: operation.desiredStateSequence,
        payloadDigest: operation.payloadDigest,
        externalListingId: sku(operation),
        targetQuantity: quantity,
        targetPriceAmountMinor: price.amountMinor,
        externalKey: `product:${operation.listingId}`,
        basisTotalQuantity: 0,
        basisPriceAmountMinor: price.amountMinor,
        csvRow: {
          "TCGplayer Id": "101",
          "Product Line": "Magic",
          Condition: "Near Mint",
          "Add to Quantity": String(quantity),
          "TCG Marketplace Price": formatTcgplayerMinorUnits(price.amountMinor),
        },
      },
    ];
    const document = {
      connectionId: target.connectionId,
      reservationId: work.reservationId,
      pairingId,
      members,
      composedRows: members.map((member) => member.csvRow),
    };
    const batchDigest = createHash("sha256").update(canonicalJson(document)).digest("hex");
    return {
      reservationId: work.reservationId,
      seller: sellerDigest,
      stagedRun: {
        batchDigest,
        csvHeader: ["TCGplayer Id", "Product Line", "Condition", "Add to Quantity", "TCG Marketplace Price"],
        members,
      },
    };
  }
  async function prepare(listingId: string) {
    const desired = await h.enqueue(listingId);
    await h.db.query("UPDATE channels_channel_listing_links SET external_listing_id=$2 WHERE channel_listing_id=$1", [
      desired.channelListingId,
      tcgplayerExternalListingId(`product:${listingId}`, "Near Mint"),
    ]);
    await h.db.query(
      `INSERT INTO channel_tcgplayer_seller_bindings (connection_id,account_id,seller_digest,bound_at)
       VALUES ($1,$2,$3,now()) ON CONFLICT (connection_id) DO NOTHING`,
      [target.connectionId, target.accountId, sellerDigest],
    );
  }
  const runs = async () =>
    (
      await h.db.query<{ state: string; revision: string }>(
        "SELECT state,revision::text FROM channel_sync_runs WHERE connection_id=$1 ORDER BY sequence",
        [target.connectionId],
      )
    ).rows;
  const operation = async (listingId: string) =>
    (
      await h.db.query<{ status: string; terminal_reason: string | null }>(
        "SELECT status,terminal_reason FROM channel_outbound_operations WHERE listing_id=$1 ORDER BY enqueued_at",
        [listingId],
      )
    ).rows;

  it.each(["an upload to Staged", "a move to Live"] as const)(
    "keeps %s open for its whole lease, then records it once as unconfirmed",
    async (work) => {
      await prepare("moving");
      const reservation = (await claimListing())!;
      const bound = binding(reservation, h.pairingId);
      expect((await h.request("report", bound)).status).toBe(200);
      expect(await begin(reservation.reservationId)).toBe(true);
      if (work === "a move to Live") {
        const liveMove = {
          runId: `tcgplayer-staged-${bound.stagedRun.batchDigest}`,
          stagedReadback: { kind: "applied", counts: { preRows: 1, postRows: 1, members: 1 } },
        };
        expect((await h.request("report", { reservationId: reservation.reservationId, liveMove })).status).toBe(200);
      }
      const open = await runs();
      expect(open).toEqual([
        work === "a move to Live"
          ? { state: "awaiting-live-verification", revision: "1" }
          : { state: "awaiting-verification", revision: "0" },
      ]);

      await unpair();
      // Unpairing decides nothing about the upload, and the old browser can neither report nor ask for more.
      expect(await runs()).toEqual(open);
      expect((await h.request("claim", { capabilities: listing })).status).toBe(401);
      expect([401, 403]).toContain((await h.request("report", bound)).status);
      expect(await recover()).toBe(0);

      // The new browser gets the next listing, but may write nothing while the old upload may still land.
      const next = await h.pair();
      await prepare("waiting");
      const waiting = (await claimListing(next.token))!;
      expect(waiting.operations.map((claimed) => claimed.listingId)).toEqual(["waiting"]);
      expect(await begin(waiting.reservationId, next.token)).toBe(false);
      const refused = await h.request("report", binding(waiting, next.pairingId), { token: next.token });
      expect(refused.status).toBe(409);
      expect(await runs()).toEqual(open);

      vi.setSystemTime(Date.parse(reservation.leaseExpiresAt) + 1);
      await recover();
      const settled = await runs();
      expect(settled).toEqual([{ state: "application-unknown", revision: String(Number(open[0]!.revision) + 1) }]);
      expect(await operation("moving")).toEqual([{ status: "failed", terminal_reason: "outcome-unknown" }]);
      await recover();
      expect(await runs()).toEqual(settled);
      // The listing waits for a read of TCGplayer instead of being sent again.
      await h.enqueue("moving");
      const later = await claimListing(next.token);
      expect(later?.operations.map((claimed) => claimed.listingId) ?? []).not.toContain("moving");
    },
  );

  it("hands work the old browser had not started to the new one, once", async () => {
    await prepare("untouched");
    const first = (await claimListing())!;
    await unpair();
    const next = await h.pair();
    expect(await claimListing(next.token)).toBeNull();
    vi.setSystemTime(Date.parse(first.leaseExpiresAt) + 1);
    await recover();
    expect(await operation("untouched")).toEqual([{ status: "pending", terminal_reason: null }]);
    const second = (await claimListing(await next.refresh()))!;
    expect(second.operations.map((claimed) => claimed.operationId)).toEqual([first.operations[0]!.operationId]);
    expect(second.operations[0]!.claimGeneration).toBeGreaterThan(first.operations[0]!.claimGeneration);
    expect(await claimListing(await next.refresh())).toBeNull();
  });

  it("never records a tracking number as unconfirmed because the new browser had to wait for the old one", async () => {
    await prepare("holding");
    const old = (await claimListing())!;
    expect(await begin(old.reservationId)).toBe(true);
    await unpair();
    vi.setSystemTime(Date.now() + 20_000);
    const next = await h.pair();
    await enqueueTrackingWriteBack(h.db, {
      tenantId: transportContext.tenantId,
      sellerAccountId: target.accountId,
      at: new Date().toISOString(),
      payload: {
        version: 1,
        kind: "tracking-writeback",
        connectionId: target.connectionId,
        packageId: "package_moved",
        recordId: "record_moved",
        externalOrderReference: "order_moved",
        providerKey: "tcgplayer",
        labelReference: "label_moved",
        attemptKey: "attempt_moved",
        shippedMessage: null,
        carrier: "USPS",
        trackingIdentifier: "940011",
        publicUrl: null,
      },
    });
    const update = async () =>
      (
        await h.db.query<{ status: string; attempt_count: number }>(
          "SELECT status,attempt_count FROM channel_tracking_writeback_operations WHERE package_id='package_moved'",
        )
      ).rows[0];
    const early = await claim(writeBacks, next.token);
    const opens = await opensAt();
    // Given out now, its own lease would end before TCGplayer may be written to.
    expect(early).toBeNull();
    vi.setSystemTime(opens - 1);
    await recover();
    expect(await update()).toMatchObject({ status: "pending", attempt_count: 0 });
    vi.setSystemTime(opens);
    const token = await next.refresh();
    const ready = (await claim(writeBacks, token))!;
    expect(ready.operations).toHaveLength(1);
    expect(await begin(ready.reservationId, token)).toBe(true);
  });

  it("changes nothing but the pairing", async () => {
    await prepare("kept");
    const kept = async () => {
      const { e1 } = await h.effects();
      const other = await Promise.all(
        ["channel_connections", "channels_connection_publication_settings", "channel_tcgplayer_seller_bindings"].map(
          async (table) =>
            (await h.db.query(`SELECT * FROM ${table} WHERE connection_id=$1`, [target.connectionId])).rows,
        ),
      );
      return {
        links: e1.channels_channel_listing_links,
        operations: e1.channel_outbound_operations,
        inventory: (await h.db.query("SELECT * FROM channels_inventory_item_facts")).rows,
        other,
      };
    };
    const before = await kept();
    await unpair();
    expect(await kept()).toEqual(before);
    const next = await h.pair();
    expect(await kept()).toEqual(before);
    expect((await claimListing(next.token))?.operations).toHaveLength(1);
  });
});
