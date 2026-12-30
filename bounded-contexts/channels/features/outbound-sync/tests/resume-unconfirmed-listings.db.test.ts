import { expect, it, vi } from "vitest";
import { describeDb, target, transportDatabase } from "../../connector-feed/tests/transport-test-support";
import { tcgplayerExternalListingId } from "../../tcgplayer-csv/domain/composition";
import type { ClaimedOperationReservation } from "../domain/contracts";

// Issue: https://github.com/chase-sets/chase-sets/issues/13387
describeDb("resuming listings TCGplayer never confirmed (synthetic, no provider authority)", () => {
  const h = transportDatabase("resume_unconfirmed_13387");
  const start = Date.parse("2026-10-07T12:00:00Z");
  const instant = (minute: number) => new Date(start + minute * 60_000);
  const at = (minute: number) => vi.setSystemTime(instant(minute));
  const resume = () => h.services.outboundSync.resumeUnconfirmedListings();
  const holds = () => h.services.outboundSync.readInventorySyncHolds(target.accountId);
  const externalKey = (listingId: string) => `sku:${listingId}`;

  /** The seller's change reaches the connector, which can't tell whether TCGplayer took it. */
  async function unconfirmed(...listingIds: readonly string[]) {
    for (const listingId of listingIds) {
      await h.enqueue(listingId);
      await h.db.query("UPDATE channels_channel_listing_links SET external_listing_id=$2 WHERE channel_listing_id=$1", [
        `channel_${listingId}`,
        tcgplayerExternalListingId(externalKey(listingId), "Near Mint"),
      ]);
    }
    const claimed = await h.request("claim", { capabilities: ["publish"] });
    const { reservation }: { reservation: ClaimedOperationReservation } = await claimed.json();
    expect(reservation.operations).toHaveLength(listingIds.length);
    const outcomes = reservation.operations.map((operation) => ({
      operationId: operation.operationId,
      attemptId: operation.attemptId,
      claimGeneration: operation.claimGeneration,
      desiredStateSequence: operation.desiredStateSequence,
      outcome: { kind: "outcome-unknown" },
    }));
    expect((await h.request("report", { reservationId: reservation.reservationId, outcomes })).status).toBe(200);
  }
  /** The change that was sent again goes unconfirmed too. */
  async function unconfirmedAgain(listingId: string) {
    const failed = await h.db.query<{ operation_id: string }>(
      `UPDATE channel_outbound_operations SET status='failed',terminal_reason='outcome-unknown',terminal_at=$2,revision=revision+1
       WHERE listing_id=$1 AND status='pending' RETURNING operation_id`,
      [listingId, new Date()],
    );
    expect(failed.rows).toHaveLength(1);
    await h.db.query(
      `UPDATE channel_outbound_lanes SET blocked_operation_id=$2,blocked_reason='outcome-unknown',blocked_at=$3,revision=revision+1
       WHERE channel_listing_id=$1`,
      [`channel_${listingId}`, failed.rows[0]!.operation_id, new Date()],
    );
  }
  /** The change that stopped the listing, queued behind it once more. */
  const queueAgain = (operationOrigin: "reconciliation-repair" | "repush") =>
    h.db.query(
      `INSERT INTO channel_outbound_operations
       SELECT (jsonb_populate_record(operation,jsonb_build_object('operation_id','cop_queued','status','pending',
         'operation_origin',$1::text,'terminal_reason',NULL,'terminal_at',NULL))).*
       FROM channel_outbound_operations AS operation`,
      [operationOrigin],
    );
  let generation = 0;
  /** A whole read of the seller's Live inventory, taken at `minute`. */
  async function live(minute: number, quantities: Readonly<Record<string, number>>, pendingDelta = 0) {
    generation += 1;
    const snapshotId = `live_${generation}`;
    const capturedAt = instant(minute);
    await h.db.query(
      `INSERT INTO channel_inventory_snapshots
       (snapshot_id,snapshot_generation,connection_id,provider_key,surface,parsed_row_count,completeness,ingested_at,captured_at,captured_at_source)
       VALUES ($1,$2,$3,'tcgplayer','live',$4,'unverified',$5,$5,'connector-captured')`,
      [snapshotId, generation, target.connectionId, Object.keys(quantities).length, capturedAt],
    );
    let row = 1;
    for (const [listingId, quantity] of Object.entries(quantities))
      await h.db.query(
        `INSERT INTO channel_inventory_snapshot_rows
         (snapshot_id,snapshot_generation,connection_id,provider_key,surface,external_key,condition_text,total_quantity,
          pending_quantity_delta,price_amount_text,price_amount_minor,currency,reference_columns,row_number,ingested_at,captured_at,captured_at_source)
         VALUES ($1,$2,$3,'tcgplayer','live',$4,'Near Mint',$5,$6,'1.00',100,'USD','{}'::jsonb,$7,$8,$8,'connector-captured')`,
        [
          snapshotId,
          generation,
          target.connectionId,
          externalKey(listingId),
          quantity,
          pendingDelta,
          ++row,
          capturedAt,
        ],
      );
  }
  const operations = async (listingId: string) =>
    (
      await h.db.query<{ status: string; operation_origin: string }>(
        "SELECT status,operation_origin FROM channel_outbound_operations WHERE listing_id=$1 ORDER BY enqueued_at,operation_id",
        [listingId],
      )
    ).rows.map((row) => `${row.operation_origin} ${row.status}`);
  const stopped = async () =>
    (
      await h.db.query<{ channel_listing_id: string }>(
        "SELECT channel_listing_id FROM channel_outbound_lanes WHERE blocked_operation_id IS NOT NULL ORDER BY 1",
      )
    ).rows.map((row) => row.channel_listing_id);

  it("records a change that a later read of Live shows", async () => {
    at(0);
    await unconfirmed("shown");
    expect(await holds()).toEqual([
      {
        heldListings: 1,
        summary: "1 listing on hold. TCGplayer didn't confirm Chase Sets' last change.",
        nextAction: "We'll check your Live inventory and continue automatically.",
      },
    ]);
    // Read too soon after the change to say anything about it, whatever it shows.
    await live(2, { shown: 1 });
    at(3);
    expect(await resume()).toBe(0);
    expect(await stopped()).toEqual(["channel_shown"]);
    await live(10, { shown: 1 });
    at(11);
    expect(await resume()).toBe(1);
    expect(await operations("shown")).toEqual(["desired-state succeeded"]);
    expect(await stopped()).toEqual([]);
    expect(await holds()).toEqual([]);
    await h.projectListing("shown");
    expect(
      (await h.db.query("SELECT publish_state,last_pushed_quantity FROM channels_channel_listing_links")).rows,
    ).toEqual([{ publish_state: "published", last_pushed_quantity: 1 }]);
    expect(await resume()).toBe(0);
  });

  it("sends a change again when Live doesn't show it, three times and then once a day", async () => {
    at(0);
    await unconfirmed("missing");
    await h.db.query("UPDATE channels_listing_publication_facts SET item_title='Umbreon'");
    let minute = 0;
    for (const sent of [2, 3]) {
      // The right quantity is still waiting to be applied, so Live doesn't show it yet.
      await live(minute + 10, { missing: 1 }, 1);
      at((minute += 11));
      expect(await resume()).toBe(1);
      expect(await stopped()).toEqual([]);
      expect(await operations("missing")).toEqual([
        "desired-state failed",
        ...Array<string>(sent - 2).fill("reconciliation-repair failed"),
        "reconciliation-repair pending",
      ]);
      await unconfirmedAgain("missing");
    }
    expect(await holds()).toEqual([
      {
        heldListings: 1,
        summary: "1 listing on hold. TCGplayer still hasn't confirmed Chase Sets' last change. Umbreon.",
        nextAction: "Check this listing on TCGplayer. We'll keep trying once a day.",
      },
    ]);
    await live(minute + 10, { missing: 0 });
    at(minute + 11);
    expect(await resume()).toBe(0);
    at(minute + 24 * 60 + 1);
    expect(await resume()).toBe(1);
    expect((await operations("missing")).at(-1)).toBe("reconciliation-repair pending");
    // Still found on its own as soon as Live shows it, without waiting for the next day.
    await unconfirmedAgain("missing");
    await live(minute + 24 * 60 + 12, { missing: 1 });
    at(minute + 24 * 60 + 13);
    expect(await resume()).toBe(1);
    expect((await operations("missing")).at(-1)).toBe("reconciliation-repair succeeded");
    expect(await holds()).toEqual([]);
  });

  it("lets a newer change go out once Live was read again", async () => {
    at(0);
    await unconfirmed("changed");
    at(1);
    await h.enqueue("changed", undefined, "update");
    expect(await resume()).toBe(0);
    await live(10, { changed: 1 });
    at(11);
    expect(await resume()).toBe(1);
    expect(await operations("changed")).toEqual(["desired-state failed", "desired-state pending"]);
    expect(await stopped()).toEqual([]);
  });

  it("lets a newer change follow one TCGplayer refused, with nothing to read first", async () => {
    at(0);
    await unconfirmed("refused");
    await h.db.query("UPDATE channel_outbound_lanes SET blocked_reason='policy-rejected'");
    expect(await resume()).toBe(0);
    expect(await holds()).toEqual([]);
    at(1);
    await h.enqueue("refused", undefined, "update");
    expect(await resume()).toBe(1);
    expect(await stopped()).toEqual([]);
  });

  it("doesn't send a refused change again because the same one is queued, unless the seller asked", async () => {
    at(0);
    await unconfirmed("same");
    await h.db.query("UPDATE channel_outbound_lanes SET blocked_reason='policy-rejected'");
    await queueAgain("reconciliation-repair");
    at(1);
    expect(await resume()).toBe(0);
    expect(await stopped()).toEqual(["channel_same"]);
    await h.db.query(
      "UPDATE channel_outbound_operations SET operation_origin='repush' WHERE operation_id='cop_queued'",
    );
    expect(await resume()).toBe(1);
    expect(await stopped()).toEqual([]);
  });

  it("sends a refused change the seller asked for again, whatever Live shows", async () => {
    at(0);
    await unconfirmed("asked");
    await h.db.query("UPDATE channel_outbound_lanes SET blocked_reason='policy-rejected'");
    await queueAgain("repush");
    await live(10, { asked: 1 });
    at(11);
    expect(await resume()).toBe(1);
    expect(await stopped()).toEqual([]);
    expect(await operations("asked")).toEqual(["desired-state failed", "repush pending"]);
  });

  it("sends the same change already queued instead of adding another", async () => {
    at(0);
    await unconfirmed("queued");
    await queueAgain("reconciliation-repair");
    await live(10, { queued: 0 });
    at(11);
    expect(await resume()).toBe(1);
    expect(await operations("queued")).toEqual(["desired-state failed", "reconciliation-repair pending"]);
    expect(await stopped()).toEqual([]);
  });

  it("takes a withdrawn listing's zero on Live as proof, and a missing row as none", async () => {
    at(0);
    await unconfirmed("withdrawn");
    await h.enqueue("withdrawn", undefined, "delist");
    await live(10, { withdrawn: 1 });
    at(11);
    expect(await resume()).toBe(1);
    await unconfirmedAgain("withdrawn");
    await live(21, { other: 1 });
    at(22);
    expect(await resume()).toBe(1);
    expect((await operations("withdrawn")).at(-1)).toBe("reconciliation-repair pending");
    await unconfirmedAgain("withdrawn");
    await live(32, { withdrawn: 0 });
    at(33);
    expect(await resume()).toBe(1);
    expect((await operations("withdrawn")).at(-1)).toBe("reconciliation-repair succeeded");
  });

  it("reaches every listing, however many older ones keep failing", async () => {
    at(0);
    await unconfirmed("z_fine");
    // Copies with no desired-state event of their own, so what to send for them can't be read.
    for (const [table, columns] of [
      ["channel_outbound_operations", "'operation_id','cop_'||copy,'source_event_id','evt_'||copy"],
      ["channels_channel_listing_links", "'updated_at',record.updated_at"],
      [
        "channel_outbound_lanes",
        "'blocked_operation_id','cop_'||copy,'blocked_at',record.blocked_at-interval '1 minute'",
      ],
    ] as const) {
      const listing = table === "channel_outbound_lanes" ? "" : ",'listing_id','broken_'||copy";
      await h.db.query(
        `INSERT INTO ${table} SELECT (jsonb_populate_record(record,
           jsonb_build_object('channel_listing_id','channel_broken_'||copy${listing},${columns}))).*
         FROM ${table} AS record, generate_series(1,200) AS copy`,
      );
    }
    await live(10, { z_fine: 0 });
    // Each pass looks at 200 of the 201, a different mix every time.
    for (let pass = 0; pass < 3; pass += 1) {
      at(11 + pass);
      await expect(resume()).rejects.toThrow("could not be read");
    }
    expect(await stopped()).toHaveLength(200);
    expect(await stopped()).not.toContain("channel_z_fine");
  });

  it("continues the other listings when one can't be read, and reports it", async () => {
    at(0);
    await unconfirmed("a_broken", "b_fine");
    await h.db.query(
      "UPDATE channels_channel_listing_links SET last_desired_state_hash=repeat('f',64) WHERE listing_id='a_broken'",
    );
    await live(10, { a_broken: 0, b_fine: 0 });
    at(11);
    await expect(resume()).rejects.toThrow("could not be read");
    expect(await stopped()).toEqual(["channel_a_broken"]);
    expect((await operations("b_fine")).at(-1)).toBe("reconciliation-repair pending");
  });

  it("leaves a paused connection alone", async () => {
    at(0);
    await unconfirmed("paused");
    await live(10, { paused: 0 });
    at(11);
    await h.pause();
    expect(await resume()).toBe(0);
    expect(await holds()).toEqual([]);
  });
});
