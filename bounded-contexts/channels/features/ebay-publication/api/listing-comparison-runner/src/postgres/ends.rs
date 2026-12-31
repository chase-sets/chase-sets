//! What a listing check records when a managed listing is gone, without waiting for the
//! seller to start one (`recordEnds`).
use super::{
    Gone,
    store::{self, AGAIN},
};
use chase_sets_channels_ebay_listing_check_runner::{
    matching::{Assignment, Scan},
    postgres::{
        Pass, Stop, sales,
        state::{self, State},
    },
    sha256,
};
use chase_sets_projection_runner::{
    js,
    postgres::{Audit, Error, Handler, append::Context},
};

/// Whether they are recorded. While that is not possible the listings are looked at again
/// soon.
pub(super) async fn record(
    pass: &Pass<'_, '_>,
    account: &str,
    connection: &str,
    gone: &[Gone],
) -> Result<bool, Error> {
    let ending = pass.on(async |handler: &mut Handler<'_>| {
        let state = state::read(pass, handler, account, connection).await?;
        end(handler, account, state, gone).await
    });
    match ending.await {
        Ok(true) => Ok(true),
        Err(Stop::Failed(error)) => Err(error),
        Ok(false) | Err(Stop::Refused(_)) => {
            super::on(pass, async |handler| {
                store::look_again(handler, gone.iter().map(|gone| &gone.look.key), AGAIN).await
            })
            .await?;
            Ok(false)
        }
    }
}

async fn end(
    handler: &mut Handler<'_>,
    account: &str,
    state: State,
    gone: &[Gone],
) -> Result<bool, Stop> {
    let Some(head) = state.head else {
        return Ok(false);
    };
    // A check that runs now finds out itself, and would be thrown away by a scan written
    // under it.
    if store::checking(handler, &state.scope.binding_id).await? {
        return Ok(false);
    }
    let (scan, context) = (&head.scan, context(account));
    let mut ended: Vec<&Gone> = Vec::new();
    for one in gone {
        let look = &one.look;
        let assigned = scan.assigned.iter().find(|Assignment { link, managed }| {
            *managed
                && link.connection_id == look.key.connection
                && link.external_listing_id == look.key.external
                && link.external_offer_id == look.offer
                && link.variation == look.key.variation
        });
        let Some(Assignment { link, .. }) = assigned else {
            continue;
        };
        state::record(handler, &context, link, true).await?;
        sales::end(handler, link).await?;
        let key = [
            &link.connection_id,
            &link.external_listing_id,
            &link.variation,
        ];
        store::forget(handler, key).await?;
        ended.push(one);
    }
    if ended.is_empty() {
        return Ok(true);
    }
    let scan = without(scan, &ended)?;
    state::commit(handler, &context, &state.stream, head.version, &scan).await?;
    Ok(true)
}

/// The same check without these listings.
pub(crate) fn without(scan: &Scan, ended: &[&Gone]) -> Result<Scan, Error> {
    let mut offers: Vec<&str> = Vec::new();
    for one in ended {
        if !offers.contains(&one.look.offer.as_str()) {
            offers.push(&one.look.offer);
        }
    }
    // The card is still up under another number, so nothing new is listed for it before the
    // next check.
    let relisted = ended.iter().filter(|one| one.relisted);
    let mut held = scan.held_items.clone();
    held.extend(relisted.map(|one| one.look.item.clone()));
    js::sort(&mut held);
    held.dedup();
    // What the seller last reviewed no longer describes eBay, so an answer to it is refused.
    let proof = serde_json::to_string(&(&scan.proof, &offers)).map_err(|_| Error::State)?;
    let kept = scan.assigned.iter();
    let kept = kept.filter(|known| !offers.contains(&known.link.external_offer_id.as_str()));
    Ok(Scan {
        assigned: kept.cloned().collect(),
        held_items: held,
        proof: sha256(&proof),
        ..scan.clone()
    })
}

/// `accountScopedWorkerContext`.
fn context(account: &str) -> Context {
    Context {
        audit: Audit {
            tenant_id: "tnt_channels_worker".into(),
            performed_by_user_id: "usr_channels_worker".into(),
            for_account_id: account.into(),
        },
        trace_id: None,
        span_id: None,
        parent_span_id: None,
        trace_state: None,
    }
}
