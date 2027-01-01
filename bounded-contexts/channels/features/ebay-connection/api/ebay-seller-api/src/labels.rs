//! The custom labels a seller lets Chase Sets give their eBay listings (`listingLabels` of
//! `ebay-listing-labels/api/runtime.ts`). Asking eBay is the worker's.

use crate::{Done, Of, Sellers, Stop, UNAVAILABLE, closed, within};
use chase_sets_api_mounts::Caller;
use chase_sets_channels_ebay::postgres::{Ungranted, granted};
use chase_sets_channels_ebay_listing_check_runner::{
    Refusal,
    postgres::{self as checks, state::standing},
};
use chase_sets_projection_runner::postgres::{Error, Handler, row::node_row};
use serde_json::{Map, Value, json};
use std::{collections::HashSet, sync::Arc};

/// `maximumLabels`
const MOST: usize = 200;

pub const RUN: &str = r#"SELECT stage,reason,list,chosen,read_at AS "readAt" FROM channels_ebay_label_runs
     WHERE connection_id=$1 AND account_id=$2"#;
pub const ROWS: &str = r#"SELECT listing_id AS "listingId",title,label,status,message FROM channels_ebay_listing_labels
     WHERE connection_id=$1 AND account_id=$2 ORDER BY asked_at DESC,title,listing_id LIMIT $3"#;
pub const COUNTS: &str =
    "SELECT status,count(*)::integer AS count FROM channels_ebay_listing_labels
     WHERE connection_id=$1 AND account_id=$2 GROUP BY status ORDER BY status";
pub const ASK: &str = "INSERT INTO channels_ebay_label_runs AS run(connection_id,account_id,stage,due_at) VALUES ($1,$2,'reading',now())
     ON CONFLICT(connection_id) DO UPDATE SET account_id=$2,stage='reading',due_at=now(),asked_at=now(),reason=NULL,
       list=NULL,chosen=NULL,checkpoint=NULL,census_reservation=NULL,read_at=NULL,confirmed_at=NULL,confirmed_by=NULL,
       task_id=NULL,task_created_at=NULL,upload_at=NULL,checked_at=NULL,lease_id=NULL,attempts=0
     WHERE run.stage IN ('ready','done','failed')";
pub const CONFIRM: &str = "UPDATE channels_ebay_label_runs SET stage='confirmed',chosen=$4::jsonb,confirmed_at=now(),confirmed_by=$5,
       due_at=now(),attempts=0,lease_id=NULL
     WHERE connection_id=$1 AND account_id=$2 AND stage='ready' AND list->>'proof'=$3
       AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements_text($4::jsonb) AS wanted(key)
         WHERE NOT EXISTS (SELECT 1 FROM jsonb_array_elements(list->'choices') choice WHERE choice->>'key'=wanted.key))
     RETURNING connection_id";

/// What a seller wants (`LabelCommand`).
#[derive(Debug, PartialEq)]
enum Wanted {
    Read,
    /// These listings of the list they were shown.
    Confirm {
        proof: String,
        listings: Value,
        user: String,
    },
}

/// `parseLabelCommand`
fn wanted(sent: &Value, user: &str) -> Option<Wanted> {
    if let Some([intent]) = closed(sent, ["intent"]) {
        return (intent == "read").then_some(Wanted::Read);
    }
    let [intent, proof, listings] = closed(sent, ["intent", "proof", "listings"])?;
    let token = |value: &Value| {
        let is_digit = |it: u8| matches!(it, b'0'..=b'9' | b'a'..=b'f');
        let value = value.as_str()?;
        (value.len() == 64 && value.bytes().all(is_digit)).then(|| value.to_owned())
    };
    let named = listings
        .as_array()
        .filter(|all| (1..=MOST).contains(&all.len()))?;
    let once: HashSet<_> = named.iter().map(token).collect::<Option<_>>()?;
    let is_whole = intent == "confirm" && once.len() == named.len();
    is_whole.then_some(Wanted::Confirm {
        proof: token(proof)?,
        listings: listings.clone(),
        user: user.to_owned(),
    })
}

/// `GET /connections/{id}/listing-labels`
pub async fn shown(of: &Sellers, which: Of) -> Result<Value, Stop> {
    if !of.settings.has_labels {
        return Ok(json!({ "enabled": false }));
    }
    labels(of, which, None).await
}

/// `POST /connections/{id}/listing-labels`
pub async fn changed(
    of: &Sellers,
    which: Of,
    caller: &Caller,
    sent: &Value,
) -> Result<Value, Stop> {
    if !of.settings.has_labels {
        return Err(UNAVAILABLE);
    }
    let wanted = wanted(sent, &caller.user_id);
    let wanted = wanted.ok_or(Stop::Refused(Refusal::InvalidSelection.as_str()))?;
    labels(of, which, Some(wanted)).await
}

async fn labels(of: &Sellers, which: Of, wanted: Option<Wanted>) -> Result<Value, Stop> {
    let custody = Arc::clone(&of.custody);
    within(&of.db, async move |handler| {
        let Of {
            account,
            connection,
        } = &which;
        let credential = match granted(handler, &custody, account, connection).await? {
            Ok(granted) => granted.credential,
            Err(Ungranted::Here) => return Ok(Err("unavailable")),
            Err(Ungranted::Missing) => return Ok(Err("stale-authorization")),
            Err(Ungranted::NotCurrent) => return Ok(Err("credential-not-current")),
        };
        let standing = match standing(handler, &credential, account, connection).await {
            Ok(standing) => standing,
            Err(checks::Stop::Refused(why)) => return Ok(Err(why.as_str())),
            // A connection whose history cannot be read has nothing its seller chose.
            Err(checks::Stop::Failed(Error::Handler)) => {
                return Ok(Err(Refusal::InvalidSelection.as_str()));
            }
            Err(checks::Stop::Failed(error)) => return Err(error),
        };
        let is_open = standing.scope.writable && standing.census;
        let wanted = match wanted {
            Some(_) if !is_open => return Ok(Err("read-only")),
            wanted => wanted,
        };
        if let Some(wanted) = wanted
            && !done(handler, &which, &wanted).await?
        {
            return Ok(Err("generation-conflict"));
        }
        view(handler, &which, is_open).await
    })
    .await
}

/// False where the list the seller was shown is gone.
async fn done(handler: &Handler<'_>, of: &Of, wanted: &Wanted) -> Result<bool, Error> {
    let Of {
        account,
        connection,
    } = of;
    match wanted {
        Wanted::Read => {
            handler.rows(ASK, &[connection, account]).await?;
            Ok(true)
        }
        Wanted::Confirm {
            proof,
            listings,
            user,
        } => {
            let confirmed = handler
                .rows(CONFIRM, &[connection, account, proof, listings, user])
                .await?;
            Ok(confirmed.len() == 1)
        }
    }
}

/// `ListingLabelsView`
async fn view(handler: &Handler<'_>, of: &Of, is_open: bool) -> Done<Value> {
    let Of {
        account,
        connection,
    } = of;
    let run = handler.rows(RUN, &[connection, account]).await?;
    let run = run.first().map(node_row).transpose()?.unwrap_or_default();
    let (list, chosen) = (list(&run)?, run.get("chosen").and_then(Value::as_array));
    let most = i64::try_from(MOST).map_err(|_| Error::State)?;
    let rows = handler.rows(ROWS, &[connection, account, &most]).await?;
    let counts = handler.rows(COUNTS, &[connection, account]).await?;
    let of_run = |name: &str| run.get(name).cloned().unwrap_or_default();
    let all = |rows: &[_]| {
        let rows = rows.iter().map(|row| node_row(row).map(Value::Object));
        rows.collect::<Result<Vec<_>, _>>()
    };
    Ok(Ok(json!({
        "enabled": true,
        "needs": (!is_open).then_some("access"),
        "stage": of_run("stage"),
        "reason": of_run("reason"),
        "readAt": of_run("readAt"),
        "list": list,
        "chosen": chosen.map_or(0, Vec::len),
        "labels": all(&rows)?,
        "counts": all(&counts)?,
    })))
}

/// The list a seller confirms from, without what eBay calls its items. Null unless it is ready.
fn list(run: &Map<String, Value>) -> Result<Value, Error> {
    let is_ready = run.get("stage").is_some_and(|stage| stage == "ready");
    let mut list = match run.get("list") {
        Some(list) if is_ready && !list.is_null() => list.clone(),
        _ => return Ok(Value::Null),
    };
    let choices = list.get_mut("choices").and_then(Value::as_array_mut);
    for choice in choices.ok_or(Error::State)? {
        let choice = choice.as_object_mut().ok_or(Error::State)?;
        // The others stay in their order.
        choice.shift_remove("itemId");
    }
    Ok(list)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_seller_asks_for_a_list_or_confirms_some_of_it() {
        let (a, b) = ("a".repeat(64), "0".repeat(64));
        let good = json!({ "intent": "confirm", "proof": a, "listings": [b, a] });
        assert_eq!(
            wanted(&json!({ "intent": "read" }), "u"),
            Some(Wanted::Read)
        );
        assert_eq!(
            wanted(&good, "u"),
            Some(Wanted::Confirm {
                proof: a.clone(),
                listings: json!([b, a]),
                user: "u".into()
            })
        );
        let all: Vec<_> = (0..=MOST).map(|it| format!("{it:064x}")).collect();
        let most = |count| json!({ "intent": "confirm", "proof": a, "listings": all[..count] });
        assert!(wanted(&most(MOST), "u").is_some());
        for (member, value) in [
            ("intent", json!("read")),
            ("intent", Value::Null),
            ("proof", json!("A".repeat(64))),
            ("proof", json!("a".repeat(63))),
            ("listings", json!([])),
            ("listings", json!([a, a])),
            ("listings", json!([a, 1])),
            ("listings", json!(a)),
            ("listings", json!(all)),
            ("more", json!(1)),
        ] {
            let mut sent = good.clone();
            sent[member] = value;
            assert_eq!(wanted(&sent, "u"), None, "{sent}");
        }
        for sent in [json!({ "intent": "confirm" }), json!(["read"]), Value::Null] {
            assert_eq!(wanted(&sent, "u"), None, "{sent}");
        }
    }

    #[test]
    fn a_list_is_shown_only_while_it_can_be_confirmed() {
        let text = r#"{"proof":"p","choices":[{"key":"k","itemId":"1","label":"l","title":"t"}],"skipped":{}}"#;
        let run = |stage: &str, list: Value| {
            let run = json!({ "stage": stage, "list": list });
            run.as_object().cloned().unwrap()
        };
        let whole: Value = serde_json::from_str(text).unwrap();
        assert_eq!(
            list(&run("ready", whole.clone())).unwrap().to_string(),
            text.replace(r#""itemId":"1","#, "")
        );
        assert!(list(&run("confirmed", whole)).unwrap().is_null());
        assert!(list(&run("ready", Value::Null)).unwrap().is_null());
        assert!(list(&Map::new()).unwrap().is_null());
        assert!(list(&run("ready", json!({}))).is_err());
    }
}
