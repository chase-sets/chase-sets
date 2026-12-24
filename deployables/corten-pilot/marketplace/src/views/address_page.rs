//! The shipping addresses page (Identity's `ShippingAddressPage`): what the last write did, adding an
//! address, and every saved one as a card with its three changes: Edit address (its form, folded),
//! Make default and Remove (a dialog that asks first; Identity archives it). Adding is folded once
//! there is an address to show, and a refused form is drawn open again. An address the API suggests
//! instead is a choice in the form: two buttons that send it again, in a new attempt, with the choice.
use corten::{prelude::*, view::AttrValue};
use platform::{
    buttons::{destructive, ghost, outline, primary},
    section::PageHeader,
    ui::{
        alert::{Alert, AlertEmphasis, AlertVariant},
        badge::{Badge, BadgeEmphasis, BadgeTone},
        checkbox::Checkbox,
        dialog::{Dialog, DialogFooter, DialogHeader, DialogSize},
    },
};

use super::{
    fold::Fold,
    form_fields::{FormChoice, FormField, FormFields, FormGroup, Kind},
    place_lines::{PlaceLines, UNITED_STATES, country_name, written},
    record_card::{RecordCard, RecordList},
};
use crate::{
    addresses::{AddressInput, AddressScreen, Draft, Place, Said, Which},
    api::{AccountAction, ShippingAddress, SuggestedAddress},
    app::url,
    text::{AddressesMsg, Pilot},
};

/// The add form: a refused add draws it again.
#[derive(Id, Clone, Copy)]
pub struct AddFormId;

/// An address's form.
#[derive(Id, Clone, Copy)]
pub struct AddressFormId<'a>(pub &'a str);

/// The dialog an address's Remove opens.
#[derive(Id)]
pub struct RemoveDialogId<'a>(pub &'a str);

/// An address's lines as its card shows them.
fn lines(p: Pilot, a: &ShippingAddress) -> Vec<String> {
    let place = (a.city.as_str(), a.state.as_str(), a.postal_code.as_str());
    written(&a.recipient_name, a.company.as_deref(), &a.line1, a.line2.as_deref(), place, country_name(p, &a.country))
}

/// An address as one line (the suggestion's, and what was entered).
fn one_line(parts: [Option<&str>; 6]) -> String {
    parts.into_iter().flatten().filter(|p| !p.trim().is_empty()).collect::<Vec<_>>().join(", ")
}

fn suggested_line(s: &SuggestedAddress) -> String {
    one_line([Some(&s.line1), s.line2.as_deref(), Some(&s.city), Some(&s.state), Some(&s.postal_code), Some(&s.country)])
}

fn entered_line(i: &AddressInput) -> String {
    one_line([Some(&i.line1), Some(&i.line2), Some(&i.city), Some(&i.state), Some(&i.postal_code), Some(&i.country)])
}

/// The page.
#[component(css)]
pub fn AddressPage<'a>(t: AddressesMsg, p: Pilot, screen: &'a AddressScreen) -> impl Render {
    let draft_for = |form: Which, fresh: AddressInput| match &screen.posted {
        Some((which, draft)) if *which == form => (draft.clone(), true),
        _ => (Draft::new(fresh), false),
    };
    let (add, add_refused) = draft_for(Which::Create, AddressInput::blank());
    let cards: Vec<_> = screen
        .addresses
        .iter()
        .map(|address| {
            let which = Which::Update(address.shipping_address_id.clone());
            (address, draft_for(which, AddressInput::of(address)))
        })
        .collect();
    let first = cards.is_empty() && !screen.pending;
    let held = screen.said.holds(AccountAction::Create, None);
    let back = url::AccountHome::default().href();
    html! {
        <div class={Header}>
            <PageHeader
                eyebrow={t.page_account()}
                title={t.page_shipping_addresses()}
                description={t.page_manage_reusable_destinations()}
            />
            <a class={outline()} href={&back}>{t.page_back_to_account()}</a>
        </div>
        <LastWrite t={t} p={p} said={&screen.said} />
        if screen.pending {
            <Alert variant={AlertVariant::Info} emphasis={AlertEmphasis::Soft}><p>{t.route_addresses_updating()}</p></Alert>
        }
        // The first address is the only thing to do here; after that, adding one more is not.
        <Fold
            title={t.page_add_shipping_address()}
            note={first.then(|| t.page_no_saved_addresses_description())}
            open={first || add_refused}
        >
            <AddressForm
                t={t}
                p={p}
                id={AddFormId}
                action={url::ShippingAddresses::default()}
                draft={&add}
                adds={Some(!first)}
                held={held}
            />
        </Fold>
        if !cards.is_empty() {
            <RecordList id="saved-addresses" title={t.page_saved_addresses()}>
                for (address, (draft, refused)) in &cards {
                    <AddressCard
                        t={t}
                        p={p}
                        address={address}
                        draft={draft}
                        refused={*refused}
                        said={&screen.said}
                        others={cards.len() > 1}
                    />
                }
            </RecordList>
        }
    }
}

/// What the last write did, read first when the page comes back from one.
#[component(css = AddressPage)]
fn LastWrite<'a>(t: AddressesMsg, p: Pilot, said: &'a Said) -> impl Render {
    let (variant, text) = match said {
        Said::Editing => (AlertVariant::Neutral, None),
        Said::Saved => (AlertVariant::Success, Some(t.manage_state_succeeded())),
        Said::NotSaved => (AlertVariant::Destructive, Some(t.manage_state_failed_safe())),
        Said::NotFound => (AlertVariant::Warning, Some(t.manage_state_not_found())),
        Said::Conflict => (AlertVariant::Warning, Some(t.manage_state_conflict())),
        Said::Unconfirmed { .. } => (AlertVariant::Warning, Some(t.manage_state_ambiguous())),
        Said::Denied => (AlertVariant::Destructive, Some(t.manage_state_route_denied())),
    };
    let again = match said {
        Said::Unconfirmed { attempt, action, target } => Some(
            url::ShippingAddresses {
                place: Place { check: Some(attempt.clone()), action: Some(*action), target: target.clone(), ..Place::default() },
            }
            .href(),
        ),
        _ => None,
    };
    html! {
        if let Some(text) = text {
            <div class={Status} tabindex="-1" autofocus>
                <Alert variant={variant} emphasis={AlertEmphasis::Soft}>
                    <strong>{text}</strong>
                    if let Some(again) = &again {
                        <p><a href={again}>{p.addresses_check()}</a></p>
                    }
                </Alert>
            </div>
        }
    }
}

/// The add form or an address's own: where it goes, then what is optional, then Save, or, when the
/// API suggested another address, the choice between the two. `adds` is an address being added, and
/// whether there is another whose default it may take.
#[component(css = AddressPage)]
fn AddressForm<'a, I: Id + Copy + AttrValue, A: AttrValue>(
    t: AddressesMsg,
    p: Pilot,
    id: I,
    action: A,
    draft: &'a Draft,
    adds: Option<bool>,
    held: bool,
) -> impl Render {
    let f = AddressInput::FIELDS;
    let (i, e) = (&draft.input, draft.errors.within(id));
    let address = [
        (t.page_recipient_name(), f.name, &i.name, "name", true, None),
        (t.page_address_line1(), f.line1, &i.line1, "address-line1", true, Some(p.addresses_line1_hint())),
        (t.page_address_line2(), f.line2, &i.line2, "address-line2", false, None),
        (t.page_city(), f.city, &i.city, "address-level2", true, None),
        (t.page_state(), f.state, &i.state, "address-level1", true, None),
        (t.page_postal_code(), f.postal_code, &i.postal_code, "postal-code", true, None),
    ];
    let optional = [
        (t.page_label(), f.label, &i.label, Kind::Text, "off", Some(p.addresses_label_hint())),
        (t.page_company(), f.company, &i.company, Kind::Text, "organization", None),
        (t.page_phone(), f.phone, &i.phone, Kind::Tel, "tel", None),
        (t.page_email(), f.email, &i.email, Kind::Email, "email", None),
    ];
    // An address saved for another country keeps it until the reader changes it.
    let country = i.country.trim();
    let abroad = !country.is_empty() && !country.eq_ignore_ascii_case(UNITED_STATES);
    html! {
        <form id={id} class={Form} method="post" action={action}>
            {SubmitKey::field(f.attempt)}
            // Read first when the page comes back refused. A refused field takes focus itself.
            if draft.errors.form().is_some() {
                <div tabindex="-1" autofocus>{draft.errors.form_message()}</div>
            }
            <fieldset class={Controls} disabled={held}>
                <FormFields>
                    for (label, name, value, auto, required, hint) in address {
                        <FormField
                            label={label}
                            name={name}
                            value={value}
                            kind={Kind::Text}
                            auto={auto}
                            required={required}
                            hint={hint}
                            errors={&e}
                        />
                    }
                    <FormChoice label={t.page_country()} name={f.country} auto="country" errors={&e}>
                        <option value={UNITED_STATES} selected={!abroad}>{p.addresses_united_states()}</option>
                        if abroad {
                            <option value={country} selected>{country}</option>
                        }
                    </FormChoice>
                </FormFields>
                <FormGroup title={p.addresses_optional()}>
                    for (label, name, value, kind, auto, hint) in optional {
                        <FormField
                            label={label}
                            name={name}
                            value={value}
                            kind={kind}
                            auto={auto}
                            required={false}
                            hint={hint}
                            errors={&e}
                        />
                    }
                </FormGroup>
                if adds == Some(true) {
                    <Checkbox label={t.page_make_default()}>
                        <input type="checkbox" name={f.make_default} value="true" checked={i.make_default == "true"}>
                    </Checkbox>
                }
                if let Some(suggested) = &draft.suggested {
                    <div tabindex="-1" autofocus>
                        <Alert variant={AlertVariant::Warning} emphasis={AlertEmphasis::Soft}>
                            <strong>{t.manage_address_choice()}</strong>
                            <dl class={Choice}>
                                <dt>{p.addresses_suggested()}</dt>
                                <dd>{suggested_line(suggested)}</dd>
                                <dt>{p.addresses_entered()}</dt>
                                <dd>{entered_line(i)}</dd>
                            </dl>
                            <div class={Actions}>
                                <button class={primary()} type="submit" name={f.decision} value="accept-suggested">
                                    {t.manage_accept_suggested()}
                                </button>
                                <button class={outline()} type="submit" name={f.decision} value="keep-original">
                                    {t.manage_keep_original()}
                                </button>
                            </div>
                        </Alert>
                    </div>
                } else {
                    <div class={Actions}>
                        <button class={primary()} type="submit">
                            {if adds.is_some() { t.page_save_address() } else { p.addresses_save_changes() }}
                        </button>
                    </div>
                }
            </fieldset>
        </form>
    }
}

/// One saved address: its label, Default, its lines and its changes. `others` is whether another
/// address takes over as the default when this one is removed.
#[component(css = AddressPage)]
fn AddressCard<'a>(
    t: AddressesMsg,
    p: Pilot,
    address: &'a ShippingAddress,
    draft: &'a Draft,
    refused: bool,
    said: &'a Said,
    others: bool,
) -> impl Render {
    let id = address.shipping_address_id.as_str();
    let name = address.label.as_deref().filter(|l| !l.trim().is_empty()).unwrap_or(&address.recipient_name);
    let (title, text) = (format!("address-{id}-remove-title"), format!("address-{id}-remove-text"));
    let attempt = AddressInput::FIELDS.attempt;
    let badge = html! {
        if address.is_default {
            <span class={Badge { tone: BadgeTone::Success, emphasis: BadgeEmphasis::Soft }}>{t.page_default_badge()}</span>
        }
    };
    html! {
        <RecordCard name={name} retired={false} badges={badge}>
            <PlaceLines lines={lines(p, address)} />
            <div class={Actions}>
                if !address.is_default {
                    <form method="post" action={url::AddressDefault { id }}>
                        {SubmitKey::field(attempt)}
                        <button
                            class={outline()}
                            type="submit"
                            disabled={said.holds(AccountAction::Default, Some(id))}
                        >
                            {t.page_set_default()}
                        </button>
                    </form>
                }
                <button class={outline()} type="button" command="show-modal" commandfor={RemoveDialogId(id)}>
                    {t.page_archive()}
                </button>
            </div>
            <Fold title={t.page_update_address()} note={None} open={refused}>
                <AddressForm
                    t={t}
                    p={p}
                    id={AddressFormId(id)}
                    action={url::AddressUpdate { id }}
                    draft={draft}
                    adds={None}
                    held={said.holds(AccountAction::Update, Some(id))}
                />
            </Fold>
            <dialog
                id={RemoveDialogId(id)}
                class={Dialog { size: DialogSize::Sm }}
                aria-labelledby={&title}
                aria-describedby={&text}
            >
                <div class={DialogHeader {}}><h2 id={&title}>{p.addresses_remove_title()}</h2></div>
                <p id={&text}>
                    {t.page_archive_confirm_description()}
                    if address.is_default && others {
                        " " {p.addresses_remove_default()}
                    }
                </p>
                <form method="post" action={url::AddressArchive { id }}>
                    {SubmitKey::field(attempt)}
                    <div class={DialogFooter {}}>
                        <button class={ghost()} type="button" command="close" commandfor={RemoveDialogId(id)}>
                            {p.addresses_cancel()}
                        </button>
                        <button
                            class={destructive()}
                            type="submit"
                            disabled={said.holds(AccountAction::Archive, Some(id))}
                        >
                            {t.page_archive()}
                        </button>
                    </div>
                </form>
            </dialog>
        </RecordCard>
    }
}
