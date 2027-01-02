use super::flat;
use crate::{disconnect::*, evidence::*, pairing::*};

const CONNECTION_TS: &str = include_str!("../../../../../ebay-connection/api/runtime.ts");
const REFRESH_TS: &str =
    include_str!("../../../../../ebay-connection/read-model/refresh-schedule.ts");
const CREDENTIALS_TS: &str = include_str!("../../../../../credentials/api/runtime.ts");
const FEED_TS: &str = include_str!("../../../../../connector-feed/api/runtime.ts");
const LIVENESS_TS: &str = include_str!("../../../../../connector-feed/read-model/liveness.ts");
const OAUTH_TS: &str =
    include_str!("../../../../../../../auth/support/ucp-support/connector-oauth.ts");
const EVIDENCE_TS: &str =
    include_str!("../../../../../connector-feed/read-model/seller-market-evidence.ts");
const SELLER_TS: &str =
    include_str!("../../../../../tcgplayer-orders/read-model/seller-binding.ts");
const ORDERS_TS: &str = include_str!("../../../../../ebay-orders/read-model/store.ts");
const FULFILLMENT_TS: &str =
    include_str!("../../../../../order-fulfillment-observations/read-model/schema.ts");
const LISTINGS_TS: &str =
    include_str!("../../../../../ebay-publication/read-model/new-listings.ts");
const JOBS_TS: &str = include_str!("../../../../../../support/runtime-support/worker-jobs.ts");
const BINDING_TS: &str = include_str!("../../../../read-model/binding.ts");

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

    assert!(
        flat(ORDERS_TS)
            .contains("await rememberCardsOfConnection(db, connectionId); for (const table of [")
    );
    for sql in [DROP_CHECKS, FORGET_SUBJECT] {
        assert!(flat(BINDING_TS).contains(&flat(sql)), "{sql}");
    }
}
