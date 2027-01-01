//! Connect eBay (Channels' `channels-ebay-connection` route, `/account/channels/ebay`), and
//! eBay's return from consent (`channels-ebay-callback` and `channels-ebay-declined`,
//! `/channels/ebay/callback` and `/channels/ebay/declined`), through Channels' eBay calls
//! (`/api/channels/ebay`).
//!
//! | Route | Answers |
//! |---|---|
//! | `GET /account/channels/ebay?connectionId&publication&outcome` | the journey: consent, or a connection's state, or what consent came back with |
//! | `POST /account/channels/ebay` | `intent=authorize` sends the seller to eBay's consent; `intent=disconnect` disconnects the connection and draws it |
//! | `POST /account/channels/ebay` with `intent=select-setup` | saves the seller's policies and location pairs, which activates the connection, then draws it |
//! | `POST /account/channels/ebay` with `intent=add-pair` | draws the setup form again with what was chosen and one more location pair |
//! | `POST /account/channels/ebay/{id}/orders` | the seller's answer for one of the connection's orders to check |
//! | `GET /channels/ebay/callback?state&code`, `GET /channels/ebay/declined?state` | the connection eBay committed, or the journey saying consent was declined or failed |
//!
//! The page's state is marketplace's (`EbayJourneyState`): consent for a new connection; for an
//! address naming a connection, its status (`connected` while active, `reauthorize` while
//! paused, `pending-setup`, `disconnected`), a status the page does not know being Channels'
//! fault (503); and `declined` or `failed` from consent's outcome or a refused write. Consent says
//! what the scopes Channels asks eBay for allow, with the scopes themselves folded, and offers
//! Continue (Renew for a live connection, folded while the connection needs nothing) only where
//! eBay is configured. It asks for publication unless the address says otherwise: renewing access
//! replaces what a connection may do, so asking for less would take listing away. Marketplace shows
//! `awaiting-callback` while its form submits; here the form's own pending state stands for it.
//!
//! Channels decides whether a deployment connects real eBay accounts or eBay's test ones (its
//! Sandbox), and the page says so for a test account. Authorize sends the seller only to eBay's two
//! authorization addresses (`/oauth2/authorize` at `CONSENT_ORIGINS`), which the area's
//! `form-action` allows, and anything else Channels answers is `failed`. Every answer is `no-store` and the area sends no
//! referrer, so eBay's one-time code and state stay out of caches and other sites' logs; a
//! return's sign-in goes back to the journey, not to the return's address. Reading needs
//! `channels.manage`, as marketplace's loader does (`ChannelsManager`, `EbayReturn`).
//!
//! Seller setup (marketplace's `EbaySellerSetup`): a connection pending setup or connected, where
//! eBay is configured, shows the setup Channels holds and eBay's lists, read with the
//! connection's credential, beside the seller's active storage locations, both read at once. The
//! seller picks a fulfillment, payment and return policy and pairs storage locations with eBay
//! inventory locations, starting from whatever there is only one of; Save posts the selection with
//! the setup generation it replaces, and Channels activates the connection. An active connection
//! shows its selection, and folds the form. A list eBay answered in part, an empty list, a failed read
//! and a refused save each have their own words. A storage location with no eBay location chosen asks
//! Channels to create one from it, where the seller's access allows that: a seller with one storage
//! location and nothing on eBay has nothing to choose, and one whose access does not allow it is asked
//! to renew it. Marketplace adds a pair in the browser; here Add
//! location pair is a submit button that draws the form again with one more pair, so it works
//! without JavaScript, and a refused save draws the form with what the seller chose.
//!
//! eBay sales: a seller with `orders.view` sees, first on the page, what Channels cannot do alone:
//! access to renew before it can read orders, and orders to check with their answers (which need
//! `orders.manage`). With listings managed here and nothing to do it is one line saying how far the
//! orders were read, and otherwise nothing. An answer's button works without a script; with one,
//! what Channels answered replaces the panel.
use corten::{
    http::{HeaderMap, StatusCode, Uri},
    prelude::*,
};
use serde::Deserialize;

use crate::{
    api::{
        ApiError, ChannelCalls as _, EbayCalls as _, EbayConnection, EbayLocationPair, EbayOrderAnswer, EbaySales, EbaySetup,
        EbaySetupCommand, EbaySetupList, EbaySetupPair, EbaySetupPolicy, SetupLocation,
    },
    app::{ORDERS_MANAGE, Shared, read_failed, sign_in, url},
    auth::{ChannelsManager, EbayReturn, Viewer},
    channels::refusal_status,
    clock::Clock,
    text::ChannelsMsg,
    views::{self, Layout},
};

/// The journey's address, where a return's sign-in comes back to.
pub const PAGE: &str = "/account/channels/ebay";

/// The only origins Authorize sends the seller to: eBay's consent, for real accounts and for the
/// test accounts of its Sandbox.
pub const CONSENT_ORIGINS: [&str; 2] = ["https://auth.ebay.com", "https://auth.sandbox.ebay.com"];
/// Where eBay's consent may send the seller on its way (its sign-in, `auth2.sandbox.ebay.com`):
/// Chromium and WebKit check every redirect a form's submission follows against `form-action`, so
/// the journey's page allows eBay's hosts (Authorize's among them), not only the ones Authorize names.
pub const EBAY_HOSTS: &str = "https://*.ebay.com";
const EBAY_AUTHORIZE: &str = "/oauth2/authorize";

/// The journey's address: the connection it is about, whether consent asks for publication, and
/// what consent came back with (`declined` or `failed`), in marketplace's names.
#[derive(Clone, Debug, Default, Deserialize, Route)]
#[route(query)]
#[serde(rename_all = "camelCase")]
pub struct EbayPlace {
    pub connection_id: Option<String>,
    pub publication: Option<String>,
    pub outcome: Option<String>,
}

impl EbayPlace {
    /// The journey for connection `id`.
    pub fn connection(id: &str) -> EbayPlace {
        EbayPlace { connection_id: Some(id.to_owned()), ..EbayPlace::default() }
    }

    /// The journey saying what consent came back with.
    fn outcome(outcome: Outcome) -> EbayPlace {
        EbayPlace { outcome: Some(outcome.word().to_owned()), ..EbayPlace::default() }
    }

    fn connection_id(&self) -> Option<&str> {
        self.connection_id.as_deref().filter(|id| !id.is_empty())
    }

    /// Whether consent asks to list, which it does unless the address says not to.
    fn publication(&self) -> bool {
        self.publication.as_deref() != Some("false")
    }
}

/// What consent came back with.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Outcome {
    Declined,
    Failed,
}

impl Outcome {
    fn word(self) -> &'static str {
        match self {
            Outcome::Declined => "declined",
            Outcome::Failed => "failed",
        }
    }
}

/// The journey's forms, named as marketplace's name them.
#[derive(Clone, Debug, Default, Fields)]
#[serde(rename_all = "camelCase", default)]
pub struct EbayForm {
    pub intent: String,
    pub connection_id: String,
    /// `true` or `false`.
    pub publication: String,
    /// The setup generation the selection replaces (`0` before any).
    pub setup_generation: String,
    pub fulfillment_policy_id: String,
    pub payment_policy_id: String,
    pub return_policy_id: String,
    /// Each pair's storage location, in the pairs' order.
    pub storage_location_id: Vec<String>,
    /// Each pair's eBay inventory location, in the pairs' order.
    pub merchant_location_key: Vec<String>,
}

/// The most pairs a selection holds (`parseSetupCommand`).
pub const MAX_PAIRS: usize = 200;

/// The policy types, in the form's order, with their item's id field.
pub const POLICY_TYPES: [(&str, &str); 3] =
    [("fulfillment", "fulfillmentPolicyId"), ("payment", "paymentPolicyId"), ("return", "returnPolicyId")];

/// What the setup form shows chosen: from the setup Channels holds, or from what was posted.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct SetupDraft {
    /// The fulfillment, payment and return policy ids, in `POLICY_TYPES`' order.
    pub policies: [String; 3],
    /// At least one pair, blank when none is chosen.
    pub pairs: Vec<EbayLocationPair>,
}

impl SetupDraft {
    /// The setup Channels holds, or, before any, whatever there is only one of to choose.
    fn of(setup: &EbaySetup, locations: &[SetupLocation]) -> SetupDraft {
        let mut draft = SetupDraft::default();
        if let Some(selection) = &setup.selection {
            for (slot, (kind, _)) in draft.policies.iter_mut().zip(POLICY_TYPES) {
                if let Some(choice) = selection.policies.iter().find(|p| p.policy_type == kind) {
                    slot.clone_from(&choice.policy_id);
                }
            }
            draft.pairs = selection.location_pairs.clone();
        } else {
            let word = |item: &serde_json::Value, key: &str| {
                item.get(key).and_then(serde_json::Value::as_str).unwrap_or_default().to_owned()
            };
            let only = |list: &EbaySetupList, key: &str| match list.items.as_slice() {
                [item] => word(item, key),
                _ => String::new(),
            };
            // A location eBay has disabled can be chosen, never suggested.
            let enabled: Vec<&serde_json::Value> =
                setup.lists.locations.items.iter().filter(|item| item["merchantLocationStatus"] == "ENABLED").collect();
            // Of several eBay locations, the only one at the storage location's postal code.
            let same_place = |location: &SetupLocation| {
                let from = &location.ship_from_address;
                let mut found = enabled.iter().filter(|item| {
                    let at = &item["location"]["address"];
                    !from.postal_code.is_empty() && at["postalCode"] == from.postal_code && at["country"] == from.country
                });
                match (found.next(), found.next()) {
                    (Some(item), None) => word(item, "merchantLocationKey"),
                    _ => String::new(),
                }
            };
            let storage = match locations {
                [location] => Some(location),
                _ => None,
            };
            for ((slot, list), (_, key)) in draft.policies.iter_mut().zip(setup.lists.policies()).zip(POLICY_TYPES) {
                *slot = only(list, key);
            }
            let on_ebay = match enabled.as_slice() {
                [item] => Some(word(item, "merchantLocationKey")),
                _ => storage.map(same_place),
            };
            draft.pairs = vec![EbayLocationPair {
                storage_location_id: storage.map(|location| location.storage_location_id.clone()).unwrap_or_default(),
                merchant_location_key: on_ebay.unwrap_or_default(),
            }];
        }
        draft.at_least_one()
    }

    /// What `form` posted, every pair as drawn.
    fn posted(form: &EbayForm) -> SetupDraft {
        let count = form.storage_location_id.len().max(form.merchant_location_key.len()).min(MAX_PAIRS);
        let at = |list: &[String], i: usize| list.get(i).cloned().unwrap_or_default();
        SetupDraft {
            policies: [form.fulfillment_policy_id.clone(), form.payment_policy_id.clone(), form.return_policy_id.clone()],
            pairs: (0..count)
                .map(|i| EbayLocationPair {
                    storage_location_id: at(&form.storage_location_id, i),
                    merchant_location_key: at(&form.merchant_location_key, i),
                })
                .collect(),
        }
        .at_least_one()
    }

    fn at_least_one(mut self) -> SetupDraft {
        if self.pairs.is_empty() {
            self.pairs.push(EbayLocationPair::default());
        }
        self
    }

    /// The selection to save, replacing generation `generation`: the pairs with neither side
    /// chosen are left out, as marketplace leaves them out, and a storage location alone asks for
    /// a new eBay location.
    fn command(&self, generation: u64) -> EbaySetupCommand {
        EbaySetupCommand {
            expected_setup_generation: generation,
            policies: POLICY_TYPES
                .iter()
                .zip(&self.policies)
                .map(|((kind, _), id)| EbaySetupPolicy { policy_type: kind, policy_id: id.clone() })
                .collect(),
            location_pairs: self
                .pairs
                .iter()
                .filter(|p| !(p.storage_location_id.is_empty() && p.merchant_location_key.is_empty()))
                .map(|p| EbaySetupPair {
                    storage_location_id: p.storage_location_id.clone(),
                    merchant_location_key: Some(p.merchant_location_key.clone()).filter(|key| !key.is_empty()),
                })
                .collect(),
        }
    }
}

/// Why a save was refused, where the seller can do something in particular about it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SetupRefusal {
    Failed,
    /// Access does not allow creating an eBay location.
    LocationPermission,
    /// eBay cannot use the storage location's address.
    LocationAddress,
    /// eBay does not show the created location yet.
    LocationUnconfirmed,
}

impl SetupRefusal {
    fn of(error: &ApiError) -> SetupRefusal {
        match error.code() {
            Some("location-permission") => SetupRefusal::LocationPermission,
            Some("location-address") => SetupRefusal::LocationAddress,
            Some("location-unconfirmed") => SetupRefusal::LocationUnconfirmed,
            _ => SetupRefusal::Failed,
        }
    }
}

/// A connection's seller setup as the journey shows it.
pub enum SetupState {
    /// The setup or the storage locations could not be read.
    Error,
    Loaded {
        setup: Box<EbaySetup>,
        locations: Vec<SetupLocation>,
        /// The connection is active, so the selection replaces the current one.
        active: bool,
        draft: SetupDraft,
    },
}

/// The seller setup part of the journey.
pub struct SetupScreen {
    pub state: SetupState,
    /// A save was refused.
    pub refused: Option<SetupRefusal>,
    /// The seller is changing the selection: a save was refused, or a pair was added.
    pub editing: bool,
}

impl SetupScreen {
    /// eBay answered one of its lists in part.
    pub fn blocked(&self) -> bool {
        match &self.state {
            SetupState::Loaded { setup, .. } => {
                let l = &setup.lists;
                [&l.fulfillment, &l.payment, &l.return_, &l.locations].iter().any(|list| !list.complete())
            }
            SetupState::Error => false,
        }
    }

    /// A policy list, or the storage locations, has nothing to choose.
    pub fn empty(&self) -> bool {
        match &self.state {
            SetupState::Loaded { setup, locations, .. } => {
                setup.lists.policies().iter().any(|list| list.items.is_empty()) || locations.is_empty()
            }
            SetupState::Error => false,
        }
    }

    /// The account has no eBay location, and its access does not allow creating one.
    pub fn needs_access(&self) -> bool {
        match &self.state {
            SetupState::Loaded { setup, .. } => setup.lists.locations.items.is_empty() && !setup.can_create_locations,
            SetupState::Error => false,
        }
    }
}

/// What the setup part is drawn with: what a post chose, and whether its save was refused.
#[derive(Default)]
struct SetupInput {
    posted: Option<SetupDraft>,
    refused: Option<SetupRefusal>,
}

/// How a request draws the journey: whether a journey write failed, the setup part's input,
/// whether an order's answer failed, and the status.
struct Drawn {
    failed: bool,
    setup: SetupInput,
    sales_failed: bool,
    status: StatusCode,
}

impl Drawn {
    /// The journey as it stands.
    fn page() -> Self {
        Drawn { failed: false, setup: SetupInput::default(), sales_failed: false, status: StatusCode::OK }
    }

    /// The journey saying a write failed, at `status`.
    fn failed(status: StatusCode) -> Self {
        Drawn { failed: true, setup: SetupInput::default(), sales_failed: false, status }
    }

    /// The setup part with what a post chose, at `status`.
    fn setup(setup: SetupInput, status: StatusCode) -> Self {
        Drawn { failed: false, setup, sales_failed: false, status }
    }

    /// The journey saying an order's answer failed, at `status`.
    fn sales_failed(status: StatusCode) -> Self {
        Drawn { failed: false, setup: SetupInput::default(), sales_failed: true, status }
    }
}

/// The eBay sales panel for a live connection.
pub struct EbaySalesScreen {
    pub id: String,
    pub sales: EbaySales,
    /// The seller may answer the orders to check.
    pub manage: bool,
    /// eBay is configured here, so access can be renewed.
    pub renewable: bool,
    /// The last answer could not be saved.
    pub failed: bool,
}

impl EbaySalesScreen {
    /// The panel for connection `id`, unless it is over or the seller may not see orders.
    fn of(viewer: &Viewer, id: &str, connection: &EbayConnection, failed: bool) -> Option<EbaySalesScreen> {
        Some(EbaySalesScreen {
            id: id.to_owned(),
            sales: connection.sales.clone().filter(|_| connection.status != "disconnected")?,
            manage: viewer.actor.can(ORDERS_MANAGE),
            renewable: connection.authorization_available,
            failed,
        })
    }

    /// eBay lets Chase Sets read no orders until the seller renews access.
    pub fn needs_access(&self) -> bool {
        !self.sales.access || self.sales.problem.as_deref() == Some("access-denied")
    }

    /// How far orders were read matters: listings sell stock, or reads the seller relies on fail.
    pub fn reads(&self) -> bool {
        self.sales.listings > 0 || self.sales.problem.is_some()
    }

    /// Something to say; else the panel is empty.
    pub fn shown(&self) -> bool {
        self.failed || self.needs_access() || self.reads() || self.sales.to_check.count > 0
    }
}

/// The answer to an order to check, as its buttons post it.
#[derive(Clone, Debug, Default, Fields)]
#[serde(rename_all = "camelCase", default)]
pub struct EbayOrderForm {
    pub order_id: String,
    pub line_item_id: String,
    /// `handled` or `record`.
    pub outcome: String,
}

/// Where the journey is (`EbayJourneyState`, but `awaiting-callback`).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum EbayState {
    Consent,
    Declined,
    Failed,
    PendingSetup,
    Connected,
    Reauthorize,
    Disconnected,
}

impl EbayState {
    /// A connection's status as the journey's state; `None` for a status it does not know.
    fn of(status: &str) -> Option<EbayState> {
        Some(match status {
            "active" => EbayState::Connected,
            "paused" => EbayState::Reauthorize,
            "pending-setup" => EbayState::PendingSetup,
            "disconnected" => EbayState::Disconnected,
            _ => return None,
        })
    }
}

/// What the journey shows.
pub struct EbayScreen {
    pub state: EbayState,
    /// The account is one of eBay's test accounts, or would be.
    pub test_account: bool,
    /// The scopes consent asks eBay for; none where eBay is not configured.
    pub scopes: Vec<String>,
    pub connection_id: Option<String>,
    pub publication: bool,
    /// eBay is configured here, so consent can be given (again).
    pub authorization_available: bool,
    /// Channels stopped renewing the connection's access.
    pub renewal_needed: bool,
    /// Seller setup, for a connection pending setup or connected where eBay is configured.
    pub setup: Option<SetupScreen>,
    /// What the connection's eBay orders show, for a seller who may see orders.
    pub sales: Option<EbaySalesScreen>,
    /// Background listing-check progress for a connected seller.
    pub matches: Option<crate::ebay_matches::Matches>,
    /// How many cards that left eBay wait for the seller's word (`ebay_gone`).
    pub gone: u64,
}

impl EbayScreen {
    /// A connection that can still be authorized again or disconnected.
    pub fn live(&self) -> Option<&str> {
        self.connection_id.as_deref().filter(|_| self.state != EbayState::Disconnected)
    }

    /// The live connection whose access only the seller can renew, unless its sales already ask.
    pub fn to_renew(&self) -> Option<&str> {
        let asked = self.sales.as_ref().is_some_and(EbaySalesScreen::needs_access);
        self.live().filter(|_| self.renewal_needed && self.authorization_available && !asked)
    }
}

/// The journey at `place`, as `drawn` says.
async fn render(req: &Req, viewer: &Viewer, config: &Shared, headers: &HeaderMap, place: &EbayPlace, drawn: Drawn) -> HtmlResult {
    let clock = Clock::of(req);
    let t: ChannelsMsg = req.t();
    let caller = config.platform.caller(headers, config.proto, None);
    let read_error = |error: ApiError| match error.status() {
        Some(StatusCode::UNAUTHORIZED) => sign_in(req),
        _ => read_failed(req, Some(viewer), error, None),
    };
    let mut state = match place.outcome.as_deref() {
        Some("declined") => EbayState::Declined,
        Some("failed") => EbayState::Failed,
        _ => EbayState::Consent,
    };
    let mut authorization_available = true;
    let mut renewal_needed = false;
    let mut environment = None;
    let mut sales = None;
    if let Some(id) = place.connection_id() {
        let connection = match caller.ebay_connection(id).await {
            Ok(Some(connection)) => connection,
            Ok(None) => return Err(corten::Error::status(StatusCode::NOT_FOUND)),
            Err(error) => return read_error(error),
        };
        authorization_available = connection.authorization_available;
        renewal_needed = connection.renewal_needed;
        sales = EbaySalesScreen::of(viewer, id, &connection, drawn.sales_failed);
        environment = connection.environment;
        state = match EbayState::of(&connection.status) {
            Some(state) => state,
            None => {
                tracing::warn!("an eBay connection's status is not one the journey knows: {}", connection.status);
                return Err(corten::Error::status(StatusCode::SERVICE_UNAVAILABLE));
            }
        };
    }
    let setup = match place.connection_id() {
        Some(id) if authorization_available && matches!(state, EbayState::PendingSetup | EbayState::Connected) => {
            let (setup, locations) = tokio::join!(caller.ebay_setup(id), caller.setup_locations());
            let state = match (setup, locations) {
                (Ok(setup), Ok(locations)) => SetupState::Loaded {
                    draft: drawn.setup.posted.clone().unwrap_or_else(|| SetupDraft::of(&setup, &locations)),
                    setup: Box::new(setup),
                    locations,
                    active: state == EbayState::Connected,
                },
                (Err(error), _) | (_, Err(error)) => {
                    tracing::warn!("an eBay connection's seller setup could not be read: {error}");
                    SetupState::Error
                }
            };
            Some(SetupScreen { state, refused: drawn.setup.refused, editing: drawn.setup.posted.is_some() })
        }
        _ => None,
    };
    let scopes = if authorization_available {
        match caller.ebay_consent(place.publication()).await {
            Ok(consent) => {
                environment = environment.or(consent.environment);
                consent.scopes
            }
            Err(error) => return read_error(error),
        }
    } else {
        Vec::new()
    };
    if drawn.failed {
        state = EbayState::Failed;
    }
    let matches = match place.connection_id() {
        Some(id) if authorization_available && state == EbayState::Connected => {
            caller.read(&crate::ebay_matches::api_path(id), "channels").await.ok()
        }
        _ => None,
    };
    let screen = EbayScreen {
        state,
        // A Channels that does not say predates real accounts, so what it connects is a test one.
        test_account: environment.as_deref() != Some("production"),
        scopes,
        connection_id: place.connection_id().map(str::to_owned),
        publication: place.publication(),
        authorization_available,
        renewal_needed,
        setup,
        sales,
        matches,
        gone: crate::ebay_gone::waiting(config, headers).await,
    };
    let page = html! {
        <Layout req={req} viewer={Some(viewer)} title={t.ebay_title()} head={html! { <meta name="robots" content="noindex"> }}>
            <views::EbayPage t={t} p={req.t()} clock={clock} screen={&screen} place={place} />
        </Layout>
    };
    if drawn.status == StatusCode::OK { req.page(page) } else { req.page_with_status(drawn.status, page) }
}

/// The journey at the address.
pub(crate) async fn page(
    req: Req,
    Caller(ChannelsManager(viewer)): Caller<ChannelsManager>,
    State(config): State<Shared>,
    headers: HeaderMap,
    Params(route): Params<url::EbayConnect>,
) -> HtmlResult {
    render(&req, &viewer, &config, &headers, &route.place, Drawn::page()).await
}

/// Authorize and Disconnect: eBay's consent, or the connection after Disconnect, or the journey
/// saying it failed.
pub(crate) async fn write(
    req: Req,
    Caller(ChannelsManager(viewer)): Caller<ChannelsManager>,
    State(config): State<Shared>,
    headers: HeaderMap,
    Params(route): Params<url::EbayConnect>,
    Form(form): Form<EbayForm>,
) -> HtmlResult {
    let caller = config.platform.caller(&headers, config.proto, None);
    let connection = Some(form.connection_id.trim()).filter(|id| !id.is_empty());
    let refused = match (form.intent.as_str(), connection) {
        ("add-pair", Some(_)) => {
            let mut draft = SetupDraft::posted(&form);
            if draft.pairs.len() < MAX_PAIRS {
                draft.pairs.push(EbayLocationPair::default());
            }
            let input = SetupInput { posted: Some(draft), refused: None };
            return render(&req, &viewer, &config, &headers, &route.place, Drawn::setup(input, StatusCode::OK)).await;
        }
        ("select-setup", Some(id)) => {
            let draft = SetupDraft::posted(&form);
            let Ok(generation) = form.setup_generation.trim().parse::<u64>() else {
                let input = SetupInput { posted: Some(draft), refused: Some(SetupRefusal::Failed) };
                let drawn = Drawn::setup(input, StatusCode::UNPROCESSABLE_ENTITY);
                return render(&req, &viewer, &config, &headers, &route.place, drawn).await;
            };
            let error = match caller.select_ebay_setup(id, &draft.command(generation)).await {
                Ok(saved) if saved.status == "active" => {
                    return req.redirect(&url::EbayConnect { place: EbayPlace::connection(id) });
                }
                Ok(saved) => {
                    tracing::warn!("an eBay seller setup was saved but the connection is {}", saved.status);
                    None
                }
                Err(error) => Some(error),
            };
            let refused = Some(error.as_ref().map_or(SetupRefusal::Failed, SetupRefusal::of));
            let status = match error {
                Some(error) => match error.status() {
                    Some(StatusCode::UNAUTHORIZED) => return sign_in(&req),
                    Some(StatusCode::FORBIDDEN) => return Err(crate::app::api_refused(error)),
                    status => {
                        tracing::warn!("an eBay seller setup was refused: {error}");
                        if status.is_some_and(|s| s.is_client_error()) {
                            StatusCode::UNPROCESSABLE_ENTITY
                        } else {
                            StatusCode::BAD_GATEWAY
                        }
                    }
                },
                None => StatusCode::BAD_GATEWAY,
            };
            let input = SetupInput { posted: Some(draft), refused };
            return render(&req, &viewer, &config, &headers, &route.place, Drawn::setup(input, status)).await;
        }
        ("disconnect", Some(id)) => match caller.channel_command(id, "disconnect").await {
            Ok(_) => return req.redirect(&url::EbayConnect { place: EbayPlace::connection(id) }),
            Err(error) => error,
        },
        ("authorize", _) if matches!(form.publication.as_str(), "true" | "false") => {
            match caller.start_ebay(connection, form.publication == "true").await {
                Ok(address) => match consent_address(&address) {
                    Some(to) => return req.redirect(&to),
                    None => {
                        tracing::warn!("Channels answered an eBay authorization address that is not eBay's consent");
                        let drawn = Drawn::failed(StatusCode::BAD_GATEWAY);
                        return render(&req, &viewer, &config, &headers, &route.place, drawn).await;
                    }
                },
                Err(error) => error,
            }
        }
        _ => {
            let drawn = Drawn::failed(StatusCode::UNPROCESSABLE_ENTITY);
            return render(&req, &viewer, &config, &headers, &route.place, drawn).await;
        }
    };
    match refused.status() {
        Some(StatusCode::UNAUTHORIZED) => sign_in(&req),
        Some(StatusCode::FORBIDDEN) => Err(crate::app::api_refused(refused)),
        status => {
            tracing::warn!("an eBay connection's write was refused: {refused}");
            let status = if status.is_some_and(|s| s.is_client_error()) {
                StatusCode::UNPROCESSABLE_ENTITY
            } else {
                StatusCode::BAD_GATEWAY
            };
            render(&req, &viewer, &config, &headers, &route.place, Drawn::failed(status)).await
        }
    }
}

/// The seller's answer for one order to check. With a script, the panel as Channels answered it;
/// without one, the journey at the panel. A refusal is the panel as it is now saying so.
pub(crate) async fn answer_order(
    req: Req,
    Caller(ChannelsManager(viewer)): Caller<ChannelsManager>,
    State(config): State<Shared>,
    headers: HeaderMap,
    Params(route): Params<url::ebay::EbayOrders<'_>>,
    Form(form): Form<EbayOrderForm>,
) -> HtmlResult {
    let clock = Clock::of(&req);
    if !viewer.actor.can(ORDERS_MANAGE) {
        return Err(corten::Error::status(StatusCode::FORBIDDEN));
    }
    let id: &str = &route.id;
    let place = EbayPlace::connection(id);
    let caller = config.platform.caller(&headers, config.proto, None);
    let answer = EbayOrderAnswer { order_id: &form.order_id, line_item_id: &form.line_item_id, outcome: &form.outcome };
    let (connection, status) = match caller.answer_ebay_order(id, &answer).await {
        Ok(connection) => (Some(connection), StatusCode::OK),
        Err(error) => match error.status() {
            Some(StatusCode::UNAUTHORIZED) => return sign_in(&req),
            Some(StatusCode::FORBIDDEN) => return Err(crate::app::api_refused(error)),
            status => {
                tracing::warn!("an eBay order's answer was refused: {error}");
                (None, refusal_status(status))
            }
        },
    };
    let failed = connection.is_none();
    let Some(script) = req.action() else {
        if failed {
            return render(&req, &viewer, &config, &headers, &place, Drawn::sales_failed(status)).await;
        }
        return req.redirect(&url::EbayConnect { place }.at(views::EbaySalesId));
    };
    let connection = match connection {
        Some(connection) => connection,
        None => match caller.ebay_connection(id).await {
            Ok(Some(connection)) => connection,
            Ok(None) => return Err(corten::Error::status(StatusCode::NOT_FOUND)),
            Err(error) => return read_failed(&req, Some(&viewer), error, None),
        },
    };
    let t: ChannelsMsg = req.t();
    let panel = EbaySalesScreen::of(&viewer, id, &connection, failed);
    script.patch_with_status(status, html! { <views::EbaySalesPanel t={t} p={req.t()} clock={clock} panel={panel.as_ref()} /> })
}

/// `address` when it is eBay's consent, for real or test accounts, else `None`.
pub fn consent_address(address: &str) -> Option<Uri> {
    let uri: Uri = address.parse().ok()?;
    let origin_ok = uri.scheme_str() == Some("https")
        && uri.authority().is_some_and(|a| CONSENT_ORIGINS.contains(&format!("https://{}", a.as_str()).as_str()));
    (origin_ok && uri.path() == EBAY_AUTHORIZE).then_some(uri)
}

/// Every value `name` has in `query`, decoded.
fn values(query: Option<&str>, name: &str) -> Vec<String> {
    let decode = |text: &str| {
        let text = text.replace('+', " ");
        percent_encoding::percent_decode_str(&text).decode_utf8_lossy().into_owned()
    };
    query
        .unwrap_or_default()
        .split('&')
        .filter(|part| !part.is_empty())
        .map(|part| part.split_once('=').unwrap_or((part, "")))
        .filter(|(key, _)| decode(key) == name)
        .map(|(_, value)| decode(value))
        .collect()
}

/// The single value `name` has in `query`; `None` when it has none or several.
fn single(query: Option<&str>, name: &str) -> Option<String> {
    let mut found = values(query, name);
    if found.len() == 1 { found.pop() } else { None }
}

/// eBay's return with consent given: the connection Channels committed, else the journey saying
/// it failed. A state or code missing or given twice is not sent on.
pub(crate) async fn callback(
    req: Req,
    Caller(EbayReturn(_)): Caller<EbayReturn>,
    State(config): State<Shared>,
    headers: HeaderMap,
    uri: Uri,
) -> HtmlResult {
    let caller = config.platform.caller(&headers, config.proto, None);
    let place = match (single(uri.query(), "state").filter(|s| !s.is_empty()), single(uri.query(), "code")) {
        (Some(state), Some(code)) => match caller.ebay_callback(&state, &code).await {
            Ok(Some(id)) => EbayPlace::connection(&id),
            Ok(None) => EbayPlace::outcome(Outcome::Failed),
            Err(error) => {
                tracing::warn!("eBay's consent could not be committed: {error}");
                EbayPlace::outcome(Outcome::Failed)
            }
        },
        _ => EbayPlace::outcome(Outcome::Failed),
    };
    req.redirect(&url::EbayConnect { place })
}

/// eBay's return with consent declined: Channels uses the state up, and the journey says so (or
/// that it failed).
pub(crate) async fn declined(
    req: Req,
    Caller(EbayReturn(_)): Caller<EbayReturn>,
    State(config): State<Shared>,
    headers: HeaderMap,
    uri: Uri,
) -> HtmlResult {
    let caller = config.platform.caller(&headers, config.proto, None);
    let outcome = match single(uri.query(), "state").filter(|s| !s.is_empty()) {
        Some(state) => match caller.ebay_declined(&state).await {
            Ok(()) => Outcome::Declined,
            Err(error) => {
                tracing::warn!("eBay's declined consent could not be recorded: {error}");
                Outcome::Failed
            }
        },
        None => Outcome::Failed,
    };
    req.redirect(&url::EbayConnect { place: EbayPlace::outcome(outcome) })
}
