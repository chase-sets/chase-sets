//! An account's workspace (`AccountAccessHubPage`): breadcrumbs, the account's name, badges and
//! status, then corten-ui's tabs: Overview (profile, lifecycle, badges), Team (memberships,
//! invitations, and a card for each user the viewer may manage), API Access (the keys, a new key's
//! form, and a key's one-time secret just made) and Audit (the account's Identity events).
//!
//! Identity answers the first page of each list (and the record the address names); a list with
//! more says how many it shows of how many and links the whole list, kept to this account, when
//! the viewer may open it. The tabs count every membership, pending invitation and active key.
//!
//! Each tab is a link to the workspace on it, so without JavaScript a tab loads its page. A
//! form that asks first (suspend, close, revoke, cancel) opens a `<dialog>` with
//! `command="show-modal"`, no script. Forms stack on a phone and sit in a row from 40rem; tables
//! stack on a phone, a row a block of labelled lines.
use corten::prelude::*;
use corten_ui::{CopyButton, Tab as UiTab, TabGroup};
use platform::callout::{Callout, CalloutApart};
use platform::{
    buttons::{self, destructive, outline, primary},
    heading::{PageTitle, PartTitle},
    theme::gap_3,
    ui::{
        badge::BadgeTone,
        empty_state::EmptyState,
        stack::{Gap, Stack as KitStack},
        table::{CellLabel, Table as KitTable, TableLayout},
        tabs::Tabs,
    },
};

use super::access_page::when;
use crate::{
    access::{
        self,
        account::{
            self, AUTH_METHODS, CLOSE_REASONS, CONTACT_METHOD_TYPES, GRANTABLE_ROLES, HubForm, HubScreen, LABEL_CHOICES,
            SHIPPING_REASON_MAX, START_SHIPPING, Tab, UnsentInvitation,
        },
        api::{self, ApiKey, EvidencePhotos, Hub, Invitation, Membership, Shipping, Unshipped, User},
        people,
        sessions::{self, SessionForm, SessionScreen},
        url,
    },
    auth::Viewer,
    text::{Acc, Pilot},
    views::{small, toned},
};

/// The one-time secret, which its Copy button copies.
#[derive(Id)]
pub struct SecretId;

/// The workspace's tabs (corten-ui's `TabGroup`), whose tabs and panels are named from it.
#[derive(Id)]
struct AccountHubId;

/// A form's confirm dialog's id, by its intent and what it acts on.
fn dialog_id(intent: &str, target: &str) -> String {
    let safe: String = target.chars().map(|c| if c.is_ascii_alphanumeric() || c == '_' || c == '-' { c } else { '-' }).collect();
    format!("account-hub-{intent}-{safe}")
}

fn tab_label(t: Acc, tab: Tab) -> &'static str {
    match tab {
        Tab::Overview => t.account_tab_overview(),
        Tab::Team => t.account_tab_team(),
        Tab::ApiAccess => t.account_tab_api_access(),
        Tab::Audit => t.account_tab_audit(),
    }
}

/// `formatAuditEvent`: the event's type without `identity.`, its parts as words.
fn audit_title(event_type: &str) -> String {
    event_type
        .strip_prefix("identity.")
        .unwrap_or(event_type)
        .split('.')
        .map(|p| p.replace('-', " "))
        .collect::<Vec<_>>()
        .join(" · ")
}

fn contact_type(t: Acc, value: &str) -> String {
    let known = match value {
        "email" => Some(t.user_detail_email()),
        "phone" => Some(t.user_detail_phone()),
        _ => None,
    };
    access::machine(t, known, t.family_contact_method_type(), value)
}

/// The workspace.
#[component(css)]
pub fn AccountPage<'a>(t: Acc, p: Pilot, viewer: &'a Viewer, screen: &'a HubScreen, tab: Tab) -> impl Render {
    let hub = &screen.hub;
    let account = &hub.account;
    let id = account.account_id.as_str();
    let name = if account.display_name.is_empty() { id } else { account.display_name.as_str() };
    let wallet = viewer.can(crate::commerce::wallet::VIEW).then(|| {
        let view = crate::commerce::wallet::url::View { account_name: Some(name.to_owned()), ..Default::default() };
        crate::commerce::wallet::url::Wallet { id, view }
    });
    let team = hub.team_count();
    let keys = hub.active_key_count();
    html! {
        let links = Tab::ALL.map(|tab| crate::access::account::at(id, Some(tab.key()), None, None));
        let labels = Tab::ALL.map(|tab| match tab {
            Tab::Team => format!("{} ({team})", tab_label(t, tab)),
            Tab::ApiAccess if !hub.withholds("api_keys") => format!("{} ({keys})", tab_label(t, tab)),
            _ => tab_label(t, tab).to_owned(),
        });
        let overview = html! { <Overview t={t} p={p} viewer={viewer} screen={screen} /> };
        let team_panel = html! { <Team t={t} p={p} viewer={viewer} hub={hub} /> };
        let api = html! { <ApiAccess t={t} p={p} viewer={viewer} hub={hub} secret={screen.secret.as_ref()} /> };
        let audit = html! { <Audit t={t} hub={hub} /> };
        let tabs = [
            UiTab { label: labels[0].as_str(), panel: &overview, link: Some(&links[0]) },
            UiTab { label: labels[1].as_str(), panel: &team_panel, link: Some(&links[1]) },
            UiTab { label: labels[2].as_str(), panel: &api, link: Some(&links[2]) },
            UiTab { label: labels[3].as_str(), panel: &audit, link: Some(&links[3]) },
        ];
        let selected = Tab::ALL.iter().position(|t| *t == tab).unwrap_or(0);
        <nav class={Crumbs} aria-label={p.access_breadcrumbs()}>
            <a href={url::Access::default()}>{t.home_title()}</a>
            <span aria-hidden="true">"/"</span>
            <span aria-current="page">{name}</span>
        </nav>
        <div class={Head}>
            <crate::views::PageHeader eyebrow={t.account_eyebrow()} title={name} description={t.account_description()} />
            if let Some(href) = &wallet {
                <a class={outline()} href={href}>{t.account_detail_view_wallet()}</a>
            }
        </div>
        <p class={Pills}>
            for badge in access::badges(t, account) {
                <span class={toned(BadgeTone::Primary)}>{&badge}</span>
            }
            <span class={toned(BadgeTone::Neutral)}>{access::account_status(t, &account.status)}</span>
        </p>
        if let Some(refusal) = &screen.refusal {
            <div class={(Callout::DANGER, CalloutApart {})} role="alert">
                <p>{refusal}</p>
                if screen.sign_in_again {
                    let here = action(id).href().to_string();
                    let sign_in = crate::sign_in::url::SignIn { ask: crate::sign_in::Ask::back_to(&here) };
                    <a class={small::outline()} href={sign_in}>{p.access_sign_in_again()}</a>
                }
            </div>
        }
        if screen.catching_up {
            <p class={(Callout::INFO, CalloutApart {})} role="status">{crate::views::saved_unseen(p)}</p>
        }
        if let Some(unsent) = screen.unsent.as_ref().filter(|_| viewer.can("memberships.manage")) {
            <Unsent t={t} p={p} hub={hub} unsent={unsent} />
        }
        <div class={Panels}>
            <Tabs>
                <TabGroup id={AccountHubId} label={name} tabs={&tabs} selected={selected} />
            </Tabs>
        </div>
    }
}

/// A form: its intent and fields, posted to the workspace.
fn action(id: &str) -> url::AccountHub<'_> {
    crate::access::account::at(id, None, None, None)
}

/// A list's filters kept to one account, as the workspace links the whole list.
fn of_account(id: &str) -> url::ListQuery {
    url::ListQuery { account: Some(id.to_owned()), ..Default::default() }
}

/// Under a list the workspace shows only the first of: how many it shows of how many there are,
/// and the whole list, kept to this account, when the viewer may open it.
#[component(css = AccountPage)]
fn More<'a>(p: Pilot, shown: usize, total: u64, people: bool, label: &'a str, href: Option<&'a str>) -> impl Render {
    let words = if people {
        p.access_showing_people(crate::text::pilot::AccessShowingPeople { shown, total }).to_string()
    } else {
        p.access_showing(crate::text::pilot::AccessShowing { shown, total }).to_string()
    };
    html! {
        <p class={Muted}>
            {&words}
            if let Some(href) = href {
                {" "}
                <a href={href}>{label}</a>
            }
        </p>
    }
}

/// A button that asks first: the dialog it opens says what will happen and sends the form.
#[component(css = AccountPage)]
fn Confirmed<'a>(
    p: Pilot,
    id: &'a str,
    intent: &'a str,
    hidden: &'a [(&'a str, &'a str)],
    target: &'a str,
    label: &'a str,
    title: &'a str,
    description: &'a str,
    note: Option<&'a dyn Render>,
    confirm: &'a str,
    small: bool,
) -> impl Render {
    let f = HubForm::FIELDS;
    let dialog = dialog_id(intent, target);
    html! {
        if small {
            <button type="button" class={small::outline()} command="show-modal" commandfor={&dialog}>{label}</button>
        } else {
            <button type="button" class={outline()} command="show-modal" commandfor={&dialog}>{label}</button>
        }
        <dialog class={Confirm} id={&dialog} aria-label={title}>
            <form method="post" action={action(id)}>
                <input type="hidden" name={f.intent} value={intent}>
                for (name, value) in hidden {
                    <input type="hidden" name={*name} value={*value}>
                }
                <h3 class={PartTitle {}}>{title}</h3>
                <p>{description}</p>
                {note}
                <div class={Buttons}>
                    <button type="button" class={outline()} command="close" commandfor={&dialog}>
                        {p.access_back()}
                    </button>
                    <button type="submit" class={destructive()}>{confirm}</button>
                </div>
            </form>
        </dialog>
    }
}

/// In the close dialog, what the account still has to ship. It warns and never stops the closing;
/// `orders` is none when they could not be counted, which is not the same as no orders.
#[component(css = AccountPage)]
fn ToShip<'a>(p: Pilot, orders: Option<&'a Unshipped>) -> impl Render {
    html! {
        if let Some(orders) = orders {
            if orders.channels.is_empty() && orders.shipments == 0 {
                <p>{p.access_to_ship_none()}</p>
            } else {
                <div class={(Callout::WARNING, CalloutApart {})}>
                    <p>{p.access_to_ship()}</p>
                    <ul>
                        for channel in &orders.channels {
                            match channel.provider_key.as_str() {
                                "tcgplayer" => <li>{p.access_to_ship_tcgplayer(channel.orders)}</li>,
                                "ebay" => <li>{p.access_to_ship_ebay(channel.orders)}</li>,
                                _ => <li>{p.access_to_ship_other_channel(channel.orders)}</li>,
                            }
                        }
                        if orders.shipments > 0 {
                            <li>{p.access_to_ship_chase_sets(orders.shipments)}</li>
                        }
                    </ul>
                    if !orders.channels.is_empty() {
                        <p>{p.access_to_ship_addresses()}</p>
                    }
                    <p>{p.access_to_ship_tell_seller()}</p>
                </div>
            }
        } else {
            <div class={(Callout::WARNING, CalloutApart {})}>
                <p>{p.access_to_ship_unknown()}</p>
            </div>
        }
    }
}

/// In the close dialog, why the account closes. Only a platform admin is asked: Identity takes an
/// enforcement reason from nobody else.
#[component(css = AccountPage)]
fn CloseReason(p: Pilot) -> impl Render {
    let words = |reason: &str| match reason {
        "policy-violation" => p.access_close_policy(),
        "fulfillment-failure" => p.access_close_fulfillment(),
        "payment-risk" => p.access_close_payment_risk(),
        "identity-verification" => p.access_close_identity(),
        "seller-requested" => p.access_close_seller(),
        _ => p.access_close_another(),
    };
    html! {
        <label class={Field}>
            <span>{p.access_close_reason()}</span>
            <select name={HubForm::FIELDS.close_reason} required>
                <option value="">{p.access_close_choose()}</option>
                for reason in CLOSE_REASONS {
                    <option value={reason}>{words(reason)}</option>
                }
            </select>
        </label>
        <p class={Muted}>{p.access_close_wallet()}</p>
    }
}

/// A form of one button.
#[component(css = AccountPage)]
fn Act<'a>(
    id: &'a str,
    intent: &'a str,
    hidden: &'a [(&'a str, &'a str)],
    label: &'a str,
    primary: bool,
    small: bool,
) -> impl Render {
    let f = HubForm::FIELDS;
    let look = match (primary, small) {
        (true, true) => small::primary(),
        (true, false) => buttons::primary(),
        (false, true) => small::outline(),
        (false, false) => outline(),
    };
    html! {
        <form class={Inline} method="post" action={action(id)}>
            <input type="hidden" name={f.intent} value={intent}>
            for (name, value) in hidden {
                <input type="hidden" name={*name} value={*value}>
            }
            <button type="submit" class={look}>{label}</button>
        </form>
    }
}

/// Whether the account can ship what it sells, and the form that changes it. Before shipping is first
/// turned on there is one thing to do; after that each label choice is changed by itself.
#[component(css = AccountPage)]
fn ShippingCard<'a>(p: Pilot, id: &'a str, closed: bool, shipping: Option<&'a Shipping>, reason: &'a str) -> impl Render {
    let f = HubForm::FIELDS;
    let choice = |key: &str| if key == "prepaid-label" { p.access_shipping_prepaid() } else { p.access_shipping_later() };
    let operation = crate::catalog::form::new_id("ssp");
    html! {
        <section class={Card}>
            <h2 class={PartTitle {}}>{p.access_shipping()}</h2>
            <p class={Muted}>{p.access_shipping_about()}</p>
            if let Some(shipping) = shipping {
                let saved = shipping.label_preference.as_deref();
                match saved {
                    None => {
                        <p>
                            {p.access_shipping_no_setup()}
                            if !closed && shipping.support.is_none() { {" "}{p.access_shipping_no_setup_start()} }
                        </p>
                    },
                    Some(_) if !closed && shipping.support.is_none() => {
                        <p>{p.access_shipping_waiting_start()}</p>
                    }
                    Some(saved) if !closed && !shipping.is_on(saved) => {
                        <p class={(Callout::WARNING, CalloutApart {})}>{p.access_shipping_waiting()}</p>
                    }
                    Some(_) => {}
                }
                <dl class={Facts}>
                    <div>
                        <dt>{p.access_shipping_choice()}</dt>
                        <dd>{saved.map_or(p.access_shipping_choice_none(), choice)}</dd>
                    </div>
                    for key in LABEL_CHOICES {
                        <div>
                            <dt>{choice(key)}</dt>
                            <dd>{if shipping.is_on(key) { p.access_shipping_on() } else { p.access_shipping_off() }}</dd>
                        </div>
                    }
                </dl>
                if !closed {
                    <form class={Row} method="post" action={action(id)}>
                        <input type="hidden" name={f.intent} value="change-shipping">
                        <input type="hidden" name={f.operation_id} value={&operation}>
                        if shipping.support.is_none() {
                            <input type="hidden" name={f.shipping_change} value={START_SHIPPING}>
                        } else {
                            <label class={Field}>
                                <span>{p.access_shipping_change()}</span>
                                <select name={f.shipping_change} required>
                                    for key in LABEL_CHOICES.into_iter().filter(|key| !shipping.is_on(key)) {
                                        <option value={format!("enable:{key}")}>{p.access_shipping_turn_on(choice(key))}</option>
                                    }
                                    for key in LABEL_CHOICES.into_iter().filter(|key| shipping.is_on(key)) {
                                        <option value={format!("revoke:{key}")}>{p.access_shipping_turn_off(choice(key))}</option>
                                    }
                                </select>
                            </label>
                        }
                        <label class={Field}>
                            <span>{p.access_shipping_reason()}</span>
                            <input name={f.reason} value={reason} maxlength={SHIPPING_REASON_MAX} required>
                        </label>
                        if shipping.support.is_none() {
                            <button type="submit" class={primary()}>{p.access_shipping_start()}</button>
                        } else {
                            <button type="submit" class={outline()}>{p.access_shipping_save()}</button>
                        }
                    </form>
                }
            } else {
                <p class={(Callout::WARNING, CalloutApart {})}>{p.access_shipping_unread()}</p>
            }
        </section>
    }
}

/// Whether the account's platform staff may open the photos on every support case, and the button that
/// changes it for a viewer who may.
#[component(css = AccountPage)]
fn EvidencePhotosCard<'a>(p: Pilot, id: &'a str, photos: Option<&'a EvidencePhotos>) -> impl Render {
    let f = HubForm::FIELDS;
    html! {
        <section class={Card}>
            <h2 class={PartTitle {}}>{p.access_evidence_photos()}</h2>
            <p class={Muted}>{p.access_evidence_photos_about()}</p>
            if let Some(photos) = photos {
                let on = photos.is_on();
                let version = photos.version.to_string();
                <p>{if on { p.access_evidence_photos_on() } else { p.access_evidence_photos_off() }}</p>
                if photos.can_change {
                    <div class={Actions}>
                        <Act
                            id={id}
                            intent="change-evidence-photos"
                            hidden={&[
                                (f.evidence_change.as_str(), if on { "revoke" } else { "grant" }),
                                (f.evidence_version.as_str(), version.as_str()),
                            ]}
                            label={if on { p.access_evidence_photos_turn_off() } else { p.access_evidence_photos_turn_on() }}
                            primary={false}
                            small={false}
                        />
                    </div>
                    <p class={Muted}>{p.access_evidence_photos_recent()}</p>
                } else {
                    <p class={Muted}>{p.access_evidence_photos_not_listed()}</p>
                }
            } else {
                <p class={(Callout::WARNING, CalloutApart {})}>{p.access_evidence_photos_unread()}</p>
            }
        </section>
    }
}

/// Whether the account has a platform admin among the members read.
fn platform_staff(hub: &Hub) -> bool {
    hub.memberships.iter().any(|m| m.role_key == "platform-admin" && m.status == "active")
}

#[component(css = AccountPage)]
fn Overview<'a>(t: Acc, p: Pilot, viewer: &'a Viewer, screen: &'a HubScreen) -> impl Render {
    let account = &screen.hub.account;
    let id = account.account_id.as_str();
    let manage = viewer.can("accounts.manage");
    let admin = viewer.role_key == "platform-admin";
    let f = HubForm::FIELDS;
    let name = account.display_name.as_str();
    let badges = access::badges(t, account);
    let assigned = account.badges.iter().any(|b| b == account::ASSIGNABLE_BADGE);
    let badge = if assigned {
        t.account_detail_remove_account_badge(t.badges_trusted_seller()).to_string()
    } else {
        t.account_detail_assign_account_badge(t.badges_trusted_seller()).to_string()
    };
    let before_closing = html! {
        <ToShip p={p} orders={screen.unshipped.as_ref()} />
        if admin {
            <CloseReason p={p} />
        }
    };
    html! {
        <section class={Card}>
            <h2 class={PartTitle {}}>{t.account_overview_profile()}</h2>
            <p class={Muted}>{t.account_overview_profile_description()}</p>
            <dl class={Facts}>
                <div>
                    <dt>{t.account_detail_account_id()}</dt>
                    <dd><code>{id}</code></dd>
                </div>
                <div>
                    <dt>{t.account_detail_account_type()}</dt>
                    <dd>{access::account_type(t, &account.account_type)}</dd>
                </div>
                <div>
                    <dt>{t.account_detail_updated_at()}</dt>
                    <dd>{when(t, Some(&account.updated_at))}</dd>
                </div>
            </dl>
            if manage {
                <form class={Row} method="post" action={action(id)}>
                    <input type="hidden" name={f.intent} value="update-profile">
                    <label class={Field}>
                        <span>{t.account_detail_legal_name()}</span>
                        <input name={f.name} value={&account.name} required>
                    </label>
                    <label class={Field}>
                        <span>{t.account_detail_display_name()}</span>
                        <input name={f.display_name} value={name} required>
                    </label>
                    <button type="submit" class={outline()}>{t.account_detail_update_profile()}</button>
                </form>
            }
        </section>
        <section class={Card}>
            <h2 class={PartTitle {}}>{t.account_overview_lifecycle()}</h2>
            <p class={Muted}>{t.account_overview_lifecycle_description()}</p>
            <div class={Actions}>
                <span class={toned(BadgeTone::Neutral)}>{access::account_status(t, &account.status)}</span>
                if manage && account.status == "active" {
                    <Confirmed
                        p={p}
                        id={id}
                        intent="suspend"
                        hidden={&[]}
                        target={id}
                        label={t.account_detail_suspend()}
                        title={&t.account_detail_suspend_confirm_title(name).to_string()}
                        description={&t.account_detail_suspend_confirm_description(name).to_string()}
                        note={None}
                        confirm={t.account_detail_suspend_confirm_action()}
                        small={false}
                    />
                }
                if manage && account.status == "suspended" {
                    <Act
                        id={id}
                        intent="reactivate"
                        hidden={&[]}
                        label={t.account_detail_reactivate()}
                        primary={true}
                        small={false}
                    />
                }
                if manage && account.status != "closed" {
                    <Confirmed
                        p={p}
                        id={id}
                        intent="close"
                        hidden={&[]}
                        target={id}
                        label={t.account_detail_close()}
                        title={&t.account_close_confirm_title(name).to_string()}
                        description={&t.account_close_confirm_description(name).to_string()}
                        note={Some(&before_closing)}
                        confirm={t.account_close_confirm_action()}
                        small={false}
                    />
                }
            </div>
        </section>
        <section class={Card}>
            <h2 class={PartTitle {}}>{t.account_detail_account_badges()}</h2>
            if badges.is_empty() {
                <p class={Muted}>{t.account_detail_no_account_badges()}</p>
            } else {
                <p class={Pills}>
                    for badge in &badges {
                        <span class={toned(BadgeTone::Primary)}>{badge}</span>
                    }
                </p>
            }
            // Identity gives a closed account no badge, but lets the one it has be taken away.
            if admin && (assigned || account.status != "closed") {
                <div class={Actions}>
                    <Act
                        id={id}
                        intent={if assigned { "remove-account-badge" } else { "assign-account-badge" }}
                        hidden={&[(f.badge_key.as_str(), account::ASSIGNABLE_BADGE)]}
                        label={&badge}
                        primary={false}
                        small={false}
                    />
                </div>
            }
        </section>
        if admin {
            <ShippingCard
                p={p}
                id={id}
                closed={account.status == "closed"}
                shipping={screen.shipping.as_ref()}
                reason={&screen.reason}
            />
        }
        // Only platform staff can use it, so another account shows it only to take it away.
        if admin && (platform_staff(&screen.hub) || screen.evidence_photos.as_ref().is_some_and(EvidencePhotos::is_on)) {
            <EvidencePhotosCard p={p} id={id} photos={screen.evidence_photos.as_ref()} />
        }
    }
}

fn user_of(m: &Membership) -> &str {
    m.user_label()
}

#[component(css = AccountPage)]
fn Team<'a>(t: Acc, p: Pilot, viewer: &'a Viewer, hub: &'a Hub) -> impl Render {
    let id = hub.account.account_id.as_str();
    let name = hub.account.display_name.as_str();
    let manage = viewer.can("memberships.manage");
    let f = HubForm::FIELDS;
    let invite = dialog_id("create-invitation", id);
    let lists = viewer.can("memberships.view");
    let all_memberships = lists.then(|| access::teams::Memberships { query: of_account(id) }.href());
    let all_invitations = lists.then(|| access::teams::Invitations { query: of_account(id) }.href());
    let cards: Vec<&User> = hub.users.iter().filter(|u| account::manages_user(viewer, &u.user_id)).collect();
    // The people line speaks for a viewer whose cards are every user read, not one's own card.
    let more_people = api::beyond(hub.users.len(), hub.user_total).filter(|_| cards.len() == hub.users.len());
    html! {
        <section class={Card}>
            <h2 class={PartTitle {}}>{t.account_team()}</h2>
            <p class={Muted}>{t.team_manage_the_people_who_can_act()}</p>
            if manage {
                <div>
                    <button type="button" class={primary()} command="show-modal" commandfor={&invite}>
                        {t.account_detail_invite_member()}
                    </button>
                </div>
                <dialog class={Confirm} id={&invite} aria-label={t.account_invite_title()}>
                    <form class={(KitStack { gap: Gap::App }, gap_3())} method="post" action={action(id)}>
                        <input type="hidden" name={f.intent} value="create-invitation">
                        <h3 class={PartTitle {}}>{t.account_invite_title()}</h3>
                        <p>{t.account_invite_description(name)}</p>
                        <label class={Field}>
                            <span>{t.account_detail_invite_email()}</span>
                            <input type="email" name={f.email} required>
                        </label>
                        <label class={Field}>
                            <span>{t.account_detail_invite_role()}</span>
                            <select name={f.role_key}>
                                for role in GRANTABLE_ROLES {
                                    <option value={role} selected={role == "viewer"}>{access::role(t, role)}</option>
                                }
                            </select>
                        </label>
                        <div class={Buttons}>
                            <button type="button" class={outline()} command="close" commandfor={&invite}>
                                {p.access_back()}
                            </button>
                            <button type="submit" class={primary()}>{t.team_invite()}</button>
                        </div>
                    </form>
                </dialog>
            }
            if hub.memberships.is_empty() {
                <EmptyState title={t.account_team_empty()}>
                    <p>{t.account_team_empty_description()}</p>
                </EmptyState>
            } else {
                <div class={crate::views::TableSheet::PLAIN}>
                    <KitTable layout={TableLayout::Stack}>
                        <table class={Table} aria-label={t.account_team()}>
                            <thead>
                                <tr>
                                    <th scope="col">{t.memberships_user()}</th>
                                    <th scope="col">{t.memberships_role()}</th>
                                    <th scope="col">{t.memberships_status()}</th>
                                    <th scope="col"></th>
                                </tr>
                            </thead>
                            <tbody>
                                for m in &hub.memberships {
                                    <MembershipRow t={t} p={p} id={id} account={name} m={m} manage={manage} />
                                }
                            </tbody>
                        </table>
                    </KitTable>
                </div>
            }
            if let Some(total) = api::beyond(hub.memberships.len(), hub.membership_total) {
                <More
                    p={p}
                    shown={hub.memberships.len()}
                    total={total}
                    people={false}
                    label={p.access_all_memberships()}
                    href={all_memberships.as_deref()}
                />
            }
        </section>
        <section class={Card}>
            <h2 class={PartTitle {}}>{t.invitations_invitations()}</h2>
            if hub.withholds("invitations") {
                <p class={Muted}>{p.access_withheld_invitations()}</p>
            } else if hub.invitations.is_empty() {
                <p class={Muted}>{t.invitations_no_invitations_yet()}</p>
            } else {
                <div class={crate::views::TableSheet::PLAIN}>
                    <KitTable layout={TableLayout::Stack}>
                        <table class={Table} aria-label={t.invitations_invitations()}>
                            <thead>
                                <tr>
                                    <th scope="col">{t.invitations_email()}</th>
                                    <th scope="col">{t.invitations_role()}</th>
                                    <th scope="col">{t.invitations_status()}</th>
                                    <th scope="col"></th>
                                </tr>
                            </thead>
                            <tbody>
                                for i in &hub.invitations {
                                    <InvitationRow t={t} p={p} id={id} account={name} i={i} manage={manage} />
                                }
                            </tbody>
                        </table>
                    </KitTable>
                </div>
            }
            if let Some(total) = api::beyond(hub.invitations.len(), hub.invitation_total) {
                <More
                    p={p}
                    shown={hub.invitations.len()}
                    total={total}
                    people={false}
                    label={p.access_all_invitations()}
                    href={all_invitations.as_deref()}
                />
            }
        </section>
        for user in &cards {
            <UserCard t={t} id={id} p={p} user={user} admin={viewer.role_key == "platform-admin"} />
        }
        if let Some(total) = more_people {
            <More
                p={p}
                shown={cards.len()}
                total={total}
                people={true}
                label={p.access_all_memberships()}
                href={all_memberships.as_deref()}
            />
        }
    }
}

#[component(css = AccountPage)]
fn MembershipRow<'a>(t: Acc, p: Pilot, id: &'a str, account: &'a str, m: &'a Membership, manage: bool) -> impl Render {
    let f = HubForm::FIELDS;
    let who = user_of(m);
    let hidden = [(f.membership_id.as_str(), m.membership_id.as_str())];
    html! {
        <tr>
            <td>
                <CellLabel>{t.memberships_user()}</CellLabel>
                {who}
            </td>
            <td>
                <CellLabel>{t.memberships_role()}</CellLabel>
                {access::role(t, &m.role_key)}
            </td>
            <td>
                <CellLabel>{t.memberships_status()}</CellLabel>
                <span class={toned(BadgeTone::Neutral)}>{access::membership_status(t, &m.status)}</span>
            </td>
            <td>
                if manage && m.status == "active" {
                    <div class={Actions}>
                        <form class={Inline} method="post" action={action(id)}>
                            <input type="hidden" name={f.intent} value="change-membership-role">
                            <input type="hidden" name={f.membership_id} value={&m.membership_id}>
                            <select name={f.role_key} aria-label={t.membership_detail_role()}>
                                // A role staff cannot grant (a platform admin's, say) still shows as the
                                // current one, but cannot be submitted, so an untouched form never
                                // silently changes it to the first grantable role.
                                if !GRANTABLE_ROLES.contains(&m.role_key.as_str()) {
                                    <option value={&m.role_key} selected={true} disabled={true}>
                                        {access::role(t, &m.role_key)}
                                    </option>
                                }
                                for role in GRANTABLE_ROLES {
                                    <option value={role} selected={role == m.role_key}>{access::role(t, role)}</option>
                                }
                            </select>
                            <button type="submit" class={small::outline()}>{t.membership_detail_change_role()}</button>
                        </form>
                        <Confirmed
                            p={p}
                            id={id}
                            intent="revoke-membership"
                            hidden={&hidden}
                            target={&m.membership_id}
                            label={t.membership_detail_revoke()}
                            title={&t.membership_detail_revoke_confirm_title(who).to_string()}
                            description={&t.membership_detail_revoke_confirm_description(crate::text::acc::MembershipDetailRevokeConfirmDescription { user: who, account }).to_string()}
                            note={None}
                            confirm={t.membership_detail_revoke_confirm_action()}
                            small={true}
                        />
                    </div>
                } else if manage {
                    <Act
                        id={id}
                        intent="reinstate-membership"
                        hidden={&hidden}
                        label={t.membership_detail_reinstate()}
                        primary={true}
                        small={true}
                    />
                }
            </td>
        </tr>
    }
}

#[component(css = AccountPage)]
fn InvitationRow<'a>(t: Acc, p: Pilot, id: &'a str, account: &'a str, i: &'a Invitation, manage: bool) -> impl Render {
    let f = HubForm::FIELDS;
    let target = [(f.invitation_id.as_str(), i.invitation_id.as_str())];
    let resend = resend_fields(i);
    html! {
        <tr>
            <td>
                <CellLabel>{t.invitations_email()}</CellLabel>
                {&i.email}
            </td>
            <td>
                <CellLabel>{t.invitations_role()}</CellLabel>
                {access::role(t, &i.role_key)}
            </td>
            <td>
                <CellLabel>{t.invitations_status()}</CellLabel>
                <span class={toned(BadgeTone::Neutral)}>{access::invitation_status(t, &i.status)}</span>
            </td>
            <td>
                if manage && i.status == "pending" {
                    <div class={Actions}>
                        <Act
                            id={id}
                            intent="resend-invitation"
                            hidden={&resend}
                            label={t.invitation_detail_resend()}
                            primary={false}
                            small={true}
                        />
                        <Confirmed
                            p={p}
                            id={id}
                            intent="cancel-invitation"
                            hidden={&target}
                            target={&i.invitation_id}
                            label={t.invitation_detail_cancel()}
                            title={&t.invitation_detail_cancel_confirm_title(&i.email).to_string()}
                            description={&t.invitation_detail_cancel_confirm_description(crate::text::acc::InvitationDetailCancelConfirmDescription { email: &i.email, account }).to_string()}
                            note={None}
                            confirm={t.invitation_detail_cancel_confirm_action()}
                            small={true}
                        />
                        <Act
                            id={id}
                            intent="decline-invitation"
                            hidden={&target}
                            label={t.invitation_detail_decline()}
                            primary={false}
                            small={true}
                        />
                    </div>
                }
            </td>
        </tr>
    }
}

/// What a Resend form sends. This server ignores `expiresAt` and sets a new expiry itself; a server
/// of the release before, which may still answer during a rollout, passes the field on to Identity.
fn resend_fields(i: &Invitation) -> [(&'static str, &str); 2] {
    [(HubForm::FIELDS.invitation_id.as_str(), i.invitation_id.as_str()), ("expiresAt", i.expires_at.as_str())]
}

/// An invitation that was saved and may not have been emailed: with Resend, or when to try again
/// if too many were asked for. One no longer pending has nothing to send.
#[component(css = AccountPage)]
fn Unsent<'a>(t: Acc, p: Pilot, hub: &'a Hub, unsent: &'a UnsentInvitation) -> impl Render {
    let listed = hub.invitations.iter().find(|i| i.invitation_id == unsent.invitation_id);
    html! {
        match listed {
            Some(i) if i.status != "pending" => {}
            _ if unsent.limited => {
                <p class={(Callout::WARNING, CalloutApart {})} role="alert">{p.access_invitation_unsent_limited()}</p>
            }
            Some(i) => {
                <div class={(Callout::WARNING, CalloutApart {})} role="alert">
                    <p>{p.access_invitation_unsent(&i.email)}</p>
                    <Act
                        id={&hub.account.account_id}
                        intent="resend-invitation"
                        hidden={&resend_fields(i)}
                        label={t.invitation_detail_resend()}
                        primary={false}
                        small={true}
                    />
                </div>
            }
            None => {
                <p class={(Callout::WARNING, CalloutApart {})} role="alert">{p.access_invitation_unsent_unlisted()}</p>
            }
        }
    }
}

/// A user the viewer may manage: their profile, contact methods and sign-in methods. Their status and
/// contact methods are a platform admin's to change.
#[component(css = AccountPage)]
fn UserCard<'a>(t: Acc, p: Pilot, id: &'a str, user: &'a User, admin: bool) -> impl Render {
    let f = HubForm::FIELDS;
    let who = user.label();
    let hidden = [(f.user_id.as_str(), user.user_id.as_str())];
    html! {
        <section class={Card}>
            <h2 class={PartTitle {}}>{who}</h2>
            <p class={Muted}><code>{&user.user_id}</code></p>
            <form class={Row} method="post" action={action(id)}>
                <input type="hidden" name={f.intent} value="update-user-profile">
                <input type="hidden" name={f.user_id} value={&user.user_id}>
                <label class={Field}>
                    <span>{t.user_detail_display_name()}</span>
                    <input name={f.display_name} value={&user.display_name} required>
                </label>
                <label class={Field}>
                    <span>{t.user_detail_given_name()}</span>
                    <input name={f.given_name} value={user.given_name.as_deref().unwrap_or("")}>
                </label>
                <label class={Field}>
                    <span>{t.user_detail_family_name()}</span>
                    <input name={f.family_name} value={user.family_name.as_deref().unwrap_or("")}>
                </label>
                <button type="submit" class={outline()}>{t.user_detail_update_profile()}</button>
            </form>
            if admin {
                <div class={Actions}>
                    if user.status == "active" {
                        <Confirmed
                            p={p}
                            id={id}
                            intent="suspend-user"
                            hidden={&hidden}
                            target={&user.user_id}
                            label={t.user_detail_suspend()}
                            title={&t.user_detail_suspend_confirm_title(who).to_string()}
                            description={&t.user_detail_suspend_confirm_description(who).to_string()}
                            note={None}
                            confirm={t.user_detail_suspend_confirm_action()}
                            small={false}
                        />
                    } else {
                        <Act
                            id={id}
                            intent="reactivate-user"
                            hidden={&hidden}
                            label={t.user_detail_reactivate()}
                            primary={true}
                            small={false}
                        />
                    }
                </div>
                <form class={Row} method="post" action={action(id)}>
                    <input type="hidden" name={f.intent} value="add-user-contact-method">
                    <input type="hidden" name={f.user_id} value={&user.user_id}>
                    <label class={Field}>
                        <span>{t.user_detail_contact_method_type()}</span>
                        <select name={f.contact_method_type} required>
                            for kind in CONTACT_METHOD_TYPES {
                                <option value={kind}>{contact_type(t, kind)}</option>
                            }
                        </select>
                    </label>
                    <label class={Field}>
                        <span>{t.user_detail_contact_method_value()}</span>
                        <input name={f.contact_method_value} required>
                    </label>
                    <button type="submit" class={outline()}>{t.user_detail_add_contact_method()}</button>
                </form>
            }
            if !user.contact_methods.is_empty() {
                <ul class={Methods}>
                    for method in &user.contact_methods {
                        <li>
                            <span>{contact_type(t, &method.kind)}": "{&method.value}</span>
                            if method.verified_at.is_some() {
                                <span class={toned(BadgeTone::Success)}>{t.user_detail_verified()}</span>
                            } else {
                                <span class={toned(BadgeTone::Warning)}>{t.user_detail_unverified()}</span>
                                if admin {
                                    <Act
                                        id={id}
                                        intent="verify-user-contact-method"
                                        hidden={&[(f.user_id.as_str(), user.user_id.as_str()), (f.contact_method_id.as_str(), method.contact_method_id.as_str())]}
                                        label={t.user_detail_verify()}
                                        primary={false}
                                        small={true}
                                    />
                                }
                            }
                        </li>
                    }
                </ul>
            }
            <form class={Row} method="post" action={action(id)}>
                <input type="hidden" name={f.user_id} value={&user.user_id}>
                <label class={Field}>
                    <span>{t.user_detail_auth_method()}</span>
                    <select name={f.auth_method} required>
                        for method in AUTH_METHODS {
                            <option value={method}>{access::method(t, method)}</option>
                        }
                    </select>
                </label>
                <button type="submit" name={f.intent} value="enable-user-auth-method" class={outline()}>
                    {t.user_detail_enable_auth_method()}
                </button>
                <button type="submit" name={f.intent} value="disable-user-auth-method" class={outline()}>
                    {t.user_detail_disable()}
                </button>
            </form>
            <p class={Muted}>{t.user_detail_auth_methods_sessions()}</p>
            if !user.auth_methods.is_empty() {
                <div class={Actions}>
                    for method in &user.auth_methods {
                        let label = t.account_disable_auth_method(&access::method(t, method)).to_string();
                        <form class={Inline} method="post" action={action(id)}>
                            <input type="hidden" name={f.intent} value="disable-user-auth-method">
                            <input type="hidden" name={f.user_id} value={&user.user_id}>
                            <input type="hidden" name={f.auth_method} value={method}>
                            <button type="submit" class={small::outline()}>{&label}</button>
                        </form>
                    }
                </div>
            }
        </section>
    }
}

#[component(css = AccountPage)]
fn ApiAccess<'a>(t: Acc, p: Pilot, viewer: &'a Viewer, hub: &'a Hub, secret: Option<&'a access::api::Secret>) -> impl Render {
    let id = hub.account.account_id.as_str();
    let f = HubForm::FIELDS;
    let users: Vec<&User> = hub.users.iter().filter(|u| account::manages_user(viewer, &u.user_id)).collect();
    let all_keys = viewer.can("security.manage").then(|| access::people::ApiKeys { query: of_account(id) }.href());
    html! {
        if let Some(secret) = secret {
            <section class={(Callout::WARNING, Secret)} aria-labelledby="account-hub-secret">
                <h2 class={PartTitle {}} id="account-hub-secret">
                    {if secret.created { t.secret_created_title() } else { t.secret_rotated_title() }}
                </h2>
                <p>{t.secret_warning()}</p>
                <p class={Muted}>{t.secret_full_secret()}</p>
                <pre class={Code}><code id={SecretId}>{&secret.secret}</code></pre>
                <div class={Actions}>
                    <CopyButton text={SecretId} label={t.secret_copy()} copied={t.secret_copied()} class={()} />
                </div>
            </section>
        }
        <section class={Card}>
            <h2 class={PartTitle {}}>{t.account_api_access()}</h2>
            <p class={Muted}>{t.account_api_access_description()}</p>
            if !users.is_empty() {
                <form class={Row} method="post" action={action(id)}>
                    <input type="hidden" name={f.intent} value="create-api-key">
                    <label class={Field}>
                        <span>{t.api_keys_user()}</span>
                        <select name={f.user_id} required>
                            for user in &users {
                                <option value={&user.user_id}>
                                    {match user.primary_email.as_deref().filter(|e| !e.is_empty() && *e != user.label()) {
                                        Some(email) => format!("{} ({email})", user.label()),
                                        None => user.label().to_owned(),
                                    }}
                                </option>
                            }
                        </select>
                    </label>
                    <label class={Field}>
                        <span>{t.user_detail_api_key_name()}</span>
                        <input name={f.api_key_name} required>
                    </label>
                    <button type="submit" class={primary()}>{t.user_detail_create_api_key()}</button>
                </form>
            }
            if hub.withholds("api_keys") {
                <p class={Muted}>{p.access_withheld_api_keys()}</p>
            } else if hub.api_keys.is_empty() {
                <EmptyState title={t.api_keys_no_api_keys_yet()}>
                    <p>{t.account_api_access_empty_description()}</p>
                </EmptyState>
            } else {
                <div class={crate::views::TableSheet::PLAIN}>
                    <KitTable layout={TableLayout::Stack}>
                        <table class={Table} aria-label={t.account_api_access()}>
                            <thead>
                                <tr>
                                    <th scope="col">{t.api_keys_name()}</th>
                                    <th scope="col">{t.api_keys_user()}</th>
                                    <th scope="col">{t.api_keys_prefix()}</th>
                                    <th scope="col">{t.api_keys_status()}</th>
                                    <th scope="col"></th>
                                </tr>
                            </thead>
                            <tbody>
                                for key in &hub.api_keys {
                                    <KeyRow
                                        t={t}
                                        p={p}
                                        id={id}
                                        key_={key}
                                        manage={key.status == "active" && account::manages_user(viewer, &key.user_id)}
                                    />
                                }
                            </tbody>
                        </table>
                    </KitTable>
                </div>
            }
            if let Some(total) = api::beyond(hub.api_keys.len(), hub.api_key_total) {
                <More
                    p={p}
                    shown={hub.api_keys.len()}
                    total={total}
                    people={false}
                    label={p.access_all_api_keys()}
                    href={all_keys.as_deref()}
                />
            }
        </section>
    }
}

#[component(css = AccountPage)]
fn KeyRow<'a>(t: Acc, p: Pilot, id: &'a str, key_: &'a ApiKey, manage: bool) -> impl Render {
    let f = HubForm::FIELDS;
    let hidden = [(f.api_key_id.as_str(), key_.api_key_id.as_str())];
    html! {
        <tr>
            <td>
                <CellLabel>{t.api_keys_name()}</CellLabel>
                {&key_.name}
            </td>
            <td>
                <CellLabel>{t.api_keys_user()}</CellLabel>
                {key_.user_label()}
            </td>
            <td>
                <CellLabel>{t.api_keys_prefix()}</CellLabel>
                <code>{&key_.key_prefix}</code>
            </td>
            <td>
                <CellLabel>{t.api_keys_status()}</CellLabel>
                <span class={toned(BadgeTone::Neutral)}>{access::api_key_status(t, &key_.status)}</span>
            </td>
            <td>
                if manage {
                    <div class={Actions}>
                        <Act
                            id={id}
                            intent="rotate-api-key"
                            hidden={&hidden}
                            label={t.api_key_detail_rotate()}
                            primary={false}
                            small={true}
                        />
                        <Confirmed
                            p={p}
                            id={id}
                            intent="revoke-api-key"
                            hidden={&hidden}
                            target={&key_.api_key_id}
                            label={t.api_key_detail_revoke()}
                            title={&t.api_key_detail_revoke_confirm_title(&key_.name).to_string()}
                            description={&t.api_key_detail_revoke_confirm_description(&key_.name).to_string()}
                            note={None}
                            confirm={t.api_key_detail_revoke_confirm_action()}
                            small={true}
                        />
                    </div>
                }
            </td>
        </tr>
    }
}

#[component(css = AccountPage)]
fn Audit<'a>(t: Acc, hub: &'a Hub) -> impl Render {
    html! {
        if hub.audit_events.is_empty() {
            <EmptyState title={t.account_audit_empty()}>
                <p>{t.account_audit_empty_description()}</p>
            </EmptyState>
        } else {
            <ol class={Timeline}>
                for event in &hub.audit_events {
                    <li>
                        <p class={Strong}>{audit_title(&event.event_type)}</p>
                        <p class={Muted}>
                            {t.account_audit_event_description(crate::text::acc::AccountAuditEventDescription { stream_id: &event.stream_id, performed_by_user_id: &event.performed_by_user_id })}
                        </p>
                        <p class={Muted}>{when(t, Some(&event.recorded_at))}</p>
                    </li>
                }
            </ol>
        }
    }
}

/// A session's page (`SessionDetailPage`): its user, its account and how it was signed in to, and
/// for an active one, the account switch and the revoke (which asks first, in a `<dialog>`).
/// Drawn with the workspace's styles.
#[component(css = AccountPage)]
pub fn SessionPage<'a>(t: Acc, p: Pilot, screen: &'a SessionScreen) -> impl Render {
    let session = &screen.session;
    let (user, account) = (session.user_label(), session.account_label());
    let id = session.session_id.as_str();
    let action = people::SessionPage { id, after_write: None };
    let f = SessionForm::FIELDS;
    let revoke = dialog_id("revoke-session", id);
    let active = session.status == "active";
    // Switch Account offers only another account; with none there is nothing to switch to.
    let others: Vec<&str> =
        session.available_account_ids.iter().map(String::as_str).filter(|other| *other != session.account_id).collect();
    html! {
        let title = t.session_detail_title(user).to_string();
        let confirm_title = t.session_detail_revoke_confirm_title(user).to_string();
        <nav class={Crumbs} aria-label={p.access_breadcrumbs()}>
            <a href={people::Sessions::default()}>{t.sessions_sessions()}</a>
            <span aria-hidden="true">"/"</span>
            <span aria-current="page">{user}</span>
        </nav>
        <div class={Head}>
            <h1 class={PageTitle {}}>{&title}</h1>
        </div>
        <p class={Pills}>
            if active {
                <span class={toned(BadgeTone::Success)}>{sessions::status(t, &session.status)}</span>
            } else {
                <span class={toned(BadgeTone::Warning)}>{sessions::status(t, &session.status)}</span>
            }
        </p>
        if let Some(refusal) = &screen.refusal {
            <p class={(Callout::DANGER, CalloutApart {})} role="alert">{refusal}</p>
        }
        if screen.catching_up {
            <p class={(Callout::INFO, CalloutApart {})} role="status">{crate::views::saved_unseen(p)}</p>
        }
        if active {
            <section class={Card}>
                if !others.is_empty() {
                    <form class={Row} method="post" action={&action}>
                        <input type="hidden" name={f.intent} value="switch-account">
                        <label class={Field}>
                            <span>{t.session_detail_switch_to()}</span>
                            <select name={f.account_id} required>
                                for other in &others {
                                    <option value={*other}>{*other}</option>
                                }
                            </select>
                        </label>
                        <button type="submit" class={outline()}>{t.session_detail_switch_account()}</button>
                    </form>
                }
                <div class={Actions}>
                    <button type="button" class={outline()} command="show-modal" commandfor={&revoke}>
                        {t.session_detail_revoke()}
                    </button>
                </div>
                <dialog class={Confirm} id={&revoke} aria-label={&confirm_title}>
                    <form method="post" action={&action}>
                        <input type="hidden" name={f.intent} value="revoke">
                        <h3 class={PartTitle {}}>{&confirm_title}</h3>
                        <p>
                            {t.session_detail_revoke_confirm_description(crate::text::acc::SessionDetailRevokeConfirmDescription { user, account })}
                        </p>
                        <div class={Buttons}>
                            <button type="button" class={outline()} command="close" commandfor={&revoke}>
                                {p.access_back()}
                            </button>
                            <button type="submit" class={destructive()}>{t.session_detail_revoke_confirm_action()}</button>
                        </div>
                    </form>
                </dialog>
            </section>
        }
        <section class={Card}>
            <dl class={Facts}>
                <div>
                    <dt>{t.session_detail_session_id()}</dt>
                    <dd><code>{id}</code></dd>
                </div>
                <div>
                    <dt>{t.session_detail_user()}</dt>
                    <dd>{user}</dd>
                </div>
                <div>
                    <dt>{t.session_detail_active_account()}</dt>
                    <dd>{account}</dd>
                </div>
                <div>
                    <dt>{t.session_detail_available_accounts()}</dt>
                    <dd>{session.available_account_ids.join(", ")}</dd>
                </div>
                <div>
                    <dt>{t.session_detail_authentication_method()}</dt>
                    <dd>{access::method(t, &session.authentication_method)}</dd>
                </div>
                <div>
                    <dt>{t.session_detail_expires_at()}</dt>
                    <dd>{sessions::when(t, session.expires_at.as_deref())}</dd>
                </div>
            </dl>
        </section>
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn an_audit_event_reads_as_words() {
        assert_eq!(super::audit_title("identity.membership.role-changed"), "membership · role changed");
        assert_eq!(super::audit_title("other.thing"), "other · thing");
    }
}
