//! A return label for one shipped sales-channel order (Fulfillment's channel postage
//! `return-label`). Without an order it asks for the order's number. With one it lists the return
//! labels the order has, each with how it stands and what can be done with it, and below them either
//! the form for the buyer's address, the price to confirm, or why no other can be bought. Every form
//! works without a script.
use corten::{form::HintId, prelude::*};
use platform::{
    buttons::{outline, primary},
    callout::Callout,
    heading::{BackLink, HeadStack, PageTitle, PartTitle},
    ui::{field::Field, input::Input},
};

use super::{
    Fold,
    channels_page::provider_word,
    form_fields::{FormField, FormFields, Kind},
    postage_page::dollars,
};
use crate::{
    app::url,
    batch_documents::Address,
    return_label::{Found, LabelState, OrderScreen, ReturnInput, ReturnLabel, Review, Said, Screen},
    text::{ChannelsMsg, Pilot, pilot},
};

/// The form that takes the buyer's address.
#[derive(Id, Clone, Copy)]
pub struct ReturnAddressId;

/// The order number asked for.
#[derive(Id)]
struct ReturnNumberId;

fn recovery(t: Pilot, said: &Said) -> String {
    t.postage_recovery(pilot::PostageRecovery { reason: &said.reason, action: &said.next_action }).to_string()
}

#[component(css)]
pub fn ReturnLabelPage<'a>(t: Pilot, c: ChannelsMsg, screen: &'a Screen) -> impl Render {
    html! {
        <section class={Page}>
            <header class={HeadStack {}}>
                <BackLink href={&url::Postage{batch:None}.href()} label={t.postage_address_back()} />
                <h1 class={PageTitle {}}>{t.postage_return_title()}</h1>
                if let Screen::Order(order) = screen {
                    <p class={Order}>{t.postage_order(&order.returns.external_order_reference)}</p>
                }
            </header>
            match screen {
                Screen::Ask { number, missing, several } => {
                    <Ask t={t} c={c} number={number} missing={*missing} several={several} />
                }
                Screen::Order(order) => { <OrderReturns t={t} c={c} screen={order} /> }
            }
        </section>
    }
}

#[component(css = ReturnLabelPage)]
fn Ask<'a>(t: Pilot, c: ChannelsMsg, number: &'a str, missing: bool, several: &'a [Found]) -> impl Render {
    html! {
        <p>{t.postage_return_ask()}</p>
        if missing {
            <div role="alert" class={Callout::WARNING}><p>{t.postage_return_not_found(number)}</p></div>
        }
        if !several.is_empty() {
            <section class={Panel}>
                <h2 class={PartTitle {}}>{t.postage_return_which()}</h2>
                for order in several {
                    <a href={url::ReturnLabel{order:Some(&order.record_id),number:None}}>
                        {t.postage_return_on(pilot::PostageReturnOn{reference:&order.external_order_reference,channel:provider_word(c,&order.provider_key)})}
                    </a>
                }
            </section>
        }
        <form class={Panel} method="get" action={url::ReturnLabel{order:None,number:None}}>
            <Field id={ReturnNumberId} label={t.postage_return_number()} hint={t.postage_return_number_hint()} error="">
                <input
                    id={ReturnNumberId}
                    class={Input {}}
                    type="text"
                    name="number"
                    value={number}
                    maxlength="128"
                    autocomplete="off"
                    aria-describedby={HintId(&ReturnNumberId)}
                    required
                >
            </Field>
            <div class={Actions}><button class={primary()} type="submit">{t.postage_return_find()}</button></div>
        </form>
    }
}

#[component(css = ReturnLabelPage)]
fn OrderReturns<'a>(t: Pilot, c: ChannelsMsg, screen: &'a OrderScreen) -> impl Render {
    let returns = &screen.returns;
    let channel = provider_word(c, &returns.provider_key);
    let here = || url::ReturnLabel { order: Some(&returns.record_id), number: None };
    html! {
        if let Some(notice) = &screen.notice {
            <div role="alert" class={Callout::WARNING} tabindex="-1" autofocus><p>{notice}</p></div>
        } else if let Some(said) = &returns.not_bought {
            <div role="alert" class={Callout::WARNING} tabindex="-1" autofocus><p>{recovery(t, said)}</p></div>
        }
        if !returns.labels.is_empty() {
            <section class={Panel}>
                <h2 class={PartTitle {}}>{t.postage_return_labels()}</h2>
                <ul class={Labels}>
                    for label in &returns.labels {
                        <li>
                            <LabelRow
                                t={t}
                                channel={channel}
                                label={label}
                                record={&returns.record_id}
                                can_manage={screen.can_manage}
                            />
                        </li>
                    }
                </ul>
            </section>
        }
        if screen.unanswered {
            <div role="alert" class={Callout::WARNING}><p>{t.postage_return_unconfirmed()}</p></div>
            <form method="post" action={here()}>
                <Confirmation form={&screen.form} digest={&screen.form.digest} cents={screen.form.cents.clone()} />
                <button class={primary()} type="submit" name={ReturnInput::FIELDS.step} value="buy">
                    {t.postage_another_try_again()}
                </button>
            </form>
        } else if let Some(review) = &screen.review {
            <Confirm t={t} review={review} form={&screen.form} record={&returns.record_id} />
        } else if !returns.can_review {
            if let Some(blocked) = &returns.blocked { <p>{recovery(t, blocked)}</p> }
        } else if !screen.can_manage {
            <p class={Callout::WARNING}>{t.postage_return_ask_owner()}</p>
        } else {
            <AddressForm t={t} channel={channel} screen={screen} />
        }
    }
}

/// One return label: its price and how it stands, then what the seller can do with it.
#[component(css = ReturnLabelPage)]
fn LabelRow<'a>(t: Pilot, channel: &'a str, label: &'a ReturnLabel, record: &'a str, can_manage: bool) -> impl Render {
    let f = ReturnInput::FIELDS;
    let here = || url::ReturnLabel { order: Some(record), number: None };
    let state = match label.state {
        LabelState::Buying => t.postage_state_buying(),
        LabelState::Checking => t.postage_state_checking(),
        LabelState::Bought | LabelState::Refused => t.postage_state_bought(),
        LabelState::Voiding => t.postage_return_voiding(),
        LabelState::Refunding | LabelState::Refunded | LabelState::Voided => t.postage_return_voided(),
    };
    let price = dollars(t, label.amount_cents);
    html! {
        <strong>{t.postage_return_line(pilot::PostageReturnLine { price: &price, state })}</strong>
        if label.test_label { <strong class={Test}>{t.postage_docs_test_label()}</strong> }
        if let Some(note) = &label.note { <p>{note}</p> }
        if let Some(number) = &label.tracking_number {
            <p>{t.postage_tracking(number)}</p>
            <p class={Muted}>{t.postage_return_tracking_note(channel)}</p>
        }
        <div class={Actions}>
            if let Some(href) = &label.label_url {
                <a class={primary()} href={href} target="_blank" rel="noopener">{t.postage_open_label()}</a>
            }
            if can_manage && label.can_check {
                <form method="post" action={here()}>
                    <input type="hidden" name={f.label} value={&label.id}>
                    <button class={outline()} type="submit" name={f.step} value="check">{t.postage_check()}</button>
                </form>
            }
        </div>
        if can_manage && label.can_void {
            <Fold title={t.postage_docs_void()} note={None} open={false}>
                <div class={Body}>
                    <p class={Muted}>
                        {if label.test_label { t.postage_docs_void_hint_test() } else { t.postage_return_void_hint() }}
                    </p>
                    <form method="post" action={here()}>
                        <input type="hidden" name={f.label} value={&label.id}>
                        <button class={outline()} type="submit" name={f.step} value="void">
                            {t.postage_docs_void_confirm()}
                        </button>
                    </form>
                </div>
            </Fold>
        }
    }
}

/// Where the buyer sends the order from. The marketplace no longer gives the address once an order
/// shipped, so the seller enters it.
#[component(css = ReturnLabelPage)]
fn AddressForm<'a>(t: Pilot, channel: &'a str, screen: &'a OrderScreen) -> impl Render {
    let f = ReturnInput::FIELDS;
    let (returns, input) = (&screen.returns, &screen.form);
    let errors = screen.errors.within(ReturnAddressId);
    let fields = [
        (t.postage_address_name(), f.name, &input.name, true, None),
        (t.postage_address_line1(), f.line1, &input.line1, true, None),
        (t.postage_address_line2(), f.line2, &input.line2, false, None),
        (t.postage_address_city(), f.city, &input.city, true, None),
        (t.postage_address_state(), f.state, &input.state, true, Some(t.postage_address_state_hint())),
        (t.postage_address_zip(), f.postal_code, &input.postal_code, true, None),
    ];
    html! {
        <form
            id={ReturnAddressId}
            class={Panel}
            method="post"
            action={url::ReturnLabel { order: Some(&returns.record_id), number: None }}
        >
            <h2 class={PartTitle {}}>{t.postage_return_from()}</h2>
            <p class={Muted}>{t.postage_return_from_help(channel)}</p>
            <FormFields>
                // This is a buyer's address: the browser must not offer the seller's own for it, nor
                // keep it to offer elsewhere.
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
            if let Some(to) = &returns.to {
                <div>
                    <p>{t.postage_return_to()}</p>
                    <Written address={to} />
                </div>
            }
            <div class={Actions}>
                <button class={primary()} type="submit" name={f.step} value="review">{t.postage_return_review()}</button>
            </div>
        </form>
    }
}

/// The price of one return label, both addresses and what to know, with the one button that buys it.
#[component(css = ReturnLabelPage)]
fn Confirm<'a>(t: Pilot, review: &'a Review, form: &'a ReturnInput, record: &'a str) -> impl Render {
    let price = dollars(t, review.amount_cents);
    let funding = match (review.funding.kind.as_str(), review.funding.balance_after_cents) {
        ("test", _) => Some(t.postage_test_funding().to_owned()),
        ("wallet", Some(after)) if after >= 0 => Some(t.postage_balance_after(&dollars(t, after)).to_string()),
        _ => None,
    };
    html! {
        <section class={Panel}>
            <h2 class={PartTitle {}}>{t.postage_return_price(&price)}</h2>
            if let Some(funding) = &funding { <p>{funding}</p> }
            <div class={Addresses}>
                <div>
                    <p class={Muted}>{t.postage_return_from()}</p>
                    <Written address={&review.from} />
                </div>
                <div>
                    <p class={Muted}>{t.postage_return_to()}</p>
                    <Written address={&review.to} />
                </div>
            </div>
            <ul class={Notes}>for note in &review.notes { <li>{note}</li> }</ul>
            if let Some(blocker) = &review.blocker {
                <div role="alert" class={Callout::WARNING}><p>{recovery(t, blocker)}</p></div>
            }
            <div class={Actions}>
                if review.can_buy {
                    <form method="post" action={url::ReturnLabel { order: Some(record), number: None }}>
                        <Confirmation form={form} digest={&review.digest} cents={review.amount_cents.to_string()} />
                        <button class={primary()} type="submit" name={ReturnInput::FIELDS.step} value="buy">
                            {t.postage_return_buy(&price)}
                        </button>
                    </form>
                }
                <a href={url::ReturnLabel { order: Some(record), number: None }}>{t.postage_return_start_over()}</a>
            </div>
        </section>
    }
}

/// Exactly what was reviewed, and the attempt that names its confirmation.
#[component(css = ReturnLabelPage)]
fn Confirmation<'a>(form: &'a ReturnInput, digest: &'a str, cents: String) -> impl Render {
    let f = ReturnInput::FIELDS;
    html! {
        <input type="hidden" name={f.attempt} value={&form.attempt}>
        <input type="hidden" name={f.digest} value={digest}>
        <input type="hidden" name={f.cents} value={cents}>
        <input type="hidden" name={f.name} value={&form.name}>
        <input type="hidden" name={f.line1} value={&form.line1}>
        <input type="hidden" name={f.line2} value={&form.line2}>
        <input type="hidden" name={f.city} value={&form.city}>
        <input type="hidden" name={f.state} value={&form.state}>
        <input type="hidden" name={f.postal_code} value={&form.postal_code}>
    }
}

/// An address as a label prints it, one line each.
#[component(css = ReturnLabelPage)]
fn Written<'a>(address: &'a Address) -> impl Render {
    html! {
        <address class={WrittenLines}>for line in address.lines() { <span>{line}</span> }</address>
    }
}
