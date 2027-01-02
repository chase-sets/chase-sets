//! The TCGplayer listing review (see `sku_review`): counts first, then the one account-level
//! question while it is open, then each listing that needs the seller with its few choices. The
//! listings Chase Sets cannot stock stay behind a link. Every answer is a form that posts to the
//! page, so it works without JavaScript.
use corten::prelude::*;
use platform::{
    callout::Callout,
    heading::{BackLink, PageTitle, PartTitle, SubTitle},
    ink_foil::{Density, FoilPanel},
    ui::{
        badge::{Badge, BadgeEmphasis, BadgeTone},
        button::{Button, ButtonSize, ButtonVariant},
        motion::{Effect, Motion},
    },
};

use super::Fold;
use crate::{
    api::{ChannelSkuAction as Action, ChannelSkuItem as Item, ChannelSkuItemPage as ItemPage},
    app::url,
    sku_review::{Notice, Place, ReviewInput, ReviewScreen, confirmed},
    text::Pilot,
};

#[derive(Id)]
pub struct SkuReviewId;

#[derive(Id, Clone, Copy)]
struct ReviewGroupId(&'static str);

const SLABS: ReviewGroupId = ReviewGroupId("slabs");
const NEEDS: ReviewGroupId = ReviewGroupId("needs");
const HELD: ReviewGroupId = ReviewGroupId("held");
const LINKED: ReviewGroupId = ReviewGroupId("linked");

#[component(css)]
pub fn SkuReviewPage<'a>(t: Pilot, screen: &'a ReviewScreen) -> impl Patch {
    let review = &screen.review;
    let counts = &review.counts;
    let waiting = counts.needs_you + counts.awaiting_form;
    let assertion = review.form.assertion.as_deref();
    let raw_default = matches!(assertion, Some("all-raw" | "raw-except-marked"));
    let answered = if assertion == Some("all-raw") { t.sku_review_raw_all() } else { t.sku_review_raw_except() };
    let place = &screen.place;
    let at = |place: Place| url::SkuReview { place };
    let held_open = at(Place { show: Some("held".to_owned()), held: None, ..place.clone() });
    let needs_more =
        screen.needs.next_cursor.clone().map(|after| at(Place { needs: Some(after), looked: None, ..place.clone() }));
    let slabs_more = screen
        .slabs
        .as_ref()
        .and_then(|page| page.next_cursor.clone())
        .map(|after| at(Place { slabs: Some(after), ..place.clone() }));
    let slabs_start = at(Place { slabs: None, ..place.clone() });
    let held_more = screen
        .held
        .as_ref()
        .and_then(|page| page.next_cursor.clone())
        .map(|after| at(Place { held: Some(after), ..place.clone() }));
    let linked_open = at(Place { show: Some("linked".to_owned()), linked: None, ..place.clone() });
    let linked_more = screen
        .linked
        .as_ref()
        .and_then(|page| page.next_cursor.clone())
        .map(|after| at(Place { linked: Some(after), ..place.clone() }));
    // One filled button: the question about raw cards has it while it is open.
    let printings_variant = if screen.asks_form() { ButtonVariant::Outline } else { ButtonVariant::Primary };
    html! {
        <section id={SkuReviewId} class={Page}>
            <header class={Heading}>
                <div class={Intro}>
                    <BackLink href={&url::Inventory::default().href()} label={t.sku_review_back()} />
                    <h1 class={PageTitle {}}>{t.sku_review_title()}</h1>
                    <p class={Muted}>
                        {status(t, &review.status)}
                        if review.status == "matching" || place.looked.is_some() {
                            {" "}
                            <a href={at(Place { looked: None, ..place.clone() })}>{t.sku_review_refresh()}</a>
                        }
                    </p>
                </div>
                <dl class={(Counts, FoilPanel { density: Density::Work })}>
                    <div>
                        <dt>{t.sku_review_stocked()}</dt>
                        <dd>{t.number(counts.matched).to_string()}</dd>
                    </div>
                    <div>
                        <dt>{t.sku_review_waiting()}</dt>
                        <dd class={(waiting > 0).then_some(Pending)}>{t.number(waiting).to_string()}</dd>
                    </div>
                    if counts.matching > 0 {
                        <div>
                            <dt>{t.sku_review_matching()}</dt>
                            <dd>{t.number(counts.matching).to_string()}</dd>
                        </div>
                    }
                </dl>
            </header>
            <div role="status">
                match screen.notice {
                    Some(Notice::Saved) => { <p class={Callout::SUCCESS}>{t.sku_review_saved()}</p> }
                    Some(Notice::StartedOver) => { <p class={Callout::SUCCESS}>{t.sku_review_started_over()}</p> }
                    Some(Notice::Changed) => { <p class={Callout::WARNING}>{t.sku_review_changed()}</p> }
                    Some(Notice::Unseen) => { <p class={Callout::WARNING}>{t.sku_review_unseen()}</p> }
                    Some(Notice::Refused) => { <p class={Callout::WARNING}>{t.sku_review_refused()}</p> }
                    Some(Notice::AnotherPrinting) => { <p class={Callout::WARNING}>{t.sku_review_another_printing()}</p> }
                    Some(Notice::Unknown) => { <p class={Callout::WARNING}>{t.sku_review_unknown()}</p> }
                    Some(Notice::Confirmed(told)) => {
                        <p class={if told.needs_look + told.changed > 0 { Callout::WARNING } else { Callout::SUCCESS }}>
                            {confirmed(t, told)}
                        </p>
                    }
                    None => {}
                }
            </div>
            if !screen.can_manage && (counts.needs_you > 0 || review.form.awaiting > 0) {
                <p class={Muted}>{t.sku_review_read_only()}</p>
            }
            if assertion.is_none() && review.form.awaiting > 0 {
                <section class={(Card, FoilPanel { density: Density::Work })} aria-labelledby="sku-review-form">
                    <h2 id="sku-review-form" class={PartTitle {}}>{t.sku_review_form_question()}</h2>
                    <p>{t.sku_review_form_hint()}</p>
                    <p class={Waiting}>{t.sku_review_form_waiting(&t.number(review.form.awaiting).to_string())}</p>
                    if screen.can_manage {
                        <div class={(Actions, Motion { effect: Effect::Controls })}>
                            <FormAnswer screen={screen} assertion="all-raw" primary={true} label={t.sku_review_all_raw()} />
                            <FormAnswer
                                screen={screen}
                                assertion="some-graded"
                                primary={false}
                                label={t.sku_review_some_graded()}
                            />
                        </div>
                    }
                </section>
            }
            if let Some(slabs) = &screen.slabs {
                <section
                    id={SLABS}
                    class={(Card, FoilPanel { density: Density::Work })}
                    aria-labelledby="sku-review-slabs"
                    tabindex="-1"
                >
                    <h2 id="sku-review-slabs" class={PartTitle {}}>{t.sku_review_slabs_title()}</h2>
                    <p>{t.sku_review_slabs_hint()}</p>
                    <Items t={t} screen={screen} page={slabs} more={slabs_more.as_ref()} target={SLABS} />
                    if screen.can_manage {
                        if screen.seen_every_slab() {
                            <div class={(Actions, Motion { effect: Effect::Controls })}>
                                <FormAnswer
                                    screen={screen}
                                    assertion="raw-except-marked"
                                    primary={true}
                                    label={t.sku_review_slabs_done()}
                                />
                            </div>
                        } else {
                            <p class={Muted}>
                                {t.sku_review_slabs_look_first()}
                                if screen.start_again() {
                                    {" "}
                                    <a href={slabs_start.at(SLABS)}>{t.sku_review_slabs_from_start()}</a>
                                }
                            </p>
                        }
                    }
                </section>
            }
            if !screen.needs.items.is_empty() {
                <section id={NEEDS} class={Queue} aria-labelledby="sku-review-needs-you" tabindex="-1">
                    <h2 id="sku-review-needs-you" class={PartTitle {}}>{t.sku_review_needs_you()}</h2>
                    if let Some((count, skus)) = screen.printings().filter(|_| screen.can_manage) {
                        <p>{t.sku_review_printings_hint(&t.number(count as u64).to_string())}</p>
                        <form method="post" action={url::SkuReview::default()} data-patch>
                            <input type="hidden" name={ReviewInput::FIELDS.intent} value="printings">
                            <input type="hidden" name={ReviewInput::FIELDS.skus} value={skus}>
                            <Keep place={place} />
                            <button type="submit" class={Button {variant:printings_variant,size:ButtonSize::Md}}>
                                {t.sku_review_printings_confirm()}
                            </button>
                        </form>
                    }
                    <Items t={t} screen={screen} page={&screen.needs} more={needs_more.as_ref()} target={NEEDS} />
                </section>
            }
            if counts.excluded > 0 {
                <section id={HELD} class={Queue} aria-labelledby="sku-review-held" tabindex="-1">
                    if let Some(held) = &screen.held {
                        <h2 id="sku-review-held" class={PartTitle {}}>{t.sku_review_held_title()}</h2>
                        <p class={Muted}>{t.sku_review_held_hint()}</p>
                        <Items t={t} screen={screen} page={held} more={held_more.as_ref()} target={HELD} />
                    } else {
                        <p id="sku-review-held">
                            <a href={held_open.at(HELD)}>{t.sku_review_held_show(&t.number(counts.excluded).to_string())}</a>
                        </p>
                    }
                </section>
            }
            if counts.answered > 0 {
                <section id={LINKED} class={Queue} aria-labelledby="sku-review-linked" tabindex="-1">
                    if let Some(linked) = &screen.linked {
                        <h2 id="sku-review-linked" class={PartTitle {}}>{t.sku_review_linked_title()}</h2>
                        <p class={Muted}>{t.sku_review_linked_hint()}</p>
                        <Items t={t} screen={screen} page={linked} more={linked_more.as_ref()} target={LINKED} />
                    } else {
                        <p id="sku-review-linked">
                            <a href={linked_open.at(LINKED)}>
                                {t.sku_review_linked_show(&t.number(counts.answered).to_string())}
                            </a>
                        </p>
                    }
                </section>
            }
            if raw_default {
                // Changing the answer asks the question again, so it is one step away; a reader has no step.
                if screen.can_manage {
                    <Fold title={answered} note={None} open={false}>
                        <FormAnswer screen={screen} assertion="" primary={false} label={t.sku_review_change()} />
                    </Fold>
                } else {
                    <p class={Muted}>{answered}</p>
                }
            }
        </section>
    }
}

/// The hidden fields every form sends: the lists the seller has open stay where they were.
#[component(css = SkuReviewPage)]
fn Keep<'a>(place: &'a Place) -> impl Render {
    let f = ReviewInput::FIELDS;
    html! {
        if let Some(show) = &place.show { <input type="hidden" name={f.show} value={show}> }
        if let Some(needs) = &place.needs { <input type="hidden" name={f.needs} value={needs}> }
        if let Some(slabs) = &place.slabs { <input type="hidden" name={f.slabs} value={slabs}> }
        if let Some(held) = &place.held { <input type="hidden" name={f.held} value={held}> }
        if let Some(linked) = &place.linked { <input type="hidden" name={f.linked} value={linked}> }
        if let Some(looked) = &place.looked { <input type="hidden" name={f.looked} value={looked}> }
    }
}

/// One account-level answer about the form of the seller's TCGplayer listings.
#[component(css = SkuReviewPage)]
fn FormAnswer<'a>(screen: &'a ReviewScreen, assertion: &'a str, primary: bool, label: &'a str) -> impl Render {
    let f = ReviewInput::FIELDS;
    let variant = if primary { ButtonVariant::Primary } else { ButtonVariant::Outline };
    html! {
        <form method="post" action={url::SkuReview::default()} data-patch>
            <input type="hidden" name={f.intent} value="form">
            <input type="hidden" name={f.assertion} value={assertion}>
            <input type="hidden" name={f.revision} value={screen.review.form.revision.to_string()}>
            if let Some(look) = screen.look().filter(|_| assertion == "raw-except-marked") {
                <input type="hidden" name={f.look} value={look}>
            }
            <Keep place={&screen.place} />
            <button type="submit" class={Button {variant,size:ButtonSize::Md}}>{label}</button>
        </form>
    }
}

/// A page of listings, each with why it is not stocked and what the seller can do, and the link to
/// this list's next page.
#[component(css = SkuReviewPage)]
fn Items<'a>(
    t: Pilot,
    screen: &'a ReviewScreen,
    page: &'a ItemPage,
    more: Option<&'a url::SkuReview>,
    target: ReviewGroupId,
) -> impl Render {
    html! {
        <ul class={List}>
            for item in &page.items {
                <li class={Listing}><Entry t={t} screen={screen} item={item} /></li>
            }
        </ul>
        if let Some(more) = more { <p><a href={more.at(target)}>{t.sku_review_more()}</a></p> }
    }
}

#[component(css = SkuReviewPage)]
fn Entry<'a>(t: Pilot, screen: &'a ReviewScreen, item: &'a Item) -> impl Render {
    let f = ReviewInput::FIELDS;
    let listing = &item.listing;
    let reference = [listing.product_line.trim(), listing.set_name.trim(), listing.number.trim()];
    html! {
        <div class={Name}>
            <h3 class={SubTitle {}}>{&listing.product_name}</h3>
            if !listing.condition.trim().is_empty() {
                <span class={Badge { tone: BadgeTone::Neutral, emphasis: BadgeEmphasis::Soft }}>{listing.condition.trim()}</span>
            }
            if reference.iter().any(|part| !part.is_empty()) {
                <p class={Reference}>
                    for part in reference.iter().filter(|part| !part.is_empty()) {
                        <span>{*part}</span>
                    }
                </p>
            }
        </div>
        // The raw cards question and the linked list say it once for every listing under them.
        if item.reason != "confirm-raw-listings" && item.reason != "linked" { <p>{reason(t, &item.reason)}</p> }
        if let Some(answers) = item.answers.as_ref().filter(|answers| !answers.is_empty()) {
            <p class={Muted}>{t.sku_review_answered(&answers.join(", "))}</p>
        }
        if screen.can_manage {
            // Give repeated choices the same context as the visible listing, without guessing the printing.
            let identity = std::iter::once(listing.product_name.trim())
                .chain(reference)
                .chain([listing.condition.trim()])
                .filter(|part| !part.is_empty())
                .collect::<Vec<_>>()
                .join(", ");
            <div class={(Actions, Motion { effect: Effect::Controls })} role="group" aria-label={&identity}>
                if let Action::ChooseOption { options, .. } = &item.action {
                    for option in options {
                        <form method="post" action={url::SkuReview::default()} data-patch>
                            <input type="hidden" name={f.intent} value="answer">
                            <input type="hidden" name={f.sku} value={&item.sku_id}>
                            <input type="hidden" name={f.option} value={&option.option_id}>
                            <input type="hidden" name={f.revision} value={item.revision.to_string()}>
                            <Keep place={&screen.place} />
                            <button type="submit" class={Button {variant:ButtonVariant::Outline,size:ButtonSize::Sm}}>
                                {&option.label}
                            </button>
                        </form>
                    }
                }
                if item.answers.is_some() {
                    <form method="post" action={url::SkuReview::default()} data-patch>
                        <input type="hidden" name={f.intent} value="start-over">
                        <input type="hidden" name={f.sku} value={&item.sku_id}>
                        <input type="hidden" name={f.revision} value={item.revision.to_string()}>
                        <Keep place={&screen.place} />
                        <button type="submit" class={Button {variant:ButtonVariant::Ghost,size:ButtonSize::Sm}}>
                            {t.sku_review_start_over()}
                        </button>
                    </form>
                }
                <form method="post" action={url::SkuReview::default()} data-patch>
                    <input
                        type="hidden"
                        name={f.intent}
                        value={if matches!(item.action, Action::IncludeAgain) { "include" } else { "ignore" }}
                    >
                    <input type="hidden" name={f.sku} value={&item.sku_id}>
                    <input type="hidden" name={f.revision} value={item.revision.to_string()}>
                    <Keep place={&screen.place} />
                    <button type="submit" class={Button {variant:ButtonVariant::Ghost,size:ButtonSize::Sm}}>
                        if matches!(item.action, Action::IncludeAgain) {
                            {t.sku_review_include()}
                        } else {
                            {t.sku_review_ignore()}
                        }
                    </button>
                </form>
            </div>
        }
    }
}

fn status(t: Pilot, status: &str) -> &'static str {
    match status {
        "needs-you" => t.sku_review_status_needs_you(),
        "matching" => t.sku_review_status_matching(),
        "none-linked" => t.sku_review_status_none_linked(),
        "all-set" => t.sku_review_status_all_set(),
        _ => t.sku_review_status_nothing(),
    }
}

/// The seller's words for a reason code; a code the page does not know reads as not stocked yet.
pub fn reason(t: Pilot, code: &str) -> &'static str {
    match code {
        "confirm-raw-listings" => t.sku_review_reason_confirm_raw(),
        "choose-form" => t.sku_review_reason_choose_form(),
        "choose-condition" => t.sku_review_reason_choose_condition(),
        "choose-printing" => t.sku_review_reason_choose_printing(),
        "choose-language" => t.sku_review_reason_choose_language(),
        "choose-details" => t.sku_review_reason_choose_details(),
        "not-in-catalog" => t.sku_review_reason_not_in_catalog(),
        "language-not-in-catalog" => t.sku_review_reason_language(),
        "printing-not-in-catalog" => t.sku_review_reason_printing(),
        "condition-not-in-catalog" => t.sku_review_reason_condition(),
        "catalog-reference-conflict" => t.sku_review_reason_conflict(),
        "not-found-on-channel" => t.sku_review_reason_gone(),
        "not-read" => t.sku_review_reason_not_read(),
        "ignored" => t.sku_review_reason_ignored(),
        _ => t.sku_review_reason_unknown(),
    }
}
