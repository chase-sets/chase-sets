//! The account's own page (Identity's `AccountProfilePage`): the marketplace name with its badges and
//! who is signed in; a warning when the account is not active; what the last write did; the account's
//! names, a form for who may change them; and the way to each of the account's other pages the reader
//! may open, with what it is for.
use corten::prelude::*;
use platform::{
    buttons::primary,
    heading::PartTitle,
    section::Section,
    ui::{
        alert::{Alert, AlertEmphasis, AlertVariant},
        badge::{Badge, BadgeEmphasis, BadgeTone},
        stack::{Cluster, Gap, Stack},
    },
};

use super::{
    account_frame::{AccountHeader, Fact, FactList, LastWrite, RecordActions, outcome, role_name},
    form_fields::{FormBody, FormField, FormFields, FormRefusal, Kind},
    on_public,
};
use crate::{
    account_home::{AccountScreen, Draft, Place, ProfileInput},
    addresses::Said,
    api::ActorDisplay,
    app::{ACCOUNTS_MANAGE, LISTINGS_VIEW, MEMBERSHIPS_VIEW, ORDERS_VIEW, SECURITY_MANAGE, VIEW, url},
    auth::Viewer,
    text::{AccountHomeMsg, Pilot, pilot::AccountPagesHomeSignedIn},
};

/// The profile form: a refused update draws it again.
#[derive(Id, Clone, Copy)]
pub struct ProfileFormId;

/// An unknown machine value as Identity shows it (`humanizeMachineToken`), when it is a plain
/// token (`safeMachineToken`): `new-thing` is "New Thing".
pub(super) fn humanized(value: &str) -> Option<String> {
    let token = !value.is_empty()
        && value.len() <= 40
        && value.split('-').all(|part| !part.is_empty() && part.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit()));
    token.then(|| {
        value
            .split('-')
            .map(|part| {
                let mut chars = part.chars();
                chars.next().map(|c| c.to_ascii_uppercase().to_string() + chars.as_str()).unwrap_or_default()
            })
            .collect::<Vec<_>>()
            .join(" ")
    })
}

/// The account badges marketplace shows (`AccountBadgeList`): the known ones, in the order the
/// account has them, a founding account's with its number.
fn badges(t: AccountHomeMsg, badges: &[String], founder: Option<u32>) -> Vec<String> {
    badges
        .iter()
        .filter_map(|badge| match badge.as_str() {
            "founding-account" => Some(match founder {
                Some(n) if n > 0 => format!("{} #{n:03}", t.badges_founding_account()),
                _ => t.badges_founding_account().to_owned(),
            }),
            "manual-payout-review" => Some(t.badges_manual_payout_review().to_owned()),
            "trusted-seller" => Some(t.badges_trusted_seller().to_owned()),
            _ => None,
        })
        .collect()
}

/// Who is signed in and as what, or nothing to say when that could not be read.
fn signed_in(p: Pilot, actor: Option<&ActorDisplay>) -> Option<String> {
    let actor = actor?;
    let user = actor.user.display_name.as_deref().or(actor.user.primary_email.as_deref())?;
    Some(match actor.membership.role_key.as_str() {
        "" => p.account_pages_home_signed_in_user(user).to_string(),
        role => p.account_pages_home_signed_in(AccountPagesHomeSignedIn { user, role: &role_name(p, role) }).to_string(),
    })
}

/// The pages of the account the reader may open: each one's address, name and what it is for.
fn pages(p: Pilot, viewer: &Viewer) -> Vec<(String, &'static str, &'static str)> {
    let actor = &viewer.actor;
    let all = [
        // A phone's bottom bar has no room for a seller's purchases.
        (
            actor.can(ORDERS_VIEW),
            url::Purchases::default().href(),
            p.account_pages_home_purchases(),
            p.account_pages_home_purchases_about(),
        ),
        (
            actor.can(SECURITY_MANAGE),
            url::Security::default().href(),
            p.account_pages_home_security(),
            p.account_pages_home_security_about(),
        ),
        (
            actor.can(SECURITY_MANAGE),
            url::Sessions::default().href(),
            p.account_pages_home_sessions(),
            p.account_pages_home_sessions_about(),
        ),
        (actor.can(SECURITY_MANAGE), url::Agents.href(), p.account_pages_home_agents(), p.account_pages_home_agents_about()),
        (
            actor.can(MEMBERSHIPS_VIEW),
            url::Team::default().href(),
            p.account_pages_home_team(),
            p.account_pages_home_team_about(),
        ),
        (
            true,
            url::PaymentMethods::default().href(),
            p.account_pages_home_payment_methods(),
            p.account_pages_home_payment_methods_about(),
        ),
        (
            true,
            url::ShippingAddresses::default().href(),
            p.account_pages_home_addresses(),
            p.account_pages_home_addresses_about(),
        ),
        (
            actor.can(VIEW),
            url::Locations::default().href(),
            p.account_pages_home_locations(),
            p.account_pages_home_locations_about(),
        ),
        (
            actor.can(LISTINGS_VIEW),
            url::ShippingSetup.href(),
            p.account_pages_home_shipping_setup(),
            p.account_pages_home_shipping_setup_about(),
        ),
        (
            actor.can(LISTINGS_VIEW),
            url::SellerListings::default().href(),
            p.account_pages_home_time_away(),
            p.account_pages_home_time_away_about(),
        ),
        (true, url::Consents::default().href(), p.account_pages_home_agreements(), p.account_pages_home_agreements_about()),
    ];
    all.into_iter().filter(|(open, ..)| *open).map(|(_, href, name, about)| (href, name, about)).collect()
}

/// The page.
#[component(css)]
pub fn AccountHomePage<'a>(t: AccountHomeMsg, p: Pilot, viewer: &'a Viewer, screen: &'a AccountScreen) -> impl Render {
    let account = &screen.account;
    let shown = badges(t, &account.badges, account.founder_number);
    let who = signed_in(p, screen.actor.as_ref()).unwrap_or_else(|| p.account_pages_home_more().to_owned());
    let again = match &screen.said {
        Said::Unconfirmed { attempt, .. } => {
            Some(url::AccountHome { place: Place { check: Some(attempt.clone()), ..Place::default() } }.href())
        }
        _ => None,
    };
    let stopped = match account.status.as_str() {
        "active" => None,
        "suspended" => Some(p.account_pages_home_suspended().to_owned()),
        "closed" => Some(p.account_pages_home_closed().to_owned()),
        other => humanized(other).map(|status| p.account_pages_home_status(&status).to_string()),
    };
    html! {
        <AccountHeader p={p} title={&account.display_name} description={&who} back={None} />
        if !shown.is_empty() {
            <div class={(Cluster { gap: Gap::Sm }, Badges)}>
                for badge in &shown {
                    <span class={Badge { tone: BadgeTone::Info, emphasis: BadgeEmphasis::Soft }}>{badge}</span>
                }
            </div>
        }
        <LastWrite
            p={p}
            outcome={outcome(&screen.said, t, None)}
            again={again}
            pending={screen.pending.then(|| p.account_home_pending())}
        />
        if let Some(stopped) = &stopped {
            <Alert variant={AlertVariant::Destructive} emphasis={AlertEmphasis::Soft}>
                <strong>{stopped}</strong>
                <p>{p.account_pages_home_status_help()}</p>
                <p><a href={&on_public("/contact")}>{t.page_contact_support()}</a></p>
            </Alert>
        }
        <Section title={p.account_pages_home_names()}>
            if viewer.actor.can(ACCOUNTS_MANAGE) {
                <ProfileForm t={t} p={p} draft={&screen.draft()} held={screen.held()} />
            } else {
                <div class={Stack { gap: Gap::Md }}>
                    <FactList>
                        <Fact name={t.page_marketplace_name()} value={&account.display_name} />
                        <Fact name={t.page_legal_name()} value={&account.name} />
                    </FactList>
                    <p>{p.account_pages_home_read_only()}</p>
                </div>
            }
        </Section>
        <nav class={Hub} aria-labelledby="account-pages">
            <h2 id="account-pages" class={PartTitle {}}>{p.account_pages_home_more()}</h2>
            <ul>
                for (href, name, about) in &pages(p, viewer) {
                    <li>
                        <a href={href}>
                            <strong>{*name}</strong>
                            <span>{*about}</span>
                        </a>
                    </li>
                }
            </ul>
        </nav>
    }
}

/// The marketplace and legal names, off while their last write is unconfirmed, with what each is for
/// and where to read the guidelines or ask for help.
#[component(css = AccountHomePage)]
fn ProfileForm<'a>(t: AccountHomeMsg, p: Pilot, draft: &'a Draft, held: bool) -> impl Render {
    let f = ProfileInput::FIELDS;
    let (i, e) = (&draft.input, draft.errors.within(ProfileFormId));
    html! {
        <form id={ProfileFormId} method="post" action={url::AccountHome::default()}>
            {SubmitKey::field(f.attempt)}
            <FormRefusal errors={&draft.errors} />
            <FormBody held={held}>
                if draft.name_refused {
                    <p>{t.page_draft_kept()}</p>
                }
                <FormFields>
                    <FormField
                        label={t.page_marketplace_name()}
                        name={f.display_name}
                        value={&i.display_name}
                        kind={Kind::Text}
                        auto="off"
                        required={true}
                        hint={Some(t.page_public_name_guidance())}
                        errors={&e}
                    />
                    <FormField
                        label={t.page_legal_name()}
                        name={f.name}
                        value={&i.name}
                        kind={Kind::Text}
                        auto="organization"
                        required={true}
                        hint={Some(p.account_pages_home_legal_hint())}
                        errors={&e}
                    />
                </FormFields>
                <RecordActions>
                    <button class={primary()} type="submit">{p.addresses_save_changes()}</button>
                </RecordActions>
            </FormBody>
            <p class={Help}>
                <a href={&on_public("/help/buying/community-guidelines-and-enforcement")}>
                    {t.page_community_guidelines()}
                </a>
                <a href={&on_public("/contact")}>{t.page_contact_support()}</a>
            </p>
        </form>
    }
}
