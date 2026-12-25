//! The notification center: the updates (each one's title, words, where it came from and when, with
//! Open and Mark read) or the settings (how we reach the account, then the items it watches, each with
//! Pause or Resume, View item and Delete, which asks first in a dialog that opens with
//! `command="show-modal"`). Every action is a form; a channel's switch is its form's button
//! (`role="switch"`), so it works without a script.
use corten::{
    i18n::{DateStyle, TimeStyle, parse_timestamp},
    prelude::*,
};
use platform::{
    buttons::{ghost, outline},
    ui::{
        alert::{Alert, AlertEmphasis, AlertVariant},
        badge::{Badge, BadgeEmphasis, BadgeTone},
        empty_state::EmptyState,
        segmented::{SegmentedLinks, SegmentedWidth},
    },
};

use super::{
    account_frame::{AccountHeader, AskFirst, ConfirmDialog, RecordActions, to_account},
    product_options::options_text,
    record_card::{RecordCard, RecordCards},
};
use crate::{
    api::{Feed, FeedItem, Preference, ProductAlert},
    app::url,
    auth::Viewer,
    items::Address,
    notifications::{AlertInput, Alerts, CHANNELS, Notice, Place, PreferenceInput, ReadInput, Screen, Section, open_href},
    text::Pilot,
};

/// The updates, which a write to them draws again.
#[derive(Id)]
pub struct FeedId;

/// A channel's switch, which its write draws again.
#[derive(Id)]
pub struct PreferenceId<'a>(pub &'a str);

/// The items the account watches (`product-alerts`), which an alert's write draws again and links go to.
#[derive(Id)]
pub struct ProductAlertsId;

#[derive(Id)]
struct NotificationTabId<'a>(&'a str);

/// The page.
#[component(css)]
pub fn NotificationPage<'a>(p: Pilot, viewer: &'a Viewer, screen: &'a Screen, notice: Option<&'a Notice>) -> impl Render {
    let feed = matches!(screen, Screen::Feed(_));
    let feed_href = url::Notifications::default().href();
    let settings_href = url::Notifications { place: Place::settings(Section::Preferences, None) }.href();
    let message = |which: fn(&Notice) -> Option<&String>| notice.and_then(which).map(String::as_str);
    let feed_notice = message(|n| if let Notice::Feed(m) = n { Some(m) } else { None });
    let preference_notice = message(|n| if let Notice::Preferences(m) = n { Some(m) } else { None });
    let alert_notice = message(|n| if let Notice::Alerts(m) = n { Some(m) } else { None });
    html! {
        <div class={Page}>
            <AccountHeader
                p={p}
                title={p.notifications_title()}
                description={p.notifications_about()}
                back={to_account(viewer, p)}
            />
            <nav
                class={(SegmentedLinks { width: SegmentedWidth::Fit }, Views)}
                aria-label={p.notifications_title()}
                data-keep-place
            >
                <a id={NotificationTabId("feed")} href={&feed_href} aria-current={feed.then_some("page")}>
                    {p.notifications_updates()}
                </a>
                <a id={NotificationTabId("settings")} href={&settings_href} aria-current={(!feed).then_some("page")}>
                    {p.notifications_settings()}
                </a>
            </nav>
            match screen {
                Screen::Feed(Some(feed)) => { <FeedSection p={p} feed={feed} notice={feed_notice} /> }
                Screen::Settings(Some(settings), section) => {
                    <section class={Part} aria-labelledby="preferences-heading">
                        <h2 id="preferences-heading" class={PartTitle}>{p.notifications_reach()}</h2>
                        if let Some(message) = preference_notice {
                            <Refused message={message} />
                        }
                        <ul class={Switches}>
                            for key in CHANNELS {
                                if let Some(preference) = settings.preferences.iter().find(|p| p.key == key) {
                                    <li><PreferenceSwitch p={p} preference={preference} /></li>
                                }
                            }
                        </ul>
                    </section>
                    <AlertsSection
                        p={p}
                        alerts={&settings.alerts}
                        notice={alert_notice}
                        focus={*section == Section::ProductAlerts}
                    />
                }
                _ => {
                    <Alert variant={AlertVariant::Destructive} emphasis={AlertEmphasis::Soft}>
                        <strong>{if feed { p.notifications_updates_failed() } else { p.notifications_settings_failed() }}</strong>
                        <p>{p.notifications_failed_about()}</p>
                        <RecordActions>
                            <a class={outline()} href={if feed { &feed_href } else { &settings_href }}>
                                {p.notifications_try_again()}
                            </a>
                        </RecordActions>
                    </Alert>
                }
            }
        </div>
    }
}

/// Why a write was not made, in the part its form is in, read first when the page comes back.
#[component(css = NotificationPage)]
fn Refused<'a>(message: &'a str) -> impl Render {
    html! {
        <div tabindex="-1" autofocus>
            <Alert variant={AlertVariant::Destructive} emphasis={AlertEmphasis::Soft}><strong>{message}</strong></Alert>
        </div>
    }
}

/// The updates: how many are unread and Mark all read, then each of them. A failed write says so above
/// them and leaves them as they were.
#[component(css = NotificationPage)]
pub fn FeedSection<'a>(p: Pilot, feed: &'a Feed, notice: Option<&'a str>) -> impl Patch {
    html! {
        <section id={FeedId} class={Part} aria-labelledby="feed-heading">
            if let Some(message) = notice {
                <Refused message={message} />
            }
            <div class={PartHead}>
                <h2 id="feed-heading" class={PartTitle}>{p.notifications_recent()}</h2>
                if !feed.items.is_empty() {
                    <span
                        class={Badge { tone: if feed.unread > 0 { BadgeTone::Primary } else { BadgeTone::Neutral }, emphasis: BadgeEmphasis::Soft }}
                    >
                        if feed.unread > 0 {
                            {&p.notifications_unread(feed.unread).to_string()}
                        } else {
                            {p.notifications_all_read()}
                        }
                    </span>
                    <form class={PartAction} method="post" action={&url::NotificationReadAll.href()} data-patch>
                        <button type="submit" class={ghost()} disabled={feed.unread == 0}>
                            {p.notifications_mark_all_read()}
                        </button>
                    </form>
                }
            </div>
            if feed.items.is_empty() {
                <EmptyState title={p.notifications_none()}><p>{p.notifications_none_about()}</p></EmptyState>
            } else {
                <ul class={Updates}>
                    for item in &feed.items {
                        <UpdateCard p={p} item={item} />
                    }
                </ul>
            }
        </section>
    }
}

/// Where an update came from, by its message type.
fn source(p: Pilot, message_type: &str) -> &'static str {
    let from = |context: &str| message_type.strip_prefix(context).is_some_and(|rest| rest.starts_with('.'));
    if from("ordering") {
        p.notifications_source_orders()
    } else if from("fulfillment") {
        p.notifications_source_shipments()
    } else if from("inventory") {
        p.notifications_source_inventory()
    } else if from("discovery") {
        p.notifications_source_watching()
    } else if from("payments") {
        p.notifications_source_payments()
    } else if from("settlement") {
        p.notifications_source_money()
    } else if from("support") {
        p.notifications_source_support()
    } else if from("pricing") {
        p.notifications_source_repricing()
    } else if message_type.starts_with("marketplace.review.") {
        p.notifications_source_reviews()
    } else {
        p.notifications_source_general()
    }
}

/// An update: its title and words, whether it is new, where it came from and when, Open and Mark read.
#[component(css = NotificationPage)]
fn UpdateCard<'a>(p: Pilot, item: &'a FeedItem) -> impl Render {
    let read = item.read_at.is_some();
    let when = parse_timestamp(&item.created_at).map(|at| p.date_time(at, DateStyle::Medium, TimeStyle::Short).to_string());
    let open = item.action_href.as_deref().and_then(open_href);
    let f = ReadInput::FIELDS;
    let badges = html! {
        if !read {
            <span class={Badge { tone: BadgeTone::Primary, emphasis: BadgeEmphasis::Soft }}>{p.notifications_new()}</span>
        }
    };
    html! {
        <RecordCard name={&item.title} retired={read} badges={badges}>
            <p>{&item.body}</p>
            <p class={When}>
                {source(p, &item.message_type)}
                if let Some(when) = &when {
                    " \u{b7} " <time datetime={&item.created_at}>{when}</time>
                }
            </p>
            if open.is_some() || !read {
                <RecordActions>
                    if let Some(open) = &open {
                        <a class={outline()} href={open} aria-label={&p.notifications_open_named(&item.title).to_string()}>
                            {p.notifications_open()}
                        </a>
                    }
                    if !read {
                        <form method="post" action={&url::NotificationRead.href()} data-patch>
                            <input type="hidden" name={f.delivery} value={&item.delivery_id}>
                            <button
                                type="submit"
                                class={ghost()}
                                aria-label={&p.notifications_mark_read_named(&item.title).to_string()}
                            >
                                {p.notifications_mark_read()}
                            </button>
                        </form>
                    }
                </RecordActions>
            }
        </RecordCard>
    }
}

/// A channel's words, by its key.
fn channel(p: Pilot, key: &str) -> (&'static str, &'static str) {
    match key {
        "web" => (p.notifications_web(), p.notifications_web_about()),
        "email" => (p.notifications_email(), p.notifications_email_about()),
        _ => (p.notifications_watching_switch(), p.notifications_watching_switch_about()),
    }
}

/// A way to reach the account: its name and what it does, and a button that turns it the other way,
/// `role="switch"` with `aria-checked` saying how it is.
#[component(css = NotificationPage)]
pub fn PreferenceSwitch<'a>(p: Pilot, preference: &'a Preference) -> impl Patch {
    let (label, description) = channel(p, &preference.key);
    let label_id = format!("preference-{}-label", preference.key);
    let description_id = format!("preference-{}-description", preference.key);
    let f = PreferenceInput::FIELDS;
    html! {
        <form
            id={PreferenceId(&preference.key)}
            class={Preference}
            method="post"
            action={&url::NotificationPreference { key: &preference.key }.href()}
            data-patch
        >
            <input type="hidden" name={f.enabled} value={if preference.enabled { "false" } else { "true" }}>
            <div class={PreferenceWords}>
                <strong id={&label_id}>{label}</strong>
                <span id={&description_id}>{description}</span>
            </div>
            <button
                type="submit"
                class={Switch}
                role="switch"
                aria-checked={if preference.enabled { "true" } else { "false" }}
                aria-labelledby={&label_id}
                aria-describedby={&description_id}
            ></button>
        </form>
    }
}

/// The items the account watches: each alert, or that there are none yet; after a write whose read has
/// not caught up, that the change is saved. When the address names this part (`focus`), its heading
/// takes focus as the page loads, which scrolls to it with no script; a refused write's words take it instead.
#[component(css = NotificationPage)]
pub fn AlertsSection<'a>(p: Pilot, alerts: &'a Alerts, notice: Option<&'a str>, focus: bool) -> impl Patch {
    html! {
        <section id={ProductAlertsId} class={Part} aria-labelledby="product-alerts-heading">
            <h2 id="product-alerts-heading" class={PartTitle} tabindex="-1" autofocus={focus && notice.is_none()}>
                {p.notifications_watching()}
            </h2>
            if let Some(message) = notice {
                <Refused message={message} />
            }
            match alerts {
                Alerts::CatchingUp => {
                    <div role="status">
                        <Alert variant={AlertVariant::Info} emphasis={AlertEmphasis::Soft}>
                            <strong>{p.notifications_saved_soon()}</strong>
                        </Alert>
                    </div>
                }
                Alerts::Unconfirmed => {
                    <Alert variant={AlertVariant::Warning} emphasis={AlertEmphasis::Soft}>
                        <strong>{p.notifications_unconfirmed()}</strong>
                    </Alert>
                }
                Alerts::Listed(alerts) if alerts.is_empty() => {
                    <EmptyState title={p.notifications_watching_none()}>
                        <p>{p.notifications_watching_none_about()}</p>
                        <a class={outline()} href={url::Home::default()}>{p.notifications_browse()}</a>
                    </EmptyState>
                }
                Alerts::Listed(alerts) => {
                    <p class={About}>{p.notifications_watching_about()}</p>
                    <RecordCards>
                        for alert in alerts {
                            <AlertCard p={p} alert={alert} />
                        }
                    </RecordCards>
                }
            }
        </section>
    }
}

/// What an alert waits for: listings or offers, and the price when it has one.
fn detail(p: Pilot, alert: &ProductAlert) -> String {
    let listing = alert.market_side == "listing";
    match alert.threshold_amount.as_deref().filter(|a| !a.is_empty()) {
        None if listing => p.notifications_any_listing().to_owned(),
        None => p.notifications_any_offer().to_owned(),
        Some(amount) if listing => p.notifications_listing_at_most(amount).to_string(),
        Some(amount) => p.notifications_offer_at_least(amount).to_string(),
    }
}

/// An alert: the item, what it waits for, whether it is on, Pause or Resume, View item, and last
/// Delete, which asks first.
#[component(css = NotificationPage)]
fn AlertCard<'a>(p: Pilot, alert: &'a ProductAlert) -> impl Render {
    let active = alert.status == "active";
    let action = url::ProductAlertChange { id: &alert.alert_id }.href();
    let product = url::Item { slug: &alert.catalog_catalog_item_id, state: Address::default(), after: Default::default() }.href();
    let named = options_text(alert.product_summary.as_deref());
    let title = match &named {
        Some(name) => p.notifications_delete_title(name).to_string(),
        None => p.notifications_delete_title_unnamed().to_owned(),
    };
    let name = named.unwrap_or_else(|| p.notifications_unnamed_item().to_owned());
    let f = AlertInput::FIELDS;
    let dialog = format!("delete-alert-dialog-{}", alert.alert_id);
    let badges = html! {
        <span class={Badge { tone: if active { BadgeTone::Success } else { BadgeTone::Neutral }, emphasis: BadgeEmphasis::Soft }}>
            {if active { p.notifications_on() } else { p.notifications_paused() }}
        </span>
    };
    html! {
        <RecordCard name={name} retired={false} badges={badges}>
            <p>{&detail(p, alert)}</p>
            <RecordActions>
                <form method="post" action={&action} data-patch>
                    <input type="hidden" name={f.action} value={if active { "pause" } else { "resume" }}>
                    <button type="submit" class={outline()}>
                        {if active { p.notifications_pause() } else { p.notifications_resume() }}
                    </button>
                </form>
                <a class={ghost()} href={&product}>{p.notifications_view_item()}</a>
                <AskFirst id={&dialog} label={p.notifications_delete()} removes={true} />
            </RecordActions>
            <ConfirmDialog
                p={p}
                id={&dialog}
                title={&title}
                text={p.notifications_delete_text()}
                action={&action}
                confirm={p.notifications_delete()}
                held={false}
            >
                <input type="hidden" name={f.action} value="delete">
            </ConfirmDialog>
        </RecordCard>
    }
}
