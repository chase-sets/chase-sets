//! What every page with reviews draws them with: a review's card, its stars and words, an account's
//! rating, Report review, and the notice for something typed that was not posted. The account's own
//! reviews, an order's review form and an account's public page all use these, so a review reads the
//! same wherever it is shown.
use corten::{form::HintId, prelude::*};
use platform::{
    buttons::{ghost, outline},
    ui::{
        alert::{Alert, AlertEmphasis, AlertVariant},
        badge::{Badge, BadgeEmphasis, BadgeTone},
        card::{CardPanel, CardSize, CardSurface},
        dialog::{Dialog, DialogFooter, DialogHeader, DialogSize},
        field::Field,
        meter::Meter,
        select::Select,
        stack::{Cluster, Gap, Stack},
        textarea::Textarea,
    },
};

use super::on_marketplace;
use crate::{
    accounts::{MOST_DETAILS, REASONS, ReviewNotice, Role},
    api::{AccountReview, PublicAccount, ReviewItem, ReviewSummary},
    marketplace_attempt::Locked,
    reviews::ReportInput,
    text::{Pilot, ReviewsMsg},
};

/// A review's Report review dialog.
#[derive(Id)]
pub struct ReportReviewDialogId<'a>(pub &'a str);

#[derive(Id)]
struct ReportReasonId<'a>(&'a str);

#[derive(Id)]
struct ReportDetailsId<'a>(&'a str);

/// A rating as the API writes it (`"4.50"`), when it is a number.
fn average(text: Option<&str>) -> Option<f64> {
    text.and_then(|r| r.trim().parse::<f64>().ok()).filter(|r| r.is_finite())
}

/// An account's ratings in one role.
pub struct Side {
    average: Option<f64>,
    /// Its reviews, and how many of them count toward the rating.
    reviews: u64,
    pub ratings: u64,
    /// Ratings of 5, 4, 3, 2 and 1, in that order.
    counts: [u64; 5],
}

impl Side {
    /// The average, once something counts toward it.
    pub fn average(&self) -> Option<f64> {
        self.average.filter(|_| self.ratings > 0)
    }
}

/// Something with an account's ratings in both roles.
pub trait Rated {
    fn as_seller(&self) -> Side;
    fn as_buyer(&self) -> Side;
}

/// How a review counts toward the rating, and what came of a problem with its order.
#[derive(Clone, Copy)]
pub struct Score<'a> {
    disposition: Option<&'a str>,
    reason: Option<&'a str>,
    context: Option<&'a str>,
    remedy: Option<&'a str>,
}

pub trait Scored {
    fn score(&self) -> Score<'_>;
}

macro_rules! rated {
    ($($of:ty),+) => {$(
        impl Rated for $of {
            fn as_seller(&self) -> Side {
                Side {
                    average: average(self.average_rating_as_seller.as_deref()),
                    reviews: self.review_count_as_seller,
                    ratings: self.rating_count_as_seller,
                    counts: [
                        self.rating_5_count_as_seller,
                        self.rating_4_count_as_seller,
                        self.rating_3_count_as_seller,
                        self.rating_2_count_as_seller,
                        self.rating_1_count_as_seller,
                    ],
                }
            }
            fn as_buyer(&self) -> Side {
                Side {
                    average: average(self.average_rating_as_buyer.as_deref()),
                    reviews: self.review_count_as_buyer,
                    ratings: self.rating_count_as_buyer,
                    counts: [
                        self.rating_5_count_as_buyer,
                        self.rating_4_count_as_buyer,
                        self.rating_3_count_as_buyer,
                        self.rating_2_count_as_buyer,
                        self.rating_1_count_as_buyer,
                    ],
                }
            }
        }
    )+};
}
rated!(PublicAccount, ReviewSummary);

macro_rules! scored {
    ($($of:ty),+) => {$(
        impl Scored for $of {
            fn score(&self) -> Score<'_> {
                Score {
                    disposition: self.scoring_disposition.as_deref(),
                    reason: self.disposition_reason_code.as_deref(),
                    context: self.resolution_context.as_deref(),
                    remedy: self.remedy_kind.as_deref(),
                }
            }
        }
    )+};
}
scored!(AccountReview, ReviewItem);

impl Score<'_> {
    /// What came of a problem with the order, and that the review does not count when it does not.
    /// An ordinary review, and one from before scoring, has nothing to say.
    pub fn words(self, p: Pilot) -> Option<String> {
        let disposition = self.disposition?;
        let outcome = match self.context {
            Some("carrier") => Some(p.reviews_outcome_carrier()),
            Some("platform") => Some(p.reviews_outcome_platform()),
            Some(_) => Some(p.reviews_outcome_support()),
            None => self.reason.filter(|r| *r != "normal-completion").map(|_| p.reviews_outcome_support()),
        };
        let remedy = match self.remedy {
            Some("refund") => Some(p.reviews_outcome_refund()),
            Some("replacement") => Some(p.reviews_outcome_replacement()),
            Some("return") => Some(p.reviews_outcome_return()),
            Some("cancellation") => Some(p.reviews_outcome_cancellation()),
            _ => None,
        };
        let uncounted = (disposition == "context-only").then(|| p.reviews_outcome_uncounted());
        let said: Vec<&str> = [outcome, remedy, uncounted].into_iter().flatten().collect();
        (!said.is_empty()).then(|| said.join(" "))
    }
}

/// Who left a review or got one, as a card names them: their name, or what they were in the order.
pub fn someone<'a>(p: Pilot, name: Option<&'a str>, role: Role) -> &'a str {
    name.map(str::trim).filter(|n| !n.is_empty()).unwrap_or(match role {
        Role::Seller => p.reviews_someone_seller(),
        Role::Buyer => p.reviews_someone_buyer(),
    })
}

/// The same inside a sentence or a title.
pub fn someone_in<'a>(p: Pilot, name: Option<&'a str>, role: Role) -> &'a str {
    name.map(str::trim).filter(|n| !n.is_empty()).unwrap_or(match role {
        Role::Seller => p.reviews_a_seller(),
        Role::Buyer => p.reviews_a_buyer(),
    })
}

/// A review on the page. `id` is where a redirect after its report brings the browser back to.
#[component(css)]
pub fn ReviewCard<I: Id, C: Render>(id: I, children: C) -> impl Render {
    html! {
        <article id={id} class={(CardPanel { size: CardSize::Md, surface: CardSurface::Outline }, ReviewCard)}>
            {children}
        </article>
    }
}

/// Reviews, one after another.
#[component(css = ReviewCard)]
pub fn ReviewList<C: Render>(children: C) -> impl Render {
    html! { <ul class={List}>{children}</ul> }
}

/// Whose review it is, what they were to the account, and what is unusual about it.
#[component(css = ReviewCard)]
pub fn ReviewHead<'a, B: Render>(name: &'a str, about: &'a str, badges: B) -> impl Render {
    html! {
        <div class={Head}>
            <div class={Who}>
                <h3 class={Name}>{name}</h3>
                <p class={About}>{about}</p>
            </div>
            {badges}
        </div>
    }
}

/// A badge for a review that is not simply shown.
#[component(css = ReviewCard)]
pub fn ReviewBadge<'a>(tone: BadgeTone, word: &'a str) -> impl Render {
    html! { <span class={Badge { tone, emphasis: BadgeEmphasis::Soft }}>{word}</span> }
}

/// A review's stars, read as one sentence.
#[component(css = ReviewCard)]
fn Stars(p: Pilot, rating: u8) -> impl Render {
    let rating = rating.min(5);
    html! {
        <p class={Stars} role="img" aria-label={&p.reviews_rating_star(rating).to_string()}>
            <span aria-hidden="true">{"\u{2605}".repeat(rating.into())}</span>
            <span class={Rest} aria-hidden="true">{"\u{2606}".repeat((5 - rating).into())}</span>
        </p>
    }
}

/// What a review says: its stars, its words (or `silent`, when it has none), what came of a problem
/// with the order, and the one response to it under who wrote that.
#[component(css = ReviewCard)]
pub fn ReviewWords<'a>(
    p: Pilot,
    rating: u8,
    feedback: Option<&'a str>,
    silent: Option<&'a str>,
    outcome: Option<String>,
    reply: Option<(String, &'a str)>,
) -> impl Render {
    let feedback = feedback.filter(|f| !f.trim().is_empty());
    html! {
        <Stars p={p} rating={rating} />
        if let Some(feedback) = feedback {
            <p class={Words}>{feedback}</p>
        } else if let Some(silent) = silent {
            <p class={About}>{silent}</p>
        }
        if let Some(outcome) = &outcome {
            <p class={About}>{outcome}</p>
        }
        if let Some((from, reply)) = &reply {
            <div class={Reply}>
                <p class={ReplyFrom}>{from}</p>
                <p class={Words}>{*reply}</p>
            </div>
        }
    }
}

/// An account's rating in one role: the average, how many ratings it is from, how many of each star,
/// and the reviews that do not count.
#[component(css = ReviewCard)]
pub fn RatingPanel<'a>(p: Pilot, title: &'a str, side: Side) -> impl Render {
    let uncounted = side.reviews.saturating_sub(side.ratings);
    let most = side.ratings.to_string();
    html! {
        <div class={(CardPanel { size: CardSize::Md, surface: CardSurface::Outline }, Rating)}>
            <h3 class={Name}>{title}</h3>
            if let Some(average) = side.average() {
                <p class={Average}>
                    <span class={AverageStar} aria-hidden="true">"\u{2605}"</span>
                    <strong>{format!("{average:.1}")}</strong>
                    <span>{p.reviews_out_of_five()}</span>
                </p>
                <p class={About}>{&p.reviews_rating_count(side.ratings).to_string()}</p>
                <ul class={Bars}>
                    for (n, stars) in side.counts.iter().zip([5_u64, 4, 3, 2, 1]) {
                        <li>
                            <span aria-hidden="true">{stars}" \u{2605}"</span>
                            <meter
                                class={Meter {}}
                                min="0"
                                max={&most}
                                value={*n}
                                aria-label={&p.reviews_star_count(stars).to_string()}
                            >
                                {*n}
                            </meter>
                            <span>{*n}</span>
                        </li>
                    }
                </ul>
            } else {
                <p class={About}>{p.reviews_no_ratings()}</p>
            }
            if uncounted > 0 {
                <p class={About}>{&p.reviews_uncounted(uncounted).to_string()}</p>
            }
        </div>
    }
}

/// Two ratings side by side where they fit.
#[component(css = ReviewCard)]
pub fn RatingPanels<'a, R: Rated>(p: Pilot, of: &'a R) -> impl Render {
    html! {
        <div class={Panels}>
            <RatingPanel p={p} title={p.reviews_as_seller()} side={of.as_seller()} />
            <RatingPanel p={p} title={p.reviews_as_buyer()} side={of.as_buyer()} />
        </div>
    }
}

/// What a typed text's form says when a send could not be settled: its title and what to do.
pub fn unsettled(p: Pilot, locked: Locked) -> (&'static str, &'static str) {
    match locked {
        Locked::Conflict => (p.reviews_used(), p.reviews_used_about()),
        Locked::Unconfirmed => (p.reviews_unsure(), p.reviews_unsure_about()),
    }
}

/// Why what was typed was not posted, read first when the page comes back.
#[component(css = ReviewCard)]
pub fn NotPosted<'a, C: Render>(title: &'a str, text: &'a str, children: C) -> impl Render {
    html! {
        <div class={NotPosted} tabindex="-1" autofocus>
            <Alert variant={AlertVariant::Destructive} emphasis={AlertEmphasis::Soft}>
                <strong>{title}</strong>
                <p>{text}</p>
                {children}
            </Alert>
        </div>
    }
}

/// That what is typed here is public, with the rules for it and who to ask.
#[component(css = ReviewCard)]
pub fn Guidance(t: ReviewsMsg) -> impl Render {
    html! {
        <div class={Guidance}>
            <p>{t.guidance_description()}</p>
            <a href={&on_marketplace("/help/buying/community-guidelines-and-enforcement")}>{t.guidance_community_guidelines()}</a>
            <a href={&on_marketplace("/contact")}>{t.guidance_contact_support()}</a>
        </div>
    }
}

fn reasons(t: ReviewsMsg) -> impl Iterator<Item = (&'static str, &'static str)> {
    REASONS.into_iter().zip([
        t.report_reason_harassment(),
        t.report_reason_hate(),
        t.report_reason_personal_information(),
        t.report_reason_spam(),
        t.report_reason_other(),
    ])
}

/// Report review: its button opens a dialog with the reason and an explanation, posting to the page it
/// is on (`action`, naming its `intent` where the page has another form). Once sent it says so in place
/// of the button. A refused report draws the dialog open again with what was sent, modal once it joins
/// the page; one whose result is not known keeps it open without its send.
#[component(css = ReviewCard)]
pub fn ReportReview<'a>(
    t: ReviewsMsg,
    p: Pilot,
    action: &'a str,
    review: &'a str,
    notice: Option<&'a ReviewNotice>,
    intent: bool,
) -> impl Render {
    let sent = match notice {
        Some(ReviewNotice::Submitted) => Some((t.report_submitted(), t.report_submitted_description())),
        Some(ReviewNotice::Already) => Some((t.report_already_submitted(), t.report_already_submitted_description())),
        _ => None,
    };
    let (failed, reason, details, held) = match notice {
        Some(ReviewNotice::Refused { message, reason, details }) => {
            (Some((t.report_failed(), message.as_str())), reason.as_str(), details.as_str(), false)
        }
        Some(ReviewNotice::Locked { locked, reason, details }) => {
            let said = match locked {
                Locked::Conflict => (p.reviews_used(), p.reviews_report_used_about()),
                Locked::Unconfirmed => (p.reviews_unsure(), p.reviews_report_unsure_about()),
            };
            (Some(said), reason.as_str(), details.as_str(), true)
        }
        _ => (None, "", "", false),
    };
    let known = REASONS.contains(&reason);
    let title_id = format!("report-review-dialog-{review}-title");
    let (reason_id, details_id) = (ReportReasonId(review), ReportDetailsId(review));
    let f = ReportInput::FIELDS;
    let max = MOST_DETAILS.to_string();
    html! {
        if let Some((title, text)) = sent {
            <div class={Sent}>
                <Alert variant={AlertVariant::Success} emphasis={AlertEmphasis::Soft}>
                    <strong>{title}</strong>
                    <p>{text}</p>
                </Alert>
            </div>
        } else {
            <button class={ghost()} type="button" command="show-modal" commandfor={ReportReviewDialogId(review)}>
                {t.report_title()}
            </button>
            <dialog
                id={ReportReviewDialogId(review)}
                class={Dialog { size: DialogSize::Md }}
                aria-labelledby={&title_id}
                open={failed.is_some()}
                on:connect={corten_ui::dialog::modal(target, signal)}
            >
                <div class={DialogHeader {}}>
                    <h2 id={&title_id}>{t.report_title()}</h2>
                    <p>{t.report_description()}</p>
                </div>
                <form class={Stack { gap: Gap::Md }} method="post" action={action}>
                    if let Some((title, text)) = failed {
                        <Alert variant={AlertVariant::Destructive} emphasis={AlertEmphasis::Soft}>
                            <strong>{title}</strong>
                            <p>{text}</p>
                        </Alert>
                    }
                    if intent {
                        <input type="hidden" name={f.intent} value="report-review">
                    }
                    <input type="hidden" name={f.review_id} value={review}>
                    {SubmitKey::field(f.attempt)}
                    <Field id={ReportReasonId(review)} label={t.report_reason()} hint="" error="">
                        <select
                            id={&reason_id}
                            class={Select {}}
                            name={f.reason}
                            required
                            aria-invalid={(failed.is_some() && !known).then_some("true")}
                        >
                            <option value="" selected={!known}>{p.reviews_choose_reason()}</option>
                            for (value, label) in reasons(t) {
                                <option value={value} selected={reason == value}>{label}</option>
                            }
                        </select>
                    </Field>
                    <Field
                        id={ReportDetailsId(review)}
                        label={t.report_details()}
                        hint={t.report_details_description()}
                        error=""
                    >
                        <textarea
                            id={&details_id}
                            class={Textarea {}}
                            name={f.details}
                            rows="4"
                            maxlength={&max}
                            aria-describedby={HintId(&details_id)}
                        >
                            {details}
                        </textarea>
                    </Field>
                    <div class={DialogFooter {}}>
                        <button class={ghost()} type="button" command="close" commandfor={ReportReviewDialogId(review)}>
                            {p.addresses_cancel()}
                        </button>
                        <button class={outline()} type="submit" disabled={held}>{t.report_submit()}</button>
                    </div>
                </form>
            </dialog>
        }
    }
}

/// What can be done with a review, side by side where it fits.
#[component(css = ReviewCard)]
pub fn ReviewActions<C: Render>(children: C) -> impl Render {
    html! { <div class={(Cluster { gap: Gap::Sm }, Actions)}>{children}</div> }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_average_is_shown_once_a_rating_counts_toward_it() {
        let mut summary = ReviewSummary { average_rating_as_seller: Some("4.50".into()), ..ReviewSummary::default() };
        assert_eq!(summary.as_seller().average(), None, "nothing counts yet");
        summary.rating_count_as_seller = 2;
        assert_eq!(summary.as_seller().average(), Some(4.5));
        summary.average_rating_as_seller = Some("x".into());
        assert_eq!(summary.as_seller().average(), None);
    }
}
