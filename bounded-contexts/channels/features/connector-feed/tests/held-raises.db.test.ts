import { createHash } from "node:crypto";
import { beforeEach, expect, it, vi } from "vitest";
import { withPgTransaction } from "@chase-sets/event-core-postgres";
import { channelProviderRegistry } from "../../publication-port/api/registry";
import { connectorPolicyDefaults } from "../domain/policy";
import { canonicalJson } from "../../outbound-sync/domain/validation";
import type { ClaimedOperationReservation } from "../../outbound-sync/domain/contracts";
import { tcgplayerExternalListingId } from "../../tcgplayer-csv/domain/composition";
import { formatTcgplayerMinorUnits } from "../../tcgplayer-csv/domain/csv";
import { setSaleAbsorption } from "../../tcgplayer-orders/read-model/absorption";
import { describeDb, target, transportDatabase } from "./transport-test-support";

// Chase Sets never offers more on TCGplayer than it can vouch for.
// Issue: https://github.com/chase-sets/chase-sets/issues/12495
describeDb("quantities that may not go up on TCGplayer", () => {
  const h = transportDatabase("held_raises_12495");
  const sellerDigest = "5".repeat(64);
  type Work = ClaimedOperationReservation;
  type Shown = Readonly<{ quantity: number; price?: number }>;
  /** Time passes in steps short enough for the extension to keep its session. */
  async function minutes(count: number) {
    for (let left = count; left > 0; left -= 10) {
      vi.setSystemTime(Date.now() + Math.min(left, 10) * 60_000);
      await h.refresh();
    }
  }
  const skuOf = (listingId: string) => ({ card: "101", other: "102" })[listingId] ?? "103";
  const externalOf = (listingId: string) => tcgplayerExternalListingId(`product:${skuOf(listingId)}`, "Near Mint");

  beforeEach(async () => {
    await h.db.query(
      "INSERT INTO channel_tcgplayer_seller_bindings (connection_id,account_id,seller_digest,bound_at) VALUES ($1,$2,$3,now())",
      [target.connectionId, target.accountId, sellerDigest],
    );
  });

  /** A listing whose wanted quantity is `quantity`, always at 1.00, linked to its TCGplayer row. */
  async function want(listingId: string, quantity: number) {
    await h.enqueue(listingId, undefined, "publish", quantity);
    await h.db.query("UPDATE channels_channel_listing_links SET external_listing_id=$2 WHERE channel_listing_id=$1", [
      `channel_${listingId}`,
      externalOf(listingId),
    ]);
  }
  async function claim(input: Record<string, unknown> = {}): Promise<Work | null> {
    const response = await h.request("claim", { capabilities: ["publish", "update", "delist"], ...input });
    expect(response.status).toBe(200);
    return (await response.json()).reservation;
  }
  const sent = (work: Work | null) =>
    Object.fromEntries(
      (work?.operations ?? []).map(({ listingId, payload }) => [
        listingId,
        payload.kind === "draft" ? payload.draft.quantity : 0,
      ]),
    );
  /** The run the extension composes after it read what TCGplayer shows for each listing. */
  function run(work: Work, shown: Readonly<Record<string, Shown>>) {
    const members = work.operations.map((operation) => {
      if (operation.payload.kind !== "draft") throw new Error("missing-draft");
      const { quantity, price } = operation.payload.draft;
      const basis = shown[operation.listingId]!;
      return {
        operationId: operation.operationId,
        attemptId: operation.attemptId,
        claimGeneration: operation.claimGeneration,
        desiredStateSequence: operation.desiredStateSequence,
        payloadDigest: operation.payloadDigest,
        externalListingId: externalOf(operation.listingId),
        targetQuantity: quantity,
        targetPriceAmountMinor: price.amountMinor,
        externalKey: `product:${skuOf(operation.listingId)}`,
        basisTotalQuantity: basis.quantity,
        basisPriceAmountMinor: basis.price ?? 100,
        csvRow: {
          "TCGplayer Id": skuOf(operation.listingId),
          "Product Line": "Magic",
          Condition: "Near Mint",
          "Add to Quantity": String(quantity - basis.quantity),
          "TCG Marketplace Price": formatTcgplayerMinorUnits(price.amountMinor),
        },
      };
    });
    const digest = createHash("sha256")
      .update(
        canonicalJson({
          connectionId: target.connectionId,
          reservationId: work.reservationId,
          pairingId: h.pairingId,
          members,
          composedRows: members.map((member) => member.csvRow),
        }),
      )
      .digest("hex");
    return {
      reservationId: work.reservationId,
      seller: sellerDigest,
      stagedRun: { batchDigest: digest, csvHeader: Object.keys(members[0]!.csvRow), members },
    };
  }
  const bind = async (work: Work, shown: Readonly<Record<string, Shown>>) =>
    (await h.request("report", run(work, shown))).status;
  const outcomes = (work: Work, outcome: (listingId: string) => unknown) =>
    work.operations.map((operation) => ({
      operationId: operation.operationId,
      attemptId: operation.attemptId,
      claimGeneration: operation.claimGeneration,
      desiredStateSequence: operation.desiredStateSequence,
      outcome: outcome(operation.listingId),
    }));
  /** What the extension that is out reports when a run could not be bound: nothing was written. */
  async function handBack(work: Work) {
    const report = {
      reservationId: work.reservationId,
      outcomes: outcomes(work, () => ({ kind: "abandoned", reason: "claimant-cancelled" })),
    };
    expect((await h.request("report", report)).status).toBe(200);
  }
  /** The run went up, moved to Live and was read back there. */
  async function finish(
    work: Work,
    shown: Readonly<Record<string, Shown>>,
    meanwhile = async () => {},
    beforeMove: () => Promise<unknown> = async () => {},
  ) {
    const bound = run(work, shown);
    expect((await h.request("report", bound)).status).toBe(200);
    await beforeMove();
    const runId = `tcgplayer-staged-${bound.stagedRun.batchDigest}`;
    const rows = work.operations.length;
    const stagedReadback = { kind: "applied", counts: { preRows: rows, postRows: rows, members: rows } };
    const move = { reservationId: work.reservationId, liveMove: { runId, stagedReadback } };
    expect((await h.request("report", move)).status).toBe(200);
    await meanwhile();
    const settled = await h.request("report", {
      reservationId: work.reservationId,
      outcomes: outcomes(work, (listingId) => ({
        kind: "applied",
        result: { kind: "succeeded", externalListingId: externalOf(listingId) },
      })),
      runSettlement: {
        runId,
        expectedRunRevision: 1,
        fromState: "awaiting-live-verification",
        toState: "applied",
        verificationSnapshotId: null,
        verificationSnapshotGeneration: null,
        uploadAttemptedAt: null,
        uploadFileName: null,
        importSummary: null,
        stagedReadback: null,
        liveReadback: { kind: "applied", counts: { postRows: rows, members: rows, soldUnits: 0 } },
      },
    });
    expect(settled.status).toBe(200);
  }
  /** A raise nobody could judge before: the extension reads TCGplayer, the server refuses, the change comes back. */
  async function refused(shown: Readonly<Record<string, Shown>>) {
    const work = (await claim())!;
    expect(await bind(work, shown)).toBe(400);
    await handBack(work);
    return work;
  }
  const runs = async () => (await h.db.query("SELECT 1 FROM channel_sync_runs")).rows.length;
  const holds = () => h.services.outboundSync.readInventorySyncHolds(target.accountId);
  /** A sale read from TCGplayer that Inventory has not recorded. A line without a SKU can be any listing. */
  const sale = (sku: string | null, state = "gap") =>
    h.db.query(
      `INSERT INTO channel_order_observations
         (provider_event_id,connection_id,account_id,sequence,order_reference,record,state,received_at)
       VALUES ('sale',$1,$2,1,'SOLD',$3,$4,$5)`,
      [
        target.connectionId,
        target.accountId,
        JSON.stringify({ kind: "order", lines: [sku ? { skuId: sku } : {}] }),
        state,
        new Date(),
      ],
    );
  const readsNewOrders = { history: "granted", newOrders: true };
  /** The orders waiting to ship were last asked for `minutesAgo` longer ago than they should have been. */
  const listDue = (minutesAgo: number) =>
    h.db.query("UPDATE channel_order_history_scans SET new_orders_due_at=$1", [
      new Date(Date.now() - minutesAgo * 60_000),
    ]);
  /** TCGplayer shows `quantity` of the listing, by an upload of Chase Sets' own. */
  async function shows(listingId: string, quantity: number) {
    await want(listingId, quantity);
    await finish((await claim())!, { [listingId]: { quantity: 1 } });
  }
  const recorded = () => h.db.query("UPDATE channel_order_observations SET state='completed'");

  it("waits with a raise while automatic sales are off, says so, and sends it once they are on", async () => {
    await want("card", 5);
    await refused({ card: { quantity: 2 } });
    expect(await runs()).toBe(0);
    expect(await claim()).toBeNull();
    expect(await holds()).toEqual([
      {
        heldListings: 1,
        summary: "Turn on automatic sales so Chase Sets can raise the quantity of 1 listing on TCGplayer.",
        nextAction: "Lower quantities and price changes still go out.",
      },
    ]);
    // Waiting never ends the hold.
    await minutes(24 * 60);
    expect(await claim()).toBeNull();
    await h.allowRaises();
    expect(await holds()).toEqual([]);
    const work = await claim();
    expect(sent(work)).toEqual({ card: 5 });
    await finish(work!, { card: { quantity: 2 } });
    expect(await claim()).toBeNull();
  });

  it("sends a lower quantity, and a change that only moves the price, while automatic sales are off", async () => {
    await want("card", 1);
    await want("other", 3);
    const work = await claim();
    expect(sent(work)).toEqual({ card: 1, other: 3 });
    await finish(work!, { card: { quantity: 4 }, other: { quantity: 3, price: 90 } });
    expect(await claim()).toBeNull();
    expect(await holds()).toEqual([]);
  });

  it("sends a new price at the quantity TCGplayer shows, and the raise still waits", async () => {
    await want("card", 5);
    await refused({ card: { quantity: 2, price: 90 } });
    const price = await claim();
    expect(sent(price)).toEqual({ card: 2 });
    await finish(price!, { card: { quantity: 2, price: 90 } });
    expect(await claim()).toBeNull();
    expect(await holds()).toMatchObject([{ heldListings: 1 }]);
    await h.allowRaises();
    const raise = await claim();
    expect(sent(raise)).toEqual({ card: 5 });
    await finish(raise!, { card: { quantity: 2 } });
    expect(await claim()).toBeNull();
  });

  it("lets a newer change replace the one whose price went out", async () => {
    await want("card", 5);
    await refused({ card: { quantity: 2, price: 90 } });
    const price = await claim();
    await finish(price!, { card: { quantity: 2, price: 90 } }, () => want("card", 6));
    const waiting = await h.db.query(
      "SELECT payload->'draft'->'quantity' AS wanted FROM channel_outbound_operations WHERE status='pending'",
    );
    expect(waiting.rows).toEqual([{ wanted: 6 }]);
    expect(await claim()).toBeNull();
    // A sale on Chase Sets lowers it again: that goes out at once.
    await want("card", 1);
    expect(sent(await claim())).toEqual({ card: 1 });
  });

  it("holds only the raise of a mixed upload", async () => {
    await want("card", 5);
    await want("other", 1);
    await refused({ card: { quantity: 2 }, other: { quantity: 3 } });
    const work = await claim();
    expect(sent(work)).toEqual({ other: 1 });
    await finish(work!, { other: { quantity: 3 } });
  });

  it("waits with every raise while the orders on TCGplayer were not read", async () => {
    await h.allowRaises();
    await want("card", 5);
    await h.db.query("UPDATE channel_order_history_scans SET new_orders_read=false");
    await refused({ card: { quantity: 2 } });
    await minutes(60);
    expect(await claim()).toBeNull();
    expect(await holds()).toEqual([
      {
        heldListings: 1,
        summary:
          "Chase Sets can't raise the quantity of 1 listing on TCGplayer until it can read your TCGplayer orders.",
        nextAction: "Keep the browser with the Chase Sets extension open, up to date and signed in to TCGplayer.",
      },
    ]);
    await h.db.query("UPDATE channel_order_history_scans SET new_orders_read=true");
    expect(sent(await claim())).toEqual({ card: 5 });
  });

  it("holds raises for an extension that can't list the orders an earlier one read", async () => {
    await h.allowRaises();
    await want("card", 5);
    const older = (await claim({ history: "granted" }))!;
    expect(await bind(older, { card: { quantity: 2 } })).toBe(400);
    await handBack(older);
    expect(await claim({ history: "granted" })).toBeNull();
    expect(await claim({ history: "required" })).toBeNull();
    expect(await runs()).toBe(0);
    // The current extension reads the orders again before anything goes up.
    await h.allowRaises();
    expect(sent(await claim(readsNewOrders))).toEqual({ card: 5 });
  });

  it("holds raises once the orders are due and nobody reads them, and tells the seller", async () => {
    await h.allowRaises();
    await shows("card", 3);
    await want("card", 5);
    await listDue(1);
    expect(await claim()).toBeNull();
    expect(await holds()).toEqual([]);
    await listDue(60);
    expect(await claim()).toBeNull();
    expect(await holds()).toMatchObject([{ heldListings: 1 }]);
    await h.allowRaises();
    expect(sent(await claim())).toEqual({ card: 5 });
  });

  it("takes turns between reading orders and sending lower quantities, and still holds the raise", async () => {
    await h.allowRaises();
    await shows("card", 5);
    await shows("other", 4);
    await want("card", 3);
    await want("other", 6);
    await listDue(1);
    // The orders' turn: the list is asked for, and nothing is handed out with it.
    expect(await claim(readsNewOrders)).toBeNull();
    const lower = await claim(readsNewOrders);
    expect(sent(lower)).toEqual({ card: 3 });
    expect(await bind(lower!, { card: { quantity: 5 } })).toBe(200);
  });

  it("reads the orders waiting to ship before a Live export, and the export right after", async () => {
    await h.allowRaises();
    await listDue(1);
    expect(await h.services.outboundSync.scheduleDueLiveExports({ registry: channelProviderRegistry })).toBe(1);
    const capabilities = ["tcgplayer-live-export", "publish", "update", "delist"];
    expect(await claim({ ...readsNewOrders, capabilities })).toBeNull();
    const read = await claim({ ...readsNewOrders, capabilities });
    expect(read?.operations).toMatchObject([{ operationKind: "tcgplayer-live-export" }]);
  });

  it("refuses a lower quantity that an unread sale turned into a raise", async () => {
    await h.allowRaises();
    await shows("card", 5);
    await want("card", 3);
    await listDue(1);
    const lower = (await claim())!;
    expect(sent(lower)).toEqual({ card: 3 });
    // Three copies sold on TCGplayer, and nobody read those orders.
    expect(await bind(lower, { card: { quantity: 2 } })).toBe(400);
  });

  it("waits with the raises of a sold card until its sale is recorded, however long that takes", async () => {
    await h.allowRaises();
    await sale("101");
    await want("card", 5);
    await want("other", 6);
    const work = (await claim())!;
    expect(await bind(work, { card: { quantity: 2 }, other: { quantity: 3 } })).toBe(400);
    await handBack(work);
    const free = await claim();
    expect(sent(free)).toEqual({ other: 6 });
    await finish(free!, { other: { quantity: 3 } });
    await minutes(60);
    expect(await claim()).toBeNull();
    expect(await holds()).toEqual([
      {
        heldListings: 1,
        summary: "Chase Sets can't raise the quantity of 1 listing on TCGplayer until a sale made there is recorded.",
        nextAction: "Check your TCGplayer orders under automatic sales.",
      },
    ]);
    await recorded();
    expect(sent(await claim())).toEqual({ card: 5 });
  });

  it("waits with every raise when a sale it could not record names no SKU", async () => {
    await h.allowRaises();
    await sale(null);
    await want("other", 6);
    await refused({ other: { quantity: 3 } });
    expect(await claim()).toBeNull();
    await recorded();
    expect(sent(await claim())).toEqual({ other: 6 });
  });

  it.each(["every raise", "the raises of one SKU"])(
    "finds a lower quantity behind many when %s waits",
    async (held) => {
      if (held === "the raises of one SKU") {
        await h.allowRaises();
        await sale("101");
      }
      await want("card", 5);
      await refused({ card: { quantity: 2 } });
      await claim();
      await h.db.query(
        `INSERT INTO channel_outbound_operations SELECT (jsonb_populate_record(o,jsonb_build_object(
         'operation_id','many_'||n,'channel_listing_id','many_'||n,'listing_id','many_'||n,
         'source_event_id','many_'||n,'source_stream_id','many_'||n,'last_rejection_code',NULL,
         'enqueued_at',o.enqueued_at-interval '1 minute','next_attempt_at',o.enqueued_at))).*
       FROM channel_outbound_operations o, generate_series(1,1200) AS n WHERE o.status='pending'`,
      );
      await h.db.query(
        `INSERT INTO channel_outbound_lanes SELECT (jsonb_populate_record(l,jsonb_build_object(
         'channel_listing_id','many_'||n))).* FROM channel_outbound_lanes l, generate_series(1,1200) AS n
       WHERE l.channel_listing_id='channel_card'`,
      );
      await h.db.query(
        `INSERT INTO channels_channel_listing_links SELECT (jsonb_populate_record(l,jsonb_build_object(
         'channel_listing_id','many_'||n,'listing_id','many_'||n))).*
       FROM channels_channel_listing_links l, generate_series(1,1200) AS n WHERE l.channel_listing_id='channel_card'`,
      );
      // Those of one SKU are looked at again at every claim, so they are all in front once more.
      if (held === "the raises of one SKU") expect(await claim()).toBeNull();
      await want("other", 1);
      const work = await claim();
      expect(sent(work)).toEqual({ other: 1 });
    },
  );

  it("does not hold a file the seller prepares and uploads themselves", async () => {
    await want("card", 5);
    await refused({ card: { quantity: 2 } });
    expect(await claim()).toBeNull();
    const manual = await h.services.outboundSync.reserveClaimedOutboundOperations({
      registry: channelProviderRegistry,
      connectionId: target.connectionId,
      claimant: { claimantKind: "manual", claimantId: "manual-synthetic" },
      maxOperations: 100,
      leaseMs: connectorPolicyDefaults.leaseMs,
    });
    expect(sent(manual)).toEqual({ card: 5 });
  });

  it.each(["automatic sales are turned off", "a sale of the card is found"])(
    "leaves a raise in Staged when %s after its upload was allowed",
    async (what) => {
      await h.allowRaises();
      await want("card", 5);
      const work = (await claim())!;
      const bound = run(work, { card: { quantity: 2 } });
      expect((await h.request("report", bound)).status).toBe(200);
      if (what === "a sale of the card is found") await sale("101");
      else await withPgTransaction(h.db, (tx) => setSaleAbsorption(tx, { ...target, enabled: false }, new Date()));
      const runId = `tcgplayer-staged-${bound.stagedRun.batchDigest}`;
      const stagedReadback = { kind: "applied", counts: { preRows: 1, postRows: 1, members: 1 } };
      const move = { reservationId: work.reservationId, liveMove: { runId, stagedReadback } };
      const refusal = await h.request("report", move);
      // The extension takes exactly this answer as a move that was never journaled, and sends none.
      expect(refusal.status).toBe(409);
      expect(await refusal.json()).toMatchObject({ code: "report-refused", reason: "stale-fence" });
      const state = async () => (await h.db.query("SELECT state,move_attempted_at FROM channel_sync_runs")).rows;
      expect(await state()).toEqual([{ state: "awaiting-verification", move_attempted_at: null }]);
      const settled = await h.request("report", {
        reservationId: work.reservationId,
        outcomes: outcomes(work, () => ({ kind: "outcome-unknown" })),
        runSettlement: {
          runId,
          expectedRunRevision: 0,
          fromState: "awaiting-verification",
          toState: "staged-applied",
          verificationSnapshotId: null,
          verificationSnapshotGeneration: null,
          uploadAttemptedAt: null,
          uploadFileName: null,
          importSummary: null,
          stagedReadback,
        },
      });
      expect(settled.status).toBe(200);
      expect(await state()).toEqual([{ state: "staged-applied", move_attempted_at: null }]);
    },
  );

  it("moves the raise of another card when a sale is found after the upload was allowed", async () => {
    await h.allowRaises();
    await want("other", 6);
    await finish((await claim())!, { other: { quantity: 3 } }, undefined, () => sale("101"));
  });

  it("holds raises again when the seller turns automatic sales off", async () => {
    await h.allowRaises();
    await want("card", 5);
    const work = (await claim())!;
    await withPgTransaction(h.db, (tx) => setSaleAbsorption(tx, { ...target, enabled: false }, new Date()));
    expect(await bind(work, { card: { quantity: 2 } })).toBe(400);
    expect(await runs()).toBe(0);
  });
});
