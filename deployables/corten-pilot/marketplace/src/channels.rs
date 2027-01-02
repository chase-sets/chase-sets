//! The channel screens (Channels' marketplace routes): the account's connections
//! (`account-channels`, `/account/channels`) with the status filter, the next page and
//! Connect a channel; a connection (`account-channels-connection`, `/account/channels/{id}`) with its
//! status, Pause, Resume and Disconnect, Activate on storage locations while it is pending
//! setup, and its manual TCGplayer sync; the publication list (`account-channels-publication`, `/account/channels/publication`);
//! and a connection's publication (`channels-publication-connection`,
//! `/account/channels/publication/{id}`): its settings, the listings recorded as blocked, and the
//! mappings to review with Accept, Reject and Revoke.
//!
//! Reading needs `channels.view` and writing `channels.manage` (`ChannelsMember`). Channels says
//! which providers the seller may connect (`GET /api/channels/connections/providers`, read only for a
//! seller with `channels.manage`, as Channels answers none to the rest) and which actions each
//! connection allows (its `allowedActions`); Connect sends the provider chosen and Channels refuses
//! one it cannot connect. A write goes to the connection with its receipt; a refusal is the page
//! with Channels' words for it (422), a failure the same with a 502.
//!
//! A TCGplayer connection's seller (`channels.manage`) pairs the Chase Sets extension in their
//! browser from the page: Pair this browser's extension (`{id}/extension-pairing`) asks Channels to
//! open a ten-minute pairing request, which the extension finishes through the same Chase Sets
//! sign-in. With a script, the answer to that press asks the extension in this browser to finish
//! at once (one message naming the connection, answered only with how its Pair ended), and the
//! panel then reads itself again; without the extension, or without a script, the seller clicks
//! Pair this browser in the extension, and Check pairing reads the panel again. The page never sees or shows the request's
//! code. It offers the action only while the connection is active and nothing working is paired, as
//! asking again replaces the current pairing. A pairing made by someone who has since left the
//! account no longer works (Channels gives it no work), so the page says sync has stopped and
//! offers the same action, which Channels then accepts. To move the extension to another browser,
//! the page asks once and ends the pairing it shows (`{id}/extension-unpairing`), then offers Pair
//! again; work the old browser had started is settled by Channels, not by unpairing.
//!
//! The manual sync panel is Channels' (`ManualSyncPanel`): which actions the run allows is its
//! answer. Its writes post to `{id}/manual-sync` (an export's ingest, a file, to the connection's
//! `ingest` post, `{id}?do=ingest`) and go back to the connection, or draw it with what was refused;
//! an ingest draws it with Channels' receipt (422 when Channels refused the export), and its address
//! opened again is the connection. Download the file posts to `{id}/manual-sync/download`
//! and answers Channels' CSV, or, refused, the connection with what was refused, as the other
//! writes do (`PageOr`).
//!
//! A publication write is made at the configuration version the page was drawn with and answers
//! the version it made, not a receipt: the page goes to its address with that version and reads
//! itself again every two seconds (`ReadAgain`) while Channels' read is behind it, its forms
//! waiting, for at most 30 seconds, then says it is still catching up with Refresh. A write made at
//! a version that is no longer current is Channels' 409, which the page answers with "Settings
//! changed" (marketplace's page means to, but shows the 409's status instead).
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use corten::{
    PageOr, Relay,
    http::{Body, HeaderMap, HeaderName, HeaderValue, StatusCode},
    prelude::*,
};
use platform::receipt::Receipt;
use serde::Deserialize;

use crate::{
    api::{
        ApiError, AutomaticSales, ChannelCalls as _, ChannelConnection, ChannelConnectionPage, ChannelPublication,
        ChannelPublicationSummary, ConnectorPairing, ImportSummary, IngestReceipt, Inventory as _, Location,
        ManualSyncCalls as _, ManualSyncPanel, MappingDecision, MarketCoverage, PublicationSettings, RunAt,
    },
    app::{CHANNELS_MANAGE, ORDERS_MANAGE, ORDERS_VIEW, Shared, VIEW, read_failed, sign_in, url},
    auth::{ChannelsMember, Viewer},
    clock::Clock,
    items::Raw,
    listing_new::first,
    text::{ChannelsMsg, Pilot},
    uploads::{self, Limits},
    views::{self, Layout},
};

/// The statuses a connection has, in the filter's order.
pub const STATUSES: [&str; 4] = ["pending-setup", "active", "paused", "disconnected"];

/// The connection commands the page offers, of those Channels says a connection allows.
pub const ACTIONS: [&str; 3] = ["pause", "resume", "disconnect"];

/// The actions `connection` allows that the page offers, in Channels' order.
pub fn actions(connection: &ChannelConnection) -> Vec<&'static str> {
    connection.allowed_actions.iter().filter_map(|a| ACTIONS.iter().find(|known| **known == a.as_str()).copied()).collect()
}

/// The list's address: the status shown (none: every connection not disconnected) and the page.
#[derive(Clone, Debug, Default, Deserialize, Route)]
#[route(query)]
pub struct ListPlace {
    pub status: Option<String>,
    pub cursor: Option<String>,
}

impl ListPlace {
    /// The status asked for, when it is one a connection has.
    pub fn status(&self) -> Option<&str> {
        self.status.as_deref().filter(|status| STATUSES.contains(status))
    }

    fn cursor(&self) -> Option<&str> {
        self.cursor.as_deref().map(str::trim).filter(|cursor| !cursor.is_empty())
    }

    /// The first page of `status`.
    pub fn of(status: Option<&str>) -> ListPlace {
        ListPlace { status: status.map(str::to_owned), cursor: None }
    }

    /// The page after this one.
    pub fn next(&self, cursor: &str) -> ListPlace {
        ListPlace { status: self.status().map(str::to_owned), cursor: Some(cursor.to_owned()) }
    }
}

/// A connection's address: the receipt of the write it follows.
#[derive(Clone, Debug, Default, Deserialize, Route)]
#[route(query)]
pub struct ConnectionPlace {
    pub after_write: Option<String>,
}

/// A manual sync write: its intent, the run and revision it was made at, and Upload attempt's
/// and Verify's fields, in marketplace's names.
#[derive(Clone, Debug, Default, Fields)]
#[serde(default)]
pub struct ManualSyncForm {
    pub intent: String,
    #[serde(rename = "runId")]
    pub run_id: String,
    #[serde(rename = "expectedRevision")]
    pub expected_revision: String,
    #[serde(rename = "fileName")]
    pub file_name: String,
    #[serde(rename = "verificationSnapshotId")]
    pub verification_snapshot_id: String,
    #[serde(rename = "dateImportedText")]
    pub date_imported_text: String,
    #[serde(rename = "numberOfProducts")]
    pub number_of_products: String,
}

impl ManualSyncForm {
    /// The run the write was made at, when the form names one.
    fn run(&self) -> Option<RunAt<'_>> {
        let run_id = self.run_id.trim();
        let revision = self.expected_revision.trim().parse().ok()?;
        (!run_id.is_empty()).then_some(RunAt { run_id, revision })
    }
}

/// An export's ingest form: its surface (`live` or `staged`) and the file (`export`).
#[derive(Clone, Debug, Default, Fields)]
#[serde(default)]
pub struct IngestForm {
    pub surface: String,
    pub export: String,
}

/// An export's bytes: Channels' ceiling for one (`manualSyncIngestContract.maxBytes`, 32 MiB) and
/// its multipart body (`multipartMaxBytes`, 34 MiB). Channels refuses a Live export over 16 MiB
/// itself.
const INGEST_LIMITS: Limits = Limits { file: 32 << 20, files: 1, whole: 34 << 20 };

/// What a manual sync write said, on the connection's page.
#[derive(Default)]
pub enum ManualSaid {
    #[default]
    Nothing,
    /// Channels refused or failed it.
    Failed,
    /// Not an action the panel offers.
    Invalid,
    /// Compose needs a Staged export newer than the last verified run.
    StagedBasis,
    /// None of the changes has a row for a file. The panel says why from its run.
    NothingToSend,
    /// Some listings an earlier sync paused could not be put back on sale.
    StillPaused,
    /// An export's ingest, with Channels' receipt.
    Ingested(Box<IngestReceipt>),
}

/// Connect a channel.
#[derive(Clone, Debug, Default, Fields)]
#[serde(default)]
pub struct ConnectForm {
    #[serde(rename = "providerKey")]
    pub provider_key: String,
}

/// A connection's write: `pause`, `resume`, `disconnect`, or `activate` on the locations checked.
#[derive(Clone, Debug, Default, Fields)]
#[serde(default)]
pub struct ConnectionForm {
    pub intent: String,
    #[serde(rename = "storageLocationIds")]
    pub storage_location_ids: Vec<String>,
}

/// The automatic-sales switch: `true` turns it on, `false` off.
#[derive(Clone, Debug, Default, Fields)]
#[serde(default)]
pub struct AutomaticSalesForm {
    pub enabled: String,
}

/// The pairing the seller asks to end, as the page showed it.
#[derive(Clone, Debug, Default, Fields)]
#[serde(rename_all = "camelCase", default)]
pub struct UnpairForm {
    pub pairing_id: String,
    pub revision: u64,
}

/// The seller's answer for one order to check, as its buttons post it.
#[derive(Clone, Debug, Default, Fields)]
#[serde(rename_all = "camelCase", default)]
pub struct OrderAnswerForm {
    pub order_number: String,
    /// `handled` or `record`.
    pub outcome: String,
}

/// A change to a connection's sales that was refused, said where the seller made it.
pub enum SalesRefusal {
    /// The switch, with why.
    Switch(String),
    /// An answer for an order to check.
    Order,
}

/// A TCGplayer connection's automatic-sales switch, its order reads and the orders to check, as
/// Channels answers them.
pub struct SalesPanel {
    pub id: String,
    /// `None` when the read failed.
    pub sales: Option<AutomaticSales>,
    /// The seller may turn it on and off and answer orders (`channels.manage` and `orders.manage`).
    pub manage: bool,
    /// The seller may open their stock (`inventory.view`).
    pub stock: bool,
    pub refused: Option<SalesRefusal>,
}

impl SalesPanel {
    fn of(viewer: &Viewer, id: &str, sales: Result<AutomaticSales, ApiError>, refused: Option<SalesRefusal>) -> Self {
        SalesPanel {
            id: id.to_owned(),
            sales: sales.map_err(|read| tracing::warn!("a connection's automatic sales read failed: {read}")).ok(),
            manage: viewer.actor.can(CHANNELS_MANAGE) && viewer.actor.can(ORDERS_MANAGE),
            stock: viewer.actor.can(VIEW),
            refused,
        }
    }
}

/// The Chase Sets TCGplayer extensions a connection's page asks to finish a pairing request, in
/// the order asked and separated by spaces: the seller build, then the platform build. Each id is
/// pinned by its build's key, so it is the same in every environment (Channels'
/// `TCGPLAYER_CONNECTOR_EXTENSION_ID` and the platform profile's `operatorExtensionId`). The
/// script is given them here and names none itself. Each build admits messages only from its own
/// environment's marketplace origin, so an id reaching another environment's page answers nothing.
pub const CONNECTOR_EXTENSION_IDS: &str = "ebnhngdhefamkdjajldafonajgkadfhh ghemdloifdkoadnapmigabiekchlholm";

/// A TCGplayer connection's browser-extension pairing, for a seller who may manage it.
pub struct PairingPanel {
    pub id: String,
    /// The connection is active, the only time the page offers to pair.
    pub active: bool,
    /// The connection is paused, so resuming it is what lets the seller pair.
    pub paused: bool,
    /// Channels' answer; `None` when the read failed.
    pub pairing: Option<ConnectorPairing>,
    /// What asking to pair was refused for.
    pub error: Option<String>,
    /// This is the answer to the seller's own Pair, so the script asks this browser's extension
    /// to finish the request. Never set on a page that is opened, reloaded or read again.
    pub hand_off: bool,
}

impl PairingPanel {
    /// Whether the page offers Pair this browser's extension: the connection is active and Channels
    /// says nothing working is paired (nothing at all, or a pairing whose grantor left the
    /// account). Asking again replaces a pairing, so an unread state offers nothing.
    pub fn offers_pairing(&self) -> bool {
        self.active && self.pairing.as_ref().is_some_and(|pairing| !pairing.holds())
    }

    /// The working pairing the page offers to end, by its id and revision, also while the
    /// connection is paused. A pairing whose grantor left needs no ending: pairing replaces it.
    pub fn unpairs(&self) -> Option<(&str, u64)> {
        let pairing = self.pairing.as_ref().filter(|pairing| pairing.holds())?;
        Some((pairing.pairing_id.as_deref()?, pairing.revision?))
    }
}

/// The seller's storage locations, archived ones too, for naming where a connection's stock is;
/// `None` when their read failed.
pub struct StockLocations(Option<Vec<Location>>);

impl StockLocations {
    async fn read(caller: &crate::api::Caller<'_>) -> Self {
        let read = caller.locations().await;
        Self(read.map_err(|read| tracing::warn!("the storage locations' read failed: {read}")).ok().map(|list| list.items))
    }

    /// Where `connection` sells from, in the seller's words; `None` when it has no locations, as
    /// before setup and after a disconnect. An id never shows.
    pub fn words(&self, p: Pilot, connection: &ChannelConnection) -> Option<String> {
        if connection.storage_location_ids.is_empty() {
            return None;
        }
        let Some(locations) = &self.0 else { return Some(p.channels_stock_unread().to_owned()) };
        let mut names: Vec<String> = Vec::new();
        for id in &connection.storage_location_ids {
            let name = match locations.iter().find(|location| location.storage_location_id == *id) {
                Some(location) if location.is_archived => p.channels_stock_archived(&location.name).to_string(),
                Some(location) => location.name.clone(),
                None => p.channels_stock_gone().to_owned(),
            };
            if !names.contains(&name) {
                names.push(name);
            }
        }
        Some(p.channels_stock_from(&names.join(", ")).to_string())
    }
}

/// What the list shows.
pub struct ChannelsScreen {
    /// Channels' page; `None` when the read failed.
    pub page: Option<ChannelConnectionPage>,
    pub place: ListPlace,
    /// Where the connections' stock is, for a seller who may see inventory.
    pub stock: Option<StockLocations>,
    /// The providers Channels says the seller may connect.
    pub providers: Vec<String>,
    /// What Connect was refused for.
    pub connect_error: Option<String>,
    /// How many cards that left eBay wait for the seller's word (`ebay_gone`).
    pub gone: u64,
}

/// A storage location setup may activate on.
pub struct SetupLocation {
    pub id: String,
    pub name: String,
}

/// What a connection's page shows.
pub struct ConnectionScreen {
    pub connection: ChannelConnection,
    /// The seller may write (`channels.manage`).
    pub manage: bool,
    /// Where the connection's stock is, for a seller who may see inventory.
    pub stock: Option<StockLocations>,
    /// While it is pending setup, the storage locations to activate on (`None`: their read failed).
    pub locations: Option<Vec<SetupLocation>>,
    /// What a write was refused for.
    pub error: Option<String>,
    /// The manual sync panel of a TCGplayer connection, the only one that has it.
    pub manual: Option<Result<ManualSyncPanel, ApiError>>,
    pub coverage: Option<Result<MarketCoverage, ApiError>>,
    pub said: ManualSaid,
    /// The automatic-sales switch, for a seller who may see orders on an active or paused
    /// TCGplayer connection.
    pub sales: Option<SalesPanel>,
    /// The browser extension's pairing, for a seller who may manage an active or paused TCGplayer
    /// connection.
    pub pairing: Option<PairingPanel>,
    /// The connection is active and keeping it in sync has not been started, for a seller who may
    /// start it.
    pub sync_waits: bool,
    /// How many listings and sales on an active or paused TCGplayer connection need a look
    /// (`listing_differences`); 0 when that read failed.
    pub differences: u64,
}

pub(crate) fn noindex() -> impl Render {
    html! { <meta name="robots" content="noindex"> }
}

#[allow(clippy::too_many_arguments)]
async fn render_list(
    req: &Req,
    viewer: &Viewer,
    config: &Shared,
    headers: &HeaderMap,
    place: ListPlace,
    connect_error: Option<String>,
    status: StatusCode,
) -> HtmlResult {
    let t: ChannelsMsg = req.t();
    let caller = config.platform.caller(headers, config.proto, None);
    let manage = viewer.actor.can(CHANNELS_MANAGE);
    let (connections, providers, stock, gone) = tokio::join!(
        caller.channel_connections(place.status(), place.cursor()),
        async { if manage { caller.channel_providers().await } else { Ok(Vec::new()) } },
        async { if viewer.actor.can(VIEW) { Some(StockLocations::read(&caller).await) } else { None } },
        async { if manage { crate::ebay_gone::waiting(config, headers).await } else { 0 } },
    );
    let read = connections.and_then(|page| providers.map(|providers| (page, providers)));
    let (page, providers, status) = match read {
        Ok((page, providers)) => (Some(page), providers.into_iter().map(|p| p.provider_key).collect(), status),
        Err(error) if error.status() == Some(StatusCode::UNAUTHORIZED) => return sign_in(req),
        Err(error) if error.status() == Some(StatusCode::FORBIDDEN) => {
            return read_failed(req, Some(viewer), error, None);
        }
        Err(error) => {
            tracing::warn!("the channel connections' read failed: {error}");
            (None, Vec::new(), StatusCode::BAD_GATEWAY)
        }
    };
    let screen = ChannelsScreen { page, place, stock, providers, connect_error, gone };
    let page = html! {
        <Layout req={req} viewer={Some(viewer)} title={t.connections_meta_title()} head={noindex()}>
            <views::ChannelsPage t={t} p={req.t()} screen={&screen} />
        </Layout>
    };
    if status == StatusCode::OK { req.page(page) } else { req.page_with_status(status, page) }
}

/// The connections, of the status and page the address names.
pub(crate) async fn list(
    req: Req,
    Caller(ChannelsMember(viewer)): Caller<ChannelsMember>,
    State(config): State<Shared>,
    headers: HeaderMap,
    Params(route): Params<url::channels::Channels>,
) -> HtmlResult {
    render_list(&req, &viewer, &config, &headers, route.place, None, StatusCode::OK).await
}

/// Connect a channel: the new connection's page with the write's receipt, or the list with what
/// was refused; eBay, its consent journey.
pub(crate) async fn connect(
    req: Req,
    Caller(ChannelsMember(viewer)): Caller<ChannelsMember>,
    State(config): State<Shared>,
    headers: HeaderMap,
    Form(form): Form<ConnectForm>,
) -> HtmlResult {
    let t: ChannelsMsg = req.t();
    let provider = form.provider_key.trim();
    let refused = |status| {
        render_list(
            &req,
            &viewer,
            &config,
            &headers,
            ListPlace::default(),
            Some(t.connections_action_failed().to_owned()),
            status,
        )
    };
    // eBay connects through its own consent journey, as marketplace's action sends it there.
    if provider == "ebay" {
        return req.redirect(&url::EbayConnect::default());
    }
    let caller = config.platform.caller(&headers, config.proto, None);
    match caller.connect_channel(provider).await {
        Ok((connection, receipt)) => req.redirect(&connection_url(&connection.connection_id, receipt.as_ref())),
        Err(error) => match error.status() {
            Some(StatusCode::UNAUTHORIZED) => sign_in(&req),
            Some(StatusCode::FORBIDDEN) => Err(crate::app::api_refused(error)),
            status => {
                tracing::warn!("connecting a channel was refused: {error}");
                refused(refusal_status(status)).await
            }
        },
    }
}

pub(crate) fn refusal_status(status: Option<StatusCode>) -> StatusCode {
    if status.is_some_and(|s| s.is_client_error()) { StatusCode::UNPROCESSABLE_ENTITY } else { StatusCode::BAD_GATEWAY }
}

fn connection_url<'a>(id: &'a str, receipt: Option<&Receipt>) -> url::ChannelConnection<'a> {
    url::ChannelConnection { id, place: ConnectionPlace { after_write: receipt.map(Receipt::param) } }
}

#[allow(clippy::too_many_arguments)]
async fn render_connection(
    req: &Req,
    viewer: &Viewer,
    config: &Shared,
    headers: &HeaderMap,
    id: &str,
    place: &ConnectionPlace,
    written: Option<ChannelConnection>,
    error: Option<String>,
    status: StatusCode,
) -> HtmlResult {
    render_connection_with(req, viewer, config, headers, id, place, written, error, ManualSaid::Nothing, None, status).await
}

#[allow(clippy::too_many_arguments)]
async fn render_connection_with(
    req: &Req,
    viewer: &Viewer,
    config: &Shared,
    headers: &HeaderMap,
    id: &str,
    place: &ConnectionPlace,
    written: Option<ChannelConnection>,
    error: Option<String>,
    said: ManualSaid,
    sales_refused: Option<SalesRefusal>,
    status: StatusCode,
) -> HtmlResult {
    let clock = Clock::of(req);
    let t: ChannelsMsg = req.t();
    let receipt = Receipt::from_param(place.after_write.as_deref());
    let read = match written {
        Some(connection) => Ok(connection),
        None => config.platform.caller(headers, config.proto, receipt.as_ref()).channel_connection(id).await,
    };
    let connection = match read {
        Ok(connection) => connection,
        // A write the read has not reached yet.
        Err(read) if receipt.is_some() && read.catching_up() => {
            let p: Pilot = req.t();
            let head = html! {
                <meta name="robots" content="noindex">
                <ReadAgain after={Duration::from_secs(2)} />
            };
            let here = connection_url(id, receipt.as_ref()).href();
            return req.page(html! {
                <Layout req={req} viewer={Some(viewer)} title={t.connections_connection_meta_title()} head={head}>
                    <views::ChannelsPending t={t} p={p} words={p.channels_pending()} refresh={&here} />
                </Layout>
            });
        }
        Err(read) if read.status() == Some(StatusCode::NOT_FOUND) => return Err(corten::Error::status(StatusCode::NOT_FOUND)),
        Err(read) => return read_failed(req, Some(viewer), read, None),
    };
    let manage = viewer.actor.can(CHANNELS_MANAGE);
    let caller = config.platform.caller(headers, config.proto, None);
    let coverage = async {
        if viewer.actor.can(VIEW)
            && connection.provider_key == "tcgplayer"
            && matches!(connection.status.as_str(), "active" | "paused")
        {
            Some(caller.market_coverage(id).await)
        } else {
            None
        }
    };
    let stock = async {
        if viewer.actor.can(VIEW) && !connection.storage_location_ids.is_empty() {
            Some(StockLocations::read(&caller).await)
        } else {
            None
        }
    };
    let shows_sales = viewer.actor.can(ORDERS_VIEW) && is_sales_connection(&connection);
    // A refused change on a connection that no longer shows its sales says so above it all.
    let (error, sales_refused) = match sales_refused {
        Some(SalesRefusal::Switch(words)) if !shows_sales => (error.or(Some(words)), None),
        Some(SalesRefusal::Order) if !shows_sales => (error.or_else(|| Some(t.ebay_sales_failed().to_owned())), None),
        refused => (error, refused),
    };
    let sales = async { if shows_sales { Some(caller.automatic_sales(id).await) } else { None } };
    let differences = async {
        if !compares_listings(&connection) {
            return 0;
        }
        match caller.listing_differences(id).await {
            Ok(found) => found.total + found.other_count + found.ended.total,
            Err(read) => {
                tracing::warn!("a connection's listing differences read failed: {read}");
                0
            }
        }
    };
    let shows_pairing = manage && is_sales_connection(&connection);
    let pairing = async { if shows_pairing { Some(caller.connector_pairing(id).await) } else { None } };
    let sync_waits = async {
        if !(manage && connection.status == "active") {
            return false;
        }
        match caller.channel_publications().await {
            Ok(channels) => channels.iter().any(|channel| channel.connection_id == id && channel.sync_waits()),
            Err(read) => {
                tracing::warn!("a connection's sync state read failed: {read}");
                false
            }
        }
    };
    let locations = async {
        if !(manage && connection.status == "pending-setup") {
            return Some(Vec::new());
        }
        match caller.locations().await {
            Ok(list) => Some(
                list.items
                    .into_iter()
                    .filter(|location| !location.is_archived)
                    .map(|location| SetupLocation { id: location.storage_location_id, name: location.name })
                    .collect(),
            ),
            Err(read) => {
                tracing::warn!("the storage locations' read for channel setup failed: {read}");
                None
            }
        }
    };
    let manual = async {
        if connection.provider_key != "tcgplayer" {
            return None;
        }
        let read = caller.manual_sync(id).await;
        Some(read.inspect_err(|read| tracing::warn!("a connection's manual sync read failed: {read}")))
    };
    let (manual, coverage, stock, sales, pairing, locations, sync_waits, differences) =
        tokio::join!(manual, coverage, stock, sales, pairing, locations, sync_waits, differences);
    let sales = sales.map(|read| SalesPanel::of(viewer, id, read, sales_refused));
    let pairing = pairing.map(|read| PairingPanel {
        id: id.to_owned(),
        active: connection.status == "active",
        paused: connection.status == "paused",
        pairing: read.map_err(|read| tracing::warn!("a connection's extension pairing read failed: {read}")).ok(),
        error: None,
        hand_off: false,
    });
    let screen = ConnectionScreen {
        connection,
        manage,
        stock,
        locations,
        error,
        manual,
        coverage,
        said,
        sales,
        pairing,
        sync_waits,
        differences,
    };
    let page = html! {
        <Layout req={req} viewer={Some(viewer)} title={t.connections_connection_meta_title()} head={noindex()}>
            <views::ChannelConnectionPage t={t} p={req.t()} clock={clock} screen={&screen} />
        </Layout>
    };
    if status == StatusCode::OK { req.page(page) } else { req.page_with_status(status, page) }
}

/// A connection, read after the write whose receipt the address carries.
pub(crate) async fn connection(
    req: Req,
    Caller(ChannelsMember(viewer)): Caller<ChannelsMember>,
    State(config): State<Shared>,
    headers: HeaderMap,
    Params(route): Params<url::channels::ChannelConnection<'_>>,
) -> HtmlResult {
    render_connection(&req, &viewer, &config, &headers, &route.id, &route.place, None, None, StatusCode::OK).await
}

/// Pause, Resume, Disconnect and Activate: the connection with the write's receipt, or the page
/// with what was refused.
pub(crate) async fn command(
    req: Req,
    Caller(ChannelsMember(viewer)): Caller<ChannelsMember>,
    State(config): State<Shared>,
    headers: HeaderMap,
    Params(route): Params<url::channels::ChannelConnection<'_>>,
    Form(form): Form<ConnectionForm>,
) -> HtmlResult {
    let t: ChannelsMsg = req.t();
    let id: &str = &route.id;
    let here = ConnectionPlace::default();
    let caller = config.platform.caller(&headers, config.proto, None);
    let outcome: Result<(ChannelConnection, Option<Receipt>), ApiError> = match form.intent.as_str() {
        command @ ("pause" | "resume" | "disconnect") => caller.channel_command(id, command).await,
        "activate" => {
            let locations: Vec<String> =
                form.storage_location_ids.iter().map(|id| id.trim().to_owned()).filter(|id| !id.is_empty()).collect();
            if locations.is_empty() {
                let p: Pilot = req.t();
                let words = p.channels_choose_location().to_owned();
                return render_connection(
                    &req,
                    &viewer,
                    &config,
                    &headers,
                    id,
                    &here,
                    None,
                    Some(words),
                    StatusCode::UNPROCESSABLE_ENTITY,
                )
                .await;
            }
            caller.activate_channel(id, &locations).await
        }
        _ => {
            let words = t.connections_action_unknown().to_owned();
            return render_connection(
                &req,
                &viewer,
                &config,
                &headers,
                id,
                &here,
                None,
                Some(words),
                StatusCode::UNPROCESSABLE_ENTITY,
            )
            .await;
        }
    };
    match outcome {
        // A write that changed nothing (a repeat Disconnect) has no receipt and nothing to wait for.
        Ok((connection, receipt)) => req.redirect(&connection_url(&connection.connection_id, receipt.as_ref())),
        Err(error) => match error.status() {
            Some(StatusCode::UNAUTHORIZED) => sign_in(&req),
            Some(status @ (StatusCode::FORBIDDEN | StatusCode::NOT_FOUND)) => Err(corten::Error::new(error).with_status(status)),
            status => {
                tracing::warn!("a channel connection's write was refused: {error}");
                let words = t.connections_action_failed().to_owned();
                render_connection(&req, &viewer, &config, &headers, id, &here, None, Some(words), refusal_status(status)).await
            }
        },
    }
}

/// The connection's page with what a manual sync write said, at `status`.
#[allow(clippy::too_many_arguments)]
async fn manual_page(
    req: &Req,
    viewer: &Viewer,
    config: &Shared,
    headers: &HeaderMap,
    id: &str,
    said: ManualSaid,
    status: StatusCode,
) -> HtmlResult {
    render_connection_with(req, viewer, config, headers, id, &ConnectionPlace::default(), None, None, said, None, status).await
}

/// Whether a connection shows the automatic-sales switch: an active or paused TCGplayer one, as
/// Channels turns sales on only for those.
fn is_sales_connection(connection: &ChannelConnection) -> bool {
    connection.provider_key == "tcgplayer" && matches!(connection.status.as_str(), "active" | "paused")
}

/// Whether Channels compares this connection's listings with Chase Sets.
fn compares_listings(connection: &ChannelConnection) -> bool {
    matches!(connection.provider_key.as_str(), "tcgplayer" | "ebay") && matches!(connection.status.as_str(), "active" | "paused")
}

/// Turn automatic sales on or off. With a script, the switch Channels answered with, in place;
/// without one, the connection at its switch. A refusal is the switch saying so, as it is now:
/// 409 when the connection cannot record sales, 422 for a form the page never draws, 502 when
/// Channels failed.
pub(crate) async fn automatic_sales(
    req: Req,
    Caller(ChannelsMember(viewer)): Caller<ChannelsMember>,
    State(config): State<Shared>,
    headers: HeaderMap,
    Params(route): Params<url::channels::ChannelAutomaticSales<'_>>,
    Form(form): Form<AutomaticSalesForm>,
) -> HtmlResult {
    let clock = Clock::of(&req);
    if !(viewer.actor.can(CHANNELS_MANAGE) && viewer.actor.can(ORDERS_MANAGE)) {
        return Err(corten::Error::status(StatusCode::FORBIDDEN));
    }
    let p: Pilot = req.t();
    let id: &str = &route.id;
    let caller = config.platform.caller(&headers, config.proto, None);
    let (words, status) = match form.enabled.as_str() {
        value @ ("true" | "false") => match caller.set_automatic_sales(id, value == "true").await {
            Ok(sales) => {
                let Some(script) = req.action() else {
                    return req.redirect(&connection_url(id, None).at(views::AutomaticSalesId));
                };
                let panel = SalesPanel::of(&viewer, id, Ok(sales), None);
                return script.patch(html! { <views::AutomaticSalesPanel p={p} clock={clock} panel={&panel} /> });
            }
            Err(error) => match error.status() {
                Some(StatusCode::UNAUTHORIZED) => return sign_in(&req),
                Some(StatusCode::FORBIDDEN) => return Err(crate::app::api_refused(error)),
                Some(StatusCode::NOT_FOUND) => return Err(corten::Error::new(error).with_status(StatusCode::NOT_FOUND)),
                Some(StatusCode::CONFLICT) => (p.automatic_sales_not_active(), StatusCode::CONFLICT),
                status => {
                    tracing::warn!("an automatic sales change was refused: {error}");
                    (p.automatic_sales_failed(), refusal_status(status))
                }
            },
        },
        _ => (p.automatic_sales_failed(), StatusCode::UNPROCESSABLE_ENTITY),
    };
    let Some(script) = req.action() else {
        let place = ConnectionPlace::default();
        return render_connection_with(
            &req,
            &viewer,
            &config,
            &headers,
            id,
            &place,
            None,
            None,
            ManualSaid::Nothing,
            Some(SalesRefusal::Switch(words.to_owned())),
            status,
        )
        .await;
    };
    let read = caller.automatic_sales(id).await;
    let panel = SalesPanel::of(&viewer, id, read, Some(SalesRefusal::Switch(words.to_owned())));
    script.patch_with_status(status, html! { <views::AutomaticSalesPanel p={p} clock={clock} panel={&panel} /> })
}

/// The seller's answer for one order to check. With a script, the orders as Channels answered
/// them, in place; without one, the connection at them. A refusal is the orders as they are now
/// saying so: 422 when Channels refused it (an order being recorded right now takes no answer),
/// 502 when it failed.
pub(crate) async fn answer_order(
    req: Req,
    Caller(ChannelsMember(viewer)): Caller<ChannelsMember>,
    State(config): State<Shared>,
    headers: HeaderMap,
    Params(route): Params<url::channels::ChannelOrdersToCheck<'_>>,
    Form(form): Form<OrderAnswerForm>,
) -> HtmlResult {
    let clock = Clock::of(&req);
    if !(viewer.actor.can(CHANNELS_MANAGE) && viewer.actor.can(ORDERS_MANAGE)) {
        return Err(corten::Error::status(StatusCode::FORBIDDEN));
    }
    let id: &str = &route.id;
    let caller = config.platform.caller(&headers, config.proto, None);
    let (answered, status) = match caller.answer_order(id, &form.order_number, &form.outcome).await {
        Ok(sales) => (Some(sales), StatusCode::OK),
        Err(error) => match error.status() {
            Some(StatusCode::UNAUTHORIZED) => return sign_in(&req),
            Some(StatusCode::FORBIDDEN) => return Err(crate::app::api_refused(error)),
            Some(StatusCode::NOT_FOUND) => return Err(corten::Error::new(error).with_status(StatusCode::NOT_FOUND)),
            status => {
                tracing::warn!("an answer for an order to check was refused: {error}");
                (None, refusal_status(status))
            }
        },
    };
    let refused = answered.is_none().then_some(SalesRefusal::Order);
    let Some(script) = req.action() else {
        if refused.is_none() {
            return req.redirect(&connection_url(id, None).at(views::OrdersToCheckId));
        }
        let (place, said) = (ConnectionPlace::default(), ManualSaid::Nothing);
        return render_connection_with(&req, &viewer, &config, &headers, id, &place, None, None, said, refused, status).await;
    };
    let sales = match answered {
        Some(sales) => Ok(sales),
        None => caller.automatic_sales(id).await,
    };
    let panel = SalesPanel::of(&viewer, id, sales, refused);
    script.patch_with_status(status, html! { <views::OrdersToCheckPanel t={req.t()} p={req.t()} clock={clock} panel={&panel} /> })
}

/// Pair this browser's extension: Channels opens a ten-minute pairing request, which the seller's
/// extension finishes. With a script, the panel in place saying what to do next, and asking the
/// extension in this browser to finish now (`hand_off`, set on this answer alone, so only the
/// seller's press starts it); without one, the connection at the panel, where the seller clicks
/// Pair this browser in the extension. It is asked only when Channels says
/// the connection is active and nothing working is paired, and the request itself asks Channels to
/// keep a live pairing, so a page drawn before the extension paired or the connection paused is
/// refused with 409 and the panel as it is now, rather than undoing the pairing. A pairing whose
/// grantor left the account is asked, as Channels replaces that one. Otherwise a refusal says so:
/// 422 when Channels refused it, 502 when Channels failed.
pub(crate) async fn extension_pairing(
    req: Req,
    Caller(ChannelsMember(viewer)): Caller<ChannelsMember>,
    State(config): State<Shared>,
    headers: HeaderMap,
    Params(route): Params<url::channels::ChannelExtensionPairing<'_>>,
) -> HtmlResult {
    let clock = Clock::of(&req);
    if !viewer.actor.can(CHANNELS_MANAGE) {
        return Err(corten::Error::status(StatusCode::FORBIDDEN));
    }
    let p: Pilot = req.t();
    let id: &str = &route.id;
    let caller = config.platform.caller(&headers, config.proto, None);
    let (connection, pairing) = tokio::join!(caller.channel_connection(id), caller.connector_pairing(id));
    let read_error = connection.as_ref().err().or(pairing.as_ref().err());
    match read_error.and_then(ApiError::status) {
        Some(StatusCode::UNAUTHORIZED) => return sign_in(&req),
        Some(StatusCode::NOT_FOUND) => return Err(corten::Error::status(StatusCode::NOT_FOUND)),
        _ => {}
    }
    let read_status = read_error.map(|read| {
        tracing::warn!("reading a connection's extension pairing before asking to pair failed: {read}");
        refusal_status(read.status())
    });
    let status_is = |status: &str| connection.as_ref().is_ok_and(|connection| connection.status == status);
    let (active, paused) = (status_is("active"), status_is("paused"));
    let mut pairing = pairing.ok();
    let (words, status) = match read_status {
        Some(StatusCode::UNPROCESSABLE_ENTITY) => (p.extension_pairing_refused(), StatusCode::UNPROCESSABLE_ENTITY),
        Some(status) => (p.extension_pairing_failed(), status),
        None if !active => (p.extension_pairing_not_active(), StatusCode::CONFLICT),
        None if pairing.as_ref().is_some_and(ConnectorPairing::holds) => {
            (p.extension_pairing_already_paired(), StatusCode::CONFLICT)
        }
        None => match caller.request_connector_pairing(id).await {
            Ok(request) => {
                let Some(script) = req.action() else {
                    return req.redirect(&connection_url(id, None).at(views::ExtensionPairingId));
                };
                let waiting = ConnectorPairing {
                    state: crate::api::PairingState::Code,
                    code_expires_at: Some(request.expires_at),
                    ..ConnectorPairing::default()
                };
                let panel =
                    PairingPanel { id: id.to_owned(), active, paused, pairing: Some(waiting), error: None, hand_off: true };
                return script.patch(html! { <views::ExtensionPairingPanel p={p} clock={clock} panel={&panel} /> });
            }
            Err(error) => match error.status() {
                Some(StatusCode::UNAUTHORIZED) => return sign_in(&req),
                Some(StatusCode::NOT_FOUND) => return Err(corten::Error::new(error).with_status(StatusCode::NOT_FOUND)),
                // The extension paired, or the pairing changed, since the read: the panel shows it now.
                Some(StatusCode::CONFLICT) => {
                    pairing = caller
                        .connector_pairing(id)
                        .await
                        .map_err(|read| tracing::warn!("a connection's extension pairing read failed: {read}"))
                        .ok();
                    let paired = pairing.as_ref().is_some_and(ConnectorPairing::holds);
                    let words = if paired { p.extension_pairing_already_paired() } else { p.extension_pairing_failed() };
                    (words, StatusCode::CONFLICT)
                }
                status if status.is_some_and(|s| s.is_client_error()) => {
                    tracing::warn!("asking to pair a connection's extension was refused: {error}");
                    (p.extension_pairing_refused(), StatusCode::UNPROCESSABLE_ENTITY)
                }
                _ => {
                    tracing::warn!("asking to pair a connection's extension failed: {error}");
                    (p.extension_pairing_failed(), StatusCode::BAD_GATEWAY)
                }
            },
        },
    };
    let Some(script) = req.action() else {
        let here = ConnectionPlace::default();
        return render_connection(&req, &viewer, &config, &headers, id, &here, None, Some(words.to_owned()), status).await;
    };
    // A refused or failed request changed nothing, so the panel shows what was last read.
    let panel = PairingPanel { id: id.to_owned(), active, paused, pairing, error: Some(words.to_owned()), hand_off: false };
    script.patch_with_status(status, html! { <views::ExtensionPairingPanel p={p} clock={clock} panel={&panel} /> })
}

/// Unpair the browser that is paired, after the page asked once: the connection at the panel,
/// which then offers to pair. It names the pairing the page was drawn with, so a page drawn before
/// another browser paired ends nothing (409, with the panel as it is now). Asked again for a
/// pairing that has ended, Channels does nothing and the answer is the same. Otherwise a refusal
/// says so: 422 when Channels refused it, 502 when Channels failed.
pub(crate) async fn extension_unpairing(
    req: Req,
    Caller(ChannelsMember(viewer)): Caller<ChannelsMember>,
    State(config): State<Shared>,
    headers: HeaderMap,
    Params(route): Params<url::channels::ChannelExtensionUnpairing<'_>>,
    Form(form): Form<UnpairForm>,
) -> HtmlResult {
    if !viewer.actor.can(CHANNELS_MANAGE) {
        return Err(corten::Error::status(StatusCode::FORBIDDEN));
    }
    let p: Pilot = req.t();
    let id: &str = &route.id;
    let caller = config.platform.caller(&headers, config.proto, None);
    let Err(error) = caller.unpair_connector(id, &form.pairing_id, form.revision).await else {
        return req.redirect(&connection_url(id, None).at(views::ExtensionPairingId));
    };
    let (words, status) = match error.status() {
        Some(StatusCode::UNAUTHORIZED) => return sign_in(&req),
        Some(StatusCode::NOT_FOUND) => return Err(corten::Error::new(error).with_status(StatusCode::NOT_FOUND)),
        Some(StatusCode::CONFLICT) => (p.extension_pairing_unpair_changed(), StatusCode::CONFLICT),
        status => {
            tracing::warn!("unpairing a connection's extension failed: {error}");
            (p.extension_pairing_unpair_failed(), refusal_status(status))
        }
    };
    let here = ConnectionPlace::default();
    render_connection(&req, &viewer, &config, &headers, id, &here, None, Some(words.to_owned()), status).await
}

/// Check pairing: the panel as Channels has it now. The waiting panel's form asks, as does the
/// script once this browser's extension says it paired. With a script, the panel in place (502
/// with the panel saying it could not be loaded when a read failed); without one, or once the
/// connection no longer shows the panel, the connection's page. It reads only, and never asks the
/// extension again.
pub(crate) async fn extension_pairing_state(
    req: Req,
    Caller(ChannelsMember(viewer)): Caller<ChannelsMember>,
    State(config): State<Shared>,
    headers: HeaderMap,
    Params(route): Params<url::channels::ChannelExtensionPairing<'_>>,
) -> HtmlResult {
    let clock = Clock::of(&req);
    if !viewer.actor.can(CHANNELS_MANAGE) {
        return Err(corten::Error::status(StatusCode::FORBIDDEN));
    }
    let id: &str = &route.id;
    let Some(script) = req.action() else {
        return req.redirect(&connection_url(id, None).at(views::ExtensionPairingId));
    };
    let p: Pilot = req.t();
    let caller = config.platform.caller(&headers, config.proto, None);
    let (connection, pairing) = tokio::join!(caller.channel_connection(id), caller.connector_pairing(id));
    match connection.as_ref().err().or(pairing.as_ref().err()).and_then(ApiError::status) {
        Some(StatusCode::UNAUTHORIZED) => return sign_in(&req),
        Some(StatusCode::NOT_FOUND) => return Err(corten::Error::status(StatusCode::NOT_FOUND)),
        _ => {}
    }
    let connection = match connection {
        Ok(connection) if is_sales_connection(&connection) => Some(connection),
        // Disconnected or pending setup since the page was drawn: its page no longer has the panel.
        Ok(_) => return req.redirect(&connection_url(id, None)),
        Err(read) => {
            tracing::warn!("reading a connection for its extension pairing failed: {read}");
            None
        }
    };
    let status_is = |status: &str| connection.as_ref().is_some_and(|connection| connection.status == status);
    let pairing = match (&connection, pairing) {
        (Some(_), Ok(pairing)) => Some(pairing),
        (Some(_), Err(read)) => {
            tracing::warn!("a connection's extension pairing read failed: {read}");
            None
        }
        (None, _) => None,
    };
    let status = if pairing.is_some() { StatusCode::OK } else { StatusCode::BAD_GATEWAY };
    let panel = PairingPanel {
        id: id.to_owned(),
        active: status_is("active"),
        paused: status_is("paused"),
        pairing,
        error: None,
        hand_off: false,
    };
    script.patch_with_status(status, html! { <views::ExtensionPairingPanel p={p} clock={clock} panel={&panel} /> })
}

/// A manual sync write Channels refused: signed out goes to sign in, a forbidden or missing
/// connection is its status, Compose without a newer Staged export says to ingest one, a run without
/// a row to download says there is nothing to send, and the rest is the page saying the action failed (422, or 502 when Channels failed).
async fn manual_refused(
    req: &Req,
    viewer: &Viewer,
    config: &Shared,
    headers: &HeaderMap,
    id: &str,
    error: ApiError,
) -> HtmlResult {
    match error.status() {
        Some(StatusCode::UNAUTHORIZED) => sign_in(req),
        Some(status @ (StatusCode::FORBIDDEN | StatusCode::NOT_FOUND)) => Err(corten::Error::new(error).with_status(status)),
        status => {
            tracing::warn!("a manual sync write was refused: {error}");
            let said = match error.code() {
                Some("staged-basis-stale" | "staged-basis-unavailable") => ManualSaid::StagedBasis,
                Some("nothing-to-send") => ManualSaid::NothingToSend,
                _ => ManualSaid::Failed,
            };
            manual_page(req, viewer, config, headers, id, said, refusal_status(status)).await
        }
    }
}

/// Every manual sync step but the download and the exports (`compose`, `resume-listings`, `retry-clamp`,
/// `release`, `validation-cancelled`, `upload-attempt` and `verify`): the connection again, or the page with
/// what was refused or is still paused.
pub(crate) async fn manual_sync(
    req: Req,
    Caller(ChannelsMember(viewer)): Caller<ChannelsMember>,
    State(config): State<Shared>,
    headers: HeaderMap,
    Params(route): Params<url::channels::ChannelManualSync<'_>>,
    Form(form): Form<ManualSyncForm>,
) -> HtmlResult {
    if !viewer.actor.can(CHANNELS_MANAGE) {
        return Err(corten::Error::status(StatusCode::FORBIDDEN));
    }
    let id: &str = &route.id;
    let caller = config.platform.caller(&headers, config.proto, None);
    let outcome = match (form.intent.as_str(), form.run()) {
        ("compose", _) => match caller.compose_manual_sync(id).await {
            Ok(panel) if panel.nothing_to_send() => {
                return manual_page(&req, &viewer, &config, &headers, id, ManualSaid::NothingToSend, StatusCode::CONFLICT).await;
            }
            answered => answered.map(|_| ()),
        },
        ("resume-listings", _) => match caller.resume_paused_listings(id).await {
            Ok(panel) if panel.listings_paused => {
                return manual_page(&req, &viewer, &config, &headers, id, ManualSaid::StillPaused, StatusCode::CONFLICT).await;
            }
            answered => answered.map(|_| ()),
        },
        (step @ ("retry-clamp" | "release" | "validation-cancelled"), Some(run)) => caller.manual_sync_step(id, run, step).await,
        ("upload-attempt", Some(run)) => caller.record_upload_attempt(id, run, form.file_name.trim()).await,
        ("verify", Some(run)) => {
            let Ok(number_of_products) = form.number_of_products.trim().parse() else {
                return manual_page(&req, &viewer, &config, &headers, id, ManualSaid::Failed, StatusCode::UNPROCESSABLE_ENTITY)
                    .await;
            };
            let summary = ImportSummary {
                file_name: form.file_name.trim(),
                date_imported_text: form.date_imported_text.trim(),
                number_of_products,
            };
            caller.verify_manual_sync(id, run, form.verification_snapshot_id.trim(), &summary).await
        }
        _ => {
            return manual_page(&req, &viewer, &config, &headers, id, ManualSaid::Invalid, StatusCode::UNPROCESSABLE_ENTITY)
                .await;
        }
    };
    match outcome {
        Ok(()) => req.redirect(&connection_url(id, None)),
        Err(error) => manual_refused(&req, &viewer, &config, &headers, id, error).await,
    }
}

/// Ingest a Live or Staged export: the connection with Channels' receipt, or the page with what
/// was refused. A file over the ceiling is not sent (413).
pub(crate) async fn manual_sync_ingest(
    req: Req,
    Caller(ChannelsMember(viewer)): Caller<ChannelsMember>,
    State(config): State<Shared>,
    headers: HeaderMap,
    Params(route): Params<url::channels::ChannelConnection<'_>>,
    upload: corten::Upload<Raw>,
) -> HtmlResult {
    if !viewer.actor.can(CHANNELS_MANAGE) {
        return Err(corten::Error::status(StatusCode::FORBIDDEN));
    }
    let id: &str = &route.id;
    let f = IngestForm::FIELDS;
    let posted = match uploads::read(upload, INGEST_LIMITS).await {
        Ok(posted) => posted,
        Err(corten::UploadError::TooLarge { .. }) => {
            return manual_page(&req, &viewer, &config, &headers, id, ManualSaid::Failed, StatusCode::PAYLOAD_TOO_LARGE).await;
        }
        Err(other) => return Err(other.into()),
    };
    let surface = first(&posted.fields, f.surface.as_str());
    let file = posted.files.into_iter().find(|file| file.field == f.export.as_str() && !file.bytes.is_empty());
    let (Some(file), None) = (file, posted.over) else {
        return manual_page(&req, &viewer, &config, &headers, id, ManualSaid::Failed, StatusCode::UNPROCESSABLE_ENTITY).await;
    };
    let caller = config.platform.caller(&headers, config.proto, None);
    match caller.ingest_export(id, &surface, &file.filename, file.bytes).await {
        Ok(receipt) => {
            // Channels' refusal comes as a receipt too: the page draws it, as a refusal.
            let status = if receipt.outcome.kind == "ingested" { StatusCode::OK } else { StatusCode::UNPROCESSABLE_ENTITY };
            manual_page(&req, &viewer, &config, &headers, id, ManualSaid::Ingested(Box::new(receipt)), status).await
        }
        Err(error) => manual_refused(&req, &viewer, &config, &headers, id, error).await,
    }
}

/// Download the file: Channels claims the composed run and sends its Staged batch, passed on
/// with its type, file name and the run's new revision. A refused download is the connection with
/// what was refused, as the panel's other writes answer.
pub(crate) async fn manual_sync_download(
    req: Req,
    Caller(ChannelsMember(viewer)): Caller<ChannelsMember>,
    State(config): State<Shared>,
    headers: HeaderMap,
    Params(route): Params<url::channels::ChannelManualSyncDownload<'_>>,
    Form(form): Form<ManualSyncForm>,
) -> corten::Result<PageOr<Relay>> {
    if !viewer.actor.can(CHANNELS_MANAGE) {
        return Err(corten::Error::status(StatusCode::FORBIDDEN));
    }
    let id: &str = &route.id;
    let Some(run) = form.run() else {
        let page =
            manual_page(&req, &viewer, &config, &headers, id, ManualSaid::Invalid, StatusCode::UNPROCESSABLE_ENTITY).await?;
        return Ok(page.into());
    };
    let caller = config.platform.caller(&headers, config.proto, None);
    let res = match caller.download_manual_sync(id, run).await {
        Ok(res) => res,
        Err(error) => return Ok(manual_refused(&req, &viewer, &config, &headers, id, error).await?.into()),
    };
    let mut kept = HeaderMap::new();
    for name in ["content-type", "content-disposition", "x-channel-sync-run-revision"] {
        if let Some(value) = res.headers().get(name).and_then(|v| HeaderValue::from_bytes(v.as_bytes()).ok()) {
            kept.insert(HeaderName::from_static(name), value);
        }
    }
    let bytes = res.bytes().await.map_err(|error| corten::Error::new(error).with_status(StatusCode::BAD_GATEWAY))?;
    Ok(Relay::new(StatusCode::OK, kept, Body::from(bytes)).into())
}

/// The publication list: each connection's settings and mappings to review.
pub(crate) async fn publications(
    req: Req,
    Caller(ChannelsMember(viewer)): Caller<ChannelsMember>,
    State(config): State<Shared>,
    headers: HeaderMap,
) -> HtmlResult {
    let t: ChannelsMsg = req.t();
    let caller = config.platform.caller(&headers, config.proto, None);
    let connections: Vec<ChannelPublicationSummary> = match caller.channel_publications().await {
        Ok(connections) => connections,
        Err(error) => return read_failed(&req, Some(&viewer), error, None),
    };
    let p: Pilot = req.t();
    let (r, viewer, connections) = (&req, &viewer, &connections);
    let page = html! {
        <Layout req={r} viewer={Some(viewer)} title={t.publication_meta_title()} head={noindex()}>
            <views::ChannelPublicationsPage t={t} p={p} connections={connections} />
        </Layout>
    };
    req.page(page)
}

/// How long a connection's publication waits for the configuration version a write was made at,
/// reading itself again every two seconds: marketplace's page reads fifteen times, two seconds apart.
const PUBLICATION_WAIT: Duration = Duration::from_secs(30);

fn now_secs() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_secs())
}

/// A connection's publication address: the mappings' cursor and, after a write, the configuration
/// version it was made at and when the page stops waiting for it (Unix seconds).
#[derive(Clone, Debug, Default, Deserialize, Route)]
#[route(query)]
pub struct PublicationPlace {
    pub cursor: Option<String>,
    pub version: Option<u64>,
    pub until: Option<u64>,
}

impl PublicationPlace {
    fn cursor(&self) -> Option<&str> {
        self.cursor.as_deref().map(str::trim).filter(|cursor| !cursor.is_empty())
    }

    /// The same mappings' page, without a version to wait for.
    pub fn here(&self) -> PublicationPlace {
        PublicationPlace { cursor: self.cursor().map(str::to_owned), version: None, until: None }
    }

    /// The mappings' page after `cursor`.
    pub fn next(cursor: &str) -> PublicationPlace {
        PublicationPlace { cursor: Some(cursor.to_owned()), version: None, until: None }
    }

    /// The same page, waiting for `version` from now.
    fn waiting(&self, version: u64) -> PublicationPlace {
        PublicationPlace {
            cursor: self.cursor().map(str::to_owned),
            version: Some(version),
            until: Some(now_secs() + PUBLICATION_WAIT.as_secs()),
        }
    }
}

/// A publication write, in marketplace's names: `start-sync` with the default settings (every
/// category, no limits), `replace-settings` with the settings, or `decide-mapping` with the
/// mapping and its decision; each made at `expectedStreamVersion`.
#[derive(Clone, Debug, Default, Fields)]
#[serde(rename_all = "camelCase", default)]
pub struct PublicationForm {
    pub intent: String,
    pub expected_stream_version: String,
    pub title_prefix: String,
    pub title_suffix: String,
    pub description_footer: String,
    pub publish_quantity_cap: String,
    pub low_stock_withhold_units: String,
    pub price_increase_percent: String,
    pub category_allowlist: String,
    pub excluded_listing_ids: String,
    pub dimension: String,
    pub source_key: String,
    pub target_key: String,
    pub decision: String,
}

#[derive(Clone, Debug, Default, Fields)]
#[serde(rename_all = "camelCase", default)]
pub struct ShippedMessageForm {
    pub expected_stream_version: String,
    pub shipped_message_enabled: Option<String>,
    pub shipped_message_template: String,
    pub reset: Option<String>,
}

/// A text area's lines, trimmed, without empty ones or repeats, in order
/// (`parseChannelPublicationSettingsForm`'s `lines`).
fn lines(text: &str) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for line in text.lines().map(str::trim).filter(|line| !line.is_empty()) {
        if !out.iter().any(|seen| seen == line) {
            out.push(line.to_owned());
        }
    }
    out
}

/// An optional whole number: empty is none; anything else that is not one is `Err`. Channels
/// decides the range.
fn whole(text: &str) -> Result<Option<i64>, ()> {
    match text.trim() {
        "" => Ok(None),
        text => text.parse().map(Some).map_err(|_| ()),
    }
}

impl PublicationForm {
    /// The settings the form sends, or `Err` when a number is not a whole number.
    pub fn settings(&self) -> Result<PublicationSettings, ()> {
        let categories = lines(&self.category_allowlist);
        Ok(PublicationSettings {
            title_prefix: self.title_prefix.clone(),
            title_suffix: self.title_suffix.clone(),
            description_footer: self.description_footer.clone(),
            category_allowlist: (!categories.is_empty()).then_some(categories),
            excluded_listing_ids: lines(&self.excluded_listing_ids),
            publish_quantity_cap: whole(&self.publish_quantity_cap)?,
            low_stock_withhold_units: whole(&self.low_stock_withhold_units)?,
            price_increase_percent: whole(&self.price_increase_percent)?,
        })
    }
}

/// What the page says above the publication.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub enum PublicationSaid {
    #[default]
    Nothing,
    /// The read is behind the write the address waits for: the forms wait too.
    Pending,
    /// It still is when the wait ended: Refresh.
    Exhausted,
    /// A write was made at a version that is no longer current.
    Conflict,
    /// A write was refused, in these words.
    Refused(String),
}

/// What a connection's publication page shows.
pub struct PublicationScreen {
    pub id: String,
    /// `None`: no connection by this id for the account.
    pub detail: Option<ChannelPublication>,
    pub place: PublicationPlace,
    /// The seller may write (`channels.manage`).
    pub manage: bool,
    pub said: PublicationSaid,
    /// The settings form as it was sent, drawn again after a refusal.
    pub sent: Option<PublicationForm>,
    pub shipped_sent: Option<ShippedMessageForm>,
}

impl PublicationScreen {
    /// Whether the forms wait: a reader's, or while the read is behind the write.
    pub fn disabled(&self) -> bool {
        !self.manage || self.said == PublicationSaid::Pending
    }
}

fn publication_url<'a>(id: &'a str, place: PublicationPlace) -> url::ChannelPublication<'a> {
    url::ChannelPublication { id, place }
}

#[allow(clippy::too_many_arguments)]
async fn render_publication(
    req: &Req,
    viewer: &Viewer,
    config: &Shared,
    headers: &HeaderMap,
    id: &str,
    place: PublicationPlace,
    said: PublicationSaid,
    sent: Option<PublicationForm>,
    shipped_sent: Option<ShippedMessageForm>,
    status: StatusCode,
) -> HtmlResult {
    let t: ChannelsMsg = req.t();
    let caller = config.platform.caller(headers, config.proto, None);
    let (detail, status) = match caller.channel_publication(id, place.cursor()).await {
        Ok(detail) => (Some(detail), status),
        Err(error) if error.status() == Some(StatusCode::UNAUTHORIZED) => return sign_in(req),
        Err(error) if error.status() == Some(StatusCode::NOT_FOUND) => (None, StatusCode::NOT_FOUND),
        Err(error) => return read_failed(req, Some(viewer), error, None),
    };
    let behind = matches!((&detail, place.version), (Some(d), Some(v)) if d.configuration_stream_version < v);
    let said = match said {
        PublicationSaid::Nothing if behind && place.until.is_some_and(|until| now_secs() < until) => PublicationSaid::Pending,
        PublicationSaid::Nothing if behind => PublicationSaid::Exhausted,
        said => said,
    };
    let pending = said == PublicationSaid::Pending;
    let screen = PublicationScreen {
        id: id.to_owned(),
        detail,
        place,
        manage: viewer.actor.can(CHANNELS_MANAGE),
        said,
        sent,
        shipped_sent,
    };
    let head = html! {
        <meta name="robots" content="noindex">
        {pending.then_some(ReadAgain { after: Duration::from_secs(2) })}
    };
    let page = html! {
        <Layout req={req} viewer={Some(viewer)} title={t.publication_connection_meta_title()} head={head}>
            <views::ChannelPublicationPage t={t} p={req.t()} screen={&screen} />
        </Layout>
    };
    if status == StatusCode::OK { req.page(page) } else { req.page_with_status(status, page) }
}

/// A connection's publication, its mappings from the address's cursor; after a write, read again
/// until it shows the configuration version the write was made at.
pub(crate) async fn publication(
    req: Req,
    Caller(ChannelsMember(viewer)): Caller<ChannelsMember>,
    State(config): State<Shared>,
    headers: HeaderMap,
    Params(route): Params<url::channels::ChannelPublication<'_>>,
) -> HtmlResult {
    render_publication(
        &req,
        &viewer,
        &config,
        &headers,
        &route.id,
        route.place,
        PublicationSaid::Nothing,
        None,
        None,
        StatusCode::OK,
    )
    .await
}

/// Start syncing, save publication settings or decide a mapping, at the version the page was drawn
/// with: the page waiting for the version the write made; or the page with what was refused (422), with the
/// settings as sent; a version that is no longer current is a 409 that says to reload.
pub(crate) async fn publication_write(
    req: Req,
    Caller(ChannelsMember(viewer)): Caller<ChannelsMember>,
    State(config): State<Shared>,
    headers: HeaderMap,
    Params(route): Params<url::channels::ChannelPublication<'_>>,
    Form(form): Form<PublicationForm>,
) -> HtmlResult {
    if !viewer.actor.can(CHANNELS_MANAGE) {
        return Err(corten::Error::status(StatusCode::FORBIDDEN));
    }
    let t: ChannelsMsg = req.t();
    let id: &str = &route.id;
    let place = route.place.here();
    let sent = (form.intent == "replace-settings").then(|| form.clone());
    let refused = |said: PublicationSaid, status: StatusCode| {
        render_publication(&req, &viewer, &config, &headers, id, place.clone(), said, sent.clone(), None, status)
    };
    let Ok(expected) = form.expected_stream_version.trim().parse::<u64>() else {
        return refused(PublicationSaid::Refused(t.publication_action_failed().to_owned()), StatusCode::UNPROCESSABLE_ENTITY)
            .await;
    };
    let caller = config.platform.caller(&headers, config.proto, None);
    let answer = match form.intent.as_str() {
        "start-sync" => caller.replace_publication_settings(id, &PublicationSettings::default(), expected).await,
        "replace-settings" => match form.settings() {
            Ok(settings) => caller.replace_publication_settings(id, &settings, expected).await,
            Err(()) => {
                let p: Pilot = req.t();
                let words = p.channels_whole_number().to_owned();
                return refused(PublicationSaid::Refused(words), StatusCode::UNPROCESSABLE_ENTITY).await;
            }
        },
        "decide-mapping" => {
            let target = form.target_key.trim();
            let decision = MappingDecision {
                dimension: form.dimension.trim(),
                source_key: &form.source_key,
                decision: form.decision.trim(),
                target_key: (!target.is_empty()).then_some(target),
            };
            caller.decide_channel_mapping(id, &decision, expected).await
        }
        _ => {
            let words = t.publication_action_unknown().to_owned();
            return refused(PublicationSaid::Refused(words), StatusCode::UNPROCESSABLE_ENTITY).await;
        }
    };
    match answer {
        Ok(answer) => match (answer.kind.as_str(), answer.stream_version) {
            ("applied" | "unchanged", Some(version)) => req.redirect(&publication_url(id, place.waiting(version))),
            ("applied" | "unchanged", None) => req.redirect(&publication_url(id, place)),
            // Channels' code is its words for a refusal, as marketplace's page shows it.
            _ => {
                let words = answer.code.unwrap_or_else(|| t.publication_action_failed().to_owned());
                refused(PublicationSaid::Refused(words), StatusCode::UNPROCESSABLE_ENTITY).await
            }
        },
        Err(error) => match error.status() {
            Some(StatusCode::UNAUTHORIZED) => sign_in(&req),
            Some(StatusCode::FORBIDDEN) => Err(crate::app::api_refused(error)),
            Some(StatusCode::CONFLICT) => refused(PublicationSaid::Conflict, StatusCode::CONFLICT).await,
            status => {
                tracing::warn!("a channel publication write was refused: {error}");
                let words = error.refusal().unwrap_or(t.publication_action_failed()).to_owned();
                refused(PublicationSaid::Refused(words), refusal_status(status)).await
            }
        },
    }
}

pub(crate) async fn shipped_message_write(
    req: Req,
    Caller(ChannelsMember(viewer)): Caller<ChannelsMember>,
    State(config): State<Shared>,
    headers: HeaderMap,
    Params(route): Params<url::channels::ChannelShippedMessage<'_>>,
    Form(form): Form<ShippedMessageForm>,
) -> HtmlResult {
    if !viewer.actor.can(CHANNELS_MANAGE) {
        return Err(corten::Error::status(StatusCode::FORBIDDEN));
    }
    let expected = form
        .expected_stream_version
        .trim()
        .parse::<u64>()
        .map_err(|_| corten::Error::status(StatusCode::UNPROCESSABLE_ENTITY))?;
    let sent = form.clone();
    let reset = form.reset.as_deref() == Some("default");
    let settings = crate::api::ShippedMessageSettings {
        enabled: reset || form.shipped_message_enabled.is_some(),
        template: if reset {
            crate::api::default_shipped_message_template().to_owned()
        } else {
            form.shipped_message_template.trim().to_owned()
        },
        is_default: false,
    };
    let caller = config.platform.caller(&headers, config.proto, None);
    match caller.replace_shipped_message_settings(&route.id, &settings, expected).await {
        Ok(answer) if matches!(answer.kind.as_str(), "applied" | "unchanged") => req.redirect(&publication_url(
            &route.id,
            PublicationPlace::default().waiting(answer.stream_version.unwrap_or(expected)),
        )),
        Ok(_) => Err(corten::Error::status(StatusCode::UNPROCESSABLE_ENTITY)),
        Err(error) => {
            let words = error.refusal().unwrap_or("Message could not be updated.").to_owned();
            render_publication(
                &req,
                &viewer,
                &config,
                &headers,
                &route.id,
                PublicationPlace::default(),
                PublicationSaid::Refused(words),
                None,
                Some(sent),
                StatusCode::UNPROCESSABLE_ENTITY,
            )
            .await
        }
    }
}
