//! Which listings at eBay are which here, as a seller's last check found them (`listingMatches` of
//! `listing-matches.ts`). The checks themselves are the worker's.

use crate::{By, Done, Of, Sellers, Stop, chosen, closed, token, within};
use chase_sets_channels_ebay_listing_check_runner::{
    Refusal,
    postgres::{
        self as checks,
        asking::{self, Deferred, Intent, Shown, Wish},
        state::{Head, Standing, head, scans},
    },
};
use chase_sets_projection_runner::postgres::{Error, Handler};
use serde_json::{Map, Value, json};
use std::{collections::HashSet, sync::Arc};

/// `maximumAdoptions`
const MOVED: usize = 50;
const REVIEWED: usize = 1000;

/// What a seller asks for, as it is stored.
#[derive(Debug, PartialEq)]
struct Wanted {
    intent: Intent,
    /// The list they were shown.
    proof: Option<String>,
    action: Value,
}

/// `parseMatchCommand`
fn wanted(sent: &Value) -> Result<Wanted, &'static str> {
    let invalid = Refusal::InvalidSelection.as_str();
    let intent = match sent["intent"].as_str() {
        Some("scan") => Intent::Scan,
        Some("review") => Intent::Review,
        Some("manage") => Intent::Manage,
        Some("adopt") => Intent::Adopt,
        _ => return Err(invalid),
    };
    if intent == Intent::Scan {
        closed(sent, ["intent"]).ok_or(invalid)?;
        let action = json!({ "intent": "scan" });
        return Ok(Wanted {
            intent,
            proof: None,
            action,
        });
    }
    let word = match intent {
        Intent::Adopt => "confirm",
        _ => "confirmUnknown",
    };
    let (proof, choices, said) = match sent.get(word) {
        Some(_) => {
            let [_, proof, choices, said] =
                closed(sent, ["intent", "proof", "choices", word]).ok_or(invalid)?;
            (proof, choices, Some(said.as_bool().ok_or(invalid)?))
        }
        None => {
            let [_, proof, choices] =
                closed(sent, ["intent", "proof", "choices"]).ok_or(invalid)?;
            (proof, choices, None)
        }
    };
    let proof = token(proof).ok_or(invalid)?;
    let keys = choices.as_array().ok_or(invalid)?;
    let once: Option<HashSet<_>> = keys.iter().map(token).collect();
    let is_whole = once.is_some_and(|once| once.len() == keys.len());
    let fits = match (intent, said) {
        (Intent::Adopt, Some(_)) => (1..=MOVED).contains(&keys.len()),
        (Intent::Review, _) => keys.len() <= REVIEWED,
        (Intent::Manage, None) => keys.is_empty(),
        _ => false,
    };
    if !(is_whole && fits) {
        return Err(invalid);
    }
    // A move is one-way at eBay, so the seller says so each time.
    if intent == Intent::Adopt && said == Some(false) {
        return Err("move-unconfirmed");
    }
    let mut action = json!({ "intent": intent.as_str(), "proof": proof, "choices": choices });
    action[word] = said.unwrap_or_default().into();
    Ok(Wanted {
        intent,
        proof: Some(proof),
        action,
    })
}

/// `GET /connections/{id}/listing-matches`
pub async fn shown(of: &Sellers, which: Of) -> Result<Value, Stop> {
    matches(of, which, None).await
}

/// `POST /connections/{id}/listing-matches`
pub async fn changed(of: &Sellers, which: Of, by: &By<'_>, sent: &Value) -> Result<Value, Stop> {
    let wanted = wanted(sent).map_err(Stop::Refused)?;
    let context = by.context(&which.account);
    matches(of, which, Some((wanted, context))).await
}

async fn matches(of: &Sellers, which: Of, asked: Option<(Wanted, Value)>) -> Result<Value, Stop> {
    let custody = Arc::clone(&of.custody);
    within(&of.channels, async move |handler| {
        let (credential, standing) = match chosen(handler, &custody, &which).await? {
            Ok(chosen) => chosen,
            Err(why) => return Ok(Err(why)),
        };
        let stream = scans(&standing.scope.binding_id);
        let last = head(handler, &stream, &which.account).await?;
        let proof = asked.as_ref().and_then(|(wanted, _)| wanted.proof.as_ref());
        if proof.is_some() && !standing.scope.writable {
            return Ok(Err("read-only"));
        }
        if proof.is_some() && proof != last.as_ref().map(|last| &last.scan.proof) {
            return Ok(Err(Refusal::GenerationConflict.as_str()));
        }
        let fence = standing.fence(&credential, last.as_ref().map(|last| last.version))?;
        let here = asking::Of {
            account: &which.account,
            connection: &which.connection,
            binding: &standing.scope.binding_id,
            fence: &fence,
        };
        let wish = asked.map(|(wanted, context)| Wish {
            intent: wanted.intent,
            action: wanted.action,
            context,
            has_census: standing.census,
            may_wait: false,
        });
        view(handler, &here, &standing, last.as_ref(), wish.as_ref()).await
    })
    .await
}

async fn view(
    handler: &Handler<'_>,
    of: &asking::Of<'_>,
    standing: &Standing,
    last: Option<&Head>,
    wish: Option<&Wish>,
) -> Done<Value> {
    let mut told = match asking::check(handler, of, wish).await {
        Ok(told) => told,
        Err(stop) => return refusal(stop),
    };
    // Nothing begins, and the last results stay with the reason beside them.
    let mut deferred = None;
    if let Shown::Deferred(why) = told {
        deferred = Some(why);
        told = match asking::check(handler, of, None).await {
            Ok(told) => told,
            Err(stop) => return refusal(stop),
        };
    }
    let mut screen = match told {
        Shown::Check(screen) => offered(handler, of.binding, standing, screen).await?,
        _ => summary(standing, last),
    };
    if let Some(Deferred {
        limit,
        at,
        can_manage,
    }) = deferred
    {
        screen.insert("deferred".into(), limit.as_str().into());
        if let Some(at) = at {
            screen.insert("deferredAt".into(), at.into());
        }
        screen.insert("managementAvailable".into(), can_manage.into());
    }
    Ok(Ok(Value::Object(screen)))
}

fn refusal<T>(stop: checks::Stop) -> Done<T> {
    match stop {
        checks::Stop::Refused(why) => Ok(Err(why.as_str())),
        checks::Stop::Failed(error) => Err(error),
    }
}

/// A move is offered only while one would be taken, and with when that is.
async fn offered(
    handler: &Handler<'_>,
    binding: &str,
    standing: &Standing,
    mut screen: Map<String, Value>,
) -> Result<Map<String, Value>, Error> {
    let can_move = |legacy: &Value| legacy["adoptable"].as_f64().is_some_and(|many| many > 0.0);
    if standing.census && screen.get("legacy").is_some_and(can_move) {
        let refused = asking::refused(handler, binding, Intent::Adopt).await?;
        let refused = refused.map(|why| match why.at {
            Some(at) => json!({ "reason": why.limit.as_str(), "at": at }),
            None => json!({ "reason": why.limit.as_str() }),
        });
        screen.insert("moveRefused".into(), refused.unwrap_or_default());
    }
    Ok(screen)
}

/// What is known without a check that still counts.
fn summary(standing: &Standing, last: Option<&Head>) -> Map<String, Value> {
    let scope = &standing.scope;
    let scan = last.map(|last| &last.scan).filter(|scan| {
        scan.connection_id == scope.connection_id && scan.setup_generation == scope.setup_generation
    });
    let is_held = scan.is_none_or(|scan| {
        scan.unidentified
            || !scan.held_items.is_empty()
            || !scan.held_products.is_empty()
            || scan.legacy.as_deref() != Some("complete")
            || scan.assigned.iter().any(|link| !link.managed)
    });
    let told = [
        ("summary", true.into()),
        ("linked", scan.map_or(0, |scan| scan.assigned.len()).into()),
        ("needsAccess", (!scope.writable).into()),
        ("held", is_held.into()),
    ];
    told.map(|(name, value)| (name.to_owned(), value))
        .into_iter()
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_seller_asks_for_a_check_or_answers_one() {
        let (a, b) = ("a".repeat(64), "0".repeat(64));
        let scan = wanted(&json!({ "intent": "scan" })).unwrap();
        assert_eq!((scan.intent, scan.proof), (Intent::Scan, None));
        assert_eq!(scan.action, json!({ "intent": "scan" }));
        let says = |intent: &str, choices: Value| json!({ "intent": intent, "proof": a, "choices": choices });
        let with = |mut sent: Value, name: &str, value: Value| {
            sent[name] = value;
            sent
        };
        let action = |sent: &Value| wanted(sent).map(|wanted| wanted.action);
        let manage = says("manage", json!([]));
        assert_eq!(
            action(&manage),
            Ok(with(manage.clone(), "confirmUnknown", false.into()))
        );
        let review = says("review", json!([b, a]));
        assert_eq!(
            action(&review),
            Ok(with(review.clone(), "confirmUnknown", false.into()))
        );
        let sure = with(review.clone(), "confirmUnknown", true.into());
        assert_eq!(action(&sure), Ok(sure.clone()));
        let adopt = with(says("adopt", json!([b])), "confirm", true.into());
        assert_eq!(action(&adopt), Ok(adopt.clone()));
        assert_eq!(wanted(&adopt).unwrap().proof, Some(a.clone()));
        let keys = |count: usize| {
            json!(
                (0..count)
                    .map(|it| format!("{it:064x}"))
                    .collect::<Vec<_>>()
            )
        };
        assert!(action(&says("review", keys(REVIEWED))).is_ok());
        assert!(action(&with(says("adopt", keys(MOVED)), "confirm", true.into())).is_ok());
        for sent in [
            json!(null),
            json!([]),
            json!("scan"),
            json!({}),
            json!({ "intent": "scan", "proof": a }),
            json!({ "intent": "other", "proof": a, "choices": [] }),
            says("adopt", json!([b])),
            with(says("adopt", json!([])), "confirm", true.into()),
            with(says("adopt", keys(MOVED + 1)), "confirm", true.into()),
            with(says("adopt", json!([b])), "confirm", json!(1)),
            with(says("adopt", json!([b])), "confirmUnknown", true.into()),
            says("manage", json!([b])),
            with(manage.clone(), "confirmUnknown", false.into()),
            says("review", keys(REVIEWED + 1)),
            says("review", json!([b, b])),
            says("review", json!(["A".repeat(64)])),
            says("review", json!(a)),
            with(review.clone(), "confirmUnknown", Value::Null),
            with(review.clone(), "proof", b[1..].into()),
            with(sure.clone(), "more", true.into()),
        ] {
            assert_eq!(wanted(&sent), Err("invalid-selection"), "{sent}");
        }
        let unsure = with(says("adopt", json!([b])), "confirm", false.into());
        assert_eq!(wanted(&unsure), Err("move-unconfirmed"));
    }
}
