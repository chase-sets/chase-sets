//! `POST /payment-methods/reconcile`: asks Stripe how the account's saved methods stand now and stores that.
//! `reconcileSavedCheckoutInstruments` of `runtime.ts`, with `lookUpSavedPaymentMethods`.
//!
//! Stripe is asked without the account's lock. So each method is read again under it: one that was removed meanwhile stays
//! removed. What Stripe did answer is stored even when it did not answer for every method, and then the request fails.

use crate::{
    changes::Changer,
    keeping::{self, Kept},
    methods::{self, View},
};
use chase_sets_api_mounts::{Answer, Call, Failed};
use chase_sets_event_store::{Param, Pool, Row, Type, column, now, room::changes_only_databases};
use chase_sets_projection_runner::js;
use chase_sets_stripe::{Stripe, methods::Method};
use futures_util::future::join_all;
use serde_json::{Value, json};

const CURRENT: &str = "\
SELECT readiness, agent_grant_id, provider_customer_reference, provider_fingerprint, confirmation_experience,
  consent_id, consent_text, is_default
FROM payments_saved_checkout_instruments
WHERE account_id = $1
  AND instrument_id = $2";

/// How many methods Stripe is asked for at once.
const AT_ONCE: usize = 8;

pub async fn refresh(db: &Pool, stripe: &Stripe, call: Call) -> Result<Answer, Failed> {
    changes_only_databases();
    let changer = Changer::of(db, &call)?;
    let account = changer.account();
    let rows = methods::saved(&mut db.session().await?, account).await?;
    let known = rows.iter().filter_map(|row| {
        let reference = row["provider_reference"].as_str()?;
        let is_there = !reference.is_empty() && row["readiness"] != "removed";
        is_there.then_some((row["instrument_id"].as_str()?, js::trim(reference)))
    });
    let known: Vec<(&str, &str)> = known.collect();
    let mut answers = Vec::with_capacity(known.len());
    for some in known.chunks(AT_ONCE) {
        let asked = some.iter().map(|(_, reference)| look_up(stripe, reference));
        answers.extend(join_all(asked).await);
    }
    let (mut updated, mut removed, mut failure) = (0, 0, None);
    let mut session = db.session().await?;
    for ((id, _), answer) in known.iter().zip(answers) {
        let method = match answer {
            Ok(method) => method,
            Err(error) => {
                failure = failure.or(Some(error));
                continue;
            }
        };
        session.begin().await?;
        keeping::lock_account(&mut session, account).await?;
        let of: [Param<'_>; 2] = [(&account, Type::TEXT), (id, Type::TEXT)];
        let current = session.query(CURRENT, &of).await?;
        if let Some(current) = current.first()
            && column::<&str>(current, 0)? != "removed"
        {
            updated += 1;
            match method.filter(|method| method.is_attached) {
                Some(method) => {
                    let at = now();
                    let kept = renewed([account, id, &at], current, &method)?;
                    keeping::keep(&mut session, &kept).await?;
                }
                None => {
                    removed += 1;
                    keeping::remove(&mut session, account, id, &now()).await?;
                }
            }
        }
        session.commit().await?;
    }
    if updated > 0 {
        changer.publish(&mut session).await?;
    }
    if let Some(error) = failure {
        return Err(Failed(format!(
            "the provider did not answer for every method: {error:?}"
        )));
    }
    let shown = methods::saved(&mut session, account).await?.into_iter();
    let shown: Vec<_> = shown
        .filter_map(|row| View::Management.shown(row))
        .collect();
    Ok(Answer::ok(json!({
        "checked": rows.len(),
        "updated": updated,
        "removed": removed,
        "items": Value::from(shown),
    })))
}

/// None if there is no method to be had any more.
async fn look_up(
    stripe: &Stripe,
    reference: &str,
) -> Result<Option<Method>, chase_sets_stripe::Error> {
    match reference {
        "" => Ok(None),
        reference => stripe.method(reference).await,
    }
}

/// The method as Stripe has it now, with what only this row says of it.
fn renewed<'a>(
    [account, id, at]: [&'a str; 3],
    current: &'a Row,
    method: &'a Method,
) -> Result<Kept<'a>, Failed> {
    let customer: Option<&str> = column(current, 2)?;
    let fingerprint: Option<&str> = column(current, 3)?;
    Ok(Kept {
        id,
        account,
        grant: column(current, 1)?,
        method,
        customer: method.customer.as_deref().or(customer),
        fingerprint: method.fingerprint.as_deref().or(fingerprint),
        confirmation: column(current, 4)?,
        consent: column(current, 5)?,
        consent_text: column(current, 6)?,
        is_default: column(current, 7)?,
        removed_at: None,
        at,
    })
}
