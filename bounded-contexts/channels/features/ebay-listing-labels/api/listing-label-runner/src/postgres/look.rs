//! Reads a seller's listings back to see which of the sent labels they show (`look`).
use super::{
    Halt, READ, on, read::settled, reading::listings, reserve, settle, standing, store::Look,
};
use crate::Reason;
use chase_sets_channels_ebay_listing_check_runner::postgres::{Pass, budget};
use chase_sets_projection_runner::postgres::{Error, Handler};

/// Takes the look that is due.
pub(super) async fn work(pass: &Pass<'_, '_>) -> Result<(), Error> {
    let environment = pass.ebay.environment().as_str();
    let due = on(pass, async |handler: &mut Handler<'_>| {
        Ok(Look::take(handler, environment).await?)
    });
    let Some(due) = due.await.map_err(Halt::error)? else {
        return Ok(());
    };
    let came = match look(pass, &due).await {
        Ok(()) => Ok(true),
        Err(Halt::Failed(error)) => Err(error),
        Err(_) => Ok(false),
    };
    pass.note(format!("label look {}", due.connection), came);
    Ok(())
}

/// Only a full read counts as a look.
async fn look(pass: &Pass<'_, '_>, due: &Look) -> Result<(), Halt> {
    let began = on(pass, async |handler: &mut Handler<'_>| {
        let state = standing(pass, handler, (&due.account, &due.connection)).await?;
        if !state.census {
            return Err(Reason::Access.into());
        }
        let reservation = reserve(handler, &state.scope.binding_id).await?;
        Ok((state.token, reservation))
    });
    let (halt, reservation) = match began.await {
        Ok((token, reservation)) => {
            let read = listings(pass, &token, &reservation, pass.at(READ)).await;
            let counted = match read {
                Ok(listings) => {
                    on(pass, async |handler: &mut Handler<'_>| {
                        due.count(handler).await?;
                        settled(handler, &due.connection, &listings).await?;
                        budget::settle(handler, &reservation).await?;
                        Ok(())
                    })
                    .await
                }
                Err(halt) => Err(halt),
            };
            let Err(halt) = counted else {
                return Ok(());
            };
            (halt, Some(reservation))
        }
        Err(halt) => (halt, None),
    };
    // After one that did not work, the connection's other labels share the next one.
    let known = matches!(halt, Halt::For(_));
    let given = settle(pass, async |handler: &mut Handler<'_>| {
        if let Some(reservation) = &reservation {
            budget::settle(handler, reservation).await?;
        }
        if known {
            due.delay(handler).await?;
        }
        Ok(())
    });
    match (halt, given.await) {
        (Halt::For(_), Err(halt)) | (halt, _) => Err(halt),
    }
}
