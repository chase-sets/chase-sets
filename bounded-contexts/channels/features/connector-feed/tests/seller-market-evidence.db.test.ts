import { expect, it } from "vitest";
import { createPostgresEventStore } from "@chase-sets/event-core-postgres";
import type { TcgplayerMarketObservationRequest } from "@chase-sets/tcgplayer-market-observations";
import { issueSellerMarketEvidenceRequest } from "../read-model/seller-market-evidence";
import { describeDb, target, transportDatabase } from "./transport-test-support";
import {
  evidenceBatch,
  evidencePosture,
  evidenceProducts,
  evidenceSubmission,
  otherSellerDigest,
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

  it("refuses a seller other than the one the order history import already confirmed", async () => {
    // Order history saw a different signed-in seller on this connection first.
    await h.db.query(
      `INSERT INTO channel_order_history_scans (connection_id,account_id,scan_id,seller,status,due_at,last_attempt)
       VALUES ($1,$2,gen_random_uuid(),$3,'importing',now(),now())`,
      [target.connectionId, target.accountId, otherSellerDigest],
    );
    const request = await issue();
    expect((await ingest(evidenceSubmission(request))).status).toBe(403);
    expect(await facts(request)).toEqual([]);
    expect((await ingest(evidenceSubmission(request, { seller: otherSellerDigest }))).status).toBe(202);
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
