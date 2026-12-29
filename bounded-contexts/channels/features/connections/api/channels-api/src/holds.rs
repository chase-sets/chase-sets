//! What keeps a seller's TCGplayer listings from changing, in the seller's words:
//! `outbound-sync/domain/staged-hold.ts` over `readSellerHolds` of `api/staged-holds.ts`.

use crate::{Row, count, refused, text, texts, unkept};
use chase_sets_api_mounts::{
    Answer, Failed, Query,
    rows::{self, Bind},
};
use chase_sets_event_store::Pool;
use http::StatusCode;
use serde_json::{Value, json};
use std::cmp::Reverse;

pub const STAGED: &str =
    "SELECT o.last_rejection_code AS reason, count(DISTINCT o.listing_id)::int AS listings,
       CASE WHEN o.last_rejection_code='staged-session' THEN c.connection_id END AS reconnect_id
     FROM channel_connections c JOIN channel_outbound_operations o USING (connection_id)
     WHERE c.account_id=$1 AND c.provider_key='tcgplayer' AND c.status='active'
       AND ($2::text IS NULL OR c.connection_id=$2)
       AND o.status IN ('pending','in-flight') AND o.last_rejection_code = ANY($3::text[])
     GROUP BY o.last_rejection_code, reconnect_id ORDER BY reconnect_id";

pub const UNCONFIRMED: &str = "WITH stopped AS MATERIALIZED (
    SELECT lane.connection_id,lane.channel_listing_id,lane.revision,lane.blocked_operation_id,lane.blocked_reason,
      lane.blocked_at,link.listing_id,link.external_listing_id,link.publish_state,link.last_desired_state_sequence,
      EXISTS (SELECT 1 FROM channel_outbound_operations AS pending
        WHERE pending.connection_id=lane.connection_id AND pending.channel_listing_id=lane.channel_listing_id
          AND pending.status='pending') AS pending,
      EXISTS (SELECT 1 FROM channel_outbound_operations AS newer
        WHERE newer.connection_id=lane.connection_id AND newer.channel_listing_id=lane.channel_listing_id
          AND newer.status='pending' AND (newer.operation_origin='repush'
            OR newer.source_desired_state_sequence>blocked.source_desired_state_sequence)) AS newer
    FROM channel_outbound_lanes AS lane
    JOIN channel_outbound_operations AS blocked ON blocked.operation_id=lane.blocked_operation_id
    JOIN channel_connections AS connection ON connection.connection_id=lane.connection_id
      AND connection.provider_key='tcgplayer' AND connection.status='active'
    JOIN channels_channel_listing_links AS link ON link.connection_id=lane.connection_id
      AND link.channel_listing_id=lane.channel_listing_id
    WHERE lane.blocked_operation_id IS NOT NULL
      AND ($1::text IS NULL OR connection.account_id=$1) AND ($2::text IS NULL OR connection.connection_id=$2)
  ), tried AS (
    SELECT operation.connection_id,operation.channel_listing_id,count(*)::int AS tries
    FROM channel_outbound_operations AS operation
    JOIN stopped ON stopped.connection_id=operation.connection_id
      AND stopped.channel_listing_id=operation.channel_listing_id
      AND stopped.last_desired_state_sequence=operation.source_desired_state_sequence
    WHERE operation.status='failed' AND operation.terminal_reason='outcome-unknown'
    GROUP BY operation.connection_id,operation.channel_listing_id
  )
     SELECT CASE WHEN COALESCE(tried.tries,0)<$3 THEN 'checking' ELSE 'unconfirmed' END AS reason,
       count(*)::int AS listings,
       COALESCE((array_agg(DISTINCT fact.item_title) FILTER (WHERE fact.item_title IS NOT NULL))[1:3],'{}') AS titles
     FROM stopped
     LEFT JOIN tried ON tried.connection_id=stopped.connection_id
       AND tried.channel_listing_id=stopped.channel_listing_id
     LEFT JOIN channels_listing_publication_facts AS fact ON fact.listing_id=stopped.listing_id
     WHERE stopped.blocked_reason='outcome-unknown' AND (stopped.newer OR (stopped.blocked_reason='outcome-unknown' AND stopped.publish_state<>'blocked'))
     GROUP BY reason ORDER BY reason";

/// `unconfirmedChanges.tries`
pub const TRIES: i64 = 3;

const UNKEPT: &str = "private, no-store";

/// `StagedHoldReason`, with what it means and what happens next.
struct Reason {
    code: &'static str,
    means: &'static str,
    next: &'static str,
}

const fn reason(code: &'static str, means: &'static str, next: &'static str) -> Reason {
    Reason { code, means, next }
}

const AGAIN: &str = "We'll retry automatically.";

/// In the order of `stagedHoldReasons`.
const REASONS: [Reason; 14] = [
    reason(
        "unavailable",
        "Chase Sets couldn't check TCGplayer inventory.",
        AGAIN,
    ),
    reason(
        "signIn",
        "TCGplayer needs you to sign in.",
        "Sign in to TCGplayer. Automatic retries can take up to 6 hours while the connector is running.",
    ),
    reason(
        "overflow",
        "Your TCGplayer inventory is over the automatic sync limit of 100,000 listings or a 16 MiB inventory export.",
        "Inventories above this limit stay unchanged rather than being partially applied. No action is needed.",
    ),
    reason(
        "incomplete",
        "Chase Sets couldn't verify all TCGplayer listings.",
        "No partial inventory will be used. We'll retry automatically.",
    ),
    reason(
        "batch",
        "There are too many changes to send together safely.",
        AGAIN,
    ),
    reason(
        "unlinked",
        "Chase Sets can't create new listings on TCGplayer yet.",
        "We'll check again for a matching listing. Other listings can sync.",
    ),
    reason(
        "absent",
        "Chase Sets couldn't match a listing on TCGplayer.",
        "Check your listings on TCGplayer.",
    ),
    reason(
        "pending",
        "These listings already have changes waiting in TCGplayer Staged that Chase Sets didn't make.",
        "Review pending changes on TCGplayer. Chase Sets won't overwrite them.",
    ),
    reason(
        "invalid",
        "A listing has an invalid price or quantity.",
        "Check your listing price and quantity.",
    ),
    reason(
        "changed",
        "The connected seller or listing details changed.",
        "We'll check again automatically.",
    ),
    reason(
        "duplicate",
        "Two Chase Sets listings are linked to the same TCGplayer item.",
        "Review your listings in Chase Sets.",
    ),
    reason(
        "session",
        "Your TCGplayer connector lost its connection to Chase Sets.",
        "Reconnect the TCGplayer connector.",
    ),
    reason(
        "lease",
        "There wasn't enough time to check inventory safely.",
        AGAIN,
    ),
    reason(
        "liveSnapshot",
        "Chase Sets needs a recent read of your TCGplayer Live inventory before changing these listings.",
        "We'll read it again automatically while the connector is running.",
    ),
];

/// `connectionWideStagedHolds`: nothing at all is sent.
const FOR_ALL: [&str; 4] = ["overflow", "incomplete", "signIn", "unavailable"];

/// `sellerReasons`: what only the seller can clear.
const SELLERS: [&str; 7] = [
    "signIn",
    "session",
    "pending",
    "invalid",
    "absent",
    "duplicate",
    "unconfirmed",
];

struct Hold {
    is_sellers: bool,
    listings: i64,
    told: Value,
}

fn hold(reason: &str, listings: i64, summary: String, next: String) -> Hold {
    Hold {
        is_sellers: SELLERS.contains(&reason),
        listings,
        told: json!({ "heldListings": listings, "summary": summary, "nextAction": next }),
    }
}

fn on_hold(listings: i64) -> String {
    let plural = if listings == 1 { "" } else { "s" };
    format!("{listings} listing{plural} on hold.")
}

/// `mapStagedHold`
fn staged(reason: &Reason, listings: i64, reconnect: Option<&str>) -> Hold {
    let Reason { code, means, next } = reason;
    let scope = match FOR_ALL.contains(code) {
        true => "All automatic TCGplayer inventory changes are paused.".to_owned(),
        false => on_hold(listings),
    };
    let mut hold = hold(code, listings, format!("{scope} {means}"), (*next).into());
    if let Some(id) = reconnect.filter(|id| !id.is_empty()) {
        hold.told["reconnectId"] = id.into();
    }
    if matches!(*code, "duplicate" | "invalid") {
        hold.told["reviewListings"] = true.into();
    }
    hold
}

/// `unconfirmedHold`
fn unconfirmed(reason: &str, listings: i64, titles: &[&str]) -> Hold {
    let held = on_hold(listings);
    if reason == "checking" {
        return hold(
            reason,
            listings,
            format!("{held} TCGplayer didn't confirm Chase Sets' last change."),
            "We'll check your Live inventory and continue automatically.".into(),
        );
    }
    let more = listings - titles.len() as i64;
    let mut named: Vec<String> = titles.iter().map(|title| (*title).to_owned()).collect();
    if !named.is_empty() && more > 0 {
        named.push(format!("{more} more"));
    }
    let named = match named.is_empty() {
        true => String::new(),
        false => format!(" {}.", named.join(", ")),
    };
    let which = if listings == 1 {
        "this listing"
    } else {
        "these listings"
    };
    hold(
        reason,
        listings,
        format!("{held} TCGplayer still hasn't confirmed Chase Sets' last change.{named}"),
        format!("Check {which} on TCGplayer. We'll keep trying once a day."),
    )
}

/// `GET /connections/sync/holds`
pub async fn sellers(db: &Pool, account: &str, query: &Query) -> Result<Answer, Failed> {
    if query.has_nameless() || query.names().next().is_some() {
        let refusal = refused(StatusCode::BAD_REQUEST, "invalid_request");
        return Ok(unkept(refusal, UNKEPT));
    }
    let codes: Vec<String> = REASONS
        .iter()
        .map(|reason| format!("staged-{}", reason.code))
        .collect();
    let codes: Vec<&str> = codes.iter().map(String::as_str).collect();
    let (whose, any) = (Bind::Text(account), Bind::Maybe(None));
    let found = rows::all(db, STAGED, &[whose, any, Bind::Texts(&codes)]).await?;
    let stopped = rows::all(db, UNCONFIRMED, &[whose, any, Bind::Whole(TRIES)]).await?;
    let items = in_order(&found, &stopped)?;
    Ok(unkept(Answer::ok(json!({ "items": items })), UNKEPT))
}

fn in_order(found: &[Row], stopped: &[Row]) -> Result<Vec<Value>, Failed> {
    let mut holds = Vec::new();
    for reason in &REASONS {
        for row in found {
            if text(row, "reason")?.strip_prefix("staged-") == Some(reason.code) {
                let reconnect = row.get("reconnect_id").and_then(Value::as_str);
                holds.push(staged(reason, count(row, "listings")?, reconnect));
            }
        }
    }
    for row in stopped {
        let titles = row.get("titles").map(texts).unwrap_or_default();
        holds.push(unconfirmed(
            text(row, "reason")?,
            count(row, "listings")?,
            &titles,
        ));
    }
    holds.sort_by_key(|hold| (!hold.is_sellers, Reverse(hold.listings)));
    Ok(holds.into_iter().map(|hold| hold.told).collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rows(rows: Value) -> Vec<Row> {
        let rows = rows.as_array().unwrap();
        let rows = rows.iter().map(|row| row.as_object().unwrap().clone());
        rows.collect()
    }

    #[test]
    fn what_only_the_seller_can_clear_comes_first() {
        let found = rows(json!([
            { "reason": "staged-session", "listings": 2, "reconnect_id": "chn_2" },
            { "reason": "staged-session", "listings": 4, "reconnect_id": "chn_1" },
            { "reason": "staged-batch", "listings": 9, "reconnect_id": null },
            { "reason": "staged-duplicate", "listings": 1, "reconnect_id": null },
            { "reason": "staged-unavailable", "listings": 9, "reconnect_id": null },
        ]));
        let stopped = rows(json!([
            { "reason": "checking", "listings": 1, "titles": ["Charizard"] },
            { "reason": "unconfirmed", "listings": 5, "titles": ["A", "B", "C"] },
        ]));
        let told = in_order(&found, &stopped).unwrap();
        let said: Vec<&str> = told
            .iter()
            .map(|hold| hold["summary"].as_str().unwrap())
            .collect();
        let wanted = [
            "5 listings on hold. TCGplayer still hasn't confirmed Chase Sets' last change. A, B, C, 2 more.",
            "4 listings on hold. Your TCGplayer connector lost its connection to Chase Sets.",
            "2 listings on hold. Your TCGplayer connector lost its connection to Chase Sets.",
            "1 listing on hold. Two Chase Sets listings are linked to the same TCGplayer item.",
            "All automatic TCGplayer inventory changes are paused. Chase Sets couldn't check TCGplayer inventory.",
            "9 listings on hold. There are too many changes to send together safely.",
            "1 listing on hold. TCGplayer didn't confirm Chase Sets' last change.",
        ];
        assert_eq!(said, wanted);
        assert_eq!(told[1]["reconnectId"], "chn_1");
        assert_eq!(told[3]["reviewListings"], true);
        assert_eq!(told[4].as_object().unwrap().len(), 3);
    }

    #[test]
    fn a_change_nobody_confirmed_names_its_listings() {
        for (listings, titles, summary, next) in [
            (1, vec![], "change.", "Check this listing on"),
            (1, vec!["A"], "change. A.", "Check this listing on"),
            (
                2,
                vec!["A", "B"],
                "change. A, B.",
                "Check these listings on",
            ),
            (
                2,
                vec!["A"],
                "change. A, 1 more.",
                "Check these listings on",
            ),
            (2, vec![], "change.", "Check these listings on"),
        ] {
            let told = unconfirmed("unconfirmed", listings, &titles).told;
            assert!(told["summary"].as_str().unwrap().ends_with(summary));
            assert!(told["nextAction"].as_str().unwrap().starts_with(next));
        }
    }
}
