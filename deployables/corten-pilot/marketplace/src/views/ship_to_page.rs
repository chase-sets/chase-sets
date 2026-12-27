//! Where one ready sales-channel order ships (Fulfillment's channel postage `ship-to`). It says
//! which address the label is bought to, shows the marketplace's address beside the seller's
//! correction, and gives a seller who may buy labels one plain form to correct it. When the
//! marketplace's address changed after a correction, the seller chooses between the two before any
//! label is bought. When a correction was deleted because its time ran out, the seller enters it
//! again or chooses the marketplace's address. When the address cannot be changed (a label is bought or being bought, or the
//! channel keeps it), the page says why and offers no form. Every form works without a script.
use corten::{
    i18n::{DateStyle, parse_timestamp},
    prelude::*,
};
use platform::{
    callout::Callout,
    heading::{BackLink, HeadStack, PageTitle, PartTitle},
    ui::button::{Button, ButtonSize, ButtonVariant},
};

use super::{
    channels_page::provider_word,
    form_fields::{FormField, FormFields, Kind},
};
use crate::{
    app::url,
    batch_documents::Address,
    ship_to::{AddressInput, Screen, Standing},
    text::{ChannelsMsg, Pilot, pilot},
};

#[derive(Id)]
pub struct ShipToPageId;

/// The form that corrects the address.
#[derive(Id, Clone, Copy)]
pub struct ShipToFormId;

/// When the seller gave the correction, as a date; as it was sent when it is not a time.
fn day(t: Pilot, at: &str) -> String {
    parse_timestamp(at).map_or_else(|| at.to_owned(), |at| t.date(at, DateStyle::Medium).to_string())
}

/// Why the address cannot be changed and what to do about it, as the API says it.
fn recovery(t: Pilot, reason: &str, action: &str) -> String {
    t.postage_recovery(pilot::PostageRecovery { reason, action }).to_string()
}

#[component(css)]
pub fn ShipToPage<'a>(t: Pilot, c: ChannelsMsg, screen: &'a Screen) -> impl Render {
    let f = AddressInput::FIELDS;
    let ship_to = &screen.ship_to;
    let channel = provider_word(c, &ship_to.provider_key);
    let here = || url::PostageAddress { order: Some(&ship_to.record_id), saved: None };
    let (input, revision, basis) = (&screen.form, &screen.form.revision, &screen.form.basis);
    let correction = ship_to.correction.as_ref();
    let open = ship_to.can_correct && ship_to.blocked.is_none();
    // Only an order whose address can still be changed waits for the seller to choose. One with a
    // label, or whose label is being bought, is told what happened and, below, why nothing changes.
    let choose = ship_to.state.undecided() && open;
    let standing = match (ship_to.state, choose) {
        (Standing::Marketplace, _) => t.postage_address_from(channel).to_string(),
        (Standing::Corrected, _) => t.postage_address_corrected().to_owned(),
        (Standing::MarketplaceChanged, true) => t.postage_address_changed(channel).to_string(),
        (Standing::MarketplaceChanged, false) => t.postage_address_changed_only(channel).to_string(),
        (Standing::CorrectionExpired, true) => t.postage_address_expired(channel).to_string(),
        (Standing::CorrectionExpired, false) => t.postage_address_expired_only().to_owned(),
    };
    let errors = screen.errors.within(ShipToFormId);
    let heading = if correction.is_some() { t.postage_address_change() } else { t.postage_address_correct() };
    let fields = [
        (t.postage_address_name(), f.name, &input.name, true, None),
        (t.postage_address_line1(), f.line1, &input.line1, true, None),
        (t.postage_address_line2(), f.line2, &input.line2, false, None),
        (t.postage_address_city(), f.city, &input.city, true, None),
        (t.postage_address_state(), f.state, &input.state, true, Some(t.postage_address_state_hint())),
        (t.postage_address_zip(), f.postal_code, &input.postal_code, true, None),
    ];
    html! {
        <section id={ShipToPageId} class={Page}>
            <header class={HeadStack {}}>
                <BackLink href={&url::Postage{batch:None}.href()} label={t.postage_address_back()} />
                <h1 class={PageTitle {}}>{t.postage_address_title()}</h1>
                <p class={Order}>{t.postage_order(&ship_to.external_order_reference)}</p>
            </header>
            if let Some(notice) = &screen.notice {
                <div role="alert" class={Callout::WARNING} tabindex="-1" autofocus><p>{notice}</p></div>
            } else if screen.saved {
                <div role="status" class={Callout::SUCCESS}>
                    <p>{t.postage_address_saved()}</p>
                    <a href={url::Postage{batch:None}}>{t.postage_review()}</a>
                </div>
            }
            if choose {
                <div role="alert" class={Callout::WARNING}><p>{standing}</p></div>
            } else {
                <p>{standing}</p>
            }
            <div class={Addresses}>
                // A channel that keeps its buyers' addresses gives none here, and the page says so below.
                if ship_to.marketplace.is_some() || ship_to.blocked.is_none() {
                    <section class={Panel}>
                        <h2 class={PartTitle {}}>{t.postage_address_theirs(channel)}</h2>
                        if let Some(address) = &ship_to.marketplace {
                            <Lines address={address} />
                        } else {
                            <p class={Muted}>{t.postage_address_none(channel)}</p>
                        }
                    </section>
                }
                if let Some(correction) = correction {
                    <section class={Panel}>
                        <h2 class={PartTitle {}}>{t.postage_address_yours()}</h2>
                        <Lines address={&correction.ship_to} />
                        <p class={Muted}>{t.postage_address_since(&day(t, &correction.corrected_at))}</p>
                    </section>
                }
            </div>
            if let Some(blocked) = &ship_to.blocked {
                <div class={Callout::WARNING}>
                    <p>{recovery(t, &blocked.reason, &blocked.next_action)}</p>
                </div>
            } else if open && !screen.can_manage {
                <p class={Callout::WARNING}>{t.postage_address_ask()}</p>
            } else if open {
                if ship_to.state.undecided() {
                    <div class={Actions}>
                        if ship_to.marketplace.is_some() {
                            <form method="post" action={here()}>
                                <input type="hidden" name={f.attempt} value={&screen.back}>
                                <input type="hidden" name={f.revision} value={revision}>
                                <input type="hidden" name={f.basis} value={basis}>
                                <button
                                    class={Button {variant:ButtonVariant::Primary,size:ButtonSize::Md}}
                                    type="submit"
                                    name={f.step}
                                    value="marketplace"
                                >
                                    {t.postage_address_use_theirs(channel)}
                                </button>
                            </form>
                        }
                        if let Some(correction) = correction {
                            <form method="post" action={here()}>
                                <Kept address={&correction.ship_to} />
                                <input type="hidden" name={f.attempt} value={&screen.keep}>
                                <input type="hidden" name={f.revision} value={revision}>
                                <input type="hidden" name={f.basis} value={basis}>
                                <button
                                    class={Button {variant:ButtonVariant::Secondary,size:ButtonSize::Md}}
                                    type="submit"
                                    name={f.step}
                                    value="save"
                                >
                                    {t.postage_address_keep()}
                                </button>
                            </form>
                        }
                    </div>
                }
                <form id={ShipToFormId} class={Panel} method="post" action={here()}>
                    <h2 class={PartTitle {}}>{heading}</h2>
                    <p class={Muted}>{t.postage_address_help(channel)}</p>
                    <FormFields>
                        // This is a buyer's address: the browser must not offer the seller's own
                        // for it, nor keep it to offer elsewhere.
                        for (label, name, value, required, hint) in fields {
                            <FormField
                                label={label}
                                name={name}
                                value={value}
                                kind={Kind::Text}
                                auto="off"
                                required={required}
                                hint={hint}
                                errors={&errors}
                            />
                        }
                    </FormFields>
                    <input type="hidden" name={f.attempt} value={&input.attempt}>
                    <input type="hidden" name={f.revision} value={revision}>
                    <input type="hidden" name={f.basis} value={basis}>
                    <div class={Actions}>
                        <button
                            class={Button {variant:ButtonVariant::Primary,size:ButtonSize::Md}}
                            type="submit"
                            name={f.step}
                            value="save"
                        >
                            {t.postage_address_save()}
                        </button>
                    </div>
                </form>
                if ship_to.state == Standing::Corrected && ship_to.marketplace.is_some() {
                    <form method="post" action={here()}>
                        <input type="hidden" name={f.attempt} value={&screen.back}>
                        <input type="hidden" name={f.revision} value={revision}>
                        <input type="hidden" name={f.basis} value={basis}>
                        <button
                            class={Button {variant:ButtonVariant::Secondary,size:ButtonSize::Md}}
                            type="submit"
                            name={f.step}
                            value="marketplace"
                        >
                            {t.postage_address_use_theirs(channel)}
                        </button>
                    </form>
                }
            }
        </section>
    }
}

/// An address as a label prints it, one line each.
#[component(css = ShipToPage)]
fn Lines<'a>(address: &'a Address) -> impl Render {
    html! {
        <address class={Written}>
            for line in address.lines() { <span>{line}</span> }
        </address>
    }
}

/// The correction's own fields, sent again as they are to keep it.
#[component(css = ShipToPage)]
fn Kept<'a>(address: &'a Address) -> impl Render {
    let f = AddressInput::FIELDS;
    html! {
        <input type="hidden" name={f.name} value={&address.name}>
        <input type="hidden" name={f.line1} value={&address.line1}>
        <input type="hidden" name={f.line2} value={address.line2.as_deref().unwrap_or_default()}>
        <input type="hidden" name={f.city} value={&address.city}>
        <input type="hidden" name={f.state} value={&address.state}>
        <input type="hidden" name={f.postal_code} value={&address.postal_code}>
    }
}
