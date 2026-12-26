//! The item page's Add to List (marketplace's `AddToSavedListControl`, its item action's
//! `prepare-saved-list` and `commit-saved-list` in
//! bounded-contexts/discovery/support/request-support/saved-list-addition.ts): the product chosen,
//! added to one of the account's recent Saved Lists or to a new one, with a tracked quantity.
//!
//! | Who | Add to List | Then |
//! |---|---|---|
//! | An account with `accounts.view` | opens the dialog the page drew with its recent lists | the addition, and the page again saying so |
//! | An account without it (a guest checkout's session) | opens the dialog, which says it cannot | |
//! | A guest | posts the product | an intent, its owner in a cookie, then registration, and back to finish it |
//!
//! Marketplace's button posts `prepare-saved-list`, which reads the recent lists and draws the
//! ids the addition is made with, then opens its sheet. The pilot reads the recent lists with the
//! page (Discovery's own projection, beside the item read, so the page waits no longer) and draws
//! the ids with the form, so the dialog opens with no request and no script, and the same form
//! sent twice is one addition. The form posts the page's address and the product it showed; the
//! product's options are taken from the page the form was drawn as, not the form, and Collections
//! checks the product against the catalog.
//!
//! A guest comes back from registering, or signing in, to the page they left with the intent in its
//! address (`CLAIM`). The page then opens the dialog for the product kept (`returned`), and Add
//! Product finishes the intent, with the ids Collections gave it.
//!
//! A search result's Add to List posts `prepare` with the item's address (the search's option
//! filters) and the search page it is on (`from`), as marketplace's `prepare-saved-list` does: an
//! account gets the dialog for the product those filters name, which a script patches into the
//! search page and which is otherwise the item page with it open; a guest the intent and
//! registration, back to the search; a product whose options the filters do not name, the item
//! page to choose them (marketplace's `options-required`). Add Product from that dialog goes back
//! to the search page saying where the product went.
use corten::{
    extract::State,
    http::{HeaderMap, StatusCode, Uri, header},
    prelude::*,
    security::cookie,
};
use serde::Serialize;

use crate::{
    api::{
        ApiError, Caller, ClaimDestination, Discovery as _, Item, RecentSavedList, SavedListClaim, SavedLists as _, Selected,
        segment,
    },
    app::{Shared, sign_in_at, url},
    auth::Session,
    buying::BuyNotice,
    items::{self, Address, ItemScreen, PageReads, Raw},
    text::{ItemMsg, Pilot},
    views,
};

/// Marketplace's anonymous saved-list cookie (`COLLECTIONS_ANONYMOUS_SAVED_LIST_COOKIE_NAME`).
pub const ANONYMOUS_SAVED_LIST_COOKIE: &str = "chase_sets_anonymous_saved_lists";
/// How long it lasts (`THIRTY_DAYS_SECONDS`).
const GUEST_SECONDS: i64 = 30 * 24 * 60 * 60;
/// The item page's parameters after Add Product: the write's receipt, the list, the quantity
/// added and whether the product was on the list already (`merged`).
pub const SAVED: &str = "saved";
pub const SAVED_LIST: &str = "saved_list";
pub const SAVED_QUANTITY: &str = "saved_quantity";
pub const SAVED_LINE: &str = "saved_line";
/// The page's parameter when a guest who pressed Add to List comes back with an account: their
/// intent.
pub const CLAIM: &str = "claimSavedListIntent";
/// The permission Saved Lists need (Collections' `requireAccess`, `accounts.view`).
const ACCOUNTS_VIEW: &str = "accounts.view";
/// The destination that is a new list (marketplace's `NEW_LIST_VALUE`).
pub const NEW_LIST: &str = "new";
/// A new list's title, at most (`savedListLimits.maximumTitleLength`, in UTF-16 units as the
/// API counts).
const TITLE_MAX: usize = 120;
/// A tracked quantity, at most (`savedListLimits.maximumTrackedQuantity`).
const QUANTITY_MAX: u32 = 1_000_000;

/// The form's own fields, for their names (the form is read as `Raw`, since it also posts the
/// page's address).
#[derive(Fields)]
#[allow(dead_code)]
pub struct SaveFields {
    product: String,
    list: String,
    title: String,
    quantity: String,
    add_command: String,
    line: String,
    new_list: String,
    new_list_command: String,
    prepare: String,
    from: String,
    claim: String,
}

/// The names as text.
pub mod field {
    use super::SaveFields;
    pub const PRODUCT: &str = SaveFields::FIELDS.product.as_str();
    pub const LIST: &str = SaveFields::FIELDS.list.as_str();
    pub const TITLE: &str = SaveFields::FIELDS.title.as_str();
    pub const QUANTITY: &str = SaveFields::FIELDS.quantity.as_str();
    pub const ADD_COMMAND: &str = SaveFields::FIELDS.add_command.as_str();
    pub const LINE: &str = SaveFields::FIELDS.line.as_str();
    pub const NEW_LIST: &str = SaveFields::FIELDS.new_list.as_str();
    pub const NEW_LIST_COMMAND: &str = SaveFields::FIELDS.new_list_command.as_str();
    /// `1`: a search result's Add to List, which asks for the dialog rather than adding.
    pub const PREPARE: &str = SaveFields::FIELDS.prepare.as_str();
    /// The page Add to List was asked from, when it is not the item page.
    pub const FROM: &str = SaveFields::FIELDS.from.as_str();
    /// The guest's intent this addition finishes, if it is one.
    pub const CLAIM: &str = SaveFields::FIELDS.claim.as_str();
}

/// The ids an addition is made with (`createSavedListAdditionTokens`), drawn with the form: the
/// addition's command and line, and the new list and its create command if it makes one.
#[derive(Clone, Debug)]
pub struct Tokens {
    pub add_command: String,
    pub line: String,
    pub new_list: String,
    pub new_list_command: String,
}

impl Tokens {
    pub fn new() -> Self {
        let id = |prefix: &str| format!("{prefix}_{}", ulid::Ulid::new());
        Tokens { add_command: id("slc"), line: id("sll"), new_list: id("svl"), new_list_command: id("slc") }
    }

    /// The ids a form posted, each with its prefix; `None` when one is missing or is not one.
    fn read(first: impl Fn(&str) -> String) -> Option<Self> {
        let id = |name: &str, prefix: &str| {
            let value = first(name);
            let rest = value.strip_prefix(prefix)?;
            (!rest.is_empty() && rest.bytes().all(|b| b.is_ascii_alphanumeric())).then_some(value)
        };
        Some(Tokens {
            add_command: id(field::ADD_COMMAND, "slc_")?,
            line: id(field::LINE, "sll_")?,
            new_list: id(field::NEW_LIST, "svl_")?,
            new_list_command: id(field::NEW_LIST_COMMAND, "slc_")?,
        })
    }
}

/// What a refused form had chosen and typed, and its ids, so it is drawn again with them (and a
/// second try is the same addition).
#[derive(Clone, Debug)]
pub struct SaveInput {
    pub list: String,
    pub title: String,
    pub quantity: String,
    pub tokens: Tokens,
    /// The page the addition goes back to (`from`), empty for the item page.
    pub from: String,
    /// The guest's intent it finishes (`CLAIM`), empty for none.
    pub claim: String,
}

impl SaveInput {
    /// Nothing chosen yet, with new ids: the dialog as the page would draw it, open.
    pub fn blank() -> Self {
        SaveInput {
            list: String::new(),
            title: String::new(),
            quantity: String::new(),
            tokens: Tokens::new(),
            from: String::new(),
            claim: String::new(),
        }
    }
}

/// What the page's Add to List can do for the viewer.
#[derive(Clone, Debug, Default, Serialize)]
#[serde(tag = "state", rename_all = "kebab-case")]
pub enum SaveState {
    /// Not read: a page that answers another form leaves Add to List out.
    #[default]
    Unread,
    /// No one signed in: the button saves an intent and goes to registration.
    Guest,
    /// An account that cannot manage Saved Lists (no `accounts.view`).
    Forbidden,
    /// The recent lists' read failed.
    Failed,
    /// The account's recent lists, newest change first.
    Ready { lists: Vec<RecentSavedList> },
}

/// What Add Product did, after the redirect: the list, its title when the read has it, the
/// quantity added, whether it was merged into a line already there, and the collection's link.
#[derive(Clone, Debug)]
pub struct Saved {
    pub title: Option<String>,
    pub quantity: String,
    pub merged: bool,
    pub collection: String,
}

/// After Add Product (`list` the list it added to, empty for none): the viewer's Add to List, read
/// without the write's receipt, and again with it (`waited`) only when the list is not there yet,
/// a list the addition made that Discovery's picker has not caught up with. Waiting is up to
/// 2.5 s (the picker's freshness SLO, p95), so an addition to a list the picker has, the usual
/// one, is not kept waiting for counts it does not show; a wait that times out keeps the read
/// without it.
pub async fn state_after(session: Option<&Session>, caller: &Caller<'_>, waited: &Caller<'_>, list: &str) -> SaveState {
    let state = state(session, caller).await;
    let SaveState::Ready { lists } = &state else { return state };
    if list.is_empty() || lists.iter().any(|l| l.list_id == list) {
        return state;
    }
    match waited.recent_saved_lists().await {
        Ok(lists) => SaveState::Ready { lists },
        Err(error) => {
            tracing::warn!("the recent saved lists' read after Add Product failed: {error}");
            state
        }
    }
}

/// The viewer's Add to List: for an account that may, its recent lists, read by `caller`.
pub async fn state(session: Option<&Session>, caller: &Caller<'_>) -> SaveState {
    match session {
        Some(Session::Account(viewer)) if viewer.actor.can(ACCOUNTS_VIEW) => match caller.recent_saved_lists().await {
            Ok(lists) => SaveState::Ready { lists },
            Err(error) => {
                tracing::warn!("the recent saved lists' read failed: {error}");
                SaveState::Failed
            }
        },
        Some(Session::Account(_)) => SaveState::Forbidden,
        Some(Session::Unavailable) => SaveState::Failed,
        None => SaveState::Guest,
    }
}

/// The product a guest picked before they had an account, for the dialog that finishes adding it.
pub struct Kept {
    pub item: String,
    pub product: String,
    pub options: Vec<(String, String)>,
    pub label: String,
    pub save: SaveState,
    pub input: SaveInput,
}

/// What became of a guest's Add to List when they come back with an account.
pub enum Returned {
    /// It waits for a list to be chosen.
    Waiting(Box<Kept>),
    /// It is on a list already: the same address opened again.
    Added,
    /// It is gone (another browser, too old, another account's) or could not be read.
    Lost,
}

/// The guest's intent `raw` names, for the account now signed in. `None` when the address names none,
/// or for a viewer who has no lists to add to. `from` is the page to go back to, empty for the item's.
pub async fn returned(
    session: Option<&Session>,
    caller: &Caller<'_>,
    headers: &HeaderMap,
    raw: &Raw,
    from: &str,
) -> Option<Returned> {
    let intent = raw.get(CLAIM).and_then(|v| v.all().first()).map(|v| v.trim()).filter(|v| !v.is_empty())?;
    if !matches!(session, Some(Session::Account(viewer)) if viewer.actor.can(ACCOUNTS_VIEW)) {
        return None;
    }
    let Some(owner) = kept_owner(headers) else { return Some(Returned::Lost) };
    match caller.saved_list_claim(owner, intent).await {
        Ok(claim) if claim.intent.status == "claimed" => Some(Returned::Added),
        Ok(claim) => Some(Returned::Waiting(Box::new(kept(claim, intent, from)))),
        Err(error) => {
            tracing::warn!("a guest's Saved List addition was not read: {error}");
            Some(Returned::Lost)
        }
    }
}

fn kept(claim: SavedListClaim, intent: &str, from: &str) -> Kept {
    let SavedListClaim { intent: kept, recent_lists, tokens, resume_destination } = claim;
    // A claim that was cut off goes on only to the list, title and quantity it began with.
    let (list, title) = match resume_destination {
        Some(ClaimDestination::Existing { list_id }) => (list_id, String::new()),
        Some(ClaimDestination::New { title }) => (NEW_LIST.to_owned(), title),
        None => Default::default(),
    };
    let mut options: Vec<_> = kept.product.selected_options.into_iter().map(|s| (s.dimension_id, s.option_id)).collect();
    options.sort();
    Kept {
        item: kept.product.catalog_item_id,
        product: kept.product.product_id,
        options,
        label: kept.product_summary.unwrap_or_default(),
        save: SaveState::Ready { lists: recent_lists },
        input: SaveInput {
            list,
            title,
            quantity: kept.claimed_tracked_quantity.map(|q| q.to_string()).unwrap_or_default(),
            tokens: Tokens {
                add_command: tokens.add_command_id,
                line: tokens.line_id,
                new_list: tokens.new_list_id,
                new_list_command: tokens.new_list_command_id,
            },
            from: from.to_owned(),
            claim: intent.to_owned(),
        },
    }
}

/// The page's notice after Add Product, from its address: the list's title from `save`'s lists.
pub fn saved(first: impl Fn(&str) -> Option<String>, save: &SaveState) -> Option<Saved> {
    let receipt = first(SAVED)?;
    let list = first(SAVED_LIST).unwrap_or_default();
    let title = match save {
        SaveState::Ready { lists } => lists.iter().find(|l| l.list_id == list).map(|l| l.title.clone()),
        _ => None,
    };
    Some(Saved {
        title,
        quantity: first(SAVED_QUANTITY).filter(|q| quantity(q).is_some()).unwrap_or_else(|| "1".into()),
        merged: first(SAVED_LINE).as_deref() == Some("merged"),
        collection: collection_href(&list, &receipt),
    })
}

/// The list in the account's collection on marketplace, after the write whose receipt is
/// `receipt` (empty for none).
fn collection_href(list: &str, receipt: &str) -> String {
    let mut path = format!("/account/collection?section=lists&list={}", segment(list));
    if !receipt.is_empty() {
        path.push_str(&format!("&afterWrite={}", segment(receipt)));
    }
    views::marketplace(&path).map(|u| u.to_string()).unwrap_or(path)
}

/// A tracked quantity as the API takes one: a whole number from 1 to a million.
pub fn quantity(text: &str) -> Option<u32> {
    let text = text.trim();
    if text.is_empty() || !text.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    text.parse::<u32>().ok().filter(|q| (1..=QUANTITY_MAX).contains(q))
}

/// A new list's title as the API takes one: trimmed, 1 to 120 UTF-16 units.
fn title(text: &str) -> Option<&str> {
    let title = text.trim();
    let units = title.encode_utf16().count();
    (1..=TITLE_MAX).contains(&units).then_some(title)
}

/// The product as Collections names it (`SavedListProductSelection`): exactly these keys.
#[derive(Clone, Copy, Serialize)]
#[serde(rename_all = "camelCase")]
struct Product<'a> {
    catalog_item_id: &'a str,
    product_id: &'a str,
    selected_options: &'a [Selected],
}

/// Where the product goes (`SavedListDestination`).
#[derive(Serialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
enum Destination<'a> {
    Existing {
        #[serde(rename = "listId")]
        list_id: &'a str,
    },
    New {
        #[serde(rename = "listId")]
        list_id: &'a str,
        #[serde(rename = "createCommandId")]
        create_command_id: &'a str,
        title: &'a str,
    },
}

/// `AddProductToSavedListRequest`.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Addition<'a> {
    destination: &'a Destination<'a>,
    add_command_id: &'a str,
    line_id: &'a str,
    product: Product<'a>,
    tracked_quantity: u32,
    source_surface: &'static str,
}

/// `ClaimAnonymousSavedListIntentRequest`: the product and its ids are the intent's own.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ClaimRequest<'a> {
    destination: &'a Destination<'a>,
    tracked_quantity: u32,
    source_surface: &'static str,
}

/// `CreateAnonymousSavedListIntentRequest`.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct IntentRequest<'a> {
    source_path: &'a str,
    source_surface: &'static str,
    product: Product<'a>,
    product_summary: &'a str,
}

/// The product's label in the dialog and the intent (`productLabel`): the item's title and the
/// product's summary.
pub fn product_label(screen: &ItemScreen) -> String {
    let mut label = screen.item.title.clone();
    if let Some(summary) = screen.product_summary.as_deref().filter(|s| !s.is_empty()) {
        label.push_str(" · ");
        label.push_str(summary);
    }
    label
}

/// Registration, back to the page as the guest saw it with the intent to finish there (`returned`).
fn register_href(source: &str, intent: &str) -> String {
    let join = if source.contains('?') { '&' } else { '?' };
    crate::register::href(&format!("{source}{join}{CLAIM}={}", segment(intent)))
}

/// The guest saved-list owner the browser keeps.
fn kept_owner(headers: &HeaderMap) -> Option<&str> {
    cookie::get(headers, ANONYMOUS_SAVED_LIST_COOKIE).filter(|id| id.starts_with("anon_"))
}

/// The guest saved-list owner a request writes as, by the id the browser keeps or a new one
/// (`ensureAnonymousSavedListOwnerId`: `anon_` and a `cmd_` id).
fn guest_owner(headers: &HeaderMap) -> String {
    kept_owner(headers).map(str::to_owned).unwrap_or_else(|| format!("anon_cmd_{}", ulid::Ulid::new()))
}

/// The page again, its Add to List dialog drawn open with why nothing was saved.
#[expect(
    clippy::too_many_arguments,
    reason = "a page's inputs and who is asking (the handler's `Caller`), which its layout shows"
)]
async fn refused(
    req: &Req,
    session: Option<&Session>,
    caller: &Caller<'_>,
    item: Item,
    address: &Address,
    input: SaveInput,
    message: String,
    status: StatusCode,
) -> HtmlResult {
    let notice = BuyNotice::SaveRefused { message, input };
    let reads = PageReads { save: state(session, caller).await, ..Default::default() };
    items::render(req, session, item, address, Some(&notice), status, reads)
}

/// Add to List's Add Product, and a guest's Add to List.
pub(crate) async fn save(
    req: Req,
    session: Option<corten::Caller<Session>>,
    State(config): State<Shared>,
    headers: HeaderMap,
    Params(route): Params<crate::app::url::items::Item<'_>>,
    Form(raw): Form<Raw>,
) -> HtmlResult {
    let slug = route.slug;
    let session = session.as_deref();
    let t: ItemMsg = req.t();
    let p = Pilot::default();
    let first = |key: &str| raw.get(key).and_then(|v| v.all().first()).map(|v| v.trim().to_owned()).unwrap_or_default();
    let address = Address::read(&raw);
    let caller = config.platform.caller(&headers, config.proto, None);
    let item = match caller.item(&slug).await {
        Ok(Some(item)) => item,
        Ok(None) => return Err(corten::Error::status(StatusCode::NOT_FOUND)),
        Err(error) => return Err(corten::Error::new(error).with_status(StatusCode::BAD_GATEWAY)),
    };
    if matches!(session, Some(Session::Unavailable)) {
        return Err(corten::Error::status(StatusCode::BAD_GATEWAY));
    }
    let viewer = match session {
        Some(Session::Account(viewer)) => Some(viewer),
        _ => None,
    };
    let prepare = first(field::PREPARE) == "1";
    // A search result's Add to List names its product by the options it posts alone
    // (`createDiscoveryProductDescriptor`), never the one the item page falls back to from its only
    // listing: the screen is read as a filtered address. Redirects and the page keep `address`.
    let named = if prepare { Address { filtered: true, ..address.clone() } } else { address.clone() };
    let screen = ItemScreen::of(item.clone(), &named, viewer.map(|v| v.actor.account_id.clone()));
    // A search result's: the page it is on, when this app serves it.
    let from = corten::Local::parse(&first(field::FROM)).filter(|local| req.serves(local));
    let surface = if from.is_some() { "search" } else { "item-detail" };
    let tokens = Tokens::read(first);
    let mut input = SaveInput {
        list: first(field::LIST),
        title: first(field::TITLE),
        quantity: first(field::QUANTITY),
        tokens: tokens.clone().unwrap_or_else(Tokens::new),
        from: from.as_ref().map(ToString::to_string).unwrap_or_default(),
        claim: first(field::CLAIM),
    };
    let unprocessable = StatusCode::UNPROCESSABLE_ENTITY;
    let product_id = match (prepare, screen.product_id.clone()) {
        // Only a product the filters name in full (`createDiscoveryProductDescriptor`), not the one
        // the page would fall back to from its best listing.
        (true, Some(product_id)) if screen.complete => product_id,
        // Options the search's filters do not name: the item page, to choose them.
        (true, _) => {
            let slug = item.slug.as_deref().unwrap_or(&slug);
            return req.redirect(&url::Item { slug, state: address, after: Default::default() });
        }
        (false, shown) => {
            let product_id = first(field::PRODUCT);
            if product_id.is_empty() || shown.as_deref() != Some(product_id.as_str()) {
                let message = t.saved_api_product_invalid().to_owned();
                return refused(&req, session, &caller, item, &address, input, message, unprocessable).await;
            }
            product_id
        }
    };
    let product =
        Product { catalog_item_id: &item.catalog_item_id, product_id: &product_id, selected_options: &screen.product_options };
    let Some(viewer) = viewer else {
        // No one signed in: the intent, then registration, and back to the page it was asked from,
        // which finishes it (`returned`).
        let source = match &from {
            Some(from) => from.to_string(),
            None => url::Item { slug: item.slug.as_deref().unwrap_or(&slug), state: address.clone(), after: Default::default() }
                .href(),
        };
        let label = product_label(&screen);
        let intent = IntentRequest { source_path: &source, source_surface: surface, product, product_summary: &label };
        let owner = guest_owner(&headers);
        let intent = match caller.saved_list_intent(&owner, &intent).await {
            Ok(intent) => intent,
            // From a search result: back to the search saying why, not the item page in its place.
            Err(error) => match (&from, error.refusal()) {
                (Some(from), Some(message)) => return req.redirect_with_notice(from, message.to_owned()),
                _ => return refusal(&req, session, &caller, item, &address, input, error).await,
            },
        };
        let to: Uri = register_href(&source, &intent.intent_id).parse().map_err(corten::Error::new)?;
        let mut res = req.redirect(&to)?;
        let keep = cookie::SetCookie::new(ANONYMOUS_SAVED_LIST_COOKIE, &owner).max_age(GUEST_SECONDS);
        let keep = if config.proto == "https" { keep } else { keep.insecure() };
        res.headers_mut().append(header::SET_COOKIE, keep.header());
        return Ok(res);
    };
    if prepare {
        let save = state(session, &caller).await;
        return opened(&req, session, item, &address, &screen, save, &product_id, input).await;
    }
    if !viewer.actor.can(ACCOUNTS_VIEW) {
        let message = t.saved_api_account_forbidden().to_owned();
        return refused(&req, session, &caller, item, &address, input, message, StatusCode::FORBIDDEN).await;
    }
    // A form without its ids is not one the page drew (or one from before the ids): drawn again
    // with new ones, nothing sent.
    if tokens.is_none() {
        return refused(&req, session, &caller, item, &address, input, p.check_attempt().to_owned(), unprocessable).await;
    }
    let Some(tracked) = quantity(&input.quantity) else {
        let message = p.item_saved_quantity_invalid().to_owned();
        return refused(&req, session, &caller, item, &address, input, message, unprocessable).await;
    };
    let destination = if input.list == NEW_LIST {
        match title(&input.title) {
            Some(title) => {
                Destination::New { list_id: &input.tokens.new_list, create_command_id: &input.tokens.new_list_command, title }
            }
            None => {
                let message = p.item_saved_title_required().to_owned();
                return refused(&req, session, &caller, item, &address, input, message, unprocessable).await;
            }
        }
    } else if input.list.is_empty() {
        let message = p.item_saved_choose_list().to_owned();
        return refused(&req, session, &caller, item, &address, input, message, unprocessable).await;
    } else {
        Destination::Existing { list_id: &input.list }
    };
    let addition = || Addition {
        destination: &destination,
        add_command_id: &input.tokens.add_command,
        line_id: &input.tokens.line,
        product,
        tracked_quantity: tracked,
        source_surface: surface,
    };
    // A guest's intent is finished with the ids the form has, so when it is gone the same addition
    // is made without it.
    let finished = match kept_owner(&headers).filter(|_| !input.claim.is_empty()) {
        Some(owner) => {
            let claim = ClaimRequest { destination: &destination, tracked_quantity: tracked, source_surface: surface };
            Some(caller.claim_saved_list(owner, &input.claim, &claim).await)
        }
        None => None,
    };
    let gone = |error: &ApiError| matches!(error.code(), Some("intent-not-found" | "intent-expired"));
    let added = match finished {
        Some(Err(error)) if gone(&error) => caller.add_to_saved_list(&addition()).await,
        Some(answer) => answer,
        None => caller.add_to_saved_list(&addition()).await,
    };
    match added {
        Ok((added, receipt)) if from.is_some() => {
            // Back to the search, saying where the product went: a new list by the title typed,
            // a recent one by the title the picker reads.
            let _ = receipt;
            let title = if input.list == NEW_LIST {
                Some(input.title.trim().to_owned())
            } else {
                caller
                    .recent_saved_lists()
                    .await
                    .inspect_err(|error| tracing::warn!("the recent Saved Lists were not read for the notice: {error}"))
                    .ok()
                    .and_then(|lists| lists.into_iter().find(|l| l.list_id == added.list_id))
                    .map(|l| l.title)
            };
            let said = match title {
                Some(title) => t.saved_success_title(&title).to_string(),
                None => p.item_saved_to_list().to_owned(),
            };
            req.redirect_with_notice(from.as_ref().expect("matched"), said)
        }
        Ok((added, receipt)) => {
            let receipt = receipt.map(|r| r.param()).unwrap_or_default();
            let slug = item.slug.as_deref().unwrap_or(&slug);
            req.redirect(&url::Item {
                slug,
                state: address,
                after: crate::items::After {
                    saved: Some(receipt),
                    saved_list: Some(added.list_id),
                    saved_quantity: Some(tracked.to_string()),
                    saved_line: Some(added.line_status),
                    ..Default::default()
                },
            })
        }
        Err(error) if error.status() == Some(StatusCode::UNAUTHORIZED) => {
            // Back to the search the form was sent from, else the item page.
            let back = match &from {
                Some(from) => from.to_string(),
                None => url::Item { slug: &slug, state: address, after: Default::default() }.href(),
            };
            match sign_in_at(&back) {
                Some(to) => req.redirect(&to),
                None => Err(corten::Error::status(StatusCode::INTERNAL_SERVER_ERROR)),
            }
        }
        Err(error) => {
            // A new list's title stays as typed; the ids stay, so trying again is the same addition.
            input.title = input.title.trim().to_owned();
            // The guest's intent went to a list some other way: trying again is an addition of its own.
            if error.code() == Some("intent-already-claimed") {
                input.claim.clear();
                input.tokens = Tokens::new();
            }
            refusal(&req, session, &caller, item, &address, input, error).await
        }
    }
}

/// A search result's Add to List for an account: with a script, the dialog (`SaveToListId`) the search
/// page has empty, open; without, the item page with it open. Its form goes back to `input.from`.
#[allow(clippy::too_many_arguments)]
async fn opened(
    req: &Req,
    session: Option<&Session>,
    item: Item,
    address: &Address,
    screen: &ItemScreen,
    save: SaveState,
    product: &str,
    input: SaveInput,
) -> HtmlResult {
    if let Some(script) = req.action() {
        let t: ItemMsg = req.t();
        let (label, page) = (product_label(screen), address.pairs());
        let slug = item.slug.as_deref().unwrap_or(&item.catalog_item_id);
        let action = url::Item { slug, state: Default::default(), after: Default::default() }.href();
        let dialog = views::SaveDialog {
            t,
            save: Some(&save),
            label: &label,
            product,
            page: &page,
            action: &action,
            input: Some(&input),
            message: None,
        };
        return script.patch(dialog);
    }
    let reads = PageReads { save, ..Default::default() };
    items::render(req, session, item, address, Some(&BuyNotice::SaveOpen { input }), StatusCode::OK, reads)
}

/// A write the API refused shows its reason in the dialog; anything else is the API failing.
#[allow(clippy::too_many_arguments)]
async fn refusal(
    req: &Req,
    session: Option<&Session>,
    caller: &Caller<'_>,
    item: Item,
    address: &Address,
    input: SaveInput,
    error: ApiError,
) -> HtmlResult {
    match error.refusal() {
        Some(message) => {
            let message = message.to_owned();
            refused(req, session, caller, item, address, input, message, StatusCode::UNPROCESSABLE_ENTITY).await
        }
        None => Err(corten::Error::new(error).with_status(StatusCode::BAD_GATEWAY)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_quantity_is_a_whole_number_from_one_to_a_million_and_a_title_is_one_to_120_units() {
        assert_eq!(quantity("1"), Some(1));
        assert_eq!(quantity(" 25 "), Some(25));
        assert_eq!(quantity("1000000"), Some(1_000_000));
        assert_eq!(quantity("1000001"), None);
        assert_eq!(quantity("0"), None);
        assert_eq!(quantity("1.5"), None);
        assert_eq!(quantity("-1"), None);
        assert_eq!(quantity(""), None);
        assert_eq!(title("  Favorites "), Some("Favorites"));
        assert_eq!(title("   "), None);
        assert_eq!(title(&"a".repeat(120)).map(str::len), Some(120));
        assert_eq!(title(&"a".repeat(121)), None);
        // An emoji is two UTF-16 units, as the API counts a title.
        assert_eq!(title(&"\u{1F0CF}".repeat(61)), None);
    }

    #[test]
    fn a_form_s_ids_each_need_their_prefix() {
        let ids = Tokens::new();
        let posted = |name: &str| match name {
            field::ADD_COMMAND => ids.add_command.clone(),
            field::LINE => ids.line.clone(),
            field::NEW_LIST => ids.new_list.clone(),
            field::NEW_LIST_COMMAND => ids.new_list_command.clone(),
            _ => String::new(),
        };
        assert!(Tokens::read(posted).is_some());
        assert!(Tokens::read(|name: &str| if name == field::LINE { "slc_1".into() } else { posted(name) }).is_none());
        assert!(Tokens::read(|name: &str| if name == field::NEW_LIST { "svl_".into() } else { posted(name) }).is_none());
    }
}
