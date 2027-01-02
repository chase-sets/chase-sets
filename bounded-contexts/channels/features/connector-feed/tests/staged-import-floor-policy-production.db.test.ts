import { describe, expect, it } from "vitest";
import { Hono } from "hono";
import { createPostgresEventStore, withPgTransaction } from "@chase-sets/event-core-postgres";
import { createPolicyRuntime } from "@chase-sets/platform-policy/runtime";
import { toTransportEvent } from "@chase-sets/event-core/transport";
import type { JsonValue } from "@chase-sets/primitives/json";
import { module as channelsModule } from "../../../index";
import { createChannelsPolicyConsoleSource } from "../../../support/runtime-support/policy-console-source";
import { channelOutboundKillSwitchPolicy } from "../../reconciliation/domain/policy";
import { tcgplayerStagedImportDispatchPolicy } from "../domain/staged-import-policy";
import { decodeStagedImportDispatchPolicyResponse } from "../domain/staged-import-dispatch-policy";
import { connectorAuditRoutes } from "../domain/contracts";
import { connectorFeedSchemaMigrations } from "../read-model/schema";
import type { ClaimedOperationReservation } from "../../outbound-sync/domain/contracts";
import { channelProviderRegistry } from "../../publication-port/api/registry";
import { connectorPolicyDefaults } from "../domain/policy";
import { readListingsInPlace } from "../../outbound-sync/api/listings-in-place";
import { tcgplayerExternalListingId } from "../../tcgplayer-csv/domain/composition";
import { stagedLiveBasisMaxAgeSeconds } from "../domain/staged-live-basis";
import { describeDb, seller, target, transportContext, transportDatabase } from "./transport-test-support";

describeDb("staged-import-floor-policy-production", () => {
  const h = transportDatabase("staged_import_floor_8049");
  async function activate() {
    const eventStore = createPostgresEventStore({ pool: h.db });
    const result = await createPolicyRuntime({ eventStore, db: h.db }).createPolicyDocument(
      tcgplayerStagedImportDispatchPolicy,
      {
        status: "active",
        value: { minimumRequestStartIntervalSeconds: 60 },
        effectiveFrom: "2026-01-01T00:00:00Z",
        effectiveUntil: null,
        actorUserId: seller.userId,
      },
      transportContext,
    );
    const handlers = h.services.projectors.find(
      (row) => row.projectionName === "platform-policy-document-projection",
    )?.handlers;
    if (!handlers) throw new Error("missing-policy-producer");
    for (const event of await eventStore.readStream({ streamId: `platform-policy.document-${result.documentId}` }))
      await handlers[event.eventType]?.(toTransportEvent(event));
    return result.documentId;
  }
  /** The listing's row is gone after its change was handed out. */
  const loseRow = () =>
    h.db.query("UPDATE channels_channel_listing_links SET external_listing_id=NULL WHERE connection_id=$1", [
      target.connectionId,
    ]);
  async function reserve() {
    await h.enqueue("staged-floor-synthetic");
    const response = await h.request("claim", { capabilities: ["publish"] });
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.reservation).not.toBeNull();
    return body.reservation.reservationId as string;
  }
  function read(reservationId: string, query = "", token = h.token) {
    const mount = channelsModule.buildApis(h.services).find((row) => row.mountPath === "/channel-connector/oauth");
    if (!(mount?.router instanceof Hono)) throw new Error("missing-credential-mount");
    return mount.router.request(
      `/tcgplayer-staged-import-dispatch-policy?reservationId=${reservationId}&requestNonce=${"a".repeat(32)}${query}`,
      { headers: { Authorization: `Bearer ${token}` } },
    );
  }
  it("serves the real v1 producer with one audit, no heartbeat/reservation/report/ingest effects and content-only revisions", async () => {
    const documentId = await activate();
    const reservationId = await reserve();
    const before = await h.effects();
    const response = await read(reservationId);
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    const first = decodeStagedImportDispatchPolicyResponse(await response.json());
    expect(first).toMatchObject({
      schemaVersion: 1,
      connectionId: target.connectionId,
      pairingId: h.pairingId,
      reservationId,
      policy: { documentId, value: { minimumRequestStartIntervalSeconds: 60 } },
    });
    const after = await h.effects();
    expect(after.e1).toEqual(before.e1);
    expect(after.e2).toEqual(before.e2);
    expect(after.e3).toHaveLength(before.e3.length + 1);
    await h.db.query("UPDATE platform_policy_documents SET value=$2::jsonb WHERE document_id=$1", [
      documentId,
      JSON.stringify({ minimumRequestStartIntervalSeconds: 61 }),
    ]);
    const second = decodeStagedImportDispatchPolicyResponse(await (await read(reservationId)).json());
    expect(second.policy.revision).not.toBe(first.policy.revision);
    expect(second.policy.value.minimumRequestStartIntervalSeconds).toBe(61);
    expect(second.policy.documentId).toBe(first.policy.documentId);
  });
  it("binds preparation to current desired membership and never substitutes Catalog IDs for seller SKUs", async () => {
    await activate();
    const reservationId = await reserve();
    await loseRow();
    const basis = async () => (await read(reservationId, "&basis=current")).json();
    expect(await basis()).toMatchObject({
      dispatch: { connectionId: target.connectionId, pairingId: h.pairingId, reservationId },
      // The founder app's micro-batch size caps the batch policy's default of 500.
      maxRows: 250,
      members: [{ current: true, externalListingId: null, desiredStateSequence: "1", listingRevision: "7" }],
      // No TCGplayer seller has been confirmed for this connection yet.
      seller: null,
    });
    await h.db.query(
      `INSERT INTO channel_tcgplayer_seller_bindings (connection_id,account_id,seller_digest,bound_at)
       VALUES ($1,$2,$3,now())`,
      [target.connectionId, target.accountId, "5".repeat(64)],
    );
    expect((await basis()).seller).toBe("5".repeat(64));
    await h.db.query("UPDATE channels_channel_listing_links SET external_listing_id=$1 WHERE connection_id=$2", [
      "tcgplayer:11:product:123:0:",
      target.connectionId,
    ]);
    expect((await basis()).members).toMatchObject([
      { current: true, externalListingId: "tcgplayer:11:product:123:0:" },
    ]);
    await h.enqueue("staged-floor-synthetic", 2);
    expect((await basis()).members).toMatchObject([{ current: false, externalListingId: null }]);
    expect((await read(reservationId, "&basis=current&basis=current")).status).toBe(400);
    expect((await read("missing", "&basis=current")).status).toBe(403);
    await h.pause();
    expect((await read(reservationId, "&basis=current")).status).toBe(403);
  });
  it("answers a sparse Staged basis from the newest Live export only while that export is fresh", async () => {
    await activate();
    const reservationId = await reserve();
    await loseRow();
    const sparse = async () => (await read(reservationId, "&basis=sparse-staged")).json();
    const listing = "tcgplayer:11:product:123:0:";
    // A member with no seller SKU link has no Live row to name.
    expect((await sparse()).members).toMatchObject([
      { externalListingId: null, liveBasis: { state: "missing" }, chaseSetsPriceAmountMinor: null },
    ]);
    await h.db.query("UPDATE channels_channel_listing_links SET external_listing_id=$1 WHERE connection_id=$2", [
      listing,
      target.connectionId,
    ]);
    // No Live export yet: nothing on Live can be told.
    expect((await sparse()).members).toMatchObject([{ externalListingId: listing, liveBasis: { state: "stale" } }]);
    const capture = async (generation: number, capturedAt: string, externalKey: string, pending = 0) => {
      const snapshotId = `live_sparse_${generation}`;
      await h.db.query(
        `INSERT INTO channel_inventory_snapshots
         (snapshot_id,snapshot_generation,connection_id,provider_key,surface,parsed_row_count,completeness,ingested_at,captured_at,captured_at_source)
         VALUES ($1,$2,$3,'tcgplayer','live',1,'unverified',now(),$4,'connector-captured')`,
        [snapshotId, generation, target.connectionId, capturedAt],
      );
      await h.db.query(
        `INSERT INTO channel_inventory_snapshot_rows
         (snapshot_id,snapshot_generation,connection_id,provider_key,surface,external_key,condition_text,total_quantity,
          pending_quantity_delta,price_amount_text,price_amount_minor,currency,reference_columns,row_number,ingested_at,captured_at,captured_at_source)
         VALUES ($1,$2,$3,'tcgplayer','live',$4,NULL,7,$5,'1.25',125,'USD',$6::jsonb,2,now(),$7,'connector-captured')`,
        [
          snapshotId,
          generation,
          target.connectionId,
          externalKey,
          pending,
          JSON.stringify({ "Product Name": "Card" }),
          capturedAt,
        ],
      );
      return snapshotId;
    };
    const now = Date.now();
    await capture(1, new Date(now - 60_000).toISOString(), "product:999");
    expect((await sparse()).members).toMatchObject([{ liveBasis: { state: "missing" } }]);
    const fresh = await capture(2, new Date(now - 60_000).toISOString(), "product:123");
    expect((await sparse()).members).toMatchObject([
      {
        liveBasis: {
          state: "fresh",
          totalQuantity: 7,
          priceAmountMinor: 125,
          referenceColumns: { "Product Name": "Card" },
        },
        chaseSetsPriceAmountMinor: null,
      },
    ]);
    // The newest export beyond the age bound is not a basis, even though an older one held the row.
    const old = new Date(now - (stagedLiveBasisMaxAgeSeconds + 60) * 1000).toISOString();
    await h.db.query("UPDATE channel_inventory_snapshots SET captured_at=$2 WHERE snapshot_id=$1", [fresh, old]);
    await h.db.query("UPDATE channel_inventory_snapshot_rows SET captured_at=$2 WHERE snapshot_id=$1", [fresh, old]);
    expect((await sparse()).members).toMatchObject([{ liveBasis: { state: "stale" } }]);
    // A Live row with a pending delta is not a Live observation.
    await capture(3, new Date(now - 60_000).toISOString(), "product:123", 2);
    expect((await sparse()).members).toMatchObject([{ liveBasis: { state: "stale" } }]);
    // A capture far ahead of the server clock cannot be aged.
    await capture(4, new Date(now + 3_600_000).toISOString(), "product:123");
    expect((await sparse()).members).toMatchObject([{ liveBasis: { state: "stale" } }]);
    // The installed extensions' shape is unchanged, and an unknown basis is refused.
    const current = (await (await read(reservationId, "&basis=current")).json()).members[0];
    expect(current).not.toHaveProperty("liveBasis");
    expect(current).not.toHaveProperty("chaseSetsPriceAmountMinor");
    // What Chase Sets' own uploads left in Staged is answered only to an extension that asks for it.
    const withLeftovers = (await (await read(reservationId, "&basis=staged-leftovers")).json()).members[0];
    const { stagedLeftovers, ...known } = withLeftovers;
    expect(stagedLeftovers).toEqual([]);
    expect(known).toEqual((await sparse()).members[0]);
    expect(known).not.toHaveProperty("stagedLeftovers");
    expect((await read(reservationId, "&basis=mirror")).status).toBe(400);
    expect((await read(reservationId, "&basis=sparse-staged&basis=current")).status).toBe(400);
  });
  it("backs off only affected links and delays every export after an oversized inventory", async () => {
    await h.enqueue("new-listing");
    await h.enqueue("linked-listing");
    const claim = async (): Promise<ClaimedOperationReservation | null> =>
      (await (await h.request("claim", { capabilities: ["publish"] })).json()).reservation;
    const release = async (work: ClaimedOperationReservation, reason: string) => {
      const report = {
        reservationId: work.reservationId,
        outcomes: work.operations.map((member) => ({
          operationId: member.operationId,
          attemptId: member.attemptId,
          claimGeneration: member.claimGeneration,
          desiredStateSequence: member.desiredStateSequence,
          outcome: {
            kind: "abandoned",
            reason: reason === "staged-unlinked" && member.listingId !== "new-listing" ? "claimant-cancelled" : reason,
          },
        })),
      };
      expect((await h.request("report", report)).status).toBe(200);
      expect((await h.request("report", report)).status).toBe(200);
    };
    const delays = async () =>
      (
        await h.db.query<{ listing_id: string; staged_hold_count: number; minutes: number }>(
          `SELECT listing_id,staged_hold_count,round(extract(epoch from next_attempt_at - $2::timestamptz) / 60)::int AS minutes
         FROM channel_outbound_operations WHERE connection_id=$1 ORDER BY listing_id`,
          [target.connectionId, new Date().toISOString()],
        )
      ).rows;
    const first = await claim();
    expect(first!.operations).toHaveLength(2);
    await release(first!, "staged-unlinked");
    const holds = () => h.services.outboundSync.readInventorySyncHolds(target.accountId);
    expect(await h.services.outboundSync.readInventorySyncHolds("other-account")).toEqual([]);
    expect(await holds()).toEqual([
      {
        heldListings: 1,
        summary: "1 listing on hold. Chase Sets can't create new listings on TCGplayer yet.",
        nextAction: "We'll check again for a matching listing. Other listings can sync.",
      },
    ]);
    expect(await delays()).toEqual([
      { listing_id: "linked-listing", staged_hold_count: 0, minutes: 0 },
      { listing_id: "new-listing", staged_hold_count: 1, minutes: 60 },
    ]);
    // The report records when each staged hold was reported, and only for a staged hold.
    expect(
      (
        await h.db.query(
          `SELECT listing_id, staged_hold_at IS NOT NULL AND staged_hold_revision = revision AS stamped
           FROM channel_outbound_operations ORDER BY listing_id`,
        )
      ).rows,
    ).toEqual([
      { listing_id: "linked-listing", stamped: false },
      { listing_id: "new-listing", stamped: true },
    ]);
    const second = await claim();
    expect(second!.operations.map((row) => row.listingId)).toEqual(["linked-listing"]);
    await release(second!, "staged-overflow");
    expect(await holds()).toHaveLength(2);
    expect((await delays())[0]).toMatchObject({ staged_hold_count: 1, minutes: 1440 });
    await h.enqueue("another-listing");
    expect(await claim()).toBeNull();
    const empty = await h.request("claim", { capabilities: ["publish"] });
    expect(empty.headers.get("X-Channel-Inventory-Hold")).toBe("overflow:1");
    await h.db.query("UPDATE channel_outbound_operations SET next_attempt_at=$1 WHERE listing_id='linked-listing'", [
      new Date().toISOString(),
    ]);
    await release((await claim())!, "staged-overflow");
    expect((await delays()).find((row) => row.listing_id === "linked-listing")).toMatchObject({
      staged_hold_count: 2,
      minutes: 2880,
    });
    await h.enqueue("new-listing", 2);
    expect(await holds()).toMatchObject([
      { heldListings: 2, summary: expect.stringContaining("All automatic TCGplayer") },
    ]);
    const manual = await h.services.outboundSync.reserveClaimedOutboundOperations({
      registry: channelProviderRegistry,
      connectionId: target.connectionId,
      claimant: { claimantKind: "manual", claimantId: "manual-synthetic" },
      maxOperations: 100,
      leaseMs: connectorPolicyDefaults.leaseMs,
    });
    expect(manual?.operations.map((operation) => operation.listingId).sort()).toEqual([
      "another-listing",
      "linked-listing",
      "new-listing",
    ]);
    await h.pause();
    expect(await holds()).toEqual([]);
  });
  it("checks an already-satisfied batch again only after an hour or a newer desire, without a seller hold", async () => {
    await h.enqueue("satisfied-listing");
    const claim = async (): Promise<ClaimedOperationReservation | null> =>
      (await (await h.request("claim", { capabilities: ["publish"] })).json()).reservation;
    const work = await claim();
    expect(work!.operations).toHaveLength(1);
    const report = {
      reservationId: work!.reservationId,
      outcomes: work!.operations.map((member) => ({
        operationId: member.operationId,
        attemptId: member.attemptId,
        claimGeneration: member.claimGeneration,
        desiredStateSequence: member.desiredStateSequence,
        outcome: { kind: "abandoned", reason: "staged-satisfied" },
      })),
    };
    expect((await h.request("report", report)).status).toBe(200);
    const row = async () =>
      (
        await h.db.query<{ staged_hold_count: number; minutes: number; last_rejection_code: string | null }>(
          `SELECT staged_hold_count, last_rejection_code,
             round(extract(epoch from next_attempt_at - $2::timestamptz) / 60)::int AS minutes
           FROM channel_outbound_operations WHERE connection_id=$1 AND listing_id='satisfied-listing'`,
          [target.connectionId, new Date().toISOString()],
        )
      ).rows[0];
    expect(await row()).toEqual({ staged_hold_count: 1, last_rejection_code: "staged-satisfied", minutes: 60 });
    // Not re-claimed at once, and never shown to the seller or sent to a connector as a hold.
    const empty = await h.request("claim", { capabilities: ["publish"] });
    expect((await empty.json()).reservation).toBeNull();
    expect(empty.headers.get("X-Channel-Inventory-Hold")).toBe("none");
    expect(await h.services.outboundSync.readInventorySyncHolds(target.accountId)).toEqual([]);
    // A newer desire resets the wait.
    await h.enqueue("satisfied-listing", 2);
    expect(await row()).toMatchObject({ staged_hold_count: 0, last_rejection_code: null, minutes: 0 });
    expect((await claim())!.operations.map((member) => member.listingId)).toEqual(["satisfied-listing"]);
  });
  describe("a batch TCGplayer already shows as wanted", () => {
    const capture = async (
      generation: number,
      rows: readonly Readonly<{ externalKey: string; quantity: number; priceAmountMinor: number; pending?: number }>[],
      capturedAt = new Date(Date.now() - 60_000),
    ) => {
      const snapshotId = `live_in_place_${generation}`;
      await h.db.query(
        `INSERT INTO channel_inventory_snapshots
         (snapshot_id,snapshot_generation,connection_id,provider_key,surface,parsed_row_count,completeness,ingested_at,captured_at,captured_at_source)
         VALUES ($1,$2,$3,'tcgplayer','live',$4,'unverified',now(),$5,'connector-captured')`,
        [snapshotId, generation, target.connectionId, rows.length, capturedAt.toISOString()],
      );
      for (const [index, row] of rows.entries())
        await h.db.query(
          `INSERT INTO channel_inventory_snapshot_rows
           (snapshot_id,snapshot_generation,connection_id,provider_key,surface,external_key,condition_text,total_quantity,
            pending_quantity_delta,price_amount_text,price_amount_minor,currency,reference_columns,row_number,ingested_at,captured_at,captured_at_source)
           VALUES ($1,$2,$3,'tcgplayer','live',$4,NULL,$5,$6,$7,$8,'USD','{}',$9,now(),$10,'connector-captured')`,
          [
            snapshotId,
            generation,
            target.connectionId,
            row.externalKey,
            row.quantity,
            row.pending ?? 0,
            (row.priceAmountMinor / 100).toFixed(2),
            row.priceAmountMinor,
            index + 2,
            capturedAt.toISOString(),
          ],
        );
      return { snapshotId, capturedAt: capturedAt.toISOString() };
    };
    const reportSatisfied = async () => {
      const work = (await (await h.request("claim", { capabilities: ["publish", "delist"] })).json())
        .reservation as ClaimedOperationReservation;
      const response = await h.request("report", {
        reservationId: work.reservationId,
        outcomes: work.operations.map((member) => ({
          operationId: member.operationId,
          attemptId: member.attemptId,
          claimGeneration: member.claimGeneration,
          desiredStateSequence: member.desiredStateSequence,
          outcome: { kind: "abandoned", reason: "staged-satisfied" },
        })),
      });
      expect(response.status).toBe(200);
      return work.operations.map((member) => member.listingId).sort();
    };
    const operations = async () =>
      (
        await h.db.query<Record<string, unknown>>(
          `SELECT listing_id,status,link_write_state,in_place_snapshot_id,in_place_external_listing_id,in_place_at
           FROM channel_outbound_operations WHERE in_place_at IS NOT NULL OR status='pending'
           ORDER BY listing_id,source_desired_state_sequence`,
        )
      ).rows;
    const outcomes = async (listingId: string) =>
      (
        await createPostgresEventStore({ pool: h.db }).readStream({
          streamId: `channels.channel-listing-channel_${listingId}`,
        })
      )
        .filter((event) => event.eventType === "channels.channel-listing.publication-recorded")
        .map((event) => event.payload);

    it("is recorded as in place with the export that showed it, and nothing is uploaded", async () => {
      await h.enqueue("equal");
      await h.linkTcgplayerRow("equal", "product:321");
      await h.enqueue("sold-out", undefined, "delist");
      await h.linkTcgplayerRow("sold-out", "product:322");
      const shown = await capture(1, [
        { externalKey: "product:321", quantity: 1, priceAmountMinor: 100 },
        { externalKey: "product:322", quantity: 0, priceAmountMinor: 175 },
      ]);
      // A reservation holds one kind of change.
      expect([...(await reportSatisfied()), ...(await reportSatisfied())].sort()).toEqual(["equal", "sold-out"]);
      const inPlace = (listing: string, externalKey: string) => ({
        listing_id: listing,
        status: "succeeded",
        link_write_state: "applied",
        in_place_snapshot_id: shown.snapshotId,
        in_place_external_listing_id: tcgplayerExternalListingId(externalKey, null),
        in_place_at: new Date(shown.capturedAt),
      });
      expect(await operations()).toEqual(
        expect.arrayContaining([inPlace("equal", "product:321"), inPlace("sold-out", "product:322")]),
      );
      for (const listing of ["equal", "sold-out"])
        expect(await outcomes(listing)).toMatchObject([
          { adoption: "identity-and-state-applied", outcome: { kind: "succeeded" } },
        ]);
      expect((await h.db.query("SELECT 1 FROM channel_sync_runs")).rows).toEqual([]);
      expect(await readListingsInPlace(h.db, { connectionId: target.connectionId, maxRows: 10 })).toEqual([
        {
          channelListingId: "channel_equal",
          materialIdentity: tcgplayerExternalListingId("product:321", null),
          provenAt: shown.capturedAt,
          priceAmountMinor: 100,
          quantity: 1,
          writtenAt: null,
        },
        {
          channelListingId: "channel_sold-out",
          materialIdentity: tcgplayerExternalListingId("product:322", null),
          provenAt: shown.capturedAt,
          priceAmountMinor: 100,
          quantity: 0,
          writtenAt: null,
        },
      ]);
      expect(await readListingsInPlace(h.db, { connectionId: target.connectionId, maxRows: 1 })).toBeNull();
    });
    it.each([
      ["another quantity", [{ externalKey: "product:321", quantity: 2, priceAmountMinor: 100 }]],
      ["another price", [{ externalKey: "product:321", quantity: 1, priceAmountMinor: 125 }]],
      ["a change that waits there", [{ externalKey: "product:321", quantity: 1, priceAmountMinor: 100, pending: 1 }]],
      ["no such listing", [{ externalKey: "product:999", quantity: 1, priceAmountMinor: 100 }]],
    ])("is looked at again while the newest export shows %s", async (_what, rows) => {
      await h.enqueue("equal");
      await h.linkTcgplayerRow("equal", "product:321");
      await capture(1, [{ externalKey: "product:321", quantity: 1, priceAmountMinor: 100 }]);
      await capture(2, rows);
      await reportSatisfied();
      expect(await operations()).toMatchObject([{ listing_id: "equal", status: "pending", in_place_at: null }]);
      expect(await outcomes("equal")).toEqual([]);
    });
    it.each([
      ["was taken too long ago", 26_000_000, null, "pending"],
      // The extension's clock may be five minutes fast, so this export can be from before the move.
      ["may be older than a move of ours", 60_000, 180_000, "pending"],
      ["is surely newer than a move of ours", 60_000, 600_000, "succeeded"],
    ])("counts the newest export only when its time tells: it %s", async (_what, age, movedBefore, status) => {
      const capturedAt = new Date(Date.now() - age);
      await h.enqueue("equal");
      await h.linkTcgplayerRow("equal", "product:321");
      await capture(1, [{ externalKey: "product:321", quantity: 1, priceAmountMinor: 100 }], capturedAt);
      if (movedBefore !== null) {
        const movedAt = new Date(capturedAt.getTime() - movedBefore).toISOString();
        await h.db.query(
          `INSERT INTO channel_sync_runs
           (run_id,revision,sequence,connection_id,provider_key,reservation_id,claimant_kind,claimant_id,lease_expires_at,
            state,basis_kind,basis_digest,csv_header,member_count,member_digest,upload_attempted_at,upload_file_name,
            staged_readback,move_attempted_at,live_readback,created_at,updated_at,last_stream_version)
           VALUES ('SYN-moved',1,900,$1,'tcgplayer','SYN-moved','connector','SYN-connector',$2::timestamptz,'applied',
             'connector-readback',$3,'[]',1,$3,$2::timestamptz,'SYN-upload.csv','{}',$2::timestamptz,'{}',$2::timestamptz,
             $2::timestamptz,1)`,
          [target.connectionId, movedAt, "a".repeat(64)],
        );
        await h.db.query(
          `INSERT INTO channel_sync_run_rows
           (run_id,operation_id,ordinal,reservation_id,attempt_id,claim_generation,channel_listing_id,listing_id,
            desired_state_sequence,listing_revision,payload_digest,member_kind,external_key,condition_text,
            basis_total_quantity,basis_price_amount_minor,target_quantity,target_price_amount_minor,csv_row_json)
           VALUES ('SYN-moved','SYN-moved-0',0,'SYN-moved','SYN-moved-0',1,'channel_equal','equal',1,1,$1,'composed',
             'product:321',NULL,1,100,5,100,'{}')`,
          ["1".repeat(64)],
        );
      }
      await reportSatisfied();
      expect(await operations()).toMatchObject([{ listing_id: "equal", status }]);
    });
  });
  it("only releases the recovered sign-in or connector session, not unrelated backoffs", async () => {
    await h.enqueue("expired");
    await h.enqueue("signed-out");
    await h.enqueue("missing");
    await h.db.query(
      `UPDATE channel_outbound_operations SET staged_hold_count=7, next_attempt_at=$1, staged_hold_at=$2, staged_hold_revision=revision,
        last_rejection_code=CASE listing_id WHEN 'expired' THEN 'staged-session' WHEN 'signed-out' THEN 'staged-signIn' ELSE 'staged-absent' END`,
      [new Date(Date.now() + 3600000).toISOString(), new Date(Date.now() - 600000).toISOString()],
    );
    const holds = await h.services.outboundSync.readInventorySyncHolds(target.accountId);
    expect(holds.find((hold) => hold.reconnectId)).toMatchObject({
      reconnectId: target.connectionId,
      nextAction: "Reconnect the TCGplayer connector.",
    });
    await h.refresh();
    const read = async () =>
      (
        await h.db.query(
          `SELECT listing_id,staged_hold_count,last_rejection_code,next_attempt_at <= $1 AS ready
       FROM channel_outbound_operations ORDER BY listing_id`,
          [new Date().toISOString()],
        )
      ).rows;
    expect(await read()).toMatchObject([
      { listing_id: "expired", staged_hold_count: 0, last_rejection_code: null, ready: true },
      { listing_id: "missing", staged_hold_count: 7, ready: false },
      { listing_id: "signed-out", staged_hold_count: 7, ready: false },
    ]);
    // Paired well before the observation, beyond the clock allowance.
    await h.db.query(
      "UPDATE channel_connector_pairings SET created_at=created_at - interval '1 hour' WHERE connection_id=$1",
      [target.connectionId],
    );
    await h.services.connectorFeed.claim(
      { connectionId: target.connectionId, token: h.token },
      { capabilities: ["publish"] },
      () => {},
      true,
      { state: "signed-in", observedAt: new Date().toISOString() },
    );
    expect(await read()).toMatchObject([
      { listing_id: "expired", staged_hold_count: 0 },
      { listing_id: "missing", staged_hold_count: 7, ready: false },
      { listing_id: "signed-out", staged_hold_count: 0, last_rejection_code: null, ready: true },
    ]);
    const log = await h.services.outboundSync.readOutboundOperationLog(target);
    expect(log.items.find((item) => item.listingId === "missing")?.rejectionCode).toBeNull();
  });
  it("releases a sign-in hold only for a signed-in observation newer than the hold and this pairing", async () => {
    await h.enqueue("again");
    const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
    const hold = (reportedAt: string) =>
      h.db.query(
        `UPDATE channel_outbound_operations SET staged_hold_count=3, last_rejection_code='staged-signIn',
           next_attempt_at=$1, staged_hold_at=$2, staged_hold_revision=revision WHERE listing_id='again'`,
        [new Date(Date.now() + 3600000).toISOString(), reportedAt],
      );
    const held = async () =>
      (
        await h.db.query<{ staged_hold_count: number }>(
          "SELECT staged_hold_count FROM channel_outbound_operations WHERE listing_id='again'",
        )
      ).rows[0]!.staged_hold_count === 3;
    // Each claim may run the release again: this test is about which evidence counts, not the cooldown.
    const report = async (state: "signed-in" | "signed-out", observedAt: string) => {
      await h.db.query("UPDATE channel_connector_pairings SET inventory_recovery_after=NULL WHERE pairing_id=$1", [
        h.pairingId,
      ]);
      await h.services.connectorFeed.claim(
        { connectionId: target.connectionId, token: h.token },
        { capabilities: ["publish"], maxOperations: 0 },
        () => {},
        true,
        { state, observedAt },
      );
    };
    await h.db.query("UPDATE channel_connector_pairings SET created_at=$2 WHERE pairing_id=$1", [
      h.pairingId,
      minutesAgo(60),
    ]);
    const reported = minutesAgo(10);
    const shifted = (ms: number) => new Date(Date.parse(reported) + ms).toISOString();
    await hold(reported);
    // Observed before the hold was reported: the seller signed out after it. Resending it changes nothing.
    await report("signed-in", minutesAgo(20));
    await report("signed-in", minutesAgo(20));
    expect(await held()).toBe(true);
    // Signed out after the hold: nothing to release.
    await report("signed-out", minutesAgo(5));
    expect(await held()).toBe(true);
    // Stamped 3 s after the hold by a claim pod whose clock runs 3 s ahead of the settling pod's,
    // the read actually preceded the hold: within the clock allowance, it is kept.
    await report("signed-in", shifted(3_000));
    expect(await held()).toBe(true);
    // Signed in beyond the allowance after the hold: released.
    await report("signed-in", shifted(6_000));
    expect(await held()).toBe(false);
    // The connector resends that observation; a hold reported since then stays.
    await hold(minutesAgo(1));
    await report("signed-in", shifted(6_000));
    expect(await held()).toBe(true);
    // Evidence from before this pairing never counts, even against an older hold.
    await hold(minutesAgo(90));
    await report("signed-in", minutesAgo(70));
    expect(await held()).toBe(true);
    // A hold without a stamp (recorded before stamping, or by an older pod during a rolling deploy)
    // is never released by an observation; it keeps the reconnect and refresh paths only.
    await h.db.query("UPDATE channel_outbound_operations SET staged_hold_at=NULL WHERE listing_id='again'");
    await report("signed-in", minutesAgo(5));
    expect(await held()).toBe(true);
    // Control: the same hold, stamped, is released by that observation.
    await hold(minutesAgo(10));
    await report("signed-in", minutesAgo(5));
    expect(await held()).toBe(false);
    // Paused, nothing is released; the connector loses nothing since it resends on its next claim.
    await hold(minutesAgo(10));
    await h.pause();
    await report("signed-in", minutesAgo(5));
    expect(await held()).toBe(true);
    // Through the route, the observation travels in a closed-grammar header.
    const routed = (value: string) =>
      h.request(
        "claim",
        { capabilities: ["publish"], maxOperations: 0 },
        { headers: { "X-Channel-Seller-Sign-In": value } },
      );
    expect((await routed(`signed-in ${minutesAgo(5)}`)).status).toBe(200);
    expect((await routed("signed-in")).status).toBe(400);
  });
  it("never releases by observation a hold an older pod re-reported over an earlier stamp", async () => {
    await h.enqueue("mixed");
    const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
    const row = async () =>
      (
        await h.db.query<{
          operation_id: string;
          revision: string;
          attempt_id: string | null;
          claim_generation: string;
          source_desired_state_sequence: string;
          status: string;
          last_rejection_code: string | null;
          staged_hold_revision: string | null;
        }>(
          `SELECT operation_id, revision, attempt_id, claim_generation, source_desired_state_sequence, status,
             last_rejection_code, staged_hold_revision
           FROM channel_outbound_operations WHERE listing_id='mixed'`,
        )
      ).rows[0]!;
    const report = async (observedAt: string) => {
      await h.db.query("UPDATE channel_connector_pairings SET inventory_recovery_after=NULL WHERE pairing_id=$1", [
        h.pairingId,
      ]);
      await h.services.connectorFeed.claim(
        { connectionId: target.connectionId, token: h.token },
        { capabilities: ["publish"], maxOperations: 0 },
        () => {},
        true,
        { state: "signed-in", observedAt },
      );
    };
    await h.db.query("UPDATE channel_connector_pairings SET created_at=$2 WHERE pairing_id=$1", [
      h.pairingId,
      minutesAgo(60),
    ]);
    // A new pod reports a sign-in hold (T0): stamped and bound to the revision its settlement left.
    const work: ClaimedOperationReservation = (await (await h.request("claim", { capabilities: ["publish"] })).json())
      .reservation;
    const member = work.operations[0]!;
    const outcome = { kind: "abandoned", reason: "staged-signIn" };
    const reported = await h.request("report", {
      reservationId: work.reservationId,
      outcomes: [
        {
          operationId: member.operationId,
          attemptId: member.attemptId,
          claimGeneration: member.claimGeneration,
          desiredStateSequence: member.desiredStateSequence,
          outcome,
        },
      ],
    });
    expect(reported.status).toBe(200);
    await h.db.query("UPDATE channel_outbound_operations SET staged_hold_at=$1 WHERE listing_id='mixed'", [
      minutesAgo(10),
    ]);
    const stamped = await row();
    expect(stamped).toMatchObject({ status: "pending", last_rejection_code: "staged-signIn" });
    expect(stamped.staged_hold_revision).toBe(stamped.revision);
    // Signed in at T1, after T0: released.
    const observed = minutesAgo(5);
    await report(observed);
    expect((await row()).last_rejection_code).toBeNull();
    // An older pod claims the retried row and re-reports the hold (T2) with the settlement SQL from
    // 8112658dfe, verbatim. It bumps the revision but keeps the earlier, non-null stamp.
    const manual = await h.services.outboundSync.reserveClaimedOutboundOperations({
      registry: channelProviderRegistry,
      connectionId: target.connectionId,
      claimant: { claimantKind: "manual", claimantId: "manual-older-pod" },
      maxOperations: 100,
      leaseMs: connectorPolicyDefaults.leaseMs,
    });
    expect(manual?.operations.map((operation) => operation.listingId)).toEqual(["mixed"]);
    const inFlight = await row();
    const settled = await h.db.query(
      `UPDATE channel_outbound_operations
       SET status = 'pending', revision = revision + 1, attempt_id = NULL, claimant_kind = NULL,
           claim_owner_id = NULL, reservation_id = NULL, claimed_until = NULL, next_attempt_at = $6,
           terminal_reason = NULL, last_rejection_code = $7, staged_hold_count = $8
       WHERE operation_id = $1 AND status = 'in-flight' AND revision = $2
         AND attempt_id = $3 AND claim_generation = $4 AND source_desired_state_sequence = $5`,
      [
        inFlight.operation_id,
        inFlight.revision,
        inFlight.attempt_id,
        inFlight.claim_generation,
        inFlight.source_desired_state_sequence,
        new Date(Date.now() + 3_600_000).toISOString(),
        "staged-signIn",
        1,
      ],
    );
    expect(settled.rowCount).toBe(1);
    const rehold = await row();
    expect(rehold).toMatchObject({ status: "pending", last_rejection_code: "staged-signIn" });
    // By time alone the resent T1 still postdates the surviving stamp.
    const older = await h.db.query<{ older: boolean }>(
      "SELECT staged_hold_at < $1::timestamptz AS older FROM channel_outbound_operations WHERE listing_id='mixed'",
      [observed],
    );
    expect(older.rows[0]!.older).toBe(true);
    expect(rehold.staged_hold_revision).not.toBe(rehold.revision);
    // The connector resends T1, which precedes T2: the hold stays.
    await report(observed);
    expect((await row()).last_rejection_code).toBe("staged-signIn");
    // Control: the same row with its stamp bound to the current revision is released by that resend.
    await h.db.query("UPDATE channel_outbound_operations SET staged_hold_revision=revision WHERE listing_id='mixed'");
    await report(observed);
    expect((await row()).last_rejection_code).toBeNull();
  });
  function abandon(work: ClaimedOperationReservation, reason: "claimant-cancelled" | "staged-session") {
    return {
      reservationId: work.reservationId,
      outcomes: work.operations.map((member) => ({
        operationId: member.operationId,
        attemptId: member.attemptId,
        claimGeneration: member.claimGeneration,
        desiredStateSequence: member.desiredStateSequence,
        outcome: { kind: "abandoned" as const, reason },
      })),
    };
  }
  const holdRows = async (keptUntil?: string) =>
    (
      await h.db.query(
        `SELECT listing_id,staged_hold_count,last_rejection_code,next_attempt_at <= $1 AS ready,
                next_attempt_at = $2::timestamptz AS kept
         FROM channel_outbound_operations ORDER BY listing_id`,
        [new Date().toISOString(), keptUntil ?? null],
      )
    ).rows;
  it("keeps the hold streak and delay when a seller cancels a manual run", async () => {
    const later = new Date(Date.now() + 3600000).toISOString();
    await h.enqueue("held");
    await h.db.query(
      "UPDATE channel_outbound_operations SET staged_hold_count=4, last_rejection_code='staged-overflow', next_attempt_at=$1",
      [later],
    );
    const claimant = { claimantKind: "manual" as const, claimantId: "manual-synthetic" };
    const manual = await h.services.outboundSync.reserveClaimedOutboundOperations({
      registry: channelProviderRegistry,
      connectionId: target.connectionId,
      claimant,
      maxOperations: 100,
      leaseMs: connectorPolicyDefaults.leaseMs,
    });
    expect(manual!.operations.map((operation) => operation.listingId)).toEqual(["held"]);
    await h.services.outboundSync.reportClaimedOperationOutcomes({
      claimant,
      ...abandon(manual!, "claimant-cancelled"),
    });
    expect(await holdRows(later)).toMatchObject([
      { listing_id: "held", staged_hold_count: 4, last_rejection_code: "staged-overflow", ready: false, kept: true },
    ]);
  });
  it("does not restore a session hold when a manual run that claimed it early is released after recovery", async () => {
    const later = new Date(Date.now() + 3600000).toISOString();
    await h.enqueue("held");
    await h.db.query(
      "UPDATE channel_outbound_operations SET staged_hold_count=2, last_rejection_code='staged-session', next_attempt_at=$1",
      [later],
    );
    const claimant = { claimantKind: "manual" as const, claimantId: "manual-synthetic" };
    const manual = await h.services.outboundSync.reserveClaimedOutboundOperations({
      registry: channelProviderRegistry,
      connectionId: target.connectionId,
      claimant,
      maxOperations: 100,
      leaseMs: connectorPolicyDefaults.leaseMs,
    });
    expect(manual!.operations.map((operation) => operation.listingId)).toEqual(["held"]);
    await h.refresh();
    await h.services.outboundSync.reportClaimedOperationOutcomes({
      claimant,
      ...abandon(manual!, "claimant-cancelled"),
    });
    expect(await holdRows()).toMatchObject([
      { listing_id: "held", staged_hold_count: 0, last_rejection_code: null, ready: true },
    ]);
    expect(await h.services.outboundSync.readInventorySyncHolds(target.accountId)).toEqual([]);
  });
  it("drops a session hold reported by a reservation that was in flight when the session recovered", async () => {
    await h.enqueue("first");
    await h.enqueue("second");
    const claim = async (): Promise<ClaimedOperationReservation> =>
      (await (await h.request("claim", { capabilities: ["publish"], maxOperations: 1 })).json()).reservation;
    const inFlight = await claim();
    expect(inFlight.operations).toHaveLength(1);
    await h.refresh();
    const afterRecovery = await claim();
    expect(afterRecovery.operations).toHaveLength(1);
    expect((await h.request("report", abandon(inFlight, "staged-session"))).status).toBe(200);
    expect((await h.request("report", abandon(afterRecovery, "staged-session"))).status).toBe(200);
    const rows = new Map((await holdRows()).map((row) => [row.listing_id, row]));
    expect(rows.get(inFlight.operations[0]!.listingId)).toMatchObject({
      staged_hold_count: 0,
      last_rejection_code: null,
      ready: true,
    });
    expect(rows.get(afterRecovery.operations[0]!.listingId)).toMatchObject({
      staged_hold_count: 1,
      last_rejection_code: "staged-session",
      ready: false,
    });
  });
  /** Publishes through what the Policy Console is given for Channels, as its route does. */
  function policyConsole() {
    const source = createChannelsPolicyConsoleSource(h.db, () => h.services.policies);
    if (!source) throw new Error("missing-policy-console-source");
    const eventStore = createPostgresEventStore({ pool: h.db });
    const handlers = h.services.projectors.find(
      (row) => row.projectionName === "platform-policy-document-projection",
    )?.handlers;
    return async (policyKey: string, value: JsonValue, status: "active" | "inactive" = "active") => {
      const definition = source.definitions.find((row) => row.policyKey === policyKey);
      if (!definition || !handlers) throw new Error(`missing-policy:${policyKey}`);
      const input = {
        value,
        status,
        effectiveFrom: "2026-01-01T00:00:00Z",
        effectiveUntil: null,
        actorUserId: seller.userId,
      };
      const inForce = await source.write.resolvePolicy(definition);
      const written = inForce.documentId
        ? await source.write.revisePolicyDocument(definition, inForce.documentId, input, transportContext)
        : await source.write.createPolicyDocument(definition, input, transportContext);
      for (const event of await eventStore.readStream({
        streamId: `platform-policy.document-${written.documentId}`,
        fromVersion: written.version,
      }))
        await handlers[event.eventType]?.(toTransportEvent(event));
    };
  }
  it("serves the pace once staff publish it on the Policy Console, and refuses it again once it is inactive", async () => {
    const reservationId = await reserve();
    const publish = policyConsole();
    const { policyKey } = tcgplayerStagedImportDispatchPolicy;
    const pace = { minimumRequestStartIntervalSeconds: 60 };
    expect((await read(reservationId)).status).toBe(503);
    await publish(policyKey, pace);
    const served = await read(reservationId);
    expect(served.status).toBe(200);
    expect(decodeStagedImportDispatchPolicyResponse(await served.json()).policy.value).toEqual(pace);
    await expect(publish(policyKey, { minimumRequestStartIntervalSeconds: 59 })).rejects.toThrow();
    expect((await read(reservationId)).status).toBe(200);
    await publish(policyKey, pace, "inactive");
    expect(await (await read(reservationId)).json()).toEqual({ code: "staged-import-policy-unavailable" });
  });
  it("hands out no work for a connection that staff hold on the Policy Console", async () => {
    await policyConsole()(channelOutboundKillSwitchPolicy.policyKey, {
      heldProviderKeys: [],
      heldConnectionIds: [target.connectionId],
    });
    await h.enqueue("held-by-staff");
    const claimed = await (await h.request("claim", { capabilities: ["publish"] })).json();
    expect(claimed.reservation).toBeNull();
  });
  it("never serves the compiled default, missing history or malformed active values", async () => {
    const reservationId = await reserve();
    expect(await (await read(reservationId)).json()).toEqual({ code: "staged-import-policy-unavailable" });
    const documentId = await activate();
    for (const value of [
      { minimumRequestStartIntervalSeconds: 59 },
      { minimumRequestStartIntervalSeconds: 60, extra: true },
      { minimumRequestStartIntervalSeconds: "60" },
    ]) {
      await h.db.query("UPDATE platform_policy_documents SET value=$2::jsonb WHERE document_id=$1", [
        documentId,
        JSON.stringify(value),
      ]);
      expect((await read(reservationId)).status).toBe(503);
    }
    await h.db.query("UPDATE platform_policy_documents SET value=$2::jsonb WHERE document_id=$1", [
      documentId,
      JSON.stringify({ minimumRequestStartIntervalSeconds: 60 }),
    ]);
    await h.db.query("DELETE FROM platform_policy_document_history WHERE document_id=$1", [documentId]);
    expect((await read(reservationId)).status).toBe(503);
  });
  it("refuses extra/duplicate query fields, foreign/missing reservations, missing credentials and current membership loss", async () => {
    await activate();
    const reservationId = await reserve();
    for (const query of ["&extra=1", "&requestNonce=bbbb", "&connectionId=foreign"])
      expect((await read(reservationId, query)).status).toBe(400);
    expect((await read("missing")).status).toBe(403);
    expect((await read(reservationId, "", "synthetic-invalid")).status).toBe(403);
    await h.membership(false);
    expect((await read(reservationId)).status).toBe(403);
    await h.membership(true);
    await h.pause();
    expect((await read(reservationId)).status).toBe(403);
  });
  it("refuses revoked grants and cannot transfer reservation authority to a replacement pairing", async () => {
    await activate();
    const reservationId = await reserve();
    await h.revokeAuthGrant();
    expect((await read(reservationId)).status).toBe(403);
    const replacement = await h.pair();
    expect((await read(reservationId, "", replacement.token)).status).toBe(403);
  });
  it("upgrades the existing audit constraint without changing retained rows or weakening route closure", async () => {
    await activate();
    const reservationId = await reserve();
    const existingRoutes = connectorAuditRoutes.filter((route) => route !== "tcgplayer-staged-import-dispatch-policy");
    await withPgTransaction(h.db, async (db) => {
      await db.query("ALTER TABLE channel_connector_audit DROP CONSTRAINT channel_connector_audit_route_check");
      await db.query(
        `ALTER TABLE channel_connector_audit ADD CONSTRAINT channel_connector_audit_route_check CHECK (route IN (${existingRoutes.map((route) => `'${route}'`).join(",")}))`,
      );
    });
    expect((await read(reservationId)).status).toBe(503);
    const before = await h.db.query("SELECT * FROM channel_connector_audit ORDER BY request_id");
    const migration = connectorFeedSchemaMigrations.find(
      (row) => row.migrationId === "20261010_channels_staged_import_policy_audit_route",
    );
    if (!migration) throw new Error("missing-audit-route-migration");
    await withPgTransaction(h.db, async (db) => {
      for (const sql of migration.statements) await db.query(sql);
    });
    expect((await h.db.query("SELECT * FROM channel_connector_audit ORDER BY request_id")).rows).toEqual(before.rows);
    expect((await read(reservationId)).status).toBe(200);
    await expect(
      h.db.query(
        "INSERT INTO channel_connector_audit VALUES ('synthetic-invalid',NULL,NULL,'unknown','refused','unavailable',now())",
      ),
    ).rejects.toThrow();
  });
});
