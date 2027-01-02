//! Correct a graded card: what it is now, what a correction does, the form, and where an earlier one stands.
//! It works without a script, since every step is a plain form.
use corten::{prelude::*, view::Id};
use platform::{
    buttons::{outline, primary},
    section::Section,
    ui::{
        alert::{Alert, AlertEmphasis, AlertVariant},
        stack::{Gap, Stack},
    },
};

use super::{
    account_frame::{AccountHeader, FactList, RecordActions, WideFact},
    form_fields::{FormChoice, FormField, FormFields, FormRefusal, Kind},
};
use crate::{
    app::url,
    correct_card::{Answer, CorrectInput, Correction, DRAFT},
    text::Pilot,
};

#[derive(Id, Clone, Copy)]
pub struct CorrectFormId;

#[component]
pub fn CorrectCardPage<'a>(p: Pilot, id: &'a str, card: &'a Correction, answer: &'a Answer, can_write: bool) -> impl Render {
    let item = |id: &str| url::StockItem { id, place: Default::default(), check: Default::default() }.href();
    let name = [card.title.as_deref(), card.subtitle.as_deref()].into_iter().flatten().collect::<Vec<_>>().join(", ");
    let slab = format!("{} {}", card.company, card.grade);
    let reason = card.refusal.as_deref().or(answer.refused.as_deref());
    let refusal = reason.map(|reason| match reason {
        "already-corrected" => p.correct_card_later(),
        "held" => p.correct_card_refused_held(),
        "several" => p.correct_card_refused_several(),
        "none-in-stock" => p.correct_card_refused_none(),
        "unconfirmed" => p.correct_card_refused_unconfirmed(),
        "order" => p.correct_card_refused_order(),
        "ebay-managed" => p.correct_card_refused_managed(),
        "channel" => p.correct_card_refused_channel(),
        "ebay-disconnected" => p.correct_card_refused_disconnected(),
        "ebay-ended" => p.correct_card_refused_ended(),
        "ebay-unread" => p.correct_card_refused_unread(),
        "ebay-unclear" => p.correct_card_refused_unclear(),
        "ebay-live" => p.correct_card_refused_live(),
        _ => p.correct_card_refused_unable(),
    });
    // Where the seller does what the refusal asks for.
    let step = match (reason, card.channels.ebay_connection_id.as_deref()) {
        (Some("ebay-managed" | "ebay-unread" | "ebay-unclear" | "ebay-live"), Some(id)) => {
            Some((url::EbayMatches { id, place: Default::default() }.href(), p.correct_card_check_ebay()))
        }
        (Some("ebay-managed" | "ebay-unread" | "ebay-unclear" | "ebay-live"), None) => {
            Some((url::EbayConnect { place: Default::default() }.href(), p.correct_card_check_ebay()))
        }
        (Some("ebay-disconnected"), _) => {
            Some((url::EbayConnect { place: Default::default() }.href(), p.correct_card_connect_ebay()))
        }
        (Some("ebay-ended"), _) => Some((url::EbayGone.href(), p.correct_card_check_card())),
        _ => None,
    };
    html! {
        <AccountHeader
            p={p}
            title={p.correct_card_title()}
            description={p.correct_card_intro()}
            back={Some((item(id), p.correct_card_back()))}
        />
        <div class={Stack { gap: Gap::Lg }}>
            <FormRefusal errors={&answer.errors} />
            if let Some(refusal) = refusal {
                <Alert variant={AlertVariant::Warning} emphasis={AlertEmphasis::Soft}><p>{refusal}</p></Alert>
            }
            if let Some((to, words)) = &step {
                <RecordActions><a class={primary()} href={to}>{*words}</a></RecordActions>
            }
            if let Some(later) = &card.later_item_id {
                <RecordActions>
                    <a class={primary()} href={url::CorrectCard { id: later }}>{p.correct_card_later_link()}</a>
                </RecordActions>
            }
            if card.channels.own_listing && card.refusal.is_none() {
                <Alert variant={AlertVariant::Info} emphasis={AlertEmphasis::Soft}><p>{p.correct_card_own()}</p></Alert>
            }
            <Section title={p.correct_card_now()}>
                <div class={Stack { gap: Gap::Md }}>
                    <FactList>
                        if !name.is_empty() {
                            <WideFact name={p.correct_card_card()} value={&name} />
                        }
                        <WideFact name={p.correct_card_choice()} value={&slab} />
                        if let Some(number) = &card.certification_number {
                            <WideFact name={p.correct_card_number()} value={number} />
                        }
                    </FactList>
                    if card.listing.listing_id.is_some() || card.earlier_item_id.is_some() {
                        <RecordActions>
                            if let Some(listing) = &card.listing.listing_id {
                                <a class={outline()} href={url::SellerListing { id: listing, place: Default::default() }}>
                                    {p.correct_card_listing()}
                                </a>
                            }
                            if let Some(earlier) = &card.earlier_item_id {
                                <a class={outline()} href={&item(earlier)}>{p.correct_card_earlier()}</a>
                            }
                        </RecordActions>
                    }
                </div>
            </Section>
            if can_write && card.listing.unfinished && answer.refused.is_none() {
                <Section title={p.correct_card_draft()}>
                    <form class={Stack { gap: Gap::Md }} method="post" action={url::CorrectCard { id }}>
                        <p>{p.correct_card_draft_about()}</p>
                        <input type="hidden" name={CorrectInput::FIELDS.intent} value={DRAFT}>
                        <RecordActions>
                            <button class={outline()} type="submit">{p.correct_card_draft_again()}</button>
                        </RecordActions>
                    </form>
                </Section>
            }
            if can_write && card.refusal.is_none() {
                <CorrectForm p={p} id={id} card={card} answer={answer} />
            }
        </div>
    }
}

#[component]
fn CorrectForm<'a>(p: Pilot, id: &'a str, card: &'a Correction, answer: &'a Answer) -> impl Render {
    let f = CorrectInput::FIELDS;
    let errors = answer.errors.within(CorrectFormId);
    let number = match &answer.input {
        Some(input) => input.number.as_str(),
        None => card.certification_number.as_deref().unwrap_or_default(),
    };
    let chosen = answer.input.as_ref().map(|input| input.choice.as_str());
    html! {
        <Section title={p.correct_card_form()}>
            if card.choices.is_empty() {
                <p>{p.correct_card_no_choices()}</p>
            } else {
                <form id={CorrectFormId} class={Stack { gap: Gap::Md }} method="post" action={url::CorrectCard { id }}>
                    <FormFields>
                        <FormChoice label={p.correct_card_choice()} name={f.choice} auto="off" errors={&errors}>
                            if !card.choices.iter().any(|choice| choice.current) {
                                <option value="">{p.correct_card_choose()}</option>
                            }
                            for choice in &card.choices {
                                <option
                                    value={&choice.value()}
                                    selected={chosen.map_or(choice.current, |chosen| chosen == choice.value())}
                                >
                                    {format!("{} {}", choice.company, choice.grade)}
                                </option>
                            }
                        </FormChoice>
                        <FormField
                            label={p.correct_card_number()}
                            name={f.number}
                            value={number}
                            kind={Kind::Text}
                            auto="off"
                            required={false}
                            hint={Some(p.correct_card_number_hint())}
                            errors={&errors}
                        />
                    </FormFields>
                    <p>{p.correct_card_what_happens()}</p>
                    <ul>
                        <li>{p.correct_card_happens_listing()}</li>
                        <li>{p.correct_card_happens_fee()}</li>
                        <li>{p.correct_card_happens_kept()}</li>
                    </ul>
                    <RecordActions>
                        <button class={primary()} type="submit">{p.correct_card_save()}</button>
                    </RecordActions>
                </form>
            }
        </Section>
    }
}
