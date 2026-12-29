//! An order's review form: the rating, the words, and for a buyer what went wrong with the order. It is
//! paused while support looks at the order and closed once the time to review it has passed.
//!
//! The rating is five radio buttons drawn as stars, filled up to the one chosen by CSS `:has`, and none
//! is chosen until the person chooses. Resolve this order first? is drawn by the server after a submit
//! that needs it, its heading focused; Continue with feedback only needs its acknowledgement
//! (`required`) and Go back does not (`formnovalidate`). The page's one script (`draft`) keeps the form
//! in the tab's session storage when Report a problem is followed and fills it again the next time
//! the form opens, and counts marketplace's resolution funnel events; without it the page works the same.
use corten::{form::HintId, prelude::*};
use platform::{
    buttons::{ghost, outline, primary},
    heading::PartTitle,
    section::Section,
    ui::{
        alert::{Alert, AlertEmphasis, AlertVariant},
        checkbox::Checkbox,
        empty_state::EmptyState,
        field::Field,
        stack::{Cluster, Gap, Stack},
        textarea::Textarea,
    },
};

use super::{
    Fold,
    account_frame::AccountHeader,
    order_page::display_reference,
    review_card::{Guidance, NotPosted, unsettled},
};
use crate::{
    order_review::{OrderReviewScreen, PROBLEMS, ReviewInput},
    text::{Pilot, ReviewsMsg},
};

corten::script::script!(pub mod draft = "order_review_draft.js");

/// The words' field, which a refusal links to (marketplace's `review-feedback`).
#[derive(Id)]
pub struct ReviewFeedbackId;
/// The stars, which a review sent without one links to.
#[derive(Id)]
struct ReviewRatingId;
/// Resolve this order first?'s heading, focused when it opens.
#[derive(Id)]
pub struct ResolveTitleId;

/// A problem's words (`PROBLEM_CATEGORY_LABEL_KEYS`).
fn problem(t: ReviewsMsg, key: &str) -> &'static str {
    match key {
        "not-received" => t.write_problem_category_not_received(),
        "damaged" => t.write_problem_category_damaged(),
        "not-as-described" => t.write_problem_category_not_as_described(),
        "missing-items" => t.write_problem_category_missing_items(),
        "authenticity" => t.write_problem_category_authenticity(),
        _ => t.write_problem_category_other(),
    }
}

/// The page.
#[component(css)]
pub fn OrderReviewPage<'a>(t: ReviewsMsg, p: Pilot, screen: &'a OrderReviewScreen) -> impl Render {
    let o = &screen.opportunity;
    let role = if o.author_role == "buyer" { "seller" } else { "buyer" };
    let unnamed = if o.author_role == "buyer" { p.reviews_the_seller() } else { p.reviews_the_buyer() };
    let counterparty = o.subject_display_name.as_deref().map(str::trim).filter(|n| !n.is_empty()).unwrap_or(unnamed);
    let title = t.write_review_counterparty_title(counterparty).to_string();
    let order = display_reference(&o.order_id);
    let description = t
        .write_feedback_description(crate::text::reviews_msg::WriteFeedbackDescription {
            counterparty_role: role,
            order_id: &order,
        })
        .to_string();
    html! {
        <AccountHeader
            p={p}
            title={&title}
            description={&description}
            back={Some((screen.back.clone(), p.reviews_back_to_order()))}
        />
        <div class={Reading}>
            if o.submission_state == "held" {
                <EmptyState title={t.write_feedback_on_hold_title()}>
                    <p>{t.write_feedback_on_hold_description()}</p>
                    <p>
                        <a class={primary()} href={&screen.support()} on:click={draft::existingCase(screen.buyer())}>
                            {t.write_resolution_track_action()}
                        </a>
                    </p>
                </EmptyState>
            } else if o.window_expired {
                <EmptyState title={t.write_review_window_closed_title()}>
                    <p>{t.write_review_window_closed_description()}</p>
                </EmptyState>
            } else {
                <Section title={t.write_your_review()}>
                    <ReviewForm t={t} p={p} screen={screen} />
                </Section>
            }
        </div>
    }
}

/// Your review's form, with its attempt. Submit is off while a review's result is not known.
#[component(css = OrderReviewPage)]
fn ReviewForm<'a>(t: ReviewsMsg, p: Pilot, screen: &'a OrderReviewScreen) -> impl Render {
    let f = ReviewInput::FIELDS;
    let refused = screen.refused.as_ref();
    let locked = screen.locked();
    let unrated = refused.is_some_and(|r| r.rating);
    html! {
        <form
            class={Stack { gap: Gap::Lg }}
            method="post"
            action={&screen.action}
            on:connect={draft::resume(target, &screen.opportunity.order_id)}
            on:submit={draft::submitted(event)}
        >
            if let Some(refused) = refused {
                if let Some(locked) = locked {
                    <NotPosted title={unsettled(p, locked).0} text={unsettled(p, locked).1}>{()}</NotPosted>
                } else {
                    <NotPosted title={p.reviews_not_posted()} text={&refused.message}>
                        if refused.field {
                            <p><a href={ReviewFeedbackId.fragment()}>{t.write_feedback()}</a></p>
                        }
                        if refused.rating {
                            <p><a href={ReviewRatingId.fragment()}>{t.write_rating()}</a></p>
                        }
                    </NotPosted>
                }
            }
            {SubmitKey::field(f.attempt)}
            <fieldset id={ReviewRatingId} class={Stars} tabindex="-1">
                <legend class={Legend}>{t.write_rating()}</legend>
                for n in 1..=5_i64 {
                    <label class={Star}>
                        <input
                            type="radio"
                            name={f.rating}
                            value={n.to_string()}
                            checked={screen.rating == n}
                            required
                            aria-label={&p.reviews_rating_star(n).to_string()}
                            aria-invalid={unrated.then_some("true")}
                        >
                    </label>
                }
            </fieldset>
            <Field id={ReviewFeedbackId} label={p.reviews_feedback()} hint={t.write_tell_the_account_what_went_well()} error="">
                <textarea
                    id={ReviewFeedbackId}
                    class={Textarea {}}
                    name={f.feedback}
                    rows="5"
                    aria-invalid={refused.is_some_and(|r| r.field).then_some("true")}
                    aria-describedby={HintId(&ReviewFeedbackId)}
                >
                    {&screen.feedback}
                </textarea>
            </Field>
            if screen.buyer() {
                <Fold title={t.write_problem_indicators_label()} note={None} open={!screen.problems.is_empty()}>
                    <fieldset class={Problems}>
                        <legend class={Hint}>{t.write_problem_indicators_description()}</legend>
                        for (key, _) in PROBLEMS {
                            <Checkbox label={problem(t, key)}>
                                <input
                                    type="checkbox"
                                    name={f.problem_categories}
                                    value={key}
                                    checked={screen.problems.iter().any(|p| p == key)}
                                >
                            </Checkbox>
                        }
                    </fieldset>
                </Fold>
            }
            <Guidance t={t} />
            if screen.resolve_first {
                <Resolve t={t} p={p} screen={screen} />
            } else {
                <div class={Cluster { gap: Gap::Sm }}>
                    <button class={primary()} type="submit" disabled={locked.is_some()}>{t.write_submit_account_review()}</button>
                    <button class={outline()} type="submit" name={f.intent} value="resolve" formnovalidate>
                        {p.reviews_help()}
                    </button>
                </div>
            }
        </form>
    }
}

/// Resolve this order first?: Report a problem (or why one cannot be opened), for a buyer the review
/// alone with its acknowledgement, and Go back.
#[component(css = OrderReviewPage)]
fn Resolve<'a>(t: ReviewsMsg, p: Pilot, screen: &'a OrderReviewScreen) -> impl Render {
    let f = ReviewInput::FIELDS;
    let buyer = screen.buyer();
    html! {
        <div
            class={(Stack { gap: Gap::Md }, Resolve)}
            role="group"
            aria-labelledby={ResolveTitleId}
            on:connect={draft::shown(target, buyer, screen.intake_available)}
        >
            <h3 id={ResolveTitleId} class={PartTitle {}} tabindex="-1" autofocus>{t.write_resolution_title()}</h3>
            if screen.intake_available {
                <p>{if buyer { p.reviews_resolve_about() } else { t.write_resolution_general_description() }}</p>
                <div class={Cluster { gap: Gap::Sm }}>
                    <a
                        class={primary()}
                        href={&screen.resolve()}
                        on:click={draft::resolveFirst(target, &screen.opportunity.order_id)}
                    >
                        {t.write_resolution_primary_action()}
                    </a>
                </div>
            } else {
                <Alert variant={AlertVariant::Warning} emphasis={AlertEmphasis::Soft}>
                    <strong>{t.write_resolution_unavailable_title()}</strong>
                    <p>{t.write_resolution_unavailable_description()}</p>
                </Alert>
            }
            if buyer {
                <Checkbox label={t.write_resolution_secondary_acknowledge()}>
                    <input type="checkbox" name={f.feedback_only_acknowledged} value="true" required>
                </Checkbox>
                <div class={Cluster { gap: Gap::Sm }}>
                    <button
                        class={outline()}
                        type="submit"
                        name={f.intent}
                        value="feedback-only"
                        disabled={screen.locked().is_some()}
                    >
                        {t.write_resolution_secondary_action()}
                    </button>
                </div>
            }
            <p class={Hint}>{t.write_resolution_privacy_note()}</p>
            <div class={Cluster { gap: Gap::Sm }}>
                <button class={ghost()} type="submit" name={f.intent} value="edit" formnovalidate>
                    {t.write_resolution_dismiss()}
                </button>
            </div>
        </div>
    }
}
