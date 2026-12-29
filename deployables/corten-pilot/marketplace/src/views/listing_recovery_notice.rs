//! What came of a seller's Listing change (marketplace's `ListingRecoveryNotice`), on the list of
//! listings and a listing's page: its phase, each target's outcome by its title for a change to
//! many, that the same form may be
//! entered again while nothing is recorded, Retry for a bulk change's listings whose outcome is
//! unknown, with what it sends, and Make another change (the page without the change) or, when nothing is
//! confirmed, Check the recorded result again.
use corten::prelude::*;
use platform::ui::{
    alert::{Alert, AlertEmphasis, AlertVariant},
    button::{Button, ButtonSize, ButtonVariant},
};

use crate::{
    api::{ListingRecovery, RecoveryPhase, TargetOutcome},
    text::{ListingRecoveryMsg, listing_recovery_msg},
};

/// `pausing` is a change that pauses listings. The outcome carries no reason, so one that wasn't
/// paused is said with the rule it most often breaks, not as the cause.
fn outcome(t: ListingRecoveryMsg, outcome: TargetOutcome, pausing: bool) -> &'static str {
    match outcome {
        TargetOutcome::Succeeded => t.outcome_succeeded(),
        TargetOutcome::Conflict => t.outcome_conflict(),
        TargetOutcome::Error if pausing => t.outcome_pause_refused(),
        TargetOutcome::Error => t.outcome_error(),
        TargetOutcome::Unknown => t.outcome_unknown(),
        TargetOutcome::Ambiguous => t.outcome_ambiguous(),
    }
}

/// `here` is the page with the change, which Retry posts to and Check again reads; `clear` is the
/// page without it, or none when the page's own forms already take the next change. `names` are the
/// titles of the listings the page shows, by their ids: another page's is said to be one.
#[component(css)]
pub fn ListingRecoveryNotice<'a>(
    t: ListingRecoveryMsg,
    recovery: &'a ListingRecovery,
    names: &'a [(&'a str, &'a str)],
    here: &'a str,
    clear: Option<&'a str>,
) -> impl Render {
    let succeeded = recovery.items.iter().filter(|item| item.outcome == TargetOutcome::Succeeded).count();
    let title = match recovery.phase {
        RecoveryPhase::Confirming => t.confirming().to_owned(),
        RecoveryPhase::Succeeded => t.succeeded().to_owned(),
        RecoveryPhase::Partial => t.partial(listing_recovery_msg::Partial { succeeded, total: recovery.items.len() }).to_string(),
        RecoveryPhase::Conflict => t.conflict().to_owned(),
        RecoveryPhase::FailedSafe => t.failed_safe().to_owned(),
        RecoveryPhase::Ambiguous => t.ambiguous().to_owned(),
    };
    let variant = match recovery.phase {
        RecoveryPhase::Ambiguous | RecoveryPhase::Conflict | RecoveryPhase::FailedSafe => AlertVariant::Warning,
        RecoveryPhase::Succeeded => AlertVariant::Success,
        RecoveryPhase::Confirming | RecoveryPhase::Partial => AlertVariant::Info,
    };
    // One listing's change is said by the title; a list of one would only repeat it.
    let many = recovery.items.len() > 1 || recovery.identity.as_ref().is_some_and(|identity| identity.bulk);
    let pausing = recovery.identity.as_ref().is_some_and(|identity| identity.mutation_kind == "listing.pause");
    let name = |id: &str| names.iter().find(|(listing, _)| *listing == id).map_or(t.elsewhere(), |(_, title)| *title);
    let reenter = recovery.reentry.is_some() && !recovery.identity.as_ref().is_some_and(|identity| identity.bulk);
    let next = if recovery.phase == RecoveryPhase::Ambiguous {
        Some((here, t.check_again()))
    } else {
        clear.map(|clear| (clear, t.start_another()))
    };
    let retry = !recovery.retry_target_ids.is_empty();
    let secondary = Button { variant: ButtonVariant::Outline, size: ButtonSize::Md };
    html! {
        <div class={Notice}>
            <Alert variant={variant} emphasis={AlertEmphasis::Soft}>
                <strong>{&title}</strong>
                if many && !recovery.items.is_empty() {
                    <ul>
                        for item in &recovery.items {
                            <li>
                                {t.target(listing_recovery_msg::Target {
                                    target: name(&item.target_id),
                                    outcome: outcome(t, item.outcome, pausing),
                                })}
                            </li>
                        }
                    </ul>
                }
                if reenter {
                    <p>{t.reenter()}</p>
                }
                if retry {
                    <p>{t.retry_note()}</p>
                }
            </Alert>
            if retry || next.is_some() {
                <div class={Actions}>
                    if retry {
                        <form method="post" action={here}>
                            <button
                                class={Button { variant: ButtonVariant::Primary, size: ButtonSize::Md }}
                                type="submit"
                                name="intent"
                                value="retry-listing-batch"
                            >
                                {t.retry_unknown()}
                            </button>
                        </form>
                    }
                    if let Some((href, label)) = next {
                        <a class={secondary} href={href}>{label}</a>
                    }
                </div>
            }
        </div>
    }
}
