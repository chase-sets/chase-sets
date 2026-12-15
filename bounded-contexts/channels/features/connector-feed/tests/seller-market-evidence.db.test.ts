import { expect, it, vi } from "vitest";
import { createPostgresEventStore, withPgTransaction } from "@chase-sets/event-core-postgres";
import { executeRetentionSweepBatch } from "@chase-sets/platform-runtime/retention-sweep";
import type { TcgplayerMarketObservationRequest } from "@chase-sets/tcgplayer-market-observations";
import { issueSellerMarketEvidenceRequest } from "../read-model/seller-market-evidence";
import { readMarketCoverage } from "../read-model/market-coverage";
import { sellerMarketEvidencePosture } from "../domain/seller-market-evidence";
import { parseSellerMarketEvidenceWork } from "../domain/seller-market-evidence-work";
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

  /** One in-stock (or sold-out) catalog item linked to a TCGplayer product and its SKUs. */
  async function stock(catalogItemId: string, productId: number, skuIds: readonly number[], quantity = 1) {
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
  async function claim(access: "required" | "granted") {
    const response = await h.request("claim", { marketEvidence: access, capabilities: ["publish"] });
    expect(response.status).toBe(200);
    const header = response.headers.get("X-Channel-Market-Evidence");
    return {
      work: header ? parseSellerMarketEvidenceWork(JSON.parse(header)) : null,
      access: response.headers.get("X-Channel-Market-Evidence-Access"),
    };
  }
  const productIds = (request: TcgplayerMarketObservationRequest) =>
    request.products.map((product) => product.productId);
  const requestCount = async () =>
    Number((await h.db.query("SELECT count(*) AS n FROM channel_seller_market_evidence_requests")).rows[0].n);

  it("counts distinct in-stock products with checks admitted on this connection for the last day only", async () => {
    const coverage = (at = new Date()) => readMarketCoverage(h.db, target.accountId, target.connectionId, at);
    expect(await coverage()).toEqual({
      total: 0,
      fresh: 0,
      notChecked: 0,
      unmatched: 0,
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
    const none = { total: 3, fresh: 0, notChecked: 1, unmatched: 2, latestMinutes: null, windowHours: 24 };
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

  it("issues requests from the claim for in-stock linked products, rotating and pacing them", async () => {
    await stock("cat_claim_a", 101, [1012, 1011]);
    await stock("cat_claim_b", 202, [2021]);
    await stock("cat_claim_c", 303, [3031]);
    await stock("cat_claim_d", 404, [4041]);
    // Sold out, and linked to a product with no linked SKU: neither is read.
    await stock("cat_claim_e", 505, [5051], 0);
    await stock("cat_claim_f", 606, []);
    const first = (await claim("granted")).work!;
    expect(first.seller).toBeNull();
    expect(first.request.posture).toEqual(sellerMarketEvidencePosture);
    expect(first.request.products).toEqual([
      { productId: 101, skuIds: [1011, 1012], skuTargetCount: 2 },
      { productId: 202, skuIds: [2021], skuTargetCount: 1 },
      { productId: 303, skuIds: [3031], skuTargetCount: 1 },
    ]);
    // An answerable request is outstanding: nothing new.
    expect((await claim("granted")).work).toBeNull();
    expect((await ingest(evidenceSubmission(first.request))).status).toBe(202);
    // Answered, but the interval has not passed.
    expect((await claim("granted")).work).toBeNull();
    vi.setSystemTime(Date.now() + 15 * 60_000);
    const second = (await claim("granted")).work!;
    // The product never requested goes first, then the least recently requested.
    expect(productIds(second.request)).toEqual([101, 202, 404]);
    // The answer bound the seller, so the connector can stop before reading as anyone else.
    expect(second.seller).toBe(sellerDigest);
    expect(await requestCount()).toBe(2);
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

  it("issues nothing to a paused connection", async () => {
    await stock("cat_claim_a", 101, [1011]);
    await h.pause();
    expect(await claim("granted")).toEqual({ work: null, access: null });
    expect(await requestCount()).toBe(0);
  });
});
