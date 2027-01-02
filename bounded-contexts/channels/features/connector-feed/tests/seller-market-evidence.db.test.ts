import { beforeEach, expect, it, vi } from "vitest";
import {
  createPostgresEventStore,
  EVENT_STORE_MAX_PAYLOAD_BYTES,
  withPgTransaction,
} from "@chase-sets/event-core-postgres";
import type { ChannelSellerMarketEvidenceAdmittedPayload } from "@chase-sets/event-core/public-event-payloads";
import { executeRetentionSweepBatch } from "@chase-sets/platform-runtime/retention-sweep";
import type { TcgplayerMarketObservationRequest } from "@chase-sets/tcgplayer-market-observations";
import {
  eraseAccountSellerMarketEvidence,
  issueSellerMarketEvidenceRequest,
  resolveSellerMarketEvidenceSubject,
} from "../read-model/seller-market-evidence";
import { readMarketCoverage } from "../read-model/market-coverage";
import {
  fullMarketRead,
  marketRefreshAfterMs,
  marketTurnMs,
  newestSalesMarketEvidencePosture,
  sellerMarketEvidencePosture,
} from "../domain/seller-market-evidence-pace";
import { parseSellerMarketEvidenceWork } from "../domain/seller-market-evidence-work";
import type { ChannelSkuReadPort } from "../domain/sku-reads";
import { tcgplayerExternalListingId } from "../../tcgplayer-csv/domain/composition";
import { tcgplayerSellerBindingBackfill } from "../../tcgplayer-orders/read-model/seller-binding";
import { sellerMarketEvidenceRetentionSweeps } from "../read-model/retention-policy";
import { buildSellerMarketEvidenceErasureReactions } from "../integrations/seller-market-evidence-erasure";
import { claimHistory, settleHistory } from "../../tcgplayer-orders/read-model/history";
import { historySummary } from "../../tcgplayer-orders/read-model/history-summary";
import { describeDb, target, transportContext, transportDatabase } from "./transport-test-support";
import {
  evidenceAsks,
  evidenceBatch,
  evidencePosture,
  evidenceProducts,
  evidenceSales,
  evidenceSubmission,
  otherSellerDigest,
  sellerDigest,
  unavailableAsks,
} from "./seller-market-evidence-test-support";

// Issue: https://github.com/chase-sets/chase-sets/issues/12496
describeDb("seller market evidence admission", () => {
  /** The card Inventory matched each of the seller's SKUs to, or null for one they ignored. */
  const matches = new Map<number, string | null>();
  const names = new Map<number, Readonly<{ printing: string | null; language: string | null }>>();
  const readProducts = vi.fn<ChannelSkuReadPort["products"]>();
  beforeEach(() => {
    matches.clear();
    names.clear();
    readProducts.mockReset().mockImplementation(async ({ accountId, skuIds }) =>
      skuIds.flatMap((skuId) => {
        const catalogItemId = accountId === target.accountId ? matches.get(Number(skuId)) : undefined;
        if (catalogItemId === undefined) return [];
        const product = catalogItemId === null ? null : { catalogItemId, selectedOptions: [] };
        return [{ skuId, product, ...names.get(Number(skuId)) }];
      }),
    );
  });
  const h = transportDatabase("seller_market_evidence_12496", {
    channelSkuReads: {
      noteListed: async () => ({ opened: 0 }),
      pending: async () => false,
      linked: async () => true,
      claim: async () => [],
      record: async () => ({}),
      products: readProducts,
      stockCount: async () => null,
    },
  });
  async function issue(
    connectionId = target.connectionId,
    input: Parameters<typeof issueSellerMarketEvidenceRequest>[2] = {
      products: evidenceProducts,
      posture: evidencePosture,
    },
  ) {
    const [pairing] = (
      await h.db.query<{ pairing_id: string; grant_id: string }>(
        "SELECT pairing_id,grant_id FROM channel_connector_pairings WHERE connection_id=$1 AND state='paired'",
        [connectionId],
      )
    ).rows;
    // In a transaction, as the claim issues it, so the account lock spans the check and the insert.
    return withPgTransaction(h.db, (tx) =>
      issueSellerMarketEvidenceRequest(
        tx,
        { connectionId, accountId: target.accountId, pairingId: pairing!.pairing_id, grantId: pairing!.grant_id },
        input,
        new Date(),
      ),
    );
  }
  function barrier() {
    let release!: () => void;
    const promise = new Promise<void>((resolve) => {
      release = resolve;
    });
    return { promise, release };
  }
  const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  const requestCount = async () =>
    Number((await h.db.query("SELECT count(*) AS n FROM channel_seller_market_evidence_requests")).rows[0].n);
  async function facts(request: TcgplayerMarketObservationRequest) {
    return createPostgresEventStore({ pool: h.db }).readStream({
      streamId: `channels.seller-market-evidence-${request.requestId}`,
    });
  }
  const ingest = (value: unknown, options?: Parameters<typeof h.request>[2]) => h.request("ingest", value, options);
  /** One order history page read by `seller`, through the same claim and settlement the transport uses. */
  async function historyPage(seller: string, at: Date) {
    const scope = { ...target, pairingId: h.pairingId };
    const work = await withPgTransaction(h.db, (tx) => claimHistory(tx, scope, "granted", at));
    if (!work) throw new Error("no history work");
    await withPgTransaction(h.db, (tx) =>
      settleHistory(tx, scope, work.lease, { kind: "page", seller, references: ["A"], total: 1 }, at),
    );
    return work;
  }
  async function binding() {
    return (
      await h.db.query<{ seller_digest: string; mismatched: boolean }>(
        "SELECT seller_digest,(mismatch_at IS NOT NULL) AS mismatched FROM channel_tcgplayer_seller_bindings",
      )
    ).rows;
  }
  async function historyStatus() {
    return (await historySummary(h.db, target.accountId, 0)).history;
  }
  const minutes = (count: number) => new Date(Date.now() + count * 60_000);
  async function subjects() {
    return (
      await h.db.query<{ connection_id: string; subject: string }>(
        "SELECT connection_id,subject::text AS subject FROM channel_seller_market_evidence_subjects",
      )
    ).rows;
  }
  /** Sets the status the history claim and the seller binding backfill read. */
  async function connectionStatus(connectionId: string, accountId: string, status: string) {
    await h.db.query(
      `INSERT INTO channel_connections
         (connection_id,account_id,provider_key,environment,status,created_at,created_at_instant,projection_updated_at,last_stream_version)
       VALUES ($1,$2,'tcgplayer','production',$3,'2026-12-01T00:00:00.000Z','2026-12-01T00:00:00Z',now(),1)
       ON CONFLICT (connection_id) DO UPDATE SET status=EXCLUDED.status`,
      [connectionId, accountId, status],
    );
  }
  async function scanSellers() {
    return (
      await h.db.query<{ connection_id: string; seller: string | null }>(
        "SELECT connection_id,seller FROM channel_order_history_scans ORDER BY connection_id",
      )
    ).rows;
  }
  function closeAccount(accountId: string) {
    return buildSellerMarketEvidenceErasureReactions(h.db)["identity.account.closed"]!({
      type: "identity.account.closed",
      streamId: `identity.account-${accountId}`,
      data: {},
      timing: { occurredAt: new Date().toISOString(), recordedAt: new Date().toISOString() },
    } as never);
  }

  it("publishes one pseudonymous fact for the request it issued and acknowledges an identical retry", async () => {
    const request = await issue();
    const submission = evidenceSubmission(request);
    expect((await ingest(submission)).status).toBe(202);
    expect((await ingest(submission)).status).toBe(202);
    const events = await facts(request);
    expect(events).toHaveLength(1);
    const [subject] = await subjects();
    expect(subject?.connection_id).toBe(target.connectionId);
    // The ledger is permanent: the fact names neither the seller's account, connection nor user.
    expect(events[0]).toMatchObject({
      eventType: "channels.seller-market-evidence.admitted",
      forAccountId: "acc_channels_system",
      performedByUserId: "usr_channels_worker",
      payload: {
        requestId: request.requestId,
        subject: subject!.subject,
        currencyCode: "USD",
        issuedAt: request.issuedAt,
        products: [
          { catalogItemId: "cat_evidence_a", providerProductId: 101 },
          { catalogItemId: "cat_evidence_b", providerProductId: 202 },
        ],
      },
    });
    expect(JSON.stringify(events[0]!.payload)).not.toContain(target.accountId);
    expect(JSON.stringify(events[0]!.payload)).not.toContain(target.connectionId);
    // Pricing resolves the pseudonym through Channels, and a second admission reuses it.
    expect(await resolveSellerMarketEvidenceSubject(h.db, subject!.subject)).toEqual({
      accountId: target.accountId,
      connectionId: target.connectionId,
    });
    expect((await ingest(evidenceSubmission(await issue()))).status).toBe(202);
    expect(await subjects()).toEqual([subject]);
  });

  it("publishes an answer too large for one event as several, once, without losing a card", async () => {
    // The previous release asks for three cards and up to 100 sales each in one request.
    const request = await issue(target.connectionId, {
      products: [101, 202, 303].map((id) => ({ catalogItemId: "cat_" + id, providerProductId: id, skuIds: [id] })),
      posture: sellerMarketEvidencePosture,
    });
    const soldAt = Array.from({ length: 100 }, (_, index) => Date.now() - (index + 1) * 86_400_000);
    const submission = evidenceSubmission(request, {
      batch: evidenceBatch(request, {
        override: () => ({ sales: evidenceSales(soldAt), listings: evidenceAsks(100) }),
      }),
    });
    expect((await ingest(submission)).status).toBe(202);
    const events = await facts(request);
    expect(events.length).toBeGreaterThan(1);
    const payloads = events.map((event) => event.payload as ChannelSellerMarketEvidenceAdmittedPayload);
    for (const payload of payloads) {
      expect(Buffer.byteLength(JSON.stringify(payload))).toBeLessThanOrEqual(EVENT_STORE_MAX_PAYLOAD_BYTES);
      expect(payload.requestId).toBe(request.requestId);
    }
    expect(
      payloads.flatMap((payload) =>
        payload.products.map((product) => [
          product.providerProductId,
          product.sales.rows.length,
          product.listings.rows.length,
        ]),
      ),
    ).toEqual([
      [101, 100, 100],
      [202, 100, 100],
      [303, 100, 100],
    ]);
    // A retry after a lost answer adds nothing.
    expect((await ingest(submission)).status).toBe(202);
    expect(await facts(request)).toHaveLength(events.length);
  });

  it("refuses replays, unrequested work and answers outside the request", async () => {
    const request = await issue();
    expect((await ingest(evidenceSubmission(request))).status).toBe(202);
    // A second, different answer to an answered request is a replay.
    expect(
      (await ingest(evidenceSubmission(request, { batch: evidenceBatch(request, { unitPrice: "1.00" }) }))).status,
    ).toBe(403);
    // A request Chase Sets never issued.
    expect(
      (await ingest(evidenceSubmission(request, { requestId: "0f0f6f1e-7c55-4b8e-9a51-0d6b3c2a1e10" }))).status,
    ).toBe(403);
    const next = await issue();
    // Products nobody asked for, and a capture taken before the request existed.
    expect(
      (await ingest(evidenceSubmission(next, { batch: evidenceBatch(next, { productIds: [101, 303] }) }))).status,
    ).toBe(400);
    expect(
      (
        await ingest(
          evidenceSubmission(next, { batch: evidenceBatch(next, { requestedAt: "2026-10-07T11:00:00.000Z" }) }),
        )
      ).status,
    ).toBe(400);
    expect(await facts(next)).toEqual([]);
  });

  it("binds the connection to one TCGplayer seller and refuses another signed-in account", async () => {
    const first = await issue();
    expect((await ingest(evidenceSubmission(first))).status).toBe(202);
    const second = await issue();
    expect((await ingest(evidenceSubmission(second, { seller: otherSellerDigest }))).status).toBe(403);
    expect(await facts(second)).toEqual([]);
    expect((await ingest(evidenceSubmission(second))).status).toBe(202);
  });

  it("binds one seller for evidence first and refuses order history from another seller", async () => {
    const request = await issue();
    expect((await ingest(evidenceSubmission(request))).status).toBe(202);
    // Another seller's history page settles as wrong-seller and imports nothing.
    await historyPage(otherSellerDigest, minutes(1));
    expect((await h.db.query("SELECT status FROM channel_order_history_scans")).rows).toEqual([
      { status: "wrong-seller" },
    ]);
    expect((await h.db.query("SELECT 1 FROM channel_order_history_members")).rows).toEqual([]);
    expect(await binding()).toEqual([{ seller_digest: sellerDigest, mismatched: true }]);
    expect(await historyStatus()).toMatchObject({ status: "wrong-seller", nextAction: "sign-in" });
    // The bound seller is never locked out, and its next report clears the mismatch.
    const fresh = await issue();
    expect((await ingest(evidenceSubmission(fresh, { seller: otherSellerDigest }))).status).toBe(403);
    expect((await ingest(evidenceSubmission(fresh))).status).toBe(202);
    expect(await binding()).toEqual([{ seller_digest: sellerDigest, mismatched: false }]);
    // The next history claim carries the bound seller, so the extension stops before reading orders.
    // A wrong-seller settlement waits five minutes before the next claim.
    const work = await historyPage(sellerDigest, minutes(10));
    expect(work.seller).toBe(sellerDigest);
    expect((await h.db.query("SELECT status FROM channel_order_history_scans")).rows).toEqual([
      { status: "importing" },
    ]);
  });

  it("binds one seller for order history first and refuses evidence from another seller", async () => {
    await historyPage(otherSellerDigest, minutes(-1));
    const request = await issue();
    expect((await ingest(evidenceSubmission(request))).status).toBe(403);
    expect(await facts(request)).toEqual([]);
    // The refusal commits the mismatch so the seller sees why sync stopped.
    expect(await binding()).toEqual([{ seller_digest: otherSellerDigest, mismatched: true }]);
    expect(await historyStatus()).toMatchObject({ status: "wrong-seller", nextAction: "sign-in" });
    expect((await ingest(evidenceSubmission(request, { seller: otherSellerDigest }))).status).toBe(202);
    expect(await binding()).toEqual([{ seller_digest: otherSellerDigest, mismatched: false }]);
    // History carries on with the bound seller: the next claim fetches the listed order.
    const next = await withPgTransaction(h.db, (tx) =>
      claimHistory(tx, { ...target, pairingId: h.pairingId }, "granted", minutes(5)),
    );
    expect(next).toMatchObject({ orderNumber: "A", seller: otherSellerDigest });
  });

  it("keeps an outstanding request valid across a token refresh of the same grant", async () => {
    const request = await issue();
    const before = h.token;
    await h.refresh();
    expect(h.token).not.toBe(before);
    expect((await ingest(evidenceSubmission(request))).status).toBe(202);
    expect(await facts(request)).toHaveLength(1);
  });

  it("deletes requests, the pseudonym and the seller binding on disconnect and later tells Pricing to delete its rows", async () => {
    const request = await issue();
    expect((await ingest(evidenceSubmission(request))).status).toBe(202);
    await historyPage(sellerDigest, minutes(1));
    const [subject] = await subjects();
    expect((await h.db.query("SELECT 1 FROM channel_seller_market_evidence_products")).rows).toHaveLength(2);
    await h.services.connections.disconnectChannelConnection(target, transportContext);
    expect((await h.db.query("SELECT 1 FROM channel_seller_market_evidence_requests")).rows).toEqual([]);
    expect((await h.db.query("SELECT 1 FROM channel_seller_market_evidence_products")).rows).toEqual([]);
    expect(await binding()).toEqual([]);
    expect(await subjects()).toEqual([]);
    expect(await scanSellers()).toEqual([{ connection_id: target.connectionId, seller: null }]);
    // A replayed admission now resolves to no one.
    expect(await resolveSellerMarketEvidenceSubject(h.db, subject!.subject)).toBeNull();
    const withdrawals = () =>
      createPostgresEventStore({ pool: h.db }).readStream({
        streamId: `channels.seller-market-evidence-withdrawn-${subject!.subject}`,
      });
    // The disconnect transaction writes no permanent event, only the pseudonym with no account or connection.
    expect(await withdrawals()).toEqual([]);
    const pending = (
      await h.db.query<{ row: Record<string, unknown> }>(
        "SELECT row_to_json(p) AS row FROM channel_seller_market_evidence_pending_withdrawals p",
      )
    ).rows.map((row) => row.row);
    expect(pending).toEqual([{ subject: subject!.subject, reason: "disconnected" }]);
    expect(JSON.stringify(pending)).not.toContain(target.accountId);
    expect(JSON.stringify(pending)).not.toContain(target.connectionId);
    // The worker pass publishes it in its own transaction and empties the queue.
    expect(await h.services.connectorFeed.publishSellerMarketEvidenceWithdrawals()).toBe(1);
    expect((await h.db.query("SELECT 1 FROM channel_seller_market_evidence_pending_withdrawals")).rows).toEqual([]);
    expect(await h.services.connectorFeed.publishSellerMarketEvidenceWithdrawals()).toBe(0);
    const withdrawn = await withdrawals();
    expect(withdrawn).toHaveLength(1);
    expect(withdrawn[0]).toMatchObject({
      eventType: "channels.seller-market-evidence.withdrawn",
      forAccountId: "acc_channels_system",
      payload: { subject: subject!.subject, reason: "disconnected" },
    });
    expect(Object.keys(withdrawn[0]!.payload as object).sort()).toEqual(["reason", "subject", "withdrawnAt"]);
    expect((await ingest(evidenceSubmission(request))).status).toBe(403);
  });

  it("publishes the other withdrawals when one that was already published is queued again", async () => {
    const [first, again, last] = [1, 2, 3].map((n) => `00000000-0000-4000-8000-00000000000${n}`);
    const queue = (...subjects: (string | undefined)[]) =>
      h.db.query(
        `INSERT INTO channel_seller_market_evidence_pending_withdrawals (subject,reason)
         SELECT unnest($1::uuid[]),'disconnected'`,
        [subjects],
      );
    const published = async () =>
      (
        await h.db.query<{ stream_id: string }>(
          `SELECT stream_id FROM event_store_events
           WHERE event_type='channels.seller-market-evidence.withdrawn' ORDER BY stream_id`,
        )
      ).rows.map((row) => row.stream_id.slice(-36));
    await queue(again);
    await h.services.connectorFeed.publishSellerMarketEvidenceWithdrawals();
    await queue(first, again, last);
    await h.services.connectorFeed.publishSellerMarketEvidenceWithdrawals();
    expect(await published()).toEqual([first, again, last]);
    expect((await h.db.query("SELECT 1 FROM channel_seller_market_evidence_pending_withdrawals")).rows).toEqual([]);
  });

  it("closes the account for good: deletes its requests, pseudonyms and binding and refuses it later", async () => {
    const request = await issue();
    expect((await ingest(evidenceSubmission(request))).status).toBe(202);
    const pending = await issue();
    const [subject] = await subjects();
    await h.db.query(
      `INSERT INTO channel_tcgplayer_seller_bindings (connection_id,account_id,seller_digest,bound_at)
       VALUES ('connection_other_account','acc_other',$1,now())`,
      [sellerDigest],
    );
    await closeAccount(target.accountId);
    expect((await h.db.query("SELECT 1 FROM channel_seller_market_evidence_requests")).rows).toEqual([]);
    expect(await subjects()).toEqual([]);
    expect((await h.db.query("SELECT 1 FROM channel_seller_market_evidence_products")).rows).toEqual([]);
    expect(await resolveSellerMarketEvidenceSubject(h.db, subject!.subject)).toBeNull();
    expect(
      (await h.db.query("SELECT connection_id FROM channel_tcgplayer_seller_bindings")).rows.map(
        (row) => row.connection_id,
      ),
    ).toEqual(["connection_other_account"]);
    // Identity allows no reactivation from closed: nothing is issued or admitted again.
    await expect(issue()).rejects.toMatchObject({ code: "authorization-refused" });
    expect((await ingest(evidenceSubmission(pending))).status).toBe(403);
    expect(await facts(pending)).toEqual([]);
    expect(await subjects()).toEqual([]);
  });

  it("holds issuance behind a closure in progress and refuses it once the closure commits", async () => {
    const locked = barrier();
    const finish = barrier();
    const closing = withPgTransaction(h.db, async (tx) => {
      await eraseAccountSellerMarketEvidence(tx, target.accountId, new Date());
      locked.release();
      await finish.promise;
    });
    await locked.promise;
    let settled = false;
    const issuing = issue().then(
      () => "issued",
      (error: unknown) => error,
    );
    void issuing.finally(() => {
      settled = true;
    });
    // The closure holds the account's seller lock: issuance waits rather than inserting a request.
    await pause(300);
    expect(settled).toBe(false);
    finish.release();
    await closing;
    expect(await issuing).toMatchObject({ code: "authorization-refused" });
    expect(await requestCount()).toBe(0);
  });

  it("refuses a pending history result after closure and never binds the seller again", async () => {
    const scope = { ...target, pairingId: h.pairingId };
    const work = await withPgTransaction(h.db, (tx) => claimHistory(tx, scope, "granted", minutes(-1)));
    if (!work) throw new Error("no history work");
    const pending = await issue();
    await closeAccount(target.accountId);
    const page = { kind: "page", seller: sellerDigest, references: ["A"], total: 1 };
    expect((await ingest({ inboundKind: "order-history/v1", lease: work.lease, result: page })).status).toBe(403);
    expect((await ingest(evidenceSubmission(pending))).status).toBe(403);
    await expect(
      withPgTransaction(h.db, (tx) => settleHistory(tx, scope, work.lease, page as never, minutes(-1))),
    ).rejects.toMatchObject({ code: "authorization-refused" });
    expect(await binding()).toEqual([]);
    expect((await h.db.query("SELECT 1 FROM channel_order_history_members")).rows).toEqual([]);
    expect(await requestCount()).toBe(0);
  });

  it("stores the seller only in the binding and backfills it for every connection the seller can resume", async () => {
    await historyPage(sellerDigest, minutes(-1));
    // Order history no longer keeps its own copy of the seller.
    expect(await scanSellers()).toEqual([{ connection_id: target.connectionId, seller: null }]);
    // Scans an earlier release wrote: a paused connection, a disconnected one, and a closed account's.
    await h.db.query("DELETE FROM channel_tcgplayer_seller_bindings");
    await connectionStatus(target.connectionId, target.accountId, "paused");
    await connectionStatus("connection_disconnected", target.accountId, "disconnected");
    await connectionStatus("connection_closed", "acc_closed", "active");
    await h.db.query(
      `INSERT INTO channel_order_history_scans (connection_id,account_id,scan_id,seller,status,due_at,last_attempt)
       VALUES ('connection_disconnected',$1,gen_random_uuid(),$2,'sampled',now(),now()),
              ('connection_closed','acc_closed',gen_random_uuid(),$2,'sampled',now(),now())`,
      [target.accountId, sellerDigest],
    );
    await h.db.query("UPDATE channel_order_history_scans SET seller=$2 WHERE connection_id=$1", [
      target.connectionId,
      sellerDigest,
    ]);
    // Account closure clears its scans' copy before the migration can see it.
    await closeAccount("acc_closed");
    // The migration is rerun-safe.
    for (const statement of [...tcgplayerSellerBindingBackfill, ...tcgplayerSellerBindingBackfill])
      await h.db.query(statement);
    expect(
      (await h.db.query("SELECT connection_id,seller_digest FROM channel_tcgplayer_seller_bindings")).rows,
    ).toEqual([{ connection_id: target.connectionId, seller_digest: sellerDigest }]);
    // Terminal connections lose the copy. The paused one keeps it while the previous release drains.
    expect(await scanSellers()).toEqual([
      { connection_id: "connection_closed", seller: null },
      { connection_id: "connection_disconnected", seller: null },
      { connection_id: target.connectionId, seller: sellerDigest },
    ]);
    // Resumed, the connection still answers only for the seller it was bound to.
    await connectionStatus(target.connectionId, target.accountId, "active");
    await historyPage(otherSellerDigest, minutes(10));
    expect(
      (await h.db.query("SELECT status FROM channel_order_history_scans WHERE connection_id=$1", [target.connectionId]))
        .rows,
    ).toEqual([{ status: "wrong-seller" }]);
    const request = await issue();
    expect((await ingest(evidenceSubmission(request, { seller: otherSellerDigest }))).status).toBe(403);
    expect((await ingest(evidenceSubmission(request))).status).toBe(202);
    expect(await binding()).toEqual([{ seller_digest: sellerDigest, mismatched: false }]);
  });

  it("binds a resumable connection whose connection facts have not caught up, and keeps its seller", async () => {
    await historyPage(sellerDigest, minutes(-1));
    // An earlier release left the seller only on the scan.
    await h.db.query("DELETE FROM channel_tcgplayer_seller_bindings");
    await h.db.query("UPDATE channel_order_history_scans SET seller=$2 WHERE connection_id=$1", [
      target.connectionId,
      sellerDigest,
    ]);
    // The connection is active where the history claim checks it, but its facts row lags behind.
    await connectionStatus(target.connectionId, target.accountId, "active");
    const [lagging] = (
      await h.db.query<{ row: unknown }>(
        "SELECT row_to_json(f) AS row FROM channels_connection_facts f WHERE connection_id=$1",
        [target.connectionId],
      )
    ).rows;
    await h.db.query("DELETE FROM channels_connection_facts WHERE connection_id=$1", [target.connectionId]);
    for (const statement of tcgplayerSellerBindingBackfill) await h.db.query(statement);
    if (lagging)
      await h.db.query(
        "INSERT INTO channels_connection_facts SELECT * FROM json_populate_record(NULL::channels_connection_facts, $1)",
        [lagging.row],
      );
    // The follow-up rerun after the facts catch up changes nothing.
    for (const statement of tcgplayerSellerBindingBackfill) await h.db.query(statement);
    expect(await binding()).toEqual([{ seller_digest: sellerDigest, mismatched: false }]);
    expect(await scanSellers()).toEqual([{ connection_id: target.connectionId, seller: sellerDigest }]);
    const request = await issue();
    expect((await ingest(evidenceSubmission(request, { seller: otherSellerDigest }))).status).toBe(403);
    expect((await ingest(evidenceSubmission(request))).status).toBe(202);
  });

  it("sweeps requests a week after they expire", async () => {
    const [sweep] = sellerMarketEvidenceRetentionSweeps;
    const old = await issue();
    const recent = await issue();
    // The sweep measures against the database clock, which the fake test clock does not move.
    await h.db.query(
      "UPDATE channel_seller_market_evidence_requests SET expires_at=now() + interval '15 minutes' WHERE request_id=$1",
      [recent.requestId],
    );
    await h.db.query(
      "UPDATE channel_seller_market_evidence_requests SET expires_at=now() - interval '8 days' WHERE request_id=$1",
      [old.requestId],
    );
    expect(await executeRetentionSweepBatch(h.db, sweep!)).toBe(1);
    expect(
      (await h.db.query("SELECT request_id FROM channel_seller_market_evidence_requests")).rows.map(
        (row) => row.request_id,
      ),
    ).toEqual([recent.requestId]);
  });

  it("refuses a request answered by a replaced or revoked grant, a paused connection or after expiry", async () => {
    const issuedToOld = await issue();
    const replacement = await h.pair();
    // The old pairing's request cannot be answered by the new grant.
    expect((await ingest(evidenceSubmission(issuedToOld), { token: replacement.token })).status).toBe(403);
    const current = await issue();
    const expired = await issue();
    await h.db.query("UPDATE channel_seller_market_evidence_requests SET expires_at=$2 WHERE request_id=$1", [
      expired.requestId,
      new Date(Date.now() - 1),
    ]);
    expect((await ingest(evidenceSubmission(expired), { token: replacement.token })).status).toBe(403);
    await h.pause();
    expect((await ingest(evidenceSubmission(current), { token: replacement.token })).status).toBe(403);
    for (const request of [issuedToOld, current, expired]) expect(await facts(request)).toEqual([]);
  });

  it("refuses evidence from a grant revoked after the request was issued", async () => {
    const request = await issue();
    await h.revokeAuthGrant();
    expect((await ingest(evidenceSubmission(request))).status).toBe(403);
    expect(await facts(request)).toEqual([]);
  });

  /** One in-stock (or sold-out) catalog item linked to a TCGplayer product and its SKUs. */
  async function stock(catalogItemId: string, productId: number | string, skuIds: readonly number[], quantity = 1) {
    await h.db.query(
      `INSERT INTO channels_inventory_item_facts (item_id,account_id,catalog_item_id,total_quantity,updated_at,item_stream_version)
       VALUES ($1,$2,$3,$4,now(),1)`,
      ["item_" + catalogItemId, target.accountId, catalogItemId, quantity],
    );
    await h.db.query(
      `INSERT INTO channels_external_catalog_item_reference_facts
         (provider_key,external_key,catalog_item_id,link_state,updated_at,reference_stream_version)
       VALUES ('tcgplayer',$1,$2,'linked',now(),1)`,
      ["product:" + productId, catalogItemId],
    );
    for (const skuId of skuIds)
      await h.db.query(
        `INSERT INTO channels_external_product_reference_facts
           (provider_key,external_key,catalog_item_id,selected_options,selected_option_key,link_state,updated_at,reference_stream_version)
         VALUES ('tcgplayer',$1,$2,'[]'::jsonb,$1,'linked',now(),1)`,
        ["sku:" + skuId, catalogItemId],
      );
  }
  /** One listing of a catalog item, matched to a TCGplayer SKU on a connection. */
  async function listed(
    listingId: string,
    catalogItemId: string,
    skuId: number,
    owner: { accountId: string; connectionId: string } = target,
  ) {
    await h.db.query(
      `INSERT INTO channels_listing_publication_facts
         (listing_id,account_id,inventory_item_id,catalog_item_id,quantity_cap,selected_options,selected_option_key,
          listing_status,updated_at,listing_stream_version)
       VALUES ($1,$2,$3,$4,1,'[]','','active',now(),1)`,
      [listingId, owner.accountId, "item_" + catalogItemId, catalogItemId],
    );
    await h.db.query(
      `INSERT INTO channels_channel_listing_links
         (connection_id,listing_id,channel_listing_id,external_listing_id,publish_state,updated_at,last_stream_version)
       VALUES ($1,$2,$3,$4,'published',now(),1)`,
      [
        owner.connectionId,
        listingId,
        "channel_" + listingId,
        tcgplayerExternalListingId("product:" + skuId, "Near Mint"),
      ],
    );
  }
  async function claim(access: "required" | "granted") {
    const response = await h.request("claim", { marketEvidence: access, capabilities: ["publish"] });
    expect(response.status).toBe(200);
    const header = response.headers.get("X-Channel-Market-Evidence");
    return {
      work: header ? parseSellerMarketEvidenceWork(JSON.parse(header)) : null,
      ...(response.headers.has("X-Channel-Market-Evidence-Listings") && {
        only: JSON.parse(response.headers.get("X-Channel-Market-Evidence-Listings")!),
      }),
      access: response.headers.get("X-Channel-Market-Evidence-Access"),
    };
  }
  const productIds = (request: TcgplayerMarketObservationRequest) =>
    request.products.map((product) => product.productId);
  const later = (ms: number) => vi.setSystemTime(Date.now() + ms);
  /** A day on, with the access token the connector would have renewed meanwhile. */
  async function nextDay() {
    later(marketRefreshAfterMs);
    await h.refresh();
  }
  /** The connection was first asked for prices more than a day ago, so its slower first day is over. */
  const pastFirstDay = () =>
    h.db.query("UPDATE channel_seller_market_evidence_requests SET issued_at=issued_at - interval '1 day'");
  type Override = NonNullable<Parameters<typeof evidenceBatch>[1]>["override"];
  /** Claims the next request, answers it and waits as long as its answer asks for. */
  async function read(override?: Override) {
    const { request } = (await claim("granted")).work!;
    const batch = evidenceBatch(request, override && { override });
    expect((await ingest(evidenceSubmission(request, { batch }))).status).toBe(202);
    const { rows } = await h.db.query<{ next_request_at: Date }>(
      "SELECT next_request_at FROM channel_seller_market_evidence_requests WHERE request_id=$1",
      [request.requestId],
    );
    vi.setSystemTime(rows[0]!.next_request_at);
    return request;
  }
  const changed = (catalogItemId: string, at = new Date()) =>
    h.db.query("UPDATE channels_inventory_item_facts SET updated_at=$2 WHERE item_id=$1", [
      "item_" + catalogItemId,
      at,
    ]);
  async function storedSales(request: TcgplayerMarketObservationRequest) {
    return (await facts(request)).flatMap((event) =>
      (event.payload as ChannelSellerMarketEvidenceAdmittedPayload).products.map((product) =>
        product.sales.rows.map((sale) => Date.parse(sale.soldAt)),
      ),
    );
  }

  it("counts distinct in-stock products with checks admitted on this connection for the last day only", async () => {
    const coverage = (at = new Date()) => readMarketCoverage(h.db, target.accountId, target.connectionId, at);
    expect(await coverage()).toEqual({
      total: 0,
      fresh: 0,
      notChecked: 0,
      unmatched: 0,
      fiveSales: 0,
      latestMinutes: null,
      windowHours: 24,
    });
    await stock("cat_evidence_a", 101, [1011, 1012], 7);
    await stock("cat_evidence_b", 202, [2021], 0);
    await stock("cat_without_sku", 303, []);
    await h.db.query(
      `INSERT INTO channels_inventory_item_facts (item_id,account_id,catalog_item_id,total_quantity,updated_at,item_stream_version)
       VALUES ('copy',$1,'cat_evidence_a',1,now(),1), ('unlinked',$1,'cat_other',2,now(),1),
              ('foreign','another-seller','cat_foreign',2,now(),1)`,
      [target.accountId],
    );
    const request = await issue();
    const none = {
      total: 3,
      fresh: 0,
      notChecked: 1,
      unmatched: 2,
      fiveSales: 0,
      latestMinutes: null,
      windowHours: 24,
    };
    expect(await coverage()).toEqual(none);
    expect((await ingest(evidenceSubmission(request))).status).toBe(202);
    expect(await coverage(minutes(17))).toEqual({ ...none, fresh: 1, notChecked: 0, latestMinutes: 17 });
    expect(await coverage(minutes(1440))).toEqual({ ...none, latestMinutes: 1440 });
    const {
      rows: [row],
    } = await h.db.query<{ expires_at: Date }>(
      "SELECT expires_at FROM channel_seller_market_evidence_requests WHERE request_id=$1",
      [request.requestId],
    );
    const cutoff = row.expires_at.getTime() + 7 * 86_400_000;
    expect((await coverage(new Date(cutoff)))?.latestMinutes).not.toBeNull();
    expect(await coverage(new Date(cutoff + 1))).toEqual(none);
    expect(await readMarketCoverage(h.db, "another-seller", target.connectionId, new Date())).toBeNull();
    const other = await h.connection("other-connection");
    expect(await readMarketCoverage(h.db, target.accountId, other.connectionId, new Date())).toEqual(none);
    await h.db.query("DELETE FROM channels_external_catalog_item_reference_facts WHERE external_key='product:101'");
    expect(await coverage()).toEqual({ ...none, notChecked: 0, unmatched: 3 });
  });

  it("uses no sales of a card that shows exactly five, says so, and reads it again in full", async () => {
    const coverage = () => readMarketCoverage(h.db, target.accountId, target.connectionId, new Date());
    await stock("cat_claim_a", 101, [1011]);
    const ago = (days: number) => Date.now() - days * 86_400_000;
    const sold = (count: number) => () => ({
      sales: evidenceSales(Array.from({ length: count }, (_, index) => ago(index + 1))),
    });
    const first = await read(sold(5));
    const sales = async (request: TcgplayerMarketObservationRequest) =>
      (await facts(request)).flatMap((event) =>
        (event.payload as ChannelSellerMarketEvidenceAdmittedPayload).products.map((product) => product.sales.coverage),
      );
    expect(await sales(first)).toEqual(["unknown"]);
    expect(await coverage()).toMatchObject({ total: 1, fresh: 0, notChecked: 1, fiveSales: 1 });
    // It did not count as read, so it is due again, with its full history.
    const second = await read(sold(6));
    expect(second.products).toEqual(first.products);
    expect(second.posture).toEqual(first.posture);
    expect(await sales(second)).toEqual(["complete"]);
    expect(await coverage()).toMatchObject({ total: 1, fresh: 1, notChecked: 0, fiveSales: 0 });
  });

  it("issues the next request once the last one is answered, at the pace of the pages it read", async () => {
    await stock("cat_claim_a", 101, [1012, 1011]);
    await stock("cat_claim_b", 202, [2021]);
    await stock("cat_claim_c", 303, [3031]);
    await stock("cat_claim_d", 404, [4041]);
    // Sold out, and linked to a product with no linked SKU: neither is read.
    await stock("cat_claim_e", 505, [5051], 0);
    await stock("cat_claim_f", 606, []);
    for (const id of ["a", "b", "c", "d", "f"]) await changed("cat_claim_" + id);
    const first = (await claim("granted")).work!;
    expect(first.seller).toBeNull();
    expect(first.request.posture).toEqual(sellerMarketEvidencePosture);
    // A first read names one card, so no request holds the browser longer than four pages of sales.
    expect(first.request.products).toEqual([{ productId: 101, skuIds: [1011, 1012], skuTargetCount: 2 }]);
    expect(first.request.products).toHaveLength(fullMarketRead.products);
    await pastFirstDay();
    // An answerable request is outstanding: nothing new.
    later(60_000);
    expect((await claim("granted")).work).toBeNull();
    expect((await ingest(evidenceSubmission(first.request))).status).toBe(202);
    // One page of sales takes 10 seconds at the extension's starting pace. Twice that must pass after the answer.
    later(19_999);
    expect((await claim("granted")).work).toBeNull();
    later(1);
    const second = (await claim("granted")).work!;
    expect(productIds(second.request)).toEqual([202]);
    // The answer bound the seller, so the connector can stop before reading as anyone else.
    expect(second.seller).toBe(sellerDigest);
    // Four pages take 40 seconds.
    const soldAt = Array.from({ length: 100 }, (_, index) => Date.now() - (index + 1) * 86_400_000);
    const batch = evidenceBatch(second.request, { override: () => ({ sales: evidenceSales(soldAt) }) });
    expect((await ingest(evidenceSubmission(second.request, { batch }))).status).toBe(202);
    later(79_999);
    expect((await claim("granted")).work).toBeNull();
    later(1);
    expect(productIds((await claim("granted")).work!.request)).toEqual([303]);
    expect(await requestCount()).toBe(3);
  });

  it("waits the whole interval after an answer TCGplayer did not give in full", async () => {
    await stock("cat_claim_a", 101, [1011]);
    await stock("cat_claim_b", 202, [2021]);
    const { request } = (await claim("granted")).work!;
    const batch = evidenceBatch(request, { override: () => ({ listings: unavailableAsks }) });
    expect((await ingest(evidenceSubmission(request, { batch }))).status).toBe(202);
    later(15 * 60_000 - 1);
    expect((await claim("granted")).work).toBeNull();
    later(1);
    expect(productIds((await claim("granted")).work!.request)).not.toEqual(productIds(request));
  });

  it("counts the wait from the answer, however late the browser gave it", async () => {
    for (const id of [101, 202, 303, 404]) await stock("cat_" + id, id, [id * 10]);
    const minute = 60_000;
    /** Claims, answers `after` the claim, and expects nothing new until `wait` after the answer. */
    async function answerLate(after: number, wait: number, override?: Override, settled?: () => Promise<unknown>) {
      await h.refresh();
      const { request } = (await claim("granted")).work!;
      later(after);
      const batch = evidenceBatch(request, override && { override });
      expect((await ingest(evidenceSubmission(request, { batch }))).status).toBe(202);
      await settled?.();
      await h.refresh();
      later(wait - 1);
      expect((await claim("granted")).work).toBeNull();
      later(1);
    }
    // The browser may have read the page just before it answered, so the time since the request is no wait.
    // On the first day the wait is longer than the pages it read ask for.
    await answerLate(13 * minute, 90_000);
    // An answer with gaps is followed by the whole interval, also when it comes just before the request expires.
    await answerLate(14 * minute, 15 * minute, () => ({ listings: unavailableAsks }));
    // The previous release records no next time.
    await answerLate(14 * minute, 15 * minute, undefined, () =>
      h.db.query("UPDATE channel_seller_market_evidence_requests SET next_request_at=NULL, first_read=NULL"),
    );
    expect((await claim("granted")).work).not.toBeNull();
  });

  it("does not count an answer that contradicts itself as a read of the card", async () => {
    for (const id of [101, 202]) {
      await stock("cat_" + id, id, [id * 10]);
      await changed("cat_" + id);
    }
    const { request } = (await claim("granted")).work!;
    expect(productIds(request)).toEqual([101]);
    // TCGplayer reported another number of asks than it listed.
    const batch = evidenceBatch(request, {
      override: () => ({ listings: { coverage: "inconsistent", reportedTotal: 9 } }),
    });
    expect((await ingest(evidenceSubmission(request, { batch }))).status).toBe(202);
    expect((await h.db.query("SELECT 1 FROM channel_seller_market_evidence_products")).rows).toEqual([]);
    later(15 * 60_000 - 1);
    expect((await claim("granted")).work).toBeNull();
    later(1);
    // The other card goes first, then this one again: it is still unread.
    expect(productIds(await read())).toEqual([202]);
    expect(productIds(await read())).toEqual([101]);
  });

  it("waits the whole interval after a request the previous release answered", async () => {
    await stock("cat_claim_a", 101, [1011]);
    await stock("cat_claim_b", 202, [2021]);
    const { request } = (await claim("granted")).work!;
    expect((await ingest(evidenceSubmission(request))).status).toBe(202);
    // It knows neither column.
    await h.db.query("UPDATE channel_seller_market_evidence_requests SET next_request_at=NULL, first_read=NULL");
    later(15 * 60_000 - 1);
    expect((await claim("granted")).work).toBeNull();
    later(1);
    expect((await claim("granted")).work).not.toBeNull();
  });

  it("reads every card once before any card again, also after its first requests were swept", async () => {
    for (const id of [101, 202, 303]) {
      await stock("cat_" + id, id, [id * 10]);
      await changed("cat_" + id);
    }
    const seen = [productIds(await read()), productIds(await read())];
    await h.db.query("DELETE FROM channel_seller_market_evidence_requests");
    seen.push(productIds(await read()));
    expect(seen.flat().sort()).toEqual([101, 202, 303]);
    // Every card was read today. Nothing is asked for that no price needs.
    expect((await claim("granted")).work).toBeNull();
    expect((await claim("required")).access).toBeNull();
  });

  it("reads first the cards on sale, then the ones whose stock changed last", async () => {
    const hour = 3_600_000;
    for (const [id, age] of [
      [101, 5],
      [202, 1],
      [303, 3],
      [404, 9],
    ] as const) {
      await stock("cat_" + id, id, [id * 10]);
      await changed("cat_" + id, new Date(Date.now() - age * hour));
    }
    await listed("on_sale", "cat_404", 4040);
    const order = [];
    for (let turn = 0; turn < 4; turn++) order.push(...productIds(await read()));
    expect(order).toEqual([404, 202, 303, 101]);
  });

  it("takes turns between first and later reads, and reads a card that sold before older ones", async () => {
    for (const id of [101, 202, 303, 404, 505]) {
      await stock("cat_" + id, id, [id * 10]);
      await changed("cat_" + id);
    }
    for (let turn = 0; turn < 5; turn++) await read();
    await nextDay();
    // A new delivery that would take hours to read once. It is on sale, so nothing there comes sooner.
    for (let id = 1_001; id <= 1_009; id++) {
      await stock("cat_" + id, id, [id * 10]);
      await listed("new_" + id, "cat_" + id, id * 10);
    }
    await changed("cat_505");
    // The last read was a first read, so the cards that are due again have the next turn.
    const turns = [await read(), await read(), await read(), await read()];
    expect(turns.map((request) => request.posture!.salesPageBudget)).toEqual([1, 4, 1, 4]);
    // Three known cards share a request: the one that sold and the two longest unread.
    expect(productIds(turns[0]!)).toEqual([101, 202, 505]);
    expect(productIds(turns[2]!)).toEqual([303, 404]);
    expect(turns[0]!.posture).toEqual(newestSalesMarketEvidencePosture);
    for (const turn of [turns[1]!, turns[3]!]) expect(turn.products[0]!.productId).toBeGreaterThan(1_000);
  });

  it("stores only the sales a later read adds, and reads in full again when a page misses some", async () => {
    await stock("cat_a", 101, [1011]);
    await changed("cat_a");
    const hour = 3_600_000;
    const start = Date.now();
    const old = [start - 10 * hour, start - 50 * hour, start - 90 * hour];
    await read(() => ({ sales: evidenceSales(old) }));
    await nextDay();
    // The page still lists the old sales. Only the day before the newest known one is kept with the new.
    const added = Date.now() - 2 * hour;
    const second = await read(() => ({ sales: evidenceSales([added, ...old]) }));
    expect(second.posture!.salesPageBudget).toBe(1);
    expect(await storedSales(second)).toEqual([[added, old[0]]]);
    await nextDay();
    // Twenty-five sales in an hour: the page ends before the newest known sale, so some were not seen.
    const busy = Array.from({ length: 25 }, (_, index) => Date.now() - (index + 1) * 60_000);
    const third = await read(() => ({ sales: evidenceSales(busy, "page-budget-truncated") }));
    expect(third.posture!.salesPageBudget).toBe(1);
    await nextDay();
    const fourth = await read(() => ({ sales: evidenceSales([Date.now() - hour]) }));
    expect(fourth.posture!.salesPageBudget).toBe(4);
    await nextDay();
    expect((await claim("granted")).work!.request.posture!.salesPageBudget).toBe(1);
  });

  it("hands out a waiting listing change or order before a price read, also while one is unanswered", async () => {
    await stock("cat_claim_a", 101, [1011]);
    const claimAll = async () => {
      const response = await h.request("claim", {
        marketEvidence: "granted",
        history: "granted",
        capabilities: ["publish"],
      });
      const { reservation } = (await response.json()) as { reservation: unknown };
      return {
        change: reservation !== null,
        order: response.headers.has("X-Channel-History"),
        price: response.headers.has("X-Channel-Market-Evidence"),
      };
    };
    await h.enqueue("price_change");
    expect(await claimAll()).toEqual({ change: true, order: false, price: false });
    // The first look at the seller's orders is due.
    expect(await claimAll()).toEqual({ change: false, order: true, price: false });
    expect(await requestCount()).toBe(0);
    expect((await claim("granted")).work).not.toBeNull();
    await h.enqueue("second_change");
    expect(await claimAll()).toMatchObject({ change: true, price: false });
  });

  // Issue: https://github.com/chase-sets/chase-sets/issues/12497
  it("takes a turn during a long order import, after the new orders", async () => {
    await stock("cat_claim_a", 101, [1011]);
    await stock("cat_claim_b", 202, [2022]);
    const scope = { ...target, pairingId: h.pairingId };
    const settle = (lease: string, result: Parameters<typeof settleHistory>[3]) =>
      withPgTransaction(h.db, (tx) => settleHistory(tx, scope, lease, result, new Date()));
    const next = async () => {
      const response = await h.request("claim", {
        marketEvidence: "granted",
        history: "granted",
        newOrders: true,
        capabilities: ["publish"],
      });
      expect(response.status).toBe(200);
      const order = response.headers.get("X-Channel-History");
      const price = response.headers.get("X-Channel-Market-Evidence");
      return {
        order: order ? (JSON.parse(order) as { lease: string; orderNumber: string | null; newOrders?: true }) : null,
        price: price ? parseSellerMarketEvidenceWork(JSON.parse(price)) : null,
      };
    };
    const seller = sellerDigest;
    const missing = { kind: "missing" } as const;
    // The seller's orders are listed first, then the new ones, and a new one is read before any price.
    const roster = await next();
    expect(roster).toMatchObject({ order: { orderNumber: null }, price: null });
    await settle(roster.order!.lease, { kind: "page", seller, references: ["OLD-1", "OLD-2", "OLD-3"], total: 3 });
    const list = await next();
    expect(list).toMatchObject({ order: { newOrders: true }, price: null });
    await settle(list.order!.lease, { kind: "page", seller, references: ["NEW-1"], total: 1 });
    const fresh = await next();
    expect(fresh).toMatchObject({ order: { orderNumber: "NEW-1" }, price: null });
    await settle(fresh.order!.lease, missing);
    // Older orders are left, and prices had no turn yet.
    const price = await next();
    expect(price.order).toBeNull();
    expect(productIds(price.price!.request)).toEqual([202]);
    expect((await ingest(evidenceSubmission(price.price!.request))).status).toBe(202);
    // The import goes on until prices had no turn for a while.
    later(marketTurnMs - 60_000);
    const old = await next();
    expect(old).toMatchObject({ order: { orderNumber: "OLD-1" }, price: null });
    await settle(old.order!.lease, missing);
    later(60_000);
    // By then the new orders are listed again, which still comes first.
    const again = await next();
    expect(again).toMatchObject({ order: { newOrders: true }, price: null });
    await settle(again.order!.lease, { kind: "page", seller, references: [], total: 0 });
    expect(productIds((await next()).price!.request)).toEqual([101]);
    expect(await next()).toMatchObject({ order: { orderNumber: "OLD-2" }, price: null });
  });

  it("lets every other card go before one whose last request got no usable answer", async () => {
    for (const id of [101, 202, 303]) {
      await stock("cat_" + id, id, [id * 10]);
      await changed("cat_" + id);
    }
    // Refused for its content, so the request stays unanswered until it expires.
    const refused = (await claim("granted")).work!.request;
    expect(productIds(refused)).toEqual([101]);
    expect(
      (await ingest(evidenceSubmission(refused, { batch: evidenceBatch(refused, { productIds: [999] }) }))).status,
    ).toBe(400);
    expect((await claim("granted")).work).toBeNull();
    later(15 * 60_000);
    expect(productIds(await read())).toEqual([202]);
    expect(productIds(await read())).toEqual([303]);
    expect(productIds(await read())).toEqual([101]);
  });

  it("reads the SKUs the seller's own listings carry, with or without a Catalog SKU", async () => {
    const coverage = () => readMarketCoverage(h.db, target.accountId, target.connectionId, new Date());
    await stock("cat_own", 101, []);
    // Another seller's listing, another connection's link and an unusable SKU give this one nothing to read.
    await listed("foreign", "cat_own", 1019, { ...target, accountId: "another-seller" });
    await listed("elsewhere", "cat_own", 1018, { ...target, connectionId: "connection_other" });
    await listed("unusable", "cat_own", 1_000_000_000_000_000);
    expect(await coverage()).toMatchObject({ total: 1, notChecked: 0, unmatched: 1 });
    expect(await claim("required")).toEqual({ work: null, access: null });
    await listed("near_mint", "cat_own", 1012);
    await listed("played", "cat_own", 1011);
    await stock("cat_both", 202, [2021, 2023]);
    await listed("same", "cat_both", 2021);
    await listed("extra", "cat_both", 2022);
    // Sold out and delisted, then back in stock: still this card's SKU.
    await h.db.query(
      "UPDATE channels_channel_listing_links SET last_desired_intent='delist',publish_state='delisted' WHERE listing_id='played'",
    );
    expect(await coverage()).toMatchObject({ total: 2, notChecked: 2, unmatched: 0 });
    await changed("cat_own");
    await changed("cat_both");
    const requests = [await read(), await read()];
    expect(requests.flatMap((request) => request.products)).toEqual([
      { productId: 101, skuIds: [1011, 1012], skuTargetCount: 2 },
      { productId: 202, skuIds: [2021, 2022, 2023], skuTargetCount: 3 },
    ]);
    expect(await coverage()).toMatchObject({ fresh: 2, notChecked: 0 });
  });

  /** The seller's Live export: each row's SKU, quantity and price in cents. */
  async function exported(
    generation: number,
    rows: readonly (readonly [skuId: number, quantity: number, priceMinor: number | null, condition?: string])[],
    connectionId = target.connectionId,
  ) {
    const snapshot = [`snapshot_${connectionId}_${generation}`, generation, connectionId];
    await h.db.query(
      `INSERT INTO channel_inventory_snapshots
         (snapshot_id,snapshot_generation,connection_id,provider_key,surface,parsed_row_count,completeness,
          ingested_at,captured_at,captured_at_source)
       VALUES ($1,$2,$3,'tcgplayer','live',1,'unverified',now(),now(),'connector-captured')`,
      snapshot,
    );
    for (const [index, [skuId, quantity, priceMinor, condition = "Near Mint"]] of rows.entries())
      await h.db.query(
        `INSERT INTO channel_inventory_snapshot_rows
           (snapshot_id,snapshot_generation,connection_id,provider_key,surface,external_key,condition_text,total_quantity,
            pending_quantity_delta,price_amount_text,price_amount_minor,currency,reference_columns,row_number,ingested_at,
            captured_at,captured_at_source)
         VALUES ($1,$2,$3,'tcgplayer','live',$4,$5,$6,0,'',$7,'USD','{}',$8,now(),now(),'connector-captured')`,
        [...snapshot, "product:" + skuId, condition, quantity, priceMinor, index + 2],
      );
  }
  const coverageNow = () =>
    h.services.connectorFeed.readMarketCoverage(target.accountId, target.connectionId, new Date());

  // Issue: https://github.com/chase-sets/chase-sets/issues/12497
  it("reads cards that are not on sale from the SKUs Inventory matched, the highest price first", async () => {
    for (const [card, productId] of [
      ["cat_cheap", 101],
      ["cat_dear", 202],
      ["cat_many", 303],
      ["cat_unpriced", 404],
      ["cat_sold_out", 505],
      ["cat_ignored", 606],
      ["cat_open", 707],
    ] as const)
      await stock(card, productId, [], card === "cat_sold_out" ? 0 : 1);
    for (const [skuId, card] of [
      [1011, "cat_cheap"],
      [2021, "cat_dear"],
      [3031, "cat_many"],
      [3032, "cat_many"],
      [4041, "cat_unpriced"],
      [5051, "cat_sold_out"],
      [6061, null],
    ] as const)
      matches.set(skuId, card);
    // Nothing is exported yet, so there is nothing to ask Inventory about and no access to ask for.
    expect(await claim("required")).toEqual({ work: null, access: null });
    expect(readProducts).not.toHaveBeenCalled();
    await exported(1, [[1011, 90, 9_000]]);
    await exported(2, [
      [1011, 20, 100],
      [2021, 1, 900],
      [3031, 2, 300],
      [3032, 1, 200, "Near Mint"],
      [3032, 1, 200, "Lightly Played"],
      [4041, 1, null],
      [5051, 1, 99_000],
      [6061, 1, 99_000],
      [7071, 1, 99_000],
      [9091, 0, 99_000],
    ]);
    expect(await coverageNow()).toMatchObject({ total: 6, fresh: 0, notChecked: 4, unmatched: 2 });
    expect(await claim("required")).toEqual({ work: null, access: "required" });
    const requests = [await read(), await read(), await read(), await read()];
    expect(requests.flatMap((request) => request.products)).toEqual([
      { productId: 202, skuIds: [2021], skuTargetCount: 1 },
      { productId: 303, skuIds: [3031, 3032], skuTargetCount: 2 },
      { productId: 101, skuIds: [1011], skuTargetCount: 1 },
      { productId: 404, skuIds: [4041], skuTargetCount: 1 },
    ]);
    expect((await claim("granted")).work).toBeNull();
    expect(await coverageNow()).toMatchObject({ fresh: 4, notChecked: 0, unmatched: 2 });
    expect(new Set(readProducts.mock.calls.flatMap(([input]) => input.skuIds)).has("9091")).toBe(false);
  });

  it("stops asking for a card that sells out, is ignored or is no longer matched", async () => {
    await stock("cat_sells", 101, []);
    await stock("cat_dropped", 202, []);
    await stock("cat_open_again", 303, []);
    for (const [skuId, card] of [
      [1011, "cat_sells"],
      [2021, "cat_dropped"],
      [3031, "cat_open_again"],
    ] as const)
      matches.set(skuId, card);
    await exported(1, [
      [1011, 1, 300],
      [2021, 1, 200],
      [3031, 1, 100],
    ]);
    expect(await coverageNow()).toMatchObject({ notChecked: 3, unmatched: 0 });
    await h.db.query("UPDATE channels_inventory_item_facts SET total_quantity=0 WHERE item_id='item_cat_sells'");
    matches.set(2021, null);
    matches.delete(3031);
    expect((await claim("granted")).work).toBeNull();
    expect(await claim("required")).toEqual({ work: null, access: null });
  });

  it("asks Inventory only when a request may go out, and only about this connection's newest export", async () => {
    await stock("cat_own", 101, []);
    matches.set(1011, "cat_own");
    matches.set(1012, "cat_own");
    await exported(1, [[1012, 1, 100]], "connection_other");
    expect((await claim("granted")).work).toBeNull();
    await exported(1, [[1011, 1, 100]]);
    const { request } = (await claim("granted")).work!;
    expect(request.products).toEqual([{ productId: 101, skuIds: [1011], skuTargetCount: 1 }]);
    readProducts.mockClear();
    expect((await claim("granted")).work).toBeNull();
    expect(readProducts).not.toHaveBeenCalled();
    expect(
      await h.services.connectorFeed.readMarketCoverage("another-seller", target.connectionId, new Date()),
    ).toBeNull();
    expect(readProducts).not.toHaveBeenCalled();
  });

  it("asks for the asks of the seller's own printing and language, and says so with the answer", async () => {
    const english = (printing: string) => ({ printing, language: "English" });
    for (const [card, productId, skus] of [
      [
        "cat_foil",
        101,
        [
          [1011, english("Holofoil")],
          [1012, english("Holofoil")],
        ],
      ],
      [
        "cat_mixed",
        202,
        [
          [2021, english("Normal")],
          [2022, english("Holofoil")],
        ],
      ],
      ["cat_unnamed", 303, [[3031, { printing: null, language: null }]]],
    ] as const) {
      await stock(card, productId, []);
      for (const [skuId, name] of skus) {
        matches.set(skuId, card);
        names.set(skuId, name);
      }
    }
    await exported(1, [
      [1011, 1, 900],
      [1012, 1, 900],
      [2021, 1, 400],
      [2022, 1, 400],
      [3031, 1, 100],
    ]);
    const seen: unknown[] = [];
    for (let turn = 0; turn < 3; turn++) {
      const { work, only } = await claim("granted");
      const { request } = work!;
      expect((await ingest(evidenceSubmission(request))).status).toBe(202);
      const [event] = await facts(request);
      const [{ listings }] = (event!.payload as ChannelSellerMarketEvidenceAdmittedPayload).products as [
        ChannelSellerMarketEvidenceAdmittedPayload["products"][number],
      ];
      seen.push([productIds(request), only, { printing: listings.printing, language: listings.language }]);
      later(90_000);
    }
    expect(seen).toEqual([
      [[101], { 101: english("Holofoil") }, english("Holofoil")],
      [[202], { 202: { language: "English" } }, { printing: undefined, language: "English" }],
      [[303], undefined, { printing: undefined, language: undefined }],
    ]);
  });

  it("still reads the cards Channels knows a SKU for while Inventory can't answer", async () => {
    await stock("cat_known", 101, [1011]);
    await stock("cat_matched", 202, []);
    matches.set(2021, "cat_matched");
    await exported(1, [[2021, 1, 100]]);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    readProducts.mockRejectedValue(new Error("inventory-unavailable"));
    expect(productIds((await claim("granted")).work!.request)).toEqual([101]);
    expect(warn).toHaveBeenCalledOnce();
    warn.mockRestore();
  });

  it("reads a card and its foil listed under one TCGplayer product in turn, and counts both", async () => {
    const coverage = (at = new Date()) => readMarketCoverage(h.db, target.accountId, target.connectionId, at);
    await stock("cat_nonfoil", 101, [1011]);
    await stock("cat_foil", "101:foil", [1012]);
    await changed("cat_nonfoil");
    await changed("cat_foil");
    expect(await coverage()).toMatchObject({ total: 2, fresh: 0, notChecked: 2, unmatched: 0 });
    // One request names a product once, so it carries only one of the two cards' SKUs.
    const first = (await claim("granted")).work!;
    expect(first.request.products).toEqual([{ productId: 101, skuIds: [1012], skuTargetCount: 1 }]);
    expect((await ingest(evidenceSubmission(first.request))).status).toBe(202);
    expect(await coverage()).toMatchObject({ total: 2, fresh: 1, notChecked: 1 });
    later(90_000);
    const second = (await claim("granted")).work!;
    expect(second.request.products).toEqual([{ productId: 101, skuIds: [1011], skuTargetCount: 1 }]);
    expect((await ingest(evidenceSubmission(second.request))).status).toBe(202);
    expect(await coverage()).toMatchObject({ total: 2, fresh: 2, notChecked: 0 });
    await nextDay();
    // Both are due again. The request still names the product once, for the card read longest ago.
    expect((await claim("granted")).work!.request.products).toEqual(first.request.products);
  });

  it("reads every printing listed under another printing's product, and no other product key", async () => {
    await stock("cat_first", "101:1st-edition", [1011]);
    await stock("cat_reverse", "102:reverse-holofoil", [1021]);
    await stock("cat_other", "103:shadowless", [1031]);
    expect(await readMarketCoverage(h.db, target.accountId, target.connectionId, new Date())).toMatchObject({
      total: 3,
      notChecked: 2,
      unmatched: 1,
    });
    await changed("cat_first");
    await changed("cat_reverse");
    expect([await read(), await read()].flatMap((request) => request.products)).toEqual([
      { productId: 101, skuIds: [1011], skuTargetCount: 1 },
      { productId: 102, skuIds: [1021], skuTargetCount: 1 },
    ]);
    expect((await claim("granted")).work).toBeNull();
  });

  it("issues again after an unanswered request expires", async () => {
    await stock("cat_claim_a", 101, [1011]);
    expect((await claim("granted")).work).not.toBeNull();
    vi.setSystemTime(Date.now() + 14 * 60_000);
    expect((await claim("granted")).work).toBeNull();
    vi.setSystemTime(Date.now() + 2 * 60_000);
    expect(productIds((await claim("granted")).work!.request)).toEqual([101]);
  });

  it("asks for access only when there is something to read, and never issues without it", async () => {
    expect(await claim("required")).toEqual({ work: null, access: null });
    await stock("cat_claim_a", 101, [1011]);
    expect(await claim("required")).toEqual({ work: null, access: "required" });
    expect(await requestCount()).toBe(0);
  });

  it("issues nothing and asks for nothing once the account is closed", async () => {
    await stock("cat_claim_a", 101, [1011]);
    await closeAccount(target.accountId);
    expect(await claim("required")).toEqual({ work: null, access: null });
    expect(await claim("granted")).toEqual({ work: null, access: null });
    expect(await requestCount()).toBe(0);
  });

  it("issues nothing to a paused connection", async () => {
    await stock("cat_claim_a", 101, [1011]);
    await h.pause();
    expect(await claim("granted")).toEqual({ work: null, access: null });
    expect(await requestCount()).toBe(0);
  });
});
