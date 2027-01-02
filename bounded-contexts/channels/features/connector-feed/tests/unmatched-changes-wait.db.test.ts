import { expect, it, vi } from "vitest";
import type { ClaimedOperationReservation } from "../../outbound-sync/domain/contracts";
import { readStagedHolds } from "../../outbound-sync/api/staged-holds";
import type { ChannelSkuReadPort } from "../domain/sku-reads";
import { describeDb, target, transportDatabase } from "./transport-test-support";

// A change for a listing without a TCGplayer row can't be sent, and must not keep the reads that find the row waiting.
// Issue: https://github.com/chase-sets/chase-sets/issues/15606
describeDb("changes for listings that have no TCGplayer row yet", () => {
  const skuRead = { skuId: "7001", evidenceDigest: "a".repeat(64), claim: 1, productId: "501" };
  const skuReads = {
    noteListed: vi.fn(async () => ({})),
    pending: vi.fn(async () => true),
    linked: vi.fn(async () => true),
    claim: vi.fn(async () => [skuRead]),
    record: vi.fn(async () => ({})),
    products: vi.fn(async () => []),
    stockCount: vi.fn(async () => null),
  } satisfies ChannelSkuReadPort;
  const h = transportDatabase("unmatched_changes_wait_15606", { channelSkuReads: skuReads });

  async function claim(input: Record<string, unknown> = {}) {
    const response = await h.request("claim", { capabilities: ["publish", "update", "delist"], ...input });
    expect(response.status).toBe(200);
    const { reservation } = (await response.json()) as { reservation: ClaimedOperationReservation | null };
    return {
      listings: reservation?.operations.map((operation) => operation.listingId) ?? [],
      cardDetails: JSON.parse(response.headers.get("X-Channel-Sku-Reads") ?? "null") as unknown,
    };
  }
  /** More changes without a row than one claim holds, copied from one that went the whole way. */
  async function unmatched(count: number) {
    await h.enqueue("unmatched-0", undefined, "publish", undefined, "no-row");
    await h.db.query(
      `INSERT INTO channels_channel_listing_links
       SELECT (jsonb_populate_record(own,jsonb_build_object(
         'listing_id','unmatched-'||n,'channel_listing_id','channel_unmatched-'||n))).*
       FROM channels_channel_listing_links own CROSS JOIN generate_series(1,$1::int) n WHERE own.listing_id='unmatched-0'`,
      [count - 1],
    );
    await h.db.query(
      `INSERT INTO channel_outbound_lanes (connection_id,channel_listing_id)
       SELECT $2,'channel_unmatched-'||n FROM generate_series(1,$1::int) n`,
      [count - 1, target.connectionId],
    );
    await h.db.query(
      `INSERT INTO channel_outbound_operations
       SELECT (jsonb_populate_record(own,jsonb_build_object('operation_id','unmatched-'||n,
         'listing_id','unmatched-'||n,'channel_listing_id','channel_unmatched-'||n,'source_event_id','unmatched-'||n,
         'source_stream_id','unmatched-'||n))).*
       FROM channel_outbound_operations own CROSS JOIN generate_series(1,$1::int) n WHERE own.listing_id='unmatched-0'`,
      [count - 1],
    );
  }
  const waiting = async () =>
    (await readStagedHolds(h.db, { accountId: target.accountId })).map(({ reason, listings }) => [reason, listings]);

  it("reads card details while more of them wait than one claim holds, and says how many", async () => {
    await unmatched(250);
    expect(await waiting()).toEqual([["unlinked", 250]]);
    expect(await claim({ skuReads: "granted" })).toEqual({
      listings: [],
      cardDetails: expect.objectContaining({ productId: "501" }),
    });
    const { rows } = await h.db.query(
      "SELECT count(*)::int AS waiting FROM channel_outbound_operations WHERE status='pending' AND attempt_count=0",
    );
    expect(rows).toEqual([{ waiting: 250 }]);
  });

  it("sends what can be sent first, however many wait in front of it", async () => {
    await unmatched(250);
    vi.setSystemTime(Date.now() + 1_000);
    await h.enqueue("matched", undefined, "update");
    await h.enqueue("sold", undefined, "delist");
    const first = await claim({ skuReads: "granted" });
    const second = await claim({ skuReads: "granted" });
    expect([first, second].map(({ cardDetails }) => cardDetails)).toEqual([null, null]);
    expect([...first.listings, ...second.listings].sort()).toEqual(["matched", "sold"]);
    expect(await waiting()).toEqual([["unlinked", 250]]);
  });

  it("hands a change out at the next claim once its listing has a row", async () => {
    await h.enqueue("found", undefined, "publish", undefined, "no-row");
    expect((await claim()).listings).toEqual([]);
    await h.enqueue("found", undefined, "update");
    expect((await claim()).listings).toEqual(["found"]);
    expect(await waiting()).toEqual([]);
  });

  it("never passes over a take-down in silence when its listing lost its row", async () => {
    await h.enqueue("gone", undefined, "delist");
    await h.db.query("UPDATE channels_channel_listing_links SET external_listing_id=NULL WHERE listing_id='gone'");
    expect(await waiting()).toEqual([["unlinked", 1]]);
    expect((await claim()).listings).toEqual(["gone"]);
  });

  it("counts a take-down that waits for a blocked listing without a row, and no other change of one", async () => {
    await h.enqueue("gone", undefined, "delist");
    await h.enqueue("withdrawn", undefined, "publish", undefined, "no-row");
    await h.db.query(
      "UPDATE channels_channel_listing_links SET external_listing_id=NULL,publish_state='blocked' WHERE connection_id=$1",
      [target.connectionId],
    );
    expect((await claim()).listings).toEqual([]);
    expect(await waiting()).toEqual([["unlinked", 1]]);
    // An extension that was handed the withdrawn one earlier had reported the missing row.
    await h.db.query("UPDATE channel_outbound_operations SET last_rejection_code='staged-unlinked'");
    expect(await waiting()).toEqual([["unlinked", 1]]);
  });

  it("shows what the extension reported, before the listings that only miss a row", async () => {
    await unmatched(3);
    await h.enqueue("gone", undefined, "delist");
    await h.db.query("UPDATE channels_channel_listing_links SET external_listing_id=NULL WHERE listing_id='gone'");
    const report = (listing: string, reason: string, retryAt: string) =>
      h.db.query(
        "UPDATE channel_outbound_operations SET last_rejection_code=$2,next_attempt_at=$3::timestamptz WHERE listing_id=$1",
        [listing, reason, retryAt],
      );
    const later = new Date(Date.now() + 300_000).toISOString();
    await report("gone", "staged-unavailable", later);
    expect(await waiting()).toEqual([
      ["unavailable", 1],
      ["unlinked", 3],
    ]);
    await report("gone", "staged-session", later);
    const [session] = await readStagedHolds(h.db, { accountId: target.accountId });
    expect(session).toEqual({ reason: "session", listings: 1, reconnectId: target.connectionId });
    // The same for any other change, until its next try is due. From then on only the missing row keeps it here.
    await report("unmatched-1", "staged-unavailable", later);
    expect(await waiting()).toEqual([
      ["session", 1],
      ["unavailable", 1],
      ["unlinked", 2],
    ]);
    vi.setSystemTime(Date.now() + 300_000);
    expect(await waiting()).toEqual([
      ["session", 1],
      ["unlinked", 3],
    ]);
  });
});
