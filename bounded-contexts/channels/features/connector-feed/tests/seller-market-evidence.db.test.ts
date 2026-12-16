import { expect, it } from "vitest";
import { createPostgresEventStore, withPgTransaction } from "@chase-sets/event-core-postgres";
import { executeRetentionSweepBatch } from "@chase-sets/platform-runtime/retention-sweep";
import type { TcgplayerMarketObservationRequest } from "@chase-sets/tcgplayer-market-observations";
import {
  eraseAccountSellerMarketEvidence,
  issueSellerMarketEvidenceRequest,
  resolveSellerMarketEvidenceSubject,
} from "../read-model/seller-market-evidence";
import { tcgplayerSellerBindingBackfill } from "../../tcgplayer-orders/read-model/seller-binding";
import { sellerMarketEvidenceRetentionSweeps } from "../read-model/retention-policy";
import { buildSellerMarketEvidenceErasureReactions } from "../integrations/seller-market-evidence-erasure";
import { claimHistory, settleHistory } from "../../tcgplayer-orders/read-model/history";
import { historySummary } from "../../tcgplayer-orders/read-model/history-summary";
import { describeDb, target, transportContext, transportDatabase } from "./transport-test-support";
import {
  evidenceBatch,
  evidencePosture,
  evidenceProducts,
  evidenceSubmission,
  otherSellerDigest,
  sellerDigest,
} from "./seller-market-evidence-test-support";

// Issue: https://github.com/chase-sets/chase-sets/issues/12496
describeDb("seller market evidence admission", () => {
  const h = transportDatabase("seller_market_evidence_12496");
  async function issue(connectionId = target.connectionId) {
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
        { products: evidenceProducts, posture: evidencePosture },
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
    await h.services.connections.disconnectChannelConnection(target, transportContext);
    expect((await h.db.query("SELECT 1 FROM channel_seller_market_evidence_requests")).rows).toEqual([]);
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
});
