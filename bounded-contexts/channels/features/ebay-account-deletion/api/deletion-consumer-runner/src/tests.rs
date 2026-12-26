use crate::postgres::*;

const RUNNER_TS: &str = include_str!("../../consumer-runner.ts");
const CONSUMER_TS: &str = include_str!("../../consumer.ts");
const POLICY_TS: &str = include_str!("../../../domain/policy.ts");
const LEASE_TS: &str =
    include_str!("../../../../../../../infrastructure/event-core-postgres/row-lease.ts");
const CONNECTION_TS: &str = include_str!("../../../../ebay-connection/api/runtime.ts");
const BINDING_TS: &str = include_str!("../../../../ebay-connection/read-model/binding.ts");
const REFRESH_TS: &str = include_str!("../../../../ebay-connection/read-model/refresh-schedule.ts");
const CREDENTIALS_TS: &str = include_str!("../../../../credentials/api/runtime.ts");
const FEED_TS: &str = include_str!("../../../../connector-feed/api/runtime.ts");
const LIVENESS_TS: &str = include_str!("../../../../connector-feed/read-model/liveness.ts");
const OAUTH_TS: &str =
    include_str!("../../../../../../auth/support/ucp-support/connector-oauth.ts");
const EVIDENCE_TS: &str =
    include_str!("../../../../connector-feed/read-model/seller-market-evidence.ts");
const SELLER_TS: &str = include_str!("../../../../tcgplayer-orders/read-model/seller-binding.ts");
const ORDERS_TS: &str = include_str!("../../../../ebay-orders/read-model/store.ts");
const FULFILLMENT_TS: &str =
    include_str!("../../../../order-fulfillment-observations/read-model/schema.ts");
const LISTINGS_TS: &str = include_str!("../../../../ebay-publication/read-model/new-listings.ts");
const JOBS_TS: &str = include_str!("../../../../../support/runtime-support/worker-jobs.ts");

/// Text without its line breaks and indentation.
fn flat(text: &str) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

#[test]
fn it_claims_and_finds_receipts_as_the_incumbent_does() {
    let consumer = flat(CONSUMER_TS);
    // Only the notices of people who never sold here are left out.
    let (before, rest) = RECEIPTS.split_once("AND EXISTS (").unwrap();
    let (_, after) = rest
        .split_once("record.binding_id=binding.binding_id)))")
        .unwrap();
    let page = flat(&format!("{before}{after}")).replace(
        "notification_id>$1",
        "($1::text IS NULL OR notification_id>$1)",
    );
    for sql in [
        page,
        flat(RECEIPT),
        flat(MATCHES),
        flat(HOLD_ATTEMPTS),
        flat(DROP_ATTEMPTS),
        flat(COMPLETE),
        "await forgetEbaySeller(db, target.binding_id);".into(),
    ] {
        assert!(consumer.contains(&sql), "{sql}");
    }
    for sql in [DROP_CHECKS, FORGET_SUBJECT] {
        assert!(flat(BINDING_TS).contains(&flat(sql)), "{sql}");
    }
    for (locked, sql) in [(LOCKED_RECEIPT, RECEIPT), (LOCKED_MATCHES, MATCHES)] {
        assert_eq!(locked, format!("{sql} FOR UPDATE"));
        assert!(consumer.contains(&format!("{} ${{lock ? \"FOR UPDATE\" : \"\"}}", flat(sql))));
    }

    let leases = flat(LEASE_TS);
    let take = TAKE
        .replace("$2::", "$3::")
        .replace("gen_random_uuid()::text", "$2");
    for sql in [&take, EXTEND, GIVE_BACK, EARLIER] {
        let sql = flat(sql).replace("channels_ebay_account_deletion_leases", "${settings.table}");
        assert!(leases.contains(&sql), "{sql}");
    }
    for rule in [
        "table: ebayDeletionConsumerLeaseTable, key: notificationId, ttlMs: consumeLeaseTtlMs, legacySessionLockKey: `ebay-deletion:${notificationId}`,",
        "const consumeLeaseTtlMs = 60_000;",
    ] {
        assert!(consumer.contains(rule), "{rule}");
    }
    assert_eq!(HELD.as_millis(), 60_000);
}

#[test]
fn it_removes_a_connection_with_the_incumbent_statements() {
    let bound = |sql: &str, at: &str| flat(sql).replace(&format!("{at}::text::timestamptz"), at);
    let (credential, _) = DROP_CREDENTIAL
        .split_once("\n        AND created_at")
        .unwrap();
    let orders = |at: usize| {
        let table = FORGET[at]
            .strip_prefix("DELETE FROM ")
            .and_then(|sql| sql.strip_suffix(" WHERE connection_id=$1"));
        format!("\"{}\"", table.unwrap())
    };
    let open =
        "provider_order_status->>'surface'='ebay' AND provider_order_status->>'value'<>'closed'";
    for (sql, incumbent) in [
        (flat(LOCK_STREAM), FEED_TS),
        (flat(LOCK_CONNECTION), FEED_TS),
        (
            flat(PAIRING).replace("pairing_id,account_id,user_id,state,revision,grant_id", "*"),
            FEED_TS,
        ),
        (flat(START_LIVENESS), LIVENESS_TS),
        (flat(LIVENESS), LIVENESS_TS),
        (flat(END_LIVENESS), LIVENESS_TS),
        (bound(END_GRANT, "$5"), OAUTH_TS),
        (bound(CLOSE_PAIRING, "$1"), FEED_TS),
        (flat(credential), CREDENTIALS_TS),
        (flat(FORGET[0]), REFRESH_TS),
        (
            "DELETE FROM ${table} WHERE connection_id=$1".into(),
            ORDERS_TS,
        ),
        (flat(FORGET[1]), ORDERS_TS),
        (orders(2), ORDERS_TS),
        (orders(3), ORDERS_TS),
        (orders(4), ORDERS_TS),
        (
            flat(FORGET[5]).replace(open, "${openEbayOrderSql}"),
            ORDERS_TS,
        ),
        (
            format!("export const openEbayOrderSql = \"{open}\";"),
            FULFILLMENT_TS,
        ),
        (flat(FORGET[6]), LISTINGS_TS),
        (bound(FAIL_OPERATIONS, "$2"), CONNECTION_TS),
        (bound(RECORD, "$4"), CONNECTION_TS),
        (flat(UNBIND), CONNECTION_TS),
        (flat(NAME_ACCOUNT), SELLER_TS),
        (flat(LOCK_ACCOUNT), SELLER_TS),
        (flat(DROP_REQUESTS), EVIDENCE_TS),
        (flat(FORGET_SCANNED), SELLER_TS),
        (flat(DROP_SELLER), SELLER_TS),
        (flat(DROP_SUBJECT), EVIDENCE_TS),
        (
            flat(QUEUE_WITHDRAWAL).replace("$1::text::uuid", "$1::uuid"),
            EVIDENCE_TS,
        ),
    ] {
        assert!(flat(incumbent).contains(&sql), "{sql}");
    }
    for (rule, incumbent) in [
        (
            "await credentials.delete(db, envelope); await retireCredentialRefresh(db, target.connectionId); await forgetEbayOrders(db, target.connectionId); await forgetNewListings(db, target.connectionId); await db.query( `UPDATE channel_outbound_operations",
            CONNECTION_TS,
        ),
        (
            "if (pairing) await close(db, pairing); if (state.status !== \"disconnected\") { revokeAfterCommit = await deps.disconnectEffect?.(db, state, remoteRevocation); await withdrawEvidence(db, checked); }",
            FEED_TS,
        ),
        (
            "if (pairing.state === \"closed\") return; await changeConnectorLivenessPairing(db, pairing.connection_id, null);",
            FEED_TS,
        ),
        (
            "await publishPairing(db, pairing, \"closed\", pairing.revision + 1, pairing.grant_id);",
            FEED_TS,
        ),
        (
            "streamId: `channels.connector-pairing-${pairing.pairing_id}`, expectedVersion: revision === 1 ? \"no_stream\" : revision - 1,",
            FEED_TS,
        ),
        (
            "tenantId: opening.tenantId, audit: { performedByUserId: parseTypedId(pairing.user_id, \"usr\"), forAccountId: opening.forAccountId },",
            FEED_TS,
        ),
        (
            "payload: { pairingId: pairing.pairing_id, connectionId: pairing.connection_id, accountId: pairing.account_id, userId: pairing.user_id, state, revision, grantId, occurredAt: now().toISOString(), }",
            FEED_TS,
        ),
        // eBay was asked before; only a seller's own disconnect asks it afterwards.
        ("if (remoteRevocation) return undefined;", CONNECTION_TS),
        (
            "await lockTcgplayerSellerAccount(db, scope.accountId); await db.query(\"DELETE FROM channel_seller_market_evidence_requests",
            EVIDENCE_TS,
        ),
        (
            "await deleteTcgplayerSellerBindings(db, scope); const [subject] = (",
            EVIDENCE_TS,
        ),
        (
            "tenantId: \"tnt_channels_worker\" as never, audit: { performedByUserId: \"usr_channels_worker\" as never, forAccountId: accountId as never, }",
            JOBS_TS,
        ),
    ] {
        assert!(flat(incumbent).contains(rule), "{rule}");
    }
}

#[test]
fn it_keeps_the_incumbent_schedule_and_list() {
    let schedule = DeletionConsumer::SCHEDULE;
    assert!(schedule.valid());
    let runner = flat(RUNNER_TS);
    for rule in [
        &format!("const name = \"{}\";", schedule.name),
        "const intervalMs = ebayReceiptRetention.sweepSeconds * 1000;",
        "processed += await consumer.consume(notificationId);",
        "if (batch.length < ebayReceiptRetention.batchSize) {",
    ] {
        assert!(runner.contains(rule), "{rule}");
    }
    assert!(POLICY_TS.contains(&format!(
        "{{ retentionSeconds: 2592000, sweepSeconds: 3600, batchSize: {BATCH} }}"
    )));
    // A receipt that takes its longest still ends within the pass: a seller has one
    // binding at each of eBay's two environments.
    let longest = STARTING + 2 * chase_sets_channels_ebay::REVOCATION;
    assert!(longest + STARTING < schedule.pass_timeout);
    assert!(longest < HELD);
}
