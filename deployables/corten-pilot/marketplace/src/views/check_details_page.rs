//! The page after a first proof of an email or phone: what ended, the password to confirm or replace,
//! the details entered earlier with the page that corrects each, and the way on.
use corten::prelude::*;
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
    form_fields::{FormBody, FormField, FormFields, FormRefusal, Kind},
    on_public,
};
use crate::{
    api::PasswordStatus,
    app::{ACCOUNTS_VIEW, MEMBERSHIPS_VIEW, SECURITY_MANAGE, url},
    auth::Viewer,
    check_details::{CONFIRM, DetailsInput, DetailsScreen, REPLACE},
    text::Pilot,
};

/// The form that keeps the password.
#[derive(Id, Clone, Copy)]
pub struct ConfirmFormId;

/// The form that sets another one.
#[derive(Id, Clone, Copy)]
pub struct ReplaceFormId;

#[component]
pub fn CheckDetailsPage<'a>(p: Pilot, viewer: &'a Viewer, screen: &'a DetailsScreen) -> impl Render {
    let actor = &viewer.actor;
    let user = &screen.user;
    let contacts = user.contact_methods.iter().map(|method| method.value.as_str()).collect::<Vec<_>>().join(", ");
    let addresses = screen
        .addresses
        .iter()
        .map(|address| format!("{}, {}, {}", address.recipient_name, address.line1, address.city))
        .collect::<Vec<_>>()
        .join("; ");
    let members = screen
        .members
        .iter()
        .map(|member| {
            let named = member.user_display_name.as_deref().or(member.user_primary_email.as_deref());
            named.unwrap_or(&member.user_id)
        })
        .collect::<Vec<_>>()
        .join(", ");
    let onward = screen.onward();
    html! {
        <AccountHeader p={p} title={p.check_details_title()} description={p.check_details_about()} back={None} />
        <Alert variant={AlertVariant::Info} emphasis={AlertEmphasis::Soft}><p>{p.check_details_ended()}</p></Alert>
        match screen.password {
            PasswordStatus::NeedsConfirmation => <PasswordForms p={p} screen={screen} />,
            PasswordStatus::Active => {
                <Alert variant={AlertVariant::Success} emphasis={AlertEmphasis::Soft}>
                    <p>{p.check_details_password_ready()}</p>
                </Alert>
            }
            PasswordStatus::None => {}
        }
        <Section title={p.check_details_entered()}>
            <div class={Stack { gap: Gap::Md }}>
                <p>{p.check_details_entered_about()}</p>
                <FactList>
                    <WideFact name={p.check_details_name()} value={&user.display_name} />
                    if !contacts.is_empty() {
                        <WideFact name={p.check_details_contacts()} value={&contacts} />
                    }
                    if !addresses.is_empty() {
                        <WideFact name={p.check_details_addresses()} value={&addresses} />
                    }
                    if !members.is_empty() {
                        <WideFact name={p.check_details_members()} value={&members} />
                    }
                </FactList>
                <RecordActions>
                    if actor.can(SECURITY_MANAGE) {
                        <a class={outline()} href={url::Security::default()}>{p.check_details_change_name()}</a>
                    }
                    if actor.can(ACCOUNTS_VIEW) {
                        <a class={outline()} href={url::ShippingAddresses::default()}>{p.check_details_change_addresses()}</a>
                    }
                    if actor.can(MEMBERSHIPS_VIEW) {
                        <a class={outline()} href={url::Team::default()}>{p.check_details_change_team()}</a>
                    }
                </RecordActions>
                <p>
                    {p.check_details_contact_wrong()}
                    " "
                    <a href={&on_public("/contact")}>{p.check_details_support()}</a>
                </p>
            </div>
        </Section>
        <RecordActions><a class={outline()} href={&onward}>{p.check_details_continue()}</a></RecordActions>
    }
}

/// Keep the password by typing it once, or set another one.
#[component]
fn PasswordForms<'a>(p: Pilot, screen: &'a DetailsScreen) -> impl Render {
    let f = DetailsInput::FIELDS;
    let confirm = screen.confirm.within(ConfirmFormId);
    let replace = screen.replace.within(ReplaceFormId);
    let action = url::CheckDetails { back: screen.back.clone() };
    html! {
        <Section title={p.check_details_password()}>
            <div class={Stack { gap: Gap::Lg }}>
                <p>{p.check_details_password_about()}</p>
                <form id={ConfirmFormId} class={Stack { gap: Gap::Md }} method="post" action={&action}>
                    <input type="hidden" name={f.intent} value={CONFIRM}>
                    <FormRefusal errors={&screen.confirm} />
                    <FormBody held={false}>
                        <FormFields>
                            <FormField
                                label={p.check_details_password_yours()}
                                name={f.password}
                                value=""
                                kind={Kind::Password { refused: screen.confirm.has(f.password) }}
                                auto="current-password"
                                required={true}
                                hint={None}
                                errors={&confirm}
                            />
                        </FormFields>
                        <RecordActions>
                            <button class={primary()} type="submit">{p.check_details_password_keep()}</button>
                        </RecordActions>
                    </FormBody>
                </form>
                <form id={ReplaceFormId} class={Stack { gap: Gap::Md }} method="post" action={&action}>
                    <input type="hidden" name={f.intent} value={REPLACE}>
                    <FormRefusal errors={&screen.replace} />
                    <FormBody held={false}>
                        <FormFields>
                            <FormField
                                label={p.check_details_password_new()}
                                name={f.new_password}
                                value=""
                                kind={Kind::Password { refused: screen.replace.has(f.new_password) }}
                                auto="new-password"
                                required={true}
                                hint={Some(p.sign_in_new_password_hint())}
                                errors={&replace}
                            />
                        </FormFields>
                        <RecordActions>
                            <button class={outline()} type="submit">{p.check_details_password_set()}</button>
                        </RecordActions>
                    </FormBody>
                </form>
            </div>
        </Section>
    }
}
