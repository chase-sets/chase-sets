//! What a pass reads for an attempt at eBay, what it takes an operation to ask for,
//! and how long each part of it may take.
use crate::offer::Price;
use crate::postgres::pass::{ASKED, Asked, CLAIMED, OutboundOperations, SCHEDULED};
use crate::postgres::publication::{KEEP, LEFT, MANAGED, ORDER_LINES, SALE_LINK};
use crate::stock::RECHECK;
use serde_json::{Value, json};

const RUNTIME: &str = include_str!("../../runtime.ts");
const STORE: &str = include_str!("../../../../ebay-publication/read-model/store.ts");

/// `text` occurs once in `source`.
fn pinned(source: &str, pins: &[&str]) {
    for text in pins {
        assert_eq!(source.matches(text).count(), 1, "{text}");
    }
}

#[test]
fn the_listing_reads_are_the_incumbent_text() {
    for statement in [MANAGED, LEFT, SALE_LINK, ORDER_LINES, KEEP] {
        pinned(STORE, &[&format!("`{statement}`")]);
    }
    pinned(
        STORE,
        &[
            "  return rows.length === 1 ? rows[0]! : null;\n",
            "    [listing.listingId, listing.accountId],\n  );\n  if (!rows[0]) return \"unknown\";\n  return rows[0].gone ? \"gone\" : \"in-stock\";\n",
            "    if (!row) return null;\n",
            "      [...identity, row.sold_from],\n",
            "          row.unexplained && row.unexplained_since ? { quantity: row.unexplained, since: row.unexplained_since } : null,\n",
            "    const unread = later + earlier;\n",
            "        ledger.base,\n        ledger.unexplained?.quantity ?? null,\n        ledger.unexplained?.since ?? null,\n        unread > 0 || !known,\n        ebayStockChecks.recheckMs / 1000,\n",
        ],
    );
    assert_eq!(RECHECK % 1_000, 0);
}

#[test]
fn the_attempt_is_the_incumbent_text() {
    pinned(
        RUNTIME,
        &[
            "      if (operation.payload.kind !== \"draft\") throw new Error(\"publish payload mismatch\");\n",
            "      if (operation.payload.kind !== \"draft\") throw new Error(\"update payload mismatch\");\n",
            "          channelListingId: operation.payload.draft.channelListingId,\n          listingRevision: operation.payload.draft.listingRevision,\n          price: operation.payload.draft.price,\n          quantity: operation.payload.draft.quantity,\n",
            "        channelListingId: operation.channelListingId,\n        listingRevision: operation.listingRevision,\n      }),\n      claim.budget.maxBackoffMs,\n",
            "  } catch {\n    return { kind: \"outcome-unknown\" };\n  }\n",
            "timeout = setTimeout(() => reject(new Error(\"provider-attempt-timeout\")), timeoutMs);\n",
            "      return batch.configurationBlocked + batch.claims.length;\n",
        ],
    );
}

fn draft() -> Value {
    json!({"kind": "draft", "draft": {
        "channelListingId": "ccl_1", "listingRevision": 3, "quantity": 2,
        "price": {"amountMinor": 1500, "currency": "USD"},
    }})
}

#[test]
fn an_operation_asks_only_for_what_its_payload_holds() {
    assert_eq!(Asked::of("publish", &draft()), Some(Asked::Publish));
    let update = Asked::Update {
        listing: "ccl_1".into(),
        price: Price {
            minor: 1500,
            currency: "USD".into(),
        },
        quantity: 2,
    };
    assert_eq!(Asked::of("update", &draft()), Some(update));
    let ended = json!({"kind": "delist"});
    assert_eq!(Asked::of("delist", &ended), Some(Asked::Delist));
    // A payload of the other kind is an unknown outcome, never a guess.
    assert_eq!(Asked::of("publish", &ended), None);
    assert_eq!(Asked::of("update", &ended), None);
    for (at, value) in [
        ("/draft/channelListingId", json!(null)),
        ("/draft/quantity", json!("2")),
        ("/draft/quantity", json!(1.5)),
        ("/draft/price", json!(null)),
        ("/draft/price/amountMinor", json!(0.5)),
        ("/draft/price/currency", json!(1)),
    ] {
        let mut payload = draft();
        *payload.pointer_mut(at).unwrap() = value;
        assert_eq!(Asked::of("update", &payload), None, "{at}");
    }
}

/// What eBay answers is kept even when every part before it took all of its time.
#[test]
fn a_pass_leaves_time_to_record_what_ebay_said() {
    let schedule = OutboundOperations::SCHEDULE;
    let statement = u64::from(schedule.statement_seconds.get());
    assert!(SCHEDULED < CLAIMED && CLAIMED < ASKED);
    assert!(ASKED.as_secs() + 2 * statement < schedule.pass_timeout.as_secs());
}
