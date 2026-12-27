//! The account's reviews: its ratings with the newest reviews, the reviews others left it and the ones it
//! wrote (each by role), and a review's own page, where the account it is about can respond once. A
//! card is named for the other person in the order; a review that cannot be shown says why.
use corten::{form::HintId, prelude::*};
use platform::{
    buttons::{outline, primary},
    heading::PartTitle,
    section::Section,
    ui::{
        badge::BadgeTone,
        empty_state::EmptyState,
        field::Field,
        segmented::{SegmentedLinks, SegmentedWidth},
        stack::{Gap, Stack},
        textarea::Textarea,
    },
};

use super::{
    account_frame::{AccountHeader, to_account},
    review_card::{
        Guidance, NotPosted, RatingPanels, ReportReview, ReviewActions, ReviewBadge, ReviewCard, ReviewHead, ReviewList,
        ReviewWords, Scored, someone, someone_in, unsettled,
    },
};
use crate::{
    accounts::Role,
    api::ReviewItem,
    app::url,
    auth::Viewer,
    clock::Clock,
    review::{MOST_REPLY, ReplyRefused, ReviewPlace, ReviewScreen, opens_order, order_href, other_name, owns, role_in},
    reviews::{ReportInput, ReviewsScreen, Which},
    text::{Pilot, ReviewsMsg},
};

/// A review on the page, so a redirect after its report brings the browser back to it.
#[derive(Id)]
pub struct ReviewAnchorId<'a>(pub &'a str);

/// The reply's words, which a refused reply's notice links to.
#[derive(Id)]
pub struct ReplyFeedbackId;

#[derive(Id)]
struct ReviewTabId<'a>(&'a str);

#[derive(Id)]
struct ReviewRoleId<'a>(&'a str);

/// The page.
#[component(css)]
pub fn ReviewsPage<'a>(t: ReviewsMsg, p: Pilot, clock: Clock, viewer: &'a Viewer, screen: &'a ReviewsScreen) -> impl Render {
    let tabs = [
        ("overview", Which::Summary, p.reviews_overview()),
        ("received", Which::Received, p.reviews_received()),
        ("written", Which::Written, p.reviews_written()),
    ];
    let list = if screen.which == Which::Written { p.reviews_written_list() } else { p.reviews_received_list() };
    html! {
        <div class={Page}>
            <AccountHeader p={p} title={p.reviews_title()} description={p.reviews_about()} back={to_account(viewer, p)} />
            <nav
                class={(SegmentedLinks { width: SegmentedWidth::Fit }, Choice)}
                aria-label={p.reviews_title()}
                data-keep-place
            >
                for (id, which, word) in tabs {
                    <a id={ReviewTabId(id)} href={which.path()} aria-current={(screen.which == which).then_some("page")}>
                        {word}
                    </a>
                }
            </nav>
            if let Some(summary) = &screen.summary {
                <section class={Part} aria-labelledby="reviews-ratings">
                    <h2 id="reviews-ratings" class={PartTitle {}}>{p.reviews_ratings()}</h2>
                    <RatingPanels p={p} of={summary} />
                </section>
                <section class={Part} aria-labelledby="reviews-recent">
                    <h2 id="reviews-recent" class={PartTitle {}}>{p.reviews_recent()}</h2>
                    if screen.reviews.iter().any(|r| r.rating.is_some()) {
                        <ReviewList>
                            for review in screen.reviews.iter().filter(|r| r.rating.is_some()) {
                                <Listed t={t} p={p} clock={clock} viewer={viewer} screen={screen} review={review} />
                            }
                        </ReviewList>
                    } else {
                        <EmptyState title={p.reviews_none()}><p>{p.reviews_none_about()}</p></EmptyState>
                    }
                </section>
            } else {
                <section class={Part} aria-labelledby="reviews-list">
                    <div class={PartHead}>
                        <h2 id="reviews-list" class={PartTitle {}}>{list}</h2>
                        <RoleFilter t={t} p={p} screen={screen} />
                    </div>
                    if screen.reviews.is_empty() {
                        <NoReviews p={p} screen={screen} />
                    } else {
                        <ReviewList>
                            for review in &screen.reviews {
                                <Listed t={t} p={p} clock={clock} viewer={viewer} screen={screen} review={review} />
                            }
                        </ReviewList>
                    }
                </section>
            }
        </div>
    }
}

/// A list's role filter, the current one marked.
#[component(css = ReviewsPage)]
fn RoleFilter<'a>(t: ReviewsMsg, p: Pilot, screen: &'a ReviewsScreen) -> impl Render {
    let roles = [(None, p.reviews_all()), (Some(Role::Seller), p.reviews_as_seller()), (Some(Role::Buyer), p.reviews_as_buyer())];
    html! {
        <nav
            class={(SegmentedLinks { width: SegmentedWidth::Fit }, Choice)}
            aria-label={t.list_filter_by_role()}
            data-keep-place
        >
            for (role, word) in roles {
                <a
                    id={ReviewRoleId(role.map_or("all", Role::as_str))}
                    href={&screen.href(role, None)}
                    aria-current={(screen.role == role).then_some("page")}
                >
                    {word}
                </a>
            }
        </nav>
    }
}

/// That a list has nothing, in the role it is filtered to, and when something shows up there.
#[component(css = ReviewsPage)]
fn NoReviews<'a>(p: Pilot, screen: &'a ReviewsScreen) -> impl Render {
    let written = screen.which == Which::Written;
    let title = match screen.role {
        Some(Role::Seller) => p.reviews_none_seller(),
        Some(Role::Buyer) => p.reviews_none_buyer(),
        None if written => p.reviews_none_written(),
        None => p.reviews_none(),
    };
    html! {
        <EmptyState title={title}>
            <p>{if written { p.reviews_none_written_about() } else { p.reviews_none_about() }}</p>
        </EmptyState>
    }
}

/// What the two were to each other in the order, said to the account, and the day the review was
/// written, when the API says it.
fn relation(clock: Clock, p: Pilot, review: &ReviewItem, account: &str) -> String {
    let relation = match (owns(review, account), role_in(review, account)) {
        (false, Role::Seller) => p.reviews_bought_from_you(),
        (false, Role::Buyer) => p.reviews_sold_to_you(),
        (true, Role::Buyer) => p.reviews_you_bought(),
        (true, Role::Seller) => p.reviews_you_sold(),
    };
    match &review.submitted_at {
        Some(at) => {
            p.reviews_relation_on(crate::text::pilot::ReviewsRelationOn { relation, date: &clock.recorded_day(at) }).to_string()
        }
        None => relation.to_owned(),
    }
}

/// Where a review stands, when it is not simply shown.
#[component(css = ReviewsPage)]
fn Standing<'a>(p: Pilot, review: &'a ReviewItem) -> impl Render {
    let badge = if review.status == "withdrawn" {
        if review.withdrawn_by_actor_type.as_deref() == Some("operator") {
            Some((BadgeTone::Destructive, p.reviews_removed()))
        } else {
            Some((BadgeTone::Neutral, p.reviews_withdrawn()))
        }
    } else if review.held {
        Some((BadgeTone::Warning, p.reviews_paused()))
    } else if review.revealed_at.is_none() {
        Some((BadgeTone::Neutral, p.reviews_not_public()))
    } else if review.feedback_redacted_at.is_some() {
        Some((BadgeTone::Destructive, p.reviews_text_removed()))
    } else {
        None
    };
    html! {
        if let Some((tone, word)) = badge {
            <ReviewBadge tone={tone} word={word} />
        }
    }
}

/// What a review says, or the one sentence that stands in for one that cannot be shown.
#[component(css = ReviewsPage)]
fn Said<'a>(t: ReviewsMsg, p: Pilot, account: &'a str, review: &'a ReviewItem) -> impl Render {
    let hidden = if review.status == "withdrawn" {
        Some(p.reviews_withdrawn_about())
    } else if review.rating.is_some() {
        None
    } else if review.held {
        Some(t.list_feedback_on_hold_description())
    } else {
        Some(t.list_review_pending_description())
    };
    let from = if owns(review, account) {
        p.reviews_response_from(someone_in(p, other_name(review, account), role_in(review, account).other())).to_string()
    } else {
        t.detail_reply_feedback().to_owned()
    };
    html! {
        if let Some(hidden) = hidden {
            <p class={Hidden}>{hidden}</p>
        } else {
            <ReviewWords
                p={p}
                rating={review.rating.unwrap_or(0)}
                feedback={review.feedback.as_deref()}
                silent={review.feedback_redacted_at.is_none().then(|| t.list_no_written_feedback())}
                outcome={review.score().words(p)}
                reply={review.reply().map(|reply| (from, reply))}
            />
        }
    }
}

/// A review in a list: whom it is with, what it says, Open review, and Report review on one that
/// someone else wrote while it may be reported.
#[component(css = ReviewsPage)]
fn Listed<'a>(
    t: ReviewsMsg,
    p: Pilot,
    clock: Clock,
    viewer: &'a Viewer,
    screen: &'a ReviewsScreen,
    review: &'a ReviewItem,
) -> impl Render {
    let account = viewer.actor.account_id.as_str();
    let id = review.review_id.as_str();
    let mine = owns(review, account);
    let (name, other) = (other_name(review, account), role_in(review, account).other());
    let named = someone_in(p, name, other);
    let open = if mine { p.reviews_open_of(named).to_string() } else { p.reviews_open_from(named).to_string() };
    let role = role_in(review, account);
    let order = opens_order(viewer, role).then(|| (order_href(review, role), p.reviews_order_with(named).to_string()));
    html! {
        <li>
            <ReviewCard id={ReviewAnchorId(id)}>
                <ReviewHead
                    name={someone(p, name, other)}
                    about={&relation(clock, p, review, account)}
                    badges={html! { <Standing p={p} review={review} /> }}
                />
                <Said t={t} p={p} account={account} review={review} />
                <ReviewActions>
                    <a class={outline()} href={url::Review { id, place: ReviewPlace::default() }} aria-label={&open}>
                        {p.reviews_open()}
                    </a>
                    if let Some((href, label)) = &order {
                        <a class={outline()} href={href} aria-label={label}>{p.reviews_view_order()}</a>
                    }
                    if review.reportable() && !mine {
                        <ReportReview
                            t={t}
                            p={p}
                            action={&screen.href(screen.role, None)}
                            review={id}
                            notice={screen.notice(id)}
                            intent={false}
                        />
                    }
                </ReviewActions>
            </ReviewCard>
        </li>
    }
}

/// A review's own page: what it says, its order, Report review, and Respond to this review for the
/// account it is about.
#[component(css = ReviewsPage)]
pub fn ReviewPage<'a>(t: ReviewsMsg, p: Pilot, clock: Clock, screen: &'a ReviewScreen) -> impl Render {
    let review = &screen.review;
    let account = screen.viewer_account.as_str();
    let id = review.review_id.as_str();
    let action = url::Review { id, place: ReviewPlace::default() }.href();
    let named = someone_in(p, other_name(review, account), screen.role().other());
    let title = if screen.owns() { p.reviews_of(named).to_string() } else { p.reviews_from(named).to_string() };
    html! {
        <div class={Page}>
            <AccountHeader
                p={p}
                title={&title}
                description={p.reviews_from_orders()}
                back={Some((screen.back_href(), p.reviews_back()))}
            />
            <div class={Reading}>
                <ReviewCard id={ReviewAnchorId(id)}>
                    <div class={PartHead}>
                        <p class={Hidden}>{&relation(clock, p, review, account)}</p>
                        <Standing p={p} review={review} />
                    </div>
                    <Said t={t} p={p} account={account} review={review} />
                    <ReviewActions>
                        if screen.opens_order {
                            <a class={outline()} href={&screen.order_href()}>{p.reviews_view_order()}</a>
                        }
                        if screen.can_report() {
                            <ReportReview
                                t={t}
                                p={p}
                                action={&action}
                                review={id}
                                notice={screen.report.as_ref()}
                                intent={true}
                            />
                        }
                    </ReviewActions>
                </ReviewCard>
                if screen.can_reply() {
                    <Section title={t.detail_reply_title()}>
                        <ReplyForm t={t} p={p} screen={screen} action={&action} />
                    </Section>
                } else if let Some(refused) = &screen.reply {
                    <Section title={t.detail_reply_feedback()}>
                        <ReplyTooLate t={t} p={p} refused={refused} />
                    </Section>
                }
            </div>
        </div>
    }
}

/// Why a response was not posted.
#[component(css = ReviewsPage)]
fn ReplyNotPosted<'a, C: Render>(p: Pilot, refused: &'a ReplyRefused, children: C) -> impl Render {
    let (title, text) = match refused.locked {
        Some(locked) => unsettled(p, locked),
        None => (p.reviews_response_not_posted(), refused.message.as_str()),
    };
    html! { <NotPosted title={title} text={text}>{children}</NotPosted> }
}

/// A response sent to a review that stopped taking one meanwhile: why, and the words, to copy.
#[component(css = ReviewsPage)]
fn ReplyTooLate<'a>(t: ReviewsMsg, p: Pilot, refused: &'a ReplyRefused) -> impl Render {
    html! {
        <div class={Stack { gap: Gap::Md }}>
            <ReplyNotPosted p={p} refused={refused}>{()}</ReplyNotPosted>
            <textarea class={Textarea {}} rows="4" readonly aria-label={t.detail_reply_feedback()}>{&refused.draft}</textarea>
        </div>
    }
}

/// Respond to this review: what a response is, why the last one was not posted, the words as typed,
/// and Post response, which is off while a response's result is not known.
#[component(css = ReviewsPage)]
fn ReplyForm<'a>(t: ReviewsMsg, p: Pilot, screen: &'a ReviewScreen, action: &'a str) -> impl Render {
    let f = ReportInput::FIELDS;
    let refused = screen.reply.as_ref();
    let locked = refused.and_then(|r| r.locked);
    let max = MOST_REPLY.to_string();
    html! {
        <form class={Stack { gap: Gap::Md }} method="post" action={action}>
            if let Some(refused) = refused {
                <ReplyNotPosted p={p} refused={refused}>
                    if refused.field {
                        <p><a href={ReplyFeedbackId.fragment()}>{t.detail_reply_feedback()}</a></p>
                    }
                </ReplyNotPosted>
            }
            <p>{t.detail_reply_description()}</p>
            <input type="hidden" name={f.intent} value="reply">
            {SubmitKey::field(f.attempt)}
            <Field id={ReplyFeedbackId} label={t.detail_reply_feedback()} hint={t.detail_reply_feedback_description()} error="">
                <textarea
                    id={ReplyFeedbackId}
                    class={Textarea {}}
                    name={f.feedback}
                    rows="4"
                    required
                    maxlength={&max}
                    aria-invalid={refused.is_some_and(|r| r.field).then_some("true")}
                    aria-describedby={HintId(&ReplyFeedbackId)}
                >
                    {refused.map_or("", |r| r.draft.as_str())}
                </textarea>
            </Field>
            <Guidance t={t} />
            <ReviewActions>
                <button class={primary()} type="submit" disabled={locked.is_some()}>{t.detail_reply_submit()}</button>
            </ReviewActions>
        </form>
    }
}

/// A review that is not readable yet after something was posted to it.
#[component(css = ReviewsPage)]
pub fn ReviewPreparing<'a>(p: Pilot, again: &'a str) -> impl Render {
    html! {
        <AccountHeader
            p={p}
            title={p.reviews_updating()}
            description={p.reviews_updating_about()}
            back={Some((url::Reviews::default().href(), p.reviews_back()))}
        />
        <p><a class={primary()} href={again}>{p.reviews_check_now()}</a></p>
    }
}
