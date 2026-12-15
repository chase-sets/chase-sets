import { expect, it } from "vitest";
import { createPostgresEventStore, withPgTransaction } from "@chase-sets/event-core-postgres";
import { executeRetentionSweepBatch } from "@chase-sets/platform-runtime/retention-sweep";
import type { TcgplayerMarketObservationRequest } from "@chase-sets/tcgplayer-market-observations";
import { issueSellerMarketEvidenceRequest } from "../read-model/seller-market-evidence";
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
    return issueSellerMarketEvidenceRequest(
      h.db,
      { connectionId, accountId: target.accountId, pairingId: pairing!.pairing_id, grantId: pairing!.grant_id },
      { products: evidenceProducts, posture: evidencePosture },
      new Date(),
    );
  }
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

  it("publishes one seller-scoped fact for the request it issued and acknowledges an identical retry", async () => {
    const request = await issue();
    const submission = evidenceSubmission(request);
    expect((await ingest(submission)).status).toBe(202);
    expect((await ingest(submission)).status).toBe(202);
    const events = await facts(request);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      eventType: "channels.seller-market-evidence.admitted",
      forAccountId: target.accountId,
      payload: {
        requestId: request.requestId,
        accountId: target.accountId,
        connectionId: target.connectionId,
        currencyCode: "USD",
        issuedAt: request.issuedAt,
        products: [
          { catalogItemId: "cat_evidence_a", providerProductId: 101 },
          { catalogItemId: "cat_evidence_b", providerProductId: 202 },
        ],
      },
    });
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

  it("deletes requests and the seller binding on disconnect and tells Pricing to delete its rows", async () => {
    const request = await issue();
    expect((await ingest(evidenceSubmission(request))).status).toBe(202);
    await h.services.connections.disconnectChannelConnection(target, transportContext);
    expect((await h.db.query("SELECT 1 FROM channel_seller_market_evidence_requests")).rows).toEqual([]);
    expect(await binding()).toEqual([]);
    const withdrawn = await createPostgresEventStore({ pool: h.db }).readStream({
      streamId: `channels.seller-market-evidence-withdrawn-${target.connectionId}`,
    });
    expect(withdrawn).toHaveLength(1);
    expect(withdrawn[0]).toMatchObject({
      eventType: "channels.seller-market-evidence.withdrawn",
      payload: { accountId: target.accountId, connectionId: target.connectionId, reason: "disconnected" },
    });
    expect((await ingest(evidenceSubmission(request))).status).toBe(403);
  });

  it("deletes the account's requests and seller binding when the account closes", async () => {
    const request = await issue();
    expect((await ingest(evidenceSubmission(request))).status).toBe(202);
    await h.db.query(
      `INSERT INTO channel_tcgplayer_seller_bindings (connection_id,account_id,seller_digest,bound_at)
       VALUES ('connection_other_account','acc_other',$1,now())`,
      [sellerDigest],
    );
    const handler = buildSellerMarketEvidenceErasureReactions(h.db)["identity.account.closed"]!;
    await handler({
      type: "identity.account.closed",
      streamId: `identity.account-${target.accountId}`,
      data: {},
    } as never);
    expect((await h.db.query("SELECT 1 FROM channel_seller_market_evidence_requests")).rows).toEqual([]);
    expect(
      (await h.db.query("SELECT connection_id FROM channel_tcgplayer_seller_bindings")).rows.map(
        (row) => row.connection_id,
      ),
    ).toEqual(["connection_other_account"]);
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
