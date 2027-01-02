//! One provider refreshed because an operator asked for it (`runProviderRefreshNow`).
use super::{Context, Count, Pass, Place, Settings, Stop, carry_out, end, questions, reconcile};
use crate::profile::Asking;
use chase_sets_projection_runner::postgres::{Error, Handler, append::now};

/// Takes a provider's turn whatever its state, so that the schedule does not ask it again
/// while it runs or moments later. Its interval is the one `reconcile` stored just before.
pub(super) const TAKE: &str = "UPDATE catalog_provider_refresh_schedule
     SET next_run_at = $2::text::timestamptz + make_interval(secs => interval_ms / 1000.0),
         last_run_started_at = $2::text::timestamptz,
         updated_at = now()
     WHERE provider_key = $1";

/// Who wants which provider refreshed.
pub struct Order<'a> {
    /// In small letters.
    pub provider: &'a str,
    /// What the run records of who asked.
    pub by: &'a str,
    pub context: Context,
}

/// `ProviderScopeRefreshProviderResult`, without the provider.
pub struct Ran {
    pub status: &'static str,
    pub count: Count,
    pub says: Option<String>,
}

/// An error means that the turn was not taken.
pub async fn run_now(
    place: &mut impl Place,
    settings: &Settings,
    order: Order<'_>,
) -> Result<Ran, Error> {
    let Order {
        provider,
        by,
        context,
    } = order;
    let (pass, asking) = place
        .on(async |handler: &mut Handler<'_>| {
            reconcile(handler).await?;
            let pass = Pass {
                scan: handler.mint("job").await?,
                began: now()?,
                by: by.into(),
                context: Some(context),
            };
            let take = handler.prepare(TAKE).await?;
            handler.execute(&take, &[&provider, &pass.began]).await?;
            let asking = questions(handler, settings, provider).await?;
            Ok((pass, asking))
        })
        .await?;
    let mut count = Count::default();
    let (status, kept) = if asking.as_ref().is_ok_and(Asking::is_empty) {
        ("skipped-no-targets", Ok(()))
    } else {
        let kept = carry_out(place, settings, &pass, asking, &mut count).await;
        (if kept.is_ok() { "succeeded" } else { "failed" }, kept)
    };
    let says = kept.as_ref().err().and_then(Stop::says);
    let cut_short = matches!(kept, Err(Stop::OutOfTime));
    let came = Some((status, count.options, says.as_deref()));
    Ok(match end(place, &pass, provider, (came, cut_short)).await {
        Ok(()) => Ran {
            status,
            count,
            says,
        },
        Err(_) => Ran {
            status: "failed",
            count,
            says: Some(
                "The refresh could not be recorded: Catalog's database was not available.".into(),
            ),
        },
    })
}
