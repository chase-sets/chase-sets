//! The channel screens (Channels' `ChannelConnectionListPage`, `ChannelConnectionDetailPage`,
//! `ChannelPublicationListPage` and `ChannelPublicationDetailPage`): the connections with the
//! status filter as links, the next page and Connect a channel; a connection's status with its
//! actions and the setup's storage locations; each connection's publication summary; and a
//! connection's publication settings, blocked listings and mappings to review; and a connection's
//! manual TCGplayer sync (`ManualSyncPanelView`). Every action is a form or a link. The cards are
//! one column on a phone and two from 48rem; a mapping's target and its decisions wrap under its
//! name on a phone, and the manual sync's facts wrap to as many columns as fit.
use crate::text::{
    channels_msg::EbayMatchesProgress,
    pilot::{EbayGoneShown, EbayPhotosPhoto, EbayPhotosPlace},
};
use corten::{
    i18n::{Currency, Decimal},
    prelude::*,
};
use platform::{
    buttons::{ghost, outline, primary},
    callout::Callout,
    heading::{BackLink, Eyebrow, HeadRow, HeadStack, PageTitle, PartTitle, SubTitle},
    ui::{
        badge::{Badge, BadgeEmphasis, BadgeTone},
        chip::{Chip, Chips},
        empty_state::EmptyState,
        input::Input,
        steps::{Step, StepState, Steps, StepsLayout},
    },
};

use super::{
    Fold,
    account_frame::{AskFirst, ConfirmDialog},
};
use crate::{
    api::{
        AutomaticSales, ChannelConnection, ChannelPublication, ChannelPublicationSummary, EbaySetup, EbaySetupList,
        EbaySetupSelection, IngestReceipt, ManualSyncPanel, MappingCandidate, OrderToCheck, PairingState, PublicationSettings,
        SetupLocation, SyncRun,
    },
    app::url,
    channels::{
        AutomaticSalesForm, CONNECTOR_EXTENSION_IDS, ChannelsScreen, ConnectForm, ConnectionForm, ConnectionScreen, IngestForm,
        ListPlace, ManualSaid, ManualSyncForm, OrderAnswerForm, PairingPanel, PublicationForm, PublicationPlace, PublicationSaid,
        PublicationScreen, STATUSES, SalesPanel, SalesRefusal, UnpairForm, actions,
    },
    clock::Clock,
    ebay::{
        EbayForm, EbayOrderForm, EbayPlace, EbaySalesScreen, EbayScreen, EbayState, MAX_PAIRS, POLICY_TYPES, SetupRefusal,
        SetupScreen, SetupState,
    },
    ebay_gone::{self, GoneForm},
    ebay_labels::{CONFIRM, Labels, LabelsForm, READ, Refused},
    ebay_matches::MOST_MOVED,
    ebay_new_listings::{NewListings, NewListingsForm, READY, REFUSED, Unsent},
    ebay_photos::{self, PhotoFields},
    ebay_stock::{self, StockFields},
    text::{ChannelsMsg, Pilot, pilot},
};

/// A status's words (`statusLabelKeys`).
fn status_word(t: ChannelsMsg, status: &str) -> &str {
    match status {
        "pending-setup" => t.connections_status_pending_setup(),
        "active" => t.connections_status_active(),
        "paused" => t.connections_status_paused(),
        "disconnected" => t.connections_status_disconnected(),
        other => other,
    }
}

/// A sales channel's name.
pub(crate) fn provider_word(t: ChannelsMsg, key: &str) -> &str {
    match key {
        "tcgplayer" => t.connections_provider_name_tcgplayer(),
        "ebay" => t.connections_provider_name_ebay(),
        other => other,
    }
}

/// A status filter's words (`listFilters`); `None` is every connection not disconnected.
fn filter_word(t: ChannelsMsg, status: Option<&str>) -> &str {
    match status {
        None => t.connections_filter_default(),
        Some("pending-setup") => t.connections_filter_pending_setup(),
        Some("active") => t.connections_filter_active(),
        Some("paused") => t.connections_filter_paused(),
        Some("disconnected") => t.connections_filter_disconnected(),
        Some(other) => other,
    }
}

/// A status's badge tone (`statusTones`).
fn tone(status: &str) -> BadgeTone {
    match status {
        "active" => BadgeTone::Success,
        "pending-setup" | "paused" => BadgeTone::Warning,
        _ => BadgeTone::Neutral,
    }
}

fn action_word(t: ChannelsMsg, action: &str) -> &str {
    match action {
        "pause" => t.connections_actions_pause(),
        "resume" => t.connections_actions_resume(),
        "disconnect" => t.connections_actions_disconnect(),
        other => other,
    }
}

/// A connection's publication page.
fn publication_href(id: &str) -> String {
    url::ChannelPublication { id, place: PublicationPlace::default() }.href()
}

/// The connections' page.
#[component(css, js)]
pub fn ChannelsPage<'a>(t: ChannelsMsg, p: Pilot, screen: &'a ChannelsScreen) -> impl Render {
    let current = screen.place.status();
    let statuses = std::iter::once(None).chain(STATUSES.into_iter().map(Some));
    let f = ConnectForm::FIELDS;
    html! {
        <div class={Page}>
            <header class={HeadRow {}}>
                <div class={HeadStack {}}>
                    <p class={Eyebrow {}}>{t.connections_eyebrow()}</p>
                    <h1 class={PageTitle {}}>{t.connections_title()}</h1>
                    <p class={Muted}>{t.connections_description()}</p>
                </div>
                <nav class={Row} aria-label={p.channels_pages()}>
                    <a class={outline()} href={url::ChannelPublications}>{t.publication_title()}</a>
                </nav>
            </header>
            <EbayGoneLink p={p} count={screen.gone} />
            if !screen.providers.is_empty() {
                <section class={Section} aria-labelledby="channels-connect">
                    <h2 id="channels-connect" class={PartTitle {}}>{t.connections_connect()}</h2>
                    <form class={Form} method="post" action={url::Channels::default()}>
                        <label class={Field}>
                            <span class={Strong}>{t.connections_provider()}</span>
                            <select name={f.provider_key} required>
                                for provider in &screen.providers {
                                    <option value={provider}>{provider_word(t, provider)}</option>
                                }
                            </select>
                        </label>
                        if let Some(error) = &screen.connect_error {
                            <div class={Callout::DANGER} role="alert">
                                <p class={Strong}>{t.connections_error_title()}</p>
                                <p>{error}</p>
                            </div>
                        }
                        <p class={Row}><button type="submit" class={primary()}>{t.connections_connect()}</button></p>
                    </form>
                </section>
            }
            <section class={Section} aria-labelledby="channels-connections">
                <h2 id="channels-connections" class={PartTitle {}}>{t.connections_section_title()}</h2>
                <nav class={Chips {}} aria-label={p.channels_filter()}>
                    for status in statuses {
                        <a
                            class={Chip {}}
                            href={url::Channels { place: ListPlace::of(status) }}
                            aria-current={if status == current { Some("page") } else { None }}
                        >
                            {filter_word(t, status)}
                        </a>
                    }
                </nav>
                match &screen.page {
                    None => {
                        <div class={Callout::DANGER} role="alert">
                            <p class={Strong}>{t.connections_error_title()}</p>
                            <p>{t.connections_action_failed()}</p>
                        </div>
                    }
                    Some(page) if page.items.is_empty() => {
                        <EmptyState title={t.connections_empty_title()}>
                            <p>{t.connections_empty_description()}</p>
                        </EmptyState>
                    }
                    Some(page) => {
                        <ul class={Cards} role="list">
                            for connection in &page.items {
                                <ConnectionCard
                                    t={t}
                                    connection={connection}
                                    stock={screen.stock.as_ref().and_then(|stock| stock.words(p, connection))}
                                />
                            }
                        </ul>
                        if let Some(cursor) = page.next_cursor.as_deref().filter(|c| !c.is_empty()) {
                            <p class={Row}>
                                <a class={outline()} href={url::Channels { place: screen.place.next(cursor) }}>
                                    {t.connections_next()}
                                </a>
                            </p>
                        }
                    }
                }
            </section>
        </div>
    }
}

#[component(css = ChannelsPage)]
fn ConnectionCard<'a>(t: ChannelsMsg, connection: &'a ChannelConnection, stock: Option<String>) -> impl Render {
    html! {
        <li class={Card}>
            <p class={Strong}>{provider_word(t, &connection.provider_key)}</p>
            <Badges t={t} connection={connection} />
            if let Some(stock) = &stock {
                <p class={Muted}>{stock}</p>
            }
            <p class={Row}>
                if connection.provider_key == "ebay" {
                    <a
                        class={outline()}
                        href={url::EbayConnect { place: EbayPlace::connection(&connection.connection_id) }}
                    >
                        {t.connections_open()}
                    </a>
                } else {
                    <a
                        class={outline()}
                        href={url::ChannelConnection { id: &connection.connection_id, place: Default::default() }}
                    >
                        {t.connections_open()}
                    </a>
                }
            </p>
        </li>
    }
}

/// A connection's status, and that its account is one of eBay's test accounts when it is.
#[component(css = ChannelsPage)]
fn Badges<'a>(t: ChannelsMsg, connection: &'a ChannelConnection) -> impl Render {
    html! {
        <p class={Badges}>
            <span class={Badge { tone: tone(&connection.status), emphasis: BadgeEmphasis::Soft }}>
                {status_word(t, &connection.status)}
            </span>
            if connection.provider_key == "ebay" && connection.environment == "sandbox" {
                <span class={Badge { tone: BadgeTone::Neutral, emphasis: BadgeEmphasis::Soft }}>{t.ebay_test_account()}</span>
            }
        </p>
    }
}

/// A connection's page.
#[component(css = ChannelsPage)]
pub fn ChannelConnectionPage<'a>(t: ChannelsMsg, p: Pilot, clock: Clock, screen: &'a ConnectionScreen) -> impl Render {
    let connection = &screen.connection;
    let here = url::ChannelConnection { id: &connection.connection_id, place: Default::default() }.href();
    let allowed = if screen.manage { actions(connection) } else { Vec::new() };
    let f = ConnectionForm::FIELDS;
    html! {
        <div class={Page}>
            <header class={HeadRow {}}>
                <div class={HeadStack {}}>
                    <BackLink href={&url::Channels::default().href()} label={t.connections_back()} />
                    <h1 class={PageTitle {}}>{provider_word(t, &connection.provider_key)}</h1>
                    <p class={Muted}>{t.connections_connection_description()}</p>
                </div>
                <nav class={Row} aria-label={p.channels_pages()}>
                    <a class={outline()} href={publication_href(&connection.connection_id)}>
                        {t.publication_manage()}
                    </a>
                    if connection.provider_key == "ebay" {
                        <a class={outline()} href={url::EbayConnect { place: EbayPlace::connection(&connection.connection_id) }}>
                            {p.ebay_setup_check_open()}
                        </a>
                    }
                </nav>
            </header>
            if let Some(error) = &screen.error {
                <div class={Callout::DANGER} role="alert">
                    <p class={Strong}>{t.connections_error_title()}</p>
                    <p>{error}</p>
                </div>
            }
            if screen.sync_waits {
                let channel = provider_word(t, &connection.provider_key);
                <div class={Callout::INFO} role="status">
                    <p class={Strong}>{t.publication_start_title(channel)}</p>
                    <p>{t.publication_start_prompt(channel)}</p>
                    <p class={Row}>
                        <a class={primary()} href={publication_href(&connection.connection_id)}>{t.publication_start_action()}</a>
                    </p>
                </div>
            }
            if screen.differences > 0 {
                let channel = provider_word(t, &connection.provider_key);
                <div class={Callout::WARNING} role="status">
                    <p class={Strong}>
                        {p.listing_differences_banner(pilot::ListingDifferencesBanner { count: screen.differences, channel })}
                    </p>
                    <p class={Row}>
                        <a class={outline()} href={url::ChannelDifferences { id: &connection.connection_id }}>
                            {p.listing_differences_banner_action()}
                        </a>
                    </p>
                </div>
            }
            if let Some(panel) = &screen.sales {
                <OrdersToCheckPanel t={t} p={p} clock={clock} panel={panel} />
            }
            <section class={Section} id="channel-connection" aria-labelledby="channel-status">
                <h2 id="channel-status" class={PartTitle {}}>{t.connections_status_title()}</h2>
                <div class={Card}>
                    <Badges t={t} connection={connection} />
                    if let Some(stock) = screen.stock.as_ref().and_then(|stock| stock.words(p, connection)) {
                        <p class={Muted}>
                            {&stock} " " <a href={url::Locations::default()}>{p.channels_stock_manage()}</a>
                        </p>
                    }
                    if let Some(coverage) = &screen.coverage {
                        match coverage {
                            Ok(checks) => { <MarketChecks p={p} checks={checks} /> }
                            Err(_) => { <p class={Muted}>{p.channels_market_unavailable()}</p> }
                        }
                    }
                    if allowed.is_empty() {
                        <p class={Muted}>{t.connections_actions_none()}</p>
                    } else {
                        <div class={Row}>
                            for action in &allowed {
                                <form class={Inline} method="post" action={&here}>
                                    <button
                                        type="submit"
                                        class={(outline(), (*action == "disconnect").then_some(Danger))}
                                        name={f.intent}
                                        value={*action}
                                    >
                                        {action_word(t, action)}
                                    </button>
                                </form>
                            }
                        </div>
                    }
                </div>
            </section>
            if let Some(panel) = &screen.pairing {
                <ExtensionPairingPanel p={p} clock={clock} panel={panel} />
            }
            if let Some(panel) = &screen.sales {
                <AutomaticSalesPanel p={p} clock={clock} panel={panel} />
            }
            if screen.manage && connection.status == "pending-setup" {
                <section class={Section} aria-labelledby="channel-setup">
                    <h2 id="channel-setup" class={PartTitle {}}>{t.connections_setup()}</h2>
                    match &screen.locations {
                        None => {
                            <div class={Callout::DANGER} role="alert">
                                <p class={Strong}>{t.connections_error_title()}</p>
                                <p>{t.connections_action_failed()}</p>
                            </div>
                        }
                        Some(locations) if locations.is_empty() => {
                            <p class={Row}>
                                <a class={primary()} href={url::Locations::default()}>{t.connections_locations()}</a>
                            </p>
                        }
                        Some(locations) => {
                            <form class={Form} method="post" action={&here}>
                                <input type="hidden" name={f.intent} value="activate">
                                <fieldset class={Choices}>
                                    <legend class={Strong}>{t.connections_locations()}</legend>
                                    for location in locations {
                                        <label class={Check}>
                                            <input type="checkbox" name={f.storage_location_ids} value={&location.id}>
                                            <span>{&location.name}</span>
                                        </label>
                                    }
                                </fieldset>
                                <p class={Row}><button type="submit" class={primary()}>{t.connections_activate()}</button></p>
                            </form>
                        }
                    }
                </section>
            }
            if let Some(Ok(panel)) = &screen.manual {
                if let Some(status) = &panel.staged_status {
                    <StagedStatus t={t} id={&connection.connection_id} status={status} />
                }
            }
            match &screen.manual {
                Some(Ok(panel)) => {
                    <ManualSync
                        t={t}
                        p={p}
                        clock={clock}
                        id={&connection.connection_id}
                        panel={panel}
                        said={&screen.said}
                        manage={screen.manage}
                        leads={!screen.sync_waits}
                    />
                }
                Some(Err(_)) => {
                    <div class={Callout::DANGER} role="alert">
                        <p class={Strong}>{t.manual_sync_error_title()}</p>
                        <p>{t.manual_sync_error_description()}</p>
                    </div>
                }
                None => {}
            }
        </div>
    }
}

/// The browser-extension panel, patched in place when the seller asks to pair.
#[derive(Id)]
pub struct ExtensionPairingId;

/// A TCGplayer connection's Chase Sets extension, as Channels answers its pairing: paired, with
/// when it last checked in; paired by someone no longer on the account, so sync has stopped;
/// waiting for the seller to finish in the extension before the request ends; or, while the
/// connection is active and nothing working is paired, Pair this browser's extension.
/// How pairing works is behind a disclosure. The action posts and works without a script; with
/// one, Channels' answer replaces this panel and the page asks this browser's extension to finish
/// (`ExtensionPairingWaiting`). While it is paired, also on a paused connection, Move to another
/// browser asks once and ends the pairing (`UnpairQuestion`), and the panel then offers Pair.
/// Nothing is offered when the pairing could not be read, as asking again replaces a pairing.
#[component(css = ChannelsPage)]
pub fn ExtensionPairingPanel<'a>(p: Pilot, clock: Clock, panel: &'a PairingPanel) -> impl Patch {
    let action = url::ChannelExtensionPairing { id: &panel.id }.href();
    let waiting = panel.pairing.as_ref().is_some_and(|pairing| pairing.state == PairingState::Code);
    let resume = panel.paused && panel.pairing.as_ref().is_some_and(|pairing| !pairing.holds());
    html! {
        <section id={ExtensionPairingId} class={Section} aria-labelledby="extension-pairing-title">
            <h2 id="extension-pairing-title" class={PartTitle {}}>{p.extension_pairing_title()}</h2>
            <div class={Card}>
                if let Some(error) = &panel.error {
                    <div class={Callout::DANGER} role="alert"><p>{error}</p></div>
                }
                match &panel.pairing {
                    None => { <p class={Muted}>{p.extension_pairing_unavailable()}</p> }
                    Some(pairing) if pairing.orphaned() => {
                        <div class={Callout::WARNING} role="status">
                            <p class={Strong}>{p.extension_pairing_orphaned()}</p>
                            if panel.active {
                                <p>{p.extension_pairing_orphaned_next()}</p>
                            }
                        </div>
                    }
                    Some(pairing) if pairing.state == PairingState::Paired => {
                        <p class={Strong}>{p.extension_pairing_paired()}</p>
                        <p class={Muted}>
                            match &pairing.last_seen_at {
                                Some(at) => { {p.extension_pairing_last_seen(&clock.moment(at))} }
                                None => { {p.extension_pairing_not_seen()} }
                            }
                        </p>
                    }
                    Some(pairing) if pairing.state == PairingState::Code => {
                        <div class={Callout::INFO} role="status">
                            <p class={Strong}>{p.extension_pairing_waiting()}</p>
                            <p>
                                match &pairing.code_expires_at {
                                    Some(at) => { {p.extension_pairing_waiting_until(&clock.moment(at))} }
                                    None => { {p.extension_pairing_waiting_soon()} }
                                }
                            </p>
                        </div>
                    }
                    Some(pairing) => {
                        <p>{p.extension_pairing_explain()}</p>
                        <p class={Muted}>{p.extension_pairing_idle()}</p>
                        if pairing.state == PairingState::Expired {
                            <p class={Muted}>{p.extension_pairing_expired()}</p>
                        }
                    }
                }
                if let Some((pairing_id, revision)) = panel.unpairs() {
                    <UnpairQuestion p={p} id={&panel.id} pairing_id={pairing_id} revision={revision} />
                }
                if waiting {
                    <ExtensionPairingWaiting p={p} panel={panel} />
                } else if panel.offers_pairing() {
                    <div class={Row}>
                        <form class={Inline} method="post" action={&action} data-patch>
                            <button type="submit" class={outline()}>{p.extension_pairing_pair()}</button>
                        </form>
                    </div>
                }
                if resume && !panel.offers_pairing() {
                    <p class={Muted}>{p.extension_pairing_resume()}</p>
                }
                <Fold title={p.extension_pairing_how()} note={None} open={false}>
                    <div class={FoldBody}>
                        <p>{p.extension_pairing_how_browser()}</p>
                        <p>{p.extension_pairing_how_time()}</p>
                        <p>{p.extension_pairing_how_move()}</p>
                        <p>{p.extension_pairing_how_upload()}</p>
                        <p>{p.extension_pairing_how_tracking()}</p>
                    </div>
                </Fold>
            </div>
        </section>
    }
}

/// Move to another browser: the button, and the question it opens, which says what waits until
/// another browser is paired. Its form names the pairing shown, so a page drawn before another
/// browser paired ends nothing.
#[component(css = ChannelsPage)]
fn UnpairQuestion<'a>(p: Pilot, id: &'a str, pairing_id: &'a str, revision: u64) -> impl Render {
    let f = UnpairForm::FIELDS;
    let revision = revision.to_string();
    html! {
        <div class={Row}><AskFirst id="extension-unpair" label={p.extension_pairing_move()} /></div>
        <ConfirmDialog
            p={p}
            id="extension-unpair"
            title={p.extension_pairing_unpair_title()}
            text={p.extension_pairing_unpair_about()}
            action={url::ChannelExtensionUnpairing { id }.href()}
            confirm={p.extension_pairing_unpair()}
            held={false}
        >
            <input type="hidden" name={f.pairing_id} value={pairing_id}>
            <input type="hidden" name={f.revision} value={&revision}>
        </ConfirmDialog>
    }
}

/// A waiting pairing request's actions: Check pairing, which reads the panel again (the
/// connection at the panel without a script), and Start pairing again while pairing is offered.
///
/// In the answer to the seller's own Pair (`panel.hand_off`), and only there, the script asks the
/// Chase Sets extension in this browser to finish the request (`handOff` in `channels_page.js`):
/// the extension runs the same Pair as its own button and answers only how that ended. Paired
/// reads the panel again; an extension paired to a different connection is said to be; anything
/// else says to finish in the extension, as the banner does. A page opened or reloaded while a
/// request waits never asks, so only that press starts it.
#[component(css = ChannelsPage, js = ChannelsPage)]
fn ExtensionPairingWaiting<'a>(p: Pilot, panel: &'a PairingPanel) -> impl Render {
    let (trying, unfinished, elsewhere) = refs();
    let action = url::ChannelExtensionPairing { id: &panel.id }.href();
    html! {
        <div class={Section}>
            if panel.hand_off {
                <p class={Muted} role="status" ref={trying} hidden>{p.extension_pairing_trying()}</p>
                <p role="status" ref={unfinished} hidden>{p.extension_pairing_unfinished()}</p>
                <p role="status" ref={elsewhere} hidden>{p.extension_pairing_elsewhere()}</p>
            }
            <div class={Row}>
                if panel.hand_off {
                    <form
                        class={Inline}
                        method="get"
                        action={&action}
                        data-patch
                        on:connect={js::handOff(target, trying, unfinished, elsewhere, CONNECTOR_EXTENSION_IDS, panel.id.as_str(), signal)}
                    >
                        <button type="submit" class={outline()}>{p.extension_pairing_check()}</button>
                    </form>
                } else {
                    <form class={Inline} method="get" action={&action} data-patch>
                        <button type="submit" class={outline()}>{p.extension_pairing_check()}</button>
                    </form>
                }
                if panel.offers_pairing() {
                    <form class={Inline} method="post" action={&action} data-patch>
                        <button type="submit" class={outline()}>{p.extension_pairing_again()}</button>
                    </form>
                }
            </div>
        </div>
    }
}

/// The automatic-sales panel, patched in place when the switch changes.
#[derive(Id)]
pub struct AutomaticSalesId;

/// A TCGplayer connection's automatic sales (`TcgplayerAutomaticSalesStatus`): one switch with
/// what it does, how it works behind a disclosure, and, while it is on or orders wait, its order
/// reads. A reader sees the words without the switch. The switch posts its other state and
/// works without a script; with one, Channels' answer replaces this panel.
#[component(css = ChannelsPage)]
pub fn AutomaticSalesPanel<'a>(p: Pilot, clock: Clock, panel: &'a SalesPanel) -> impl Patch {
    let f = AutomaticSalesForm::FIELDS;
    let action = url::ChannelAutomaticSales { id: &panel.id }.href();
    html! {
        <section id={AutomaticSalesId} class={Section} aria-labelledby="automatic-sales-title">
            <h2 id="automatic-sales-title" class={PartTitle {}}>{p.automatic_sales_title()}</h2>
            <div class={Card}>
                if let Some(SalesRefusal::Switch(words)) = &panel.refused {
                    <div class={Callout::DANGER} role="alert"><p>{words}</p></div>
                }
                match &panel.sales {
                    None => { <p class={Muted}>{p.automatic_sales_unavailable()}</p> }
                    Some(sales) => {
                        <form class={SalesSwitch} method="post" action={&action} data-patch>
                            <input type="hidden" name={f.enabled} value={if sales.enabled { "false" } else { "true" }}>
                            <div class={SalesWords}>
                                <span id="automatic-sales-label" class={Strong}>{p.automatic_sales_switch()}</span>
                                <span id="automatic-sales-state" class={Muted}>
                                    match (sales.enabled, &sales.absorb_from) {
                                        (true, Some(at)) => { {p.automatic_sales_on_since(&clock.moment(at))} }
                                        _ => { {p.automatic_sales_off()} }
                                    }
                                </span>
                            </div>
                            if panel.manage {
                                <button
                                    type="submit"
                                    class={Switch}
                                    role="switch"
                                    aria-checked={if sales.enabled { "true" } else { "false" }}
                                    aria-labelledby="automatic-sales-label"
                                    aria-describedby="automatic-sales-state"
                                ></button>
                            }
                        </form>
                        <p>{p.automatic_sales_explain()}</p>
                        <Fold title={p.automatic_sales_how()} note={None} open={false}>
                            <div class={FoldBody}>
                                <p>{p.automatic_sales_how_reads()}</p>
                                <p>{p.automatic_sales_how_start()}</p>
                                <p>{p.automatic_sales_how_interval()}</p>
                                <p>{p.automatic_sales_how_off()}</p>
                            </div>
                        </Fold>
                        if sales.enabled || sales.open_gaps > 0 {
                            <SalesReads p={p} clock={clock} sales={sales} />
                        }
                    }
                }
            </div>
        </section>
    }
}

/// What the order reads show: a sign-in to finish with its one place to do it, the last read, and
/// the orders waiting to record. It never says every order was read.
#[component(css = ChannelsPage)]
fn SalesReads<'a>(p: Pilot, clock: Clock, sales: &'a AutomaticSales) -> impl Render {
    // Channels names the sign-in page; only an https address is a link.
    let recovery = sales.recovery_url.as_deref().filter(|url| url.starts_with("https://"));
    html! {
        if let Some(sign_in) = &sales.sign_in {
            <div class={Callout::WARNING} role="status">
                <p class={Strong}>
                    if sign_in == "wrong-seller" {
                        {p.automatic_sales_wrong_seller()}
                    } else {
                        {p.automatic_sales_sign_in()}
                    }
                </p>
                <p>{p.automatic_sales_sign_in_explain()}</p>
                if let Some(url) = recovery {
                    <p class={Row}>
                        <a class={outline()} href={url} rel="noreferrer" data-sales-recovery>
                            {p.automatic_sales_open_tcgplayer()}
                        </a>
                    </p>
                }
            </div>
        }
        <dl class={Facts}>
            <div>
                <dt>{p.automatic_sales_last_read()}</dt>
                <dd>
                    match &sales.last_read_at {
                        Some(at) => { {clock.moment(at)} }
                        None => { {p.automatic_sales_not_read()} }
                    }
                </dd>
            </div>
            if sales.open_gaps > 0 {
                <div>
                    <dt>{p.automatic_sales_waiting()}</dt>
                    <dd>{p.number(sales.open_gaps)}</dd>
                </div>
            }
        </dl>
    }
}

/// The orders to check, patched in place when the seller answers one.
#[derive(Id)]
pub struct OrdersToCheckId;

/// Why the seller should look at an order, and what to do about it.
fn check_words(t: ChannelsMsg, p: Pilot, reason: &str) -> &'static str {
    match reason {
        "unmapped" => p.orders_to_check_unmapped(),
        "location" => p.orders_to_check_location(),
        "unidentified" => p.orders_to_check_unidentified(),
        "in-check" => p.orders_to_check_in_check(),
        "cancelled" => t.ebay_sales_cancelled(),
        "late" => p.orders_to_check_late(),
        "sale-absent" => p.orders_to_check_sale_absent(),
        "which-card" => p.orders_to_check_which_card(),
        _ => p.orders_to_check_refused(),
    }
}

/// A TCGplayer connection's orders whose stock Channels could not settle, latest first
/// (`TcgplayerAutomaticSalesStatus.toCheck`). Empty while there are none.
#[component(css = ChannelsPage)]
pub fn OrdersToCheckPanel<'a>(t: ChannelsMsg, p: Pilot, clock: Clock, panel: &'a SalesPanel) -> impl Patch {
    let failed = matches!(panel.refused, Some(SalesRefusal::Order));
    let to_check = panel.sales.as_ref().map(|sales| &sales.to_check).filter(|to_check| to_check.count > 0);
    html! {
        <div id={OrdersToCheckId}>
            if failed {
                <div class={Callout::DANGER} role="alert"><p>{t.ebay_sales_failed()}</p></div>
            }
            if let Some(to_check) = to_check {
                let shown = to_check.orders.len() as u64;
                <section class={Section} aria-labelledby="orders-to-check-title">
                    <h2 id="orders-to-check-title" class={PartTitle {}}>{t.ebay_sales_to_check(to_check.count)}</h2>
                    if shown < to_check.count { <p class={Muted}>{t.ebay_sales_shown(shown)}</p> }
                    <ul class={Cards}>
                        for order in &to_check.orders {
                            <li class={Card}><OrderCheck t={t} p={p} clock={clock} panel={panel} order={order} /></li>
                        }
                    </ul>
                </section>
            }
        </div>
    }
}

/// One order to check: its items (a link to their stock), the order, why, and the answers a seller
/// who may change orders can give.
#[component(css = ChannelsPage)]
fn OrderCheck<'a>(t: ChannelsMsg, p: Pilot, clock: Clock, panel: &'a SalesPanel, order: &'a OrderToCheck) -> impl Render {
    let f = OrderAnswerForm::FIELDS;
    let has = |reason: &str| order.reasons.iter().any(|given| given == reason);
    let in_check = has("in-check");
    html! {
        for item in &order.items {
            let title = match (&item.title, &item.product_id) {
                (Some(title), _) => title.clone(),
                (None, Some(product)) => p.orders_to_check_product(product).to_string(),
                (None, None) => p.orders_to_check_unknown().to_owned(),
            };
            <div>
                <p class={Strong}>
                    if let Some(id) = item.inventory_item_id.as_deref().filter(|_| panel.stock) {
                        <a href={url::StockItem { id, place: Default::default(), check: Default::default() }}>{title}</a>
                    } else {
                        {title}
                    }
                </p>
                <p class={Muted}>
                    if let Some(description) = &item.description { {description} " · " }
                    {t.ebay_sales_quantity(item.quantity)}
                </p>
            </div>
        }
        if order.more_items > 0 { <p class={Muted}>{p.orders_to_check_more(p.number(order.more_items))}</p> }
        <p class={Muted}>
            {t.ebay_sales_order(&order.order_number)}
            if let Some(at) = &order.sold_at { " · " {clock.moment(at)} }
        </p>
        for reason in &order.reasons {
            <p>{check_words(t, p, reason)}</p>
        }
        if has("unmapped") && panel.stock {
            <p><a href={url::SkuReview::default()}>{p.orders_to_check_match()}</a></p>
        }
        for question in &order.cards {
            <ul class={Cards}>
                for choice in &question.choices {
                    let title = choice.title.as_deref().unwrap_or_else(|| p.orders_to_check_unknown());
                    <li>
                        <p class={Strong}>
                            if panel.stock {
                                <a
                                    href={url::StockItem { id: &choice.inventory_item_id, place: Default::default(), check: Default::default() }}
                                >
                                    {title}
                                </a>
                            } else {
                                {title}
                            }
                        </p>
                        <p class={Muted}>
                            if let Some(grade) = &choice.grade { {grade} " · " }
                            {if choice.photo { p.orders_to_check_with_photo() } else { p.orders_to_check_without_photo() }}
                        </p>
                        if panel.manage && choice.can_choose {
                            <form method="post" action={url::ChannelOrdersToCheck { id: &panel.id }} data-patch>
                                <input type="hidden" name={f.order_number} value={&order.order_number}>
                                <input type="hidden" name={f.product_id} value={&question.product_id}>
                                <input type="hidden" name={f.sku_id} value={&question.sku_id}>
                                <input type="hidden" name={f.inventory_item_id} value={&choice.inventory_item_id}>
                                <button
                                    type="submit"
                                    class={outline()}
                                    name={f.outcome}
                                    value="card"
                                    aria-label={p.orders_to_check_this_card_named(title)}
                                >
                                    {p.orders_to_check_this_card()}
                                </button>
                            </form>
                        }
                    </li>
                }
            </ul>
            if question.choices.iter().any(|choice| !choice.can_choose) {
                <p class={Muted}>{p.orders_to_check_by_hand()}</p>
            }
        }
        if panel.manage && has("which-card") { <p>{p.orders_to_check_back_on_sale()}</p> }
        if panel.manage {
            <form class={Row} method="post" action={url::ChannelOrdersToCheck { id: &panel.id }} data-patch>
                <input type="hidden" name={f.order_number} value={&order.order_number}>
                if in_check {
                    <button type="submit" class={outline()} name={f.outcome} value="record">{t.ebay_sales_record()}</button>
                }
                <button type="submit" class={outline()} name={f.outcome} value="handled">
                    {if in_check { t.ebay_sales_counted() } else if has("which-card") { p.orders_to_check_neither() } else { t.ebay_sales_done() }}
                </button>
            </form>
        }
    }
}

#[component(css = ChannelsPage)]
fn MarketChecks<'a>(p: Pilot, checks: &'a crate::api::MarketCoverage) -> impl Render {
    let coverage = p
        .channels_market_coverage(pilot::ChannelsMarketCoverage {
            fresh: p.number(checks.fresh),
            total: p.number(checks.total),
            hours: p.number(checks.window_hours),
        })
        .to_string();
    html! {
        if checks.total == 0 {
            <p class={Muted}>{p.channels_market_empty()}</p>
        } else {
            <Fold title={&coverage} note={None} open={false}>
                <div class={FoldBody}>
                    <p class={Strong}>
                        match checks.latest_minutes {
                            None => { {p.channels_market_none()} }
                            Some(0) => { {p.channels_market_now()} }
                            Some(minutes @ 1..=59) => { {p.channels_market_minutes(p.number(minutes))} }
                            Some(minutes @ 60..=1439) => { {p.channels_market_hours(p.number(minutes / 60))} }
                            Some(1440..=2879) => { {p.channels_market_day()} }
                            Some(minutes) => { {p.channels_market_days(p.number(minutes / 1440))} }
                        }
                    </p>
                    if checks.not_checked > 0 {
                        <p>
                            {p.channels_market_not_checked(pilot::ChannelsMarketNotChecked {
                                hours: p.number(checks.window_hours), count: p.number(checks.not_checked)
                            })}
                        </p>
                    }
                    if checks.unmatched > 0 { <p>{p.channels_market_unmatched(p.number(checks.unmatched))}</p> }
                    <p class={Muted}>{p.channels_market_explain()}</p>
                </div>
            </Fold>
        }
    }
}

/// The eBay journey's state in its words (`channels.ebay.state.*`).
fn ebay_state_word(t: ChannelsMsg, state: EbayState) -> &'static str {
    match state {
        EbayState::Consent => t.ebay_state_consent(),
        EbayState::Declined => t.ebay_state_declined(),
        EbayState::Failed => t.ebay_state_failed(),
        EbayState::PendingSetup => t.ebay_state_pending_setup(),
        EbayState::Connected => t.ebay_state_connected(),
        EbayState::Reauthorize => t.ebay_state_reauthorize(),
        EbayState::Disconnected => t.ebay_state_disconnected(),
    }
}

/// A seller list item's text at `key` (eBay's ids and names are strings).
fn item_text<'a>(item: &'a serde_json::Value, key: &str) -> &'a str {
    item.get(key).and_then(serde_json::Value::as_str).unwrap_or_default()
}

/// A policy type's words (`channels.ebay.setup.{type}`).
fn policy_word(t: ChannelsMsg, kind: &str) -> &'static str {
    match kind {
        "fulfillment" => t.ebay_setup_fulfillment(),
        "payment" => t.ebay_setup_payment(),
        _ => t.ebay_setup_return(),
    }
}

/// The name of the chosen policy or location `id`, or `id` when eBay has it without a name. One eBay
/// does not list says so, as `gone` when the check found that out.
fn item_name(p: Pilot, list: &EbaySetupList, key: &str, id: &str, gone: bool) -> String {
    match list.items.iter().find(|item| item_text(item, key) == id).map(|item| item_text(item, "name")) {
        Some("") => id.to_owned(),
        Some(name) => name.to_owned(),
        None if gone => p.ebay_setup_check_gone().to_string(),
        None => p.ebay_setup_check_not_shown().to_string(),
    }
}

/// eBay seller setup (`EbaySellerSetup`): why it cannot be chosen yet, the current selection by
/// name once the connection is active, and the form that saves a selection, folded once there is one.
#[component(css = ChannelsPage)]
fn EbaySetupPart<'a>(
    t: ChannelsMsg,
    p: Pilot,
    setup: &'a SetupScreen,
    connection_id: &'a str,
    here: &'a str,
    test_account: bool,
) -> impl Render {
    let blocked = setup.blocked();
    let empty = setup.empty();
    let needs_access = !blocked && !empty && setup.needs_access();
    let refused = setup.refused.or(matches!(setup.state, SetupState::Error).then_some(SetupRefusal::Failed));
    let current = match &setup.state {
        SetupState::Loaded { setup: read, active: true, .. } => read.selection.as_ref(),
        _ => None,
    };
    let broken = matches!(&setup.state, SetupState::Loaded { setup: read, .. } if !read.problems.is_empty());
    let gone = |read: &EbaySetup, item: &str, key: &str| {
        read.problems.iter().any(|problem| problem.item == item && problem.key == key && problem.reason == "missing")
    };
    html! {
        <section class={Section} aria-labelledby="ebay-setup">
            <h2 id="ebay-setup" class={PartTitle {}}>{t.ebay_setup_title()}</h2>
            if let Some(refused) = refused {
                <div class={Callout::DANGER} role="alert">
                    <p class={Strong}>{t.ebay_setup_error()}</p>
                    <p>
                        {match refused {
                            SetupRefusal::Failed => t.ebay_setup_retry(),
                            SetupRefusal::LocationPermission => t.ebay_setup_location_permission(),
                            SetupRefusal::LocationAddress => t.ebay_setup_location_address(),
                            SetupRefusal::LocationUnconfirmed => t.ebay_setup_location_unconfirmed(),
                        }}
                    </p>
                    if refused == SetupRefusal::LocationAddress {
                        <p><a href={url::inventory::Locations::default()}>{t.connections_locations()}</a></p>
                    }
                    if refused == SetupRefusal::LocationPermission && !needs_access {
                        <EbayAuthorizeForm t={t} connection_id={Some(connection_id)} publication={true} here={here} />
                    }
                </div>
            }
            if blocked {
                <div class={Callout::WARNING} role="status">
                    <p class={Strong}>{t.ebay_setup_incomplete()}</p>
                    <p>{t.ebay_setup_retry()}</p>
                </div>
            }
            if let SetupState::Loaded { setup: read, locations, .. } = &setup.state {
                if let Some(selection) = current {
                    if broken {
                        <EbaySetupProblems t={t} p={p} setup={read} selection={selection} locations={locations} choose={!empty} />
                    } else if read.rechecking {
                        <div class={Callout::INFO} role="status">
                            <p class={Strong}>{p.ebay_setup_check_rechecking()}</p>
                            <p>{p.ebay_setup_check_rechecking_hint()}</p>
                        </div>
                    } else {
                        <div class={Callout::SUCCESS} role="status">
                            <p class={Strong}>{t.ebay_setup_activated()}</p>
                            <p>{t.ebay_setup_saved()}</p>
                        </div>
                    }
                    <ul class={Scopes}>
                        for ((kind, key), list) in POLICY_TYPES.into_iter().zip(read.lists.policies()) {
                            for choice in selection.policies.iter().filter(|c| c.policy_type == kind) {
                                <li>
                                    {format!(
                                        "{}: {}",
                                        policy_word(t, kind),
                                        item_name(p, list, key, &choice.policy_id, gone(read, kind, &choice.policy_id))
                                    )}
                                </li>
                            }
                        }
                        for pair in &selection.location_pairs {
                            <li>
                                {format!(
                                    "{}: {}",
                                    locations
                                        .iter()
                                        .find(|l| l.storage_location_id == pair.storage_location_id)
                                        .map_or(pair.storage_location_id.as_str(), |l| l.name.as_str()),
                                    item_name(
                                        p,
                                        &read.lists.locations,
                                        "merchantLocationKey",
                                        &pair.merchant_location_key,
                                        gone(read, "location", &pair.merchant_location_key)
                                    )
                                )}
                            </li>
                        }
                    </ul>
                }
                if !blocked && empty {
                    <p>{t.ebay_setup_empty()}</p>
                    <p class={Row}>
                        <a
                            class={outline()}
                            href={if test_account { "https://www.sandbox.ebay.com/sh/ovw" } else { "https://www.ebay.com/sh/ovw" }}
                        >
                            {t.ebay_setup_seller_hub()}
                        </a>
                        <a class={outline()} href={url::inventory::Locations::default()}>{t.connections_locations()}</a>
                    </p>
                }
                if needs_access {
                    <p>{t.ebay_setup_needs_access()}</p>
                    <EbayAuthorizeForm t={t} connection_id={Some(connection_id)} publication={true} here={here} />
                }
                if !blocked && !empty && !needs_access {
                    if current.is_some() {
                        <Fold title={t.ebay_setup_change()} note={None} open={setup.editing || broken}>
                            <EbaySetupForm t={t} setup={setup} connection_id={connection_id} here={here} />
                        </Fold>
                    } else {
                        <EbaySetupForm t={t} setup={setup} connection_id={connection_id} here={here} />
                    }
                }
            }
        </section>
    }
}

/// What eBay will not take a new listing with, and the one thing that fixes it: choosing again, or
/// making one on eBay first when nothing is left there to `choose`. Only what eBay still has can be
/// fixed there instead.
#[component(css = ChannelsPage)]
fn EbaySetupProblems<'a>(
    t: ChannelsMsg,
    p: Pilot,
    setup: &'a EbaySetup,
    selection: &'a EbaySetupSelection,
    locations: &'a [SetupLocation],
    choose: bool,
) -> impl Render {
    let policies = setup.problems.iter().any(|problem| problem.item != "location");
    let missing = setup.problems.iter().any(|problem| problem.reason == "missing");
    html! {
        <div class={Callout::WARNING} role="alert">
            <p class={Strong}>{p.ebay_setup_check_title()}</p>
            <ul>
                for problem in &setup.problems {
                    if problem.item == "location" {
                        for pair in selection.location_pairs.iter().filter(|pair| pair.merchant_location_key == problem.key) {
                            let name = locations
                                .iter()
                                .find(|location| location.storage_location_id == pair.storage_location_id)
                                .map_or(pair.storage_location_id.as_str(), |location| location.name.as_str());
                            <li>
                                if problem.reason == "missing" {
                                    {p.ebay_setup_check_location_missing(name)}
                                } else {
                                    {p.ebay_setup_check_location_off(name)}
                                }
                            </li>
                        }
                    } else {
                        <li>
                            {match (problem.item.as_str(), problem.reason == "missing") {
                                ("fulfillment", true) => p.ebay_setup_check_fulfillment_missing(),
                                ("fulfillment", false) => p.ebay_setup_check_fulfillment_vehicles(),
                                ("payment", true) => p.ebay_setup_check_payment_missing(),
                                ("payment", false) => p.ebay_setup_check_payment_vehicles(),
                                (_, true) => p.ebay_setup_check_return_missing(),
                                (_, false) => p.ebay_setup_check_return_vehicles(),
                            }}
                        </li>
                    }
                }
            </ul>
            <p>{if policies { p.ebay_setup_check_stops_all() } else { p.ebay_setup_check_stops_some() }}</p>
            if choose && missing {
                <p>{p.ebay_setup_check_fix_here(t.ebay_setup_replace())}</p>
            } else if choose {
                <p>{p.ebay_setup_check_fix(t.ebay_setup_replace())}</p>
            } else if missing {
                <p>{p.ebay_setup_check_fix_new()}</p>
            }
            if !missing { <p>{p.ebay_setup_check_fix_on_ebay()}</p> }
        </div>
    }
}

/// Continue to eBay's consent, or Renew for a connection it already has.
#[component(css = ChannelsPage)]
fn EbayAuthorizeForm<'a>(t: ChannelsMsg, connection_id: Option<&'a str>, publication: bool, here: &'a str) -> impl Render {
    let f = EbayForm::FIELDS;
    html! {
        <form class={Form} method="post" action={here}>
            <input type="hidden" name={f.intent} value="authorize">
            <input type="hidden" name={f.connection_id} value={connection_id.unwrap_or_default()}>
            <input type="hidden" name={f.publication} value={if publication { "true" } else { "false" }}>
            <p class={Row}>
                <button type="submit" class={primary()}>
                    {if connection_id.is_some() { t.ebay_reauthorize() } else { t.ebay_connect() }}
                </button>
            </p>
        </form>
    }
}

/// A storage location by name, with the postal code and country a new eBay location would get.
fn ships_from(location: &SetupLocation) -> String {
    let from = &location.ship_from_address;
    let place: Vec<&str> = [from.postal_code.as_str(), from.country.as_str()].into_iter().filter(|p| !p.is_empty()).collect();
    if place.is_empty() { location.name.clone() } else { format!("{} ({})", location.name, place.join(", ")) }
}

/// The form that saves a selection. Its selects take the form's width, and a pair's two selects
/// sit side by side from 48rem. Where Channels may create an eBay location, a pair without one
/// says so, and a seller with one storage location and nothing on eBay is only told what is made.
#[component(css = ChannelsPage)]
fn EbaySetupForm<'a>(t: ChannelsMsg, setup: &'a SetupScreen, connection_id: &'a str, here: &'a str) -> impl Render {
    let f = EbayForm::FIELDS;
    html! {
        if let SetupState::Loaded { setup: read, locations, active, draft } = &setup.state {
            let creates = read.can_create_locations;
            let on_ebay = &read.lists.locations.items;
            let settled = match locations.as_slice() {
                [location] if creates && on_ebay.is_empty() => Some(location),
                _ => None,
            };
            <form class={(Form, Setup)} method="post" action={here}>
                <input type="hidden" name={f.connection_id} value={connection_id}>
                <input
                    type="hidden"
                    name={f.setup_generation}
                    value={read.selection.as_ref().map_or(0, |s| s.setup_generation).to_string()}
                >
                for (index, (kind, id_key)) in POLICY_TYPES.iter().enumerate() {
                    <label class={Field}>
                        <span class={Strong}>{policy_word(t, kind)}</span>
                        <select
                            name={[f.fulfillment_policy_id, f.payment_policy_id, f.return_policy_id][index]}
                            required
                        >
                            <option value="">{t.ebay_setup_choose()}</option>
                            for item in &read.lists.policies()[index].items {
                                <option
                                    value={item_text(item, id_key)}
                                    selected={item_text(item, id_key) == draft.policies[index]}
                                >
                                    {item_text(item, "name")}
                                </option>
                            }
                        </select>
                    </label>
                }
                if let Some(location) = settled {
                    <input type="hidden" name={f.storage_location_id} value={&location.storage_location_id}>
                    <p>
                        <span class={Strong}>{t.ebay_setup_will_create()}</span>
                        " "
                        {ships_from(location)}
                    </p>
                } else {
                    <p>{t.ebay_setup_pairs()}</p>
                    <ol class={Pairs}>
                        for pair in &draft.pairs {
                            <li class={Pair}>
                                <label class={Field}>
                                    <span class={Strong}>{t.connections_locations()}</span>
                                    <select name={f.storage_location_id}>
                                        <option value="">{t.ebay_setup_unpaired()}</option>
                                        for location in locations {
                                            <option
                                                value={&location.storage_location_id}
                                                selected={location.storage_location_id == pair.storage_location_id}
                                            >
                                                {if creates { ships_from(location) } else { location.name.clone() }}
                                            </option>
                                        }
                                    </select>
                                </label>
                                if !(creates && on_ebay.is_empty()) {
                                    <label class={Field}>
                                        <span class={Strong}>{t.ebay_setup_location()}</span>
                                        <select name={f.merchant_location_key}>
                                            <option value="">
                                                {if creates { t.ebay_setup_create_location() } else { t.ebay_setup_unpaired() }}
                                            </option>
                                            for item in on_ebay {
                                                <option
                                                    value={item_text(item, "merchantLocationKey")}
                                                    selected={item_text(item, "merchantLocationKey") == pair.merchant_location_key}
                                                >
                                                    {match item_text(item, "name") {
                                                        "" => item_text(item, "merchantLocationKey"),
                                                        name => name,
                                                    }}
                                                </option>
                                            }
                                        </select>
                                    </label>
                                }
                            </li>
                        }
                    </ol>
                }
                if creates { <p class={Muted}>{t.ebay_setup_create_note()}</p> }
                <p class={Row}>
                    if settled.is_none() {
                        <button
                            type="submit"
                            class={outline()}
                            name={f.intent}
                            value="add-pair"
                            formnovalidate
                            disabled={draft.pairs.len() >= MAX_PAIRS}
                        >
                            {t.ebay_setup_add_pair()}
                        </button>
                    }
                    <button type="submit" class={primary()} name={f.intent} value="select-setup">
                        {if *active { t.ebay_setup_replace() } else { t.ebay_setup_activate() }}
                    </button>
                </p>
            </form>
        }
    }
}

/// eBay's permissions by the last word of their scope, in the order consent explains them.
const PERMISSIONS: [&str; 6] = [
    "commerce.identity.readonly",
    "sell.account.readonly",
    "sell.inventory",
    "sell.inventory.readonly",
    "sell.listing.read",
    "sell.fulfillment",
];

/// What consent asks for: what each permission allows, the scopes themselves folded (open when one
/// has no words here), and Continue, or Renew for a live connection.
#[component(css = ChannelsPage)]
fn EbayConsentCard<'a>(t: ChannelsMsg, screen: &'a EbayScreen, here: &'a str) -> impl Render {
    let live = screen.live();
    let asked: Vec<&str> = screen.scopes.iter().filter_map(|scope| scope.rsplit('/').next()).collect();
    let unexplained = asked.iter().any(|permission| !PERMISSIONS.contains(permission));
    // Updating inventory includes reading it.
    let updates = asked.contains(&"sell.inventory");
    let shown = PERMISSIONS.into_iter().filter(move |p| asked.contains(p) && !(updates && *p == "sell.inventory.readonly"));
    html! {
        <div class={(Card, Tinted)}>
            <p>{t.ebay_consent()}</p>
            <ul class={Scopes}>
                for permission in shown {
                    <li>
                        {match permission {
                            "commerce.identity.readonly" => t.ebay_allows_identity(),
                            "sell.account.readonly" => t.ebay_allows_policies(),
                            "sell.inventory" => t.ebay_allows_inventory(),
                            "sell.inventory.readonly" => t.ebay_allows_inventory_read(),
                            "sell.listing.read" => t.ebay_allows_listings(),
                            _ => t.ebay_allows_orders(),
                        }}
                    </li>
                }
            </ul>
            <Fold title={t.ebay_permissions()} note={None} open={unexplained}>
                <ul class={Scopes}>
                    for scope in &screen.scopes {
                        <li>{scope}</li>
                    }
                </ul>
            </Fold>
            if screen.state == EbayState::Reauthorize { <p class={Muted}>{t.ebay_stays_paused()}</p> }
            <EbayAuthorizeForm t={t} connection_id={live} publication={screen.publication} here={here} />
        </div>
    }
}

/// The eBay sales panel, patched in place when the seller answers an order.
#[derive(Id)]
pub struct EbaySalesId;

/// What a live connection's eBay orders show (`EbaySalesStatus`): access to renew, or how far the
/// orders were read, then the orders to check. Empty while there is nothing to say.
#[component(css = ChannelsPage)]
pub fn EbaySalesPanel<'a>(t: ChannelsMsg, p: Pilot, clock: Clock, panel: Option<&'a EbaySalesScreen>) -> impl Patch {
    html! {
        <div id={EbaySalesId}>
            if let Some(panel) = panel.filter(|panel| panel.shown()) {
                <section class={Section} aria-labelledby="ebay-sales-title">
                    <h2 id="ebay-sales-title" class={PartTitle {}}>{t.ebay_sales_title()}</h2>
                    if panel.failed {
                        <div class={Callout::DANGER} role="alert"><p>{t.ebay_sales_failed()}</p></div>
                    }
                    if panel.needs_access() {
                        <EbaySalesAccess t={t} panel={panel} />
                    } else if panel.reads() {
                        <EbaySalesRead t={t} p={p} clock={clock} panel={panel} />
                    }
                    if panel.sales.to_check.count > 0 {
                        <EbayOrdersToCheck t={t} p={p} clock={clock} panel={panel} />
                    }
                </section>
            }
        </div>
    }
}

/// Orders eBay will not show until the seller renews access, with the one button that does it.
#[component(css = ChannelsPage)]
fn EbaySalesAccess<'a>(t: ChannelsMsg, panel: &'a EbaySalesScreen) -> impl Render {
    html! {
        <div class={Callout::WARNING} role="status">
            <p class={Strong}>{t.ebay_sales_access_title()}</p>
            <p>{if panel.sales.access { t.ebay_sales_access_refused() } else { t.ebay_sales_access_needed() }}</p>
            if panel.renewable { <EbayRenewButton t={t} id={&panel.id} /> }
        </div>
    }
}

/// A live connection whose access Channels stopped renewing: what that costs, and the button.
#[component(css = ChannelsPage)]
fn EbayRenewalNeeded<'a>(t: ChannelsMsg, p: Pilot, id: &'a str) -> impl Render {
    html! {
        <div class={Callout::WARNING} role="status">
            <p class={Strong}>{p.ebay_access_title()}</p>
            <p>{p.ebay_access_why()}</p>
            <EbayRenewButton t={t} id={id} />
        </div>
    }
}

/// Goes to eBay's consent for connection `id`, keeping what it may do.
#[component(css = ChannelsPage)]
fn EbayRenewButton<'a>(t: ChannelsMsg, id: &'a str) -> impl Render {
    let f = EbayForm::FIELDS;
    html! {
        <form class={Row} method="post" action={url::EbayConnect { place: EbayPlace::connection(id) }}>
            <input type="hidden" name={f.intent} value="authorize">
            <input type="hidden" name={f.connection_id} value={id}>
            <input type="hidden" name={f.publication} value="true">
            <button type="submit" class={primary()}>{t.ebay_reauthorize()}</button>
        </form>
    }
}

/// How far the orders were read, and that reads are failing while they are.
#[component(css = ChannelsPage)]
fn EbaySalesRead<'a>(t: ChannelsMsg, p: Pilot, clock: Clock, panel: &'a EbaySalesScreen) -> impl Render {
    html! {
        <p class={Muted}>{t.ebay_sales_explain()}</p>
        <dl class={Facts}>
            <div>
                <dt>{t.ebay_sales_read_through()}</dt>
                <dd>
                    match &panel.sales.read_through {
                        Some(at) => { {clock.moment(at)} }
                        None => { {t.ebay_sales_not_read()} }
                    }
                </dd>
            </div>
        </dl>
        if panel.sales.problem.is_some() { <p role="status">{t.ebay_sales_problem()}</p> }
    }
}

/// Why the seller should look at an order line, and what to do about it.
fn order_words(t: ChannelsMsg, order: &crate::api::EbayOrderToCheck) -> &'static str {
    match (order.reason.as_str(), order.detail.as_deref()) {
        ("cancelled", _) => t.ebay_sales_cancelled(),
        ("refunded", _) => t.ebay_sales_refunded(),
        ("quantity-changed", _) => t.ebay_sales_quantity_changed(),
        ("in-check", _) => t.ebay_sales_in_check(),
        ("unmapped", Some("storage-location-not-bound")) => t.ebay_sales_unmapped_location(),
        ("unmapped", _) => t.ebay_sales_unmapped(),
        _ => t.ebay_sales_refused(),
    }
}

/// The orders to check, latest first: the item (a link to its stock), the order, why, and the
/// answers a seller who may change orders can give.
#[component(css = ChannelsPage)]
fn EbayOrdersToCheck<'a>(t: ChannelsMsg, p: Pilot, clock: Clock, panel: &'a EbaySalesScreen) -> impl Render {
    let f = EbayOrderForm::FIELDS;
    let to_check = &panel.sales.to_check;
    let shown = to_check.orders.len() as u64;
    html! {
        <h3 class={SubTitle {}}>{t.ebay_sales_to_check(to_check.count)}</h3>
        if shown < to_check.count { <p class={Muted}>{t.ebay_sales_shown(shown)}</p> }
        <ul class={Cards}>
            for order in &to_check.orders {
                let title = order.title.as_deref().unwrap_or(t.ebay_sales_untitled());
                <li class={Card}>
                    <p class={Strong}>
                        if let Some(item) = order.inventory_item_id.as_deref() {
                            <a href={url::StockItem { id: item, place: Default::default(), check: Default::default() }}>
                                {title}
                            </a>
                        } else {
                            {title}
                        }
                    </p>
                    <p class={Muted}>
                        {t.ebay_sales_order(&order.order_id)} " · " {clock.moment(&order.sold_at)}
                        if let Some(quantity) = order.quantity { " · " {t.ebay_sales_quantity(quantity)} }
                    </p>
                    <p>{order_words(t, order)}</p>
                    if panel.manage {
                        <form class={Row} method="post" action={url::EbayOrders { id: &panel.id }} data-patch>
                            <input type="hidden" name={f.order_id} value={&order.order_id}>
                            <input type="hidden" name={f.line_item_id} value={&order.line_item_id}>
                            if order.reason == "in-check" {
                                <button type="submit" class={outline()} name={f.outcome} value="record">
                                    {t.ebay_sales_record()}
                                </button>
                            }
                            <button type="submit" class={outline()} name={f.outcome} value="handled">
                                {if order.reason == "in-check" { t.ebay_sales_counted() } else { t.ebay_sales_done() }}
                            </button>
                        </form>
                    }
                </li>
            }
        </ul>
    }
}

/// Connect eBay (`EbayConnectionJourney`): where the journey is, what consent asks for with
/// Continue (Renew for a live connection) where eBay is configured, Disconnect for a live
/// connection, and Back to channels.
#[component(css = ChannelsPage)]
pub fn EbayPage<'a>(t: ChannelsMsg, p: Pilot, clock: Clock, screen: &'a EbayScreen, place: &'a EbayPlace) -> impl Render {
    let here = url::EbayConnect { place: place.clone() }.href();
    let live = screen.live();
    let state = ebay_state_word(t, screen.state);
    let f = EbayForm::FIELDS;
    // A connection that needs nothing from eBay's consent folds it.
    let settled = matches!(screen.state, EbayState::Connected | EbayState::PendingSetup);
    html! {
        <div class={Page}>
            <header class={HeadStack {}}>
                <BackLink href={&url::Channels::default().href()} label={t.ebay_back()} />
                <h1 class={PageTitle {}}>{if live.is_some() { t.ebay_title_connected() } else { t.ebay_title() }}</h1>
                if live.is_none() { <p class={Muted}>{t.ebay_description()}</p> }
                if screen.test_account {
                    <p class={Row}>
                        <span class={Badge { tone: BadgeTone::Neutral, emphasis: BadgeEmphasis::Soft }}>
                            {t.ebay_test_account()}
                        </span>
                        <span class={Muted}>{t.ebay_test_note()}</span>
                    </p>
                }
            </header>
            <EbayGoneLink p={p} count={screen.gone} />
            if let Some(id) = screen.to_renew() { <EbayRenewalNeeded t={t} p={p} id={id} /> }
            <EbaySalesPanel t={t} p={p} clock={clock} panel={screen.sales.as_ref()} />
            if let (Some(setup), Some(id)) = (&screen.setup, screen.connection_id.as_deref()) {
                <EbaySetupPart t={t} p={p} setup={setup} connection_id={id} here={&here} test_account={screen.test_account} />
            }
            <section class={Section} aria-labelledby="ebay-state">
                <h2 id="ebay-state" class={PartTitle {}}>{state}</h2>
                if let Some(id) = live.filter(|_| screen.state == EbayState::Connected && screen.authorization_available) {
                    <EbayCheckPanel t={t} p={p} clock={clock} id={id} screen={screen.matches.as_ref()} reason={None} />
                    <p class={Row}><a class={outline()} href={url::EbayNewListings { id }}>{p.ebay_new_open()}</a></p>
                }
                if matches!(screen.state, EbayState::Failed | EbayState::Declined) {
                    <div class={Callout::WARNING} role="alert">
                        <p class={Strong}>{state}</p>
                        <p>{t.ebay_try_again()}</p>
                    </div>
                }
                if screen.state == EbayState::Disconnected {
                    <div class={Callout::WARNING} role="status">
                        <p class={Strong}>{state}</p>
                        <p>{t.ebay_unconfirmed()}</p>
                    </div>
                }
                if screen.state == EbayState::PendingSetup {
                    <p>{t.ebay_setup_required()}</p>
                }
                if screen.authorization_available {
                    if settled {
                        <Fold title={t.ebay_reauthorize()} note={None} open={false}>
                            <EbayConsentCard t={t} screen={screen} here={&here} />
                        </Fold>
                    } else {
                        <EbayConsentCard t={t} screen={screen} here={&here} />
                    }
                }
                if let Some(id) = live {
                    <form class={Inline} method="post" action={&here}>
                        <input type="hidden" name={f.intent} value="disconnect">
                        <input type="hidden" name={f.connection_id} value={id}>
                        <button type="submit" class={outline()}>{t.ebay_disconnect()}</button>
                    </form>
                }
            </section>
        </div>
    }
}

#[derive(Id)]
pub struct EbayMatchesId;

#[derive(Id)]
pub struct EbayCheckId;

fn matches_url(id: &str, compact: bool) -> url::EbayMatches<'_> {
    url::EbayMatches { id, place: crate::ebay_matches::Place { compact: compact.then(|| "yes".to_owned()), added: None } }
}

#[component(css = ChannelsPage)]
pub fn EbayCheckPanel<'a>(
    t: ChannelsMsg,
    p: Pilot,
    clock: Clock,
    id: &'a str,
    screen: Option<&'a crate::ebay_matches::Matches>,
    reason: Option<&'static str>,
) -> impl Patch {
    html! {
        <div id={EbayCheckId}>
            if let Some(check) = screen {
                if let Some(reason) = check.deferred.as_deref() {
                    <p class={Muted} role="status">{deferred_words(t, clock, reason, check.deferred_at.as_deref())}</p>
                }
            }
            if let Some(check) = screen.filter(|m| !m.state.is_empty()) {
                <EbayCheck t={t} p={p} id={id} check={check} compact={true} />
            } else {
                if let Some(message) = reason { <p role="alert">{message}</p> }
                if screen.is_some_and(|m| !m.summary) {
                    <p><a href={matches_url(id,false)}>{t.ebay_matches_results()}</a></p>
                }
                if screen.and_then(|m| m.deferred.as_deref()).is_none() {
                    <form method="post" action={matches_url(id,true)} data-patch>
                        <button class={primary()} type="submit">{t.ebay_matches_open()}</button>
                    </form>
                }
            }
        </div>
    }
}

fn offer_price(t: ChannelsMsg, value: Option<&str>) -> Option<String> {
    let price = platform::money::decimal(value?)?;
    Some(t.money(price, Currency::parse("USD")?).to_string())
}

#[component(css = ChannelsPage, js = ChannelsPage)]
fn EbayCheck<'a>(t: ChannelsMsg, p: Pilot, id: &'a str, check: &'a crate::ebay_matches::Matches, compact: bool) -> impl Render {
    let model = matches_url(id, compact);
    html! {
        <div class={Section}>
            if check.state == "checking" {
                <h2 class={PartTitle {}}>
                    {if check.moving.is_some() { p.ebay_move_moving() } else { t.ebay_matches_checking() }}
                </h2>
                <p role="status" class={Strong}>
                    if let Some(moving) = &check.moving {
                        {p.ebay_move_progress(pilot::EbayMoveProgress { done: moving.done, of: moving.of })}
                    } else if let Some(total) = check.total {
                        {t.ebay_matches_progress(EbayMatchesProgress {checked:check.checked,total})}
                    } else {
                        {t.ebay_matches_starting()}
                    }
                </p>
                <p class={Muted}>{t.ebay_matches_background()}</p>
                <form method="get" action={&model} data-patch on:connect={js::poll(target,signal)}>
                    if compact { <input type="hidden" name={crate::ebay_matches::Place::FIELDS.compact} value="yes"> }
                    <button class={outline()} type="submit">{t.ebay_matches_refresh()}</button>
                </form>
            } else {
                <p class={Strong} role="alert">
                    {match check.reason.as_deref() {
                        Some("generation-conflict") => t.ebay_matches_stale(),
                        Some("inventory-changing") => t.ebay_matches_changing(),
                        Some("adoption-uncertain") if check.adoption.is_some() => p.ebay_move_unchecked(),
                        Some("adoption-uncertain") => t.ebay_matches_legacy_uncertain(),
                        _ if check.confirmation_failed && check.confirmable() => p.ebay_move_not_applied(),
                        _ if check.confirmation_failed => t.ebay_matches_not_applied(),
                        _ => t.ebay_matches_incomplete(),
                    }}
                </p>
                if let Some(total) = check.total {
                    <p class={Muted}>{t.ebay_matches_progress(EbayMatchesProgress {checked:check.checked,total})}</p>
                }
                <form method="post" action={&model} data-patch>
                    <button class={primary()} type="submit">{t.ebay_matches_retry()}</button>
                </form>
            }
            if !check.confirmation_failed { <p class={Muted}>{t.ebay_matches_paused()}</p> }
        </div>
    }
}

/// The seller chooses stock for ambiguous offers only. Unmatched rows never turn into stock.
#[component(css = ChannelsPage)]
pub fn EbayMatchesPage<'a>(
    t: ChannelsMsg,
    p: Pilot,
    clock: Clock,
    id: &'a str,
    screen: Option<&'a crate::ebay_matches::Matches>,
    reason: Option<&'static str>,
    unmoved: Option<&'a crate::ebay_matches::Unmoved>,
    adding: crate::ebay_matches::Adding<'a>,
    // The seller can give listings a custom label from here.
    labels: bool,
) -> impl Patch {
    let model = matches_url(id, false);
    let f = crate::ebay_matches::Choices::FIELDS;
    html! {
        <section id={EbayMatchesId} class={Page}>
            <header class={HeadStack {}}>
                <BackLink href={&url::EbayConnect { place: EbayPlace::connection(id) }.href()} label={t.ebay_matches_back()} />
                <h1 class={PageTitle {}}>{t.ebay_matches_title()}</h1>
                <p class={Muted}>{t.ebay_matches_intro()}</p>
            </header>
            <EbayGoneLink p={p} count={adding.gone} />
            if let Some(number) = adding.added {
                <p class={Callout::SUCCESS} role="status">{p.ebay_slab_added(number)}</p>
            }
            if let Some(unmoved) = unmoved {
                <p class={Callout::WARNING} role="alert">{&unmoved.words}</p>
            } else if let Some(words) = screen
                .and_then(|m| m.deferred.as_deref().zip(m.deferred_at.as_deref()))
                .map(|(reason, at)| deferred_words(t, clock, reason, Some(at)))
                .or_else(|| screen.and_then(|m| m.deferred.as_deref()).map(|reason| deferred_words(t, clock, reason, None))) {
                <p class={Callout::INFO} role="status">{words}</p>
            }
            if let Some(check) = screen.filter(|m| !m.state.is_empty()) {
                <EbayCheck t={t} p={p} id={id} check={check} compact={false} />
            }
            if let Some(screen) = screen.filter(|m| m.state.is_empty() || m.kept()) {
                <div class={Row} role="status">
                    <span class={Badge { tone: BadgeTone::Success, emphasis: BadgeEmphasis::Soft }}>
                        {t.ebay_matches_linked()} ": " {screen.linked}
                    </span>

                    <span class={Badge { tone: BadgeTone::Warning, emphasis: BadgeEmphasis::Soft }}>
                        {t.ebay_matches_review()} ": " {screen.needs_review}
                    </span>
                    <span class={Badge { tone: BadgeTone::Neutral, emphasis: BadgeEmphasis::Soft }}>
                        {t.ebay_matches_held()} ": " {screen.untouched}
                    </span>
                </div>
                if screen.summary && screen.held {
                    <p class={Callout::INFO}>{t.ebay_matches_summary()}</p>
                }
                if !screen.summary && screen.found == 0 && screen.legacy.as_ref().is_none_or(|l| l.rows.is_empty()) {
                    <p class={Strong}>{t.ebay_matches_empty()}</p>
                }
                if screen.needs_access {
                    <div class={Callout::INFO}>
                        <p>{t.ebay_matches_read_only()}</p>
                        <a
                            href={url::EbayConnect { place: EbayPlace { publication: Some("true".to_owned()), ..EbayPlace::connection(id) } }}
                        >
                            {t.ebay_matches_access()}
                        </a>
                    </div>
                }
                if screen.held && !screen.summary && !screen.can_review && !screen.needs_access {
                    <p class={Callout::INFO}>{t.ebay_matches_unverified()}</p>
                }
                if screen.can_review && screen.confirmable() {
                    if screen.deferred.is_none() {
                        <form class={Section} method="post" action={&model} data-patch>
                            <input type="hidden" name={f.intent} value="review">
                            <input type="hidden" name={f.proof} value={&screen.proof}>
                            if screen.unknown > 0 {
                                <h2 class={PartTitle {}}>{t.ebay_matches_unidentified()}</h2>
                                <p class={Muted}>{t.ebay_matches_unidentified_hold()}</p>
                                for row in screen.rows.iter().filter(|r| r.status == "unknown") {
                                    <div class={Card}>
                                        <span class={Strong}>{row.title.as_deref().unwrap_or(t.ebay_matches_unknown())}</span>
                                        <OfferFacts t={t} row={row} />
                                    </div>
                                }
                                for row in screen.legacy.iter().flat_map(|l| &l.rows).filter(|r| r.identity == "unknown") {
                                    <div class={Card}>
                                        <span class={Strong}>{row.title.as_deref().unwrap_or(t.ebay_matches_unknown())}</span>
                                        <LegacyFacts t={t} row={row} />
                                        <AddSlab p={p} id={id} row={row} adding={adding} />
                                    </div>
                                }
                                <label class={Row}>
                                    <input type="checkbox" name={f.confirm_unknown} value="yes">
                                    <span class={Strong}>{t.ebay_matches_not_ours()}</span>
                                </label>
                            }
                            if screen.needs_review > 0 {
                                <h2 class={PartTitle {}}>{t.ebay_matches_review()}</h2>
                                <p class={Muted}>{t.ebay_matches_choose()}</p>
                            }
                            for row in screen.rows.iter().filter(|r| r.leave_key.is_some()) {
                                <label class={Card}>
                                    <span class={Strong}>{row.title.as_deref().unwrap_or(t.ebay_matches_unknown())}</span>
                                    <OfferFacts t={t} row={row} />
                                    <select name={f.choices}>
                                        <option value="">{t.ebay_matches_later()}</option>
                                        <option value={row.leave_key.as_deref().unwrap_or_default()}>
                                            {t.ebay_matches_skip()}
                                        </option>
                                        for choice in &row.choices {
                                            <option value={&choice.key}>
                                                {&choice.title}
                                                if let Some(subtitle) = &choice.subtitle { " · " {subtitle} }
                                                " · " {t.ebay_matches_quantity(choice.quantity)}
                                                if let Some(price) = offer_price(t, choice.price_usd.as_deref()) {
                                                    " · " {price}
                                                }
                                            </option>
                                        }
                                    </select>
                                </label>
                            }
                            <p class={Muted}>{t.ebay_matches_review_hold()}</p>
                            <p class={Row}><button type="submit" class={primary()}>{t.ebay_matches_confirm()}</button></p>
                        </form>
                    }
                }
                if screen.pending > 0 && screen.confirmable() && (screen.deferred.is_none() || screen.management_available) {
                    <form class={Section} method="post" action={&model} data-patch>
                        <h2 class={PartTitle {}}>{t.ebay_matches_preview()}</h2>
                        <p class={Muted}>{t.ebay_matches_protection()}</p>
                        <div class={Row}>
                            <span class={Badge { tone: BadgeTone::Neutral, emphasis: BadgeEmphasis::Soft }}>
                                {t.ebay_matches_prices(screen.price_changes)}
                            </span>
                            <span class={Badge { tone: BadgeTone::Neutral, emphasis: BadgeEmphasis::Soft }}>
                                {t.ebay_matches_quantities(screen.quantity_changes)}
                            </span>
                        </div>
                        <input type="hidden" name={f.intent} value="manage">
                        <input type="hidden" name={f.proof} value={&screen.proof}>
                        <p class={Row}>
                            <button type="submit" class={primary()}>
                                {if screen.pending == 1 { t.ebay_matches_manage_single().to_owned() } else { t.ebay_matches_manage(screen.pending).to_string() }}
                            </button>
                        </p>
                    </form>
                }
                <div class={Cards}>
                    for row in screen.rows.iter().filter(|r| r.leave_key.is_none() && r.status != "unknown") {
                        <section class={Card}>
                            <div class={Row}>
                                match row.status.as_str() {
                                    "linked" => {
                                        <span class={Badge { tone: BadgeTone::Success, emphasis: BadgeEmphasis::Soft }}>
                                            {t.ebay_matches_linked()}
                                        </span>
                                    }
                                    "managed" => {
                                        <span class={Badge { tone: BadgeTone::Success, emphasis: BadgeEmphasis::Soft }}>
                                            {t.ebay_matches_managed()}
                                        </span>
                                    }
                                    "duplicate" => {
                                        <span class={Badge { tone: BadgeTone::Warning, emphasis: BadgeEmphasis::Soft }}>
                                            {t.ebay_matches_duplicate()}
                                        </span>
                                    }
                                    "unmatched" => {
                                        <span class={Badge { tone: BadgeTone::Neutral, emphasis: BadgeEmphasis::Soft }}>
                                            {t.ebay_matches_unmatched()}
                                        </span>
                                    }
                                    _ => { <span class={Muted}>{unsupported_words(t, row.blocker.as_deref())}</span> }
                                }
                            </div>
                            <h2 class={PartTitle {}}>{row.title.as_deref().unwrap_or(t.ebay_matches_unknown())}</h2>
                            <OfferFacts t={t} row={row} />
                        </section>
                    }
                </div>
                if let Some(legacy) = &screen.legacy {
                    <EbayLegacyPanel
                        t={t}
                        p={p}
                        clock={clock}
                        id={id}
                        screen={screen}
                        legacy={legacy}
                        unmoved={unmoved}
                        adding={adding}
                        labels={labels}
                    />
                }
                <p class={Muted}>{t.ebay_matches_scope()}</p>
                if !screen.held && !screen.needs_access && !screen.kept() {
                    <p class={Row}><a class={primary()} href={url::EbayNewListings { id }}>{p.ebay_new_open()}</a></p>
                }
            } else if screen.is_none() {
                <div class={Callout::DANGER} role="alert">
                    <p>{reason.unwrap_or(t.ebay_matches_failed())}</p>
                </div>
            }
            if screen.is_none_or(|m| m.state.is_empty()) {
                <form method="post" action={&model} data-patch>
                    <button type="submit" class={outline()}>
                        {if screen.is_none() { t.ebay_matches_retry() } else { t.ebay_matches_open() }}
                    </button>
                </form>
            }
        </section>
    }
}

#[derive(Id)]
pub struct EbayNewListingsId;

/// What eBay does not have yet: what to do first, one button for everything that can be listed, what
/// is on its way, what eBay refused, and what cannot be listed yet with where to fix it.
#[component(css = ChannelsPage, js = ChannelsPage)]
pub fn EbayNewListingsPage<'a>(
    t: ChannelsMsg,
    p: Pilot,
    id: &'a str,
    listings: Option<&'a NewListings>,
    unsent: Option<Unsent>,
) -> impl Patch {
    let here = url::EbayNewListings { id };
    let f = NewListingsForm::FIELDS;
    let problems = listings.map(|listings| p.ebay_new_problems(listings.blocked()).to_string()).unwrap_or_default();
    html! {
        <section id={EbayNewListingsId} class={Page}>
            <header class={HeadStack {}}>
                <BackLink href={&url::EbayConnect { place: EbayPlace::connection(id) }.href()} label={p.ebay_new_back()} />
                <h1 class={PageTitle {}}>{p.ebay_new_title()}</h1>
                <p class={Muted}>{p.ebay_new_intro()}</p>
            </header>
            if let Some(listings) = listings {
                if let Some(unsent) = unsent {
                    <p class={Callout::WARNING} role="alert">
                        {match unsent {
                            Unsent::Changed => p.ebay_new_unsent(),
                            Unsent::Unconfirmed => p.ebay_new_unconfirmed(),
                        }}
                    </p>
                }
                if let Some(needs) = listings.needs.as_deref() {
                    <EbayNewListingsNeed p={p} id={id} needs={needs} />
                } else if listings.is_empty() {
                    <EmptyState title={p.ebay_new_empty()}><p>{p.ebay_new_empty_hint()}</p></EmptyState>
                }
                if listings.waiting.count > 0 && listings.needs.as_deref() == Some("setup") {
                    <section class={Card}>
                        <h2 class={PartTitle {}}>{p.ebay_new_setup_waiting(listings.waiting.count)}</h2>
                        <p class={Muted}>{p.ebay_new_setup_waiting_hint()}</p>
                    </section>
                } else if listings.waiting.count > 0 && listings.needs.is_some() {
                    <section class={Card}>
                        <h2 class={PartTitle {}}>{p.ebay_new_held_waiting(listings.waiting.count)}</h2>
                        <p class={Muted}>{p.ebay_new_held_waiting_hint()}</p>
                    </section>
                } else if listings.waiting.count > 0 {
                    <section class={Card}>
                        <div role="status"><h2 class={PartTitle {}}>{p.ebay_new_waiting(listings.waiting.count)}</h2></div>
                        <p class={Muted}>{p.ebay_new_waiting_hint()}</p>
                        <form method="get" action={&here} data-patch on:connect={js::poll(target, signal)}>
                            <button class={outline()} type="submit">{p.ebay_new_refresh()}</button>
                        </form>
                    </section>
                }
                if listings.ready.count > 0 {
                    <form class={Section} method="post" action={&here} data-patch>
                        <h2 class={PartTitle {}}>{p.ebay_new_ready(listings.ready.count)}</h2>
                        <p class={Row}>
                            <button type="submit" class={primary()} name={f.listings} value={READY}>
                                {p.ebay_new_list_all(listings.ready.count)}
                            </button>
                        </p>
                        <p class={Muted}>{p.ebay_new_fees()}</p>
                        if listings.ready.count > 1 {
                            <Fold title={p.ebay_new_one_at_a_time()} note={None} open={false}>
                                <div class={FoldBody}>
                                    <ul class={Cards} role="list">
                                        for item in &listings.ready.items {
                                            <li class={(Card, Offer)}>
                                                <EbayNewListing p={p} item={item} />
                                                <button
                                                    type="submit"
                                                    class={outline()}
                                                    name={f.listings}
                                                    value={&item.listing_id}
                                                    aria-label={p.ebay_new_list_named(&item.title)}
                                                >
                                                    {p.ebay_new_list()}
                                                </button>
                                            </li>
                                        }
                                    </ul>
                                    <EbayNewListingsFirst p={p} group={&listings.ready} />
                                </div>
                            </Fold>
                        } else {
                            for item in &listings.ready.items {
                                <div class={Card}><EbayNewListing p={p} item={item} /></div>
                            }
                        }
                    </form>
                }
                if listings.refused.count > 0 {
                    <form class={Section} method="post" action={&here} data-patch>
                        <h2 class={PartTitle {}}>{p.ebay_new_refused(listings.refused.count)}</h2>
                        <ul class={Cards} role="list">
                            for item in &listings.refused.items {
                                <li class={Card}>
                                    <EbayNewListing p={p} item={item} />
                                    match (item.reason.as_deref(), item.message.as_deref()) {
                                        (Some("already-listed"), _) => { <p>{p.ebay_new_refused_already()}</p> }
                                        (Some("unanswered"), _) => { <p>{p.ebay_new_refused_unanswered()}</p> }
                                        (_, Some(message)) => { <p>{p.ebay_new_refused_by_ebay(message)}</p> }
                                        _ => { <p>{p.ebay_new_refused_unexplained()}</p> }
                                    }
                                    <p class={Row}>
                                        if item.reason.as_deref() == Some("already-listed") {
                                            <a class={outline()} href={matches_url(id, false)}>
                                                {p.ebay_new_refused_already_action()}
                                            </a>
                                        }
                                        <button
                                            type="submit"
                                            class={outline()}
                                            name={f.listings}
                                            value={&item.listing_id}
                                            aria-label={p.ebay_new_retry_named(&item.title)}
                                        >
                                            {p.ebay_new_retry()}
                                        </button>
                                    </p>
                                </li>
                            }
                        </ul>
                        <EbayNewListingsFirst p={p} group={&listings.refused} />
                        if listings.refused.count > 1 {
                            <p class={Row}>
                                <button type="submit" class={primary()} name={f.listings} value={REFUSED}>
                                    {p.ebay_new_refused_all()}
                                </button>
                            </p>
                        }
                    </form>
                }
                if listings.without_photo > 0 {
                    <div class={Callout::INFO}>
                        <p>{p.ebay_new_photos(listings.without_photo)}</p>
                        <p><a href={url::SellerListings::default()}>{p.ebay_new_photos_action()}</a></p>
                    </div>
                }
                if listings.blocked() > 0 {
                    <Fold title={&problems} note={None} open={false}>
                        <div class={FoldBody}>
                            for group in &listings.problems {
                                <EbayNewListingsProblem p={p} id={id} group={group} />
                            }
                        </div>
                    </Fold>
                }
            } else {
                <div class={Callout::WARNING} role="alert"><p>{p.ebay_new_failed()}</p></div>
                <p class={Row}><a class={primary()} href={&here}>{p.ebay_new_retry()}</a></p>
            }
        </section>
    }
}

/// The one thing that comes before listing anything, and where to do it.
#[component(css = ChannelsPage, js = ChannelsPage)]
fn EbayNewListingsNeed<'a>(p: Pilot, id: &'a str, needs: &'a str) -> impl Render {
    html! {
        <div class={Callout::INFO} role="status">
            match needs {
                "access" => {
                    <p>{p.ebay_new_needs_access()}</p>
                    <p>
                        <a
                            class={primary()}
                            href={url::EbayConnect { place: EbayPlace { publication: Some("true".to_owned()), ..EbayPlace::connection(id) } }}
                        >
                            {p.ebay_new_needs_access_action()}
                        </a>
                    </p>
                }
                "checking" => {
                    <p>{p.ebay_new_needs_checking()}</p>
                    <form
                        method="get"
                        action={url::EbayNewListings { id }}
                        data-patch
                        on:connect={js::poll(target, signal)}
                    >
                        <button class={outline()} type="submit">{p.ebay_new_refresh()}</button>
                    </form>
                }
                "setup" => {
                    <p>{p.ebay_new_needs_setup()}</p>
                    <p>
                        <a class={primary()} href={url::EbayConnect { place: EbayPlace::connection(id) }}>
                            {p.ebay_new_problem_location_action()}
                        </a>
                    </p>
                }
                "review" => {
                    <p>{p.ebay_new_needs_review()}</p>
                    <p><a class={primary()} href={matches_url(id, false)}>{p.ebay_new_problem_matches_action()}</a></p>
                }
                "settings" => {
                    <p>{p.ebay_new_needs_settings()}</p>
                    <p><a class={primary()} href={publication_href(id)}>{p.ebay_new_needs_settings_action()}</a></p>
                }
                _ => {
                    <p>{p.ebay_new_needs_matches()}</p>
                    <p><a class={primary()} href={matches_url(id, false)}>{p.ebay_new_needs_matches_action()}</a></p>
                }
            }
        </div>
    }
}

/// Cards held back for one reason: what to do about it, and which cards they are.
#[component(css = ChannelsPage)]
fn EbayNewListingsProblem<'a>(p: Pilot, id: &'a str, group: &'a crate::ebay_new_listings::Problem) -> impl Render {
    let (title, hint) = match group.problem.as_str() {
        "matches" => (p.ebay_new_problem_matches(), p.ebay_new_problem_matches_hint()),
        "location" => (p.ebay_new_problem_location(), p.ebay_new_problem_location_hint()),
        "setup" => (p.ebay_new_problem_setup(), p.ebay_new_problem_setup_hint()),
        "price" => (p.ebay_new_problem_price(), p.ebay_new_problem_price_hint()),
        "condition" => (p.ebay_new_problem_condition(), p.ebay_new_problem_condition_hint()),
        "settings" => (p.ebay_new_problem_settings(), p.ebay_new_problem_settings_hint()),
        "sealed" => (p.ebay_new_problem_sealed(), p.ebay_new_problem_sealed_hint()),
        _ => (p.ebay_new_problem_game(), p.ebay_new_problem_game_hint()),
    };
    html! {
        <section class={Section}>
            <h2 class={PartTitle {}}>{title} ": " {group.listings.count}</h2>
            <p class={Muted}>{hint}</p>
            match group.problem.as_str() {
                "matches" => { <p><a href={matches_url(id, false)}>{p.ebay_new_problem_matches_action()}</a></p> }
                "location" | "setup" => {
                    <p>
                        <a href={url::EbayConnect { place: EbayPlace::connection(id) }}>{p.ebay_new_problem_location_action()}</a>
                    </p>
                }
                "settings" => { <p><a href={publication_href(id)}>{p.ebay_new_needs_settings_action()}</a></p> }
                _ => {}
            }
            <ul class={Cards} role="list">
                for item in &group.listings.items {
                    <li class={Card}>
                        <EbayNewListing p={p} item={item} />
                        if let Some(slab) = &item.on_ebay {
                            <p>
                                {match slab.title.as_deref() {
                                    Some(title) => {
                                        p.ebay_new_on_ebay(pilot::EbayNewOnEbay { certificate: &slab.certificate, title }).to_string()
                                    }
                                    None => p.ebay_new_on_ebay_untitled(&slab.certificate).to_string(),
                                }}
                            </p>
                        }
                    </li>
                }
            </ul>
            <EbayNewListingsFirst p={p} group={&group.listings} />
        </section>
    }
}

#[component(css = ChannelsPage)]
fn EbayNewListing<'a>(p: Pilot, item: &'a crate::ebay_new_listings::Item) -> impl Render {
    let price = item.price_minor.zip(Currency::parse("USD"));
    html! {
        <div class={OfferWords}>
            <a class={Strong} href={url::SellerListing { id: &item.listing_id, place: Default::default() }}>{&item.title}</a>
            if let Some(subtitle) = &item.subtitle { <span class={Muted}>{subtitle}</span> }
            if let Some((cents, usd)) = price {
                <span class={Row}>
                    <strong>{p.money(Decimal::new(i128::from(cents), 2), usd)}</strong>
                    if let Some(quantity) = item.quantity.filter(|quantity| *quantity > 1) {
                        <span class={Muted}>{p.ebay_new_quantity(quantity)}</span>
                    }
                </span>
            }
        </div>
    }
}

/// Says so when a group is longer than the page shows.
#[component(css = ChannelsPage)]
fn EbayNewListingsFirst<'a>(p: Pilot, group: &'a crate::ebay_new_listings::Group) -> impl Render {
    html! {
        if group.count > group.items.len() { <p class={Muted}>{p.ebay_new_first(group.items.len())}</p> }
    }
}

#[derive(Id)]
pub struct EbayLabelsId;

/// Custom labels for listings made on eBay: a list to read, the listings to tick beside the label each
/// would get, and what became of every label asked for.
#[component(css = ChannelsPage, js = ChannelsPage)]
pub fn EbayLabelsPage<'a>(
    t: ChannelsMsg,
    p: Pilot,
    id: &'a str,
    labels: Option<&'a Labels>,
    // Every listing starts ticked, as the seller asked.
    all: bool,
    refused: Option<Refused>,
) -> impl Patch {
    let here = labels_url(id, false);
    html! {
        <section id={EbayLabelsId} class={Page}>
            <header class={HeadStack {}}>
                <BackLink href={&matches_url(id, false).href()} label={p.ebay_labels_back()} />
                <h1 class={PageTitle {}}>{p.ebay_labels_title()}</h1>
                <p class={Muted}>{p.ebay_labels_intro()}</p>
            </header>
            if let Some(labels) = labels.filter(|labels| labels.enabled) {
                <p class={Callout::INFO}>{p.ebay_labels_changes()}</p>
                if let Some(refused) = refused {
                    <p class={Callout::WARNING} role="alert">
                        {match refused {
                            Refused::NothingPicked => p.ebay_labels_nothing_picked(),
                            Refused::Changed => p.ebay_labels_refused_changed(),
                            Refused::Unconfirmed => p.ebay_labels_unconfirmed(),
                        }}
                    </p>
                }
                if labels.needs.is_some() {
                    <div class={Callout::INFO} role="status">
                        <p>{p.ebay_labels_needs_access()}</p>
                        <p>
                            <a
                                class={primary()}
                                href={url::EbayConnect { place: EbayPlace { publication: Some("true".to_owned()), ..EbayPlace::connection(id) } }}
                            >
                                {p.ebay_new_needs_access_action()}
                            </a>
                        </p>
                    </div>
                }
                match (labels.stage.as_deref(), &labels.list) {
                    (Some(stage @ ("reading" | "confirmed" | "sent")), _) => {
                        <section class={Card}>
                            <div role="status">
                                match stage {
                                    "reading" => { <h2 class={PartTitle {}}>{p.ebay_labels_reading()}</h2> }
                                    // Nothing goes to eBay before the ticked listings were read again.
                                    "confirmed" => {
                                        <h2 class={PartTitle {}}>{p.ebay_labels_checking()}</h2>
                                    }
                                    _ => { <h2 class={PartTitle {}}>{p.ebay_labels_sending(labels.chosen)}</h2> }
                                }
                            </div>
                            <p class={Muted}>
                                {match stage {
                                    "reading" => p.ebay_labels_reading_hint(),
                                    "confirmed" => p.ebay_labels_checking_hint(),
                                    _ => p.ebay_labels_sending_hint(),
                                }}
                            </p>
                            <form method="get" action={&here} data-patch on:connect={js::poll(target, signal)}>
                                <button class={outline()} type="submit">{p.ebay_new_refresh()}</button>
                            </form>
                        </section>
                    }
                    (Some("ready"), Some(list)) => {
                        <EbayLabelChoices t={t} p={p} id={id} list={list} all={all} />
                        if labels.needs.is_none() { <EbayLabelsRead p={p} id={id} again={true} /> }
                    }
                    (stage, _) => {
                        if stage == Some("failed") {
                            <p class={Callout::WARNING} role="status">
                                {match labels.reason.as_deref() {
                                    Some("access") => p.ebay_labels_failed_access(),
                                    Some("unreadable") => p.ebay_labels_failed_unreadable(),
                                    Some("seller-daily") => p.ebay_labels_failed_seller_daily(),
                                    Some("app-daily") => p.ebay_labels_failed_app_daily(),
                                    _ => p.ebay_labels_failed_incomplete(),
                                }}
                            </p>
                        }
                        if labels.needs.is_none() { <EbayLabelsRead p={p} id={id} again={stage == Some("done")} /> }
                    }
                }
                if !labels.labels.is_empty() { <EbayLabelResults t={t} p={p} id={id} labels={labels} /> }
            } else if labels.is_some() {
                <p class={Callout::INFO} role="status">{p.ebay_labels_off()}</p>
            } else {
                <div class={Callout::WARNING} role="alert"><p>{p.ebay_labels_failed()}</p></div>
                <p class={Row}><a class={primary()} href={&here}>{p.ebay_new_retry()}</a></p>
            }
        </section>
    }
}

fn labels_url(id: &str, all: bool) -> url::EbayLabels<'_> {
    url::EbayLabels { id, place: crate::ebay_labels::Place { pick: all.then(|| "all".to_owned()) } }
}

/// Asks Channels to read which listings can get a label.
#[component(css = ChannelsPage)]
fn EbayLabelsRead<'a>(p: Pilot, id: &'a str, again: bool) -> impl Render {
    html! {
        <form method="post" action={labels_url(id, false)} data-patch>
            <input type="hidden" name={LabelsForm::FIELDS.intent} value={READ}>
            if again {
                <button type="submit" class={outline()}>{p.ebay_labels_read_again()}</button>
            } else {
                <button type="submit" class={primary()}>{p.ebay_labels_read()}</button>
            }
        </form>
    }
}

/// The listings that can get a label, none ticked until the seller does, and why the others cannot.
#[component(css = ChannelsPage)]
fn EbayLabelChoices<'a>(t: ChannelsMsg, p: Pilot, id: &'a str, list: &'a crate::ebay_labels::List, all: bool) -> impl Render {
    let f = LabelsForm::FIELDS;
    let skipped: usize = list.skipped.iter().map(|group| group.count).sum();
    let others = p.ebay_labels_skipped(skipped).to_string();
    html! {
        if list.choices.is_empty() {
            <EmptyState title={p.ebay_labels_empty()}><p>{p.ebay_labels_empty_hint()}</p></EmptyState>
        } else {
            <form class={Section} method="post" action={labels_url(id, false)} data-patch>
                <h2 class={PartTitle {}}>{p.ebay_labels_ready(list.total)}</h2>
                <p class={Muted}>{p.ebay_labels_ready_hint()}</p>
                <input type="hidden" name={f.intent} value={CONFIRM}>
                <input type="hidden" name={f.proof} value={&list.proof}>
                if list.choices.len() > 1 {
                    <p>
                        <a href={labels_url(id, !all)}>
                            {if all { p.ebay_labels_pick_none().to_owned() } else { p.ebay_labels_pick_all(list.choices.len()).to_string() }}
                        </a>
                    </p>
                }
                for choice in &list.choices {
                    <label class={(Card, Check)}>
                        <input type="checkbox" name={f.listings} value={&choice.key} checked={all}>
                        <span class={OfferWords}>
                            <span class={Strong}>{choice.title.as_deref().unwrap_or(t.ebay_matches_unknown())}</span>
                            <span class={Row}>
                                if let Some(price) = offer_price(t, choice.price_usd.as_deref()) { <strong>{price}</strong> }
                                if let Some(quantity) = choice.quantity { <span>{t.ebay_matches_quantity(quantity)}</span> }
                                <span class={Muted}>{p.ebay_labels_listing(&choice.listing_id)}</span>
                            </span>
                            <span>
                                {p.ebay_labels_item(&choice.item_title)}
                                if let Some(subtitle) = &choice.item_subtitle { " · " {subtitle} }
                            </span>
                            <span class={Strong}>{p.ebay_labels_label(&choice.label)}</span>
                        </span>
                    </label>
                }
                if list.total > list.choices.len() { <p class={Muted}>{p.ebay_labels_first(list.choices.len())}</p> }
                <p class={Muted}>{p.ebay_labels_confirm_hint()}</p>
                <p class={Row}><button type="submit" class={primary()}>{p.ebay_labels_confirm()}</button></p>
            </form>
        }
        if skipped > 0 {
            <Fold title={&others} note={None} open={false}>
                <div class={FoldBody}>
                    for group in &list.skipped {
                        <section class={Card}>
                            <span class={Strong}>{p.ebay_labels_skipped_count(group.count)}</span>
                            <p>{skip_words(t, p, &group.reason)}</p>
                            <ul>
                                for title in &group.titles { <li class={Muted}>{title}</li> }
                            </ul>
                            if group.count > group.titles.len() && !group.titles.is_empty() {
                                <p class={Muted}>{p.ebay_new_first(group.titles.len())}</p>
                            }
                        </section>
                    }
                </div>
            </Fold>
        }
    }
}

/// Why a listing gets no label from here.
fn skip_words(t: ChannelsMsg, p: Pilot, reason: &str) -> &str {
    match reason {
        "labelled" => p.ebay_labels_skip_labelled(),
        "several-items" => p.ebay_labels_skip_several_items(),
        "waiting" => p.ebay_labels_skip_waiting(),
        "format" => p.ebay_labels_skip_format(),
        "variations" => p.ebay_labels_skip_variations(),
        blocker => blocker_words(t, blocker),
    }
}

/// What became of every label the seller asked for, and what to do once they are there.
#[component(css = ChannelsPage)]
fn EbayLabelResults<'a>(t: ChannelsMsg, p: Pilot, id: &'a str, labels: &'a Labels) -> impl Render {
    let asked: usize = labels.counts.iter().map(|group| group.count).sum();
    html! {
        <section class={Section}>
            <h2 class={PartTitle {}}>{p.ebay_labels_results()}</h2>
            <div class={Row}>
                for group in &labels.counts {
                    <span class={Badge { tone: label_tone(&group.status), emphasis: BadgeEmphasis::Soft }}>
                        {label_word(p, &group.status)} ": " {group.count}
                    </span>
                }
            </div>
            if labels.labels.iter().any(|label| label.status == "set") {
                <div class={Callout::SUCCESS}>
                    <p>{p.ebay_labels_next()}</p>
                    <p>{p.ebay_labels_next_needs()}</p>
                    <p><a href={matches_url(id, false)}>{p.ebay_labels_next_action()}</a></p>
                </div>
            }
            <ul class={Cards} role="list">
                for label in &labels.labels {
                    <li class={Card}>
                        <span class={Row}>
                            <span class={Badge { tone: label_tone(&label.status), emphasis: BadgeEmphasis::Soft }}>
                                {label_word(p, &label.status)}
                            </span>
                            <span class={Muted}>{p.ebay_labels_listing(&label.listing_id)}</span>
                        </span>
                        <span class={Strong}>{label.title.as_deref().unwrap_or(t.ebay_matches_unknown())}</span>
                        <span>{p.ebay_labels_asked(&label.label)}</span>
                        match (label.status.as_str(), label.message.as_deref()) {
                            ("refused", Some(message)) => { <p>{p.ebay_new_refused_by_ebay(message)}</p> }
                            ("refused", None) => { <p>{p.ebay_labels_refused_unexplained()}</p> }
                            ("accepted", _) => { <p class={Muted}>{p.ebay_labels_accepted_hint()}</p> }
                            ("unknown", _) => { <p class={Muted}>{p.ebay_labels_unknown_hint()}</p> }
                            ("changed", _) => { <p class={Muted}>{p.ebay_labels_changed_hint()}</p> }
                            ("not-sent", _) => { <p class={Muted}>{p.ebay_labels_not_sent_hint()}</p> }
                            ("not-set", _) => { <p class={Muted}>{p.ebay_labels_not_set_hint()}</p> }
                            ("replaced", _) => { <p class={Muted}>{p.ebay_labels_replaced_hint()}</p> }
                            _ => {}
                        }
                    </li>
                }
            </ul>
            if asked > labels.labels.len() { <p class={Muted}>{p.ebay_new_first(labels.labels.len())}</p> }
        </section>
    }
}

fn label_word(p: Pilot, status: &str) -> &'static str {
    match status {
        "sending" => p.ebay_labels_status_sending(),
        "accepted" => p.ebay_labels_status_accepted(),
        "set" => p.ebay_labels_status_set(),
        "refused" => p.ebay_labels_status_refused(),
        "changed" | "not-sent" => p.ebay_labels_status_not_sent(),
        "not-set" => p.ebay_labels_status_not_set(),
        "replaced" => p.ebay_labels_status_replaced(),
        "ended" => p.ebay_labels_status_ended(),
        _ => p.ebay_labels_status_unknown(),
    }
}

fn label_tone(status: &str) -> BadgeTone {
    match status {
        "set" => BadgeTone::Success,
        "sending" | "accepted" | "ended" => BadgeTone::Neutral,
        _ => BadgeTone::Warning,
    }
}

#[derive(Id)]
pub struct EbayStockId;

/// Inventory from the graded cards in a seller's eBay listings: a list to read, the listings to pick, the card each
/// one is, and what became of every listing added.
#[component(css = ChannelsPage, js = ChannelsPage)]
pub fn EbayStockPage<'a>(t: ChannelsMsg, p: Pilot, id: &'a str, screen: &'a ebay_stock::Screen) -> impl Patch {
    use ebay_stock::Refused;
    let here = url::EbayStock { id };
    html! {
        <section id={EbayStockId} class={Page}>
            <header class={HeadStack {}}>
                if screen.review.is_some() {
                    <BackLink href={&here.href()} label={p.ebay_stock_back_to_list()} />
                } else {
                    <BackLink href={&matches_url(id, false).href()} label={p.ebay_labels_back()} />
                }
                <h1 class={PageTitle {}}>{p.ebay_stock_title()}</h1>
                <p class={Muted}>{p.ebay_stock_intro()}</p>
            </header>
            if let Some(stock) = screen.stock.as_ref().filter(|stock| stock.enabled) {
                <p class={Callout::INFO}>{p.ebay_stock_changes()}</p>
                if let Some(refused) = screen.refused {
                    <p class={Callout::WARNING} role="alert">
                        {match refused {
                            Refused::NothingPicked => p.ebay_stock_nothing_picked(),
                            Refused::NoCard => p.ebay_stock_no_card(),
                            Refused::NoGrade => p.ebay_stock_no_grade(),
                            Refused::NoLocation => p.ebay_stock_no_location(),
                            Refused::Changed => p.ebay_stock_refused_changed(),
                            Refused::Unconfirmed => p.ebay_stock_unconfirmed(),
                        }}
                    </p>
                }
                if !screen.allowed {
                    <p class={Callout::INFO} role="status">{p.ebay_stock_not_allowed()}</p>
                } else if let Some(review) = &screen.review {
                    <EbayStockReview t={t} p={p} id={id} review={review} />
                } else {
                    <EbayStockState t={t} p={p} id={id} stock={stock} />
                }
                if screen.review.is_none() && !stock.results.is_empty() {
                    <EbayStockResults t={t} p={p} id={id} stock={stock} />
                }
            } else if screen.stock.is_some() {
                <p class={Callout::INFO} role="status">{p.ebay_stock_off()}</p>
            } else {
                <div class={Callout::WARNING} role="alert"><p>{p.ebay_stock_failed()}</p></div>
                <p class={Row}><a class={primary()} href={&here}>{p.ebay_new_retry()}</a></p>
            }
        </section>
    }
}

/// Where the seller stands: what to do first, the read under way, or the listings to pick from.
#[component(css = ChannelsPage, js = ChannelsPage)]
fn EbayStockState<'a>(t: ChannelsMsg, p: Pilot, id: &'a str, stock: &'a ebay_stock::Stock) -> impl Render {
    let here = url::EbayStock { id };
    let ready = stock.needs.is_none();
    html! {
        if let Some(needs) = stock.needs.as_deref() {
            <div class={Callout::INFO} role="status">
                if needs == "access" {
                    <p>{p.ebay_stock_needs_access()}</p>
                    <p>
                        <a
                            class={primary()}
                            href={url::EbayConnect { place: EbayPlace { publication: Some("true".to_owned()), ..EbayPlace::connection(id) } }}
                        >
                            {p.ebay_new_needs_access_action()}
                        </a>
                    </p>
                } else {
                    <p>{p.ebay_stock_needs_check()}</p>
                    <p><a class={primary()} href={matches_url(id, false)}>{p.ebay_labels_next_action()}</a></p>
                }
            </div>
        }
        if stock.unfinished > 0 && ready && stock.stage.as_deref() == Some("ready") {
            <form class={Card} method="post" action={&here}>
                <h2 class={PartTitle {}}>{p.ebay_stock_unfinished(stock.unfinished)}</h2>
                <p class={Muted}>{p.ebay_stock_unfinished_hint()}</p>
                <input type="hidden" name={StockFields::FIELDS.intent} value={ebay_stock::FINISH}>
                <p class={Row}><button type="submit" class={primary()}>{p.ebay_stock_finish()}</button></p>
            </form>
        }
        match (stock.stage.as_deref(), &stock.list) {
            (Some("reading"), _) => {
                <section class={Card}>
                    <div role="status"><h2 class={PartTitle {}}>{p.ebay_stock_reading()}</h2></div>
                    <p class={Muted}>{p.ebay_stock_reading_hint()}</p>
                    <form method="get" action={&here} data-patch on:connect={js::poll(target, signal)}>
                        <button class={outline()} type="submit">{p.ebay_new_refresh()}</button>
                    </form>
                </section>
            }
            (Some("ready"), Some(list)) => {
                if ready {
                    <EbayStockChoices t={t} p={p} id={id} list={list} />
                    <EbayStockRead p={p} id={id} again={true} />
                }
            }
            (stage, _) => {
                if stage == Some("expired") {
                    <p class={Callout::INFO} role="status">{p.ebay_stock_expired()}</p>
                } else if stage == Some("failed") {
                    <p class={Callout::WARNING} role="status">
                        {match stock.reason.as_deref() {
                            Some("access") => p.ebay_stock_failed_access(),
                            Some("unreadable") => p.ebay_stock_failed_unreadable(),
                            Some("seller-daily") => p.ebay_stock_failed_seller_daily(),
                            Some("app-daily") => p.ebay_stock_failed_app_daily(),
                            _ => p.ebay_stock_failed_incomplete(),
                        }}
                    </p>
                }
                if ready { <EbayStockRead p={p} id={id} again={false} /> }
            }
        }
    }
}

/// Asks Channels to read which listings can be added.
#[component(css = ChannelsPage)]
fn EbayStockRead<'a>(p: Pilot, id: &'a str, again: bool) -> impl Render {
    html! {
        <form method="post" action={url::EbayStock { id }}>
            <input type="hidden" name={StockFields::FIELDS.intent} value={ebay_stock::READ}>
            if again {
                <button type="submit" class={outline()}>{p.ebay_stock_read_again()}</button>
            } else {
                <button type="submit" class={primary()}>{p.ebay_stock_read()}</button>
            }
        </form>
    }
}

/// The listings that can be added, none ticked until the seller does, and why the others cannot.
#[component(css = ChannelsPage)]
fn EbayStockChoices<'a>(t: ChannelsMsg, p: Pilot, id: &'a str, list: &'a ebay_stock::List) -> impl Render {
    let f = StockFields::FIELDS;
    let skipped: usize = list.skipped.iter().map(|group| group.count).sum();
    let others = p.ebay_stock_skipped(skipped).to_string();
    let one = list.choices.len() == 1;
    html! {
        if list.choices.is_empty() {
            <EmptyState title={p.ebay_stock_empty()}><p>{p.ebay_stock_empty_hint()}</p></EmptyState>
        } else {
            <form class={Section} method="get" action={url::EbayStock { id }}>
                <h2 class={PartTitle {}}>{p.ebay_stock_ready(list.total)}</h2>
                if !one { <p class={Muted}>{p.ebay_stock_ready_hint()}</p> }
                <input type="hidden" name={f.picked} value="yes">
                for choice in &list.choices {
                    <div class={Card}>
                        <label class={Check}>
                            <input type="checkbox" name={f.listing} value={&choice.key} checked={one}>
                            <EbayStockFacts t={t} p={p} choice={choice} />
                        </label>
                        if !one {
                            <p>
                                <a
                                    href={stock_listing_url(id, &choice.key)}
                                    aria-label={p.ebay_stock_only_named(choice.title.as_deref().unwrap_or(&choice.certificate))}
                                >
                                    {p.ebay_stock_only()}
                                </a>
                            </p>
                        }
                    </div>
                }
                if list.total > list.choices.len() { <p class={Muted}>{p.ebay_stock_first(list.choices.len())}</p> }
                <p class={Row}><button type="submit" class={primary()}>{p.ebay_stock_next()}</button></p>
            </form>
        }
        if skipped > 0 {
            <Fold title={&others} note={None} open={false}>
                <div class={FoldBody}>
                    for group in &list.skipped {
                        <section class={Card}>
                            <span class={Strong}>{p.ebay_labels_skipped_count(group.count)}</span>
                            <p>{stock_skip_words(p, &group.reason)}</p>
                            <ul>
                                for title in &group.titles { <li class={Muted}>{title}</li> }
                            </ul>
                            if group.count > group.titles.len() && !group.titles.is_empty() {
                                <p class={Muted}>{p.ebay_new_first(group.titles.len())}</p>
                            }
                        </section>
                    }
                </div>
            </Fold>
        }
    }
}

/// One listing's own review, where its card can also be searched for.
fn stock_listing_url(id: &str, key: &str) -> String {
    format!("{}?{}={}", url::EbayStock { id }.href(), StockFields::FIELDS.listing.as_str(), crate::api::segment(key))
}

/// A listing as eBay shows it.
#[component(css = ChannelsPage)]
fn EbayStockFacts<'a>(t: ChannelsMsg, p: Pilot, choice: &'a ebay_stock::Choice) -> impl Render {
    html! {
        <span class={OfferWords}>
            <span class={Strong}>{choice.title.as_deref().unwrap_or(t.ebay_matches_unknown())}</span>
            <span class={Row}>
                if let Some(price) = offer_price(t, Some(&choice.price_usd)) { <strong>{price}</strong> }
                <span>
                    {&choice.company}
                    if let [grade] = &choice.grades[..] { " " {&grade.label} }
                </span>
                <span>{t.ebay_matches_certificate(&choice.certificate)}</span>
                <span class={Muted}>{p.ebay_labels_listing(&choice.listing_id)}</span>
            </span>
        </span>
    }
}

/// Why a listing can't be added from here.
fn stock_skip_words(p: Pilot, reason: &str) -> &'static str {
    match reason {
        "format" => p.ebay_stock_skip_format(),
        "marketplace" => p.ebay_stock_skip_marketplace(),
        "on-hold" => p.ebay_stock_skip_on_hold(),
        "variations" => p.ebay_stock_skip_variations(),
        "lot" => p.ebay_stock_skip_lot(),
        "quantity" => p.ebay_stock_skip_quantity(),
        "price" => p.ebay_stock_skip_price(),
        "not-a-slab" => p.ebay_stock_skip_not_a_slab(),
        "grading" => p.ebay_stock_skip_grading(),
        "duplicate" => p.ebay_stock_skip_duplicate(),
        "in-inventory" => p.ebay_stock_skip_in_inventory(),
        "unchecked" => p.ebay_stock_skip_unchecked(),
        _ => p.ebay_stock_skip_unnamed(),
    }
}
/// The picked listings, each with the cards it may be. No card is chosen for the seller.
#[component(css = ChannelsPage)]
fn EbayStockReview<'a>(t: ChannelsMsg, p: Pilot, id: &'a str, review: &'a ebay_stock::Review) -> impl Render {
    let f = StockFields::FIELDS;
    let here = url::EbayStock { id };
    let one = review.entries.len() == 1;
    html! {
        if let [entry] = &review.entries[..] {
            <form class={Form} method="get" action={&here} role="search">
                <input type="hidden" name={f.listing} value={&entry.choice.key}>
                <label class={Field}>
                    <span class={Strong}>{p.ebay_stock_search()}</span>
                    <input class={Input {}} type="search" name={f.q} value={&review.q} maxlength={200} autocomplete="off">
                </label>
                <p class={Row}><button type="submit" class={outline()}>{p.ebay_stock_search_action()}</button></p>
            </form>
        }
        <form class={Section} method="post" action={&here}>
            <h2 class={PartTitle {}}>{p.ebay_stock_review(review.entries.len())}</h2>
            <p class={Muted}>{if one { p.ebay_stock_review_one_hint() } else { p.ebay_stock_review_hint() }}</p>
            if review.too_many { <p class={Callout::INFO}>{p.ebay_stock_over_limit(review.entries.len())}</p> }
            <input type="hidden" name={f.intent} value={ebay_stock::ADD}>
            <input type="hidden" name={f.proof} value={&review.proof}>
            if !review.q.is_empty() { <input type="hidden" name={f.q} value={&review.q}> }
            for entry in &review.entries {
                <section class={Card}>
                    <EbayStockFacts t={t} p={p} choice={&entry.choice} />
                    <input type="hidden" name={f.listing} value={&entry.choice.key}>
                    <EbayStockCards p={p} id={id} entry={entry} one={one} />
                </section>
            }
            match &review.locations[..] {
                [] => { <p class={Callout::WARNING} role="alert">{p.ebay_stock_locations_failed()}</p> }
                [only] => {
                    <p>{p.ebay_stock_location_only(&only.name)}</p>
                    <input type="hidden" name={f.location} value={&only.storage_location_id}>
                }
                several => {
                    <label class={Field}>
                        <span class={Strong}>{p.ebay_stock_location()}</span>
                        <select name={f.location} required>
                            <option value="" selected={review.location.is_empty()}>{p.ebay_stock_location_choose()}</option>
                            for location in several {
                                <option
                                    value={&location.storage_location_id}
                                    selected={location.storage_location_id == review.location}
                                >
                                    {&location.name}
                                </option>
                            }
                        </select>
                    </label>
                }
            }
            if let Some(photos) = review.photos {
                <div>
                    <label class={Check}>
                        <input type="checkbox" name={f.photos} value="yes" checked={photos}>
                        <span class={Strong}>{p.ebay_stock_photos()}</span>
                    </label>
                    <p class={Muted}>{p.ebay_stock_photos_hint()}</p>
                </div>
            }
            <p class={Muted}>{p.ebay_stock_add_hint()}</p>
            <p class={Row}>
                <button type="submit" class={primary()} disabled={review.locations.is_empty()}>{p.ebay_stock_add()}</button>
            </p>
        </form>
    }
}

/// The cards a listing may be, and which 10 it is when eBay's grade can mean two.
#[component(css = ChannelsPage)]
fn EbayStockCards<'a>(p: Pilot, id: &'a str, entry: &'a ebay_stock::Entry, one: bool) -> impl Render {
    let key = &entry.choice.key;
    let card = format!("{}{key}", ebay_stock::CARD);
    let grade = format!("{}{key}", ebay_stock::GRADE);
    let found = match &entry.cards {
        ebay_stock::Cards::Found(found) => &found[..],
        _ => &[],
    };
    html! {
        if !found.is_empty() {
            <fieldset class={Choices}>
                <legend class={Strong}>{p.ebay_stock_which_card()}</legend>
                for item in found {
                    <label class={Check}>
                        <input
                            type="radio"
                            name={&card}
                            value={&item.catalog_item_id}
                            checked={entry.card == item.catalog_item_id}
                            required={one}
                        >
                        <span class={OfferWords}>
                            <span>{&item.title}</span>
                            <span class={Muted}>
                                {crate::listing_new::set_line(p, item).unwrap_or_default()}
                                if let Some(variant) = &item.card_variant { " · " {variant} }
                            </span>
                        </span>
                    </label>
                }
                if !one {
                    <label class={Check}>
                        <input type="radio" name={&card} value="" checked={entry.card.is_empty()}>
                        <span>{p.ebay_stock_leave_out()}</span>
                    </label>
                }
            </fieldset>
        } else if matches!(entry.cards, ebay_stock::Cards::Failed) {
            <p>{p.ebay_stock_cards_failed()}</p>
        } else {
            <p>{p.ebay_stock_cards_none()}</p>
        }
        if !one { <p><a href={stock_listing_url(id, key)}>{p.ebay_stock_search_alone()}</a></p> }
        match &entry.choice.grades[..] {
            [only] => { <input type="hidden" name={&grade} value={&only.option_id}> }
            several => {
                <fieldset class={Choices}>
                    <legend class={Strong}>{p.ebay_stock_which_grade()}</legend>
                    for option in several {
                        <label class={Check}>
                            <input
                                type="radio"
                                name={&grade}
                                value={&option.option_id}
                                checked={entry.grade == option.option_id}
                                required={one}
                            >
                            <span>{&option.label}</span>
                        </label>
                    }
                </fieldset>
            }
        }
    }
}

/// Where a confirmation leads back to, below a list that may be long.
#[derive(Id)]
pub struct EbayStockResultsId;

/// What became of every listing the seller confirmed, and what is left to do for the new drafts.
#[component(css = ChannelsPage)]
fn EbayStockResults<'a>(t: ChannelsMsg, p: Pilot, id: &'a str, stock: &'a ebay_stock::Stock) -> impl Render {
    html! {
        <section id={EbayStockResultsId} class={Section}>
            <h2 class={PartTitle {}}>{p.ebay_stock_results()}</h2>
            if stock.results.iter().any(|result| result.added) {
                <div class={Callout::INFO}>
                    <p>{p.ebay_stock_next_draft()}</p>
                    <p>{p.ebay_stock_next_match()}</p>
                    <p class={Row}>
                        if stock.photos { <a href={photos_url(id, 1)}>{p.ebay_photos_open()}</a> }
                        <a href={matches_url(id, false)}>{p.ebay_labels_next_action()}</a>
                    </p>
                </div>
            }
            <ul class={Cards} role="list">
                for result in &stock.results {
                    <li class={Card}>
                        <span class={Row}>
                            if result.added {
                                <span class={Badge { tone: BadgeTone::Success, emphasis: BadgeEmphasis::Soft }}>
                                    {p.ebay_stock_added()}
                                </span>
                            } else {
                                <span class={Badge { tone: BadgeTone::Warning, emphasis: BadgeEmphasis::Soft }}>
                                    {p.ebay_stock_not_added()}
                                </span>
                            }
                            <span class={Muted}>{p.ebay_labels_listing(&result.listing_id)}</span>
                        </span>
                        <span class={Strong}>{result.title.as_deref().unwrap_or(t.ebay_matches_unknown())}</span>
                        <span>{t.ebay_matches_certificate(&result.certificate)}</span>
                        if !result.added {
                            <p>
                                {match result.reason.as_deref() {
                                    Some("certificate") => p.ebay_stock_reason_certificate(),
                                    Some("location") => p.ebay_stock_reason_location(),
                                    Some("card") => p.ebay_stock_reason_card(),
                                    Some("grade") => p.ebay_stock_reason_grade(),
                                    Some("unchecked") => p.ebay_stock_reason_unchecked(),
                                    Some("sold-out") => p.ebay_stock_reason_sold_out(),
                                    _ => p.ebay_stock_reason_unnamed(),
                                }}
                            </p>
                        }
                        if let Some(item) = &result.item_id {
                            <p>
                                <a href={url::StockItem { id: item, place: Default::default(), check: Default::default() }}>
                                    {p.ebay_stock_open_item()}
                                </a>
                            </p>
                        }
                    </li>
                }
            </ul>
        </section>
    }
}

/// The way to the cards that left eBay, while any waits for the seller's word.
#[component(css = ChannelsPage)]
fn EbayGoneLink(p: Pilot, count: u64) -> impl Render {
    html! {
        if count > 0 {
            <div class={Callout::WARNING} role="status">
                <p class={Strong}>{p.ebay_gone_waiting(count)}</p>
                <p>{p.ebay_gone_waiting_hint(count)}</p>
                <p><a href={url::EbayGone}>{p.ebay_gone_open()}</a></p>
            </div>
        }
    }
}

/// The cards that left eBay, each with the two answers: it sold there, or the seller still has it.
#[component(css = ChannelsPage)]
pub fn EbayGonePage<'a>(t: ChannelsMsg, p: Pilot, clock: Clock, screen: &'a ebay_gone::Screen) -> impl Render {
    use ebay_gone::Refused;
    html! {
        <div class={Page}>
            <header class={HeadStack {}}>
                <BackLink href={&url::Channels::default().href()} label={t.ebay_back()} />
                <h1 class={PageTitle {}}>{p.ebay_gone_title()}</h1>
                <p class={Muted}>{p.ebay_gone_intro()}</p>
            </header>
            if let Some(refused) = screen.refused {
                <p class={Callout::WARNING} role="alert">
                    {match refused {
                        Refused::NotTicked => p.ebay_gone_not_ticked(),
                        Refused::Changed => p.ebay_gone_changed(),
                        Refused::Unconfirmed => p.ebay_gone_unconfirmed(),
                    }}
                </p>
            }
            match &screen.gone {
                None => { <p class={Callout::DANGER} role="alert">{p.ebay_gone_failed()}</p> }
                Some(gone) if gone.cards.is_empty() => {
                    <EmptyState title={p.ebay_gone_empty()}><p>{p.ebay_gone_empty_hint()}</p></EmptyState>
                }
                Some(gone) => {
                    if !screen.allowed { <p class={Callout::INFO}>{p.ebay_gone_not_allowed()}</p> }
                    if (gone.cards.len() as u64) < gone.total {
                        <p class={Muted}>{p.ebay_gone_shown(EbayGoneShown { count: gone.cards.len(), total: gone.total })}</p>
                    }
                    <ul class={Cards} role="list">
                        for card in &gone.cards {
                            <li class={Card}><GoneCard t={t} p={p} clock={clock} card={card} allowed={screen.allowed} /></li>
                        }
                    </ul>
                }
            }
        </div>
    }
}

#[component(css = ChannelsPage)]
fn GoneCard<'a>(t: ChannelsMsg, p: Pilot, clock: Clock, card: &'a ebay_gone::Card, allowed: bool) -> impl Render {
    use ebay_gone::Here;
    let f = GoneForm::FIELDS;
    let title = card.title.as_deref().unwrap_or(t.ebay_matches_unknown());
    let item = url::StockItem { id: &card.item_id, place: Default::default(), check: Default::default() };
    html! {
        <div>
            <p class={Strong}><a href={&item}>{title}</a></p>
            if let Some(subtitle) = &card.subtitle { <p class={Muted}>{subtitle}</p> }
            if let Some(certificate) = &card.certificate { <p class={Muted}>{t.ebay_matches_certificate(certificate)}</p> }
            if let Some(listing) = &card.external_listing_id { <p class={Muted}>{p.ebay_labels_listing(listing)}</p> }
        </div>
        <p>
            if let Some(at) = card.missing_at.as_deref().filter(|_| card.state == "ended") {
                {p.ebay_gone_ended(&clock.moment(at))}
            } else {
                {p.ebay_gone_unknown()}
            }
        </p>
        <p class={Muted}>
            {match card.here() {
                Here::Pausing => p.ebay_gone_pausing(),
                Here::OnSale => p.ebay_gone_on_sale(),
                Here::Paused | Here::NotListed => p.ebay_gone_off_sale(),
            }}
        </p>
        if allowed {
            <p class={Row}>
                <a class={outline()} href={item.at(super::ItemSaleId)} aria-label={p.ebay_gone_sold_named(title)}>
                    {p.ebay_gone_sold()}
                </a>
            </p>
            <Fold title={p.ebay_gone_kept()} note={None} open={false}>
                <form class={Form} method="post" action={url::EbayGone}>
                    <input type="hidden" name={f.item_id} value={&card.item_id}>
                    <input type="hidden" name={f.seen} value={card.seen.as_deref().unwrap_or_default()}>
                    <label class={Check}>
                        <input type="checkbox" name={f.off_ebay} value="yes" required>
                        <span>{p.ebay_gone_off_ebay()}</span>
                    </label>
                    <p class={Muted}>
                        {match card.here() {
                            Here::Pausing => p.ebay_gone_kept_back(),
                            Here::OnSale => p.ebay_gone_kept_on_sale(),
                            Here::Paused => p.ebay_gone_kept_paused(),
                            Here::NotListed => p.ebay_gone_kept_unlisted(),
                        }}
                    </p>
                    <p class={Row}>
                        <button type="submit" class={outline()} aria-label={p.ebay_gone_keep_named(title)}>
                            {p.ebay_gone_keep()}
                        </button>
                    </p>
                </form>
            </Fold>
        }
    }
}

/// The photos of a connection's cards from eBay, 25 cards to a page.
fn photos_url(id: &str, page: usize) -> String {
    let page = (page > 1).then(|| page.to_string());
    url::EbayPhotos { id, place: ebay_photos::Place { page } }.href()
}

#[derive(Id)]
pub struct EbayPhotosId;

/// The form that gets photos, for the buttons inside the form that saves sides.
#[derive(Id)]
pub struct EbayPhotosBringId;

/// The photos of a seller's own eBay listings in the drafts of the same cards: the ones on their way, the ones to
/// name front and back, the cards that still need photos, and the ones that are done.
#[component(css = ChannelsPage, js = ChannelsPage)]
pub fn EbayPhotosPage<'a>(t: ChannelsMsg, p: Pilot, id: &'a str, screen: &'a ebay_photos::Screen) -> impl Patch {
    use ebay_photos::{Refused, Step};
    html! {
        <section id={EbayPhotosId} class={Page}>
            <header class={HeadStack {}}>
                <BackLink href={&url::EbayStock { id }.href()} label={p.ebay_photos_back()} />
                <h1 class={PageTitle {}}>{p.ebay_photos_title()}</h1>
                <p class={Muted}>{p.ebay_photos_intro()}</p>
            </header>
            if let Some(photos) = screen.photos.as_ref().filter(|photos| photos.enabled) {
                let here = photos_url(id, photos.page);
                let [waiting, check, needs, done] =
                    [Step::Waiting, Step::Check, Step::Photos, Step::Done].map(|step| screen.cards(step));
                <p class={Callout::INFO}>{p.ebay_photos_changes()}</p>
                if let Some(refused) = screen.refused {
                    <div class={Callout::WARNING} role="alert">
                        <p>
                            {match refused {
                                Refused::NothingPicked => p.ebay_photos_nothing_picked(),
                                Refused::MissingSide => p.ebay_photos_missing_side(),
                                Refused::SamePhoto => p.ebay_photos_same_photo(),
                                Refused::Access => p.ebay_photos_needs_access(),
                                Refused::Changed => p.ebay_photos_changed(),
                                Refused::Unconfirmed => p.ebay_photos_unconfirmed(),
                            }}
                        </p>
                        if refused == Refused::Access {
                            <p>
                                <a
                                    href={url::EbayConnect { place: EbayPlace { publication: Some("true".to_owned()), ..EbayPlace::connection(id) } }}
                                >
                                    {p.ebay_new_needs_access_action()}
                                </a>
                            </p>
                        }
                    </div>
                }
                if !screen.allowed { <p class={Callout::INFO} role="status">{p.ebay_photos_not_allowed()}</p> }
                if photos.cards.is_empty() {
                    <EmptyState title={p.ebay_photos_empty()}><p>{p.ebay_photos_empty_hint()}</p></EmptyState>
                }
                if !waiting.is_empty() {
                    <section class={Section}>
                        <div role="status"><h2 class={PartTitle {}}>{p.ebay_photos_waiting(waiting.len())}</h2></div>
                        <p class={Muted}>{p.ebay_photos_waiting_hint()}</p>
                        if check.is_empty() {
                            // Reading again would undo choices, so it happens by itself only where there are none.
                            <form method="get" action={&here} data-patch on:connect={js::poll(target, signal)}>
                                if photos.page > 1 { <input type="hidden" name="page" value={photos.page}> }
                                <button class={outline()} type="submit">{p.ebay_new_refresh()}</button>
                            </form>
                        } else {
                            <p><a href={&here}>{p.ebay_new_refresh()}</a></p>
                        }
                        <ul class={Cards} role="list">
                            for card in &waiting { <li class={Card}><PhotoFacts t={t} card={card} /></li> }
                        </ul>
                    </section>
                }
                if !check.is_empty() {
                    <EbayPhotosCheck t={t} p={p} id={id} here={&here} screen={screen} cards={&check} />
                }
                if !needs.is_empty() {
                    <EbayPhotosNeeded t={t} p={p} id={id} here={&here} allowed={screen.allowed} cards={&needs} />
                }
                if !done.is_empty() { <EbayPhotosDone t={t} p={p} cards={&done} /> }
                if photos.pages > 1 {
                    <p class={Row}>
                        if photos.page > 1 { <a href={photos_url(id, photos.page - 1)}>{p.ebay_photos_newer()}</a> }
                        <span class={Muted}>
                            {p.ebay_photos_place(EbayPhotosPlace { page: photos.page, pages: photos.pages })}
                        </span>
                        if photos.page < photos.pages {
                            <a href={photos_url(id, photos.page + 1)}>{p.ebay_photos_older()}</a>
                        }
                    </p>
                }
            } else if screen.photos.is_some() {
                <p class={Callout::INFO} role="status">{p.ebay_photos_off()}</p>
            } else {
                <div class={Callout::WARNING} role="alert"><p>{p.ebay_photos_failed()}</p></div>
                <p class={Row}><a class={primary()} href={photos_url(id, 1)}>{p.ebay_new_retry()}</a></p>
            }
        </section>
    }
}

/// Which card it is.
#[component(css = ChannelsPage)]
fn PhotoFacts<'a>(t: ChannelsMsg, card: &'a ebay_photos::Card) -> impl Render {
    html! {
        <span class={OfferWords}>
            <span class={Strong}>{photo_title(t, card)}</span>
            <span class={Muted}>{t.ebay_matches_certificate(&card.certificate)}</span>
        </span>
    }
}

fn photo_title(t: ChannelsMsg, card: &ebay_photos::Card) -> &str {
    card.title.as_deref().unwrap_or(t.ebay_matches_unknown())
}

/// The cards with photos to name. A card is saved only when the seller ticks it; one alone starts ticked.
#[component(css = ChannelsPage)]
fn EbayPhotosCheck<'a>(
    t: ChannelsMsg,
    p: Pilot,
    id: &'a str,
    here: &'a str,
    screen: &'a ebay_photos::Screen,
    cards: &'a [&'a ebay_photos::Card],
) -> impl Render {
    let one = cards.len() == 1;
    let again = |card: &ebay_photos::Card| screen.allowed && card.missed.iter().any(|missed| missed.reason == "unavailable");
    html! {
        <form id={EbayPhotosBringId} method="post" action={here}></form>
        <form class={Section} method="post" action={here}>
            <h2 class={PartTitle {}}>{p.ebay_photos_check(cards.len())}</h2>
            <p class={Muted}>{p.ebay_photos_check_hint()}</p>
            for &card in cards {
                <section class={Card}>
                    <PhotoFacts t={t} card={card} />
                    <PhotoShots t={t} p={p} card={card} screen={Some(screen)} />
                    <PhotoNotes p={p} card={card} />
                    if screen.allowed {
                        <label class={Check}>
                            <input
                                type="checkbox"
                                name={PhotoFields::FIELDS.listing}
                                value={&card.listing_id}
                                checked={one || screen.ticked(card)}
                            >
                            <span class={Strong}>{p.ebay_photos_right()}</span>
                        </label>
                    }
                    if again(card) && card.list_old { <PhotoListOld p={p} id={id} card={card} /> }
                    <p class={Row}>
                        <PhotoDraft t={t} p={p} card={card} />
                        if again(card) && !card.list_old {
                            <button
                                type="submit"
                                class={ghost()}
                                form={EbayPhotosBringId}
                                name={PhotoFields::FIELDS.bring}
                                value={&card.listing_id}
                            >
                                {p.ebay_photos_get_missing()}
                            </button>
                        }
                    </p>
                </section>
            }
            if screen.allowed { <p class={Row}><button type="submit" class={primary()}>{p.ebay_photos_save()}</button></p> }
        </form>
    }
}

/// The photos in a card's draft, and with a screen, which one shows each side.
#[component(css = ChannelsPage)]
fn PhotoShots<'a>(t: ChannelsMsg, p: Pilot, card: &'a ebay_photos::Card, screen: Option<&'a ebay_photos::Screen>) -> impl Render {
    let photos = card.draft.as_ref().map(|draft| &draft.photos[..]).unwrap_or_default();
    let title = photo_title(t, card);
    html! {
        if !photos.is_empty() {
            <ul class={Shots} role="list">
                for (index, photo) in photos.iter().enumerate() {
                    <li class={Shot}>
                        if let Some(source) = &photo.url {
                            <a href={super::on_marketplace(photo.large_url.as_ref().unwrap_or(source))}>
                                <img
                                    class={ShotImage}
                                    src={super::on_marketplace(source)}
                                    alt={p.ebay_photos_photo(EbayPhotosPhoto { number: index + 1, title })}
                                    loading="lazy"
                                    decoding="async"
                                >
                            </a>
                        } else {
                            <span class={Muted}>{p.ebay_photos_photo_unshown(index + 1)}</span>
                        }
                        if let Some(screen) = screen.filter(|screen| screen.allowed) {
                            for (side, words) in
                                [(ebay_photos::FRONT, p.ebay_photos_front()), (ebay_photos::BACK, p.ebay_photos_back_side())] {
                                <label class={Check}>
                                    <input
                                        type="radio"
                                        name={format!("{side}.{}", card.listing_id)}
                                        value={&photo.photo_id}
                                        checked={screen.chosen(card, side) == photo.photo_id}
                                    >
                                    <span>{words}</span>
                                </label>
                            }
                        }
                    </li>
                }
            </ul>
        }
    }
}

/// What did not come along from eBay.
#[component(css = ChannelsPage)]
fn PhotoNotes<'a>(p: Pilot, card: &'a ebay_photos::Card) -> impl Render {
    html! {
        if !card.missed.is_empty() || card.left_out > 0 {
            <ul>
                for missed in &card.missed {
                    <li class={Muted}>
                        {match missed.reason.as_str() {
                            "gone" => p.ebay_photos_missed_gone(missed.position).to_string(),
                            "too-large" => p.ebay_photos_missed_too_large(missed.position).to_string(),
                            "unreadable" => p.ebay_photos_missed_unreadable(missed.position).to_string(),
                            _ => p.ebay_photos_missed_unavailable(missed.position).to_string(),
                        }}
                    </li>
                }
                if card.left_out > 0 { <li class={Muted}>{p.ebay_photos_left_out(card.left_out)}</li> }
            </ul>
        }
    }
}

/// Why this card's photos can't be asked for now, and the way to the list that must be read again.
#[component(css = ChannelsPage)]
fn PhotoListOld<'a>(p: Pilot, id: &'a str, card: &'a ebay_photos::Card) -> impl Render {
    let some = card.draft.as_ref().is_some_and(|draft| !draft.photos.is_empty());
    let words = if some { p.ebay_photos_list_old_more() } else { p.ebay_photos_list_old() };
    html! { <p>{words} " " <a href={url::EbayStock { id }}>{p.ebay_stock_read_again()}</a></p> }
}

/// The way to the card's own listing.
#[component(css = ChannelsPage)]
fn PhotoDraft<'a>(t: ChannelsMsg, p: Pilot, card: &'a ebay_photos::Card) -> impl Render {
    html! {
        if let Some(draft) = &card.draft {
            <a
                href={url::SellerListing { id: &card.draft_id, place: Default::default() }}
                aria-label={p.ebay_photos_open_draft_named(photo_title(t, card))}
            >
                {if draft.open { p.ebay_photos_open_draft() } else { p.ebay_photos_open_listing() }}
            </a>
        }
    }
}

/// The cards whose drafts have fewer than two photos, and why the last try brought none.
#[component(css = ChannelsPage)]
fn EbayPhotosNeeded<'a>(
    t: ChannelsMsg,
    p: Pilot,
    id: &'a str,
    here: &'a str,
    allowed: bool,
    cards: &'a [&'a ebay_photos::Card],
) -> impl Render {
    let bring = PhotoFields::FIELDS.bring;
    let ready: Vec<_> = cards.iter().filter(|card| !card.list_old).collect();
    html! {
        <section class={Section}>
            <h2 class={PartTitle {}}>{p.ebay_photos_needs(cards.len())}</h2>
            if allowed && ready.len() > 1 {
                <form method="post" action={here}>
                    for card in &ready { <input type="hidden" name={bring} value={&card.listing_id}> }
                    <button type="submit" class={primary()}>{p.ebay_photos_get_all(ready.len())}</button>
                </form>
            }
            <ul class={Cards} role="list">
                for &card in cards {
                    <li class={Card}>
                        <PhotoFacts t={t} card={card} />
                        <PhotoShots t={t} p={p} card={card} screen={None} />
                        if let Some(reason) = card.reason.as_deref().filter(|_| card.status == "failed") {
                            <p>{photo_failure(p, reason)}</p>
                        } else {
                            <p>
                                {match &card.draft {
                                    None => p.ebay_photos_no_draft_yet(),
                                    Some(draft) if draft.photos.is_empty() => p.ebay_photos_none_yet(),
                                    Some(_) => p.ebay_photos_one_yet(),
                                }}
                            </p>
                        }
                        <PhotoNotes p={p} card={card} />
                        if allowed && card.list_old { <PhotoListOld p={p} id={id} card={card} /> }
                        <div class={Row}>
                            if allowed && !card.list_old {
                                <form method="post" action={here}>
                                    <input type="hidden" name={bring} value={&card.listing_id}>
                                    <button
                                        type="submit"
                                        class={outline()}
                                        aria-label={p.ebay_photos_get_named(photo_title(t, card))}
                                    >
                                        {p.ebay_photos_get()}
                                    </button>
                                </form>
                            }
                            <PhotoDraft t={t} p={p} card={card} />
                        </div>
                    </li>
                }
            </ul>
        </section>
    }
}

/// Why no photo of a card came in.
fn photo_failure(p: Pilot, reason: &str) -> &str {
    match reason {
        "not-listed" => p.ebay_photos_fail_not_listed(),
        "no-photos" => p.ebay_photos_fail_no_photos(),
        "no-draft" => p.ebay_photos_fail_no_draft(),
        "access" => p.ebay_photos_fail_access(),
        "unreadable" => p.ebay_photos_fail_unreadable(),
        "seller-daily" => p.ebay_photos_fail_seller_daily(),
        "app-daily" => p.ebay_photos_fail_app_daily(),
        _ => p.ebay_photos_fail_incomplete(),
    }
}

/// The cards with nothing left to do here.
#[component(css = ChannelsPage)]
fn EbayPhotosDone<'a>(t: ChannelsMsg, p: Pilot, cards: &'a [&'a ebay_photos::Card]) -> impl Render {
    html! {
        <section class={Section}>
            <h2 class={PartTitle {}}>{p.ebay_photos_done(cards.len())}</h2>
            <ul class={Cards} role="list">
                for &card in cards {
                    <li class={Card}>
                        <PhotoFacts t={t} card={card} />
                        <span class={Row}>
                            if card.draft.as_ref().is_some_and(|draft| draft.open) {
                                <span class={Badge { tone: BadgeTone::Success, emphasis: BadgeEmphasis::Soft }}>
                                    {p.ebay_photos_named()}
                                </span>
                            } else {
                                <span class={Badge { tone: BadgeTone::Neutral, emphasis: BadgeEmphasis::Soft }}>
                                    {p.ebay_photos_closed()}
                                </span>
                            }
                            <PhotoDraft t={t} p={p} card={card} />
                        </span>
                    </li>
                }
            </ul>
        </section>
    }
}

/// Why a listing made outside Chase Sets stays on eBay, and the one thing the seller can do.
fn blocker_words(t: ChannelsMsg, blocker: &str) -> &str {
    match blocker {
        "format" => t.ebay_matches_legacy_blocker_format(),
        "marketplace" => t.ebay_matches_legacy_blocker_marketplace(),
        "on-hold" => t.ebay_matches_legacy_blocker_on_hold(),
        "variations" => t.ebay_matches_legacy_blocker_variations(),
        "missing-sku" => t.ebay_matches_legacy_blocker_missing_sku(),
        "lot" => t.ebay_matches_legacy_blocker_lot(),
        "price" => t.ebay_matches_legacy_blocker_price(),
        "quantity" => t.ebay_matches_legacy_blocker_quantity(),
        "grading" => t.ebay_matches_legacy_blocker_grading(),
        "duplicate" => t.ebay_matches_legacy_blocker_duplicate(),
        "listed-twice" => t.ebay_matches_legacy_blocker_listed_twice(),
        "unmatched" => t.ebay_matches_legacy_blocker_unmatched(),
        "stock" => t.ebay_matches_legacy_blocker_stock(),
        _ => t.ebay_matches_unsupported(),
    }
}

/// Why Chase Sets can't manage a listing it can already read, and what the seller can do about it.
fn unsupported_words(t: ChannelsMsg, blocker: Option<&str>) -> &str {
    match blocker {
        Some("ended" | "inactive") => t.ebay_matches_blocker_inactive(),
        Some("format") => t.ebay_matches_blocker_format(),
        // eBay's own answer has no number we can use, which nothing in Seller Hub changes.
        Some("quantity" | "quantity-missing") => t.ebay_matches_blocker_quantity(),
        Some("sold-out" | "copies") => t.ebay_matches_legacy_blocker_quantity(),
        Some("grader" | "grade" | "certificate") => t.ebay_matches_legacy_blocker_grading(),
        Some("descriptors" | "unreadable") => t.ebay_matches_blocker_details(),
        Some("contradiction") => t.ebay_matches_blocker_contradiction(),
        Some(shared) => blocker_words(t, shared),
        None => t.ebay_matches_unsupported(),
    }
}

/// Why a requested check did not start; the page still shows the last results.
fn deferred_words(t: ChannelsMsg, clock: Clock, reason: &str, deferred_at: Option<&str>) -> String {
    if let Some(at) = deferred_at {
        return t.ebay_matches_deferred_after(clock.moment(at)).to_string();
    }
    match reason {
        "seller-cooldown" => t.ebay_matches_deferred_seller_cooldown().to_owned(),
        "seller-daily" => t.ebay_matches_deferred_seller_daily().to_owned(),
        _ => t.ebay_matches_deferred_app_daily().to_owned(),
    }
}

/// The census of listings made outside the Inventory API: counts first, then the move form with
/// every listing that can move preselected (up to the per-move limit), and the listings that stay
/// folded behind a disclosure with their reasons.
#[component(css = ChannelsPage)]
fn EbayLegacyPanel<'a>(
    t: ChannelsMsg,
    p: Pilot,
    clock: Clock,
    id: &'a str,
    screen: &'a crate::ebay_matches::Matches,
    legacy: &'a crate::ebay_matches::Legacy,
    unmoved: Option<&'a crate::ebay_matches::Unmoved>,
    adding: crate::ebay_matches::Adding<'a>,
    labels: bool,
) -> impl Render {
    let model = matches_url(id, false);
    let f = crate::ebay_matches::Choices::FIELDS;
    let staying = legacy.rows.iter().filter(|r| r.adopt_key.is_none()).count();
    let preselected = |index: usize, key: &String| unmoved.map_or(index < MOST_MOVED, |unmoved| unmoved.chosen.contains(key));
    html! {
        <section class={Section}>
            <h2 class={PartTitle {}}>{t.ebay_matches_legacy_title()}</h2>
            if legacy.census == "needs-access" {
                <div class={Callout::WARNING}>
                    <p>{t.ebay_matches_legacy_needs_access()}</p>
                    <a
                        href={url::EbayConnect { place: EbayPlace { publication: Some("true".to_owned()), ..EbayPlace::connection(id) } }}
                    >
                        {t.ebay_matches_legacy_reconnect()}
                    </a>
                </div>
            } else if legacy.census == "unreadable" {
                <p class={Callout::WARNING}>{t.ebay_matches_legacy_unreadable()}</p>
            } else if legacy.census == "deferred" {
                <p class={Callout::WARNING}>{t.ebay_matches_legacy_deferred()}</p>
            } else if legacy.rows.is_empty() {
                if let Some(adoption) = &screen.adoption {
                    <MoveOutcome t={t} p={p} adoption={adoption} listed={screen.confirmable()} />
                }
                <p class={Muted}>{t.ebay_matches_legacy_none()}</p>
            } else {
                <p class={Muted}>{t.ebay_matches_legacy_intro()}</p>
                <div class={Row} role="status">
                    <span class={Badge { tone: BadgeTone::Success, emphasis: BadgeEmphasis::Soft }}>
                        {t.ebay_matches_legacy_can_move(legacy.adoptable)}
                    </span>
                    <span class={Badge { tone: BadgeTone::Neutral, emphasis: BadgeEmphasis::Soft }}>
                        {t.ebay_matches_legacy_stay(staying)}
                    </span>
                </div>
                if let Some(adoption) = &screen.adoption {
                    <MoveOutcome t={t} p={p} adoption={adoption} listed={screen.confirmable()} />
                }
                if !screen.confirmable() || screen.adoption.as_ref().is_some_and(|adoption| adoption.left.is_none()) {
                    // Nothing on this list can be confirmed before the next check.
                } else if let Some(refused) = screen.move_refused.as_ref().filter(|_| !screen.needs_access) {
                    // A move just refused for this says so above.
                    if screen.deferred.is_none() || unmoved.is_none() {
                        <p class={Callout::INFO} role="status">
                            {crate::ebay_matches::wait_words(t, p, clock, &refused.reason, refused.at.as_deref())}
                        </p>
                    }
                } else if legacy.adoptable > 0 && !screen.needs_access {
                    <form class={Section} method="post" action={&model} data-patch>
                        <h3 class={SubTitle {}}>{t.ebay_matches_legacy_move_title()}</h3>
                        <p class={Muted}>{t.ebay_matches_legacy_move_intro()}</p>
                        if legacy.adoptable > MOST_MOVED { <p class={Strong}>{t.ebay_matches_legacy_move_limit()}</p> }
                        <input type="hidden" name={f.intent} value="adopt">
                        <input type="hidden" name={f.proof} value={&screen.proof}>
                        for (index, (row, key)) in legacy.rows.iter().filter_map(|r| r.adopt_key.as_ref().map(|k| (r, k))).enumerate() {
                            <label class={(Card, Check)}>
                                <input type="checkbox" name={f.choices} value={key} checked={preselected(index, key)}>
                                <span>
                                    <span class={Strong}>{row.title.as_deref().unwrap_or(t.ebay_matches_unknown())}</span>
                                    <LegacyFacts t={t} row={row} />
                                </span>
                            </label>
                        }
                        <label class={Check}>
                            <input type="checkbox" name={f.confirm_move} value="yes" required={true}>
                            <span class={Strong}>{t.ebay_matches_legacy_confirm()}</span>
                        </label>
                        <p class={Row}><button type="submit" class={primary()}>{t.ebay_matches_legacy_move()}</button></p>
                    </form>
                }
                if adding.several {
                    <div class={Callout::INFO}>
                        <p>{p.ebay_stock_offer()}</p>
                        <p><a href={url::EbayStock { id }}>{p.ebay_stock_open()}</a></p>
                    </div>
                }
                if adding.photos { <p><a href={photos_url(id, 1)}>{p.ebay_photos_open()}</a></p> }
                if labels {
                    <div class={Callout::INFO}>
                        <p>{p.ebay_labels_offer()}</p>
                        <p><a href={url::EbayLabels { id, place: Default::default() }}>{p.ebay_labels_open()}</a></p>
                    </div>
                }
                if staying > 0 {
                    <Fold title={t.ebay_matches_legacy_staying()} note={None} open={false}>
                        <div class={FoldBody}>
                            for row in legacy.rows.iter().filter(|r| r.adopt_key.is_none()) {
                                <section class={Card}>
                                    <span class={Strong}>{row.title.as_deref().unwrap_or(t.ebay_matches_unknown())}</span>
                                    <LegacyFacts t={t} row={row} />
                                    <p class={Muted}>
                                        {match row.blocker.as_deref() {
                                            Some("quantity") if row.quantity.is_none() => t.ebay_matches_blocker_quantity(),
                                            Some("move-open") => p.ebay_move_open(),
                                            blocker => blocker_words(t, blocker.unwrap_or_default()),
                                        }}
                                    </p>
                                    if row.unmovable_stock() { <p class={Muted}>{p.ebay_gone_end_first()}</p> }
                                    // One still to identify has this above, with the question about it.
                                    if row.identity != "unknown" || !screen.can_review {
                                        <AddSlab p={p} id={id} row={row} adding={adding} />
                                    }
                                </section>
                            }
                        </div>
                    </Fold>
                }
            }
        </section>
    }
}

/// What became of the listings the seller confirmed a move of. They are `listed` again where the page
/// shows what eBay has after it.
#[component(css = ChannelsPage)]
fn MoveOutcome<'a>(t: ChannelsMsg, p: Pilot, adoption: &'a crate::ebay_matches::Adoption, listed: bool) -> impl Render {
    let linked = listed && adoption.left.is_some();
    let left = adoption.left.as_deref().unwrap_or_default();
    html! {
        if adoption.moved > 0 {
            <div class={Callout::SUCCESS} role="status">
                <p>
                    {match (adoption.moved, linked) {
                        (count, true) => p.ebay_move_moved(count).to_string(),
                        (1, false) => t.ebay_matches_legacy_moved_single().to_owned(),
                        (count, false) => t.ebay_matches_legacy_moved(count).to_string(),
                    }}
                </p>
            </div>
        }
        for refusal in &adoption.refused {
            <div class={Card}>
                <span class={Strong}>{refusal.title.as_deref().unwrap_or(t.ebay_matches_unknown())}</span>
                if let Some(code) = refusal.error_id {
                    <p class={Muted}>{t.ebay_matches_legacy_refused(code)}</p>
                } else {
                    <p class={Muted}>{t.ebay_matches_legacy_refused_later()}</p>
                }
            </div>
        }
        for (listings, words) in [
            (left, if linked { p.ebay_move_left() } else { p.ebay_move_left_check() }),
            (&adoption.unclear[..], p.ebay_move_unclear()),
        ] {
            if !listings.is_empty() {
                <div class={Callout::WARNING} role="status">
                    <p>{words}</p>
                    <ul>
                        for listing in listings { <li>{listing.title.as_deref().unwrap_or(t.ebay_matches_unknown())}</li> }
                    </ul>
                </div>
            }
        }
    }
}

#[component(css = ChannelsPage)]
fn LegacyFacts<'a>(t: ChannelsMsg, row: &'a crate::ebay_matches::LegacyListing) -> impl Render {
    html! {
        <span class={Row}>
            if let Some(price) = offer_price(t, row.price_usd.as_deref()) { <strong>{price}</strong> }
            if let Some(quantity) = row.quantity { <span>{t.ebay_matches_quantity(quantity)}</span> }
            if row.items > 1 { <span>{t.ebay_matches_legacy_variations(row.items)}</span> }
            if let Some(number) = &row.certificate { <span>{t.ebay_matches_certificate(number)}</span> }
            if row.matches > 0 {
                <span>{t.ebay_matches_legacy_in_stock(row.matches)}</span>
            } else if row.identity == "unknown" || row.identity == "missing" {
                <span>{t.ebay_matches_legacy_not_in_stock()}</span>
            }
        </span>
    }
}

/// Add stock for a slab the inventory does not have, started from its listing, and back here after.
#[component(css = ChannelsPage)]
fn AddSlab<'a>(
    p: Pilot,
    id: &'a str,
    row: &'a crate::ebay_matches::LegacyListing,
    adding: crate::ebay_matches::Adding<'a>,
) -> impl Render {
    let certificate = row.missing_slab().filter(|number| adding.allowed && adding.added != Some(*number));
    html! {
        if let (Some(number), Some(title)) = (certificate, row.title.as_deref()) {
            <p class={Row}>
                <a
                    class={outline()}
                    href={crate::inventory_list::slab(title, number, row.price_usd.as_deref(), &slab_added(id, number))}
                    aria-label={p.ebay_slab_add_named(title)}
                >
                    {p.ebay_slab_add()}
                </a>
            </p>
        }
    }
}

/// The eBay check once the slab with `certificate` is in the inventory.
fn slab_added(id: &str, certificate: &str) -> String {
    let place = crate::ebay_matches::Place { compact: None, added: Some(certificate.to_owned()) };
    url::EbayMatches { id, place }.href()
}

#[component(css = ChannelsPage)]
fn OfferFacts<'a>(t: ChannelsMsg, row: &'a crate::ebay_matches::Listing) -> impl Render {
    html! {
        <span class={Row}>
            if let Some(price) = offer_price(t, row.price_usd.as_deref()) { <strong>{price}</strong> }
            if let Some(quantity) = row.quantity { <span>{t.ebay_matches_quantity(quantity)}</span> }
            if let Some(number) = &row.certificate { <span>{t.ebay_matches_certificate(number)}</span> }
        </span>
    }
}

/// A write the connection's read has not reached yet: it reads itself again.
#[component(css = ChannelsPage)]
pub fn ChannelsPending<'a>(t: ChannelsMsg, p: Pilot, words: &'a str, refresh: &'a str) -> impl Render {
    html! {
        <div class={Page}>
            <header class={HeadStack {}}>
                <p class={Eyebrow {}}>{t.connections_eyebrow()}</p>
                <h1 class={PageTitle {}}>{t.connections_connection_title()}</h1>
            </header>
            <div class={Callout::INFO} role="status">
                <p>{words}</p>
            </div>
            <p class={Row}><a class={outline()} href={refresh}>{p.channels_refresh()}</a></p>
        </div>
    }
}

/// Whether Chase Sets keeps a connection's listings up to date.
fn sync_word(t: ChannelsMsg, connection: &ChannelPublicationSummary) -> &'static str {
    if !connection.sync_available {
        t.publication_state_unavailable()
    } else if connection.sync_waits() {
        t.publication_state_off()
    } else {
        t.publication_state_on()
    }
}

fn sync_tone(connection: &ChannelPublicationSummary) -> BadgeTone {
    if !connection.sync_available {
        BadgeTone::Neutral
    } else if connection.sync_waits() {
        BadgeTone::Warning
    } else {
        BadgeTone::Success
    }
}

/// The publication list.
#[component(css = ChannelsPage)]
pub fn ChannelPublicationsPage<'a>(t: ChannelsMsg, p: Pilot, connections: &'a [ChannelPublicationSummary]) -> impl Render {
    html! {
        <div class={Page}>
            <header class={HeadRow {}}>
                <div class={HeadStack {}}>
                    <p class={Eyebrow {}}>{t.publication_eyebrow()}</p>
                    <h1 class={PageTitle {}}>{t.publication_title()}</h1>
                    <p class={Muted}>{t.publication_description()}</p>
                </div>
                <nav class={Row} aria-label={p.channels_pages()}>
                    <a class={outline()} href={url::Channels::default()}>{p.channels_connections()}</a>
                </nav>
            </header>
            <section class={Section} aria-labelledby="publication-connections">
                <h2 id="publication-connections" class={PartTitle {}}>{t.publication_connections()}</h2>
                if connections.is_empty() {
                    <EmptyState title={t.publication_empty_title()}>
                        <p>{t.publication_empty_description()}</p>
                    </EmptyState>
                } else {
                    <ul class={Cards} role="list">
                        for connection in connections {
                            <li class={Card}>
                                <p class={Strong}>{provider_word(t, &connection.provider_key)}</p>
                                <p class={Badges}>
                                    <span
                                        class={Badge { tone: if connection.connection_status == "active" { BadgeTone::Success } else { BadgeTone::Warning }, emphasis: BadgeEmphasis::Soft }}
                                    >
                                        {status_word(t, &connection.connection_status)}
                                    </span>
                                    <span class={Badge { tone: sync_tone(connection), emphasis: BadgeEmphasis::Soft }}>
                                        {sync_word(t, connection)}
                                    </span>
                                    if connection.review_count > 0 {
                                        <span class={Badge { tone: BadgeTone::Info, emphasis: BadgeEmphasis::Soft }}>
                                            {t.publication_review_count(connection.review_count)}
                                        </span>
                                    }
                                </p>
                                <p class={Row}>
                                    <a class={outline()} href={publication_href(&connection.connection_id)}>
                                        {t.publication_manage()}
                                    </a>
                                </p>
                            </li>
                        }
                    </ul>
                }
            </section>
        </div>
    }
}

/// A connection's sync: the header with the way back, what the last write did, and the one choice
/// that starts it; once started its settings, and the listings held back and mappings to review when
/// there are any; or that there is no such connection.
#[component(css = ChannelsPage)]
pub fn ChannelPublicationPage<'a>(t: ChannelsMsg, p: Pilot, screen: &'a PublicationScreen) -> impl Render {
    let title = screen.detail.as_ref().map_or(t.publication_connection_title(), |d| provider_word(t, &d.connection.provider_key));
    html! {
        <div class={Page}>
            <header class={HeadStack {}}>
                <BackLink href={&url::ChannelPublications.href()} label={t.publication_back()} />
                <h1 class={PageTitle {}}>{title}</h1>
                if screen.detail.as_ref().is_some_and(|d| d.connection.sync_available && !d.connection.sync_waits()) {
                    <p class={Muted}>{t.publication_connection_description()}</p>
                }
            </header>
            <div role="status" aria-live="polite">
                match &screen.said {
                    PublicationSaid::Nothing => {}
                    PublicationSaid::Pending => {
                        <div class={Callout::INFO}><p>{t.publication_loading()}</p></div>
                    }
                    PublicationSaid::Exhausted => {
                        <div class={Callout::WARNING}>
                            <p class={Strong}>{t.publication_freshness_exhausted_title()}</p>
                            <p>{t.publication_freshness_exhausted_description()}</p>
                            <p class={Row}>
                                <a
                                    class={outline()}
                                    href={url::ChannelPublication { id: &screen.id, place: screen.place.here() }}
                                >
                                    {t.publication_freshness_exhausted_refresh()}
                                </a>
                            </p>
                        </div>
                    }
                    PublicationSaid::Conflict => {
                        <div class={Callout::WARNING} tabindex="-1" autofocus>
                            <p class={Strong}>{t.publication_conflict_title()}</p>
                            <p>{t.publication_conflict_description()}</p>
                        </div>
                    }
                    PublicationSaid::Refused(words) => {
                        <div class={Callout::DANGER} tabindex="-1" autofocus>
                            <p class={Strong}>{t.publication_error_title()}</p>
                            <p>{words}</p>
                        </div>
                    }
                }
            </div>
            match &screen.detail {
                None => {
                    <div class={Callout::INFO} role="status">
                        <p class={Strong}>{t.publication_missing_title()}</p>
                        <p>{t.publication_missing_description()}</p>
                    </div>
                }
                Some(detail) => {
                    if !detail.connection.sync_available {
                        let channel = provider_word(t, &detail.connection.provider_key);
                        <div class={Callout::INFO} role="status">
                            <p class={Strong}>{t.publication_unavailable_title(channel)}</p>
                            <p>{t.publication_unavailable_description(channel)}</p>
                        </div>
                    } else if detail.settings.is_none() {
                        <SyncStart t={t} screen={screen} detail={detail} />
                    }
                    if let Some(settings) = &detail.settings {
                        <PublicationSettingsForm t={t} screen={screen} detail={detail} settings={settings} />
                    }
                    if detail.connection.provider_key == "tcgplayer" {
                        <ShippedMessageForm t={t} screen={screen} detail={detail} />
                    }
                    if detail.settings.is_some() {
                        <BlockedListings t={t} detail={detail} />
                        <MappingReview t={t} p={p} screen={screen} detail={detail} />
                    }
                }
            }
        </div>
    }
}

#[component(css = ChannelsPage)]
fn ShippedMessageForm<'a>(t: ChannelsMsg, screen: &'a PublicationScreen, detail: &'a ChannelPublication) -> impl Render {
    let f = crate::channels::ShippedMessageForm::FIELDS;
    let here = url::channels::ChannelShippedMessage { id: &screen.id };
    let shown = screen.shipped_sent.as_ref().map_or_else(
        || detail.shipped_message.clone(),
        |sent| crate::api::ShippedMessageSettings {
            enabled: sent.shipped_message_enabled.is_some(),
            template: sent.shipped_message_template.clone(),
            is_default: false,
        },
    );
    let sample = shown.template.replace("{trackingLink}", "https://track.easypost.com/track/v1/example");
    html! {
        <section class={Section} aria-labelledby="shipped-message-settings">
            <h2 id="shipped-message-settings" class={PartTitle {}}>{t.publication_settings_shipped_message_title()}</h2>
            if detail.shipped_message.is_default { <p class={Muted}>{t.publication_settings_shipped_message_default()}</p> }
            <p class={Strong}>{t.publication_settings_shipped_message_preview_label()}</p>
            <p class={Muted}>{sample}</p>
            <form class={(Card, Form)} method="post" action={&here}>
                <input type="hidden" name={f.expected_stream_version} value={detail.configuration_stream_version.to_string()}>
                <fieldset class={Choices} disabled={screen.disabled()}>
                    <label class={Row}>
                        <input type="checkbox" name={f.shipped_message_enabled} value="on" checked={shown.enabled}>
                        {t.publication_settings_shipped_message_toggle()}
                    </label>
                    <Fold
                        title={t.publication_settings_shipped_message_edit()}
                        note={None}
                        open={screen.shipped_sent.is_some()}
                    >
                        <div class={FoldBody}>
                            <textarea name={f.shipped_message_template} rows="3" maxlength="400">
                                {&shown.template}
                            </textarea>
                            <p class={Muted}>{t.publication_settings_shipped_message_preview("{trackingLink}")}</p>
                        </div>
                    </Fold>
                    <button type="submit" class={outline()}>{t.publication_settings_shipped_message_save()}</button>
                    <button type="submit" name={f.reset} value="default" class={ghost()}>
                        {t.publication_settings_shipped_message_reset()}
                    </button>
                </fieldset>
            </form>
        </section>
    }
}

/// What syncing does to the seller's listings on the channel, and the one button that starts it.
#[component(css = ChannelsPage)]
fn SyncStart<'a>(t: ChannelsMsg, screen: &'a PublicationScreen, detail: &'a ChannelPublication) -> impl Render {
    let f = PublicationForm::FIELDS;
    let channel = provider_word(t, &detail.connection.provider_key);
    let here = url::ChannelPublication { id: &screen.id, place: screen.place.here() };
    html! {
        <section class={Section} aria-labelledby="publication-start">
            <h2 id="publication-start" class={PartTitle {}}>{t.publication_start_title(channel)}</h2>
            <form class={(Card, Form)} method="post" action={&here}>
                <p>{t.publication_start_description(channel)}</p>
                <p>{t.publication_start_replaces(channel)}</p>
                if detail.connection.connection_status != "active" {
                    <p class={Muted}>{t.publication_start_inactive()}</p>
                }
                <fieldset class={Choices} disabled={screen.disabled()}>
                    <input type="hidden" name={f.intent} value="start-sync">
                    <input type="hidden" name={f.expected_stream_version} value={detail.configuration_stream_version.to_string()}>
                    <p class={Row}><button type="submit" class={primary()}>{t.publication_start_action()}</button></p>
                </fieldset>
            </form>
        </section>
    }
}

/// The settings form, with the settings as read, or as sent after a refusal. What few sellers
/// change is folded away, and the texts a channel never shows go back as they are.
#[component(css = ChannelsPage)]
fn PublicationSettingsForm<'a>(
    t: ChannelsMsg,
    screen: &'a PublicationScreen,
    detail: &'a ChannelPublication,
    settings: &'a PublicationSettings,
) -> impl Render {
    let f = PublicationForm::FIELDS;
    let read = settings;
    let number = |n: Option<i64>| n.map(|n| n.to_string()).unwrap_or_default();
    let shown = screen.sent.clone().unwrap_or_else(|| PublicationForm {
        title_prefix: read.title_prefix.clone(),
        title_suffix: read.title_suffix.clone(),
        description_footer: read.description_footer.clone(),
        publish_quantity_cap: number(read.publish_quantity_cap),
        low_stock_withhold_units: number(read.low_stock_withhold_units),
        price_increase_percent: number(read.price_increase_percent),
        category_allowlist: read.category_allowlist.as_deref().unwrap_or_default().join("\n"),
        excluded_listing_ids: read.excluded_listing_ids.join("\n"),
        ..PublicationForm::default()
    });
    let here = url::ChannelPublication { id: &screen.id, place: screen.place.here() };
    html! {
        <section class={Section} aria-labelledby="publication-settings">
            <h2 id="publication-settings" class={PartTitle {}}>{t.publication_settings_title()}</h2>
            if read.category_allowlist.as_ref().is_some_and(Vec::is_empty) {
                <div class={Callout::WARNING}><p>{t.publication_settings_category_allowlist_none()}</p></div>
            }
            <form class={(Card, Form)} method="post" action={&here}>
                <fieldset class={Choices} disabled={screen.disabled()}>
                    <input type="hidden" name={f.intent} value="replace-settings">
                    <input type="hidden" name={f.expected_stream_version} value={detail.configuration_stream_version.to_string()}>
                    <label class={Field}>
                        <span class={Strong}>{t.publication_settings_publish_quantity_cap()}</span>
                        <input
                            type="number"
                            name={f.publish_quantity_cap}
                            value={&shown.publish_quantity_cap}
                            min="1"
                            max="1000"
                            step="1"
                            inputmode="numeric"
                            placeholder={t.publication_settings_publish_quantity_cap_placeholder()}
                        >
                    </label>
                    <label class={Field}>
                        <span class={Strong}>{t.publication_settings_low_stock_withhold()}</span>
                        <input
                            type="number"
                            name={f.low_stock_withhold_units}
                            value={&shown.low_stock_withhold_units}
                            min="1"
                            max="1000"
                            step="1"
                            inputmode="numeric"
                            placeholder={t.publication_settings_low_stock_withhold_placeholder()}
                        >
                    </label>
                    <label class={Field}>
                        <span class={Strong}>{t.publication_settings_price_increase()}</span>
                        <input
                            type="number"
                            name={f.price_increase_percent}
                            value={&shown.price_increase_percent}
                            min="1"
                            max="100"
                            step="1"
                            inputmode="numeric"
                            placeholder={t.publication_settings_price_increase_placeholder()}
                            aria-describedby="publication-price-increase-hint"
                        >
                    </label>
                    <p id="publication-price-increase-hint" class={Muted}>{t.publication_settings_price_increase_hint()}</p>
                    <Fold title={t.publication_settings_more()} note={None} open={screen.sent.is_some()}>
                        <div class={Choices}>
                            <label class={Field}>
                                <span class={Strong}>{t.publication_settings_category_allowlist()}</span>
                                <textarea
                                    name={f.category_allowlist}
                                    rows="4"
                                    aria-describedby="publication-categories-hint"
                                >
                                    {&shown.category_allowlist}
                                </textarea>
                            </label>
                            <p id="publication-categories-hint" class={Muted}>
                                {t.publication_settings_category_allowlist_hint()}
                            </p>
                            <label class={Field}>
                                <span class={Strong}>{t.publication_settings_excluded_listings()}</span>
                                <textarea name={f.excluded_listing_ids} rows="4">
                                    {&shown.excluded_listing_ids}
                                </textarea>
                            </label>
                            if detail.connection.uses_listing_text {
                                <label class={Field}>
                                    <span class={Strong}>{t.publication_settings_title_prefix()}</span>
                                    <input
                                        type="text"
                                        name={f.title_prefix}
                                        value={&shown.title_prefix}
                                        maxlength="1000"
                                    >
                                </label>
                                <label class={Field}>
                                    <span class={Strong}>{t.publication_settings_title_suffix()}</span>
                                    <input
                                        type="text"
                                        name={f.title_suffix}
                                        value={&shown.title_suffix}
                                        maxlength="1000"
                                    >
                                </label>
                                <label class={Field}>
                                    <span class={Strong}>{t.publication_settings_description_footer()}</span>
                                    <textarea name={f.description_footer} rows="3" maxlength="5000">
                                        {&shown.description_footer}
                                    </textarea>
                                </label>
                            } else {
                                <input type="hidden" name={f.title_prefix} value={&shown.title_prefix}>
                                <input type="hidden" name={f.title_suffix} value={&shown.title_suffix}>
                                <input type="hidden" name={f.description_footer} value={&shown.description_footer}>
                            }
                        </div>
                    </Fold>
                    <p class={Row}><button type="submit" class={primary()}>{t.publication_settings_save()}</button></p>
                </fieldset>
            </form>
        </section>
    }
}

/// Why a listing is held back, in the seller's words: what they can act on, else what is awaited.
fn held_back_words(t: ChannelsMsg, channel: &str, code: &str) -> String {
    match code {
        "listing-not-active" => t.publication_blocked_reason_inactive().to_owned(),
        "seller-unavailable" => t.publication_blocked_reason_seller_unavailable().to_owned(),
        "sold-out" => t.publication_blocked_reason_sold_out().to_owned(),
        "low-stock-withheld" => t.publication_blocked_reason_low_stock().to_owned(),
        "listing-excluded" => t.publication_blocked_reason_excluded().to_owned(),
        "category-not-allowed" => t.publication_blocked_reason_category().to_owned(),
        "provider-product-reference-unlinked" | "provider-catalog-item-reference-unlinked" => {
            t.publication_blocked_reason_unmatched(channel).to_string()
        }
        "provider-product-reference-ambiguous" | "provider-catalog-item-reference-ambiguous" => {
            t.publication_blocked_reason_ambiguous(channel).to_string()
        }
        "connection-not-active" => t.publication_blocked_reason_connection().to_owned(),
        "missing-price" | "price-out-of-range" | "invalid-currency" => t.publication_blocked_reason_price(channel).to_string(),
        "quantity-out-of-range" => t.publication_blocked_reason_quantity(channel).to_string(),
        "category-unmapped"
        | "category-ambiguous"
        | "condition-unmapped"
        | "condition-ambiguous"
        | "attribute-unmapped"
        | "category-key-out-of-bounds"
        | "condition-key-out-of-bounds"
        | "attribute-limit-exceeded" => t.publication_blocked_reason_details(channel).to_string(),
        "missing-title" | "title-too-long" | "description-too-long" | "forbidden-content" => {
            t.publication_blocked_reason_text(channel).to_string()
        }
        "publication-settings-missing" | "listing-facts-unavailable" | "inventory-facts-unavailable" => {
            t.publication_blocked_reason_checking().to_owned()
        }
        "provider-scope-not-current" => t.publication_blocked_reason_scope(channel).to_string(),
        "provider-composition-profile-unregistered" => t.publication_blocked_reason_unavailable(channel).to_string(),
        _ => t.publication_blocked_reason_unknown().to_owned(),
    }
}

/// The listings held back, each a link with its reasons; nothing when there are none.
#[component(css = ChannelsPage)]
fn BlockedListings<'a>(t: ChannelsMsg, detail: &'a ChannelPublication) -> impl Render {
    let blocked = &detail.blocked_listings;
    let shown = blocked.items.len() as u64;
    let channel = provider_word(t, &detail.connection.provider_key);
    let reasons = |codes: &[String]| {
        let mut out: Vec<String> = Vec::new();
        for words in codes.iter().map(|code| held_back_words(t, channel, code)) {
            if !out.contains(&words) {
                out.push(words);
            }
        }
        if out.is_empty() {
            out.push(t.publication_blocked_reason_unknown().to_owned());
        }
        out
    };
    html! {
        if !blocked.items.is_empty() {
            <section class={Section} aria-labelledby="publication-blocked">
                <h2 id="publication-blocked" class={PartTitle {}}>{t.publication_blocked_title()}</h2>
                if blocked.total > shown {
                    <p class={Muted}>
                        {t.publication_blocked_truncated_description(crate::text::channels_msg::PublicationBlockedTruncatedDescription { shown, total: blocked.total })}
                    </p>
                }
                <ul class={Cards} role="list">
                    for item in &blocked.items {
                        <li class={Card}>
                            <p class={Strong}>
                                <a href={url::SellerListing { id: &item.listing_id, place: Default::default() }}>
                                    {item.item_title.as_deref().unwrap_or(t.publication_blocked_untitled())}
                                </a>
                            </p>
                            for words in reasons(&item.blocking_reason_codes) {
                                <p>{words}</p>
                            }
                        </li>
                    }
                </ul>
            </section>
        }
    }
}

/// The mappings to review, each with its target and Accept, Reject and Revoke, and the next page;
/// nothing when all are decided.
#[component(css = ChannelsPage)]
fn MappingReview<'a>(t: ChannelsMsg, p: Pilot, screen: &'a PublicationScreen, detail: &'a ChannelPublication) -> impl Render {
    let review = &detail.mapping_review;
    let next = review
        .next_cursor
        .as_deref()
        .map(|cursor| url::ChannelPublication { id: &screen.id, place: PublicationPlace::next(cursor) });
    let incomplete = review.completeness.kind == "incomplete";
    html! {
        if incomplete || !review.items.is_empty() || next.is_some() {
            <section class={Section} aria-labelledby="publication-mapping">
                <h2 id="publication-mapping" class={PartTitle {}}>{t.publication_mapping_title()}</h2>
                if incomplete {
                    <div class={Callout::WARNING}>
                        <p class={Strong}>{t.publication_mapping_incomplete_title()}</p>
                        if let Some(reason) = &review.completeness.reason {
                            <p>{reason}</p>
                        }
                    </div>
                }
                if !review.items.is_empty() {
                    <ul class={Cards} role="list">
                        for item in &review.items {
                            <Mapping t={t} p={p} screen={screen} detail={detail} item={item} />
                        }
                    </ul>
                }
                if let Some(next) = &next {
                    <p class={Row}><a class={outline()} href={next}>{t.publication_mapping_next()}</a></p>
                }
            </section>
        }
    }
}

#[component(css = ChannelsPage)]
fn Mapping<'a>(
    t: ChannelsMsg,
    p: Pilot,
    screen: &'a PublicationScreen,
    detail: &'a ChannelPublication,
    item: &'a MappingCandidate,
) -> impl Render {
    let f = PublicationForm::FIELDS;
    let here = url::ChannelPublication { id: &screen.id, place: screen.place.here() };
    let what = match item.dimension.as_str() {
        "category" => p.channels_mapping_category(),
        "condition" => p.channels_mapping_condition(),
        _ => p.channels_mapping_detail(),
    };
    let state = match item.review_status.as_str() {
        "rejected" => p.channels_mapping_refused(),
        "revoked" => p.channels_mapping_removed(),
        _ if item.target_key.is_some() => p.channels_mapping_suggested(),
        _ => p.channels_mapping_needed(),
    };
    let facts = format!("{what} · {state}");
    html! {
        <li class={Card}>
            <p class={Strong}>{&item.source_key}</p>
            <p class={Muted}>{&facts}</p>
            <form class={Form} method="post" action={&here}>
                <fieldset class={Choices} disabled={screen.disabled()}>
                    <input type="hidden" name={f.intent} value="decide-mapping">
                    <input type="hidden" name={f.dimension} value={&item.dimension}>
                    <input type="hidden" name={f.source_key} value={&item.source_key}>
                    <input type="hidden" name={f.expected_stream_version} value={detail.configuration_stream_version.to_string()}>
                    <label class={Field}>
                        <span class={Strong}>{t.publication_mapping_target()}</span>
                        <input
                            type="text"
                            name={f.target_key}
                            value={item.target_key.as_deref().unwrap_or_default()}
                        >
                    </label>
                    <div class={Row} role="group" aria-label={p.channels_mapping_options(&item.source_key)}>
                        <button type="submit" class={outline()} name={f.decision} value="accept">
                            {t.publication_mapping_accept()}
                        </button>
                        <button type="submit" class={(outline(), Danger)} name={f.decision} value="reject">
                            {t.publication_mapping_reject()}
                        </button>
                        if item.review_status != "revoked" {
                            <button type="submit" class={outline()} name={f.decision} value="revoke">
                                {t.publication_mapping_revoke()}
                            </button>
                        }
                    </div>
                </fieldset>
            </form>
        </li>
    }
}

/// A run's state's words (`stateLabel`).
fn run_state_word(t: ChannelsMsg, state: &str) -> &str {
    match state {
        "composed" => t.manual_sync_state_composed(),
        "claimed" => t.manual_sync_state_claimed(),
        "awaiting-verification" => t.manual_sync_state_awaiting_verification(),
        "applied" => t.manual_sync_state_applied(),
        "validation-rejected" => t.manual_sync_state_validation_rejected(),
        "application-unknown" => t.manual_sync_state_application_unknown(),
        "superseded" => t.manual_sync_state_superseded(),
        "stale-basis" => t.manual_sync_state_stale_basis(),
        "abandoned" => t.manual_sync_state_abandoned(),
        _ => t.manual_sync_state_none(),
    }
}

/// A run's state's badge tone (`stateTone`).
fn run_tone(state: &str) -> BadgeTone {
    match state {
        "applied" => BadgeTone::Success,
        "application-unknown" | "stale-basis" => BadgeTone::Destructive,
        "validation-rejected" | "abandoned" => BadgeTone::Warning,
        _ => BadgeTone::Info,
    }
}

/// Why inbound coverage is dark (`coverageReasonKeys`).
fn dark_words(t: ChannelsMsg, reason: Option<&str>) -> &'static str {
    match reason {
        Some("inbound-authority-revoked") => t.manual_sync_coverage_revoked_description(),
        Some("provider-has-no-inbound") => t.manual_sync_coverage_unsupported_description(),
        Some("inbound-authority-failing") => t.manual_sync_coverage_failing_description(),
        _ => t.manual_sync_coverage_dark_description(),
    }
}

/// Why Channels refused an export (`tcgplayerRowRefusalReasons`), in words that say what to send instead.
fn refused_words(t: ChannelsMsg, reason: Option<&str>) -> &'static str {
    match reason {
        Some("empty-export") => t.manual_sync_receipt_refused_empty(),
        Some("record-limit-exceeded") => t.manual_sync_receipt_refused_too_long(),
        Some("header-mismatch" | "header-missing-required-column" | "header-duplicate-column") => {
            t.manual_sync_receipt_refused_columns()
        }
        _ => t.manual_sync_receipt_refused_description(),
    }
}

/// The states a run is still in progress in (`channelSyncRunStates` before the terminal ones).
const OPEN_RUN_STATES: [&str; 3] = ["composed", "claimed", "awaiting-verification"];

/// Which of a manual sync's four steps a run in `state` is on (Channels' `resolveManualSyncActions`):
/// the file is prepared, then downloaded, then uploaded to TCGplayer, then the upload is confirmed
/// with TCGplayer's export. With no run, or one that is over, the next sync starts at the first.
fn sync_step(state: &str) -> usize {
    match state {
        "composed" => 1,
        "claimed" => 2,
        "awaiting-verification" => 3,
        _ => 0,
    }
}

/// A connection's manual TCGplayer sync (`ManualSyncPanelView`): the run's state, inbound
/// coverage, the counts and when to finish by, and the actions Channels allows, each a form; an export's
/// ingest posts the file. A reader sees the panel without its forms. Automatic sync through the
/// seller's extension is the usual path, so everything under the title and the state's badge is
/// behind a disclosure: open while a run is in progress, while Channels raises attention on the
/// run (listings it could not pause, an unknown outcome), while a sync that is over still holds
/// listings paused and to show a write's answer, and closed otherwise. Its forms are in the page
/// either way, so they work without a script. The disclosure starts with the sync's steps in order,
/// the one the run is on marked, and that step's button is the panel's main one. Starting a sync is
/// the page's main action only where it `leads`: not while automatic sync waits to be started.
#[component(css = ChannelsPage)]
fn ManualSync<'a>(
    t: ChannelsMsg,
    p: Pilot,
    clock: Clock,
    id: &'a str,
    panel: &'a ManualSyncPanel,
    said: &'a ManualSaid,
    manage: bool,
    leads: bool,
) -> impl Render {
    let run = panel.run.as_ref();
    let state = run.map_or("none", |run| run.state.as_str());
    let recovery = panel.attention_reason.as_deref() == Some("recovery");
    let open = run.is_some_and(|run| OPEN_RUN_STATES.contains(&run.state.as_str()));
    let paused = panel.listings_paused;
    let unfolded = open || paused || panel.attention_reason.is_some() || !matches!(said, ManualSaid::Nothing);
    let live = panel.inbound_coverage.state == "live";
    let write = url::ChannelManualSync { id }.href();
    let download = url::ChannelManualSyncDownload { id }.href();
    let f = ManualSyncForm::FIELDS;
    let g = IngestForm::FIELDS;
    let can = |action: &str| manage && panel.allows(action);
    let at = sync_step(state);
    let steps = [
        p.channels_sync_step_prepare(),
        p.channels_sync_step_download(),
        p.channels_sync_step_upload(),
        p.channels_sync_step_confirm(),
    ]
    .into_iter()
    .enumerate()
    .map(|(step, label)| Step {
        label,
        description: None,
        link: None,
        state: match step.cmp(&at) {
            std::cmp::Ordering::Less => StepState::Done(p.steps_done()),
            // Channels holds the step until the listings it could not pause are paused.
            std::cmp::Ordering::Equal if recovery => StepState::Blocked(p.steps_blocked()),
            std::cmp::Ordering::Equal => StepState::Current,
            std::cmp::Ordering::Greater => StepState::Todo(p.steps_not_started()),
        },
    })
    .collect::<Vec<_>>();
    // Confirming starts with TCGplayer's Staged export; once one is in, checking it is the step.
    let export_first = can("verify") && panel.verification_candidate.is_none();
    html! {
        <section class={Section} aria-labelledby="manual-sync">
            <div class={Row}>
                <h2 id="manual-sync" class={PartTitle {}}>{t.manual_sync_title()}</h2>
                if recovery {
                    <span class={Badge { tone: BadgeTone::Warning, emphasis: BadgeEmphasis::Soft }}>
                        {t.manual_sync_recovery_badge()}
                    </span>
                } else if paused && !open {
                    <span class={Badge { tone: BadgeTone::Warning, emphasis: BadgeEmphasis::Soft }}>
                        {t.manual_sync_paused_badge()}
                    </span>
                } else {
                    <span class={Badge { tone: run_tone(state), emphasis: BadgeEmphasis::Soft }}>{run_state_word(t, state)}</span>
                }
            </div>
            <Fold title={t.manual_sync_fallback_summary()} note={None} open={unfolded}>
                <div class={FoldBody}>
                    <Steps label={p.channels_sync_steps()} layout={StepsLayout::Row} steps={&steps} />
                    if recovery {
                        <div class={Callout::WARNING} role="status">
                            <p class={Strong}>{t.manual_sync_recovery_title()}</p>
                            <p>
                                if can("retry-clamp") {
                                    {t.manual_sync_recovery_retry()}
                                } else {
                                    {t.manual_sync_recovery_description()}
                                }
                            </p>
                        </div>
                    }
                    if paused {
                        <div class={Callout::WARNING} role="status" data-listings-paused>
                            <p class={Strong}>{t.manual_sync_paused_title()}</p>
                            <p>
                                if live {
                                    {t.manual_sync_paused_returning()}
                                } else {
                                    {t.manual_sync_paused_description()}
                                }
                            </p>
                            if can("resume-listings") {
                                <form method="post" action={&write}>
                                    <input type="hidden" name={f.intent} value="resume-listings">
                                    <button type="submit" class={primary()}>{t.manual_sync_action_resume_listings()}</button>
                                </form>
                            }
                        </div>
                    }
                    <div class={if live { Callout::SUCCESS } else { Callout::WARNING }}>
                        if live {
                            <p class={Strong}>{t.manual_sync_coverage_live()}</p>
                            <p>{t.manual_sync_coverage_live_description()}</p>
                        } else {
                            <p class={Strong}>{t.manual_sync_coverage_dark()}</p>
                            <p>{dark_words(t, panel.inbound_coverage.reason.as_deref())}</p>
                            <p>{t.manual_sync_coverage_dark_pausing()}</p>
                        }
                    </div>
                    <dl class={Facts}>
                        <div>
                            <dt>{t.manual_sync_metric_requested()}</dt>
                            <dd>{p.number(panel.requested_listing_count)}</dd>
                        </div>
                        <div>
                            <dt>{t.manual_sync_metric_composed()}</dt>
                            <dd>{p.number(panel.composed_listing_count)}</dd>
                        </div>
                        if let Some(run) = run {
                            // Channels ends any open run whose time runs out, one waiting for its check too.
                            if OPEN_RUN_STATES.contains(&run.state.as_str()) {
                                <div>
                                    <dt>{t.manual_sync_lease_expires_at()}</dt>
                                    <dd>{clock.moment(&run.lease_expires_at)}</dd>
                                </div>
                            }
                            if let Some(at) = &run.upload_attempted_at {
                                <div>
                                    <dt>{t.manual_sync_lease_upload_attempted_at()}</dt>
                                    <dd>{clock.moment(at)}</dd>
                                </div>
                            }
                        }
                    </dl>
                    match said {
                        ManualSaid::StagedBasis => {
                            <div class={Callout::WARNING} role="alert">
                                <p class={Strong}>{t.manual_sync_compose_staged_basis_title()}</p>
                                <p>{t.manual_sync_compose_staged_basis_description()}</p>
                            </div>
                        }
                        ManualSaid::StillPaused => {
                            <div class={Callout::DANGER} role="alert">
                                <p class={Strong}>{t.manual_sync_paused_failed_title()}</p>
                                <p>{t.manual_sync_paused_failed_description()}</p>
                            </div>
                        }
                        ManualSaid::Failed => {
                            <div class={Callout::DANGER} role="alert">
                                <p class={Strong}>{t.manual_sync_action_failed()}</p>
                                <p>{t.manual_sync_action_failed_description()}</p>
                            </div>
                        }
                        ManualSaid::Invalid => {
                            <div class={Callout::DANGER} role="alert">
                                <p class={Strong}>{t.manual_sync_action_failed()}</p>
                                <p>{t.manual_sync_action_invalid()}</p>
                            </div>
                        }
                        ManualSaid::Ingested(receipt) => { <Receipt t={t} p={p} receipt={receipt} /> }
                        ManualSaid::Nothing => {}
                    }
                    if manage {
                        <div class={Row}>
                            if can("compose") {
                                <form class={Inline} method="post" action={&write}>
                                    <input type="hidden" name={f.intent} value="compose">
                                    <button type="submit" class={if leads { primary() } else { outline() }}>
                                        {t.manual_sync_action_compose()}
                                    </button>
                                </form>
                            }
                            if let Some(run) = run {
                                if can("retry-clamp") {
                                    <RunForm
                                        to={&write}
                                        intent="retry-clamp"
                                        label={t.manual_sync_action_retry_clamp()}
                                        run={run}
                                        next={true}
                                    />
                                }
                                if can("download") {
                                    <RunForm
                                        to={&download}
                                        intent="download"
                                        label={if live {
                                            t.manual_sync_action_download_live()
                                        } else {
                                            t.manual_sync_action_download()
                                        }}
                                        run={run}
                                        next={true}
                                    />
                                }
                                if can("record-validation-cancellation") {
                                    <RunForm
                                        to={&write}
                                        intent="validation-cancelled"
                                        label={t.manual_sync_action_cancel()}
                                        run={run}
                                        next={false}
                                    />
                                }
                                if can("release") {
                                    <RunForm
                                        to={&write}
                                        intent="release"
                                        label={t.manual_sync_action_release()}
                                        run={run}
                                        next={false}
                                    />
                                }
                            }
                        </div>
                        if let Some(run) = run.filter(|_| can("record-upload-attempt")) {
                            <form class={Form} method="post" action={&write}>
                                <input type="hidden" name={f.intent} value="upload-attempt">
                                <input type="hidden" name={f.run_id} value={&run.run_id}>
                                <input type="hidden" name={f.expected_revision} value={run.revision}>
                                <label class={Field}>
                                    <span class={Strong}>{t.manual_sync_file_uploaded_label()}</span>
                                    <input name={f.file_name} required>
                                </label>
                                <p class={Row}>
                                    <button type="submit" class={primary()}>{t.manual_sync_action_upload_attempt()}</button>
                                </p>
                            </form>
                        }
                        for (surface, allowed, label, hint, action) in [
                            (
                                "live",
                                can("ingest-live"),
                                t.manual_sync_file_live_label(),
                                t.manual_sync_file_live_description(),
                                t.manual_sync_action_ingest_live(),
                            ),
                            (
                                "staged",
                                can("ingest-staged"),
                                t.manual_sync_file_staged_label(),
                                t.manual_sync_file_staged_description(),
                                t.manual_sync_action_ingest_staged(),
                            ),
                        ] {
                            if allowed {
                                <form
                                    class={Form}
                                    method="post"
                                    action={url::ChannelConnection { id, place: Default::default() }.ingest()}
                                    enctype="multipart/form-data"
                                >
                                    <input type="hidden" name={g.surface} value={surface}>
                                    <label class={Field}>
                                        <span class={Strong}>{label}</span>
                                        <span class={Muted}>{hint}</span>
                                        <input type="file" name={g.export} accept=".csv,text/csv" required>
                                    </label>
                                    <p class={Row}>
                                        <button
                                            type="submit"
                                            class={if surface == "staged" && export_first { primary() } else { outline() }}
                                        >
                                            {action}
                                        </button>
                                    </p>
                                </form>
                            }
                        }
                        if let Some(run) = run.filter(|_| can("verify")) {
                            match &panel.verification_candidate {
                                Some(candidate) => {
                                    <form class={Form} method="post" action={&write}>
                                        <input type="hidden" name={f.intent} value="verify">
                                        <input type="hidden" name={f.run_id} value={&run.run_id}>
                                        <input type="hidden" name={f.expected_revision} value={run.revision}>
                                        <input type="hidden" name={f.verification_snapshot_id} value={&candidate.snapshot_id}>
                                        <dl class={Facts}>
                                            <div>
                                                <dt>{t.manual_sync_verify_captured_at()}</dt>
                                                <dd>{clock.moment(&candidate.captured_at)}</dd>
                                            </div>
                                            <div>
                                                <dt>{t.manual_sync_verify_parsed_row_count()}</dt>
                                                <dd>{p.number(candidate.parsed_row_count)}</dd>
                                            </div>
                                        </dl>
                                        <label class={Field}>
                                            <span class={Strong}>{t.manual_sync_verify_file_name()}</span>
                                            <input name={f.file_name} required>
                                        </label>
                                        <label class={Field}>
                                            <span class={Strong}>{t.manual_sync_verify_date_imported()}</span>
                                            <input name={f.date_imported_text} required>
                                        </label>
                                        <label class={Field}>
                                            <span class={Strong}>{t.manual_sync_verify_number_of_products()}</span>
                                            <input name={f.number_of_products} inputmode="numeric" required>
                                        </label>
                                        <p class={Row}>
                                            <button type="submit" class={primary()}>{t.manual_sync_action_verify()}</button>
                                        </p>
                                    </form>
                                }
                                None => {
                                    <div class={Callout::INFO} role="status">
                                        <p class={Strong}>{t.manual_sync_verify_none_title()}</p>
                                        <p>{t.manual_sync_verify_none_description()}</p>
                                    </div>
                                }
                            }
                        }
                    }
                </div>
            </Fold>
        </section>
    }
}

/// The seller-facing summary for the connector's server-derived Staged state. The API chooses
/// the state and one recovery action; this page only renders the words and the existing routes.
#[component(css = ChannelsPage)]
fn StagedStatus<'a>(t: ChannelsMsg, id: &'a str, status: &'a crate::api::SellerStagedStatus) -> impl Render {
    let title = match status.kind.as_str() {
        "staged-applied" => t.manual_sync_staged_title(),
        "moving-live" => t.manual_sync_moving_live_title(),
        _ => match status.holds.first().map(|hold| hold.reason.as_str()) {
            Some("signIn") => t.manual_sync_held_signed_out_title(),
            Some("session") => t.manual_sync_held_session_title(),
            Some("overflow") => t.manual_sync_held_too_many_listings_title(),
            Some("changed") => t.manual_sync_held_basis_changed_title(),
            Some("checking" | "unconfirmed") => t.manual_sync_held_unconfirmed_title(),
            // Channels pauses the whole connection for these; any other hold keeps only some listings.
            Some("unavailable" | "incomplete") | None => t.manual_sync_held_title(),
            Some(_) => t.manual_sync_held_listings_title(),
        },
    };
    let (action, destination) = match status.action.as_str() {
        "reconnect" => (
            t.manual_sync_held_session_action(),
            url::ChannelConnection {
                id: status.holds.first().and_then(|hold| hold.reconnect_id.as_deref()).unwrap_or(id),
                place: Default::default(),
            }
            .href()
                + "#channel-connection",
        ),
        "sign-in" | "review-staged" => (t.manual_sync_held_signed_out_action(), status.recovery_url.clone().unwrap_or_default()),
        "review-listings" => (t.manual_sync_held_too_many_listings_action(), url::SellerListings::default().href()),
        _ => ("", String::new()),
    };
    html! {
        <section class={Section} aria-labelledby="staged-status">
            <h2 id="staged-status" class={PartTitle {}}>{title}</h2>
            <div
                class={if matches!(status.kind.as_str(), "staged-applied" | "moving-live") {
                    Callout::INFO
                } else {
                    Callout::WARNING
                }}
                data-staged-status={status.kind.as_str()}
                role="status"
            >
                if let Some(hold) = status.holds.first() {
                    <p>{hold.summary}</p>
                    <p class={Muted}>{hold.next_action}</p>
                } else if status.kind == "staged-applied" {
                    <p>{t.manual_sync_staged_description()}</p>
                } else if status.kind == "moving-live" {
                    <p>{t.manual_sync_moving_live_description()}</p>
                }
                if status.action != "none" {
                    <p class={Row}>
                        <a
                            class={outline()}
                            data-staged-recovery-action={status.action.as_str()}
                            href={destination.as_str()}
                        >
                            {action}
                        </a>
                    </p>
                }
                <Fold title={t.manual_sync_staged_details()} note={None} open={false}>
                    <div class={FoldBody}>
                        <p class={Muted}>{t.manual_sync_staged_limit()}</p>
                        for hold in status.holds.iter().skip(if status.kind == "held" { 1 } else { 0 }) {
                            <p><strong>{hold.held_listings}</strong> {hold.summary} {hold.next_action}</p>
                        }
                    </div>
                </Fold>
            </div>
        </section>
    }
}

/// A run's bodiless write, made at the revision the panel was drawn with. The one that is the run's
/// `next` step is the panel's main button.
#[component(css = ChannelsPage)]
fn RunForm<'a>(to: &'a str, intent: &'static str, label: &'a str, run: &'a SyncRun, next: bool) -> impl Render {
    let f = ManualSyncForm::FIELDS;
    html! {
        <form class={Inline} method="post" action={to}>
            <input type="hidden" name={f.intent} value={intent}>
            <input type="hidden" name={f.run_id} value={&run.run_id}>
            <input type="hidden" name={f.expected_revision} value={run.revision}>
            <button type="submit" class={if next { primary() } else { outline() }}>{label}</button>
        </form>
    }
}

/// What an export's ingest found (`IngestReceipt`): the file, and how many rows were read or why it
/// was refused.
#[component(css = ChannelsPage)]
fn Receipt<'a>(t: ChannelsMsg, p: Pilot, receipt: &'a IngestReceipt) -> impl Render {
    let outcome = &receipt.outcome;
    let probe = &receipt.probe;
    let received = outcome.kind == "ingested";
    html! {
        <div
            class={if received { Callout::SUCCESS } else { Callout::DANGER }}
            role={if received { "status" } else { "alert" }}
        >
            <p class={Strong}>
                match (received, receipt.surface.as_str()) {
                    (true, "live") => { {t.manual_sync_receipt_ingested_live()} }
                    (true, _) => { {t.manual_sync_receipt_ingested_staged()} }
                    (false, _) => { {t.manual_sync_receipt_refused_title()} }
                }
            </p>
            <p>
                if received {
                    {t.manual_sync_receipt_ingested_description(p.number(outcome.parsed_row_count.unwrap_or_default()))}
                } else {
                    {refused_words(t, outcome.reason.as_deref())}
                }
            </p>
            <p>{t.manual_sync_receipt_file_name()}": "{&probe.file_name}</p>
        </div>
    }
}
