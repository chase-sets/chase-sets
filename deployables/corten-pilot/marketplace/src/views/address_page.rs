//! The shipping addresses page (Identity's `ShippingAddressPage`): what the last write did, adding an
//! address, and every saved one as a card with its three changes: Edit address (its form, folded),
//! Make default and Remove (a dialog that asks first; Identity archives it). Adding is folded once
//! there is an address to show, and a refused form is drawn open again. An address the API suggests
//! instead is a choice in the form: two buttons that send it again, in a new attempt, with the choice.
use corten::{prelude::*, view::AttrValue};
use platform::{
    buttons::{outline, primary},
    ui::{
        alert::{Alert, AlertEmphasis, AlertVariant},
        badge::{Badge, BadgeEmphasis, BadgeTone},
        checkbox::Checkbox,
    },
};

use super::{
    account_frame::{AccountHeader, AskFirst, ConfirmDialog, LastWrite, RecordActions, outcome},
    fold::Fold,
    form_fields::{FormBody, FormChoice, FormField, FormFields, FormGroup, FormRefusal, Kind},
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
    // Whoever may read the addresses may open the account's own page: both need `accounts.view`.
    let back = (url::AccountHome::default().href(), t.page_back_to_account());
    let again = match &screen.said {
        Said::Unconfirmed { attempt, action, target } => Some(
            url::ShippingAddresses {
                place: Place { check: Some(attempt.clone()), action: Some(*action), target: target.clone(), ..Place::default() },
            }
            .href(),
        ),
        _ => None,
    };
    html! {
        <AccountHeader
            p={p}
            title={t.page_shipping_addresses()}
            description={t.page_manage_reusable_destinations()}
            back={Some(back)}
        />
        <LastWrite
            p={p}
            outcome={outcome(&screen.said, t, None)}
            again={again}
            pending={screen.pending.then(|| t.route_addresses_updating())}
        />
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
            <RecordList id="saved-addresses" title={t.page_saved_addresses()} about={None}>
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
            <FormRefusal errors={&draft.errors} />
            <FormBody held={held}>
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
                            <RecordActions>
                                <button class={primary()} type="submit" name={f.decision} value="accept-suggested">
                                    {t.manage_accept_suggested()}
                                </button>
                                <button class={outline()} type="submit" name={f.decision} value="keep-original">
                                    {t.manage_keep_original()}
                                </button>
                            </RecordActions>
                        </Alert>
                    </div>
                } else {
                    <RecordActions>
                        <button class={primary()} type="submit">
                            {if adds.is_some() { t.page_save_address() } else { p.addresses_save_changes() }}
                        </button>
                    </RecordActions>
                }
            </FormBody>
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
    let dialog = format!("remove-address-dialog-{id}");
    let mut text = t.page_archive_confirm_description().to_owned();
    if address.is_default && others {
        text = format!("{text} {}", p.addresses_remove_default());
    }
    let attempt = AddressInput::FIELDS.attempt;
    let badge = html! {
        if address.is_default {
            <span class={Badge { tone: BadgeTone::Success, emphasis: BadgeEmphasis::Soft }}>{t.page_default_badge()}</span>
        }
    };
    html! {
        <RecordCard name={name} retired={false} badges={badge}>
            <PlaceLines lines={lines(p, address)} />
            if !address.is_default {
                <RecordActions>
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
                </RecordActions>
            }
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
            <RecordActions>
                <AskFirst id={&dialog} label={t.page_archive()} removes={true} />
            </RecordActions>
            <ConfirmDialog
                p={p}
                id={&dialog}
                title={p.addresses_remove_title()}
                text={&text}
                action={url::AddressArchive { id }}
                confirm={t.page_archive()}
                held={said.holds(AccountAction::Archive, Some(id))}
            >
                {SubmitKey::field(attempt)}
            </ConfirmDialog>
        </RecordCard>
    }
}
