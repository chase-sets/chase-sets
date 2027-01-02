//! The storage-location and restock-decision calls, as the signed-in seller, the cart read, as
//! the signed-in buyer, and the item page's read, as anyone (the shared caller is `platform::api`).
//! Types hold only the fields the screen reads; they are also the screen's JSON for data clients.
use std::collections::BTreeMap;

use corten::http::{HeaderMap, StatusCode, header};
use serde::{Deserialize, Serialize};

pub use platform::api::{ApiError, Caller, Identity, Method, Platform, RequestBuilder, segment};
use platform::{
    auth::{Credential, PASSKEY_LABEL},
    receipt::Receipt,
};

const INVENTORY: &str = "inventory";
const CHECKOUT: &str = "checkout";
const CART: &str = "/api/marketplace/account/cart";
const LOCATIONS: &str = "/api/inventory/storage-locations";
const RESTOCK: &str = "/api/inventory/restock-decisions";
const ATTEMPTS: &str = "/api/inventory/mutation-attempts";
/// The header that names a write's attempt (`Inventory-Mutation-Attempt`): the API applies an
/// attempt once and answers a repeat with the first result.
const ATTEMPT_HEADER: &str = "inventory-mutation-attempt";

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct LocationList {
    pub items: Vec<Location>,
}

/// A storage location as Inventory lists it, the fields shown.
#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct Location {
    pub storage_location_id: String,
    pub name: String,
    pub description: Option<String>,
    pub ship_from_code: String,
    pub ship_from_address: Address,
    pub is_archived: bool,
}

/// A ship-from address (`AddressSnapshot`), exactly the fields a write may send: the Inventory
/// API refuses any other key. A location saved before it needed one has an empty address, which must
/// not fail the read of every location.
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Address {
    pub name: String,
    pub company: Option<String>,
    pub line1: String,
    pub line2: Option<String>,
    pub city: String,
    pub state: String,
    pub postal_code: String,
    pub country: String,
    pub phone: Option<String>,
    pub email: Option<String>,
}

/// A create, an update or an archive: what marketplace's route action sends.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocationCommand {
    pub name: String,
    pub description: Option<String>,
    pub ship_from_code: String,
    pub ship_from_address: Address,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub is_archived: Option<bool>,
}

/// A page of pending restock decisions (`ListResponse`).
#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct DecisionList {
    pub items: Vec<Decision>,
    #[serde(default)]
    pub total: u64,
}

/// A restock decision as Inventory lists it, the fields shown.
#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct Decision {
    pub decision_id: String,
    pub version: u64,
    pub order_id: String,
    pub item_id: String,
    pub item_title: Option<String>,
    pub item_subtitle: Option<String>,
    pub quantity: u64,
    /// `order-cancelled-after-dispatch` or `shipment-returned` (another is shown as it is).
    pub source: String,
    pub return_reason: Option<String>,
    pub pending_at: String,
}

/// What a restock decision records (`RecordRestockDecisionInput`), as marketplace's action sends
/// it: a restock has no damage note; a write-off's is trimmed, or `null`.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DecisionCommand {
    pub expected_version: u64,
    pub outcome: Outcome,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub damage_note: Option<Option<String>>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum Outcome {
    Restocked,
    WrittenOff,
}

/// What `GET /api/inventory/mutation-attempts/{id}` keeps of an applied attempt, the fields the
/// check compares.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AttemptResult {
    pub version: u32,
    pub family: String,
    pub target_id: String,
    /// What the write answered, in its family's shape: an import's upload and commit keep the job
    /// they started.
    #[serde(default)]
    pub result: serde_json::Value,
}

/// A write the API accepted: the receipt the next read waits for.
pub struct Written {
    pub receipt: Option<Receipt>,
}

#[derive(Deserialize)]
struct Accepted {}

/// The screen's calls. A trait because the caller is the shared crate's.
pub trait Inventory {
    async fn locations(&self) -> Result<LocationList, ApiError>;
    async fn create_location(&self, attempt: &str, body: &LocationCommand) -> Result<Written, ApiError>;
    async fn update_location(&self, attempt: &str, id: &str, body: &LocationCommand) -> Result<Written, ApiError>;
    /// The first 100 pending decisions, as marketplace's loader reads them.
    async fn restock_decisions(&self) -> Result<DecisionList, ApiError>;
    async fn record_decision(&self, attempt: &str, id: &str, body: &DecisionCommand) -> Result<Written, ApiError>;
    /// The attempt's result, or `None` when the API holds none (it was never applied, or it is
    /// someone else's).
    async fn attempt(&self, id: &str) -> Result<Option<AttemptResult>, ApiError>;
}

async fn send(
    caller: &Caller<'_>,
    method: Method,
    path: &str,
    attempt: &str,
    body: &impl Serialize,
) -> Result<Written, ApiError> {
    let req = caller.request(method, path, INVENTORY).header(ATTEMPT_HEADER, attempt).json(body);
    let (_, receipt): (Accepted, _) = caller.write(req).await?;
    Ok(Written { receipt })
}

impl Inventory for Caller<'_> {
    async fn locations(&self) -> Result<LocationList, ApiError> {
        self.read(&format!("{LOCATIONS}?includeArchived=true"), INVENTORY).await
    }

    async fn create_location(&self, attempt: &str, body: &LocationCommand) -> Result<Written, ApiError> {
        send(self, Method::POST, LOCATIONS, attempt, body).await
    }

    async fn update_location(&self, attempt: &str, id: &str, body: &LocationCommand) -> Result<Written, ApiError> {
        send(self, Method::PATCH, &format!("{LOCATIONS}/{}", segment(id)), attempt, body).await
    }

    async fn restock_decisions(&self) -> Result<DecisionList, ApiError> {
        self.read(&format!("{RESTOCK}?limit=100&offset=0"), INVENTORY).await
    }

    async fn record_decision(&self, attempt: &str, id: &str, body: &DecisionCommand) -> Result<Written, ApiError> {
        send(self, Method::POST, &format!("{RESTOCK}/{}/decision", segment(id)), attempt, body).await
    }

    async fn attempt(&self, id: &str) -> Result<Option<AttemptResult>, ApiError> {
        match self.read(&format!("{ATTEMPTS}/{}", segment(id)), INVENTORY).await {
            Ok(result) => Ok(Some(result)),
            Err(error) if error.status().is_some_and(|s| s.as_u16() == 404) => Ok(None),
            Err(error) => Err(error),
        }
    }
}

/// An inventory item as the list reads it (`InventoryItemListItem`), the fields the page shows.
#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct InventoryItem {
    pub item_id: String,
    pub catalog_catalog_item_id: String,
    #[serde(default)]
    pub item_title: Option<String>,
    #[serde(default)]
    pub item_subtitle: Option<String>,
    #[serde(default)]
    pub card_variant: Option<String>,
    #[serde(default)]
    pub language_code: Option<String>,
    #[serde(default)]
    pub product_summary: Option<String>,
    pub storage_location_name: String,
    pub total_quantity: i64,
    pub held_quantity: i64,
    pub available_quantity: i64,
    #[serde(default)]
    pub acquisition_cost_amount: Option<String>,
    #[serde(default)]
    pub acquisition_cost_currency_code: Option<String>,
}

/// A page of the account's inventory items (`GET /api/inventory/items?limit=&offset=`).
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
pub struct InventoryItems {
    pub items: Vec<InventoryItem>,
    pub total: u64,
    pub limit: u64,
    pub offset: u64,
}

/// What Create inventory item sends (`InventoryCreateItemRequest`), the fields its form has.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ItemCommand {
    pub catalog_item_id: String,
    pub selected_options: Vec<Selected>,
    pub storage_location_id: String,
    pub total_quantity: u64,
    pub acquisition_cost_amount: Option<String>,
    pub acquisition_cost_currency_code: Option<String>,
    /// Only for a Graded product, `null` when none was typed. Inventory works out the grading company
    /// and grade from the options, and refuses a Graded create without this member.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub certification_number: Option<Option<String>>,
}

#[derive(Deserialize)]
struct CreatedItem {
    id: String,
}

/// An offline sale (`InventoryOfflineSaleRequest`): the API refuses any other key.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SaleCommand {
    pub quantity: u64,
    pub sale_price_amount: Option<String>,
    pub channel: String,
    pub note: Option<String>,
    pub collision_mode: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub confirm_seller_cannot_fulfill: Option<bool>,
    pub idempotency_key: String,
}

/// What an offline sale did (`InventoryOfflineSaleResult`), the fields the page says.
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SaleResult {
    pub item_id: String,
    pub requested_quantity: u64,
    pub applied_quantity: u64,
    pub refused_quantity: u64,
    #[serde(default)]
    pub collision: Option<Collision>,
}

/// The orders an honored offline sale took stock from (`InventoryHoldCollisionPlan`).
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Collision {
    #[serde(default)]
    pub affected_orders: Vec<AffectedOrder>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AffectedOrder {
    pub order_id: String,
}

/// One way a card can be counted in (Inventory's `StockIntakeChoice`): an ungraded card's condition, or
/// the only way there is, which has no code.
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IntakeChoice {
    pub code: Option<String>,
    pub label: Option<String>,
    pub selected_options: Vec<Selected>,
    /// Copies the account has of exactly this, everywhere.
    pub on_hand: u64,
}

/// A card's choices; none when it needs more than one, which the one-item form asks for.
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IntakeCard {
    pub catalog_item_id: String,
    pub choices: Vec<IntakeChoice>,
}

/// Many cards to count in at once (`POST /api/inventory/stock-intake`).
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IntakeCommand {
    pub storage_location_id: String,
    pub lines: Vec<IntakeLine>,
    /// What each copy cost, with its currency.
    pub acquisition_cost_amount: Option<String>,
    pub acquisition_cost_currency_code: Option<String>,
    /// One cost for all the cards instead.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cost: Option<IntakeCost>,
}

/// One cost for many cards, in a receipt's own terms.
#[derive(Clone, Debug, Serialize)]
#[serde(tag = "kind", rename_all_fields = "camelCase")]
pub enum IntakeCost {
    /// What they cost together, shared out by Inventory.
    #[serde(rename = "actual")]
    Total { total_amount: String, currency_code: String },
    /// A share of each card's market value, in hundredths of a percent, less a deduction from each copy.
    #[serde(rename = "market-rate-v2")]
    Rate { rate_bps: u64, deduction_cents: u64 },
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IntakeLine {
    pub catalog_item_id: String,
    pub selected_options: Vec<Selected>,
    pub quantity: u64,
    /// The market value the seller was shown with `cost`: a null for a card without one, and left out
    /// until there is a cost to show.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub market_unit_amount: Option<serde_json::Value>,
}

/// What a cost comes to for one line, before anything is added.
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IntakeLineCost {
    /// None when the card has no market value.
    pub market_unit_amount: Option<String>,
    /// What each copy costs; none when that is not known.
    pub units: Vec<IntakeUnits>,
}

/// Copies that cost the same.
#[derive(Clone, Debug, Deserialize)]
pub struct IntakeUnits {
    pub quantity: u64,
    pub amount: String,
}

/// A refused intake, which added nothing, and the card it was refused for.
#[derive(Debug)]
pub struct IntakeRefusal {
    pub error: ApiError,
    pub card: Option<String>,
}

/// Add to inventory's calls.
pub trait StockIntakeCalls {
    /// What each of at most 100 cards can be counted in as.
    async fn intake_cards(&self, ids: &[&str]) -> Result<Vec<IntakeCard>, ApiError>;
    /// Works `cost` out for each line at today's market values, and adds nothing.
    async fn intake_costs(&self, lines: &[IntakeLine], cost: &IntakeCost) -> Result<Vec<IntakeLineCost>, IntakeRefusal>;
    /// Counts every line in, or none: how many copies were added, and the write's receipt.
    async fn add_stock(&self, attempt: &str, body: &IntakeCommand) -> Result<(u64, Option<Receipt>), IntakeRefusal>;
}

const INTAKE: &str = "/api/inventory/stock-intake";

impl From<reqwest::Error> for IntakeRefusal {
    fn from(error: reqwest::Error) -> Self {
        Self { error: error.into(), card: None }
    }
}

/// Why Inventory refused, and the card it named.
async fn intake_refused(status: StatusCode, res: reqwest::Response) -> IntakeRefusal {
    let body: serde_json::Value = res.json().await.unwrap_or_default();
    let error = &body["error"];
    let text = |value: &serde_json::Value| value.as_str().filter(|text| !text.is_empty()).map(str::to_owned);
    IntakeRefusal {
        error: ApiError::Status { status, code: text(&error["code"]), message: text(&error["message"]).unwrap_or_default() },
        card: text(&error["line"]["catalogItemId"]),
    }
}

impl StockIntakeCalls for Caller<'_> {
    async fn intake_cards(&self, ids: &[&str]) -> Result<Vec<IntakeCard>, ApiError> {
        #[derive(Deserialize)]
        struct Cards {
            cards: Vec<IntakeCard>,
        }
        if ids.is_empty() {
            return Ok(Vec::new());
        }
        let ids = segment(&ids.join(","));
        Ok(self.read::<Cards>(&format!("{INTAKE}/cards?catalogItemIds={ids}"), INVENTORY).await?.cards)
    }

    async fn intake_costs(&self, lines: &[IntakeLine], cost: &IntakeCost) -> Result<Vec<IntakeLineCost>, IntakeRefusal> {
        #[derive(Deserialize)]
        struct Costs {
            lines: Vec<IntakeLineCost>,
        }
        let body = serde_json::json!({ "lines": lines, "cost": cost });
        let res = self.request(Method::POST, &format!("{INTAKE}/cost-preview"), INVENTORY).json(&body).send().await?;
        let status = StatusCode::from_u16(res.status().as_u16()).unwrap_or(StatusCode::BAD_GATEWAY);
        if !status.is_success() {
            return Err(intake_refused(status, res).await);
        }
        Ok(res.json::<Costs>().await?.lines)
    }

    async fn add_stock(&self, attempt: &str, body: &IntakeCommand) -> Result<(u64, Option<Receipt>), IntakeRefusal> {
        let req = self.request(Method::POST, INTAKE, INVENTORY).header(ATTEMPT_HEADER, attempt).json(body);
        let res = req.send().await?;
        let status = StatusCode::from_u16(res.status().as_u16()).unwrap_or(StatusCode::BAD_GATEWAY);
        let receipt = Receipt::from_response(res.headers());
        if status.is_success() {
            let body: serde_json::Value = res.json().await?;
            return Ok((body["quantityAdded"].as_u64().unwrap_or_default(), receipt));
        }
        Err(intake_refused(status, res).await)
    }
}
/// An inventory item as its page reads it (`InventoryItemDetail`): the list's fields, where it
/// ships from, its holds and its stock ledger, newest first.
#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct InventoryItemDetail {
    #[serde(flatten)]
    pub item: InventoryItem,
    #[serde(default)]
    pub ship_from_code: String,
    #[serde(default)]
    pub holds: Vec<Hold>,
    #[serde(default)]
    pub ledger: Vec<LedgerEntry>,
}

/// A hold on an item's stock (`InventoryHold`), the fields the page shows.
#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct Hold {
    pub hold_id: String,
    pub quantity: i64,
    #[serde(default)]
    pub reason: String,
    #[serde(default)]
    pub notes: Option<String>,
    pub purpose: String,
    /// The order or checkout the hold is for (`InventoryHoldSourceRef`), when it is one.
    #[serde(default)]
    pub source_ref: Option<serde_json::Value>,
    #[serde(default)]
    pub expires_at: Option<String>,
    pub status: String,
    pub created_at: String,
}

/// A movement of an item's stock (`InventoryItemLedgerEntry`), the fields the page shows.
#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct LedgerEntry {
    pub ledger_entry_id: String,
    pub occurred_at: String,
    pub kind: String,
    #[serde(default)]
    pub quantity_delta: Option<i64>,
    #[serde(default)]
    pub hold_quantity: Option<i64>,
    #[serde(default)]
    pub purpose: Option<String>,
    #[serde(default)]
    pub reason: String,
    #[serde(default)]
    pub reason_code: Option<String>,
    #[serde(default)]
    pub note: Option<String>,
    #[serde(default)]
    pub source_ref: Option<serde_json::Value>,
    #[serde(default)]
    pub actor: String,
}

/// The order a hold or a movement is for (`orderSourceRef`).
pub fn source_order(source: Option<&serde_json::Value>) -> Option<&str> {
    source?.get("orderId")?.as_str()
}

/// What Change quantity sends (`InventoryAdjustItemRequest`), the fields its form has.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AdjustCommand {
    pub quantity_delta: i64,
    pub reason: String,
    pub reason_code: String,
    pub note: Option<String>,
}

/// What an adjustment did: `adjusted`, or `hold-collision-recorded` with the API's words for it.
#[derive(Clone, Debug, Deserialize)]
pub struct Adjusted {
    pub status: String,
    #[serde(default)]
    pub message: Option<String>,
}

/// What Hold stock sends: a manual hold.
#[derive(Clone, Debug, Serialize)]
pub struct HoldCommand {
    pub quantity: u64,
    pub reason: String,
    pub notes: Option<String>,
}

/// The inventory item page's calls.
pub trait InventoryItemCalls {
    async fn inventory_item_detail(&self, id: &str) -> Result<InventoryItemDetail, ApiError>;
    async fn adjust_item(&self, attempt: &str, id: &str, body: &AdjustCommand) -> Result<(Adjusted, Option<Receipt>), ApiError>;
    async fn create_hold(&self, attempt: &str, id: &str, body: &HoldCommand) -> Result<Written, ApiError>;
    async fn release_hold(&self, attempt: &str, hold: &str) -> Result<Written, ApiError>;
}

impl InventoryItemCalls for Caller<'_> {
    async fn inventory_item_detail(&self, id: &str) -> Result<InventoryItemDetail, ApiError> {
        self.read(&format!("/api/inventory/items/{}", segment(id)), INVENTORY).await
    }

    async fn adjust_item(&self, attempt: &str, id: &str, body: &AdjustCommand) -> Result<(Adjusted, Option<Receipt>), ApiError> {
        let path = format!("/api/inventory/items/{}/adjustments", segment(id));
        self.write(self.request(Method::POST, &path, INVENTORY).header(ATTEMPT_HEADER, attempt).json(body)).await
    }

    async fn create_hold(&self, attempt: &str, id: &str, body: &HoldCommand) -> Result<Written, ApiError> {
        send(self, Method::POST, &format!("/api/inventory/items/{}/holds", segment(id)), attempt, body).await
    }

    async fn release_hold(&self, attempt: &str, hold: &str) -> Result<Written, ApiError> {
        send(self, Method::POST, &format!("/api/inventory/holds/{}/release", segment(hold)), attempt, &serde_json::json!({}))
            .await
    }
}

/// The inventory list's calls.
pub trait InventoryList {
    /// A page of the account's items, or of those that match `search`.
    async fn inventory_items(&self, search: Option<&str>, limit: u64, offset: u64) -> Result<InventoryItems, ApiError>;
    async fn inventory_item(&self, id: &str) -> Result<InventoryItem, ApiError>;
    /// The new item's id and the write's receipt.
    async fn create_item(&self, attempt: &str, body: &ItemCommand) -> Result<(String, Option<Receipt>), ApiError>;
    async fn offline_sale(&self, id: &str, body: &SaleCommand) -> Result<(SaleResult, Option<Receipt>), ApiError>;
}

impl InventoryList for Caller<'_> {
    async fn inventory_items(&self, search: Option<&str>, limit: u64, offset: u64) -> Result<InventoryItems, ApiError> {
        let search = search.map(|text| format!("&search={}", segment(text))).unwrap_or_default();
        self.read(&format!("/api/inventory/items?limit={limit}&offset={offset}{search}"), INVENTORY).await
    }

    async fn inventory_item(&self, id: &str) -> Result<InventoryItem, ApiError> {
        self.read(&format!("/api/inventory/items/{}", segment(id)), INVENTORY).await
    }

    async fn create_item(&self, attempt: &str, body: &ItemCommand) -> Result<(String, Option<Receipt>), ApiError> {
        let req = self.request(Method::POST, "/api/inventory/items", INVENTORY).header(ATTEMPT_HEADER, attempt).json(body);
        let (created, receipt): (CreatedItem, _) = self.write(req).await?;
        Ok((created.id, receipt))
    }

    async fn offline_sale(&self, id: &str, body: &SaleCommand) -> Result<(SaleResult, Option<Receipt>), ApiError> {
        let path = format!("/api/inventory/items/{}/offline-sales", segment(id));
        self.write(self.request(Method::POST, &path, INVENTORY).json(body)).await
    }
}

/// The account's cart (`GET /api/marketplace/account/cart`): its lines and the readiness the
/// Checkout API computed for them.
#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct Cart {
    pub items: Vec<CartLine>,
    pub count: u64,
    pub readiness: Option<Readiness>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QuotedCart {
    #[serde(flatten)]
    pub cart: Cart,
    pub delivered_quote: DeliveredQuote,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeliveredQuote {
    pub source_revision: String,
    pub currency: String,
    pub destination: String,
    pub shipping_option: String,
    pub payment_method_category: String,
    pub requested_balance_credit_amount: String,
    pub current: Allocation,
    pub alternative: Option<Allocation>,
    pub comparison: String,
    pub savings: QuoteFigure,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Allocation {
    pub snapshot_id: String,
    pub unavailable_reason: Option<String>,
    pub items: QuoteFigure,
    pub shipping: QuoteFigure,
    pub tax: QuoteFigure,
    pub fees: QuoteFigure,
    pub delivered_total: QuoteFigure,
}

#[derive(Deserialize)]
#[serde(tag = "state", content = "amount", rename_all = "lowercase")]
pub enum QuoteFigure {
    Exact(String),
    Estimated(String),
    Unavailable,
}

/// `CheckoutCartLine` (features/cart/ui/contracts.ts), the fields the page reads.
#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct CartLine {
    pub line_id: String,
    pub catalog_catalog_item_id: String,
    pub product_id: String,
    pub item_language_code: Option<String>,
    pub item_title: String,
    pub item_subtitle: Option<String>,
    /// Its printing, which Checkout does not keep (`printing::Printings`).
    #[serde(default)]
    pub card_variant: Option<String>,
    pub item_image_url: Option<String>,
    pub item_image_srcset: Option<String>,
    pub product_summary: Option<String>,
    pub quantity: u32,
    /// `optimize` or `locked-listing`.
    pub fulfillment_mode: String,
    pub locked_listing_id: Option<String>,
    pub selected_listing_id: Option<String>,
    pub selected_listing_seller_display_name: Option<String>,
    pub selected_listing_price_amount: Option<String>,
    #[serde(default)]
    pub selected_listing_price_currency_code: Option<String>,
    #[serde(default)]
    pub selected_listing_stream_version: Option<u64>,
    pub seller_preference_id: Option<String>,
    pub seller_options: Vec<SellerOption>,
    /// The selected listing's availability; none is `available`.
    #[serde(default)]
    pub availability_state: Option<String>,
    pub updated_at: String,
}

/// A listing that can fill a cart line.
#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct SellerOption {
    pub listing_id: String,
    pub seller_display_name: Option<String>,
    #[serde(default)]
    pub seller_average_rating: Option<String>,
    #[serde(default)]
    pub seller_review_count: Option<u64>,
    pub price_amount: String,
    #[serde(default)]
    pub price_currency_code: Option<String>,
    #[serde(default)]
    pub listing_stream_version: Option<u64>,
    pub available_quantity: u64,
}

/// `CartReadinessRead` (features/cart/domain/readiness.ts): the cart as loaded, with the
/// optimization declined and accepted, and the totals the API computed.
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Readiness {
    pub loaded: Snapshot,
    pub declined: Snapshot,
    pub accepted: Option<Snapshot>,
    /// The listing chosen for each line, which prices it.
    #[serde(default)]
    pub line_listing_ids: std::collections::BTreeMap<String, Option<String>>,
    pub estimated_subtotal: Option<Money>,
    pub blocked_line_count: u64,
    pub savings: Option<Money>,
}

/// `CartReadinessSnapshot`, the fields the page reads or sends back to checkout.
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Snapshot {
    pub snapshot_id: String,
    pub source_revision: String,
    /// `ready` or not.
    pub status: String,
    pub line_outcomes: Vec<LineOutcome>,
    pub optimization: Optimization,
    #[serde(default)]
    pub line_count: u64,
    /// What the buyer may be told about a cart that is not ready.
    #[serde(default)]
    pub customer_safe_facts: Vec<String>,
    /// How each line is drawn (`linePresentations`), so the page keeps no seller-option rules.
    #[serde(default)]
    pub line_presentations: Vec<LinePresentation>,
}

/// `CartReadinessLinePresentation`: a line's outcome, whether it has a way to be fulfilled, the
/// listing it would check out with and its price.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LinePresentation {
    pub line_id: String,
    /// A `LineOutcome` reason.
    pub reason: String,
    pub fulfillment_available: bool,
    pub listing_id: Option<String>,
    pub price: Option<LinePrice>,
}

/// A line's price for its whole quantity: `exact` for a locked listing, `indicative` for Smart
/// Match's chosen listing, `deferred` when it is priced at checkout.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
pub struct LinePrice {
    pub state: String,
    pub amount: String,
    pub currency: String,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LineOutcome {
    pub line_id: String,
    /// `ready`, `unassigned-fulfillment`, `unavailable`, `waiting-for-supply`, `changed`,
    /// `shipping-measure-missing` or `currency-mismatch`.
    pub reason: String,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Optimization {
    pub available: bool,
    /// `none`, `declined` or `accepted`.
    pub decision: String,
    pub proposed_line_id: Option<String>,
    pub proposed_listing_id: Option<String>,
}

/// A decimal amount and its currency, as the API sends money.
#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct Money {
    pub amount: String,
    pub currency: String,
}

/// The decisions a readiness snapshot is computed with (`CartReadinessDecisionInput`): the
/// lower-price offer accepted or declined, for its line and listing.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize)]
pub struct Decisions {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub optimization: Option<OptimizationDecision>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OptimizationDecision {
    /// `accepted` or `declined`.
    pub decision: &'static str,
    pub line_id: String,
    pub listing_id: String,
}

/// A checkout session the Checkout API started (`POST /account/checkout-sessions`).
#[derive(Clone, Debug, Deserialize)]
pub struct Started {
    pub session_id: String,
}

#[derive(Deserialize)]
struct ReadinessBody {
    readiness: Snapshot,
}

/// One of the cart page's commands (`CheckoutCartLineCommandInput`): a line's quantity, its
/// removal, or locking it to its preferred listing.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(tag = "type", rename_all = "lowercase", rename_all_fields = "camelCase")]
pub enum CartCommand {
    Quantity {
        line_id: String,
        quantity: u32,
    },
    Remove {
        line_id: String,
    },
    Fulfillment {
        line_id: String,
        /// `locked-listing`.
        fulfillment_mode: &'static str,
        locked_listing_id: String,
        seller_preference_id: String,
        /// `available`.
        availability_state: &'static str,
    },
}

/// What the Checkout API keeps of a cart attempt (`CheckoutCommandAttemptResult`), the fields
/// the page reads: whether it was committed, each command's outcome, and the commit.
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CartAttempt {
    /// `not-observed`, `committed`, `conflict`, `failed-safe` or `ambiguous`.
    pub owner_status: String,
    #[serde(default)]
    pub vector: Vec<CommandOutcome>,
    pub commit_receipt: Option<CommitReceipt>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommandOutcome {
    /// The command's place in what was sent (a bulk add's line).
    #[serde(default)]
    pub index: usize,
    /// `succeeded`, `conflict` or `error`.
    pub outcome: String,
    /// What it did to the cart: `added` or `merged` for an add, among others.
    #[serde(default)]
    pub status: Option<String>,
    pub message: Option<String>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommitReceipt {
    pub event_id: String,
    pub global_position: String,
}

/// The API's answer to a cart attempt: its attempt (if it sent one), its message (a refusal's),
/// and the write's receipt; or none at all, when the answer may have been lost (no answer, 408,
/// or a 5xx: `isPossibleSendLoss`).
#[derive(Debug)]
pub enum CartAnswer {
    Answered { status: StatusCode, attempt: Option<CartAttempt>, message: Option<String>, receipt: Option<Receipt> },
    Lost,
}

#[derive(Deserialize)]
struct AttemptBody {
    attempt: Option<serde_json::Value>,
    error: Option<ErrorMessage>,
}

#[derive(Deserialize)]
struct ErrorMessage {
    message: Option<String>,
}

/// What a cart attempt's lookup names as its target: the whole cart.
const CART_ATTEMPT_TARGET: &str = "cart";

/// What a Sell List add's or batch's lookup names as its target: the whole list.
const SELL_LIST_ATTEMPT_TARGET: &str = "sell-list";

/// The lines a write changes: the buy cart's or the Sell List's. Both are Checkout's command
/// attempts, sent and looked up the same way (marketplace sends both with
/// `submitCheckoutCartAttempt`).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Lines {
    Cart,
    SellList,
}

impl Lines {
    fn path(self) -> &'static str {
        match self {
            Lines::Cart => "/cart",
            Lines::SellList => "/sell-list",
        }
    }

    /// The header a guest's lines are named by.
    fn guest_header(self) -> &'static str {
        match self {
            Lines::Cart => ANONYMOUS_CART_HEADER,
            Lines::SellList => ANONYMOUS_SELL_LIST_HEADER,
        }
    }
}

/// One write the Checkout API keeps as a command attempt (`submitCheckoutCartAttempt`): the
/// cart's line commands or an item page's new line, or a Sell List line added or removed, for the
/// account's lines or a guest's. `body` is what is sent less the attempt id, which the lookup
/// names by its hash.
#[derive(Clone, Debug)]
pub struct CartWrite {
    lines: Lines,
    /// After the lines' path: `/commands`, a line's `/{id}/remove`, or nothing for a new line.
    path: String,
    /// `CheckoutCommandAttemptKind`.
    kind: &'static str,
    /// What the lookup names: the cart, the Sell List, or the Sell List line removed.
    target: String,
    pub body: serde_json::Value,
    /// A guest cart or guest Sell List (`anon_...`), written through the guest routes.
    guest: Option<String>,
}

impl CartWrite {
    fn cart(path: &str, kind: &'static str, body: serde_json::Value, guest: Option<String>) -> Self {
        CartWrite { lines: Lines::Cart, path: path.to_owned(), kind, target: CART_ATTEMPT_TARGET.to_owned(), body, guest }
    }

    fn sell_list(path: String, kind: &'static str, target: &str, body: serde_json::Value, guest: Option<String>) -> Self {
        CartWrite { lines: Lines::SellList, path, kind, target: target.to_owned(), body, guest }
    }

    /// The cart page's commands (`POST /account/cart/commands`). Each is applied or refused on its own, except
    /// that the quantity and choice of seller of one line apply together or not at all.
    pub fn commands(commands: &[CartCommand]) -> Self {
        CartWrite::cart("/commands", "cart.commands", serde_json::json!({ "commands": commands }), None)
    }

    /// A new line (`POST /account/cart`, or `/guest/cart` for a guest cart).
    pub fn add_line(line: &impl Serialize, guest: Option<String>) -> Self {
        CartWrite::cart("", "cart.add-line", serde_json::to_value(line).unwrap_or_default(), guest)
    }

    /// Many new lines in one attempt (`POST /account/cart/bulk`, or `/guest/cart/bulk`), each
    /// line's outcome in the attempt's vector at its index.
    pub fn add_lines(lines: &[serde_json::Value], guest: Option<String>) -> Self {
        CartWrite::cart("/bulk", "cart.add-lines", serde_json::json!({ "lines": lines }), guest)
    }

    /// A Sell List line (`POST /account/sell-list`, or `/guest/sell-list` for the guest Sell List
    /// `guest`; `submitCheckoutSellListAdd`): a `sell-list-line` attempt for the list, so a line
    /// sent twice is added once.
    pub fn sell_list_add(line: &impl Serialize, guest: Option<String>) -> Self {
        let body = serde_json::to_value(line).unwrap_or_default();
        CartWrite::sell_list(String::new(), "sell-list-line", SELL_LIST_ATTEMPT_TARGET, body, guest)
    }

    /// A Sell List line removed (`POST /account/sell-list/{line}/remove`): a `sell-list-line`
    /// attempt for that line.
    pub fn sell_list_remove(line: &str, guest: Option<String>) -> Self {
        CartWrite::sell_list(format!("/{}/remove", segment(line)), "sell-list-line", line, serde_json::json!({}), guest)
    }

    /// The account's Sell List lines removed in one attempt (`POST /account/sell-list/commands`, a
    /// `sell-list-batch`), as Decline selected removes the declined offers' lines.
    pub fn sell_list_remove_lines(lines: &[String]) -> Self {
        let body = serde_json::json!({ "lineIds": lines });
        CartWrite::sell_list("/commands".to_owned(), "sell-list-batch", SELL_LIST_ATTEMPT_TARGET, body, None)
    }

    /// The same write to the guest cart `guest` (`/guest/cart/commands`), or the account's.
    pub fn for_guest(self, guest: Option<String>) -> Self {
        CartWrite { guest, ..self }
    }

    fn owner(&self) -> &'static str {
        if self.guest.is_some() { "/api/marketplace/guest" } else { "/api/marketplace/account" }
    }
}

/// The guest cart a browser presents (`x-checkout-anonymous-cart-id`).
const ANONYMOUS_CART_HEADER: &str = "x-checkout-anonymous-cart-id";

/// The guest sell list a browser presents (`x-checkout-anonymous-sell-list-id`).
const ANONYMOUS_SELL_LIST_HEADER: &str = "x-checkout-anonymous-sell-list-id";

/// The sell list's calls (`/account/sell-list`, `/guest/sell-list` for a guest's). `guest` is
/// the guest sell list a browser presents; `None` is the account's. A line added or removed is a
/// command attempt, sent as a [`CartWrite`] (`cart_attempt::submit`).
pub trait SellList {
    /// The sell list's lines, their quantity and (the account's) latest seller confirmation.
    async fn sell_list(&self, guest: Option<&str>) -> Result<SellListRead, ApiError>;
    /// The account's offer and Smart Match reviews, the inventory a fallback listing ships from,
    /// and the screen Checkout works out from them: each line's readiness, the totals and the way
    /// forward (`getSellListCompositeReview`), with the standard terms beside the final ones when
    /// `standard` (back from registration). `path` is the page the payout setup link comes back
    /// to (the Sell List's or the Desk's).
    async fn sell_list_review(&self, standard: bool, path: &str) -> Result<CompositeReview, ApiError>;
    /// A guest sell list's review (`getGuestSellListCompositeReview`): the public standard
    /// terms and the screen Checkout works out from them.
    async fn guest_sell_list_review(&self, guest: &str) -> Result<CompositeReview, ApiError>;
    /// Whether the account's payouts are set up (`getSellListPayoutReadiness`).
    async fn sell_payout_readiness(&self) -> Result<SellPayoutReadiness, ApiError>;
    /// The account's Sell List reviewed with what the seller chose on the page (Continue's
    /// `selections`): Checkout builds the review plan and its readiness decisions from the lines as
    /// they are now and keeps them with the snapshot. The review, and the write's receipt.
    async fn review_sell_list(&self, selections: &ReviewSelections) -> Result<(SellListReview, Option<Receipt>), ApiError>;
    /// The review Continue kept for the snapshot `snapshot` at `revision`, for seller checkout's
    /// `confirmation` (chase-sets/chase-sets#9995). Refused (`checkout_readiness_stale`) when the
    /// Sell List changed since.
    async fn stored_sell_list_review(
        &self,
        snapshot: &str,
        revision: &str,
        confirmation: &str,
    ) -> Result<SellListReview, ApiError>;
    /// The guest sell list `guest`'s readiness and estimate, and the write's receipt. A guest has
    /// no kept review, so there is no plan and no decisions.
    async fn guest_sell_list_readiness(&self, guest: &str) -> Result<(SellListReview, Option<Receipt>), ApiError>;
    /// The account's readiness with the seller's `decisions` (the kept review's) and the ship-from
    /// and label `choices` Checkout works seller readiness out from, for the confirmation and the
    /// snapshot it started from (`entry`). Checkout reads payout, risk and fulfillment from their
    /// owners; one that finds the seller not ready refuses with why
    /// ([chase-sets/chase-sets#10765 [checkout] Work out seller readiness in the Checkout API from
    /// owner reads and stop trusting page-posted evidence](https://github.com/chase-sets/chase-sets/issues/10765)).
    async fn seller_readiness(
        &self,
        decisions: &ReadinessDecisions,
        choices: &SellerChoices,
        entry: &ReadinessEntry<'_>,
    ) -> Result<SellListSnapshot, ReadinessError>;
    /// A seller confirmation (`GET /sell-list/confirmations/{id}`); 404 while it is not saved.
    async fn sell_list_confirmation(&self, id: &str) -> Result<SellListConfirmation, ApiError>;
    /// Confirms seller checkout (`POST /sell-list/confirm`), which runs the Marketplace handoff in
    /// Checkout: the receipt the next read waits for, the later of the confirm's and the
    /// handoff's writes' (`sourceReceipts`).
    async fn confirm_sell_list(&self, body: &serde_json::Value) -> Result<Option<Receipt>, ConfirmError>;
    /// Moves the guest sell list's lines into the account's: how many moved, and the receipt.
    async fn merge_guest_sell_list(&self, guest: &str) -> Result<(u64, Option<Receipt>), ApiError>;
}

/// What seller checkout's readiness names (`confirmationId`, `entryReadinessSnapshotId`,
/// `entryReadinessSourceRevision`): the confirmation it is for, and the snapshot the page started
/// from, whose kept review Checkout reads the plan from. Checkout refuses one that no longer
/// matches (409, `checkout_confirmation_changed` or `checkout_readiness_stale`).
#[derive(Clone, Copy, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReadinessEntry<'a> {
    pub confirmation_id: &'a str,
    #[serde(skip_serializing_if = "str::is_empty")]
    pub entry_readiness_snapshot_id: &'a str,
    #[serde(skip_serializing_if = "str::is_empty")]
    pub entry_readiness_source_revision: &'a str,
}

/// Why seller checkout's confirm saved no confirmation.
#[derive(Debug)]
pub enum ConfirmError {
    /// Checkout's Marketplace handoff stopped part way (409 `checkout_handoff_interrupted`): its
    /// message, each line's result, and why when what the seller reviewed changed (its
    /// `readiness-stale` recovery's detail).
    Interrupted {
        message: String,
        lines: Vec<HandoffLine>,
        stale: Option<String>,
    },
    Api(ApiError),
}

impl From<ApiError> for ConfirmError {
    fn from(error: ApiError) -> Self {
        ConfirmError::Api(error)
    }
}

/// Why seller checkout's readiness gave no snapshot to confirm from.
#[derive(Debug)]
pub enum ReadinessError {
    /// Checkout found the seller not ready (400 `checkout_seller_not_ready`): its reasons
    /// (`SellListPreparationRefusalReason`), such as `payout-setup-required` or `risk-hold`.
    NotReady(Vec<String>),
    Api(ApiError),
}

impl From<ApiError> for ReadinessError {
    fn from(error: ApiError) -> Self {
        ReadinessError::Api(error)
    }
}

/// A line's result when the handoff stopped (`SellListHandoffLineResult`): `completed`,
/// `partial`, `conflict` (its offer accepted, but not as this sale), `ambiguous` or
/// `not-attempted`.
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct HandoffLine {
    pub line_id: String,
    pub status: String,
}

/// A confirm's answer: the receipts of the handoff's Marketplace writes.
#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct SellConfirmed {
    source_receipts: Vec<SourceReceipt>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SourceReceipt {
    command_receipt: CommandReceipt,
}

fn sell_list_path(guest: Option<&str>, rest: &str) -> String {
    let owner = if guest.is_some() { "guest" } else { "account" };
    format!("/api/marketplace/{owner}/sell-list{rest}")
}

/// A request to the sell list `guest` (or the account's), naming the guest's in its header.
fn sell_list_request(caller: &Caller<'_>, method: Method, guest: Option<&str>, rest: &str) -> reqwest::RequestBuilder {
    let req = caller.request(method, &sell_list_path(guest, rest), CHECKOUT);
    match guest {
        Some(id) => req.header(ANONYMOUS_SELL_LIST_HEADER, id),
        None => req,
    }
}

impl SellList for Caller<'_> {
    async fn sell_list(&self, guest: Option<&str>) -> Result<SellListRead, ApiError> {
        // A read, sent as `write` sends a request (its answer checked, then its JSON).
        Ok(self.write(sell_list_request(self, Method::GET, guest, "")).await?.0)
    }

    async fn sell_list_review(&self, standard: bool, path: &str) -> Result<CompositeReview, ApiError> {
        let mut rest = format!("/composite-review?sellListPath={}", segment(path));
        if standard {
            rest.push_str("&includeStandardComparison=true");
        }
        self.read(&sell_list_path(None, &rest), CHECKOUT).await
    }

    async fn guest_sell_list_review(&self, guest: &str) -> Result<CompositeReview, ApiError> {
        // A read, sent as `write` sends a request, to name the guest's list in its header.
        Ok(self.write(sell_list_request(self, Method::GET, Some(guest), "/composite-review")).await?.0)
    }

    async fn sell_payout_readiness(&self) -> Result<SellPayoutReadiness, ApiError> {
        self.read(&sell_list_path(None, "/payout-readiness"), CHECKOUT).await
    }

    async fn review_sell_list(&self, selections: &ReviewSelections) -> Result<(SellListReview, Option<Receipt>), ApiError> {
        let req =
            sell_list_request(self, Method::POST, None, "/readiness").json(&serde_json::json!({ "selections": selections }));
        self.write(req).await
    }

    async fn stored_sell_list_review(
        &self,
        snapshot: &str,
        revision: &str,
        confirmation: &str,
    ) -> Result<SellListReview, ApiError> {
        let sent = serde_json::json!({
            "readinessSnapshotId": snapshot, "readinessSourceRevision": revision, "confirmationId": confirmation,
        });
        Ok(self.write(sell_list_request(self, Method::POST, None, "/readiness").json(&sent)).await?.0)
    }

    async fn guest_sell_list_readiness(&self, guest: &str) -> Result<(SellListReview, Option<Receipt>), ApiError> {
        self.write(sell_list_request(self, Method::POST, Some(guest), "/readiness").json(&serde_json::json!({}))).await
    }

    async fn seller_readiness(
        &self,
        decisions: &ReadinessDecisions,
        choices: &SellerChoices,
        entry: &ReadinessEntry<'_>,
    ) -> Result<SellListSnapshot, ReadinessError> {
        #[derive(Serialize)]
        struct Sent<'a> {
            #[serde(flatten)]
            decisions: &'a ReadinessDecisions,
            #[serde(flatten)]
            choices: &'a SellerChoices,
            #[serde(flatten)]
            entry: &'a ReadinessEntry<'a>,
        }
        #[derive(Deserialize)]
        struct Body {
            readiness: SellListSnapshot,
        }
        let sent = Sent { decisions, choices, entry };
        let res = sell_list_request(self, Method::POST, None, "/readiness").json(&sent).send().await.map_err(ApiError::from)?;
        let status = StatusCode::from_u16(res.status().as_u16()).unwrap_or(StatusCode::BAD_GATEWAY);
        if status.is_success() {
            return Ok(res.json::<Body>().await.map_err(ApiError::from)?.readiness);
        }
        let body: serde_json::Value = res.json().await.unwrap_or_default();
        let error = &body["error"];
        let message = error["message"].as_str().unwrap_or_default().to_owned();
        let code = error["code"].as_str().filter(|c| !c.is_empty()).map(str::to_owned);
        if status == StatusCode::BAD_REQUEST && code.as_deref() == Some("checkout_seller_not_ready") {
            let reasons = error["reasons"].as_array().into_iter().flatten().filter_map(|r| r.as_str()).map(str::to_owned);
            return Err(ReadinessError::NotReady(reasons.collect()));
        }
        Err(ApiError::Status { status, code, message }.into())
    }

    async fn sell_list_confirmation(&self, id: &str) -> Result<SellListConfirmation, ApiError> {
        self.read(&sell_list_path(None, &format!("/confirmations/{}", segment(id))), CHECKOUT).await
    }

    async fn confirm_sell_list(&self, body: &serde_json::Value) -> Result<Option<Receipt>, ConfirmError> {
        let res = sell_list_request(self, Method::POST, None, "/confirm").json(body).send().await.map_err(ApiError::from)?;
        let status = StatusCode::from_u16(res.status().as_u16()).unwrap_or(StatusCode::BAD_GATEWAY);
        if status.is_success() {
            let receipt = Receipt::from_response(res.headers());
            // The confirmation is saved: an answer without its source receipts still is.
            let confirmed: SellConfirmed = res.json().await.unwrap_or_default();
            let sources = confirmed.source_receipts.into_iter().filter_map(|source| {
                let receipt = source.command_receipt;
                Receipt::of_metadata(receipt.commit_position.as_deref(), &receipt.commit_positions)
            });
            return Ok(receipt.into_iter().chain(sources).reduce(Receipt::later));
        }
        let body: serde_json::Value = res.json().await.unwrap_or_default();
        let error = &body["error"];
        let message = error["message"].as_str().unwrap_or_default().to_owned();
        let code = error["code"].as_str().filter(|c| !c.is_empty()).map(str::to_owned);
        if status == StatusCode::CONFLICT && code.as_deref() == Some("checkout_handoff_interrupted") {
            let lines = serde_json::from_value(error["lines"].clone()).unwrap_or_default();
            let recovery = &error["recovery"];
            let stale = (recovery["kind"] == "readiness-stale")
                .then(|| recovery["detail"].as_str().unwrap_or_default().to_owned())
                .filter(|detail| !detail.is_empty());
            return Err(ConfirmError::Interrupted { message, lines, stale });
        }
        Err(ConfirmError::Api(ApiError::Status { status, code, message }))
    }

    async fn merge_guest_sell_list(&self, guest: &str) -> Result<(u64, Option<Receipt>), ApiError> {
        #[derive(Deserialize, Default)]
        #[serde(rename_all = "camelCase", default)]
        struct Body {
            merged_line_count: u64,
        }
        let req = self
            .request(Method::POST, "/api/marketplace/guest/sell-list/merge-to-account", CHECKOUT)
            .header(ANONYMOUS_SELL_LIST_HEADER, guest)
            .json(&serde_json::json!({}));
        let (body, receipt): (Body, _) = self.write(req).await?;
        Ok((body.merged_line_count, receipt))
    }
}

/// A sell list as Checkout reads it (`GET /sell-list`): its lines, their quantity and the account's
/// latest seller confirmation.
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct SellListRead {
    pub items: Vec<SellListRow>,
    pub count: u64,
    pub latest_confirmation: Option<SellListConfirmation>,
}

/// A sell list line (`CheckoutSellListLineRow`): a selected offer, or a product the seller has.
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(default)]
pub struct SellListRow {
    pub line_id: String,
    /// `selected-offer` or `product`.
    pub line_type: String,
    pub offer_id: Option<String>,
    pub listing_id: Option<String>,
    pub buyer_account_id: Option<String>,
    pub buyer_display_name: Option<String>,
    pub offer_price_amount: Option<String>,
    pub offer_price_currency_code: Option<String>,
    pub catalog_catalog_item_id: String,
    pub product_id: String,
    pub item_title: String,
    pub item_subtitle: Option<String>,
    /// Its printing, which Checkout does not keep (`printing::Printings`).
    pub card_variant: Option<String>,
    pub selected_options: Vec<Selected>,
    pub product_summary: Option<String>,
    pub quantity: u64,
    /// `none` or `create-listing`.
    pub fallback_mode: String,
    pub minimum_listing_price_amount: Option<String>,
    pub updated_at: String,
}

impl SellListRow {
    pub fn is_offer(&self) -> bool {
        self.line_type == "selected-offer"
    }
}

/// The account's latest seller confirmation (`CheckoutSellListConfirmationRow`).
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(default)]
pub struct SellListConfirmation {
    pub confirmation_id: String,
    pub confirmed_at: String,
    pub handoff_summary: HandoffSummary,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct HandoffSummary {
    pub accepted_offer_count: u64,
    pub published_listing_count: u64,
    pub skipped_line_count: u64,
    pub line_outcomes: Vec<ConfirmedLine>,
    /// `sale`, `accountHistory`, `label`, `payout`, `settlement`, `notification`: each one's status.
    pub side_effects: std::collections::HashMap<String, String>,
}

/// What seller checkout did with one line.
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ConfirmedLine {
    pub line_id: String,
    pub item_title: String,
    /// `completed`, `partial` or `skipped`.
    pub status: String,
    pub action: String,
    pub quantity: u64,
    pub remaining_quantity: u64,
    pub detail: String,
    pub references: Option<serde_json::Value>,
}

/// The terms a sale at an offer would be priced with (`CheckoutSellListTermsPreview`, or the
/// public standard terms' `CheckoutSellListPublicStandardTermsPreview` for a guest).
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(default)]
pub struct SellTerms {
    pub basis_amount: String,
    pub marketplace_sales_fee_unit_amount: String,
    pub seller_net_unit_amount: String,
    pub shipping_allowance_percentage_bps: Option<i64>,
    pub fee_quote_fingerprint: Option<String>,
    pub resolved_at: Option<String>,
    /// `public-standard-seller-terms` for the standard terms.
    pub source_kind: Option<String>,
    pub source_label: Option<String>,
    pub agreement_id: Option<String>,
}

impl SellTerms {
    pub fn standard(&self) -> bool {
        self.source_kind.as_deref() == Some("public-standard-seller-terms")
    }
}

/// A selected offer's review (`CheckoutSellListOfferReview`). `evidence` is absent when the review
/// does not look at evidence, `Some(None)` when it could not be read.
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct OfferReview {
    pub line_id: String,
    pub terms: Option<SellTerms>,
    pub comparison: Option<TermsComparison>,
    #[serde(deserialize_with = "present")]
    pub evidence: Option<Option<ListingEvidence>>,
    /// For an offer that can't be accepted as the line holds it: the seller's listing it can be sold
    /// from now. Adding the offer again takes that listing and the offer's terms as they are.
    pub current_listing_id: Option<String>,
}

/// The standard terms beside the final ones, after registration.
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct TermsComparison {
    /// `same`, `changed`, `standard-preview-unavailable` or `final-unavailable`.
    pub status: String,
    pub standard_preview: Option<SellTerms>,
    pub changed_fields: Vec<String>,
}

/// A product line's Smart Match offers (`CheckoutSellListProductOfferReview`).
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ProductOfferReview {
    pub line_id: String,
    pub offers: Vec<ProductOffer>,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(default)]
pub struct ProductOffer {
    pub offer: OfferMatch,
    pub terms: SellTerms,
    #[serde(deserialize_with = "present")]
    pub evidence: Option<Option<ListingEvidence>>,
}

/// Inventory a fallback listing can ship from (`CheckoutSellListInventoryItemOption`).
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(default)]
pub struct InventoryOption {
    pub item_id: String,
    pub product_id: String,
    pub storage_location_name: String,
    pub ship_from_code: String,
    pub available_quantity: u64,
}

/// `CheckoutSellListCompositeReview`.
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct CompositeReview {
    pub offer_reviews: Vec<OfferReview>,
    pub product_offer_reviews: Vec<ProductOfferReview>,
    pub inventory_items: Vec<InventoryOption>,
    /// What Checkout works out for the page from the lines and their reviews (`screen`).
    pub screen: Option<SellListScreenReview>,
}

/// The Sell List as Checkout reviews it for the page (`SellListScreenReview`): each line's
/// readiness by its id, the list's counts and totals (money as the API's amounts), and the way
/// forward. A hint for the page; Continue's review is what decides.
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct SellListScreenReview {
    pub lines: std::collections::HashMap<String, SellListLineReview>,
    pub total_quantity: u64,
    pub blocked_line_count: u64,
    pub can_continue: bool,
    pub payout_is_ready: bool,
    pub payout_readiness: Option<SellPayoutReadiness>,
    pub payout_setup_href: String,
    pub recovery_href: String,
    /// `set-up-payouts`, `resolve-items` or `keep-selling`.
    pub recovery_code: String,
    pub has_multiple_offers: bool,
    pub selected_offer_gross: String,
    pub future_listing_gross: String,
    /// None while a line is not quoted.
    pub estimated_sales_fees: Option<String>,
    pub expected_seller_payout: Option<String>,
}

/// A line's readiness as Checkout reviews it (`SellListLineScreenReview`).
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct SellListLineReview {
    pub ready: bool,
    /// `ready`, `needs-refresh`, `needs-action` or `evidence-needs-action`.
    pub label_code: String,
    /// What the line needs or why it is ready, which the page puts in words.
    pub detail_code: String,
    pub parameters: LineReviewParameters,
    pub unmet_evidence_codes: Vec<String>,
    /// The API's own words for a line that needs a refresh or an action.
    pub message: Option<String>,
    pub setup_href: String,
    pub inventory_href: String,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(default)]
pub struct LineReviewParameters {
    pub count: Option<u64>,
}

/// `CheckoutSellPayoutReadinessRow`.
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(default)]
pub struct SellPayoutReadiness {
    /// `not-started`, `pending`, `ready` or `restricted`.
    pub status: String,
    pub missing_requirements: Vec<String>,
}

/// A listing's evidence as the sell list reviews it (`MarketplaceListingEvidenceCoverage`).
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ListingEvidence {
    pub listing_id: String,
    #[serde(default)]
    pub evidence: Vec<EvidencePhoto>,
    pub requirements: Requirements,
    pub coverage: Coverage,
}

/// A listing's photo with its renditions (`MarketplaceListingPhoto`), the fields the review shows.
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct EvidencePhoto {
    pub photo_id: String,
    pub status: String,
    pub view_kind: Option<String>,
    pub alt_text: Option<String>,
    pub asset_set: Option<PhotoAssets>,
}

impl EvidencePhoto {
    /// See [`PhotoAssets::thumbnail`].
    pub fn thumbnail(&self) -> Option<&str> {
        self.asset_set.as_ref()?.thumbnail()
    }
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(default)]
pub struct PhotoAssets {
    pub source: Option<PhotoAsset>,
    pub variants: Vec<PhotoAsset>,
}

impl PhotoAssets {
    /// The photo's thumbnail, else its source.
    pub fn thumbnail(&self) -> Option<&str> {
        self.variants
            .iter()
            .find(|a| a.role.as_deref() == Some("thumbnail"))
            .or(self.source.as_ref())
            .map(|a| a.public_url.as_str())
            .filter(|url| !url.is_empty())
    }

    /// The photo's thumbnail, and never its source: the seller's list answers no thumbnail for a photo
    /// that is not at a public address, and its source is not at one either.
    pub fn public_thumbnail(&self) -> Option<&str> {
        let thumbnail = self.variants.iter().find(|a| a.role.as_deref() == Some("thumbnail"))?;
        Some(thumbnail.public_url.as_str()).filter(|url| !url.is_empty())
    }
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", default)]
pub struct PhotoAsset {
    pub role: Option<String>,
    pub public_url: String,
}

/// The catalog's reference picture of an item (`MarketplaceCatalogPicture`), never a photo of the
/// seller's own.
#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct CatalogPicture {
    pub url: String,
    pub srcset: Option<String>,
    pub width: Option<u32>,
    pub height: Option<u32>,
}

/// A field that may be absent, `null` or a value: absent is `None`, `null` is `Some(None)`.
fn present<'de, D: serde::Deserializer<'de>, T: Deserialize<'de>>(d: D) -> Result<Option<Option<T>>, D::Error> {
    Option::<T>::deserialize(d).map(Some)
}

/// What the seller chose on the Sell List, as Continue sends it (`SellListReviewSelections`):
/// the offers checked, and for each line its selected offer's fee quote, its Smart Match offers
/// with theirs, and the listing for the rest when the seller chose one. Checkout plans from these.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReviewSelections {
    pub bulk_offer_ids: Vec<String>,
    pub lines: Vec<LineSelection>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LineSelection {
    pub line_id: String,
    pub selected_offer_fee_quote_fingerprint: String,
    pub product_offers: Vec<OfferSelection>,
    pub fallback_listing: Option<ListingSelection>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OfferSelection {
    pub offer_id: String,
    pub fee_quote_fingerprint: String,
}

/// A fallback listing as the form has it; the quantity cap is the form's text, empty for "the rest".
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ListingSelection {
    pub inventory_item_id: String,
    pub price_amount: String,
    pub price_currency_code: String,
    pub quantity_cap: String,
}

/// A Sell List review as Checkout keeps it (`SellListReviewReadiness`): the snapshot, the review
/// plan and the readiness decisions it made. A plan or decisions missing is a review seller
/// checkout cannot go on from. The plan itself is Checkout's: its confirm checks it against the
/// snapshot and runs it.
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct SellListReview {
    pub readiness: SellListSnapshot,
    pub review_plan: Option<serde::de::IgnoredAny>,
    pub decisions: Option<ReadinessDecisions>,
    /// What the sale pays. Missing from an answer older than the field.
    pub sale_estimate: Option<SaleEstimate>,
}

/// What a sale pays, as Checkout works it out (`SellListSaleEstimate`): the accepted offers after
/// sales fees. New listings are not in it, because they pay when they sell.
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct SaleEstimate {
    /// `None` while an accepted offer is not quoted.
    pub payout_amount: Option<String>,
    pub lines: Vec<SaleEstimateLine>,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct SaleEstimateLine {
    pub line_id: String,
    /// Units sold to offers now.
    pub sale_quantity: u64,
    pub payout_amount: Option<String>,
    pub listing: Option<SaleEstimateListing>,
}

/// Units listed instead of sold, and the price of one.
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct SaleEstimateListing {
    pub quantity: u64,
    pub price_amount: String,
}

/// What readiness decided for each line before seller checkout (`SellListReadinessDecisionInput`),
/// as Checkout keeps it with a review and seller checkout sends it back.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ReadinessDecisions {
    pub line_actions: Vec<LineAction>,
    pub line_outcomes: Vec<LineKept>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LineAction {
    pub line_id: String,
    /// `selected-offer`, `smart-match` or `fallback-listing`.
    pub action: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub recovery_url: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LineKept {
    pub line_id: String,
    /// `keep-in-list`.
    pub outcome: String,
}

/// The readiness snapshot seller checkout starts from (`SellListReadinessSnapshot`), the fields
/// the pages read.
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct SellListSnapshot {
    pub snapshot_id: String,
    pub source_revision: String,
    /// `ready`, `needs-resolution` or `blocked`.
    pub status: String,
    pub unresolved_line_ids: Vec<String>,
    /// The lines seller checkout takes.
    pub included_line_ids: Vec<String>,
    pub seller_readiness: SnapshotSeller,
}

impl SellListSnapshot {
    /// Ready, nothing unresolved, and at least one line to check out.
    pub fn ready(&self) -> bool {
        self.status == "ready" && self.unresolved_line_ids.is_empty() && !self.included_line_ids.is_empty()
    }
}

/// The seller's readiness in a snapshot; the page reads only whether it is ready.
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(default)]
pub struct SnapshotSeller {
    pub status: String,
}

/// What the seller chose that Checkout reads seller readiness from (`SellerCheckoutChoices`): the
/// ship-from, a saved address by its id or the address typed, and the label preference. Checkout
/// resolves the origin and reads risk, fulfillment and the payout estimate from their owners with
/// it, at readiness and again before it confirms
/// ([chase-sets/chase-sets#10764 Give seller checkout typed owner reads for risk, label, payout
/// estimate and freshness](https://github.com/chase-sets/chase-sets/issues/10764)).
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SellerChoices {
    pub ship_from: ShipFromChoice,
    pub label: LabelChoice,
}

/// The ship-from chosen: a saved address (`addressId`) or the one typed.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(untagged)]
pub enum ShipFromChoice {
    #[serde(rename_all = "camelCase")]
    Saved { address_id: String },
    #[serde(rename_all = "camelCase")]
    Typed {
        name: String,
        line1: String,
        line2: Option<String>,
        city: String,
        state: String,
        postal_code: String,
        country: String,
    },
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct LabelChoice {
    pub preference: &'static str,
}

/// The header a guest's Product Alert intent names its owner in (the anonymous alert cookie's
/// value, `x-discovery-anonymous-product-alert-id`).
pub const ANONYMOUS_PRODUCT_ALERT_HEADER: &str = "x-discovery-anonymous-product-alert-id";

/// A guest's saved Watch alert (`AnonymousProductAlertIntent`), which an account claims after
/// registering; the pilot reads only its id.
#[derive(Clone, Debug, Deserialize)]
pub struct AlertIntent {
    pub intent_id: String,
}

/// `req`, naming the visitor's address, for a write the API limits by address. Without it the API
/// counts the write as this app's, so every visitor would share one allowance. The calls that need
/// it take the address as an argument, so a new caller cannot leave it out.
fn from_visitor(req: RequestBuilder, client: Option<corten::ClientIp>) -> RequestBuilder {
    match client {
        Some(corten::ClientIp(ip)) => req.header("x-forwarded-for", ip.to_string()),
        None => req,
    }
}

/// The Discovery API's Product Alert calls (`/account/product-alerts`,
/// `/guest/product-alert-intents`).
pub trait ProductAlerts {
    /// Creates the account's alert (`CreateProductAlertRequest`), once per `attemptId` and
    /// request. The API refuses an item that is not active or a product that is not one of its
    /// products, and takes the summary from the catalog. The answer is the write's receipt.
    async fn create_product_alert(&self, alert: &impl Serialize) -> Result<Option<Receipt>, ApiError>;
    /// Saves a guest's alert as an intent owned by `guest` (the same fields and `sourcePath`).
    async fn product_alert_intent(
        &self,
        guest: &str,
        alert: &impl Serialize,
        client: Option<corten::ClientIp>,
    ) -> Result<AlertIntent, ApiError>;
    /// Creates the account's alert from `guest`'s intent. The same account claiming it again is
    /// answered as the first time, with no second alert. The answer is the write's receipt.
    async fn claim_product_alert(&self, guest: &str, intent: &str) -> Result<Option<Receipt>, ApiError>;
}

impl ProductAlerts for Caller<'_> {
    async fn create_product_alert(&self, alert: &impl Serialize) -> Result<Option<Receipt>, ApiError> {
        let req = self.request(Method::POST, "/api/marketplace/account/product-alerts", DISCOVERY).json(alert);
        Ok(self.write::<serde::de::IgnoredAny>(req).await?.1)
    }

    async fn product_alert_intent(
        &self,
        guest: &str,
        alert: &impl Serialize,
        client: Option<corten::ClientIp>,
    ) -> Result<AlertIntent, ApiError> {
        let req = self
            .request(Method::POST, "/api/marketplace/guest/product-alert-intents", DISCOVERY)
            .header(ANONYMOUS_PRODUCT_ALERT_HEADER, guest)
            .json(alert);
        Ok(self.write::<AlertIntent>(from_visitor(req, client)).await?.0)
    }

    async fn claim_product_alert(&self, guest: &str, intent: &str) -> Result<Option<Receipt>, ApiError> {
        let path = format!("/api/marketplace/account/product-alert-intents/{}/claim", segment(intent));
        let req = self
            .request(Method::POST, &path, DISCOVERY)
            .header(ANONYMOUS_PRODUCT_ALERT_HEADER, guest)
            .json(&serde_json::json!({}));
        Ok(self.write::<serde::de::IgnoredAny>(req).await?.1)
    }
}

/// The header a guest's Saved List intent names its owner in (the anonymous saved-list cookie's
/// value, `x-collections-anonymous-saved-list-id`).
pub const ANONYMOUS_SAVED_LIST_HEADER: &str = "x-collections-anonymous-saved-list-id";
const COLLECTIONS: &str = "collections";

/// One of the account's recent Saved Lists (`DiscoveryRecentSavedList`, Discovery's own picker
/// projection of Collections' lists), the fields shown.
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RecentSavedList {
    pub list_id: String,
    pub title: String,
    pub line_count: u64,
    pub tracked_unit_count: u64,
}

#[derive(Deserialize)]
struct RecentSavedLists {
    items: Vec<RecentSavedList>,
}

/// What adding a product to a Saved List did (`SavedListAdditionResponse`), the fields shown.
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SavedListAddition {
    pub list_id: String,
    /// `added`, or `merged` when the product was on the list already.
    pub line_status: String,
}

/// A guest's saved addition (`AnonymousSavedListIntent`), which an account claims after
/// registering; the pilot reads only its id.
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SavedListIntent {
    pub intent_id: String,
}

#[derive(Deserialize)]
struct SavedListIntentBody {
    intent: SavedListIntent,
}

/// A guest's saved addition as the account that came back with it may finish it
/// (`AnonymousSavedListClaimPreparation`): the product kept, the account's recent lists, and the ids
/// the addition is made with.
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SavedListClaim {
    pub intent: KeptProduct,
    pub recent_lists: Vec<RecentSavedList>,
    pub tokens: ClaimTokens,
    /// Where a claim that was cut off was putting the product, which sending it again must name.
    pub resume_destination: Option<ClaimDestination>,
}

/// The product a guest's saved addition keeps.
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KeptProduct {
    pub product: KeptSelection,
    pub product_summary: Option<String>,
    /// `claimed` once it is on a list.
    pub status: String,
    pub claimed_tracked_quantity: Option<u32>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KeptSelection {
    pub catalog_item_id: String,
    pub product_id: String,
    pub selected_options: Vec<Selected>,
}

/// The ids Collections gave the addition, and a new list if it makes one.
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClaimTokens {
    pub add_command_id: String,
    pub line_id: String,
    pub new_list_id: String,
    pub new_list_command_id: String,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum ClaimDestination {
    Existing {
        #[serde(rename = "listId")]
        list_id: String,
    },
    New {
        title: String,
    },
}

/// The Saved List calls the item page's Add to List makes: Discovery's picker read, and
/// Collections' addition and guest intent.
pub trait SavedLists {
    /// The account's recent Saved Lists, newest change first (at most 8).
    async fn recent_saved_lists(&self) -> Result<Vec<RecentSavedList>, ApiError>;
    /// Adds a product to a list, or to a new list (`AddProductToSavedListRequest`). Its command
    /// and line ids make it one addition however often it is sent. The answer and its receipt.
    async fn add_to_saved_list(&self, addition: &impl Serialize) -> Result<(SavedListAddition, Option<Receipt>), ApiError>;
    /// Saves a guest's addition as an intent owned by `guest` (`CreateAnonymousSavedListIntentRequest`).
    async fn saved_list_intent(
        &self,
        guest: &str,
        intent: &impl Serialize,
        client: Option<corten::ClientIp>,
    ) -> Result<SavedListIntent, ApiError>;
    /// What the account needs to finish `guest`'s saved addition.
    async fn saved_list_claim(&self, guest: &str, intent: &str) -> Result<SavedListClaim, ApiError>;
    /// Finishes it (`ClaimAnonymousSavedListIntentRequest`): the kept product, added to the list
    /// chosen once however often it is sent. The answer and its receipt.
    async fn claim_saved_list(
        &self,
        guest: &str,
        intent: &str,
        claim: &impl Serialize,
    ) -> Result<(SavedListAddition, Option<Receipt>), ApiError>;
}

impl SavedLists for Caller<'_> {
    async fn recent_saved_lists(&self) -> Result<Vec<RecentSavedList>, ApiError> {
        Ok(self.read::<RecentSavedLists>("/api/marketplace/account/saved-lists/recent", DISCOVERY).await?.items)
    }

    async fn add_to_saved_list(&self, addition: &impl Serialize) -> Result<(SavedListAddition, Option<Receipt>), ApiError> {
        let req = self.request(Method::POST, "/api/collections/account/list-additions", COLLECTIONS).json(addition);
        self.write::<SavedListAddition>(req).await
    }

    async fn saved_list_intent(
        &self,
        guest: &str,
        intent: &impl Serialize,
        client: Option<corten::ClientIp>,
    ) -> Result<SavedListIntent, ApiError> {
        let req = self
            .request(Method::POST, "/api/collections/guest/saved-list-intents", COLLECTIONS)
            .header(ANONYMOUS_SAVED_LIST_HEADER, guest)
            .json(intent);
        Ok(self.write::<SavedListIntentBody>(from_visitor(req, client)).await?.0.intent)
    }

    async fn saved_list_claim(&self, guest: &str, intent: &str) -> Result<SavedListClaim, ApiError> {
        let path = format!("/api/collections/account/saved-list-intents/{}", segment(intent));
        let req = self.request(Method::GET, &path, COLLECTIONS).header(ANONYMOUS_SAVED_LIST_HEADER, guest);
        Ok(self.write::<SavedListClaim>(req).await?.0)
    }

    async fn claim_saved_list(
        &self,
        guest: &str,
        intent: &str,
        claim: &impl Serialize,
    ) -> Result<(SavedListAddition, Option<Receipt>), ApiError> {
        let path = format!("/api/collections/account/saved-list-intents/{}/claim", segment(intent));
        let req = self.request(Method::POST, &path, COLLECTIONS).header(ANONYMOUS_SAVED_LIST_HEADER, guest).json(claim);
        self.write::<SavedListAddition>(req).await
    }
}

/// What a seller would be paid for a sale at a price under the public standard seller terms
/// (`MarketplacePublicStandardTermsPreview`): the fee and the net, each for one unit.
#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct StandardTerms {
    pub marketplace_sales_fee_unit_amount: String,
    pub seller_net_unit_amount: String,
    pub shipping_allowance_percentage_bps: i64,
    pub source_label: Option<String>,
    pub resolved_at: Option<String>,
}

/// The Marketplace API's calls.
pub trait Marketplace {
    /// The public standard terms at `price` (`POST /terms/public-standard/listing-preview`),
    /// which anyone may read.
    async fn standard_terms(&self, price: &str) -> Result<StandardTerms, ApiError>;
    /// Report a listing (`POST /listings/{id}/report`): as the account signed in, else as the
    /// visitor `anonymous` (`anon_..`, marketplace's report cookie). A second report from the
    /// same reporter is a 409 `report_already_submitted`; too many in ten minutes, counted by the
    /// visitor's address, a 429. The
    /// report's `attemptId` makes it one report however often it is sent (a 409
    /// `attempt_conflict` for the same attempt with other words).
    async fn report_listing(
        &self,
        listing: &str,
        anonymous: &str,
        report: &ListingReport<'_>,
        client: Option<corten::ClientIp>,
    ) -> Result<(), ApiError>;
    /// Report a review (`POST /reviews/{id}/report`), as the account signed in only: a visitor is
    /// a 401. A second report from the same account is a 409 `report_already_submitted`. Its
    /// `attemptId` makes it one report, as a listing's.
    async fn report_review(&self, review: &str, report: &ListingReport<'_>) -> Result<(), ApiError>;
    /// A seller's buyer-facing chips (`GET /accounts/{id}/behavioral-metrics-chips`).
    async fn metrics_chips(&self, account: &str) -> Result<MetricsChips, ApiError>;
}

/// A listing report's body (`ReportListingRequest`), and a review report's: the attempt (the
/// form's `SubmitKey`), the reason, the explanation and the page it was sent from.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ListingReport<'a> {
    pub attempt_id: &'a str,
    pub reason: &'a str,
    pub details: Option<&'a str>,
    pub source_route_path: &'a str,
}

const ANONYMOUS_REPORT_HEADER: &str = "x-marketplace-anonymous-report-id";

impl Marketplace for Caller<'_> {
    async fn standard_terms(&self, price: &str) -> Result<StandardTerms, ApiError> {
        let req = self
            .request(Method::POST, "/api/marketplace/terms/public-standard/listing-preview", MARKETPLACE)
            .json(&serde_json::json!({ "priceAmount": price }));
        Ok(self.write(req).await?.0)
    }

    async fn report_listing(
        &self,
        listing: &str,
        anonymous: &str,
        report: &ListingReport<'_>,
        client: Option<corten::ClientIp>,
    ) -> Result<(), ApiError> {
        let req = self
            .request(Method::POST, &format!("/api/marketplace/listings/{}/report", segment(listing)), MARKETPLACE)
            .header(ANONYMOUS_REPORT_HEADER, anonymous)
            .json(report);
        self.write::<serde_json::Value>(from_visitor(req, client)).await.map(|_| ())
    }

    async fn report_review(&self, review: &str, report: &ListingReport<'_>) -> Result<(), ApiError> {
        let req =
            self.request(Method::POST, &format!("/api/marketplace/reviews/{}/report", segment(review)), MARKETPLACE).json(report);
        self.write::<serde_json::Value>(req).await.map(|_| ())
    }

    async fn metrics_chips(&self, account: &str) -> Result<MetricsChips, ApiError> {
        self.read(&format!("/api/marketplace/accounts/{}/behavioral-metrics-chips", segment(account)), MARKETPLACE).await
    }
}

const MARKETPLACE: &str = "marketplace";

/// The cart page's calls.
pub trait Checkout {
    async fn cart(&self) -> Result<Cart, ApiError>;
    async fn account_cart(&self, presented: Option<&str>) -> Result<Cart, ApiError>;
    async fn delivered_cart(&self, presented: Option<&str>) -> Result<QuotedCart, ApiError>;
    /// The guest cart `anonymous_cart` (`GET /guest/cart`), with the readiness the API computed
    /// for it. A browser without one has an empty cart, as the API answers then, so it is not asked.
    async fn guest_cart(&self, anonymous_cart: Option<&str>) -> Result<Cart, ApiError>;
    /// Moves a guest cart's lines into the account's cart.
    async fn merge_guest_cart(&self, anonymous_cart: &str) -> Result<(), ApiError>;
    /// The account's cart's readiness now, with `decisions` (and the guest cart's lines).
    async fn cart_readiness(&self, decisions: &Decisions, anonymous_cart: Option<&str>) -> Result<Snapshot, ApiError>;
    /// Sends `write` as one cart attempt, applied once however often `attempt` is sent.
    async fn cart_write(&self, attempt: &str, write: &CartWrite, client: Option<corten::ClientIp>) -> CartAnswer;
    /// What the API kept of `attempt` sent as `write`; `None` when it cannot say.
    async fn cart_attempt(&self, attempt: &str, write: &CartWrite) -> Option<CartAttempt>;
    /// Starts a checkout session for one listing (Buy now), once per `entry` key: the same key
    /// with the same source is the same session, with another source a conflict.
    async fn buy_now(&self, entry: &str, source: &serde_json::Value) -> Result<(Started, Option<Receipt>), ApiError>;
    /// Starts a checkout session for the cart as `snapshot` saw it. A session started again from
    /// the same snapshot is the same session.
    async fn start_checkout(
        &self,
        snapshot: &Snapshot,
        decisions: &Decisions,
        anonymous_cart: Option<&str>,
    ) -> Result<(Started, Option<Receipt>), ApiError>;
    /// Sends one Session entry (`POST /account/checkout-sessions`) as `entry` holds it.
    async fn open_session(&self, entry: &Entry) -> Result<(Started, Option<Receipt>), ApiError>;
    /// What the API kept of `entry` sent with its key (`getCheckoutEntryAttempt`): the Session it
    /// opened and its commit, when the attempt was committed; `None` when it cannot say.
    async fn entry_attempt(&self, entry: &Entry) -> Option<(Started, Option<Receipt>)>;
}

const SESSIONS: &str = "/api/marketplace/account/checkout-sessions";

/// One Session entry as it is sent: its body and the guest cart it presents, which the entry
/// attempt's request hash covers (`checkoutEntryAttemptQuery`).
#[derive(Clone, Debug)]
pub struct Entry {
    pub body: serde_json::Value,
    pub anonymous_cart: Option<String>,
}

impl Entry {
    /// The cart's entry from `snapshot` with `decisions`, carrying `key` when the page sent one.
    pub fn cart(snapshot: &Snapshot, decisions: &Decisions, anonymous_cart: Option<&str>, key: Option<&str>) -> Entry {
        let source = serde_json::json!({
            "type": "cart",
            "readinessSnapshotId": snapshot.snapshot_id,
            "readinessSourceRevision": snapshot.source_revision,
            "readinessDecisions": decisions,
        });
        let mut body = serde_json::json!({ "source": source });
        if let Some(key) = key {
            body["entryAttemptKey"] = key.into();
        }
        Entry { body, anonymous_cart: anonymous_cart.map(str::to_owned) }
    }

    /// A Buy now's or an offer's entry, which always carries its key.
    pub fn source(key: &str, source: &serde_json::Value) -> Entry {
        Entry { body: serde_json::json!({ "entryAttemptKey": key, "source": source }), anonymous_cart: None }
    }

    /// The key the entry carries.
    pub fn key(&self) -> Option<&str> {
        self.body.get("entryAttemptKey").and_then(serde_json::Value::as_str)
    }
}

impl Checkout for Caller<'_> {
    async fn cart(&self) -> Result<Cart, ApiError> {
        self.read(CART, CHECKOUT).await
    }

    async fn account_cart(&self, presented: Option<&str>) -> Result<Cart, ApiError> {
        let Some(id) = presented else { return self.cart().await };
        let req = self.request(Method::GET, CART, CHECKOUT).header(ANONYMOUS_CART_HEADER, id);
        Ok(self.write(req).await?.0)
    }

    async fn delivered_cart(&self, presented: Option<&str>) -> Result<QuotedCart, ApiError> {
        let mut req = self.request(Method::GET, &format!("{CART}/delivered-quote"), CHECKOUT);
        if let Some(id) = presented {
            req = req.header(ANONYMOUS_CART_HEADER, id);
        }
        Ok(self.write(req).await?.0)
    }

    async fn guest_cart(&self, anonymous_cart: Option<&str>) -> Result<Cart, ApiError> {
        let Some(id) = anonymous_cart else { return Ok(Cart { items: Vec::new(), count: 0, readiness: None }) };
        // A read, sent as `write` sends a request (its answer checked, then its JSON).
        let req = self.request(Method::GET, "/api/marketplace/guest/cart", CHECKOUT).header(ANONYMOUS_CART_HEADER, id);
        Ok(self.write(req).await?.0)
    }

    async fn merge_guest_cart(&self, anonymous_cart: &str) -> Result<(), ApiError> {
        let req = self
            .request(Method::POST, "/api/marketplace/guest/cart/merge-to-account", CHECKOUT)
            .header(ANONYMOUS_CART_HEADER, anonymous_cart)
            .json(&serde_json::json!({}));
        self.write::<serde::de::IgnoredAny>(req).await?;
        Ok(())
    }

    async fn cart_readiness(&self, decisions: &Decisions, anonymous_cart: Option<&str>) -> Result<Snapshot, ApiError> {
        let mut req = self.request(Method::POST, &format!("{CART}/readiness"), CHECKOUT).json(decisions);
        if let Some(id) = anonymous_cart {
            req = req.header(ANONYMOUS_CART_HEADER, id);
        }
        let (body, _): (ReadinessBody, _) = self.write(req).await?;
        Ok(body.readiness)
    }

    async fn cart_write(&self, attempt: &str, write: &CartWrite, client: Option<corten::ClientIp>) -> CartAnswer {
        let mut body = write.body.clone();
        if let Some(fields) = body.as_object_mut() {
            fields.insert("attemptId".to_owned(), attempt.into());
        }
        let path = format!("{}{}{}", write.owner(), write.lines.path(), write.path);
        let mut req = from_visitor(self.request(Method::POST, &path, CHECKOUT).json(&body), client);
        if let Some(id) = &write.guest {
            req = req.header(write.lines.guest_header(), id);
        }
        let sent = req.send().await;
        let Ok(res) = sent else { return CartAnswer::Lost };
        let status = res.status();
        if status.as_u16() == 408 || status.is_server_error() {
            return CartAnswer::Lost;
        }
        let receipt = Receipt::from_response(res.headers());
        let body: Option<AttemptBody> = res.json().await.ok();
        let (attempt, message) = match body {
            Some(AttemptBody { attempt, error }) => {
                (attempt.and_then(|a| serde_json::from_value(a).ok()), error.and_then(|e| e.message))
            }
            None => (None, None),
        };
        CartAnswer::Answered { status, attempt, message, receipt }
    }

    async fn cart_attempt(&self, attempt: &str, write: &CartWrite) -> Option<CartAttempt> {
        let hash = crate::cart_attempt::request_hash(&write.body);
        let path = format!(
            "{}/command-attempts/{}?kind={}&target={}&requestHash={hash}",
            write.owner(),
            segment(attempt),
            write.kind,
            segment(&write.target),
        );
        #[derive(Deserialize)]
        struct Found {
            attempt: CartAttempt,
        }
        let mut req = self.request(Method::GET, &path, CHECKOUT);
        if let Some(id) = &write.guest {
            req = req.header(write.lines.guest_header(), id);
        }
        match self.write::<Found>(req).await {
            Ok((found, _)) => Some(found.attempt),
            Err(error) => {
                tracing::warn!("the cart attempt lookup failed: {error}");
                None
            }
        }
    }

    async fn start_checkout(
        &self,
        snapshot: &Snapshot,
        decisions: &Decisions,
        anonymous_cart: Option<&str>,
    ) -> Result<(Started, Option<Receipt>), ApiError> {
        self.open_session(&Entry::cart(snapshot, decisions, anonymous_cart, None)).await
    }

    async fn buy_now(&self, entry: &str, source: &serde_json::Value) -> Result<(Started, Option<Receipt>), ApiError> {
        self.open_session(&Entry::source(entry, source)).await
    }

    async fn open_session(&self, entry: &Entry) -> Result<(Started, Option<Receipt>), ApiError> {
        let mut req = self.request(Method::POST, SESSIONS, CHECKOUT).json(&entry.body);
        if let Some(id) = &entry.anonymous_cart {
            req = req.header(ANONYMOUS_CART_HEADER, id);
        }
        self.write(req).await
    }

    async fn entry_attempt(&self, entry: &Entry) -> Option<(Started, Option<Receipt>)> {
        let key = entry.key()?;
        let hash = crate::checkout_entry::request_hash(&entry.body, entry.anonymous_cart.as_deref());
        let path = format!(
            "/api/marketplace/account/command-attempts/{}?kind={}&target={}&requestHash={hash}",
            segment(key),
            crate::checkout_entry::KIND,
            crate::checkout_entry::TARGET,
        );
        #[derive(Deserialize)]
        struct Found {
            attempt: EntryAttempt,
        }
        let found = match self.write::<Found>(self.request(Method::GET, &path, CHECKOUT)).await {
            Ok((found, _)) => found.attempt,
            Err(error) => {
                tracing::warn!("the checkout entry attempt lookup failed: {error}");
                return None;
            }
        };
        let session_id =
            found.session_id.filter(|_| found.kind == crate::checkout_entry::KIND && found.owner_status == "committed")?;
        let receipt = found.commit_receipt.as_ref().and_then(|c| Receipt::of_event("checkout", &c.global_position, &c.event_id));
        Some((Started { session_id }, receipt))
    }
}

/// What the Checkout API keeps of an entry attempt: whether it was committed, the Session it
/// opened and its commit.
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct EntryAttempt {
    kind: String,
    owner_status: String,
    session_id: Option<String>,
    commit_receipt: Option<CommitReceipt>,
}

/// A guest checkout Auth started (`POST /api/auth/guest-checkout/start`): the guest identity's
/// token, which the browser keeps as `chase_sets_guest_checkout`, and when it ends.
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct GuestCheckout {
    pub guest_token: String,
    pub expires_at: String,
}

#[derive(Deserialize)]
struct GuestCartCount {
    #[serde(default)]
    count: u64,
}

/// Checkout start's calls beyond the cart's (marketplace's `/checkout/buy/readiness`).
pub trait CheckoutStart {
    /// How many lines a guest cart holds (`GET /api/marketplace/guest/cart`).
    async fn guest_cart_count(&self, anonymous_cart: Option<&str>) -> Result<u64, ApiError>;
    /// A new contact-less guest checkout identity.
    async fn start_guest_checkout(&self) -> Result<GuestCheckout, ApiError>;
}

impl CheckoutStart for Caller<'_> {
    async fn guest_cart_count(&self, anonymous_cart: Option<&str>) -> Result<u64, ApiError> {
        let mut req = self.request(Method::GET, "/api/marketplace/guest/cart", CHECKOUT);
        if let Some(id) = anonymous_cart {
            req = req.header(ANONYMOUS_CART_HEADER, id);
        }
        let res = req.send().await?;
        let status = StatusCode::from_u16(res.status().as_u16()).unwrap_or(StatusCode::BAD_GATEWAY);
        if !status.is_success() {
            return Err(ApiError::Status { status, code: None, message: String::new() });
        }
        Ok(res.json::<GuestCartCount>().await?.count)
    }

    async fn start_guest_checkout(&self) -> Result<GuestCheckout, ApiError> {
        let req = self.request(Method::POST, "/api/auth/guest-checkout/start", "auth").json(&serde_json::json!({}));
        Ok(self.write(req).await?.0)
    }
}

/// A buy checkout session as the Checkout API reads it (`GET /account/checkout-sessions/{id}`,
/// `CheckoutSessionRow` in Checkout's sessions/read-model/queries.ts), the fields the checkout page reads.
#[derive(Clone, Debug, Default, Deserialize)]
pub struct CheckoutSession {
    pub session_id: String,
    pub source_type: String,
    #[serde(default)]
    pub shipping_option: Option<String>,
    #[serde(default)]
    pub shipping_address_id: Option<String>,
    #[serde(default)]
    pub shipping_address: Option<SessionAddress>,
    #[serde(default)]
    pub authenticity_check_opt_in: Option<OptIn>,
    #[serde(default)]
    pub fulfillment_preview_revision: Option<String>,
    #[serde(default)]
    pub fulfillment_preview_snapshot: Option<FulfillmentPreview>,
    #[serde(default)]
    pub lines: Vec<SessionLine>,
    #[serde(default)]
    pub order_ids: Vec<String>,
    #[serde(default)]
    pub payment_id: Option<String>,
    #[serde(default)]
    pub submitted_offer_id: Option<String>,
    #[serde(default)]
    pub handoff_expires_at: Option<String>,
    /// When the buyer cancelled it; a cancelled session is final.
    #[serde(default)]
    pub cancelled_at: Option<String>,
    /// The stock Pay now held for it, which a purchase it did not finish leaves held for a while.
    #[serde(default)]
    pub checkout_reservations: Vec<HeldStock>,
    /// Where a support reference comes from (`buyCheckoutSupportReference`).
    #[serde(default)]
    pub split_group_handoff: Option<serde_json::Value>,
    #[serde(default)]
    pub cart_readiness_snapshot: Option<serde_json::Value>,
    /// The quote the session last recorded, present while its orders wait for payment: confirm's
    /// address write cleared the live preview (`last_recorded_quote`).
    #[serde(default)]
    pub last_recorded_quote: Option<FulfillmentPreview>,
    /// The material-change acknowledgement the orders were bound to, in the same window; none for
    /// orders recorded before it was kept (`order_acknowledged_material_changes`).
    #[serde(default)]
    pub order_acknowledged_material_changes: Option<bool>,
    /// The lines its orders do not hold, which stayed in the cart (`cart_line_ids_left_out`).
    #[serde(default)]
    pub cart_line_ids_left_out: Vec<String>,
}

impl CheckoutSession {
    /// What stayed in the cart, by name.
    pub fn left_out(&self) -> Vec<String> {
        let left = |line: &&SessionLine| line.cart_line_id.as_ref().is_some_and(|id| self.cart_line_ids_left_out.contains(id));
        self.lines.iter().filter(left).map(SessionLine::name).collect()
    }
}

/// Stock held for a session's line: `active` until it is released or an order takes it.
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(default)]
pub struct HeldStock {
    pub status: String,
}

/// The address a session keeps (`CheckoutShippingAddressInput`), and the one a write sends.
#[derive(Clone, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SessionAddress {
    #[serde(default)]
    pub shipping_address_id: Option<String>,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub company: Option<String>,
    #[serde(default)]
    pub line1: String,
    #[serde(default)]
    pub line2: Option<String>,
    #[serde(default)]
    pub city: String,
    #[serde(default)]
    pub state: String,
    #[serde(default)]
    pub postal_code: String,
    #[serde(default)]
    pub country: String,
    #[serde(default)]
    pub phone: Option<String>,
    #[serde(default)]
    pub email: Option<String>,
}

/// The buyer's authenticity check choice, with the quote it was made against.
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OptIn {
    #[serde(default)]
    pub selected: bool,
    #[serde(default)]
    pub quote_fingerprint: Option<String>,
}

/// A session line (`CheckoutSessionRow["lines"]`).
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionLine {
    #[serde(default)]
    pub quantity: u64,
    #[serde(default)]
    pub item_title: String,
    #[serde(default)]
    pub item_subtitle: Option<String>,
    #[serde(default)]
    pub catalog_item_id: String,
    /// Its printing, which Checkout does not keep (`printing::Printings`).
    #[serde(default)]
    pub card_variant: Option<String>,
    #[serde(default)]
    pub product_id: String,
    #[serde(default)]
    pub product_summary: Option<String>,
    #[serde(default)]
    pub cart_line_id: Option<String>,
    #[serde(default)]
    pub listing_id: Option<String>,
    /// A purchase intent's offer for the line (`offerPriceAmount`).
    #[serde(default)]
    pub offer_price_amount: Option<String>,
}

impl SessionLine {
    /// Its title, set and condition in one line.
    fn name(&self) -> String {
        let more = [self.item_subtitle.as_deref(), self.product_summary.as_deref()];
        let said = more.into_iter().flatten().filter(|part| !part.trim().is_empty());
        std::iter::once(self.item_title.as_str()).chain(said).collect::<Vec<_>>().join(", ")
    }
}

/// The fulfillment preview the session recorded (`CheckoutFulfillmentPreview`): what each seller
/// ships, the totals, and the authenticity check on offer.
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FulfillmentPreview {
    #[serde(default)]
    pub revision: Option<String>,
    #[serde(default)]
    pub totals: PreviewTotals,
    #[serde(default)]
    pub seller_groups: Vec<SellerGroup>,
    #[serde(default)]
    pub ready_line_keys: Vec<String>,
    #[serde(default)]
    pub unavailable_line_keys: Vec<String>,
    #[serde(default)]
    pub unavailable_lines: Vec<PreviewLine>,
    #[serde(default)]
    pub material_change_reasons: Vec<String>,
    #[serde(default)]
    pub authenticity_check_offer: Option<AuthenticityOffer>,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PreviewTotals {
    #[serde(default)]
    pub total_amount: Option<String>,
    #[serde(default)]
    pub item_subtotal_amount: Option<String>,
    #[serde(default)]
    pub shipping_amount: Option<String>,
    #[serde(default)]
    pub sales_tax_amount: Option<String>,
}

/// One seller's part of the preview: its lines and its delivery estimate.
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SellerGroup {
    #[serde(default)]
    pub lines: Vec<PreviewLine>,
    #[serde(default)]
    pub delivery_estimate: DeliveryEstimate,
    #[serde(default)]
    pub postage_requirements: PostageRequirements,
}

/// What the seller's postage must include, of which the buyer needs to know one thing.
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PostageRequirements {
    #[serde(default)]
    pub signature_required: bool,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PreviewLine {
    #[serde(default)]
    pub line_key: String,
    #[serde(default)]
    pub listing_id: Option<String>,
    #[serde(default)]
    pub product_id: String,
    #[serde(default)]
    pub estimated_line_total_amount: Option<String>,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeliveryEstimate {
    #[serde(default)]
    pub earliest_date: String,
    #[serde(default)]
    pub latest_date: String,
    #[serde(default)]
    pub package_count: u64,
}

/// The authenticity check the preview offers, at its quoted fee.
#[derive(Clone, Debug, Default, Deserialize)]
pub struct AuthenticityOffer {
    #[serde(default)]
    pub eligible: bool,
    #[serde(default)]
    pub fee_amount: String,
    #[serde(default)]
    pub quote_fingerprint: String,
}

/// What Payments quotes for paying `amount` (`GET /account/checkout/preview-status`,
/// `CheckoutPaymentPreviewStatus`): the fee for the chosen method, every method's quote, and the
/// wallet credit applied. Payments quotes it from the policy in effect, as marketplace's loader
/// reads it.
#[derive(Clone, Debug, Default, Deserialize)]
pub struct PaymentPreview {
    /// The quote's currency (`usd`), which a card entered on the page is charged in.
    #[serde(default)]
    pub currency_code: String,
    pub marketplace_checkout_fee: FeeQuote,
    #[serde(default)]
    pub payment_method_quotes: Vec<FeeQuote>,
    #[serde(default)]
    pub wallet_credit: WalletCredit,
    /// Why Payments withholds part of the payment, in its words: the wallet's credit while the
    /// buyer has not accepted the current terms (`wallet-terms-not-accepted`), or nothing to pay.
    #[serde(default)]
    pub unavailable_reason_details: Vec<ReasonDetail>,
}

#[derive(Clone, Debug, Default, Deserialize)]
pub struct FeeQuote {
    pub payment_method_category: String,
    #[serde(default)]
    pub marketplace_checkout_fee_amount: String,
    /// How much less than the card's fee this method's is.
    #[serde(default)]
    pub marketplace_checkout_fee_reduction_amount: String,
    #[serde(default)]
    pub total_amount: String,
    /// What the provider charges: the total less the wallet's credit.
    #[serde(default)]
    pub processor_amount: String,
    #[serde(default)]
    pub quote_fingerprint: String,
}

/// The wallet credit Payments applies to a quote: what was asked, what it applies (less while it
/// withholds the wallet or a hold is on part of it), and what is left to pay outside the wallet.
#[derive(Clone, Debug, Default, Deserialize)]
pub struct WalletCredit {
    #[serde(default)]
    pub requested_amount: String,
    #[serde(default)]
    pub applied_amount: String,
    #[serde(default)]
    pub external_amount: String,
}

/// The account's wallet balance (`GET /api/settlement/wallet`): what checkout applies to the
/// payable total, and the money page's balances.
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
pub struct Wallet {
    pub available_balance_amount: String,
    pub currency_code: String,
    #[serde(default)]
    pub pending_balance_amount: String,
    /// Money the account added by card. Absent or zero for an account that never added any.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prepaid_balance_amount: Option<String>,
    /// What a purchase can use: added money and available balance together, less what a checkout
    /// already holds and less money owed. Settlement works it out; the pages never add balances up.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub spendable_balance_amount: Option<String>,
    /// Added money that is the account's but cannot be spent yet. It is not in the spendable balance.
    /// Empty says that none waits. Absent says nothing: the account has no added money, or the answer is
    /// from before Settlement told.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prepaid_waiting: Option<Vec<WaitingFunds>>,
}

/// What of one card payment still waits, and when it can be spent; no time when nobody could tell.
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
pub struct WaitingFunds {
    pub funding_id: String,
    pub amount: String,
    #[serde(default)]
    pub available_at: Option<String>,
}

impl Wallet {
    /// The one balance a buyer can spend. An answer without it means the available balance.
    pub fn balance(&self) -> &str {
        let spendable = self.spendable_balance_amount.as_deref().filter(|a| platform::money::cents(a).is_some());
        spendable.unwrap_or(&self.available_balance_amount)
    }

    /// Money added by card, when the account has some. Nothing is shown for an account without any.
    pub fn added_funds(&self) -> Option<&str> {
        self.prepaid_balance_amount.as_deref().filter(|a| platform::money::cents(a).is_some_and(|c| c > 0))
    }
}

/// A saved shipping address (`GET /account/sell-list/ship-from-addresses`, the address book).
#[derive(Clone, Debug, Default, Deserialize)]
pub struct SavedAddress {
    pub shipping_address_id: String,
    #[serde(default)]
    pub label: String,
    #[serde(default)]
    pub recipient_name: String,
    #[serde(default)]
    pub company: Option<String>,
    #[serde(default)]
    pub line1: String,
    #[serde(default)]
    pub line2: Option<String>,
    #[serde(default)]
    pub city: String,
    #[serde(default)]
    pub state: String,
    #[serde(default)]
    pub postal_code: String,
    #[serde(default)]
    pub country: String,
    #[serde(default)]
    pub phone: Option<String>,
    #[serde(default)]
    pub email: Option<String>,
    #[serde(default)]
    pub is_default: bool,
}

/// A saved payment method checkout can use (`GET /account/checkout-payment-affordances`).
#[derive(Clone, Debug, Default, Deserialize)]
pub struct SavedInstrument {
    pub instrument_id: String,
    #[serde(default)]
    pub payment_method_category: String,
    #[serde(default)]
    pub display_label: String,
    #[serde(default)]
    pub confirmation_experience: String,
    #[serde(default)]
    pub is_default: bool,
    #[serde(default)]
    pub readiness: String,
}

/// What Pay now sends (`confirmCheckoutSession`'s body).
#[derive(Clone, Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConfirmBody {
    pub requested_balance_credit_amount: Option<String>,
    pub payment_method_category: String,
    pub marketplace_checkout_fee_quote_fingerprint: Option<String>,
    /// The card the buyer entered on the checkout page, as Stripe's single-use confirmation token
    /// (`ctoken_..`): Payments confirms the payment with it as it starts it.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub confirmation_token_id: Option<String>,
    pub saved_checkout_instrument_id: Option<String>,
    pub save_payment_method_for_future: bool,
    pub fulfillment_preview_revision: Option<String>,
    pub acknowledged_material_changes: bool,
    pub shipping_address: SessionAddress,
    /// A guest's last shipping choice. Confirm writes it only past its contact guard, so a refused
    /// guest confirm has written nothing; a signed-in buyer's is written before confirm instead.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub shipping_option: Option<String>,
    /// A guest's last authenticity check choice, written by Confirm as `shipping_option` is.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub authenticity_check_opt_in: Option<AuthenticityChoice>,
}

/// An authenticity check choice as the opt-in write takes it.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AuthenticityChoice {
    pub selected: bool,
    pub quote_fingerprint: Option<String>,
}

/// Pay now's answer: the payment started, or the offer a purchase intent became.
#[derive(Clone, Debug, Default, Deserialize)]
pub struct Confirmed {
    #[serde(default)]
    pub payment_id: Option<String>,
    #[serde(default)]
    pub offer_id: Option<String>,
    /// Where the card's issuer asks the buyer to authenticate (3-D Secure), for a payment
    /// confirmed with a card entered on the page that needs it.
    #[serde(default)]
    pub payment_authentication_url: Option<String>,
}

/// Whether a payment started from a checkout session (`GET /account/checkout/payment-start/{id}`,
/// `getCheckoutPaymentStart`): Payments recorded one, recorded none, or cannot yet tell.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq)]
#[serde(tag = "state", rename_all = "kebab-case")]
pub enum PaymentStart {
    NotStarted,
    Ambiguous,
    Recorded {
        #[serde(rename = "paymentId")]
        payment_id: String,
    },
}

#[derive(Deserialize)]
struct Items<T> {
    items: Vec<T>,
}

const CHECKOUT_SESSIONS: &str = "/api/marketplace/account/checkout-sessions";

/// The buy checkout page's calls: the session and what the page reads with it, its review writes
/// (shipping option, address, authenticity check, the fulfillment preview) and Pay now.
pub trait CheckoutSessions {
    async fn checkout_session(&self, id: &str) -> Result<CheckoutSession, ApiError>;
    async fn wallet(&self) -> Result<Wallet, ApiError>;
    async fn checkout_addresses(&self) -> Result<Vec<SavedAddress>, ApiError>;
    async fn checkout_instruments(&self) -> Result<Vec<SavedInstrument>, ApiError>;
    /// Payments' quote for paying `amount`, `credit` of it from the wallet, by `method`.
    async fn payment_preview(&self, amount: &str, currency: &str, credit: &str, method: &str)
    -> Result<PaymentPreview, ApiError>;
    async fn select_shipping_option(&self, id: &str, option: &str) -> Result<Option<Receipt>, ApiError>;
    async fn select_shipping_address(&self, id: &str, address: &SessionAddress) -> Result<Option<Receipt>, ApiError>;
    async fn select_authenticity_check(&self, id: &str, selected: bool, quote: Option<&str>)
    -> Result<Option<Receipt>, ApiError>;
    async fn record_fulfillment_preview(
        &self,
        id: &str,
        option: &str,
        address: &SessionAddress,
    ) -> Result<Option<Receipt>, ApiError>;
    /// Pay now (`POST ../confirm`): what it started and the receipt the next read waits for. The
    /// buyer's address goes with it, as with the page's contact read, so Auth's per-address limit on
    /// a guest's own contact counts each buyer apart.
    async fn confirm_checkout(
        &self,
        id: &str,
        body: &ConfirmBody,
        client: Option<corten::ClientIp>,
    ) -> Result<(Confirmed, Option<Receipt>), ConfirmRefusal>;
    /// Cancel a session that ordered nothing, which releases the stock it holds
    /// (`POST /account/checkout-sessions/{id}/cancel`). Sent again it changes nothing.
    async fn cancel_checkout(&self, id: &str) -> Result<Option<Receipt>, ApiError>;
    /// A started payment's amount and status (`GET /account/checkout-payment-summaries/{id}`).
    async fn checkout_payment_summary(&self, payment: &str) -> Result<PaymentSummary, ApiError>;
    /// Whether Payments recorded a payment for the session (`getCheckoutPaymentStart`).
    async fn checkout_payment_start(&self, id: &str) -> Result<PaymentStart, ApiError>;
}

/// A started payment as the checkout shows it (`CheckoutPaymentSummaryRow`).
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(default)]
pub struct PaymentSummary {
    pub payment_id: String,
    pub amount: String,
    pub currency_code: String,
    /// `pending-confirmation`, `captured`, `failed`, `cancelled` or another (pending).
    pub status: String,
    /// The part of `amount` that is the checkout fee. None for a payment from before Payments told
    /// Checkout: what it was is not known.
    pub marketplace_checkout_fee_amount: Option<String>,
}

/// One of the session's review writes, and its receipt.
async fn session_write(caller: &Caller<'_>, id: &str, path: &str, body: serde_json::Value) -> Result<Option<Receipt>, ApiError> {
    let req = caller.request(Method::POST, &format!("{CHECKOUT_SESSIONS}/{}/{path}", segment(id)), CHECKOUT).json(&body);
    let (_, receipt): (serde_json::Value, _) = caller.write(req).await?;
    Ok(receipt)
}

impl CheckoutSessions for Caller<'_> {
    async fn checkout_session(&self, id: &str) -> Result<CheckoutSession, ApiError> {
        self.read(&format!("{CHECKOUT_SESSIONS}/{}", segment(id)), CHECKOUT).await
    }

    async fn checkout_payment_summary(&self, payment: &str) -> Result<PaymentSummary, ApiError> {
        self.read(&format!("/api/marketplace/account/checkout-payment-summaries/{}", segment(payment)), CHECKOUT).await
    }

    async fn checkout_payment_start(&self, id: &str) -> Result<PaymentStart, ApiError> {
        self.read(&format!("/api/marketplace/account/checkout/payment-start/{}", segment(id)), "payments").await
    }

    async fn wallet(&self) -> Result<Wallet, ApiError> {
        self.read("/api/settlement/wallet", "settlement").await
    }

    async fn checkout_addresses(&self) -> Result<Vec<SavedAddress>, ApiError> {
        let body: Items<SavedAddress> = self.read("/api/marketplace/account/sell-list/ship-from-addresses", CHECKOUT).await?;
        Ok(body.items)
    }

    async fn checkout_instruments(&self) -> Result<Vec<SavedInstrument>, ApiError> {
        let body: Items<SavedInstrument> = self.read("/api/marketplace/account/checkout-payment-affordances", CHECKOUT).await?;
        Ok(body.items)
    }

    async fn payment_preview(
        &self,
        amount: &str,
        currency: &str,
        credit: &str,
        method: &str,
    ) -> Result<PaymentPreview, ApiError> {
        let path = format!(
            "/api/marketplace/account/checkout/preview-status?amount={}&currencyCode={}&requestedBalanceCreditAmount={}&paymentMethodCategory={}",
            segment(amount),
            segment(currency),
            segment(credit),
            segment(method)
        );
        self.read(&path, "payments").await
    }

    async fn select_shipping_option(&self, id: &str, option: &str) -> Result<Option<Receipt>, ApiError> {
        session_write(self, id, "shipping-option", serde_json::json!({ "shippingOption": option })).await
    }

    async fn select_shipping_address(&self, id: &str, address: &SessionAddress) -> Result<Option<Receipt>, ApiError> {
        session_write(self, id, "shipping-address", serde_json::json!({ "shippingAddress": address })).await
    }

    async fn select_authenticity_check(
        &self,
        id: &str,
        selected: bool,
        quote: Option<&str>,
    ) -> Result<Option<Receipt>, ApiError> {
        let body = serde_json::json!({ "selected": selected, "quoteFingerprint": quote });
        session_write(self, id, "authenticity-check-opt-in", body).await
    }

    async fn record_fulfillment_preview(
        &self,
        id: &str,
        option: &str,
        address: &SessionAddress,
    ) -> Result<Option<Receipt>, ApiError> {
        let body = serde_json::json!({ "shippingOption": option, "shippingAddress": address });
        session_write(self, id, "fulfillment-preview", body).await
    }

    async fn cancel_checkout(&self, id: &str) -> Result<Option<Receipt>, ApiError> {
        session_write(self, id, "cancel", serde_json::json!({})).await
    }

    async fn confirm_checkout(
        &self,
        id: &str,
        body: &ConfirmBody,
        client: Option<corten::ClientIp>,
    ) -> Result<(Confirmed, Option<Receipt>), ConfirmRefusal> {
        // Confirm creates the orders and starts the payment with the provider, which can take longer
        // than the client's 10 s; cutting it off leaves orders without a payment. marketplace's
        // action sets no timeout on this write.
        let req = self
            .request(Method::POST, &format!("{CHECKOUT_SESSIONS}/{}/confirm", segment(id)), CHECKOUT)
            .timeout(CONFIRM_TIMEOUT)
            .json(body);
        let res = from_visitor(req, client).send().await.map_err(ApiError::from)?;
        let status = StatusCode::from_u16(res.status().as_u16()).unwrap_or(StatusCode::BAD_GATEWAY);
        if status.is_success() {
            let receipt = Receipt::from_response(res.headers());
            return Ok((res.json().await.map_err(ApiError::from)?, receipt));
        }
        let body: serde_json::Value = res.json().await.unwrap_or_default();
        let error = &body["error"];
        let message = error["message"].as_str().unwrap_or_default().to_owned();
        let code = error["code"].as_str().filter(|c| !c.is_empty()).map(str::to_owned);
        let started = match (status, code.as_deref()) {
            (StatusCode::CONFLICT, Some("payment_start_pending")) => payment_start_receipt(&body),
            (StatusCode::CONFLICT, Some("payment_quote_required" | "fee_quote_stale")) => quote_refresh_receipt(&body),
            _ => None,
        };
        let short = serde_json::from_value(body["unavailableLines"].clone()).unwrap_or_default();
        Err(ConfirmRefusal { error: ApiError::Status { status, code, message }, started, short })
    }
}

/// Why Pay now started nothing: the API's refusal, and for `payment_start_pending` or a quote
/// refresh the receipt of the writes Confirm made before it stopped (a guest's choices among them),
/// and for `checkout_reservation_unavailable` the lines whose seller no longer has enough stock.
#[derive(Debug)]
pub struct ConfirmRefusal {
    pub error: ApiError,
    pub started: Option<Receipt>,
    pub short: Vec<ShortLine>,
}

/// A line Checkout could not hold stock for (`unavailableLines`). Its `reason` always says another
/// buyer reserved it, but Inventory only knows there is not enough left, so it is not read.
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ShortLine {
    pub line_key: String,
    pub item_title: String,
}

impl From<ApiError> for ConfirmRefusal {
    fn from(error: ApiError) -> Self {
        ConfirmRefusal { error, started: None, short: Vec::new() }
    }
}

/// The receipt a `payment_start_pending` refusal carries in its body (`commitPositions`), kept to
/// its Checkout and Ordering sources and without its `commitPosition`, as marketplace's action reads
/// it (`paymentStartRetryFreshWriteSource`), so the page waits for the order before it is read.
fn payment_start_receipt(body: &serde_json::Value) -> Option<Receipt> {
    let sources: Vec<&serde_json::Value> = body["commitPositions"]
        .as_array()?
        .iter()
        .filter(|source| matches!(source["sourceContextName"].as_str(), Some("checkout" | "ordering")))
        .collect();
    if sources.is_empty() {
        return None;
    }
    let sources = serde_json::value::RawValue::from_string(serde_json::to_string(&sources).ok()?).ok()?;
    Receipt::of_metadata(None, &sources)
}

/// The receipt a quote-refresh refusal (`payment_quote_required`, `fee_quote_stale`) carries in its
/// body (`commitPosition`, `commitPositions`), read whole as marketplace's action reads it
/// (`visibleFreshWriteSource`): a guest's choices are written by Confirm itself, so the refreshed
/// page waits for them.
fn quote_refresh_receipt(body: &serde_json::Value) -> Option<Receipt> {
    let sources = match body["commitPositions"].as_array() {
        Some(sources) => serde_json::to_string(sources).ok()?,
        None => "[]".to_owned(),
    };
    let sources = serde_json::value::RawValue::from_string(sources).ok()?;
    Receipt::of_metadata(body["commitPosition"].as_str(), &sources)
}

/// How long Pay now waits for Confirm (`confirm_checkout`).
const CONFIRM_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(120);

const DISCOVERY: &str = "discovery";
const PRICING: &str = "pricing";
const ROLLUPS: &str = "/api/marketplace/market-rollups";
const ITEMS: &str = "/api/marketplace/items";

/// An item page's read (`GET /api/marketplace/items/{id}`, `DiscoveryItemDetail` in
/// bounded-contexts/discovery/support/client-support/contracts.ts), the fields the page reads. The
/// listings and offers come in the order the Discovery API ranks them (chase-sets/chase-sets#10559): the first
/// listing a buyer can buy is the best available one, the first offer the best.
#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct Item {
    pub catalog_item_id: String,
    pub slug: Option<String>,
    pub language_code: Option<String>,
    pub title: String,
    pub subtitle: Option<String>,
    pub description: Option<String>,
    pub blueprint: Option<Blueprint>,
    /// `active` or not.
    pub status: String,
    #[serde(default)]
    pub field_values: Vec<FieldValue>,
    #[serde(default)]
    pub categories: Vec<Category>,
    #[serde(default)]
    pub tags: Vec<String>,
    #[serde(default)]
    pub image_urls: Vec<String>,
    #[serde(default)]
    pub product_asset_sets: Vec<AssetSet>,
    pub image_fallback: Option<ImageFallback>,
    pub product_schema: Option<Schema>,
    pub updated_at: String,
    pub market_summary: Option<MarketSummary>,
    #[serde(default)]
    pub market_listings: Vec<Listing>,
    #[serde(default)]
    pub offer_demand_matches: Vec<Offer>,
    #[serde(default)]
    pub market_products: Vec<MarketProduct>,
    /// Listings of the item's products that `market_listings` leaves out.
    #[serde(default)]
    pub market_product_listings: Vec<Listing>,
    /// What comes in the product, as far as the catalog has it.
    #[serde(default, deserialize_with = "content_lines")]
    pub contents: Vec<ContentLine>,
    /// The products it comes in.
    #[serde(default, deserialize_with = "content_lines")]
    pub included_in: Vec<ContentLine>,
}

/// One thing in a product (`DiscoveryProductContentLine`). The list may be incomplete: the catalog does not
/// record whether it is.
#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct ContentLine {
    /// The options the line is about, or none when it is true of every version of the product.
    #[serde(default)]
    pub container_selected_options: Option<Vec<serde_json::Value>>,
    /// Null while nothing in the catalog is known to be it.
    pub container_item: Option<LinkedItem>,
    pub contained_item: Option<LinkedItem>,
    /// Unknown or not the same in every copy when absent.
    pub quantity: Option<u32>,
    pub inclusion_policy_id: Option<String>,
    /// How sure it is to be in there, in the catalog's words.
    pub inclusion_policy_label: Option<String>,
}

/// The lines that can be read. What is wrong with another item must not hide this one, so a line goes without its
/// pictures before it goes altogether.
fn content_lines<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Vec<ContentLine>, D::Error> {
    let lines = Option::<Vec<serde_json::Value>>::deserialize(d)?.unwrap_or_default();
    let read = lines.into_iter().filter_map(|mut line| {
        ContentLine::deserialize(&line).ok().or_else(|| {
            for end in ["container_item", "contained_item"] {
                if let Some(item) = line.get_mut(end).and_then(serde_json::Value::as_object_mut) {
                    item.remove("image_fallback");
                    item.remove("product_asset_sets");
                }
            }
            ContentLine::deserialize(line).ok()
        })
    });
    Ok(read.collect())
}

/// The item at one end of a [`ContentLine`].
#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct LinkedItem {
    /// `active` or not, as an item's own.
    pub status: String,
    #[serde(flatten)]
    pub item: SimilarItem,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct Blueprint {
    pub name: String,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Category {
    pub category_id: String,
    pub slug: String,
    pub name: String,
}

/// A catalog field's value: text, a number, localized text (`{"values": {"en": ..}}`) or a
/// reference, which `reference` resolves.
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FieldValue {
    pub field_id: String,
    pub field_name: String,
    #[serde(default)]
    pub value: serde_json::Value,
    pub reference: Option<Reference>,
}

/// A reference record and the records it relates to (an expansion is part of a series).
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Reference {
    pub reference_id: String,
    pub name: String,
    pub type_key: String,
    #[serde(default)]
    pub key: String,
    #[serde(default)]
    pub status: String,
    /// Its attributes by name, each a value of any kind.
    #[serde(default)]
    pub attributes: Attributes,
    #[serde(default)]
    pub relationships: Vec<Relationship>,
}

/// A record's attributes in the order the API sends them, as marketplace lists them
/// (`Object.entries`); serde_json's own map would sort them. Anything but an object is none.
#[derive(Clone, Debug, Default)]
pub struct Attributes(pub Vec<(String, serde_json::Value)>);

impl<'de> Deserialize<'de> for Attributes {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct Visit;
        impl<'de> serde::de::Visitor<'de> for Visit {
            type Value = Attributes;
            fn expecting(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
                f.write_str("an object of attributes")
            }
            fn visit_map<A: serde::de::MapAccess<'de>>(self, mut map: A) -> Result<Attributes, A::Error> {
                let mut entries = Vec::new();
                while let Some(entry) = map.next_entry()? {
                    entries.push(entry);
                }
                Ok(Attributes(entries))
            }
            fn visit_unit<E>(self) -> Result<Attributes, E> {
                Ok(Attributes::default())
            }
            fn visit_seq<A: serde::de::SeqAccess<'de>>(self, mut seq: A) -> Result<Attributes, A::Error> {
                while seq.next_element::<serde::de::IgnoredAny>()?.is_some() {}
                Ok(Attributes::default())
            }
            fn visit_str<E>(self, _: &str) -> Result<Attributes, E> {
                Ok(Attributes::default())
            }
            fn visit_bool<E>(self, _: bool) -> Result<Attributes, E> {
                Ok(Attributes::default())
            }
            fn visit_i64<E>(self, _: i64) -> Result<Attributes, E> {
                Ok(Attributes::default())
            }
            fn visit_u64<E>(self, _: u64) -> Result<Attributes, E> {
                Ok(Attributes::default())
            }
            fn visit_f64<E>(self, _: f64) -> Result<Attributes, E> {
                Ok(Attributes::default())
            }
        }
        deserializer.deserialize_any(Visit)
    }
}

impl Serialize for Attributes {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        use serde::ser::SerializeMap;
        let mut map = serializer.serialize_map(Some(self.0.len()))?;
        for (key, value) in &self.0 {
            map.serialize_entry(key, value)?;
        }
        map.end()
    }
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Relationship {
    pub relationship_type: String,
    #[serde(default)]
    pub reference_id: String,
    pub reference: Option<Reference>,
}

/// A product picture's renditions (`DiscoveryProductAssetSet`).
#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct AssetSet {
    #[serde(rename = "sourcePolicy", skip_serializing)]
    pub source_policy: Option<platform::catalog_art::SourcePolicy>,
    #[serde(default)]
    pub variants: Vec<AssetVariant>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AssetVariant {
    /// `thumbnail`, `catalog-detail` or `source`.
    pub role: String,
    pub density: u8,
    pub width: u32,
    pub height: u32,
    pub public_url: String,
}

/// The picture an item without one shows (a card back), and whether it stays (`permanent`).
#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct ImageFallback {
    pub url: String,
    pub alt: String,
    pub usage: String,
    /// Its renditions by size (`thumbnail`, `card`, `detail`).
    #[serde(default)]
    pub variants: BTreeMap<String, FallbackVariant>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FallbackVariant {
    pub one_x: Option<String>,
    pub two_x: Option<String>,
}

/// What makes a product of the item (`ProductSchema`): its dimensions, in the order a product
/// id names them.
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Schema {
    pub dimensions: Vec<Dimension>,
    pub canonical_dimension_order: Vec<DimensionRef>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DimensionRef {
    pub dimension_id: String,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Dimension {
    pub dimension_id: String,
    pub dimension_name: String,
    /// `ordered`, `numeric` or `unordered`; Inventory's catalog item read leaves it out.
    #[serde(default)]
    pub value_kind: String,
    #[serde(default)]
    pub required: bool,
    /// The selections under which the dimension applies (a grade only for a graded card).
    #[serde(default)]
    pub applies_when: Vec<Clause>,
    pub allowed_options: Vec<DimensionOption>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Clause {
    pub dimension_id: String,
    pub option_ids: Vec<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DimensionOption {
    pub option_id: String,
    pub code: String,
    pub label: Option<String>,
    #[serde(default)]
    pub display_order: i64,
    pub numeric_value: Option<f64>,
    /// The selections under which the option applies; empty when it always does.
    #[serde(default)]
    pub applies_when: Vec<Clause>,
}

/// One dimension's option, as a listing or an offer names its product.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Selected {
    pub dimension_id: String,
    pub option_id: String,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct MarketSummary {
    pub lowest_price_amount: Option<String>,
    pub lowest_price_currency_code: Option<String>,
    pub active_listing_count: u64,
    pub total_visible_quantity: u64,
}

/// `DiscoveryMarketListing`, the fields the page reads.
#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct Listing {
    pub listing_id: String,
    /// Presentation only. Discovery never supplies the seller gallery.
    #[serde(skip)]
    pub evidence: Option<std::sync::Arc<PublicEvidence>>,
    /// Read the certificate with its listing. Photo and certificate changes don't
    /// advance the commercial stream version in the two public projections.
    #[serde(skip_serializing)]
    pub graded_card: Option<GradedCard>,
    pub account_id: String,
    pub catalog_catalog_item_id: String,
    pub product_id: String,
    #[serde(default)]
    pub selected_options: Vec<Selected>,
    pub product_summary: Option<String>,
    pub price_amount: String,
    pub price_currency_code: Option<String>,
    pub quantity_cap: Option<u64>,
    pub visible_quantity: Option<u64>,
    pub max_units_per_order: Option<u64>,
    pub max_units_per_day: Option<u64>,
    pub max_units_per_customer_account: Option<u64>,
    pub seller_slug: Option<String>,
    pub seller_display_name: Option<String>,
    pub seller_average_rating: Option<String>,
    #[serde(default)]
    pub seller_review_count: u64,
    /// The seller's account badges (`trusted-seller`, `founding-account`, ...); the item page shows the
    /// first two.
    #[serde(default)]
    pub seller_badges: Vec<String>,
    /// A founding account's number, when it has one.
    pub seller_founder_number: Option<u32>,
    /// `active` or not; only an active listing is bought (`findSelectedListingForAction`).
    #[serde(default)]
    pub status: String,
    pub listing_stream_version: Option<u64>,
    /// The seller is temporarily at capacity: the listing shows, but cannot be bought now.
    #[serde(default)]
    pub seller_at_capacity: bool,
}

/// A product of the item and its lowest listing (`market_products`), which Buy best match buys.
#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct MarketProduct {
    pub product_id: String,
    pub lowest_listing_id: Option<String>,
}

/// `DiscoveryOffer`, the fields the page reads.
#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct Offer {
    pub offer_id: String,
    pub buyer_account_id: String,
    pub catalog_catalog_item_id: String,
    pub product_id: String,
    #[serde(default)]
    pub selected_options: Vec<Selected>,
    pub product_summary: Option<String>,
    pub price_amount: String,
    pub price_currency_code: Option<String>,
    pub quantity_requested: u64,
    /// `submitted` while sellers may take it.
    #[serde(default)]
    pub status: Option<String>,
    pub buyer_slug: Option<String>,
    pub buyer_display_name: Option<String>,
    pub buyer_average_rating: Option<String>,
    #[serde(default)]
    pub buyer_review_count: u64,
}

/// The item page's calls.
pub trait Discovery {
    /// The item by its slug or its id; `None` when the API has no such item.
    async fn item(&self, id: &str) -> Result<Option<Item>, ApiError>;
    /// What the page shows a seller who may list (`SellerOverlay`), with the seller's own listing
    /// `selected` when the address names one (`selectedListingId`).
    async fn seller_overlay(&self, id: &str, selected: Option<&str>) -> Result<SellerOverlay, ApiError>;
    /// Items like the item, by its slug or its id (`GET /api/marketplace/items/{id}/similar`).
    async fn similar(&self, id: &str) -> Result<Vec<SimilarItem>, ApiError>;
    /// A listing's public page by its slug (or an old one); `None` when there is none.
    async fn public_listing(&self, slug: &str) -> Result<Option<PublicListing>, ApiError>;
    /// An account's public page by its slug (or an old one, or its id), with the page of reviews
    /// `query` asks for (`limit`, `offset`, `role`); `None` when there is none.
    async fn public_account(&self, slug: &str, query: &str) -> Result<Option<PublicAccount>, ApiError>;
}

/// One public page a sitemap lists (`DiscoverySitemapUrl`): its path on marketplace and when it
/// last changed.
#[derive(Debug, Deserialize)]
pub struct SitemapEntry {
    pub path: String,
    #[serde(default)]
    pub updated_at: Option<String>,
}

#[derive(Deserialize)]
struct SitemapEntries {
    #[serde(default)]
    items: Vec<SitemapEntry>,
}

/// Discovery's public pages for the sitemaps, read for no one in particular.
pub trait Sitemaps {
    /// How many public pages there are of each kind (`GET /api/marketplace/sitemap-entity-counts`):
    /// `items`, `categories`, `sellers`, `listings` and `sets`.
    async fn sitemap_counts(&self) -> Result<BTreeMap<String, u64>, ApiError>;
    /// The `page`th page of a kind's (`GET /api/marketplace/sitemap-entities/{kind}/{page}`).
    async fn sitemap_entries(&self, kind: &str, page: u64) -> Result<Vec<SitemapEntry>, ApiError>;
}

impl Sitemaps for Caller<'_> {
    async fn sitemap_counts(&self) -> Result<BTreeMap<String, u64>, ApiError> {
        self.read("/api/marketplace/sitemap-entity-counts", DISCOVERY).await
    }

    async fn sitemap_entries(&self, kind: &str, page: u64) -> Result<Vec<SitemapEntry>, ApiError> {
        let path = format!("/api/marketplace/sitemap-entities/{}/{page}", segment(kind));
        Ok(self.read::<SitemapEntries>(&path, DISCOVERY).await?.items)
    }
}

/// Pricing's market rollups for a product, which the Sales tab shows.
pub trait MarketHistory {
    /// The product's market stats (`ProductMarketStatsSnapshotResponse`).
    async fn market_stats(&self, item_id: &str, product_id: &str) -> Result<MarketStats, ApiError>;
    /// The product's sale prices in `currency` from `from` to `to` (`YYYY-MM-DD`), one point a
    /// `granularity` (`daily`, `weekly` or `monthly`).
    async fn rollup_series(
        &self,
        item_id: &str,
        product_id: &str,
        currency: &str,
        window: &SeriesWindow,
    ) -> Result<Vec<RollupPoint>, ApiError>;
}

/// The days a series covers and its granularity.
pub struct SeriesWindow {
    pub from: String,
    pub to: String,
    pub granularity: &'static str,
}

impl MarketHistory for Caller<'_> {
    async fn market_stats(&self, item_id: &str, product_id: &str) -> Result<MarketStats, ApiError> {
        self.read(&format!("{ROLLUPS}/{}/{}/stats", segment(item_id), segment(product_id)), PRICING).await
    }

    async fn rollup_series(
        &self,
        item_id: &str,
        product_id: &str,
        currency: &str,
        window: &SeriesWindow,
    ) -> Result<Vec<RollupPoint>, ApiError> {
        let path = format!(
            "{ROLLUPS}/{}/{}/series?from={}&to={}&currencyCode={}&granularity={}",
            segment(item_id),
            segment(product_id),
            segment(&window.from),
            segment(&window.to),
            segment(currency),
            window.granularity,
        );
        Ok(self.read::<RollupSeries>(&path, PRICING).await?.items)
    }
}

/// `ProductMarketStatsSnapshotResponse`, the fields the Sales tab reads.
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MarketStats {
    /// One for each currency the product has sold in.
    #[serde(default)]
    pub aggregates: Vec<MarketAggregate>,
    pub market_state: Option<MarketState>,
    pub stat_hygiene: Option<StatHygiene>,
    pub display_policy: Option<DisplayPolicy>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MarketAggregate {
    pub currency_code: String,
    pub last_sold_at: Option<String>,
    pub last_sold_price_amount: Option<String>,
    pub median_price30d: Option<String>,
    #[serde(default)]
    pub volume30d: u64,
    #[serde(default)]
    pub trade_count30d: u64,
    pub median_price90d: Option<String>,
    #[serde(default)]
    pub volume90d: u64,
    #[serde(default)]
    pub trade_count90d: u64,
}

/// The product's market today: its lowest ask, highest bid and the spread between them.
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MarketState {
    pub min_ask_amount: Option<String>,
    pub max_bid_amount: Option<String>,
    pub spread_amount: Option<String>,
}

/// Fewer sales than this in a window and its median is not shown.
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StatHygiene {
    pub minimum_trade_sample: u64,
}

/// Pricing's display policy: whether verified sales are marked on the chart.
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DisplayPolicy {
    pub show_verified_markers: bool,
}

/// A day's (or a week's, or a month's) sales (`ProductRollupSeriesPoint`).
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RollupPoint {
    /// The period's first day, `YYYY-MM-DD`.
    pub day: String,
    pub last_price_amount: Option<String>,
    pub min_price_amount: Option<String>,
    pub max_price_amount: Option<String>,
    #[serde(default)]
    pub verified_trade_count: u64,
}

#[derive(Deserialize)]
struct RollupSeries {
    #[serde(default)]
    items: Vec<RollupPoint>,
}

/// An item like the page's (`DiscoverySimilarItem`), the fields its card shows.
#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct SimilarItem {
    pub catalog_item_id: String,
    #[serde(default)]
    pub slug: String,
    pub title: String,
    pub subtitle: Option<String>,
    /// Which printing of a card it is. Absent for anything else, and from an older API.
    #[serde(default)]
    pub card_variant: Option<String>,
    #[serde(default)]
    pub image_urls: Vec<String>,
    #[serde(default)]
    pub product_asset_sets: Vec<AssetSet>,
    pub image_fallback: Option<ImageFallback>,
}

impl SimilarItem {
    /// Its printing, unless its subtitle says it.
    pub fn printing(&self) -> Option<&str> {
        crate::printing::unsaid(self.card_variant.as_deref(), self.subtitle.as_deref())
    }
}

/// `DiscoverySimilarItemsResponse`, the part the page reads.
#[derive(Deserialize)]
struct SimilarItems {
    #[serde(default)]
    items: Vec<SimilarItem>,
}

impl Discovery for Caller<'_> {
    async fn item(&self, id: &str) -> Result<Option<Item>, ApiError> {
        match self.read(&format!("{ITEMS}/{}", segment(id)), DISCOVERY).await {
            Ok(item) => Ok(Some(item)),
            Err(error) if error.status() == Some(StatusCode::NOT_FOUND) => Ok(None),
            Err(error) => Err(error),
        }
    }

    async fn seller_overlay(&self, id: &str, selected: Option<&str>) -> Result<SellerOverlay, ApiError> {
        let query = selected.map(|listing| format!("?selectedListingId={}", segment(listing))).unwrap_or_default();
        self.read(&format!("{ITEMS}/{}/seller-overlay{query}", segment(id)), DISCOVERY).await
    }

    async fn similar(&self, id: &str) -> Result<Vec<SimilarItem>, ApiError> {
        Ok(self.read::<SimilarItems>(&format!("{ITEMS}/{}/similar", segment(id)), DISCOVERY).await?.items)
    }

    async fn public_listing(&self, slug: &str) -> Result<Option<PublicListing>, ApiError> {
        match self.read(&format!("/api/marketplace/listings/{}", segment(slug)), DISCOVERY).await {
            Ok(listing) => Ok(Some(listing)),
            Err(error) if error.status() == Some(StatusCode::NOT_FOUND) => Ok(None),
            Err(error) => Err(error),
        }
    }

    async fn public_account(&self, slug: &str, query: &str) -> Result<Option<PublicAccount>, ApiError> {
        match self.read(&format!("/api/marketplace/accounts/{}?{query}", segment(slug)), DISCOVERY).await {
            Ok(account) => Ok(Some(account)),
            Err(error) if error.status() == Some(StatusCode::NOT_FOUND) => Ok(None),
            Err(error) => Err(error),
        }
    }
}

/// An account's public page (`GET /api/marketplace/accounts/{slug}`, `DiscoveryPublicAccount`), the
/// fields the page reads. A suspended or closed account (`status` other than `active`) comes
/// without its listings, reviews or reputation.
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(default)]
pub struct PublicAccount {
    pub account_id: String,
    pub account_slug: String,
    pub account_display_name: Option<String>,
    pub status: String,
    pub created_at: Option<String>,
    /// Every active listing; `None` when only a bounded count was asked for and there are more.
    pub active_listing_count: Option<u64>,
    pub badges: Vec<String>,
    pub founder_number: Option<u32>,
    pub average_rating_as_seller: Option<String>,
    pub review_count_as_seller: u64,
    pub rating_count_as_seller: u64,
    pub rating_1_count_as_seller: u64,
    pub rating_2_count_as_seller: u64,
    pub rating_3_count_as_seller: u64,
    pub rating_4_count_as_seller: u64,
    pub rating_5_count_as_seller: u64,
    pub average_rating_as_buyer: Option<String>,
    pub review_count_as_buyer: u64,
    pub rating_count_as_buyer: u64,
    pub rating_1_count_as_buyer: u64,
    pub rating_2_count_as_buyer: u64,
    pub rating_3_count_as_buyer: u64,
    pub rating_4_count_as_buyer: u64,
    pub rating_5_count_as_buyer: u64,
    pub reviews: AccountReviews,
    /// A page of the active listings.
    pub listings: Vec<AccountListing>,
    /// Where the next page of listings starts; `None` on the last.
    pub next_listing_cursor: Option<String>,
}

/// A page of an account's reviews, and how many there are in all.
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(default)]
pub struct AccountReviews {
    pub items: Vec<AccountReview>,
    pub total: u64,
}

/// A review of the account (`DiscoveryPublicAccountReview`), with how it counts toward the rating.
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(default)]
pub struct AccountReview {
    pub review_id: String,
    pub author_display_name: Option<String>,
    /// `buyer` (a review of the account as a seller) or `seller`.
    pub author_role: String,
    pub rating: u8,
    pub feedback: Option<String>,
    /// `included` or `context-only`; none for a review from before scoring.
    pub scoring_disposition: Option<String>,
    pub disposition_reason_code: Option<String>,
    pub resolution_context: Option<String>,
    pub remedy_kind: Option<String>,
    pub submitted_at: Option<String>,
    pub updated_at: Option<String>,
    pub reply_feedback: Option<String>,
    pub reply_status: Option<String>,
}

/// One of the account's active listings, the fields its card shows.
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(default)]
pub struct AccountListing {
    pub listing_id: String,
    pub listing_slug: String,
    pub catalog_catalog_item_id: String,
    pub catalog_item_slug: Option<String>,
    pub item_title: Option<String>,
    pub card_variant: Option<String>,
    pub product_summary: Option<String>,
    pub ship_from_code: Option<String>,
    pub price_amount: String,
    pub price_currency_code: Option<String>,
    pub visible_quantity: u64,
    pub max_units_per_order: Option<u64>,
    pub max_units_per_day: Option<u64>,
    pub max_units_per_customer_account: Option<u64>,
}

/// A seller's buyer-facing chips (`SellerBehavioralMetricsChips`): each is `true` only when its
/// rate is confidently good and past the threshold, and `null` otherwise.
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct MetricsChips {
    pub ships_on_time: Option<bool>,
    pub low_cancellation_rate: Option<bool>,
    pub low_dispute_rate: Option<bool>,
}

/// A listing's public page (`GET /api/marketplace/listings/{slug}`, `DiscoveryPublicListing`):
/// the listing as the item page reads one, and what its own page adds.
#[derive(Clone, Debug, Deserialize)]
pub struct PublicListing {
    #[serde(flatten)]
    pub listing: Listing,
    pub listing_slug: String,
    pub catalog_item_slug: Option<String>,
    pub item_title: Option<String>,
    pub item_subtitle: Option<String>,
    /// Which printing of a card it is, as in [`SimilarItem`].
    #[serde(default)]
    pub card_variant: Option<String>,
    pub ship_from_code: Option<String>,
    #[serde(default)]
    pub shipping_allowance_percentage_bps: u64,
    /// `available` or `unavailable` (the seller is away).
    pub seller_listing_availability_status: Option<String>,
    /// When an away seller's listings return; `None` for an indefinite away.
    pub seller_available_again_at: Option<String>,
    /// The listing's eligible, live Google Shopping feed row
    /// (`DiscoveryGoogleShoppingStructuredDataPayload`), which its Product JSON-LD is written
    /// from. Kept as JSON: a payload of an unexpected shape writes no structured data rather than
    /// failing the page.
    pub google_shopping_structured_data_payload: Option<serde_json::Value>,
}

/// A page of search results (`GET /api/marketplace/items?..`, `DiscoverySearchResponse`), the
/// fields the search page reads.
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchResults {
    #[serde(default)]
    pub items: Vec<SearchItem>,
    #[serde(default)]
    pub facets: Vec<Facet>,
    #[serde(default, rename = "category_counts")]
    pub category_counts: Vec<CategoryCount>,
    /// Asked for with `includeTotal` (a first page).
    pub total: Option<u64>,
    pub next_cursor: Option<String>,
    /// A page after a cursor the API no longer takes (the results changed): this is a first page.
    #[serde(default)]
    pub cursor_restarted: bool,
    /// `lexical`, `corrected` (close spellings) or `rescue` (closest matches).
    pub retrieval_mode: Option<String>,
    pub lexical_count: Option<u64>,
    /// Filters the API read from the words, which the page applies with a redirect.
    pub interpretation: Option<Interpretation>,
    /// The normalized words' SHA-256 and the result set's opaque key, which the analytics of a
    /// result's click carry (`search_result_selected`).
    pub query_hash: Option<String>,
    pub result_set_key: Option<String>,
}

impl SearchResults {
    /// The analytics keys, empty when the API sent none (a click then sends nothing).
    pub fn keys(&self) -> (&str, &str) {
        (self.query_hash.as_deref().unwrap_or_default(), self.result_set_key.as_deref().unwrap_or_default())
    }
}

/// A result (`DiscoverySearchItem`): its card's fields, its language, badges and market.
#[derive(Clone, Debug, Deserialize)]
pub struct SearchItem {
    #[serde(flatten)]
    pub card: SimilarItem,
    pub language_code: Option<String>,
    #[serde(default)]
    pub display_badges: Vec<DisplayBadge>,
    pub market_summary: Option<SearchMarket>,
}

#[derive(Clone, Debug, Deserialize)]
pub struct DisplayBadge {
    #[serde(default)]
    pub kind: String,
    #[serde(default)]
    pub label: String,
}

/// A result's market: its lowest listed price and how many listings are active.
#[derive(Clone, Debug, Deserialize)]
pub struct SearchMarket {
    pub lowest_price_amount: Option<String>,
    pub lowest_price_currency_code: Option<String>,
    #[serde(default)]
    pub active_listing_count: u64,
}

/// A filter the results can be narrowed by (`DiscoveryFacetGroup`): a field, a reference or a
/// product dimension, and its values with their counts.
#[derive(Clone, Debug, Deserialize)]
pub struct Facet {
    pub id: String,
    pub kind: String,
    pub label: String,
    #[serde(default)]
    pub values: Vec<FacetValue>,
}

#[derive(Clone, Debug, Deserialize)]
pub struct FacetValue {
    pub id: String,
    pub label: String,
    #[serde(default)]
    pub count: u64,
    #[serde(default)]
    pub selected: bool,
}

#[derive(Clone, Debug, Deserialize)]
pub struct CategoryCount {
    pub slug: String,
    #[serde(default)]
    pub count: u64,
}

/// What the API read from the search's words (`DiscoverySearchInterpretation`): the words left,
/// and each filter it applied.
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Interpretation {
    pub remaining_query: String,
    #[serde(default)]
    pub applied: Vec<Applied>,
}

/// One applied filter: `param` is `language` (with `language`) or a filter's key such as
/// `dimension.<id>` (with `optionId`).
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Applied {
    pub param: String,
    pub option_id: Option<String>,
    pub language: Option<String>,
}

/// A category (`DiscoveryCategoryItem`), the fields search reads.
#[derive(Clone, Debug, Deserialize)]
pub struct SearchCategory {
    pub category_id: String,
    pub slug: String,
    pub name: String,
    pub key: Option<String>,
    pub description: Option<String>,
    #[serde(default)]
    pub item_count: u64,
    /// The home page features the first four by this order.
    #[serde(default)]
    pub display_order: i64,
    /// The category it is under.
    pub parent_category_id: Option<String>,
    /// That category's name, which the list may not have: it leaves out one with no items.
    pub parent_category: Option<ParentCategory>,
}

/// The category another is under, by its name.
#[derive(Clone, Debug, Deserialize)]
pub struct ParentCategory {
    pub name: String,
}

#[derive(Deserialize)]
struct Categories {
    #[serde(default)]
    items: Vec<SearchCategory>,
}

/// What adding a search's results to the buy cart would add (`DiscoveryBulkCartPreview`): the
/// lines it can add, each a product the result names in full, and the results it skips until
/// their options are chosen. Over `limit` matches, nothing is added.
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BulkCartPreview {
    pub total_matches: Option<u64>,
    pub eligible_count: u64,
    pub skipped_count: u64,
    pub over_limit: bool,
    pub limit: u64,
    #[serde(default)]
    pub lines: Vec<BulkCartLine>,
    #[serde(default)]
    pub skipped_items: Vec<BulkCartSkipped>,
}

/// A line the bulk add sends, as the preview gives it.
#[derive(Clone, Debug, Deserialize)]
pub struct BulkCartLine {
    pub catalog_item_id: String,
    pub product_id: String,
    pub title: String,
    pub subtitle: Option<String>,
    #[serde(default)]
    pub card_variant: Option<String>,
    pub image_url: Option<String>,
    pub image_srcset: Option<String>,
    pub image_loading_url: Option<String>,
    pub image_loading_alt: Option<String>,
    pub image_loading_srcset: Option<String>,
    pub product_summary: Option<String>,
    pub quantity: u64,
    #[serde(default)]
    pub selected_options: Vec<serde_json::Value>,
}

/// A reason can name just a dimension. Older previews may omit the item's identity.
#[derive(Clone, Debug, Deserialize)]
pub struct BulkCartSkipped {
    pub slug: Option<String>,
    pub title: Option<String>,
    #[serde(default)]
    pub card_variant: Option<String>,
    pub message: String,
}

#[derive(Deserialize)]
struct CardVariants {
    items: Vec<CardVariant>,
}

#[derive(Deserialize)]
struct CardVariant {
    catalog_item_id: String,
    card_variant: String,
}

/// Marketplace search's calls.
pub trait Search {
    /// A page of results; `query` is the API's query string, without the `?`.
    async fn search(&self, query: &str) -> Result<SearchResults, ApiError>;
    /// Every category.
    async fn categories(&self) -> Result<Vec<SearchCategory>, ApiError>;
    /// The category with the slug; `None` when there is none.
    async fn category(&self, slug: &str) -> Result<Option<SearchCategory>, ApiError>;
    /// The set with the slug (or an old one) and its first items; `None` when there is none.
    async fn set(&self, slug: &str, edition: Option<&str>) -> Result<Option<SetPage>, ApiError>;
    /// What adding every result of `query` (a search's query string) to the buy cart would add
    /// (`previewBulkAddSearchResults`).
    async fn bulk_cart_preview(&self, query: &str) -> Result<BulkCartPreview, ApiError>;
    /// The printings of the catalog items `ids`, by item; the API takes 1 to 250. An item with none
    /// is left out.
    async fn card_variants(&self, ids: &[&str]) -> Result<BTreeMap<String, String>, ApiError>;
}

impl Search for Caller<'_> {
    async fn search(&self, query: &str) -> Result<SearchResults, ApiError> {
        self.read(&format!("{ITEMS}?{query}"), DISCOVERY).await
    }

    async fn bulk_cart_preview(&self, query: &str) -> Result<BulkCartPreview, ApiError> {
        self.read(&format!("{ITEMS}/bulk-cart-preview?{query}"), DISCOVERY).await
    }

    async fn card_variants(&self, ids: &[&str]) -> Result<BTreeMap<String, String>, ApiError> {
        let ids = segment(&ids.join(","));
        let answer: CardVariants = self.read(&format!("{ITEMS}/card-variants?catalogItemIds={ids}"), DISCOVERY).await?;
        Ok(answer.items.into_iter().map(|item| (item.catalog_item_id, item.card_variant)).collect())
    }

    async fn categories(&self) -> Result<Vec<SearchCategory>, ApiError> {
        Ok(self.read::<Categories>("/api/marketplace/categories", DISCOVERY).await?.items)
    }

    async fn category(&self, slug: &str) -> Result<Option<SearchCategory>, ApiError> {
        match self.read(&format!("/api/marketplace/categories/{}", segment(slug)), DISCOVERY).await {
            Ok(category) => Ok(Some(category)),
            Err(error) if error.status() == Some(StatusCode::NOT_FOUND) => Ok(None),
            Err(error) => Err(error),
        }
    }

    async fn set(&self, slug: &str, edition: Option<&str>) -> Result<Option<SetPage>, ApiError> {
        let edition = edition.map(|edition| format!("?edition={}", segment(edition))).unwrap_or_default();
        match self.read(&format!("/api/marketplace/sets/{}{edition}", segment(slug)), DISCOVERY).await {
            Ok(set) => Ok(Some(set)),
            Err(error) if error.status() == Some(StatusCode::NOT_FOUND) => Ok(None),
            Err(error) => Err(error),
        }
    }
}

/// A set's page (`DiscoveryBrowseSetPage`): the set, a reference record of its type, and the
/// first of its cataloged items, as search's cards.
#[derive(Clone, Debug, Deserialize)]
pub struct SetPage {
    pub reference_record_id: String,
    pub type_key: String,
    pub slug: String,
    pub name: String,
    pub code: Option<String>,
    pub game: Option<String>,
    pub release_date: Option<String>,
    #[serde(default)]
    pub reference_card_count: Option<u64>,
    pub item_count: u64,
    /// The editions of the set, each complete in itself; none when it was printed in one alone.
    #[serde(default)]
    pub editions: Vec<SetEdition>,
    /// The edition this page is of, or None when it is of the whole set.
    #[serde(default)]
    pub edition: Option<SetEdition>,
    /// The release this set is a section of, as a gallery is; None when it is none.
    #[serde(default)]
    pub release: Option<SetRelease>,
    /// The sections of the release, whose items its own page has too.
    #[serde(default)]
    pub sections: Vec<SetSection>,
    #[serde(default)]
    pub items: Vec<SearchItem>,
}

/// The release a section is part of (`DiscoverySetRelease`).
#[derive(Clone, Debug, Deserialize)]
pub struct SetRelease {
    pub slug: String,
    pub name: String,
}

/// A gallery or the like that was printed as part of a release (`DiscoverySetSection`).
#[derive(Clone, Debug, Deserialize)]
pub struct SetSection {
    pub slug: String,
    pub name: String,
    pub item_count: u64,
}

/// One edition of a set (`DiscoverySetEdition`), and the Field values its cards are found by.
#[derive(Clone, Debug, Deserialize)]
pub struct SetEdition {
    pub key: String,
    pub name: String,
    pub item_count: u64,
    pub field_id: String,
    #[serde(default)]
    pub field_values: Vec<String>,
}

/// What the item page reads for a seller (`GET /api/marketplace/items/{id}/seller-overlay`,
/// `DiscoveryItemDetailSellerOverlay`), the fields the pilot reads: whether the account has the
/// Listing stock location quick listings ship from, and the item's offers it could fill. The API
/// answers each part only to an actor allowed it (no matches without `offers.view` and
/// `listings.view`, no stock location or selected listing without `listings.manage`). Its
/// `sellerInventoryItems` are not read: marketplace's loader passes them on, but no part of its
/// page draws them.
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SellerOverlay {
    pub has_listing_stock_location: bool,
    #[serde(default)]
    pub account_offer_matches: Vec<AccountOfferMatch>,
    /// The account's own listing of the item the address names (`selectedSellerListing`): a
    /// draft, active or paused one, which the item's own read lists only once buyers can see it.
    #[serde(default)]
    pub selected_seller_listing: Option<Listing>,
}

/// An offer of the item that one of the account's listings of its product could fill
/// (`DiscoveryAccountOfferMatch`), the fields the Sell rail reads. The API sorts them for review:
/// those it can fill first, then by price.
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(default)]
pub struct AccountOfferMatch {
    pub offer_id: String,
    pub catalog_catalog_item_id: String,
    pub product_id: String,
    pub selected_options: Vec<Selected>,
    /// `submitted`, or what it became.
    pub status: String,
    pub quantity_requested: u64,
    /// What the account's listing has for it.
    pub seller_available_quantity: u64,
    pub can_fulfill: bool,
    /// The offer is already a line of the account's Sell List.
    pub in_sell_list: bool,
}

/// The stock an account's quick listing sells (`POST /api/inventory/items/listing-stock/ensure`,
/// `InventoryEnsuredListingStock`): its snapshot, which the listing is created from.
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ListingStock {
    pub snapshot: serde_json::Value,
}

/// A created listing (`POST /api/marketplace/account/listings`): its id, the fee quote it is
/// published with, and its state. The same `listingIdOverride` sent again answers the listing as it
/// now is, so a resent form finds it already published.
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreatedListing {
    pub id: String,
    pub fee_quote_fingerprint: Option<String>,
    #[serde(default)]
    pub state: Option<CreatedListingState>,
}

/// A created listing's current state; the pilot reads only its status.
#[derive(Clone, Debug, Deserialize)]
pub struct CreatedListingState {
    pub status: String,
}

impl CreatedListing {
    /// Whether the listing is already published (a resent form): publishing it again is refused.
    pub fn is_active(&self) -> bool {
        self.state.as_ref().is_some_and(|s| s.status == "active")
    }
}

/// A guest's listing draft (`MarketplaceAnonymousListingDraftIntent`), which an account claims
/// after registering; the pilot reads only its id.
#[derive(Clone, Debug, Deserialize)]
pub struct DraftIntent {
    pub intent_id: String,
}

/// The header a guest's listing draft names its owner in (the anonymous draft cookie's value).
const ANONYMOUS_LISTING_DRAFT_HEADER: &str = "x-marketplace-anonymous-listing-draft-id";

/// A quick listing's calls: its stock, the listing, its publication, and a guest's draft.
pub trait Listings {
    /// Ensures the account's Listing stock holds `body`'s product and quantity, as one inventory
    /// attempt (applied once however often `attempt` is sent).
    async fn ensure_listing_stock(&self, attempt: &str, body: &serde_json::Value) -> Result<ListingStock, ApiError>;
    /// Creates the listing, a draft. With `listingIdOverride` in `body`, the same id sent again is
    /// the same listing.
    async fn create_listing(&self, body: &serde_json::Value) -> Result<(CreatedListing, Option<Receipt>), ApiError>;
    /// Publishes a draft with the fee quote it was created with, as the attempt the listing's id
    /// makes: the same create sent again publishes once.
    async fn publish_listing(&self, id: &str, fee_quote_fingerprint: Option<&str>) -> Result<Option<Receipt>, ApiError>;
    /// Saves a guest's listing as a draft intent owned by `guest`.
    async fn listing_draft_intent(
        &self,
        guest: &str,
        body: &serde_json::Value,
        client: Option<corten::ClientIp>,
    ) -> Result<DraftIntent, ApiError>;
}

impl Listings for Caller<'_> {
    async fn ensure_listing_stock(&self, attempt: &str, body: &serde_json::Value) -> Result<ListingStock, ApiError> {
        let req = self
            .request(Method::POST, "/api/inventory/items/listing-stock/ensure", INVENTORY)
            .header(ATTEMPT_HEADER, attempt)
            .json(body);
        Ok(self.write(req).await?.0)
    }

    async fn create_listing(&self, body: &serde_json::Value) -> Result<(CreatedListing, Option<Receipt>), ApiError> {
        let attempt = listing_attempt(body["listingIdOverride"].as_str(), "create");
        let req = self
            .request(Method::POST, "/api/marketplace/account/listings", MARKETPLACE)
            .header(IDEMPOTENCY_KEY, attempt)
            .json(body);
        self.write(req).await
    }

    async fn publish_listing(&self, id: &str, fee_quote_fingerprint: Option<&str>) -> Result<Option<Receipt>, ApiError> {
        let body = serde_json::json!({ "feeQuoteFingerprint": fee_quote_fingerprint });
        let path = format!("/api/marketplace/account/listings/{}/publish", segment(id));
        let req = self
            .request(Method::POST, &path, MARKETPLACE)
            .header(IDEMPOTENCY_KEY, listing_attempt(Some(id), "publish"))
            .json(&body);
        Ok(self.write::<serde::de::IgnoredAny>(req).await?.1)
    }

    async fn listing_draft_intent(
        &self,
        guest: &str,
        body: &serde_json::Value,
        client: Option<corten::ClientIp>,
    ) -> Result<DraftIntent, ApiError> {
        let req = self
            .request(Method::POST, "/api/marketplace/guest/listing-draft-intents", MARKETPLACE)
            .header(ANONYMOUS_LISTING_DRAFT_HEADER, guest)
            .json(body);
        Ok(self.write(from_visitor(req, client)).await?.0)
    }
}

/// One of the seller's inventory items a listing can use (`MarketplaceListingInventoryItemOption`):
/// what the page shows of it, and the snapshot a create sends when Marketplace's supply read is
/// ahead of Inventory's (`inventorySnapshotFromMarketplaceSupplyItem`).
#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct SupplyItem {
    pub item_id: String,
    pub catalog_catalog_item_id: String,
    pub product_id: Option<String>,
    pub item_title: Option<String>,
    pub item_subtitle: Option<String>,
    #[serde(default)]
    pub selected_options: Vec<Selected>,
    pub graded_card: Option<serde_json::Value>,
    pub product_summary: Option<String>,
    /// `null` when the catalog has no shipping measure for the product: it cannot be published.
    pub product_measure_snapshot: Option<serde_json::Value>,
    pub storage_location_id: Option<String>,
    pub storage_location_name: Option<String>,
    pub ship_from_code: Option<String>,
    pub ship_from_address: Option<serde_json::Value>,
    #[serde(default)]
    pub total_quantity: u64,
    #[serde(default)]
    pub available_quantity: u64,
    pub acquisition_cost_amount: Option<String>,
}

impl SupplyItem {
    /// The inventory snapshot a create takes from this item.
    pub fn snapshot(&self) -> serde_json::Value {
        serde_json::json!({
            "inventoryItemId": self.item_id,
            "catalogItemId": self.catalog_catalog_item_id,
            "productId": self.product_id,
            "selectedOptions": self.selected_options,
            "gradedCard": self.graded_card,
            "storageLocationId": self.storage_location_id,
            "storageLocationName": self.storage_location_name,
            "shipFromCode": self.ship_from_code,
            "shipFromAddress": self.ship_from_address,
            "totalQuantity": self.total_quantity,
            "availableQuantity": self.available_quantity,
            "acquisitionCostAmount": self.acquisition_cost_amount,
        })
    }
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
pub struct SupplyItems {
    pub items: Vec<SupplyItem>,
}

/// What a listing at a price would cost the seller (`MarketplaceListingTermsPreview`), the fields
/// shown.
#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct TermsPreview {
    /// `None` with the rest of today's terms when today's sales fee is above the price and the
    /// listing's own is not.
    pub account_type: Option<String>,
    /// The quote a price write sends back, so it is the one the seller saw.
    pub fee_quote_fingerprint: Option<String>,
    pub agreement_id: Option<String>,
    pub basis_amount: Option<String>,
    pub marketplace_sales_fee_unit_amount: Option<String>,
    pub seller_net_unit_amount: Option<String>,
    pub shipping_allowance_percentage_bps: Option<u32>,
    pub schedule_id: Option<String>,
    /// What the units of the listing the preview names would pay, which is what saving the price gives.
    /// The rest is for units put on sale today. Empty without a listing, when every unit of it has sold,
    /// and from an API of an earlier release.
    #[serde(default)]
    pub listing_units: Vec<UnitsPreview>,
}

/// Units of a listing that pay the same at a price (`MarketplaceListingUnitsPreview`).
#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct UnitsPreview {
    pub unit_count: u64,
    pub marketplace_sales_fee_unit_amount: String,
    pub seller_net_unit_amount: String,
}

/// Whether an inventory item's listing has the evidence the active policy requires to publish
/// (`MarketplaceListingEvidenceReadiness`), the fields shown.
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EvidenceReadiness {
    pub ready: bool,
    pub requirements: Requirements,
    pub coverage: Coverage,
    #[serde(default)]
    pub next_actions: Vec<NextAction>,
    /// The photos buyers see, in order (a listing's read; a preview has none).
    #[serde(default)]
    pub public_gallery: Vec<GalleryImage>,
}

impl EvidenceReadiness {
    /// Whether the policy asks for a seller with more reviews or a badge, which no photo answers.
    pub fn needs_trust(&self) -> bool {
        self.next_actions.iter().any(|action| action.code == "seller-trust-requirement-unmet")
    }

    /// Whether a photo is still needed.
    pub fn needs_photos(&self) -> bool {
        !self.ready && (!self.coverage.complete || !self.needs_trust())
    }
}

/// A photo buyers see (`MarketplaceListingPublicGalleryImage`): its sizes.
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GalleryImage {
    pub photo_id: String,
    pub alt_text: Option<String>,
    #[serde(default)]
    pub assets: Vec<GalleryAsset>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GalleryAsset {
    /// `thumbnail`, `search-card` or `catalog-detail`.
    pub role: String,
    pub public_url: String,
    pub width: u32,
    pub height: u32,
    pub density: Option<u32>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Requirements {
    #[serde(default)]
    pub required_slots: Vec<RequiredSlot>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RequiredSlot {
    pub slot_id: String,
    pub minimum_width_pixels: Option<u32>,
    pub minimum_height_pixels: Option<u32>,
    /// The view a photo in the slot shows (`front`, `back`, `slab`).
    #[serde(default)]
    pub view_kind: String,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Coverage {
    pub complete: bool,
    /// Every unmet requirement's code, each once.
    #[serde(default)]
    pub unmet_codes: Vec<String>,
    #[serde(default)]
    pub slots: Vec<SlotCoverage>,
    pub active_photo_count: u32,
    pub minimum_photo_count: u32,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SlotCoverage {
    pub slot_id: String,
    pub view_kind: String,
    pub satisfied: bool,
    pub unmet_code: Option<String>,
    /// The active photo that satisfies the slot.
    #[serde(default)]
    pub matched_photo_id: Option<String>,
}

/// What the seller does next for an unmet code; the page writes the code's words.
#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct NextAction {
    pub code: String,
}

/// A catalog item the search suggests (`/api/marketplace/items/suggest`).
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Suggestion {
    pub catalog_item_id: String,
    pub title: String,
    pub subtitle: Option<String>,
    pub category: Option<String>,
    /// Which printing of a card it is, as in [`SimilarItem`].
    #[serde(default)]
    pub card_variant: Option<String>,
    /// The item's page's slug (`/items/{slug}`), which the header search's suggestion opens.
    #[serde(default)]
    pub slug: Option<String>,
    /// The code of the language the card is in, where a page has asked for its set ([`CardSets`]).
    #[serde(default)]
    pub language: Option<String>,
}

/// The sets of the catalog items a page has found, and those a listing's title names
/// (`/api/marketplace/items/cards/sets`).
#[derive(Clone, Debug, Default, Deserialize)]
pub struct CardSets {
    pub items: Vec<CardSet>,
    pub title_sets: Vec<TitleSet>,
}

impl CardSets {
    pub fn of(&self, item: &str) -> Option<&CardSet> {
        self.items.iter().find(|set| set.catalog_item_id == item)
    }
}

/// What the catalog knows of one card's set. What it does not know is left out, never guessed.
#[derive(Clone, Debug, Default, Deserialize)]
pub struct CardSet {
    pub catalog_item_id: String,
    pub language_code: String,
    pub set_name: Option<String>,
    /// The codes the set goes by, in lower case.
    pub set_codes: Vec<String>,
    /// The count printed after a card's number: 198 in 124/198.
    pub set_size: Option<u32>,
    pub release_year: Option<u16>,
    pub product_line_id: Option<String>,
}

/// A set whose whole name a title has.
#[derive(Clone, Debug, Deserialize)]
pub struct TitleSet {
    pub name: String,
    pub product_line_id: Option<String>,
}

#[derive(Deserialize)]
struct Suggestions {
    #[serde(default)]
    items: Vec<Suggestion>,
}

impl Suggestion {
    /// It in words, for the button that chooses it.
    pub fn identity(&self) -> String {
        crate::printing::identity(&self.title, self.subtitle.as_deref(), self.card_variant.as_deref())
    }
}

/// A catalog item as Inventory reads it (`/api/inventory/catalog-items/{id}`): its words, whether
/// it is active, and the product options a listing of it chooses.
#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct CatalogItem {
    pub catalog_item_id: String,
    pub title: String,
    pub subtitle: Option<String>,
    pub status: String,
    #[serde(default)]
    pub card_variant: Option<String>,
    pub product_schema: Option<Schema>,
    /// The options that make the product Graded, as Inventory names them. Absent from an older API.
    #[serde(default)]
    pub graded_selections: Vec<Selected>,
}

impl CatalogItem {
    /// Which printing of a card it is.
    pub fn printing(&self) -> Option<&str> {
        self.card_variant.as_deref()
    }
}

/// A guest's listing draft an account claims (`MarketplaceAnonymousListingDraftIntent`): the form
/// it starts.
#[derive(Clone, Debug, Deserialize)]
pub struct ClaimedDraft {
    pub catalog_item_id: String,
    #[serde(default)]
    pub selected_options: Vec<Selected>,
    pub price_amount: String,
    pub price_currency_code: Option<String>,
    pub quantity_cap: u64,
    pub max_units_per_order: Option<u64>,
    pub max_units_per_day: Option<u64>,
    pub max_units_per_customer_account: Option<u64>,
}

/// A photo a create sends.
pub struct Photo {
    pub filename: String,
    pub content_type: String,
    pub bytes: bytes::Bytes,
}

/// How long a create with photos may take: the API normalizes each one into six sizes.
const UPLOAD_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(120);

/// Create listing's calls (marketplace's `account-listings-new` route): the seller's inventory
/// and Listing stock, a fee and evidence preview, the catalog search, a guest's draft, and the
/// create with its photos.
pub trait ListingCreate {
    /// The seller's inventory a listing can use, the first 100, or the one named.
    async fn supply_items(&self, item: Option<&str>) -> Result<Vec<SupplyItem>, ApiError>;
    /// Whether the seller has a supply location named `name` (the Listing stock).
    async fn has_location_named(&self, name: &str) -> Result<bool, ApiError>;
    /// What a listing at `price` would pay; with `listing`, what that listing's own units would too.
    async fn preview_terms(&self, price: &str, listing: Option<&str>) -> Result<TermsPreview, ApiError>;
    async fn evidence_readiness(&self, item: &str, price: &str) -> Result<EvidenceReadiness, ApiError>;
    async fn suggest(&self, words: &str) -> Result<Vec<Suggestion>, ApiError>;
    /// The sets of the catalog items `ids`, 1 to 50, and the sets `title` names.
    async fn card_sets(&self, ids: &[&str], title: &str) -> Result<CardSets, ApiError>;
    /// The catalog item by that id, or `None`. Its status says whether the catalog still offers it.
    async fn catalog_item(&self, id: &str) -> Result<Option<CatalogItem>, ApiError>;
    /// Claims a guest's draft for the signed-in account.
    async fn claim_draft(&self, guest: &str, intent: &str) -> Result<ClaimedDraft, ApiError>;
    /// Creates a listing, a draft, from `fields` (the API's multipart fields) and `photos`.
    async fn create_listing_with(
        &self,
        fields: &[(&str, String)],
        photos: &[Photo],
    ) -> Result<(CreatedListing, Option<Receipt>), ApiError>;
}

impl ListingCreate for Caller<'_> {
    async fn supply_items(&self, item: Option<&str>) -> Result<Vec<SupplyItem>, ApiError> {
        let query = match item {
            Some(id) => format!("inventoryItemId={}&limit=1&offset=0", segment(id)),
            None => "limit=100&offset=0".to_owned(),
        };
        let path = format!("/api/marketplace/account/listing-inventory?{query}");
        Ok(self.read::<SupplyItems>(&path, MARKETPLACE).await?.items)
    }

    async fn has_location_named(&self, name: &str) -> Result<bool, ApiError> {
        #[derive(Deserialize)]
        struct Exists {
            exists: bool,
        }
        let path = format!("/api/marketplace/account/supply-locations/exists?name={}", segment(name));
        Ok(self.read::<Exists>(&path, MARKETPLACE).await?.exists)
    }

    async fn preview_terms(&self, price: &str, listing: Option<&str>) -> Result<TermsPreview, ApiError> {
        let mut body = serde_json::json!({ "priceAmount": price });
        if let Some(listing) = listing {
            body["listingId"] = listing.into();
        }
        let req = self.request(Method::POST, "/api/marketplace/account/listings/preview", MARKETPLACE).json(&body);
        Ok(self.write(req).await?.0)
    }

    async fn evidence_readiness(&self, item: &str, price: &str) -> Result<EvidenceReadiness, ApiError> {
        let body = serde_json::json!({ "inventoryItemId": item, "priceAmount": if price.is_empty() { "0" } else { price } });
        let req =
            self.request(Method::POST, "/api/marketplace/account/listings/evidence-readiness/preview", MARKETPLACE).json(&body);
        Ok(self.write(req).await?.0)
    }

    async fn suggest(&self, words: &str) -> Result<Vec<Suggestion>, ApiError> {
        let path = format!("{ITEMS}/suggest?q={}", segment(words));
        Ok(self.read::<Suggestions>(&path, DISCOVERY).await?.items)
    }

    async fn card_sets(&self, ids: &[&str], title: &str) -> Result<CardSets, ApiError> {
        let (ids, title) = (segment(&ids.join(",")), segment(title));
        self.read(&format!("{ITEMS}/cards/sets?catalogItemIds={ids}&title={title}"), DISCOVERY).await
    }

    async fn catalog_item(&self, id: &str) -> Result<Option<CatalogItem>, ApiError> {
        let path = format!("/api/inventory/catalog-items/{}", segment(id));
        match self.read::<CatalogItem>(&path, INVENTORY).await {
            Ok(item) if item.catalog_item_id == id => Ok(Some(item)),
            Ok(_) => Ok(None),
            Err(error) if error.status() == Some(StatusCode::NOT_FOUND) => Ok(None),
            Err(error) => Err(error),
        }
    }

    async fn claim_draft(&self, guest: &str, intent: &str) -> Result<ClaimedDraft, ApiError> {
        let path = format!("/api/marketplace/account/listing-draft-intents/{}/claim", segment(intent));
        let req = self
            .request(Method::POST, &path, MARKETPLACE)
            .header(ANONYMOUS_LISTING_DRAFT_HEADER, guest)
            .json(&serde_json::json!({}));
        Ok(self.write(req).await?.0)
    }

    async fn create_listing_with(
        &self,
        fields: &[(&str, String)],
        photos: &[Photo],
    ) -> Result<(CreatedListing, Option<Receipt>), ApiError> {
        let mut form = reqwest::multipart::Form::new();
        for (name, value) in fields {
            form = form.text(name.to_string(), value.clone());
        }
        for photo in photos {
            let part = reqwest::multipart::Part::stream(photo.bytes.clone())
                .file_name(photo.filename.clone())
                .mime_str(&photo.content_type)?;
            form = form.part("evidence", part);
        }
        let id = fields.iter().find(|(name, _)| *name == "listingIdOverride").map(|(_, id)| id.as_str());
        let req = self
            .request(Method::POST, "/api/marketplace/account/listings", MARKETPLACE)
            .header(IDEMPOTENCY_KEY, listing_attempt(id, "create"))
            .timeout(UPLOAD_TIMEOUT)
            .multipart(form);
        self.write(req).await
    }
}

const NOTIFICATIONS: &str = "notifications";
const CENTER: &str = "/api/notifications/center";
const PREFERENCES: &str = "/api/notifications/preferences";
const PRODUCT_ALERTS: &str = "/api/marketplace/account/product-alerts";

/// The notification center's calls, and the account's Product alerts, which Discovery owns (its
/// `/account/product-alerts` routes).
pub trait Notifications {
    /// The newest 25 web notifications, read ones too, as marketplace's loader reads them.
    async fn feed(&self) -> Result<Feed, ApiError>;
    /// Mark one read; the API answers with the feed after it.
    async fn mark_read(&self, delivery: &str) -> Result<Feed, ApiError>;
    /// Mark every one read; the API answers with the feed after it.
    async fn mark_all_read(&self) -> Result<Feed, ApiError>;
    async fn preferences(&self) -> Result<Vec<Preference>, ApiError>;
    /// Turn a delivery channel on or off; the API answers with it.
    async fn set_preference(&self, key: &str, enabled: bool) -> Result<Preference, ApiError>;
    async fn product_alerts(&self) -> Result<Vec<ProductAlert>, ApiError>;
    /// Pause, resume or delete an alert, with the write's receipt.
    async fn change_alert(&self, alert: &str, change: AlertChange) -> Result<Option<Receipt>, ApiError>;
}

/// The feed (`NotificationCenterFeedResponse`): its items and how many are unread in all.
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(default)]
pub struct Feed {
    pub items: Vec<FeedItem>,
    pub unread: u64,
}

/// A notification (`NotificationCenterFeedItem`), the fields shown.
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(default, rename_all = "camelCase")]
pub struct FeedItem {
    pub delivery_id: String,
    pub message_type: String,
    pub title: String,
    pub body: String,
    pub action_href: Option<String>,
    pub read_at: Option<String>,
    pub created_at: String,
}

#[derive(Deserialize)]
struct FeedAfter {
    feed: Feed,
}

/// A delivery channel and whether it is on (`NotificationPreference`).
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
pub struct Preference {
    pub key: String,
    pub enabled: bool,
}

#[derive(Deserialize)]
struct Preferences {
    items: Vec<Preference>,
}

#[derive(Deserialize)]
struct PreferenceAfter {
    item: Preference,
}

/// A Product alert as the settings list it (`NotificationCenterProductAlert`).
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(default)]
pub struct ProductAlert {
    pub alert_id: String,
    pub catalog_catalog_item_id: String,
    pub product_id: String,
    pub product_summary: Option<String>,
    /// `listing` or `offer`.
    pub market_side: String,
    pub threshold_amount: Option<String>,
    /// `active` or `paused`.
    pub status: String,
}

#[derive(Deserialize)]
struct AlertList {
    items: Vec<ProductAlert>,
}

/// What a Product alert's form asks for.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum AlertChange {
    Pause,
    Resume,
    Delete,
}

impl AlertChange {
    pub fn read(text: &str) -> Option<Self> {
        match text {
            "pause" => Some(AlertChange::Pause),
            "resume" => Some(AlertChange::Resume),
            "delete" => Some(AlertChange::Delete),
            _ => None,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            AlertChange::Pause => "pause",
            AlertChange::Resume => "resume",
            AlertChange::Delete => "delete",
        }
    }
}

impl Notifications for Caller<'_> {
    async fn feed(&self) -> Result<Feed, ApiError> {
        self.read(&format!("{CENTER}?limit=25&includeRead=true"), NOTIFICATIONS).await
    }

    async fn mark_read(&self, delivery: &str) -> Result<Feed, ApiError> {
        let req = self
            .request(Method::POST, &format!("{CENTER}/{}/read", segment(delivery)), NOTIFICATIONS)
            .json(&serde_json::json!({}));
        Ok(self.write::<FeedAfter>(req).await?.0.feed)
    }

    async fn mark_all_read(&self) -> Result<Feed, ApiError> {
        let req = self.request(Method::POST, &format!("{CENTER}/read-all"), NOTIFICATIONS).json(&serde_json::json!({}));
        Ok(self.write::<FeedAfter>(req).await?.0.feed)
    }

    async fn preferences(&self) -> Result<Vec<Preference>, ApiError> {
        Ok(self.read::<Preferences>(PREFERENCES, NOTIFICATIONS).await?.items)
    }

    async fn set_preference(&self, key: &str, enabled: bool) -> Result<Preference, ApiError> {
        let req = self
            .request(Method::POST, &format!("{PREFERENCES}/{}", segment(key)), NOTIFICATIONS)
            .json(&serde_json::json!({ "enabled": enabled }));
        Ok(self.write::<PreferenceAfter>(req).await?.0.item)
    }

    async fn product_alerts(&self) -> Result<Vec<ProductAlert>, ApiError> {
        Ok(self.read::<AlertList>(PRODUCT_ALERTS, DISCOVERY).await?.items)
    }

    async fn change_alert(&self, alert: &str, change: AlertChange) -> Result<Option<Receipt>, ApiError> {
        let path = format!("{PRODUCT_ALERTS}/{}/{}", segment(alert), change.as_str());
        let req = self.request(Method::POST, &path, DISCOVERY).json(&serde_json::json!({}));
        Ok(self.write::<serde::de::IgnoredAny>(req).await?.1)
    }
}

const ORDERING: &str = "ordering";
const PURCHASES: &str = "/api/marketplace/account/purchases";
const SALES: &str = "/api/marketplace/account/sales";

/// Which side of an order the account is on: its purchases, or its sales.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Side {
    Buyer,
    Seller,
}

impl Side {
    fn path(self) -> &'static str {
        match self {
            Side::Buyer => PURCHASES,
            Side::Seller => SALES,
        }
    }
}

/// The account's orders (Ordering's `account/purchases` and `account/sales`): a page of them.
pub trait Orders {
    /// The page `limit` long from `offset`, with how many there are and the summary of all.
    async fn orders(&self, side: Side, limit: u32, offset: u32) -> Result<OrderList, ApiError>;
    /// One order, as `side` sees it.
    async fn order(&self, side: Side, id: &str) -> Result<OrderDetail, ApiError>;
    /// Cancels the order; the answer's receipt is the cancellation's.
    async fn cancel_order(&self, side: Side, id: &str) -> Result<Option<Receipt>, ApiError>;
    /// The purchase each of the buyer's accepted offers became, by offer; the API takes 1 to 100. An
    /// offer whose order is not there yet is left out.
    async fn accepted_offer_orders(&self, offers: &[&str]) -> Result<BTreeMap<String, String>, ApiError>;
}

#[derive(Default, Deserialize)]
#[serde(default)]
struct AcceptedOfferOrders {
    items: Vec<AcceptedOfferOrder>,
}

#[derive(Default, Deserialize)]
#[serde(default)]
struct AcceptedOfferOrder {
    offer_id: String,
    order_id: String,
}

/// A page of orders (`ListResponse<PurchaseListItem>` with its `limit`, `offset` and `summary`).
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(default)]
pub struct OrderList {
    pub items: Vec<OrderCard>,
    pub total: u64,
    pub limit: u64,
    pub offset: u64,
    pub summary: OrderSummary,
}

/// Every order's quantity and how many are pending (`OrderListSummary`).
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(default)]
pub struct OrderSummary {
    pub total_quantity: u64,
    pub pending_count: u64,
}

/// An order as the list shows it (`OrderingOrderProjection`, the fields shown).
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(default)]
pub struct OrderCard {
    pub order_id: String,
    pub display_reference: String,
    pub status: String,
    pub created_at: String,
    pub total_quantity: u64,
    pub total_amount: String,
    pub seller_payout_amount: String,
    pub item_titles: Vec<String>,
    /// When an unpaid order is cancelled.
    pub payment_deadline_at: Option<String>,
    /// As [`OrderDetail::cancellation_unavailable_reason`].
    pub cancellation_unavailable_reason: Option<String>,
    /// As [`OrderDetail::payment_dispute_state`].
    pub payment_dispute_state: Option<String>,
}

/// An order as its page shows it (`PurchaseDetail` or `SaleDetail`, the fields shown). Each
/// side's API answers only that side's money; the page shows only the side's lines of it.
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(default)]
pub struct OrderDetail {
    pub order_id: String,
    pub display_reference: String,
    pub source_type: String,
    pub source_reference_id: Option<String>,
    pub buyer_account_id: String,
    pub buyer_display_name: Option<String>,
    pub seller_account_id: String,
    pub seller_display_name: Option<String>,
    pub shipping_option: String,
    pub item_subtotal_amount: String,
    /// What is left of the seller's allowance after Order Protection, spent on shipping.
    pub shipping_allowance_amount: String,
    pub protection_allowance_amount: String,
    pub shipping_charge_amount: String,
    pub sales_tax_amount: String,
    pub total_amount: String,
    pub marketplace_sales_fee_amount: String,
    pub seller_item_net_amount: String,
    pub seller_payout_amount: String,
    pub terms_schedule_id: Option<String>,
    pub terms_resolved_at: String,
    pub shipping_destination_snapshot: AddressSnapshot,
    pub status: String,
    pub created_at: String,
    pub payment_deadline_at: Option<String>,
    /// The buyer's: the payment last started for the order, which Payments reads.
    pub payment_id: Option<String>,
    pub ready_for_fulfillment_at: Option<String>,
    pub cancelled_at: Option<String>,
    /// Why it was cancelled, such as `support-cancel-order`.
    pub cancellation_reason: Option<String>,
    pub self_service_cancellation_available: bool,
    /// `payment-pending`, `payment-unresolved`, `fulfillment-pending`, `fulfillment-started`,
    /// `shipment-cancelled` or `already-cancelled`.
    pub cancellation_unavailable_reason: Option<String>,
    /// The bank's dispute of the order's payment: `inquiry` (it only asked), `open`, `won` (or
    /// withdrawn, or its question closed) or `lost`. None when it was never disputed.
    pub payment_dispute_state: Option<String>,
    pub payment_dispute_opened_at: Option<String>,
    pub payment_dispute_ended_at: Option<String>,
    pub lines: Vec<OrderLine>,
    pub inventory_holds: Vec<OrderHold>,
    pub money_timeline: Option<MoneyTimeline>,
    /// The buyer's: how many shipments there are and how many arrived.
    pub delivery_summary: Option<DeliverySummary>,
    #[serde(rename = "reviewOutcome")]
    pub review_outcome: Option<ReviewOutcome>,
}

/// Where an order ships (`AddressSnapshot`).
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(default, rename_all = "camelCase")]
pub struct AddressSnapshot {
    pub name: Option<String>,
    pub company: Option<String>,
    pub line1: Option<String>,
    pub line2: Option<String>,
    pub city: Option<String>,
    pub state: Option<String>,
    pub postal_code: Option<String>,
    pub country: Option<String>,
    /// The label form's contact fields.
    pub phone: Option<String>,
    pub email: Option<String>,
}

/// An order's line (`OrderingOrderProjectionLine`, the fields shown).
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(default)]
pub struct OrderLine {
    pub line_id: String,
    pub item_title: String,
    pub item_subtitle: Option<String>,
    pub product_summary: Option<String>,
    /// Which printing of a card was sold. Null for anything else, and in an order made before
    /// Ordering kept it.
    pub card_variant: Option<String>,
    pub unit_price_amount: String,
    pub quantity: u64,
    pub line_total_amount: String,
    /// The pictures the seller showed when the offer was accepted, the buyer's.
    pub listing_evidence_gallery: Vec<EvidenceImage>,
}

/// One of a line's evidence pictures (`MarketplaceListingPublicGalleryImage`).
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(default, rename_all = "camelCase")]
pub struct EvidenceImage {
    pub alt_text: Option<String>,
    pub assets: Vec<EvidenceAsset>,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(default, rename_all = "camelCase")]
pub struct EvidenceAsset {
    pub role: String,
    pub public_url: String,
}

/// Stock held for the order (`OrderingOrderProjectionHold`, the fields shown).
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(default)]
pub struct OrderHold {
    pub hold_id: String,
    pub quantity: u64,
    pub status: String,
}

/// What happened to the order's money after it was paid (`OrderingOrderMoneyTimeline`).
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(default)]
pub struct MoneyTimeline {
    pub refunds: Vec<Refund>,
    pub support_cases: Vec<SupportCase>,
    pub refunded_amount: String,
    pub currency_code: String,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(default)]
pub struct Refund {
    pub refund_id: String,
    pub amount: Option<String>,
    pub currency_code: String,
    /// `requested`, `issued` or `failed`.
    pub status: String,
    pub requested_at: String,
    pub issued_at: Option<String>,
    pub failed_at: Option<String>,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(default)]
pub struct SupportCase {
    pub support_request_id: String,
    pub status: String,
    pub active_hold: bool,
}

/// The buyer's shipments and how many arrived (`OrderingOrderDeliverySummary`).
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(default)]
pub struct DeliverySummary {
    pub shipment_count: u64,
    pub delivered_count: u64,
    pub latest_delivered_at: Option<String>,
}

/// Whether the account may review the other side of the order (`OrderingOrderReviewOutcome`).
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(default)]
pub struct ReviewOutcome {
    /// `ready` or `unavailable`.
    pub status: String,
    pub opportunity: Option<ReviewOpportunity>,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(default)]
pub struct ReviewOpportunity {
    pub order_id: String,
    /// The account the review is about, and its name when it has one.
    pub subject_account_id: String,
    pub subject_display_name: Option<String>,
    /// `buyer` or `seller`: who writes the review.
    pub author_role: String,
    pub active_review_id: Option<String>,
    pub active_review_revealed_at: Option<String>,
    /// `allowed`, `held` or `expired`.
    pub submission_state: String,
    pub window_expired: bool,
    pub revealed: bool,
}

impl Orders for Caller<'_> {
    async fn orders(&self, side: Side, limit: u32, offset: u32) -> Result<OrderList, ApiError> {
        self.read(&format!("{}?limit={limit}&offset={offset}", side.path()), ORDERING).await
    }

    async fn order(&self, side: Side, id: &str) -> Result<OrderDetail, ApiError> {
        self.read(&format!("{}/{}", side.path(), segment(id)), ORDERING).await
    }

    async fn cancel_order(&self, side: Side, id: &str) -> Result<Option<Receipt>, ApiError> {
        let path = format!("{}/{}/cancel", side.path(), segment(id));
        let req = self.request(Method::POST, &path, ORDERING).json(&serde_json::json!({}));
        Ok(self.write::<serde::de::IgnoredAny>(req).await?.1)
    }

    async fn accepted_offer_orders(&self, offers: &[&str]) -> Result<BTreeMap<String, String>, ApiError> {
        let ids = segment(&offers.join(","));
        let answer: AcceptedOfferOrders =
            self.read(&format!("{}/accepted-offers?offerIds={ids}", Side::Buyer.path()), ORDERING).await?;
        Ok(answer.items.into_iter().map(|item| (item.offer_id, item.order_id)).collect())
    }
}

const FULFILLMENT: &str = "fulfillment";

impl Side {
    /// The side's shipments (Fulfillment's `account/shipments` and `account/sales/shipments`).
    fn shipments(self) -> &'static str {
        match self {
            Side::Buyer => "/api/marketplace/account/shipments",
            Side::Seller => "/api/marketplace/account/sales/shipments",
        }
    }
}

/// The account's shipments (Fulfillment's `account/shipments` and `account/sales/shipments`).
pub trait Shipments {
    /// The first 100, as marketplace reads them (`limit=100&offset=0`).
    async fn shipments(&self, side: Side) -> Result<ShipmentList, ApiError>;
    /// One shipment, as `side` sees it.
    async fn shipment(&self, side: Side, id: &str) -> Result<ShipmentDetail, ApiError>;
    /// The seller's shipments `ids` as packing slips (`listSellerPackingSlips`); the API takes
    /// 1 to 100.
    async fn packing_slips(&self, ids: &[String]) -> Result<PackingSlipBatch, ApiError>;
}

impl Shipments for Caller<'_> {
    async fn shipments(&self, side: Side) -> Result<ShipmentList, ApiError> {
        self.read(&format!("{}?limit=100&offset=0", side.shipments()), FULFILLMENT).await
    }

    async fn shipment(&self, side: Side, id: &str) -> Result<ShipmentDetail, ApiError> {
        self.read(&format!("{}/{}", side.shipments(), segment(id)), FULFILLMENT).await
    }

    async fn packing_slips(&self, ids: &[String]) -> Result<PackingSlipBatch, ApiError> {
        let ids = segment(&ids.join(","));
        self.read(&format!("{}/packing-slips?shipmentIds={ids}", Side::Seller.shipments()), FULFILLMENT).await
    }
}

/// Packing slips (`FulfillmentPackingSlipBatch`): each a shipment's detail.
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(default)]
pub struct PackingSlipBatch {
    pub items: Vec<ShipmentDetail>,
}

/// A seller's shipping origin (Fulfillment's `SellerShippingOrigin`).
#[derive(Clone, Debug, Default, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ShippingOrigin {
    pub name: String,
    pub line1: String,
    pub line2: Option<String>,
    pub city: String,
    pub state: String,
    pub postal_code: String,
    pub country: String,
}

/// A seller's saved shipping setup: where they ship from and how they want labels.
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ShippingSetup {
    pub origin: ShippingOrigin,
    /// `prepaid-label` or `seller-label-later`.
    pub label_preference: String,
    pub ship_from_location_id: String,
}

/// The seller's shipping setup as Fulfillment reads it (`SellerShippingSetupResult`): the setup, if
/// any, and whether the platform supports its label preference.
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ShippingSetupRead {
    pub setup: Option<ShippingSetup>,
    pub revision: Option<u64>,
    pub recorded_at: Option<String>,
    /// `enabled`, `missing`, `revoked` or `invalidated` (a guest setup merged into an account).
    pub support_status: String,
}

/// What a save sends (`SellerShippingSetupInput`).
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ShippingSetupInput {
    pub origin: ShippingOrigin,
    pub label_preference: String,
}

/// The seller's shipping setup (Fulfillment's `/account/seller-shipping-setup`, or
/// `/guest/seller-shipping-setup` for the guest sell list `guest`, named in its header). The API
/// refuses any query.
pub trait ShippingSetupCalls {
    async fn shipping_setup(&self, guest: Option<&str>) -> Result<ShippingSetupRead, ApiError>;
    /// Saves the setup (`PUT`): the setup as saved. A save of the setup already there changes
    /// nothing.
    async fn save_shipping_setup(&self, input: &ShippingSetupInput, guest: Option<&str>) -> Result<ShippingSetupRead, ApiError>;
}

fn shipping_setup_request(caller: &Caller<'_>, method: Method, guest: Option<&str>) -> reqwest::RequestBuilder {
    let owner = if guest.is_some() { "guest" } else { "account" };
    let req = caller.request(method, &format!("/api/marketplace/{owner}/seller-shipping-setup"), FULFILLMENT);
    match guest {
        Some(id) => req.header(ANONYMOUS_SELL_LIST_HEADER, id),
        None => req,
    }
}

impl ShippingSetupCalls for Caller<'_> {
    async fn shipping_setup(&self, guest: Option<&str>) -> Result<ShippingSetupRead, ApiError> {
        // A read, sent as `write` sends a request (its answer checked, then its JSON).
        Ok(self.write(shipping_setup_request(self, Method::GET, guest)).await?.0)
    }

    async fn save_shipping_setup(&self, input: &ShippingSetupInput, guest: Option<&str>) -> Result<ShippingSetupRead, ApiError> {
        Ok(self.write(shipping_setup_request(self, Method::PUT, guest).json(input)).await?.0)
    }
}

/// The header that names a Fulfillment write's attempt (`Idempotency-Key`, a UUID v4): the API
/// applies an attempt once, answers a repeat with its first result, and says later what came of it.
const IDEMPOTENCY_KEY: &str = "idempotency-key";

/// A Listing command's attempt (Marketplace's `listingAttemptInput`, sent as `Idempotency-Key`):
/// Marketplace applies a key once and answers it again with its first result, and refuses a
/// command without one. A create's key is made from the listing id it names
/// (`listingIdOverride`) and the command's name, for the create and the publish that follows it,
/// so sent again it is the same attempt; without one, the command is an attempt of its own. A
/// seller's change to a listing or to the account's listing settings is sent under the batch id
/// Marketplace prepared it as (`listing_recovery`).
pub fn listing_attempt(made_from: Option<&str>, command: &str) -> String {
    match made_from.map(|from| format!("{from}_{command}")) {
        Some(key) if valid_listing_attempt(&key) => key,
        _ => format!("browser_{}", uuid::Uuid::new_v4().simple()),
    }
}

/// A key Marketplace takes as a Listing attempt (`marketplaceAttemptIdSchema`): 22 to 128 letters,
/// digits, `_` and `-`.
pub fn valid_listing_attempt(key: &str) -> bool {
    (22..=128).contains(&key.len()) && key.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

/// The seller's packing commands on a shipment (Fulfillment's `account/sales/shipments/{id}/..`),
/// each sent as `attempt`.
pub trait Packing {
    /// Start packing: the shipment is locked from the buyer's changes.
    async fn start_packing(&self, id: &str, attempt: &str) -> Result<Option<Receipt>, ApiError>;
    /// How many of `line` are packed.
    async fn set_packed(&self, id: &str, line: &str, quantity: u64, attempt: &str) -> Result<Option<Receipt>, ApiError>;
    /// Record the package as packed, in `packages` packages.
    async fn pack(&self, id: &str, packages: u64, attempt: &str) -> Result<Option<Receipt>, ApiError>;
    /// What came of `attempt` on the shipment (`mutation-recovery`).
    async fn packing_attempt(&self, id: &str, attempt: &str) -> Result<PackingAttempt, ApiError>;
}

/// What the API knows of an attempt (`recoverShipmentMutation`): `succeeded`, `unchanged`,
/// `failed-safe` or `conflict` once it is settled, `confirming` when the API holds no record of it.
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct PackingAttempt {
    pub status: String,
    pub command_kind: Option<String>,
    /// The shipment's latest event, at or after the attempt's own.
    pub commit_receipt: Option<CommitReceipt>,
}

impl PackingAttempt {
    /// Applied, or found already so (`succeeded`, `unchanged`).
    pub fn applied(&self) -> bool {
        matches!(self.status.as_str(), "succeeded" | "unchanged")
    }

    /// Settled without applying anything (`failed-safe`, `conflict`).
    pub fn refused(&self) -> bool {
        matches!(self.status.as_str(), "failed-safe" | "conflict")
    }

    /// The receipt a read waits for to show the shipment as it is now.
    pub fn receipt(&self) -> Option<Receipt> {
        let latest = self.commit_receipt.as_ref()?;
        Receipt::of_event("fulfillment", &latest.global_position, &latest.event_id)
    }
}

impl Packing for Caller<'_> {
    async fn start_packing(&self, id: &str, attempt: &str) -> Result<Option<Receipt>, ApiError> {
        let path = format!("{}/{}/packing/start", Side::Seller.shipments(), segment(id));
        let req = self.request(Method::POST, &path, FULFILLMENT).header(IDEMPOTENCY_KEY, attempt).json(&serde_json::json!({}));
        Ok(self.write::<serde::de::IgnoredAny>(req).await?.1)
    }

    async fn set_packed(&self, id: &str, line: &str, quantity: u64, attempt: &str) -> Result<Option<Receipt>, ApiError> {
        let path = format!("{}/{}/packing/lines/{}", Side::Seller.shipments(), segment(id), segment(line));
        let req = self
            .request(Method::POST, &path, FULFILLMENT)
            .header(IDEMPOTENCY_KEY, attempt)
            .json(&serde_json::json!({ "confirmedQuantity": quantity }));
        Ok(self.write::<serde::de::IgnoredAny>(req).await?.1)
    }

    async fn pack(&self, id: &str, packages: u64, attempt: &str) -> Result<Option<Receipt>, ApiError> {
        let path = format!("{}/{}/pack", Side::Seller.shipments(), segment(id));
        let req = self
            .request(Method::POST, &path, FULFILLMENT)
            .header(IDEMPOTENCY_KEY, attempt)
            .json(&serde_json::json!({ "packageCount": packages }));
        Ok(self.write::<serde::de::IgnoredAny>(req).await?.1)
    }

    async fn packing_attempt(&self, id: &str, attempt: &str) -> Result<PackingAttempt, ApiError> {
        let path = format!("{}/{}/mutation-recovery", Side::Seller.shipments(), segment(id));
        let req = self.request(Method::GET, &path, FULFILLMENT).header(IDEMPOTENCY_KEY, attempt);
        Ok(self.write(req).await?.0)
    }
}

/// The seller's command center (Fulfillment's `GET account/sales/shipments/command-center`,
/// `FulfillmentCommandCenter`): the shipments that need the seller now, in their buckets, each
/// bucket ordered by the Seller Desk attention policy and each shipment with the action plan its
/// stored state allows. The API decides all of it; the page draws it.
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(default, rename_all = "camelCase")]
pub struct CommandCenter {
    /// In the API's order (exceptions, ready to dispatch, needs a label, needs packing), empty
    /// buckets too.
    pub buckets: Vec<CommandCenterBucket>,
    pub total_needing_attention: u64,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(default, rename_all = "camelCase")]
pub struct CommandCenterBucket {
    /// `exceptions`, `ready-to-dispatch`, `needs-label` or `needs-packing`.
    pub id: String,
    pub items: Vec<CommandCenterItem>,
    pub count: u64,
}

/// A shipment in the command center (`FulfillmentCommandCenterItem`), as far as the page draws it.
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(default, rename_all = "camelCase")]
pub struct CommandCenterItem {
    pub shipment_id: String,
    pub display_reference: String,
    pub status: String,
    pub tracking_identifier: Option<String>,
    pub buyer_display_name: Option<String>,
    pub current_exception_type: Option<String>,
    pub current_exception_notes: Option<String>,
    /// The title of its first line, of `line_count`.
    pub first_item_title: Option<String>,
    /// The printing its order keeps for that line.
    pub first_item_card_variant: Option<String>,
    pub line_count: u64,
    pub total_quantity: u64,
    /// When the shipment was created, which is when its order was paid.
    pub observed_at: String,
    /// As [`ShipmentDetail::payment_hold`].
    pub payment_hold: Option<String>,
    pub plan: ActionPlan,
}

/// What a shipment's state allows (`ShipmentActionPlan`): the one next action, if any, and the
/// others under More actions.
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(default)]
pub struct ActionPlan {
    pub primary: Option<ShipmentAction>,
    pub disclosed: Vec<ShipmentAction>,
}

/// A seller's shipment action (`ShipmentActionName`). An action the pilot does not know is kept
/// as `Other`, drawn as nothing, so a new one in the API does not fail the page.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum ShipmentAction {
    StartPacking,
    CompletePacking,
    BuyLabel,
    VoidLabel,
    CancelShipment,
    Dispatch,
    RecordDelivery,
    Return,
    RaiseException,
    #[serde(other)]
    Other,
}

/// The seller's shipment actions beside packing (Fulfillment's `account/sales/shipments/{id}/..`),
/// each sent as `attempt` (`Idempotency-Key`); what came of an attempt is `Packing::packing_attempt`.
pub trait ShipmentCommands {
    async fn command_center(&self) -> Result<CommandCenter, ApiError>;
    /// `action` on the shipment, with the exception's or the return's fields. Packing's two are
    /// the packing page's (`Packing`); `Other` is refused before it is sent.
    async fn shipment_action(
        &self,
        id: &str,
        action: ShipmentAction,
        fields: &ActionFields,
        attempt: &str,
    ) -> Result<Option<Receipt>, ApiError>;
}

/// What an action sends beyond the shipment: Raise exception's type and notes, Record return's
/// reason, and Buy label's label. Empty notes and an empty reason are sent as `null` and an empty
/// type as `other`, as marketplace's adapter sends them; the command center sends no reason and
/// no label, so the API picks the service from the package and uses its own addresses.
#[derive(Clone, Debug, Default)]
pub struct ActionFields {
    pub exception_type: String,
    pub notes: String,
    pub reason: String,
    pub label: Option<LabelPurchase>,
}

/// A label bought from the shipment's page (marketplace's `purchase-label` intent): the service,
/// the sender's and recipient's addresses as the seller left them, why they changed, and the
/// package. A letter sends only its service. The API decides whether the addresses changed and
/// whether the reason is needed.
#[derive(Clone, Debug, Default)]
pub struct LabelPurchase {
    pub service_level: String,
    pub sender: Option<LabelAddress>,
    pub recipient: Option<LabelAddress>,
    pub override_reason: String,
    /// Length, width and height in inches and weight in ounces, as typed.
    pub package: Option<[String; 4]>,
}

/// An address on the label form, as typed.
#[derive(Clone, Debug, Default)]
pub struct LabelAddress {
    pub name: String,
    pub company: String,
    pub street1: String,
    pub street2: String,
    pub city: String,
    pub state: String,
    pub postal_code: String,
    pub country: String,
    pub phone: String,
    pub email: String,
}

impl LabelPurchase {
    /// The body Fulfillment's API takes: every address field as a string (an empty country is
    /// `US`), the reason as typed (empty too), and each size as `Number()` reads it, an empty one
    /// as the form's default (7, 5, 1 and 4) and one that is not a number as `null`.
    pub fn body(&self) -> serde_json::Value {
        use serde_json::{Value, json};
        let mut body = serde_json::Map::new();
        body.insert("serviceLevel".into(), json!(self.service_level));
        for (prefix, address) in [("sender", &self.sender), ("recipient", &self.recipient)] {
            let Some(a) = address else { continue };
            let country = if a.country.is_empty() { "US" } else { a.country.as_str() };
            let fields = [
                ("Name", a.name.as_str()),
                ("Company", &a.company),
                ("Street1", &a.street1),
                ("Street2", &a.street2),
                ("City", &a.city),
                ("State", &a.state),
                ("PostalCode", &a.postal_code),
                ("Country", country),
                ("Phone", &a.phone),
                ("Email", &a.email),
            ];
            for (field, value) in fields {
                body.insert(format!("{prefix}{field}"), json!(value));
            }
        }
        body.insert("overrideReason".into(), json!(self.override_reason));
        if let Some(sizes) = &self.package {
            let names = ["packageLengthInches", "packageWidthInches", "packageHeightInches", "packageWeightOunces"];
            for ((name, default), value) in names.into_iter().zip([7.0, 5.0, 1.0, 4.0]).zip(sizes) {
                let value = value.trim();
                let number = if value.is_empty() { Some(default) } else { value.parse::<f64>().ok().filter(|n| n.is_finite()) };
                body.insert(name.into(), number.map_or(Value::Null, |n| json!(n)));
            }
        }
        Value::Object(body)
    }
}

impl ShipmentCommands for Caller<'_> {
    async fn command_center(&self) -> Result<CommandCenter, ApiError> {
        self.read(&format!("{}/command-center", Side::Seller.shipments()), FULFILLMENT).await
    }

    async fn shipment_action(
        &self,
        id: &str,
        action: ShipmentAction,
        fields: &ActionFields,
        attempt: &str,
    ) -> Result<Option<Receipt>, ApiError> {
        use serde_json::json;
        let text = |value: &str| if value.trim().is_empty() { serde_json::Value::Null } else { json!(value.trim()) };
        let (path, body) = match action {
            // The queue's Buy label sends no choices, so it buys USPS Ground Advantage.
            ShipmentAction::BuyLabel => match &fields.label {
                Some(label) => ("label/purchase", label.body()),
                None => ("label/purchase", json!({})),
            },
            ShipmentAction::VoidLabel => ("label/void", json!({})),
            ShipmentAction::CancelShipment => ("cancel", json!({})),
            ShipmentAction::Dispatch => ("dispatch", json!({})),
            ShipmentAction::RecordDelivery => ("deliver", json!({})),
            ShipmentAction::Return => ("return", json!({ "reason": text(&fields.reason) })),
            ShipmentAction::RaiseException => {
                let kind = if fields.exception_type.trim().is_empty() { "other" } else { fields.exception_type.trim() };
                ("exception", json!({ "exceptionType": kind, "notes": text(&fields.notes) }))
            }
            ShipmentAction::StartPacking | ShipmentAction::CompletePacking | ShipmentAction::Other => {
                return Err(ApiError::Status {
                    status: StatusCode::BAD_REQUEST,
                    code: Some("unknown_action".into()),
                    message: String::new(),
                });
            }
        };
        let path = format!("{}/{}/{path}", Side::Seller.shipments(), segment(id));
        let req = self.request(Method::POST, &path, FULFILLMENT).header(IDEMPOTENCY_KEY, attempt).json(&body);
        Ok(self.write::<serde::de::IgnoredAny>(req).await?.1)
    }
}

/// A page of shipments (`ListResponse<FulfillmentShipmentListItem>`).
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(default)]
pub struct ShipmentList {
    pub items: Vec<ShipmentCard>,
}

/// A shipment as the list shows it (`FulfillmentShipmentListItem`, the fields shown).
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(default)]
pub struct ShipmentCard {
    pub shipment_id: String,
    pub display_reference: String,
    pub seller_display_name: Option<String>,
    pub tracking_identifier: Option<String>,
    pub status: String,
    pub total_quantity: u64,
    pub line_count: u64,
}

/// A shipment (`FulfillmentShipmentDetail`, the fields the page shows).
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(default)]
pub struct ShipmentDetail {
    pub shipment_id: String,
    pub order_id: String,
    pub buyer_account_id: String,
    pub buyer_display_name: Option<String>,
    pub seller_account_id: String,
    pub seller_display_name: Option<String>,
    pub display_reference: String,
    pub status: String,
    pub package_status: String,
    pub package_count: Option<u64>,
    pub tracking_identifier: Option<String>,
    pub carrier_name: Option<String>,
    pub shipping_option: String,
    pub shipping_method: Option<String>,
    pub postage_service_level: Option<String>,
    pub postage_provider_name: Option<String>,
    pub postage_provider_mode: Option<String>,
    pub postage_amount_cents: Option<i64>,
    pub postage_currency: Option<String>,
    pub label_status: String,
    pub label_reference: Option<String>,
    pub label_document_url: Option<String>,
    pub label_error_code: Option<String>,
    pub label_error_message: Option<String>,
    pub label_refund_status: Option<String>,
    pub label_refund_reference: Option<String>,
    pub delivered_at: Option<String>,
    /// The exception the shipment is in, if any (Raise exception's defaults).
    pub current_exception_type: Option<String>,
    pub current_exception_notes: Option<String>,
    /// When packing started (the packing page's lock), and when the shipment last changed.
    pub packing_started_at: Option<String>,
    pub updated_at: String,
    pub total_quantity: u64,
    pub line_count: u64,
    /// Where it goes (the packing page's Ship to), and where from (the packing slip's Ship from).
    pub shipping_destination_snapshot: Option<AddressSnapshot>,
    pub shipping_origin_snapshot: Option<AddressSnapshot>,
    pub shipping_plan_snapshot: Option<PackagePlanSnapshot>,
    pub lines: Vec<ShipmentLine>,
    pub exceptions: Vec<ShipmentException>,
    pub postage_label_operations: Vec<PostageOperation>,
    pub postage_provider_events: Vec<PostageProviderEvent>,
    /// While a dispute of the payment keeps a parcel that has not left from being packed or shipped:
    /// `open` or `lost`. Only the seller's read says it, and a bank's inquiry holds nothing.
    pub payment_hold: Option<String>,
    /// What the shipment's state lets its seller do next; only the seller's read carries it.
    pub action_plan: Option<ActionPlan>,
}

/// The order's package plan, the part the page shows (`PackagePlan`): its postage policy.
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(default, rename_all = "camelCase")]
pub struct PackagePlanSnapshot {
    pub postage_policy_snapshot: Option<PostagePolicySnapshot>,
    pub packages: Vec<PlannedPackage>,
}

impl PackagePlanSnapshot {
    /// Every package is a letter (`isLetterMailpiece`): the label is bought as letter mail.
    pub fn letter(&self) -> bool {
        !self.packages.is_empty() && self.packages.iter().all(|p| p.mailpiece_class.as_deref() == Some("letter"))
    }
}

/// A package the order planned, the part the page reads.
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(default, rename_all = "camelCase")]
pub struct PlannedPackage {
    pub mailpiece_class: Option<String>,
}

/// What the postage policy required when the order was placed.
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(default, rename_all = "camelCase")]
pub struct PostagePolicySnapshot {
    pub policy_version: String,
    pub parcel_required: bool,
    pub parcel_reasons: Vec<String>,
    pub signature_required: bool,
    pub signature_reasons: Vec<String>,
    pub insurance_required: bool,
    pub insurance_reasons: Vec<String>,
    pub insured_value_amount: Option<String>,
    pub shipping_evidence_tier: String,
}

/// A line of the shipment (`FulfillmentShipmentLine`, the fields shown).
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(default)]
pub struct ShipmentLine {
    pub line_id: String,
    pub item_title: String,
    pub item_subtitle: Option<String>,
    pub product_summary: Option<String>,
    /// As [`OrderLine::card_variant`].
    pub card_variant: Option<String>,
    pub quantity: u64,
    /// The references a packer scans (the packing page).
    pub order_line_id: String,
    pub catalog_catalog_item_id: String,
    pub product_id: String,
    /// How many are packed: the count when there is one, else all once the line was confirmed.
    pub packing_confirmed_quantity: Option<u64>,
    pub packing_confirmed_at: Option<String>,
}

impl ShipmentLine {
    /// The item in words, where only its title is said.
    pub fn name(&self) -> String {
        crate::printing::named(&self.item_title, self.card_variant.as_deref())
    }

    /// How many are packed (`packedQuantity`).
    pub fn packed(&self) -> u64 {
        self.packing_confirmed_quantity.unwrap_or(if self.packing_confirmed_at.is_some() { self.quantity } else { 0 })
    }
}

/// An exception raised on the shipment.
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(default)]
pub struct ShipmentException {
    pub raised_at: String,
    pub exception_type: String,
    pub notes: Option<String>,
}

/// A postage label operation, for the seller's diagnostics
/// (`FulfillmentPostageLabelOperationDiagnostic`, the fields shown).
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(default)]
pub struct PostageOperation {
    pub operation_key: String,
    pub operation_kind: String,
    pub status: String,
    /// How the refund a void asked for stands: `submitted`, `refunded` or `rejected`.
    pub refund_status: Option<String>,
    /// Why the operation was closed, such as `postage-account-changed`.
    pub closed_reason: Option<String>,
    pub requested_service_level: Option<String>,
    pub requested_delivery_confirmation: Option<String>,
    pub requested_insurance_amount: Option<String>,
    pub requested_mailpiece_class: Option<String>,
    pub policy_version: Option<String>,
    pub parcel_required: Option<String>,
    pub signature_required: Option<String>,
    pub insurance_required: Option<String>,
    pub insured_value_amount: Option<String>,
    pub shipping_evidence_tier: Option<String>,
    pub address_override_changed_side: Option<String>,
    pub address_override_reason: Option<String>,
    pub error_message: Option<String>,
}

/// An event the postage provider sent (`FulfillmentPostageProviderEventDiagnostic`, the fields
/// shown).
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(default)]
pub struct PostageProviderEvent {
    pub provider_event_id: String,
    pub provider_name: String,
    pub provider_mode: String,
    pub event_kind: String,
    pub status: String,
    pub tracking_identifier: Option<String>,
    pub processing_result: Option<String>,
    pub status_detail: Option<String>,
}

const IDENTITY: &str = "identity";
/// Identity's lookup of an account-management attempt (`GET ..?action=&target=`, the attempt as
/// `Idempotency-Key`), which always answers 200 with an `outcome`.
const ACCOUNT_ATTEMPTS: &str = "/api/identity/account-management/attempts";

/// A saved shipping address (Identity's `ShippingAddress`, the fields the page shows and edits).
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(default)]
pub struct ShippingAddress {
    pub shipping_address_id: String,
    pub label: Option<String>,
    pub recipient_name: String,
    pub company: Option<String>,
    pub line1: String,
    pub line2: Option<String>,
    pub city: String,
    pub state: String,
    pub postal_code: String,
    pub country: String,
    pub phone: Option<String>,
    pub email: Option<String>,
    pub is_default: bool,
}

#[derive(Deserialize)]
struct ShippingAddressList {
    #[serde(default)]
    items: Vec<ShippingAddress>,
}

/// What a create or an update sends (marketplace's `addressBody`): optional text trimmed or
/// `null`, required text trimmed, an empty country `US`.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AddressCommand {
    pub label: Option<String>,
    pub name: String,
    pub company: Option<String>,
    pub line1: String,
    pub line2: Option<String>,
    pub city: String,
    pub state: String,
    pub postal_code: String,
    pub country: String,
    pub phone: Option<String>,
    pub email: Option<String>,
    pub make_default: bool,
    /// The choice the seller made between the address and the one the API suggested
    /// (`accept-suggested`, `keep-original`).
    pub address_verification_decision: Option<String>,
}

/// An address the API suggests instead of the one sent (`ShippingAddressSnapshot`).
#[derive(Clone, Debug, Default, PartialEq, Eq, Deserialize, Serialize)]
#[serde(default, rename_all = "camelCase")]
pub struct SuggestedAddress {
    pub name: String,
    pub company: Option<String>,
    pub line1: String,
    pub line2: Option<String>,
    pub city: String,
    pub state: String,
    pub postal_code: String,
    pub country: String,
}

/// An Identity account-management write the pilot sends (`MutationAction`): the address book's
/// four, the account's profile, the security page's user profile and API key writes, the team
/// page's invitation and membership writes, and a consent's withdrawal.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, corten::UrlValue)]
#[serde(rename_all = "kebab-case")]
pub enum AccountAction {
    Create,
    Update,
    Default,
    Archive,
    UpdateProfile,
    UpdateUser,
    CreateApiKey,
    RotateApiKey,
    RevokeApiKey,
    CreateInvitation,
    /// A pending invitation's new expiry, emailed again.
    ResendInvitation,
    CancelInvitation,
    ChangeRole,
    /// A membership's revoke.
    Revoke,
    Reinstate,
    /// A consent's withdrawal.
    Withdraw,
}

impl AccountAction {
    pub fn as_str(self) -> &'static str {
        match self {
            AccountAction::Create => "create",
            AccountAction::Update => "update",
            AccountAction::Default => "default",
            AccountAction::Archive => "archive",
            AccountAction::UpdateProfile => "update-profile",
            AccountAction::UpdateUser => "update-user",
            AccountAction::CreateApiKey => "create-api-key",
            AccountAction::RotateApiKey => "rotate-api-key",
            AccountAction::RevokeApiKey => "revoke-api-key",
            AccountAction::CreateInvitation => "create-invitation",
            AccountAction::ResendInvitation => "resend-invitation",
            AccountAction::CancelInvitation => "cancel-invitation",
            AccountAction::ChangeRole => "change-role",
            AccountAction::Revoke => "revoke",
            AccountAction::Reinstate => "reinstate",
            AccountAction::Withdraw => "withdraw",
        }
    }
}

/// The code of an attempt Identity was asked about and has no record of, as against one it refused.
pub const UNRECORDED: &str = "not-recorded";

/// The code of a change that would leave an account without an active owner.
pub const LAST_OWNER: &str = "last-active-owner";

/// What Identity answered about an account-management attempt (`MutationResult`).
#[derive(Clone, Debug, PartialEq)]
pub enum AccountAnswer {
    /// Recorded, now or before: the receipt the page waits for (from the headers, or the lookup's
    /// `destination`).
    Committed(Option<String>),
    /// Nothing was recorded, for `code`: `validation-failed` (with the field a required-field
    /// refusal names), one of [`DISPLAY_NAME_REJECTIONS`] (with `displayName`),
    /// `address-standardization-suggested` (with the address), [`UNRECORDED`], and the rest.
    NotRecorded { code: String, field: Option<String>, suggested: Option<Box<SuggestedAddress>> },
    /// The address book changed under the write (`owner-state-conflict`, `attempt-hash-conflict`, ..).
    Conflict,
    /// The API cannot say what came of it.
    Indeterminate,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct AnswerBody {
    outcome: Option<String>,
    code: Option<String>,
    destination: Option<String>,
    suggested_address: Option<SuggestedAddress>,
    error: Option<AnswerError>,
}

#[derive(Deserialize)]
struct AnswerError {
    code: Option<String>,
    #[serde(default)]
    details: Vec<AnswerDetail>,
}

#[derive(Deserialize)]
struct AnswerDetail {
    field: Option<String>,
}

/// The codes Identity refuses a new marketplace name with (`displayNameRejectionCodes`), each
/// answered 400 `{ "error": { "code": .. } }` to `update-profile`.
pub const DISPLAY_NAME_REJECTIONS: [&str; 4] =
    ["text_control_character", "text_direction_override", "text_unsafe_link", "text_duplicate_link"];

/// The `afterWrite` a lookup's `destination` carries (`/account/shipping-addresses?afterWrite=..`,
/// the receipt's JSON encoded twice), as the page's `after_write`.
fn after_write_of(destination: &str) -> Option<String> {
    let (_, query) = destination.split_once('?')?;
    let value = query.split('&').find_map(|pair| pair.strip_prefix("afterWrite="))?;
    let once = percent_encoding::percent_decode_str(value).decode_utf8().ok()?;
    let twice = percent_encoding::percent_decode_str(&once).decode_utf8().ok()?;
    Receipt::from_param(Some(&twice)).map(|r| r.param())
}

impl AccountAnswer {
    /// The answer `status` and `body` say; an error the page handles itself (sign in, forbidden,
    /// anything else) is `Err`.
    fn read(status: u16, body: &str, receipt: Option<Receipt>) -> Result<Self, ApiError> {
        let parsed: Option<AnswerBody> = serde_json::from_str(body).ok();
        let outcome = parsed.as_ref().and_then(|b| b.outcome.as_deref());
        let code = parsed.as_ref().and_then(|b| b.code.clone()).unwrap_or_default();
        match (status, outcome) {
            (200, Some("committed")) => {
                let from_destination = parsed.as_ref().and_then(|b| b.destination.as_deref()).and_then(after_write_of);
                Ok(AccountAnswer::Committed(receipt.map(|r| r.param()).or(from_destination)))
            }
            (200 | 400, Some("not-recorded")) => Ok(AccountAnswer::NotRecorded {
                code,
                field: None,
                suggested: parsed.and_then(|b| b.suggested_address).map(Box::new),
            }),
            // Identity answers its last-owner rule as a conflict, though nothing on the page is out of date.
            (200 | 409, Some("conflict")) if code == LAST_OWNER => {
                Ok(AccountAnswer::NotRecorded { code, field: None, suggested: None })
            }
            (200 | 409, Some("conflict")) => Ok(AccountAnswer::Conflict),
            (_, Some("indeterminate")) | (500..=599, _) => Ok(AccountAnswer::Indeterminate),
            (400, None) => {
                let error = parsed.and_then(|b| b.error);
                match error {
                    Some(AnswerError { code: Some(c), details }) if c == "validation_failed" => Ok(AccountAnswer::NotRecorded {
                        code: "validation-failed".into(),
                        field: details.into_iter().find_map(|d| d.field),
                        suggested: None,
                    }),
                    // Identity's closed refusals of a marketplace name (`DisplayNameRejectionCode`).
                    Some(AnswerError { code: Some(c), .. }) if DISPLAY_NAME_REJECTIONS.contains(&c.as_str()) => {
                        Ok(AccountAnswer::NotRecorded { code: c, field: Some("displayName".into()), suggested: None })
                    }
                    error => Err(ApiError::Status {
                        status: StatusCode::BAD_REQUEST,
                        code: error.and_then(|e| e.code),
                        message: String::new(),
                    }),
                }
            }
            (200, _) => Ok(AccountAnswer::Indeterminate),
            _ => {
                let status = StatusCode::from_u16(status).unwrap_or(StatusCode::BAD_GATEWAY);
                Err(ApiError::Status { status, code: Some(code).filter(|c| !c.is_empty()), message: String::new() })
            }
        }
    }
}

/// The account's shipping addresses (Identity's `accounts/{account}/shipping-addresses`), as the
/// signed-in member. Each write is an account-management attempt: the form's `SubmitKey` as
/// `Idempotency-Key`, applied once and answered again with its first result.
pub trait Addresses {
    /// The account's active addresses.
    async fn shipping_addresses(&self, account: &str) -> Result<Vec<ShippingAddress>, ApiError>;
    /// Send `action` on `target` (`None` for a create) as `attempt`, with the address for a
    /// create or an update. A call with no answer is `Err(ApiError::Transport)`.
    async fn write_address(
        &self,
        account: &str,
        action: AccountAction,
        target: Option<&str>,
        attempt: &str,
        command: Option<&AddressCommand>,
    ) -> Result<AccountAnswer, ApiError>;
    /// What came of `attempt` (Identity's attempt lookup), for any account-management action.
    async fn account_attempt(
        &self,
        action: AccountAction,
        target: Option<&str>,
        attempt: &str,
    ) -> Result<AccountAnswer, ApiError>;
}

impl Addresses for Caller<'_> {
    async fn shipping_addresses(&self, account: &str) -> Result<Vec<ShippingAddress>, ApiError> {
        let list: ShippingAddressList =
            self.read(&format!("/api/identity/accounts/{}/shipping-addresses", segment(account)), IDENTITY).await?;
        Ok(list.items)
    }

    async fn write_address(
        &self,
        account: &str,
        action: AccountAction,
        target: Option<&str>,
        attempt: &str,
        command: Option<&AddressCommand>,
    ) -> Result<AccountAnswer, ApiError> {
        let book = format!("/api/identity/accounts/{}/shipping-addresses", segment(account));
        let target = target.map(segment).unwrap_or_default();
        let (method, path) = match action {
            AccountAction::Create => (Method::POST, book),
            AccountAction::Update => (Method::PUT, format!("{book}/{target}")),
            AccountAction::Default => (Method::POST, format!("{book}/{target}/default")),
            AccountAction::Archive => (Method::POST, format!("{book}/{target}/archive")),
            AccountAction::UpdateProfile
            | AccountAction::UpdateUser
            | AccountAction::CreateApiKey
            | AccountAction::RotateApiKey
            | AccountAction::RevokeApiKey
            | AccountAction::CreateInvitation
            | AccountAction::ResendInvitation
            | AccountAction::CancelInvitation
            | AccountAction::ChangeRole
            | AccountAction::Revoke
            | AccountAction::Reinstate
            | AccountAction::Withdraw => {
                unreachable!("not in the address book: AccountCalls::update_profile, SecurityCalls, TeamCalls, ConsentCalls")
            }
        };
        let req = self.request(method, &path, IDENTITY).header(IDEMPOTENCY_KEY, attempt);
        let req = match command {
            Some(command) => req.json(command),
            None => req.json(&serde_json::json!({})),
        };
        let res = req.send().await?;
        let (status, receipt) = (res.status().as_u16(), Receipt::from_response(res.headers()));
        let body = res.text().await?;
        AccountAnswer::read(status, &body, receipt)
    }

    async fn account_attempt(
        &self,
        action: AccountAction,
        target: Option<&str>,
        attempt: &str,
    ) -> Result<AccountAnswer, ApiError> {
        let mut path = format!("{ACCOUNT_ATTEMPTS}?action={}", action.as_str());
        if let Some(target) = target {
            path.push_str(&format!("&target={}", segment(target)));
        }
        let res = self.request(Method::GET, &path, IDENTITY).header(IDEMPOTENCY_KEY, attempt).send().await?;
        let status = res.status().as_u16();
        let body = res.text().await?;
        AccountAnswer::read(status, &body, None)
    }
}

/// An account (Identity's `Account`), the fields the account page shows.
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(default)]
pub struct AccountProfile {
    pub account_id: String,
    pub name: String,
    pub display_name: String,
    pub account_type: String,
    pub status: String,
    pub badges: Vec<String>,
    pub founder_number: Option<u32>,
    /// Empty for the fallback the page builds from the actor (`buildActorAccountFallback`).
    pub updated_at: String,
}

/// Who is signed in, as Identity shows them (`CurrentActorDisplay`).
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(default)]
pub struct ActorDisplay {
    pub account: ActorAccount,
    pub membership: ActorMembership,
    pub user: ActorUser,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(default)]
pub struct ActorAccount {
    pub account_id: String,
    pub display_name: Option<String>,
    pub name: Option<String>,
    pub badges: Vec<String>,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(default)]
pub struct ActorMembership {
    pub membership_id: String,
    pub role_key: String,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(default)]
pub struct ActorUser {
    pub user_id: String,
    pub display_name: Option<String>,
    pub primary_email: Option<String>,
}

/// What a profile update sends (the `update-profile` action's two fields, as marketplace sends
/// them: the form's text as it is; Identity trims it).
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProfileCommand {
    pub name: String,
    pub display_name: String,
}

/// The signed-in account's own page (Identity's `accounts/{account}` and
/// `current-actor-display`), and its profile write, an account-management attempt like the
/// address book's.
pub trait AccountCalls {
    async fn account(&self, account: &str) -> Result<AccountProfile, ApiError>;
    async fn actor_display(&self) -> Result<ActorDisplay, ApiError>;
    /// Send the profile as `attempt`. A call with no answer is `Err(ApiError::Transport)`.
    async fn update_profile(&self, account: &str, attempt: &str, command: &ProfileCommand) -> Result<AccountAnswer, ApiError>;
}

impl AccountCalls for Caller<'_> {
    async fn account(&self, account: &str) -> Result<AccountProfile, ApiError> {
        self.read(&format!("/api/identity/accounts/{}", segment(account)), IDENTITY).await
    }

    async fn actor_display(&self) -> Result<ActorDisplay, ApiError> {
        self.read("/api/identity/current-actor-display", IDENTITY).await
    }

    async fn update_profile(&self, account: &str, attempt: &str, command: &ProfileCommand) -> Result<AccountAnswer, ApiError> {
        let path = format!("/api/identity/accounts/{}", segment(account));
        let res = self.request(Method::PUT, &path, IDENTITY).header(IDEMPOTENCY_KEY, attempt).json(command).send().await?;
        let (status, receipt) = (res.status().as_u16(), Receipt::from_response(res.headers()));
        let body = res.text().await?;
        AccountAnswer::read(status, &body, receipt)
    }
}

/// The signed-in user (Identity's `User`), the fields the security page shows.
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(default)]
pub struct SecurityUser {
    pub user_id: String,
    pub display_name: String,
    pub given_name: String,
    pub family_name: String,
    pub primary_email: Option<String>,
    pub auth_methods: Vec<String>,
    /// Every email and phone they have, which only the page after a first proof shows.
    #[serde(skip_serializing)]
    pub contact_methods: Vec<ContactMethod>,
    pub updated_at: String,
}

/// An email or a phone of a user.
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(default)]
pub struct ContactMethod {
    pub value: String,
}

/// Whether the signed-in user's password signs them in (Auth's `GET /api/auth/password`).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum PasswordStatus {
    None,
    Active,
    /// Set before the user proved an email or phone: it signs nobody in until they confirm it.
    NeedsConfirmation,
}

#[derive(Deserialize)]
struct PasswordState {
    status: PasswordStatus,
}

/// The signed-in user's passkeys (Auth's `GET /api/auth/passkeys`), newest first. `other_ways` is how else
/// they can sign in without one of them (`passkey` is another one), and `can_remove` is false while there
/// is none.
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Passkeys {
    pub items: Vec<Passkey>,
    #[serde(default)]
    pub other_ways: Vec<String>,
    pub can_remove: bool,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Passkey {
    pub id: String,
    pub added_at: String,
    pub last_used_at: Option<String>,
}

/// A member of an account (Identity's `Membership`), the fields the team page shows.
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(default)]
pub struct Membership {
    pub membership_id: String,
    pub user_id: String,
    pub user_display_name: Option<String>,
    pub user_primary_email: Option<String>,
    pub account_id: String,
    pub account_display_name: Option<String>,
    pub account_name: Option<String>,
    pub role_key: String,
    pub status: String,
}

/// An invitation to an account (Identity's `Invitation`), the fields the team page shows.
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(default)]
pub struct Invitation {
    pub invitation_id: String,
    pub email: String,
    pub account_id: String,
    pub account_display_name: Option<String>,
    pub account_name: Option<String>,
    pub role_key: String,
    pub status: String,
    pub expires_at: String,
    /// Pending as recorded, but past its expiry when the page was read: Identity no longer sends it.
    #[serde(skip_deserializing)]
    pub lapsed: bool,
}

impl Invitation {
    /// Marks a pending invitation whose expiry is at or before `now` as lapsed. An expiry that does
    /// not parse leaves it as recorded.
    pub fn mark_lapsed(&mut self, now: time::OffsetDateTime) {
        use time::format_description::well_known::Rfc3339;
        self.lapsed = self.status == "pending"
            && time::OffsetDateTime::parse(&self.expires_at, &Rfc3339).is_ok_and(|expires| expires <= now);
    }

    /// Pending and not lapsed: the only invitation Identity sends again.
    pub fn open(&self) -> bool {
        self.status == "pending" && !self.lapsed
    }
}

#[derive(Deserialize)]
struct TeamList<T> {
    #[serde(default = "Vec::new")]
    items: Vec<T>,
}

/// A committed create- or resend-invitation's answer: the invitation it recorded, and whether this
/// call recorded it (`false` for an attempt the API had already recorded).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Invited {
    pub invitation_id: String,
    pub newly: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CommittedBody {
    #[serde(default)]
    newly_committed: bool,
    receipt: Option<CommittedReceipt>,
    current: Option<CommittedOwner>,
}

#[derive(Deserialize)]
struct CommittedReceipt {
    result: Option<CommittedOwner>,
}

#[derive(Deserialize)]
struct CommittedOwner {
    id: Option<String>,
}

/// The account's team (Identity's `memberships` and `invitations`), as the signed-in member. Each
/// write is an account-management attempt, as the address book's are.
pub trait TeamCalls {
    /// The signed-in account's members, as far as Identity shows them to the caller, and its
    /// invitations when `invitations`: Identity lists only the caller's account to a member, and
    /// refuses its invitations to who may not manage it.
    async fn team(&self, invitations: bool) -> Result<(Vec<Membership>, Vec<Invitation>), ApiError>;
    /// Send `action` on `target` as `attempt` with `body` (a create's fields, or a role); with
    /// the invitation a committed create recorded.
    async fn write_team(
        &self,
        action: AccountAction,
        target: Option<&str>,
        attempt: &str,
        body: &serde_json::Value,
    ) -> Result<(AccountAnswer, Option<Invited>), ApiError>;
    /// Ask Auth to email an invitation's acceptance link, after the receipt the caller carries,
    /// from the browser's address (Auth limits these by address, as it does sign-ins).
    async fn invitation_link(&self, invitation: &str, client: Option<corten::ClientIp>) -> Result<(), ApiError>;
}

impl TeamCalls for Caller<'_> {
    async fn team(&self, invitations: bool) -> Result<(Vec<Membership>, Vec<Invitation>), ApiError> {
        let invited = async {
            if !invitations {
                return Ok(Vec::new());
            }
            self.read::<TeamList<Invitation>>("/api/identity/invitations", IDENTITY).await.map(|list| list.items)
        };
        let (members, invited) = tokio::join!(self.read::<TeamList<Membership>>("/api/identity/memberships", IDENTITY), invited);
        Ok((members?.items, invited?))
    }

    async fn write_team(
        &self,
        action: AccountAction,
        target: Option<&str>,
        attempt: &str,
        body: &serde_json::Value,
    ) -> Result<(AccountAnswer, Option<Invited>), ApiError> {
        let id = target.map(segment).unwrap_or_default();
        let (method, path) = match action {
            AccountAction::CreateInvitation => (Method::POST, "/api/identity/invitations".to_owned()),
            AccountAction::ResendInvitation => (Method::POST, format!("/api/identity/invitations/{id}/resend")),
            AccountAction::CancelInvitation => (Method::POST, format!("/api/identity/invitations/{id}/cancel")),
            AccountAction::ChangeRole => (Method::PUT, format!("/api/identity/memberships/{id}/role")),
            AccountAction::Revoke => (Method::POST, format!("/api/identity/memberships/{id}/revoke")),
            AccountAction::Reinstate => (Method::POST, format!("/api/identity/memberships/{id}/reinstate")),
            _ => unreachable!("not a team write: {}", action.as_str()),
        };
        let res = self.request(method, &path, IDENTITY).header(IDEMPOTENCY_KEY, attempt).json(body).send().await?;
        let (status, receipt) = (res.status().as_u16(), Receipt::from_response(res.headers()));
        let text = res.text().await?;
        let answer = AccountAnswer::read(status, &text, receipt)?;
        let invited = match (&answer, action) {
            (AccountAnswer::Committed(_), AccountAction::CreateInvitation | AccountAction::ResendInvitation) => invited(&text),
            _ => None,
        };
        Ok((answer, invited))
    }

    async fn invitation_link(&self, invitation: &str, client: Option<corten::ClientIp>) -> Result<(), ApiError> {
        let landing = format!("/invite/{}", segment(invitation));
        let body = serde_json::json!({ "invitationId": invitation, "landingPath": landing });
        let req = self.request(Method::POST, "/api/auth/invitations/acceptance-link/request", AUTH).json(&body);
        self.write::<serde_json::Value>(from_visitor(req, client)).await.map(|_| ())
    }
}

/// An account's ratings as a seller and as a buyer (Reputation's `ReviewSummary`).
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(default)]
pub struct ReviewSummary {
    pub account_id: String,
    pub account_display_name: Option<String>,
    pub average_rating_as_seller: Option<String>,
    pub review_count_as_seller: u64,
    pub rating_count_as_seller: u64,
    pub rating_1_count_as_seller: u64,
    pub rating_2_count_as_seller: u64,
    pub rating_3_count_as_seller: u64,
    pub rating_4_count_as_seller: u64,
    pub rating_5_count_as_seller: u64,
    pub average_rating_as_buyer: Option<String>,
    pub review_count_as_buyer: u64,
    pub rating_count_as_buyer: u64,
    pub rating_1_count_as_buyer: u64,
    pub rating_2_count_as_buyer: u64,
    pub rating_3_count_as_buyer: u64,
    pub rating_4_count_as_buyer: u64,
    pub rating_5_count_as_buyer: u64,
}

/// A review on the account's review pages (Reputation's `ReviewListItem`), the fields they show.
/// `rating` and `feedback` are none while a received review is not revealed yet (double blind).
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(default)]
pub struct ReviewItem {
    pub review_id: String,
    pub order_id: String,
    pub author_account_id: String,
    pub author_display_name: Option<String>,
    pub subject_account_id: String,
    pub subject_display_name: Option<String>,
    pub author_role: String,
    pub rating: Option<u8>,
    pub feedback: Option<String>,
    pub status: String,
    /// When it was written, which the lists and the review's page say.
    pub submitted_at: Option<String>,
    pub revealed_at: Option<String>,
    pub held: bool,
    pub withdrawn_by_actor_type: Option<String>,
    pub feedback_redacted_at: Option<String>,
    pub reply_id: Option<String>,
    pub reply_feedback: Option<String>,
    pub reply_status: Option<String>,
    pub scoring_disposition: Option<String>,
    pub disposition_reason_code: Option<String>,
    pub resolution_context: Option<String>,
    pub remedy_kind: Option<String>,
}

impl ReviewItem {
    /// Whether it may be reported: active, revealed and not held.
    pub fn reportable(&self) -> bool {
        self.status == "active" && self.revealed_at.is_some() && !self.held
    }

    /// The account's reply, while the review and the reply are both shown.
    pub fn reply(&self) -> Option<&str> {
        self.reply_feedback.as_deref().filter(|_| self.reportable() && self.reply_status.as_deref() == Some("active"))
    }
}

/// The account's reviews (Reputation's `/api/marketplace/reviews` reads), as the account signed in.
pub trait ReviewCalls {
    /// The account's ratings (`GET /accounts/{id}/review-summary`).
    async fn review_summary(&self, account: &str) -> Result<ReviewSummary, ApiError>;
    /// Its ten newest revealed reviews (`GET /accounts/{id}/reviews`), as the summary shows them.
    async fn account_reviews(&self, account: &str) -> Result<Vec<ReviewItem>, ApiError>;
    /// The reviews others left the account (`received`) or it left (`written`), the first 100, in
    /// one role or both.
    async fn review_list(&self, which: &str, role: Option<&str>) -> Result<Vec<ReviewItem>, ApiError>;
    /// A review the account wrote or received (`GET /reviews/{id}`).
    async fn review(&self, review: &str) -> Result<ReviewItem, ApiError>;
    /// The account's one public response to a review it received (`POST /reviews/{id}/reply`). The
    /// answer is the write's receipt. Sent as `attempt` (`attemptId`), which Marketplace applies
    /// once.
    async fn reply_to_review(&self, review: &str, attempt: &str, feedback: &str) -> Result<Option<Receipt>, ApiError>;
    /// Whether the account may review the other side of `order`
    /// (`GET /reviews/opportunities/orders/{id}`); `None` when it has no such order.
    async fn review_opportunity(&self, order: &str) -> Result<Option<ReviewOpportunity>, ApiError>;
    /// Submit a review of the order's other side (`POST /reviews`): the review's id and the
    /// write's receipt. Sent as `attempt` (`attemptId`), which Marketplace applies once.
    async fn submit_review(
        &self,
        attempt: &str,
        order: &str,
        subject: &str,
        rating: i64,
        feedback: &str,
    ) -> Result<(String, Option<Receipt>), ApiError>;
}

impl ReviewCalls for Caller<'_> {
    async fn review_summary(&self, account: &str) -> Result<ReviewSummary, ApiError> {
        self.read(&format!("/api/marketplace/accounts/{}/review-summary", segment(account)), MARKETPLACE).await
    }

    async fn account_reviews(&self, account: &str) -> Result<Vec<ReviewItem>, ApiError> {
        let path = format!("/api/marketplace/accounts/{}/reviews?limit=10&offset=0", segment(account));
        Ok(self.read::<TeamList<ReviewItem>>(&path, MARKETPLACE).await?.items)
    }

    async fn review_list(&self, which: &str, role: Option<&str>) -> Result<Vec<ReviewItem>, ApiError> {
        let mut path = format!("/api/marketplace/reviews/{which}?limit=100&offset=0");
        if let Some(role) = role {
            path.push_str(&format!("&role={}", segment(role)));
        }
        Ok(self.read::<TeamList<ReviewItem>>(&path, MARKETPLACE).await?.items)
    }

    async fn review(&self, review: &str) -> Result<ReviewItem, ApiError> {
        self.read(&format!("/api/marketplace/reviews/{}", segment(review)), MARKETPLACE).await
    }

    async fn reply_to_review(&self, review: &str, attempt: &str, feedback: &str) -> Result<Option<Receipt>, ApiError> {
        let path = format!("/api/marketplace/reviews/{}/reply", segment(review));
        let body = serde_json::json!({ "attemptId": attempt, "feedback": feedback });
        let req = self.request(Method::POST, &path, MARKETPLACE).json(&body);
        Ok(self.write::<serde::de::IgnoredAny>(req).await?.1)
    }

    async fn review_opportunity(&self, order: &str) -> Result<Option<ReviewOpportunity>, ApiError> {
        let path = format!("/api/marketplace/reviews/opportunities/orders/{}", segment(order));
        match self.read(&path, MARKETPLACE).await {
            Ok(opportunity) => Ok(Some(opportunity)),
            Err(error) if error.status() == Some(StatusCode::NOT_FOUND) => Ok(None),
            Err(error) => Err(error),
        }
    }

    async fn submit_review(
        &self,
        attempt: &str,
        order: &str,
        subject: &str,
        rating: i64,
        feedback: &str,
    ) -> Result<(String, Option<Receipt>), ApiError> {
        #[derive(Deserialize)]
        struct Submitted {
            id: String,
        }
        let body = serde_json::json!({
            "attemptId": attempt, "orderId": order, "subjectAccountId": subject, "rating": rating, "feedback": feedback,
        });
        let req = self.request(Method::POST, "/api/marketplace/reviews", MARKETPLACE).json(&body);
        let (submitted, receipt) = self.write::<Submitted>(req).await?;
        Ok((submitted.id, receipt))
    }
}

/// A consent the user or its account gave (Identity's `Consent`), the fields the history shows.
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(default)]
pub struct Consent {
    pub consent_id: String,
    pub subject_type: String,
    pub user_id: Option<String>,
    pub account_id: Option<String>,
    pub policy_key: String,
    pub policy_version: String,
    pub status: String,
    pub recorded_at: String,
    pub withdrawn_at: Option<String>,
    pub updated_at: String,
    pub is_current: bool,
}

/// An active document and the exact decision Identity will accept for this viewer.
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Agreement {
    pub policy_key: String,
    pub version: String,
    pub content_fingerprint: String,
    pub revision: String,
    pub accepted: bool,
    pub can_accept: bool,
    pub other_account: bool,
}

/// The user's consent history (Identity's `consents`), as the signed-in user. A withdrawal is an
/// account-management attempt, as the address book's writes are.
pub trait ConsentCalls {
    async fn agreements(&self) -> Result<Vec<Agreement>, ApiError>;
    async fn agree(&self, form: &crate::consents::ConsentInput) -> Result<Option<Receipt>, ApiError>;
    /// The user's consents, newest first, as marketplace's loader asks (the first 50). Identity
    /// lists only the signed-in user's own, whatever the query names.
    async fn consents(&self, user: &str, account: &str) -> Result<Vec<Consent>, ApiError>;
    /// Withdraw `consent` as `attempt`.
    async fn withdraw_consent(&self, consent: &str, attempt: &str) -> Result<AccountAnswer, ApiError>;
}

impl ConsentCalls for Caller<'_> {
    async fn agreements(&self) -> Result<Vec<Agreement>, ApiError> {
        #[derive(Deserialize)]
        struct Active {
            agreements: Vec<Agreement>,
        }
        let active: Active = self.read("/api/identity/consents/agreements", IDENTITY).await?;
        Ok(active.agreements)
    }

    async fn agree(&self, form: &crate::consents::ConsentInput) -> Result<Option<Receipt>, ApiError> {
        #[derive(Deserialize)]
        struct Accepted {
            accepted: bool,
        }
        let req = self
            .request(Method::POST, "/api/identity/consents/agreements/accept", IDENTITY)
            .json(&serde_json::json!({"policyKey":form.policy_key,"version":form.version,
                "contentFingerprint":form.fingerprint,"revision":form.revision,"accepted":form.agree == "yes"}));
        let (answer, receipt) = self.write::<Accepted>(req).await?;
        if !answer.accepted || receipt.as_ref().is_some_and(|r| !r.has_source(IDENTITY)) {
            return Err(ApiError::Status { status: StatusCode::BAD_GATEWAY, code: None, message: String::new() });
        }
        Ok(receipt)
    }

    async fn consents(&self, user: &str, account: &str) -> Result<Vec<Consent>, ApiError> {
        let path = format!("/api/identity/consents?limit=50&offset=0&userId={}&accountId={}", segment(user), segment(account));
        let list: TeamList<Consent> = self.read(&path, IDENTITY).await?;
        Ok(list.items)
    }

    async fn withdraw_consent(&self, consent: &str, attempt: &str) -> Result<AccountAnswer, ApiError> {
        let path = format!("/api/identity/consents/{}/withdraw", segment(consent));
        let res = self
            .request(Method::POST, &path, IDENTITY)
            .header(IDEMPOTENCY_KEY, attempt)
            .json(&serde_json::json!({}))
            .send()
            .await?;
        let (status, receipt) = (res.status().as_u16(), Receipt::from_response(res.headers()));
        let text = res.text().await?;
        AccountAnswer::read(status, &text, receipt)
    }
}

/// The invitation a committed create's body names (`receipt.result.id`, else `current.id`).
fn invited(body: &str) -> Option<Invited> {
    let parsed: CommittedBody = serde_json::from_str(body).ok()?;
    let id = parsed.receipt.and_then(|r| r.result).and_then(|o| o.id).or_else(|| parsed.current.and_then(|o| o.id))?;
    Some(Invited { invitation_id: id, newly: parsed.newly_committed })
}

/// An API key (Identity's `ApiKey`), never its secret.
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(default)]
pub struct ApiKey {
    pub api_key_id: String,
    pub user_id: String,
    pub name: String,
    pub key_prefix: String,
    pub status: String,
    pub last_used_at: Option<String>,
    pub updated_at: String,
}

#[derive(Deserialize)]
struct ApiKeyList {
    #[serde(default)]
    items: Vec<ApiKey>,
}

/// What a user profile update sends (the `update-user` action's three fields, as typed).
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UserCommand {
    pub display_name: String,
    pub given_name: String,
    pub family_name: String,
}

/// What a key's create or rotate said about its secret. The secret is in this answer only: the
/// API keeps its hash, and its attempt lookup never returns it.
#[derive(Clone, Default, PartialEq, Eq, Serialize)]
#[serde(tag = "state", rename_all = "kebab-case")]
pub enum KeySecret {
    /// Nothing to show (any other write, or no secret in the answer).
    #[default]
    None,
    /// The new secret of `key`, this once.
    Issued { key: String, secret: String },
    /// The write was recorded before (a repeated attempt): its secret cannot be shown again.
    Unrecoverable,
}

/// Never the secret, so a log line cannot carry it.
impl std::fmt::Debug for KeySecret {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            KeySecret::None => f.write_str("None"),
            KeySecret::Issued { key, .. } => f.debug_struct("Issued").field("key", key).finish_non_exhaustive(),
            KeySecret::Unrecoverable => f.write_str("Unrecoverable"),
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SecretBody {
    newly_committed: Option<bool>,
    secret: Option<String>,
    secret_state: Option<String>,
    current: Option<SecretOwner>,
}

#[derive(Deserialize)]
struct SecretOwner {
    id: Option<String>,
}

/// The longest secret marketplace takes (`validateCommittedResult`).
const SECRET_MAX: usize = 200;

/// `answer` and the secret its `body` carries, as marketplace's `clientResult` reads them: a
/// secret only on a newly committed create or rotate, at most 200 characters, with the key's id;
/// anything else carrying one cannot be trusted, and is `Indeterminate`. A lookup (`lookup`)
/// never carries the secret, so one that does is `Indeterminate` too.
fn key_secret(action: AccountAction, answer: AccountAnswer, body: &str, lookup: bool) -> (AccountAnswer, KeySecret) {
    if !matches!(answer, AccountAnswer::Committed(_)) {
        return (answer, KeySecret::None);
    }
    let Ok(body) = serde_json::from_str::<SecretBody>(body) else { return (answer, KeySecret::None) };
    let issues = matches!(action, AccountAction::CreateApiKey | AccountAction::RotateApiKey);
    match (body.secret, body.secret_state.as_deref()) {
        (Some(secret), None)
            if !lookup && issues && body.newly_committed == Some(true) && !secret.is_empty() && secret.len() <= SECRET_MAX =>
        {
            match body.current.and_then(|c| c.id).filter(|id| !id.is_empty()) {
                Some(key) => (answer, KeySecret::Issued { key, secret }),
                None => (AccountAnswer::Indeterminate, KeySecret::None),
            }
        }
        (Some(_), _) => (AccountAnswer::Indeterminate, KeySecret::None),
        (None, Some("committed-secret-unrecoverable")) if issues && body.newly_committed != Some(true) => {
            (answer, KeySecret::Unrecoverable)
        }
        (None, Some(_)) => (AccountAnswer::Indeterminate, KeySecret::None),
        (None, None) => (answer, KeySecret::None),
    }
}

/// The request with the browser's `Host`, as the ingress passes it on: the API reads its public
/// origin from `Host` where it does not trust `X-Forwarded-Host` (locally).
pub fn as_sent(sent: RequestBuilder, headers: &HeaderMap) -> RequestBuilder {
    match headers.get(header::HOST).and_then(|v| v.to_str().ok()) {
        Some(host) => sent.header(header::HOST.as_str(), host),
        None => sent,
    }
}

/// The same with the browser's `Origin` and `Sec-Fetch-Site`, for a write the API takes only from its
/// own origin.
pub fn as_posted(sent: RequestBuilder, headers: &HeaderMap) -> RequestBuilder {
    [header::ORIGIN.as_str(), "sec-fetch-site"].into_iter().fold(as_sent(sent, headers), |sent, name| {
        match headers.get(name).and_then(|v| v.to_str().ok()) {
            Some(value) => sent.header(name, value),
            None => sent,
        }
    })
}

/// The security page (Identity's `users/{user}` and `api-keys`), as the signed-in user, and its
/// writes: account-management attempts like the address book's, but for the password and a passkey,
/// which are Auth's.
pub trait SecurityCalls {
    async fn user(&self, user: &str) -> Result<SecurityUser, ApiError>;
    /// The signed-in user's keys: Identity lists only the caller's own keys to a user.
    async fn api_keys(&self) -> Result<Vec<ApiKey>, ApiError>;
    /// Send the user's profile as `attempt`. A call with no answer is `Err(ApiError::Transport)`.
    async fn update_user(&self, user: &str, attempt: &str, command: &UserCommand) -> Result<AccountAnswer, ApiError>;
    /// Create a key named `name` for `user` (`target` none), or rotate or revoke `target`, as
    /// `attempt`; with the secret a create or rotate issued.
    async fn write_key(
        &self,
        user: &str,
        action: AccountAction,
        target: Option<&str>,
        attempt: &str,
        name: Option<&str>,
    ) -> Result<(AccountAnswer, KeySecret), ApiError>;
    /// What came of a security write's `attempt`: never its secret, but whether it is lost.
    async fn security_attempt(
        &self,
        action: AccountAction,
        target: Option<&str>,
        attempt: &str,
    ) -> Result<(AccountAnswer, KeySecret), ApiError>;
    /// Set the signed-in user's password to `new`, with their `current` one or none, for the browser
    /// that sent `headers`. The write's receipt when there is one.
    async fn set_password(&self, headers: &HeaderMap, current: &str, new: &str) -> Result<Option<Receipt>, ApiError>;
    /// Whether the signed-in user's password signs them in.
    async fn password_status(&self) -> Result<PasswordStatus, ApiError>;
    /// Put the password that waits for confirmation back in use, for the browser that sent `headers`.
    async fn confirm_password(&self, headers: &HeaderMap, password: &str) -> Result<(), ApiError>;
    /// Add the passkey `credential` is of to the signed-in user, for the browser that sent `headers`. The
    /// write's receipt when there is one.
    async fn add_passkey(&self, headers: &HeaderMap, credential: &Credential<'_>) -> Result<Option<Receipt>, ApiError>;
    /// The signed-in user's own passkeys.
    async fn passkeys(&self) -> Result<Passkeys, ApiError>;
    /// Remove the signed-in user's passkey `id`, for the browser that sent `headers`. The write's receipt
    /// when there is one.
    async fn remove_passkey(&self, headers: &HeaderMap, id: &str) -> Result<Option<Receipt>, ApiError>;
}

impl SecurityCalls for Caller<'_> {
    async fn set_password(&self, headers: &HeaderMap, current: &str, new: &str) -> Result<Option<Receipt>, ApiError> {
        let body = serde_json::json!({ "currentPassword": current, "newPassword": new });
        let req = as_posted(self.request(Method::POST, "/api/auth/password", AUTH), headers).json(&body);
        self.write::<serde_json::Value>(req).await.map(|(_, receipt)| receipt)
    }

    async fn password_status(&self) -> Result<PasswordStatus, ApiError> {
        self.read::<PasswordState>("/api/auth/password", AUTH).await.map(|state| state.status)
    }

    async fn confirm_password(&self, headers: &HeaderMap, password: &str) -> Result<(), ApiError> {
        let body = serde_json::json!({ "password": password });
        let req = as_posted(self.request(Method::POST, "/api/auth/password/confirm", AUTH), headers).json(&body);
        self.write::<serde_json::Value>(req).await.map(|_| ())
    }

    async fn add_passkey(&self, headers: &HeaderMap, credential: &Credential<'_>) -> Result<Option<Receipt>, ApiError> {
        let mut body = credential.json();
        body.insert("label".into(), PASSKEY_LABEL.into());
        // Without it Auth registers a new person.
        body.insert("addToSignedInUser".into(), true.into());
        let req = as_posted(self.request(Method::POST, "/api/auth/passkeys/register", AUTH), headers).json(&body);
        self.write::<serde_json::Value>(req).await.map(|(_, receipt)| receipt)
    }

    async fn passkeys(&self) -> Result<Passkeys, ApiError> {
        self.read("/api/auth/passkeys", AUTH).await
    }

    async fn remove_passkey(&self, headers: &HeaderMap, id: &str) -> Result<Option<Receipt>, ApiError> {
        let path = format!("/api/auth/passkeys/{}/remove", segment(id));
        let req = as_posted(self.request(Method::POST, &path, AUTH), headers).json(&serde_json::json!({}));
        self.write::<serde_json::Value>(req).await.map(|(_, receipt)| receipt)
    }

    async fn user(&self, user: &str) -> Result<SecurityUser, ApiError> {
        self.read(&format!("/api/identity/users/{}", segment(user)), IDENTITY).await
    }

    async fn api_keys(&self) -> Result<Vec<ApiKey>, ApiError> {
        let list: ApiKeyList = self.read("/api/identity/api-keys", IDENTITY).await?;
        Ok(list.items)
    }

    async fn update_user(&self, user: &str, attempt: &str, command: &UserCommand) -> Result<AccountAnswer, ApiError> {
        let path = format!("/api/identity/users/{}", segment(user));
        let res = self.request(Method::PUT, &path, IDENTITY).header(IDEMPOTENCY_KEY, attempt).json(command).send().await?;
        let (status, receipt) = (res.status().as_u16(), Receipt::from_response(res.headers()));
        let body = res.text().await?;
        AccountAnswer::read(status, &body, receipt)
    }

    async fn write_key(
        &self,
        user: &str,
        action: AccountAction,
        target: Option<&str>,
        attempt: &str,
        name: Option<&str>,
    ) -> Result<(AccountAnswer, KeySecret), ApiError> {
        let key = target.map(segment).unwrap_or_default();
        let (path, body) = match action {
            AccountAction::CreateApiKey => {
                ("/api/identity/api-keys".to_owned(), serde_json::json!({ "userId": user, "name": name.unwrap_or_default() }))
            }
            AccountAction::RotateApiKey => (format!("/api/identity/api-keys/{key}/rotate"), serde_json::json!({})),
            AccountAction::RevokeApiKey => (format!("/api/identity/api-keys/{key}/revoke"), serde_json::json!({})),
            _ => unreachable!("not a key write: {}", action.as_str()),
        };
        let res = self.request(Method::POST, &path, IDENTITY).header(IDEMPOTENCY_KEY, attempt).json(&body).send().await?;
        let (status, receipt) = (res.status().as_u16(), Receipt::from_response(res.headers()));
        let text = res.text().await?;
        let answer = AccountAnswer::read(status, &text, receipt)?;
        Ok(key_secret(action, answer, &text, false))
    }

    async fn security_attempt(
        &self,
        action: AccountAction,
        target: Option<&str>,
        attempt: &str,
    ) -> Result<(AccountAnswer, KeySecret), ApiError> {
        let mut path = format!("{ACCOUNT_ATTEMPTS}?action={}", action.as_str());
        if let Some(target) = target {
            path.push_str(&format!("&target={}", segment(target)));
        }
        let res = self.request(Method::GET, &path, IDENTITY).header(IDEMPOTENCY_KEY, attempt).send().await?;
        let status = res.status().as_u16();
        let text = res.text().await?;
        let answer = AccountAnswer::read(status, &text, None)?;
        Ok(key_secret(action, answer, &text, true))
    }
}

const AUTH: &str = "auth";

/// A sign-in session (Auth's `SessionRow`), the fields the session pages show.
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(default)]
pub struct SessionRecord {
    pub session_id: String,
    pub user_id: String,
    pub user_display_name: Option<String>,
    pub user_primary_email: Option<String>,
    pub account_id: String,
    pub account_display_name: Option<String>,
    pub account_name: Option<String>,
    pub available_account_ids: Vec<String>,
    pub authentication_method: String,
    pub status: String,
    pub started_at: Option<String>,
    pub expires_at: String,
    pub updated_at: String,
}

impl SessionRecord {
    /// Who it is for, as marketplace names them: the display name, else the email, else the id.
    pub fn user(&self) -> &str {
        self.user_display_name.as_deref().or(self.user_primary_email.as_deref()).unwrap_or(&self.user_id)
    }

    /// The account it acts for: the display name, else the name, else the id.
    pub fn account(&self) -> &str {
        self.account_display_name.as_deref().or(self.account_name.as_deref()).unwrap_or(&self.account_id)
    }

    /// The accounts it could switch to: the available ones but the one it acts for.
    pub fn others(&self) -> impl Iterator<Item = &str> {
        self.available_account_ids.iter().map(String::as_str).filter(|id| *id != self.account_id)
    }
}

#[derive(Deserialize)]
struct SessionList {
    #[serde(default)]
    items: Vec<SessionRecord>,
    #[serde(default)]
    total: u64,
}

/// A write to a session: sign it out, or make it act for another of its accounts.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SessionWrite<'a> {
    Revoke,
    Switch(&'a str),
}

#[derive(Deserialize)]
struct ErrorBody {
    error: Option<ErrorCode>,
}

#[derive(Deserialize)]
struct ErrorCode {
    code: Option<String>,
}

/// The signed-in user's sessions (Auth's `sessions`) and their two writes. Neither write is an
/// attempt: Auth takes no `Idempotency-Key` for them, and names a refusal by its error code.
pub trait SessionCalls {
    /// A page of sessions, newest first, and how many there are, as Auth answers it: a user's own
    /// sessions, but every user's to a platform admin, as on marketplace-web
    /// ([chase-sets/chase-sets#11822](https://github.com/chase-sets/chase-sets/issues/11822)).
    async fn sessions(&self, status: Option<&str>, limit: u32, offset: u32) -> Result<(Vec<SessionRecord>, u64), ApiError>;
    async fn session(&self, id: &str) -> Result<SessionRecord, ApiError>;
    /// Send `write`; the write's receipt when it is done. A call with no answer is
    /// `Err(ApiError::Transport)`.
    async fn session_write(&self, id: &str, write: SessionWrite<'_>) -> Result<Option<String>, ApiError>;
}

impl SessionCalls for Caller<'_> {
    async fn sessions(&self, status: Option<&str>, limit: u32, offset: u32) -> Result<(Vec<SessionRecord>, u64), ApiError> {
        let mut path = format!("/api/auth/sessions?limit={limit}&offset={offset}");
        if let Some(status) = status {
            path.push_str(&format!("&status={}", segment(status)));
        }
        let list: SessionList = self.read(&path, AUTH).await?;
        Ok((list.items, list.total))
    }

    async fn session(&self, id: &str) -> Result<SessionRecord, ApiError> {
        self.read(&format!("/api/auth/sessions/{}", segment(id)), AUTH).await
    }

    async fn session_write(&self, id: &str, write: SessionWrite<'_>) -> Result<Option<String>, ApiError> {
        let (path, body) = match write {
            SessionWrite::Revoke => (format!("/api/auth/sessions/{}/revoke", segment(id)), serde_json::json!({})),
            SessionWrite::Switch(account) => {
                (format!("/api/auth/sessions/{}/switch-account", segment(id)), serde_json::json!({ "accountId": account }))
            }
        };
        let res = self.request(Method::POST, &path, AUTH).json(&body).send().await?;
        let status = StatusCode::from_u16(res.status().as_u16()).unwrap_or(StatusCode::BAD_GATEWAY);
        let receipt = Receipt::from_response(res.headers());
        if status.is_success() {
            return Ok(receipt.map(|r| r.param()));
        }
        let code = serde_json::from_str::<ErrorBody>(&res.text().await?).ok().and_then(|b| b.error).and_then(|e| e.code);
        Err(ApiError::Status { status, code, message: String::new() })
    }
}

/// Auth's UCP OAuth routes, which the connected agents pages call. Each needs an interactive
/// session and answers a refusal with `{ "error": .. }` or `{ "state": .. }`, so a refusal is read
/// by its status.
const UCP_OAUTH: &str = "/ucp/oauth";

/// What a grant may spend (`AgentGrantSpendingMandate`): each cap in cents, none for no cap.
#[derive(Clone, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(default)]
pub struct SpendingMandate {
    pub max_per_order_cents: Option<i64>,
    pub daily_cap_cents: Option<i64>,
    pub monthly_cap_cents: Option<i64>,
    pub human_present_required: bool,
    pub allowed_rails: Vec<String>,
}

/// What a grant spent today and this month, in cents (`AgentGrantSpend`).
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(default)]
pub struct GrantSpend {
    pub daily_cents: i64,
    pub monthly_cents: i64,
}

/// A connected agent (`AgentGrant`), the fields the pages show.
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(default)]
pub struct AgentGrant {
    pub id: String,
    pub account_id: Option<String>,
    pub platform_profile_url: String,
    pub client_id: String,
    pub client_name: Option<String>,
    pub client_uri: Option<String>,
    pub scopes: Vec<String>,
    pub status: String,
    pub granted_at: String,
    pub revoked_at: Option<String>,
    pub spending_mandate: Option<SpendingMandate>,
    pub spend: Option<GrantSpend>,
}

impl AgentGrant {
    /// Its name, as marketplace's `clientLabel`: the client's name, else its address, else the
    /// platform's profile.
    pub fn name(&self) -> &str {
        self.client_name.as_deref().or(self.client_uri.as_deref()).unwrap_or(&self.platform_profile_url)
    }
}

#[derive(Deserialize)]
struct GrantList {
    #[serde(default)]
    authorizations: Vec<AgentGrant>,
}

/// A grant's page read (`GET /authorizations/{id}`): the grant, whether it can be revoked now,
/// and whether revocation runs as an attempt that is confirmed (`revocation_active`).
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(default)]
pub struct GrantDetail {
    pub authorization: AgentGrant,
    pub revocation_available: bool,
    pub revocation_active: bool,
}

/// One call an agent made with its grant (`AgentGrantActivityRecord`). `reason_code` is one of Auth's
/// closed set.
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(default)]
pub struct GrantActivity {
    pub id: String,
    pub occurred_at: String,
    pub outcome: String,
    pub method: String,
    pub tool_name: Option<String>,
    pub resource_uri: Option<String>,
    pub reason_code: Option<String>,
}

impl GrantActivity {
    /// What was called: the tool, else the resource, else the method.
    pub fn called(&self) -> &str {
        self.tool_name.as_deref().or(self.resource_uri.as_deref()).unwrap_or(&self.method)
    }
}

#[derive(Deserialize)]
struct ActivityPage {
    #[serde(default)]
    activity: Vec<GrantActivity>,
}

/// A grant's order-update webhook (`AgentGrantWebhook`). `signing_secret` is only in the answer
/// to the save that made it. `callback_url_accepted` is in a read's answer: `false` when updates
/// are not sent to the saved address. `delivery_problem` too: why the last update sent there failed.
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(default)]
pub struct GrantWebhook {
    pub callback_url: String,
    pub callback_url_accepted: Option<bool>,
    pub delivery_problem: Option<WebhookProblem>,
    pub signing_secret_preview: Option<String>,
    pub signing_secret: Option<String>,
}

/// Why the last order update to a webhook's address failed, and when.
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(default)]
pub struct WebhookProblem {
    pub reason: String,
    pub response_status: Option<u16>,
    pub at: String,
}

#[derive(Deserialize)]
struct WebhookBody {
    webhook: Option<GrantWebhook>,
}

/// What a revoke answered: `{ "revoked": .. }` alone, while revocation is not an attempt, or the
/// attempt's receipt as sent, which the page checks before believing it.
#[derive(Clone, Debug, PartialEq)]
pub enum RevokeAnswer {
    Plain,
    Receipt(serde_json::Value),
}

/// An OAuth consent request (`GET /consent`): who asks, where the answer goes, the account it would
/// act for and the user's other accounts, and the authorize address that asks again (after Use
/// another account).
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(default, rename_all = "camelCase")]
pub struct AgentConsent {
    pub client_name: String,
    pub redirect_origin: String,
    #[serde(skip_serializing)]
    pub session_id: String,
    pub account_id: String,
    pub account_name: String,
    pub scopes: Vec<String>,
    pub operator_grant_expires_at: Option<String>,
    pub memberships: Vec<ConsentMembership>,
    pub authorize_path: String,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(default, rename_all = "camelCase")]
pub struct ConsentMembership {
    pub account_id: String,
    pub account_name: String,
}

#[derive(Deserialize)]
struct ConsentBody {
    consent: AgentConsent,
}

/// The connected agents pages' calls (`/ucp/oauth`), as the signed-in user.
pub trait AgentCalls {
    async fn agent_grants(&self) -> Result<Vec<AgentGrant>, ApiError>;
    async fn agent_grant(&self, id: &str) -> Result<GrantDetail, ApiError>;
    /// The grant's newest 50 calls, as marketplace's loader reads them.
    async fn agent_activity(&self, id: &str) -> Result<Vec<GrantActivity>, ApiError>;
    async fn agent_webhook(&self, id: &str) -> Result<Option<GrantWebhook>, ApiError>;
    /// Save the webhook's address, or disable it (`None`); the webhook as it now is.
    async fn save_agent_webhook(&self, id: &str, callback_url: Option<&str>) -> Result<Option<GrantWebhook>, ApiError>;
    async fn save_agent_mandate(&self, id: &str, mandate: &SpendingMandate) -> Result<(), ApiError>;
    /// Revoke the grant as `attempt` (`Idempotency-Key` and `attempt_id`). A call with no answer
    /// is `Err(ApiError::Transport)`.
    async fn revoke_agent_grant(&self, id: &str, attempt: &str) -> Result<RevokeAnswer, ApiError>;
    /// What came of the revoke `attempt`, as sent.
    async fn agent_revocation(&self, id: &str, attempt: &str) -> Result<serde_json::Value, ApiError>;
    async fn agent_consent(&self, token: &str) -> Result<AgentConsent, ApiError>;
}

impl AgentCalls for Caller<'_> {
    async fn agent_grants(&self) -> Result<Vec<AgentGrant>, ApiError> {
        let list: GrantList = self.read(&format!("{UCP_OAUTH}/authorizations"), AUTH).await?;
        Ok(list.authorizations)
    }

    async fn agent_grant(&self, id: &str) -> Result<GrantDetail, ApiError> {
        self.read(&format!("{UCP_OAUTH}/authorizations/{}", segment(id)), AUTH).await
    }

    async fn agent_activity(&self, id: &str) -> Result<Vec<GrantActivity>, ApiError> {
        let path = format!("{UCP_OAUTH}/authorizations/{}/activity?limit=50&offset=0", segment(id));
        let page: ActivityPage = self.read(&path, AUTH).await?;
        Ok(page.activity)
    }

    async fn agent_webhook(&self, id: &str) -> Result<Option<GrantWebhook>, ApiError> {
        let body: WebhookBody = self.read(&format!("{UCP_OAUTH}/authorizations/{}/webhook", segment(id)), AUTH).await?;
        Ok(body.webhook)
    }

    async fn save_agent_webhook(&self, id: &str, callback_url: Option<&str>) -> Result<Option<GrantWebhook>, ApiError> {
        let path = format!("{UCP_OAUTH}/authorizations/{}/webhook", segment(id));
        let req = self.request(Method::PUT, &path, AUTH).json(&serde_json::json!({ "callback_url": callback_url }));
        let (body, _): (WebhookBody, _) = self.write(req).await?;
        Ok(body.webhook)
    }

    async fn save_agent_mandate(&self, id: &str, mandate: &SpendingMandate) -> Result<(), ApiError> {
        let path = format!("{UCP_OAUTH}/authorizations/{}/mandate", segment(id));
        let (_, _): (serde_json::Value, _) = self.write(self.request(Method::PUT, &path, AUTH).json(mandate)).await?;
        Ok(())
    }

    async fn revoke_agent_grant(&self, id: &str, attempt: &str) -> Result<RevokeAnswer, ApiError> {
        let path = format!("{UCP_OAUTH}/authorizations/{}/revoke", segment(id));
        let req = self.request(Method::POST, &path, AUTH).header(IDEMPOTENCY_KEY, attempt);
        let (body, _): (serde_json::Value, _) = self.write(req.json(&serde_json::json!({ "attempt_id": attempt }))).await?;
        let plain = body.as_object().is_some_and(|o| o.len() == 1 && o.get("revoked").is_some_and(serde_json::Value::is_boolean));
        Ok(if plain { RevokeAnswer::Plain } else { RevokeAnswer::Receipt(body) })
    }

    async fn agent_revocation(&self, id: &str, attempt: &str) -> Result<serde_json::Value, ApiError> {
        self.read(&format!("{UCP_OAUTH}/authorizations/{}/revocation/{}", segment(id), segment(attempt)), AUTH).await
    }

    async fn agent_consent(&self, token: &str) -> Result<AgentConsent, ApiError> {
        let body: ConsentBody = self.read(&format!("{UCP_OAUTH}/consent?consent_token={}", segment(token)), AUTH).await?;
        Ok(body.consent)
    }
}

#[cfg(test)]
mod security_tests {
    use super::*;

    const ISSUED: &str = r#"{"outcome":"committed","newlyCommitted":true,"current":{"id":"key_1","version":1,"status":"active"},"secret":"key_live_abcdefghijklmnop"}"#;

    #[test]
    fn a_new_secret_is_read_once_and_never_from_a_lookup() {
        let committed = AccountAnswer::Committed(None);
        let (answer, secret) = key_secret(AccountAction::CreateApiKey, committed.clone(), ISSUED, false);
        assert_eq!(answer, committed);
        assert_eq!(secret, KeySecret::Issued { key: "key_1".into(), secret: "key_live_abcdefghijklmnop".into() });
        assert!(!format!("{secret:?}").contains("abcdef"), "Debug never prints the secret");
        let (answer, secret) = key_secret(AccountAction::CreateApiKey, committed.clone(), ISSUED, true);
        assert_eq!((answer, secret), (AccountAnswer::Indeterminate, KeySecret::None), "a lookup with a secret is ambiguous");
        let (answer, _) = key_secret(AccountAction::RevokeApiKey, committed.clone(), ISSUED, false);
        assert_eq!(answer, AccountAnswer::Indeterminate, "a revoke never issues one");
        let replayed = ISSUED.replace(r#""newlyCommitted":true"#, r#""newlyCommitted":false"#);
        let (answer, _) = key_secret(AccountAction::RotateApiKey, committed.clone(), &replayed, false);
        assert_eq!(answer, AccountAnswer::Indeterminate, "only a new commit carries one");
        let long = ISSUED.replace("key_live_abcdefghijklmnop", &"k".repeat(201));
        assert_eq!(key_secret(AccountAction::CreateApiKey, committed.clone(), &long, false).0, AccountAnswer::Indeterminate);
        let lost = r#"{"outcome":"committed","newlyCommitted":false,"secretState":"committed-secret-unrecoverable"}"#;
        assert_eq!(
            key_secret(AccountAction::CreateApiKey, committed.clone(), lost, true),
            (committed.clone(), KeySecret::Unrecoverable)
        );
        let plain = r#"{"outcome":"committed","newlyCommitted":true}"#;
        assert_eq!(key_secret(AccountAction::RevokeApiKey, committed.clone(), plain, false), (committed, KeySecret::None));
        let refused = AccountAnswer::Conflict;
        assert_eq!(key_secret(AccountAction::CreateApiKey, refused.clone(), ISSUED, false), (refused, KeySecret::None));
    }

    #[test]
    fn a_user_profile_is_sent_as_typed() {
        let command = UserCommand { display_name: " Ada ".into(), given_name: "Ada".into(), family_name: String::new() };
        assert_eq!(
            serde_json::to_value(command).unwrap(),
            serde_json::json!({ "displayName": " Ada ", "givenName": "Ada", "familyName": "" })
        );
    }
}

#[cfg(test)]
mod address_tests {
    use super::*;

    #[test]
    fn identity_answers_read_as_the_page_needs_them() {
        let committed = r#"{"outcome":"committed","newlyCommitted":true,"current":{"id":"adr_1","version":2,"status":"active"}}"#;
        assert_eq!(AccountAnswer::read(200, committed, None).unwrap(), AccountAnswer::Committed(None));
        let required = r#"{"error":{"code":"validation_failed","message":"City is required.","details":[{"field":"city","code":"required","message":"City is required."}]}}"#;
        assert_eq!(
            AccountAnswer::read(400, required, None).unwrap(),
            AccountAnswer::NotRecorded { code: "validation-failed".into(), field: Some("city".into()), suggested: None }
        );
        let suggested = r#"{"outcome":"not-recorded","code":"address-standardization-suggested","suggestedAddress":{"name":"A","company":null,"line1":"1 TEST WAY","line2":null,"city":"AUSTIN","state":"TX","postalCode":"78701-0001","country":"US","phone":null,"email":null}}"#;
        let AccountAnswer::NotRecorded { suggested: Some(address), .. } = AccountAnswer::read(400, suggested, None).unwrap()
        else {
            panic!("a suggestion")
        };
        assert_eq!(address.postal_code, "78701-0001");
        for code in DISPLAY_NAME_REJECTIONS {
            let refused = format!(r#"{{"error":{{"code":"{code}"}}}}"#);
            assert_eq!(
                AccountAnswer::read(400, &refused, None).unwrap(),
                AccountAnswer::NotRecorded { code: code.into(), field: Some("displayName".into()), suggested: None }
            );
        }
        let unknown = r#"{"error":{"code":"text_something_new"}}"#;
        assert!(AccountAnswer::read(400, unknown, None).is_err(), "a code the pilot does not know is not a field refusal");
        let conflict =
            r#"{"outcome":"conflict","code":"owner-state-conflict","current":{"id":"adr_1","version":3,"status":"archived"}}"#;
        assert_eq!(AccountAnswer::read(409, conflict, None).unwrap(), AccountAnswer::Conflict);
        assert_eq!(
            AccountAnswer::read(503, r#"{"outcome":"indeterminate","code":"INDETERMINATE"}"#, None).unwrap(),
            AccountAnswer::Indeterminate
        );
        assert_eq!(AccountAnswer::read(502, "", None).unwrap(), AccountAnswer::Indeterminate);
        assert_eq!(
            AccountAnswer::read(401, r#"{"error":{"code":"authentication_required"}}"#, None).unwrap_err().status(),
            Some(StatusCode::UNAUTHORIZED)
        );
        assert_eq!(
            AccountAnswer::read(403, r#"{"outcome":"not-recorded","code":"authorization_forbidden"}"#, None)
                .unwrap_err()
                .status(),
            Some(StatusCode::FORBIDDEN)
        );
    }

    #[test]
    fn a_lookup_reads_its_receipt_from_the_destination() {
        let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_millis();
        let receipt = format!(
            r#"{{"observedAtMs":{now},"sources":[{{"sourceContextName":"identity","maxGlobalPosition":"83","eventIds":["evt_1"]}}]}}"#
        );
        let once = percent_encoding::utf8_percent_encode(&receipt, percent_encoding::NON_ALPHANUMERIC).to_string();
        let twice = percent_encoding::utf8_percent_encode(&once, percent_encoding::NON_ALPHANUMERIC).to_string();
        let body = format!(
            r#"{{"outcome":"committed","newlyCommitted":false,"destination":"/account/shipping-addresses?afterWrite={twice}"}}"#
        );
        let AccountAnswer::Committed(Some(after)) = AccountAnswer::read(200, &body, None).unwrap() else { panic!("a receipt") };
        assert!(after.contains(r#""maxGlobalPosition":"83""#), "{after}");
        assert_eq!(after_write_of("/account/shipping-addresses"), None);
    }
}

/// A seller's listing (`MarketplaceListingDetail`), the fields the page shows.
#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct SellerListing {
    pub listing_id: String,
    pub catalog_catalog_item_id: String,
    pub item_language_code: Option<String>,
    pub item_title: Option<String>,
    pub item_subtitle: Option<String>,
    /// Its printing, which Marketplace does not keep (`printing::Printings`).
    #[serde(default)]
    pub card_variant: Option<String>,
    /// "Form: raw | Condition: near-mint".
    pub product_summary: Option<String>,
    /// A graded card's grading, without its certification number until the seller adds it.
    #[serde(default)]
    pub graded_card: Option<GradedCard>,
    /// `null` when the catalog has no shipping measure for the product: it cannot be published.
    pub product_measure_snapshot: Option<serde_json::Value>,
    pub storage_location_name: Option<String>,
    pub ship_from_code: Option<String>,
    #[serde(default)]
    pub price_amount: String,
    pub price_currency_code: Option<String>,
    pub marketplace_sales_fee_unit_amount: Option<String>,
    pub seller_net_unit_amount: Option<String>,
    pub shipping_allowance_percentage_bps: Option<u32>,
    pub terms_schedule_id: Option<String>,
    pub terms_agreement_id: Option<String>,
    pub terms_resolved_at: Option<String>,
    pub fee_quote_fingerprint: Option<String>,
    pub quantity_cap: u64,
    /// The seller offers everything in stock, so stock added later raises the cap.
    #[serde(default)]
    pub follows_stock: bool,
    /// What buyers can take now: less than the cap once some of the stock is sold.
    pub visible_quantity: Option<u64>,
    pub max_units_per_order: Option<u64>,
    pub max_units_per_day: Option<u64>,
    pub max_units_per_customer_account: Option<u64>,
    /// `draft`, `active`, `paused` or `withdrawn`.
    pub status: String,
    /// `native` or `channel-only`. An API of an earlier release does not say.
    #[serde(default)]
    pub publication_scope: Option<String>,
    /// `ListingPauseReason`: `seller`, `inventory-capacity`, `policy-input-missing`,
    /// `channel-inbound-dark` or `quantity-sold` (the cap is then only its last number). `None` when
    /// no reason was recorded.
    pub pause_reason: Option<String>,
    /// While that is `quantity-sold`: what keeps the listing off sale after a new quantity, `seller`,
    /// `channel-inbound-dark` or `policy-input-missing`. `None` when nothing does. An API of an earlier
    /// release does not say.
    pub pause_reason_before_sold: Option<String>,
    /// `InventoryCapacityRecoveryBlock`: stock is back, and this keeps the listing paused.
    pub inventory_capacity_recovery_block: Option<String>,
    /// The stock it sells.
    pub inventory_item_id: Option<String>,
    #[serde(default)]
    pub evidence: Vec<ListingPhoto>,
    /// `null` when the catalog has no picture of the item, or none has reached Marketplace yet.
    pub catalog_picture: Option<CatalogPicture>,
    pub evidence_readiness: EvidenceReadiness,
}

impl SellerListing {
    /// It is sold on the seller's other channels only: Marketplace refuses to publish it and to change
    /// its price, quantity or limits.
    pub fn channel_only(&self) -> bool {
        self.publication_scope.as_deref() == Some("channel-only")
    }

    /// Its item in words, or its id where Catalog has no title for it.
    pub fn name(&self) -> String {
        crate::printing::named(self.item_title.as_deref().unwrap_or(&self.catalog_catalog_item_id), self.card_variant.as_deref())
    }

    /// See [`left_in_stock`].
    pub fn left_in_stock(&self) -> Option<u64> {
        left_in_stock(&self.status, self.quantity_cap, self.visible_quantity)
    }

    /// See [`offers_all_stock`].
    pub fn offers_all_stock(&self) -> bool {
        offers_all_stock(&self.status, self.follows_stock)
    }

    /// See [`sold_out`].
    pub fn sold_out(&self) -> bool {
        sold_out(&self.status, self.pause_reason.as_deref())
    }

    /// A graded card with no certification number yet: it cannot be published until the seller
    /// adds one (`requiresCertification`).
    pub fn requires_certification(&self) -> bool {
        self.graded_card.as_ref().is_some_and(|g| g.certification_number.as_deref().is_none_or(|n| n.is_empty()))
    }

    /// See [`active_photos`].
    pub fn active_photos(&self) -> Vec<&ListingPhoto> {
        active_photos(&self.evidence)
    }
}

/// The active photos in their order (`ListingEvidenceReadiness`'s `activePhotos`).
fn active_photos(evidence: &[ListingPhoto]) -> Vec<&ListingPhoto> {
    let mut photos: Vec<_> = evidence.iter().filter(|p| p.status == "active").collect();
    photos.sort_by(|a, b| a.sort_order.cmp(&b.sort_order).then_with(|| a.photo_id.cmp(&b.photo_id)));
    photos
}

/// A graded card's grading (`MarketplaceGradedCardDetails`), the fields the page shows.
#[derive(Clone, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", default)]
pub struct GradedCard {
    pub grading_company: String,
    pub grade: String,
    pub certification_number: Option<String>,
}

/// A listing's photo (`MarketplaceListingPhoto`), the fields the page shows.
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ListingPhoto {
    pub photo_id: String,
    pub alt_text: Option<String>,
    pub slot_id: Option<String>,
    pub view_kind: Option<String>,
    /// `active`, `replaced` or `removed`.
    pub status: String,
    #[serde(default)]
    pub sort_order: i64,
    pub asset_set: Option<PhotoAssets>,
}

/// One change of a listing's fee lock (`MarketplaceListingFeeHistoryEntry`).
#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct FeeHistoryEntry {
    pub event_type: String,
    pub stream_version: u64,
    pub recorded_at: Option<String>,
    pub price_amount: Option<String>,
    pub price_currency_code: Option<String>,
    pub quantity_cap: Option<u64>,
    pub marketplace_sales_fee_unit_amount: Option<String>,
    pub seller_net_unit_amount: Option<String>,
    pub terms_agreement_id: Option<String>,
    pub terms_schedule_id: Option<String>,
    pub terms_resolved_at: Option<String>,
}

#[derive(Deserialize)]
struct FeeHistory {
    #[serde(default)]
    items: Vec<FeeHistoryEntry>,
}

/// The needed view a photo shows.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PhotoView {
    pub photo_id: String,
    pub slot_id: String,
    pub view_kind: Option<String>,
}

/// A change to a listing, as its page sends it (marketplace's `account-listing` intents).
#[derive(Clone, Debug, PartialEq)]
pub enum ListingCommand {
    Price {
        amount: String,
        currency: String,
        fee_quote_fingerprint: Option<String>,
    },
    QuantityCap {
        /// None offers everything in stock.
        cap: Option<u64>,
        fee_quote_fingerprint: Option<String>,
    },
    PurchaseLimits {
        per_order: Option<u64>,
        per_day: Option<u64>,
        per_customer: Option<u64>,
    },
    Classify {
        photo: String,
        slot_id: Option<String>,
        view_kind: Option<String>,
        alt_text: Option<String>,
    },
    /// Which needed view each photo shows: all of them are saved, or none.
    PhotoViews {
        views: Vec<PhotoView>,
    },
    RemovePhoto {
        photo: String,
    },
    Reorder {
        photos: Vec<String>,
    },
    Publish {
        fee_quote_fingerprint: Option<String>,
    },
    Pause,
    Withdraw,
    /// A graded draft's certification number, as the seller typed it.
    CertificationNumber {
        number: String,
    },
}

impl ListingCommand {
    /// Whether it changes the photos, which Marketplace takes without an attempt.
    pub fn of_photos(&self) -> bool {
        matches!(self, Self::Classify { .. } | Self::PhotoViews { .. } | Self::RemovePhoto { .. } | Self::Reorder { .. })
    }
}

/// A prepared Listing change (`ListingRecoveryReference`): the batch Marketplace keeps its
/// outcomes under (its id is the change's Listing attempt), its mutation family, and whether it
/// is a bulk Pause or Withdraw. A page's address carries it as JSON (`listingRecovery`).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ListingReference {
    pub batch_id: String,
    pub mutation_kind: String,
    pub bulk: bool,
}

/// A Listing change to prepare before it is sent (`ListingRecoveryPreparation`): the form's
/// intent and attempt, the listing or the checked listings, the fields it sends in the form's
/// names (`listingRecoveryFields`), and the reference the page's address carries. Marketplace
/// works out each target's request hash from them.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ListingPreparation<'a> {
    pub intent: &'a str,
    pub idempotency_key: &'a str,
    pub listing_id: Option<&'a str>,
    pub listing_ids: &'a [String],
    pub fields: BTreeMap<&'static str, String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub retained: Option<&'a ListingReference>,
}

/// What a preparation answers (`ListingRecoveryPreparationResult`): the reference to send the
/// change under (none for an intent Marketplace does not prepare), or what Marketplace already
/// recorded for the reference the address carries, when the change is not to be sent.
#[derive(Debug, Deserialize)]
#[serde(untagged)]
pub enum Prepared {
    Recovery { recovery: ListingRecovery },
    Reference { reference: Option<ListingReference> },
}

/// What came of a prepared change (`ListingRecovery`), as Marketplace classifies it from its
/// recorded outcomes and each target's owner history.
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ListingRecovery {
    /// None when Marketplace could not bind the reference to a recorded change.
    pub identity: Option<ListingReference>,
    pub phase: RecoveryPhase,
    pub items: Vec<RecoveredTarget>,
    /// A bulk change's listings whose outcome is unknown: what Retry sends.
    pub retry_target_ids: Vec<String>,
    /// The form to enter again, with the attempt to send it under, while nothing is recorded.
    pub reentry: Option<Reentry>,
}

impl ListingRecovery {
    /// Nothing could be confirmed (`ambiguousListingRecovery`).
    pub fn ambiguous() -> Self {
        ListingRecovery::default()
    }

    /// The change was not sent (`failedListingPreparation`).
    pub fn failed_safe() -> Self {
        ListingRecovery { phase: RecoveryPhase::FailedSafe, ..ListingRecovery::default() }
    }

    /// Whether its words already say that nothing was saved.
    pub fn not_saved(&self) -> bool {
        matches!(self.phase, RecoveryPhase::Conflict | RecoveryPhase::FailedSafe)
    }

    /// Whether the recorded change applied to everything it was for, so nothing of it is left to do.
    pub fn saved(&self) -> bool {
        self.identity.is_some() && self.phase == RecoveryPhase::Succeeded
    }

    /// Whether the page's changes are off while it shows this (`ListingRecoveryScope`'s
    /// `blocked`): nothing is confirmed, or a recorded change has no form to enter again.
    pub fn blocks(&self) -> bool {
        self.phase == RecoveryPhase::Ambiguous || (self.identity.is_some() && self.reentry.is_none())
    }
}

/// A recovery's phase. One Marketplace adds later reads as unconfirmed.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum RecoveryPhase {
    Confirming,
    Succeeded,
    Partial,
    Conflict,
    FailedSafe,
    #[default]
    #[serde(other)]
    Ambiguous,
}

/// One target of a prepared change and its outcome.
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RecoveredTarget {
    pub target_id: String,
    pub outcome: TargetOutcome,
}

/// A target's outcome: `unknown` is the only one Marketplace sends again. One it adds later reads
/// as unconfirmed.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum TargetOutcome {
    Succeeded,
    Conflict,
    Error,
    Unknown,
    #[serde(other)]
    Ambiguous,
}

/// The form a change with nothing recorded is entered again with, and its attempt.
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Reentry {
    pub intent: String,
    pub idempotency_key: String,
}

/// Why a listing command was not applied.
#[derive(Debug)]
pub enum CommandError {
    /// The fee quote the form carried is stale (409): the API's current one.
    StaleQuote(Box<TermsPreview>),
    /// Publication needs evidence the listing does not have (409): what it needs now.
    EvidenceIncomplete {
        message: String,
        readiness: Box<EvidenceReadiness>,
    },
    /// One photo can't show the view chosen for it, and none of the request was saved.
    PhotoView {
        photo: String,
        message: String,
        conflict: bool,
    },
    Api(ApiError),
}

impl From<ApiError> for CommandError {
    fn from(error: ApiError) -> Self {
        CommandError::Api(error)
    }
}

/// The seller's listing page's calls (marketplace's `account-listing` route).
pub trait SellerListings {
    async fn seller_listing(&self, id: &str) -> Result<SellerListing, ApiError>;
    async fn fee_history(&self, id: &str) -> Result<Vec<FeeHistoryEntry>, ApiError>;
    /// Sends `command` under `attempt`, the batch id of the reference Marketplace prepared it as.
    /// The photo commands take no attempt.
    async fn listing_command(
        &self,
        id: &str,
        command: &ListingCommand,
        attempt: Option<&str>,
    ) -> Result<Option<Receipt>, CommandError>;
    /// Prepares a change to a listing, to many, or to the account's listing settings before it is
    /// sent (`POST /account/listings/batch/prepare`).
    async fn prepare_listing(&self, change: &ListingPreparation<'_>) -> Result<Prepared, ApiError>;
    /// What came of a prepared change (`GET /account/listings/batch/{batchId}`). A read: it never
    /// sends anything.
    async fn recover_listing(&self, reference: &ListingReference) -> Result<ListingRecovery, ApiError>;
    /// Sends a prepared bulk Pause or Withdraw's listings whose outcome is unknown, all of them the
    /// first time (`POST /account/listings/batch/retry`): Marketplace checks each one's history
    /// again and sends only those still unknown. The receipt the next read waits for.
    async fn retry_listing_batch(&self, reference: &ListingReference) -> Result<Option<Receipt>, ApiError>;
    /// Adds photos to a draft, each with `alt_text` when there is one.
    async fn add_listing_photos(
        &self,
        id: &str,
        photos: &[Photo],
        alt_text: Option<&str>,
    ) -> Result<Option<Receipt>, CommandError>;
    /// Replaces a photo, keeping its slot and view.
    async fn replace_listing_photo(
        &self,
        id: &str,
        photo: &str,
        with: &Photo,
        fields: &[(&str, String)],
    ) -> Result<Option<Receipt>, CommandError>;
}

fn photo_part(photo: &Photo) -> Result<reqwest::multipart::Part, ApiError> {
    Ok(reqwest::multipart::Part::stream(photo.bytes.clone()).file_name(photo.filename.clone()).mime_str(&photo.content_type)?)
}

/// A listing command's answer: its receipt, or why it was not applied, with the 409s that carry
/// the current fee quote or evidence (`staleQuoteFromError`, `evidenceReadinessFromError`).
async fn answer(req: reqwest::RequestBuilder) -> Result<Option<Receipt>, CommandError> {
    let res = req.send().await.map_err(ApiError::from)?;
    let status = StatusCode::from_u16(res.status().as_u16()).unwrap_or(StatusCode::BAD_GATEWAY);
    if status.is_success() {
        return Ok(Receipt::from_response(res.headers()));
    }
    let body: serde_json::Value = res.json().await.unwrap_or_default();
    let error = &body["error"];
    let message = error["message"].as_str().unwrap_or_default().to_owned();
    if status == StatusCode::CONFLICT {
        if let Ok(quote) = serde_json::from_value::<TermsPreview>(error["currentQuote"].clone()) {
            return Err(CommandError::StaleQuote(Box::new(quote)));
        }
        if let Ok(readiness) = serde_json::from_value::<EvidenceReadiness>(error["currentEvidenceReadiness"].clone()) {
            return Err(CommandError::EvidenceIncomplete { message, readiness: Box::new(readiness) });
        }
    }
    if let Some(photo) = error["photoId"].as_str() {
        let conflict = status == StatusCode::CONFLICT;
        return Err(CommandError::PhotoView { photo: photo.to_owned(), message, conflict });
    }
    let code = error["code"].as_str().filter(|c| !c.is_empty()).map(str::to_owned);
    Err(CommandError::Api(ApiError::Status { status, code, message }))
}

impl SellerListings for Caller<'_> {
    async fn seller_listing(&self, id: &str) -> Result<SellerListing, ApiError> {
        self.read(&format!("/api/marketplace/account/listings/{}", segment(id)), MARKETPLACE).await
    }

    async fn fee_history(&self, id: &str) -> Result<Vec<FeeHistoryEntry>, ApiError> {
        let path = format!("/api/marketplace/account/listings/{}/fee-history", segment(id));
        Ok(self.read::<FeeHistory>(&path, MARKETPLACE).await?.items)
    }

    async fn listing_command(
        &self,
        id: &str,
        command: &ListingCommand,
        attempt: Option<&str>,
    ) -> Result<Option<Receipt>, CommandError> {
        use serde_json::json;
        let base = format!("/api/marketplace/account/listings/{}", segment(id));
        let (method, path, body) = match command {
            ListingCommand::Price { amount, currency, fee_quote_fingerprint } => (
                Method::POST,
                format!("{base}/price"),
                json!({ "priceAmount": amount, "priceCurrencyCode": currency, "feeQuoteFingerprint": fee_quote_fingerprint }),
            ),
            ListingCommand::QuantityCap { cap, fee_quote_fingerprint } => (
                Method::POST,
                format!("{base}/quantity-cap"),
                json!({ "quantityCap": cap, "feeQuoteFingerprint": fee_quote_fingerprint }),
            ),
            ListingCommand::PurchaseLimits { per_order, per_day, per_customer } => (
                Method::POST,
                format!("{base}/purchase-limits"),
                json!({ "purchaseLimits": {
                    "maxUnitsPerOrder": per_order, "maxUnitsPerDay": per_day, "maxUnitsPerCustomerAccount": per_customer,
                } }),
            ),
            ListingCommand::Classify { photo, slot_id, view_kind, alt_text } => (
                Method::POST,
                format!("{base}/photos/{}/classify", segment(photo)),
                json!({ "slotId": slot_id, "viewKind": view_kind, "altText": alt_text }),
            ),
            ListingCommand::PhotoViews { views } => (Method::POST, format!("{base}/photos/views"), json!({ "views": views })),
            ListingCommand::RemovePhoto { photo } => {
                (Method::DELETE, format!("{base}/photos/{}", segment(photo)), serde_json::Value::Null)
            }
            ListingCommand::Reorder { photos } => {
                (Method::POST, format!("{base}/photos/reorder"), json!({ "orderedPhotoIds": photos }))
            }
            ListingCommand::Publish { fee_quote_fingerprint } => {
                (Method::POST, format!("{base}/publish"), json!({ "feeQuoteFingerprint": fee_quote_fingerprint }))
            }
            ListingCommand::Pause => (Method::POST, format!("{base}/pause"), json!({})),
            ListingCommand::Withdraw => (Method::POST, format!("{base}/withdraw"), json!({})),
            ListingCommand::CertificationNumber { number } => {
                (Method::POST, format!("{base}/certification-number"), json!({ "certificationNumber": number }))
            }
        };
        let mut req = self.request(method, &path, MARKETPLACE);
        if let Some(attempt) = attempt {
            req = req.header(IDEMPOTENCY_KEY, attempt);
        }
        if !body.is_null() {
            req = req.json(&body);
        }
        answer(req).await
    }

    async fn prepare_listing(&self, change: &ListingPreparation<'_>) -> Result<Prepared, ApiError> {
        let path = "/api/marketplace/account/listings/batch/prepare";
        Ok(self.write(self.request(Method::POST, path, MARKETPLACE).json(change)).await?.0)
    }

    async fn recover_listing(&self, reference: &ListingReference) -> Result<ListingRecovery, ApiError> {
        let path = format!(
            "/api/marketplace/account/listings/batch/{}?family={}&bulk={}",
            segment(&reference.batch_id),
            segment(&reference.mutation_kind),
            reference.bulk
        );
        self.read(&path, MARKETPLACE).await
    }

    async fn retry_listing_batch(&self, reference: &ListingReference) -> Result<Option<Receipt>, ApiError> {
        let path = "/api/marketplace/account/listings/batch/retry";
        Ok(self.write::<serde::de::IgnoredAny>(self.request(Method::POST, path, MARKETPLACE).json(reference)).await?.1)
    }

    async fn add_listing_photos(
        &self,
        id: &str,
        photos: &[Photo],
        alt_text: Option<&str>,
    ) -> Result<Option<Receipt>, CommandError> {
        let mut form = reqwest::multipart::Form::new();
        for photo in photos {
            form = form.part("evidence", photo_part(photo)?);
        }
        if let Some(text) = alt_text.map(str::trim).filter(|t| !t.is_empty()) {
            form = form.text("listingPhotoAltText", text.to_owned());
        }
        let path = format!("/api/marketplace/account/listings/{}/photos", segment(id));
        answer(self.request(Method::POST, &path, MARKETPLACE).timeout(UPLOAD_TIMEOUT).multipart(form)).await
    }

    async fn replace_listing_photo(
        &self,
        id: &str,
        photo: &str,
        with: &Photo,
        fields: &[(&str, String)],
    ) -> Result<Option<Receipt>, CommandError> {
        let mut form = reqwest::multipart::Form::new().part("listingPhoto", photo_part(with)?);
        for (name, value) in fields.iter().filter(|(_, v)| !v.is_empty()) {
            form = form.text(name.to_string(), value.clone());
        }
        let path = format!("/api/marketplace/account/listings/{}/photos/{}/replace", segment(id), segment(photo));
        answer(self.request(Method::POST, &path, MARKETPLACE).timeout(UPLOAD_TIMEOUT).multipart(form)).await
    }
}

/// A page of the seller's listings (`listSellerListings`): the rows, the total the filters match,
/// the page asked for and the account's counts by status.
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(default)]
pub struct ListingPage {
    pub items: Vec<ListingRow>,
    pub total: u64,
    pub limit: u64,
    pub offset: u64,
    #[serde(rename = "statusCounts")]
    pub status_counts: StatusCounts,
}

/// How many of the account's listings are in each status (`MarketplaceSellerListingStatusCounts`).
#[derive(Clone, Copy, Debug, Default, Deserialize, Serialize)]
#[serde(default)]
pub struct StatusCounts {
    pub active: u64,
    pub draft: u64,
    pub paused: u64,
    pub withdrawn: u64,
}

/// A row of the list (`MarketplaceListingListItem`), the fields it shows.
#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct ListingRow {
    pub listing_id: String,
    pub catalog_catalog_item_id: String,
    pub item_language_code: Option<String>,
    pub item_title: Option<String>,
    pub item_subtitle: Option<String>,
    /// Its printing, which Marketplace does not keep (`printing::Printings`).
    #[serde(default)]
    pub card_variant: Option<String>,
    pub product_summary: Option<String>,
    pub product_measure_snapshot: Option<serde_json::Value>,
    pub storage_location_name: Option<String>,
    #[serde(default)]
    pub price_amount: String,
    pub price_currency_code: Option<String>,
    pub marketplace_sales_fee_unit_amount: Option<String>,
    pub seller_net_unit_amount: Option<String>,
    pub shipping_allowance_percentage_bps: Option<u32>,
    pub terms_resolved_at: Option<String>,
    pub quantity_cap: u64,
    /// The seller offers everything in stock, so stock added later raises the cap.
    #[serde(default)]
    pub follows_stock: bool,
    /// What buyers can take now: less than the cap once some of the stock is sold.
    pub visible_quantity: Option<u64>,
    pub status: String,
    /// As on [`SellerListing`].
    pub pause_reason: Option<String>,
    /// As on [`SellerListing`].
    pub pause_reason_before_sold: Option<String>,
    #[serde(default)]
    pub evidence: Vec<ListingPhoto>,
    /// `null` when the catalog has no picture of the item, or none has reached Marketplace yet.
    pub catalog_picture: Option<CatalogPicture>,
}

impl ListingRow {
    /// Its item in words, or its id where Catalog has no title for it.
    pub fn name(&self) -> String {
        crate::printing::named(self.item_title.as_deref().unwrap_or(&self.catalog_catalog_item_id), self.card_variant.as_deref())
    }

    /// See [`active_photos`].
    pub fn active_photos(&self) -> Vec<&ListingPhoto> {
        active_photos(&self.evidence)
    }

    /// See [`left_in_stock`].
    pub fn left_in_stock(&self) -> Option<u64> {
        left_in_stock(&self.status, self.quantity_cap, self.visible_quantity)
    }

    /// See [`offers_all_stock`].
    pub fn offers_all_stock(&self) -> bool {
        offers_all_stock(&self.status, self.follows_stock)
    }

    /// See [`sold_out`].
    pub fn sold_out(&self) -> bool {
        sold_out(&self.status, self.pause_reason.as_deref())
    }
}

/// What is left of a listing's quantity, when that is less than the seller listed.
fn left_in_stock(status: &str, cap: u64, visible: Option<u64>) -> Option<u64> {
    visible.filter(|left| *left < cap && status != "withdrawn")
}

/// Whether every unit the seller offered has sold. The cap is then only the last number before that, and
/// a new quantity is the way back: Marketplace refuses to publish it.
fn sold_out(status: &str, pause_reason: Option<&str>) -> bool {
    status == "paused" && pause_reason == Some("quantity-sold")
}

/// Whether a listing's quantity is everything in stock. A withdrawn listing keeps the number it ended with.
fn offers_all_stock(status: &str, follows_stock: bool) -> bool {
    follows_stock && status != "withdrawn"
}

/// A row of the fee lock report (`MarketplaceListingFeeLockReportEntry`), the fields it shows.
#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct FeeLockRow {
    pub listing_id: String,
    pub inventory_item_id: String,
    pub item_title: Option<String>,
    pub product_summary: Option<String>,
    pub status: String,
    pub price_currency_code: Option<String>,
    pub marketplace_sales_fee_unit_amount: Option<String>,
    pub seller_net_unit_amount: Option<String>,
    pub terms_schedule_id: Option<String>,
    pub terms_agreement_id: Option<String>,
    pub terms_resolved_at: Option<String>,
    pub updated_at: Option<String>,
}

#[derive(Deserialize)]
struct FeeLockReport {
    #[serde(default)]
    items: Vec<FeeLockRow>,
}

/// What an account's time away covers (Marketplace's `AwayScope`): its listings, the offers it has
/// made as a buyer, or both. Each side is on or away by itself.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum AwayScope {
    /// What Marketplace reads when nothing is said: time away from before offers had one.
    #[default]
    Listings,
    Offers,
    Both,
}

impl AwayScope {
    pub const ALL: [AwayScope; 3] = [AwayScope::Both, AwayScope::Listings, AwayScope::Offers];

    pub fn as_str(self) -> &'static str {
        match self {
            AwayScope::Listings => "listings",
            AwayScope::Offers => "offers",
            AwayScope::Both => "both",
        }
    }

    pub fn named(name: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|scope| scope.as_str() == name)
    }

    pub fn listings(self) -> bool {
        self != AwayScope::Offers
    }

    pub fn offers(self) -> bool {
        self != AwayScope::Listings
    }
}

/// Whether the account's listings and its offers are on, and the time away it has scheduled
/// (`MarketplaceSellerListingAvailability`).
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
pub struct Availability {
    /// The listings: `available` or `unavailable`.
    pub status: String,
    pub disabled_reason_category: Option<String>,
    pub available_again_on: Option<String>,
    pub available_again_at: Option<String>,
    /// The offers the account has made: `available` or `unavailable`.
    #[serde(default)]
    pub offers_status: String,
    #[serde(default)]
    pub offers_reason_category: Option<String>,
    #[serde(default)]
    pub offers_available_again_at: Option<String>,
    /// The pending away window's start; none when no window is scheduled.
    pub away_window_starts_at: Option<String>,
    pub away_window_ends_at: Option<String>,
    pub away_window_reason_category: Option<String>,
    #[serde(default)]
    pub away_window_scope: AwayScope,
}

impl Availability {
    /// What is away now, if anything is.
    pub fn away(&self) -> Option<AwayScope> {
        match (self.status == "unavailable", self.offers_status == "unavailable") {
            (true, true) => Some(AwayScope::Both),
            (true, false) => Some(AwayScope::Listings),
            (false, true) => Some(AwayScope::Offers),
            (false, false) => None,
        }
    }
}

/// The account's order capacity (`MarketplaceSellerOrderCapacity`): none is unlimited.
#[derive(Clone, Copy, Debug, Default, Deserialize, Serialize)]
pub struct OrderCapacity {
    pub max_open_orders: Option<u64>,
}

/// The seller's own behavioral metrics (`SellerBehavioralMetricsSummary`), the fields shown. A rate
/// is a fraction from 0 to 1, none while there is nothing to divide by.
#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct SellerMetrics {
    pub window_days: u32,
    pub orders_created_count: u64,
    pub shipments_dispatched_count: u64,
    pub cancellation_rate: Option<String>,
    pub on_time_shipment_rate: Option<String>,
    pub dispute_rate: Option<String>,
}

impl SellerMetrics {
    /// Whether every rate is a decimal from 0 to 1 (`parseSellerBehavioralMetricsSummary`): one that
    /// is not makes the whole summary unavailable, never partly shown.
    pub fn valid(&self) -> bool {
        [&self.cancellation_rate, &self.on_time_shipment_rate, &self.dispute_rate].into_iter().flatten().all(|rate| {
            let digits = rate.split_once('.').map_or((rate.as_str(), "0"), |(whole, fraction)| (whole, fraction));
            let decimal = !digits.0.is_empty()
                && !digits.1.is_empty()
                && digits.0.bytes().all(|b| b.is_ascii_digit())
                && digits.1.bytes().all(|b| b.is_ascii_digit());
            decimal && rate.parse::<f64>().is_ok_and(|r| r <= 1.0)
        })
    }
}

#[derive(Deserialize)]
struct OpenOrders {
    #[serde(default)]
    open_order_count: u64,
}

/// The account-wide listing settings marketplace's list of listings changes (its intents).
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum SellerSetting {
    /// Start time away, or change it: what it covers (a side it leaves out comes back on), the
    /// reason, the date it ends and that date's start in the seller's time zone.
    Disable {
        scope: AwayScope,
        reason: String,
        on: String,
        at: String,
    },
    /// End time away, for whatever it covers.
    Enable,
    /// Time away from `starts_at` to `ends_at` (none: until the seller ends it).
    Schedule {
        scope: AwayScope,
        reason: String,
        starts_at: String,
        ends_at: String,
    },
    CancelWindow,
    Capacity(u64),
    ClearCapacity,
}

/// The seller's list of listings' calls (marketplace's `account-listings` route).
pub trait SellerListingList {
    /// A page of the listings: `query` is `limit`, `offset` and the filters.
    async fn seller_listing_page(&self, query: &str) -> Result<ListingPage, ApiError>;
    /// The first 100 rows of the fee lock report, as marketplace reads them.
    async fn fee_lock_report(&self) -> Result<Vec<FeeLockRow>, ApiError>;
    async fn listing_availability(&self) -> Result<Availability, ApiError>;
    async fn order_capacity(&self) -> Result<OrderCapacity, ApiError>;
    async fn seller_metrics(&self) -> Result<SellerMetrics, ApiError>;
    /// Ordering's count of the account's open orders (the "N" of "N of M").
    async fn open_order_count(&self) -> Result<u64, ApiError>;
    /// The account's open order limit, when it has one and has as many open orders. None below it,
    /// and none when either read fails or the reader may not see the orders: a page that says it
    /// is not worth failing for it.
    async fn reached_order_limit(&self) -> Option<u64>;
    /// Sends `setting` under `attempt`, the batch id of the reference Marketplace prepared it as.
    async fn seller_setting(&self, setting: &SellerSetting, attempt: &str) -> Result<Option<Receipt>, CommandError>;
}

const ACCOUNT: &str = "/api/marketplace/account";

impl SellerListingList for Caller<'_> {
    async fn seller_listing_page(&self, query: &str) -> Result<ListingPage, ApiError> {
        self.read(&format!("{ACCOUNT}/listings?{query}"), MARKETPLACE).await
    }

    async fn fee_lock_report(&self) -> Result<Vec<FeeLockRow>, ApiError> {
        Ok(self
            .read::<FeeLockReport>(&format!("{ACCOUNT}/listings/fee-lock-report?limit=100&offset=0"), MARKETPLACE)
            .await?
            .items)
    }

    async fn listing_availability(&self) -> Result<Availability, ApiError> {
        self.read(&format!("{ACCOUNT}/listing-availability"), MARKETPLACE).await
    }

    async fn order_capacity(&self) -> Result<OrderCapacity, ApiError> {
        self.read(&format!("{ACCOUNT}/order-capacity"), MARKETPLACE).await
    }

    async fn seller_metrics(&self) -> Result<SellerMetrics, ApiError> {
        self.read(&format!("{ACCOUNT}/seller-metrics"), MARKETPLACE).await
    }

    async fn open_order_count(&self) -> Result<u64, ApiError> {
        Ok(self.read::<OpenOrders>(&format!("{ACCOUNT}/sales/order-capacity"), ORDERING).await?.open_order_count)
    }

    async fn reached_order_limit(&self) -> Option<u64> {
        let unread = |error: &ApiError| tracing::debug!("the open order limit was not read: {error}");
        let limit = self.order_capacity().await.inspect_err(unread).ok()?.max_open_orders?;
        let open = self.open_order_count().await.inspect_err(unread).ok()?;
        (open >= limit).then_some(limit)
    }

    async fn seller_setting(&self, setting: &SellerSetting, attempt: &str) -> Result<Option<Receipt>, CommandError> {
        use serde_json::json;
        let availability = format!("{ACCOUNT}/listing-availability");
        let capacity = format!("{ACCOUNT}/order-capacity");
        let (method, path, body) = match setting {
            SellerSetting::Disable { scope, reason, on, at } => (
                Method::POST,
                format!("{availability}/disable"),
                json!({ "scope": scope, "reasonCategory": reason, "availableAgainOn": on, "availableAgainAt": at }),
            ),
            SellerSetting::Enable => (Method::POST, format!("{availability}/enable"), json!({})),
            SellerSetting::Schedule { scope, reason, starts_at, ends_at } => (
                Method::POST,
                format!("{availability}/away-window"),
                json!({ "scope": scope, "reasonCategory": reason, "startsAt": starts_at, "endsAt": ends_at }),
            ),
            SellerSetting::CancelWindow => (Method::DELETE, format!("{availability}/away-window"), serde_json::Value::Null),
            SellerSetting::Capacity(max) => (Method::POST, capacity, json!({ "maxOpenOrders": max })),
            SellerSetting::ClearCapacity => (Method::DELETE, capacity, serde_json::Value::Null),
        };
        let mut req = self.request(method, &path, MARKETPLACE).header(IDEMPOTENCY_KEY, attempt);
        if !body.is_null() {
            req = req.json(&body);
        }
        answer(req).await
    }
}

/// A submitted offer that matches a listing or an inventory item of the seller's (`OfferMatchListItem`, the same row
/// for the list and an offer match's page; Checkout's sell-list read adds `offer_stream_version`).
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(default)]
pub struct OfferMatch {
    pub offer_id: String,
    pub buyer_account_id: String,
    pub buyer_display_name: Option<String>,
    pub buyer_average_rating: Option<String>,
    pub buyer_review_count: u64,
    pub catalog_catalog_item_id: String,
    pub product_id: String,
    pub item_title: String,
    pub item_subtitle: Option<String>,
    /// Its printing, which Marketplace does not keep (`printing::Printings`).
    pub card_variant: Option<String>,
    pub selected_options: Vec<Selected>,
    pub product_summary: Option<String>,
    pub price_amount: String,
    pub price_currency_code: Option<String>,
    pub last_stream_version: u64,
    pub offer_stream_version: Option<u64>,
    pub quantity_requested: u64,
    /// `submitted`, or what it became.
    pub status: String,
    pub listing_id: String,
    pub listing_price_amount: String,
    pub listing_price_currency_code: String,
    pub listing_stream_version: u64,
    pub listing_quantity_cap: u64,
    pub listing_visible_quantity: u64,
    /// The offer's price below the listing's (negative over it), as a decimal.
    pub offer_price_gap_amount: String,
    /// The offer as basis points of the listing's price.
    pub offer_to_listing_price_bps: u32,
    pub seller_available_quantity: u64,
    /// `available` or `unavailable` (listings turned off).
    pub seller_listing_availability_status: String,
    pub can_fulfill: bool,
    /// `unavailable`, `held` or `refresh_required` for a managed offer.
    pub managed_status: Option<String>,
    pub updated_at: String,
    /// `listing`, or `inventory` for an offer the seller could fill from an inventory item: such a
    /// match has no listing fields until the seller lists the item, and cannot be accepted, declined
    /// or added to the sell list. A row without it is a listing's.
    pub fill_source: Option<String>,
    pub inventory_item_id: Option<String>,
    pub inventory_available_quantity: u64,
}

impl OfferMatch {
    /// Whether it is a match from inventory, with no listing to accept it against.
    pub fn is_from_inventory(&self) -> bool {
        self.fill_source.as_deref() == Some("inventory")
    }
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(default)]
pub struct OfferMatches {
    pub items: Vec<OfferMatch>,
    pub total: u64,
}

/// The fee terms accepting an offer would be priced with (`MarketplaceListingTermsPreview`).
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(default)]
pub struct AcceptanceTerms {
    pub marketplace_sales_fee_unit_amount: Option<String>,
    pub seller_net_unit_amount: Option<String>,
    pub shipping_allowance_percentage_bps: Option<u32>,
    pub agreement_id: Option<String>,
    pub resolved_at: Option<String>,
}

/// The seller's offer matches' calls (marketplace's `account-offer-matches` and
/// `account-offer-match`, and the sell list's `add-selected-offer`).
pub trait OfferMatchCalls {
    /// The first 100 offer matches, as marketplace reads them.
    async fn offer_matches(&self) -> Result<OfferMatches, ApiError>;
    /// An offer match, or none when the seller has no such match (404).
    async fn offer_match(&self, id: &str) -> Result<Option<OfferMatch>, ApiError>;
    /// What accepting it at `listing` would be priced with.
    async fn acceptance_terms(&self, id: &str, listing: &str) -> Result<AcceptanceTerms, ApiError>;
    /// The offer as Checkout's sell list reads it (`getSellListOfferMatch`), for its line.
    async fn sell_list_offer(&self, id: &str) -> Result<Option<OfferMatch>, ApiError>;
    /// Declines the offer as `attempt` (`attemptId`): Marketplace applies an attempt once.
    async fn decline_offer_match(&self, id: &str, attempt: &str) -> Result<Option<Receipt>, CommandError>;
}

impl OfferMatchCalls for Caller<'_> {
    async fn offer_matches(&self) -> Result<OfferMatches, ApiError> {
        self.read(&format!("{ACCOUNT}/offers/matches?limit=100&offset=0"), MARKETPLACE).await
    }

    async fn offer_match(&self, id: &str) -> Result<Option<OfferMatch>, ApiError> {
        match self.read(&format!("{ACCOUNT}/offers/matches/{}", segment(id)), MARKETPLACE).await {
            Ok(offer) => Ok(Some(offer)),
            Err(error) if error.status() == Some(StatusCode::NOT_FOUND) => Ok(None),
            Err(error) => Err(error),
        }
    }

    async fn acceptance_terms(&self, id: &str, listing: &str) -> Result<AcceptanceTerms, ApiError> {
        let path = format!("{ACCOUNT}/offers/matches/{}/terms-preview?listingId={}", segment(id), segment(listing));
        self.read(&path, MARKETPLACE).await
    }

    async fn sell_list_offer(&self, id: &str) -> Result<Option<OfferMatch>, ApiError> {
        match self.read(&format!("{ACCOUNT}/sell-list/offer-matches/{}", segment(id)), CHECKOUT).await {
            Ok(offer) => Ok(Some(offer)),
            Err(error) if error.status() == Some(StatusCode::NOT_FOUND) => Ok(None),
            Err(error) => Err(error),
        }
    }

    async fn decline_offer_match(&self, id: &str, attempt: &str) -> Result<Option<Receipt>, CommandError> {
        let path = format!("{ACCOUNT}/offers/matches/{}/decline", segment(id));
        answer(self.request(Method::POST, &path, MARKETPLACE).json(&serde_json::json!({ "attemptId": attempt }))).await
    }
}

/// An offer the account submitted (`SubmittedOfferListItem`).
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(default)]
pub struct SubmittedOffer {
    pub offer_id: String,
    pub catalog_catalog_item_id: String,
    /// The product it is for and the options that name it, which market following binds.
    pub product_id: String,
    pub selected_options: Vec<Selected>,
    pub item_title: String,
    pub item_subtitle: Option<String>,
    /// Its printing, which Marketplace does not keep (`printing::Printings`).
    pub card_variant: Option<String>,
    pub product_summary: Option<String>,
    pub price_amount: String,
    pub price_currency_code: Option<String>,
    pub quantity_requested: u64,
    /// `submitted` (open), `paused`, `withdrawn` or `accepted`.
    pub status: String,
    /// The account's offers are switched off while it is away, so sellers see none of them.
    pub offers_away: bool,
    pub last_stream_version: u64,
    pub accepted_seller_account_id: Option<String>,
    pub accepted_seller_average_rating: Option<String>,
    pub accepted_seller_review_count: Option<u64>,
    pub updated_at: String,
}

/// How many of the account's offers are in each status (`SubmittedOfferStatusCounts`).
#[derive(Clone, Copy, Debug, Default, Deserialize)]
#[serde(default)]
pub struct OfferStatusCounts {
    pub submitted: u64,
    pub paused: u64,
    pub withdrawn: u64,
    pub accepted: u64,
}

/// The account's submitted offers, the first 100 in the status asked for, with every status's count.
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct SubmittedOffers {
    pub items: Vec<SubmittedOffer>,
    pub total: u64,
    pub status_counts: Option<OfferStatusCounts>,
}

/// What a Pause, Resume or Withdraw did to one offer (`SubmittedOfferLifecycleOutcome`): `changed`
/// or `unchanged` with the status and stream version it left, or `rejected` with the API's code.
#[derive(Clone, Debug, Default, Deserialize, PartialEq, Eq)]
#[serde(default, rename_all = "camelCase")]
pub struct LifecycleOutcome {
    pub offer_id: String,
    pub outcome: String,
    pub status: Option<String>,
    pub version: Option<u64>,
    pub code: Option<String>,
}

/// One offer's lifecycle answer (`{ id, version, status, outcome }`).
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(default)]
struct LifecycleAnswer {
    id: String,
    version: u64,
    status: String,
    outcome: String,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(default)]
struct BulkLifecycleAnswer {
    items: Vec<LifecycleOutcome>,
}

/// The buyer's submitted offers' calls (marketplace's `account-offers-submitted` route).
pub trait SubmittedOfferCalls {
    /// The first 100 of the account's offers, in `status` (all for none), as marketplace reads them.
    async fn submitted_offers(&self, status: Option<&str>) -> Result<SubmittedOffers, ApiError>;
    /// One of the account's offers (`SubmittedOfferDetail`), or `None` when it is not the
    /// account's (the API's 404).
    async fn submitted_offer(&self, id: &str) -> Result<Option<SubmittedOffer>, ApiError>;
    /// Pause, Resume or Withdraw (`action`) one offer: its outcome, and the write's receipt.
    async fn change_offer(&self, id: &str, action: &str) -> Result<(LifecycleOutcome, Option<Receipt>), ApiError>;
    /// The same for several offers at once (up to 250), each with its outcome.
    async fn change_offers(&self, ids: &[String], action: &str) -> Result<(Vec<LifecycleOutcome>, Option<Receipt>), ApiError>;
}

impl SubmittedOfferCalls for Caller<'_> {
    async fn submitted_offers(&self, status: Option<&str>) -> Result<SubmittedOffers, ApiError> {
        let mut path = format!("{ACCOUNT}/offers/submitted?limit=100&offset=0");
        if let Some(status) = status {
            path.push_str(&format!("&status={}", segment(status)));
        }
        self.read(&path, MARKETPLACE).await
    }

    async fn submitted_offer(&self, id: &str) -> Result<Option<SubmittedOffer>, ApiError> {
        match self.read(&format!("{ACCOUNT}/offers/submitted/{}", segment(id)), MARKETPLACE).await {
            Ok(offer) => Ok(Some(offer)),
            Err(error) if error.status() == Some(StatusCode::NOT_FOUND) => Ok(None),
            Err(error) => Err(error),
        }
    }

    async fn change_offer(&self, id: &str, action: &str) -> Result<(LifecycleOutcome, Option<Receipt>), ApiError> {
        let path = format!("{ACCOUNT}/offers/submitted/{}/{}", segment(id), segment(action));
        let (answer, receipt) =
            self.write::<LifecycleAnswer>(self.request(Method::POST, &path, MARKETPLACE).json(&serde_json::json!({}))).await?;
        let outcome = LifecycleOutcome {
            offer_id: if answer.id.is_empty() { id.to_owned() } else { answer.id },
            outcome: answer.outcome,
            status: Some(answer.status),
            version: Some(answer.version),
            code: None,
        };
        Ok((outcome, receipt))
    }

    async fn change_offers(&self, ids: &[String], action: &str) -> Result<(Vec<LifecycleOutcome>, Option<Receipt>), ApiError> {
        let path = format!("{ACCOUNT}/offers/submitted/bulk");
        let body = serde_json::json!({ "action": action, "offerIds": ids });
        let (answer, receipt) =
            self.write::<BulkLifecycleAnswer>(self.request(Method::POST, &path, MARKETPLACE).json(&body)).await?;
        Ok((answer.items, receipt))
    }
}

/// A buyer's market-following policy for submitted offers (`BuyerOfferPolicySnapshot`): its
/// status (`draft`, `active`, `paused` or `stopped`), its version, the terms it is authorized
/// for, the preview waiting for consent, and the offer versions it read.
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct OfferPolicy {
    pub policy_id: Option<String>,
    pub status: String,
    pub version: u64,
    pub currency: Option<String>,
    pub authority: Option<PolicyTerms>,
    pub preview: Option<PolicyPreview>,
    pub offer_versions: BTreeMap<String, u64>,
}

impl OfferPolicy {
    /// Its status, `draft` until the API says otherwise.
    pub fn status(&self) -> &str {
        if self.status.is_empty() { "draft" } else { &self.status }
    }
}

/// What a policy may do (`BuyerOfferPolicyTerms`): the currency, the adjustment to the Market
/// Price in basis points (0 to -2500), and each offer it may reprice, up to its cap.
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(default, rename_all = "camelCase")]
pub struct PolicyTerms {
    pub currency: String,
    pub adjustment_bps: i64,
    pub offers: Vec<PolicySelection>,
}

/// One offer of the terms (`BuyerOfferPolicySelection`), as the command sends it.
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(default, rename_all = "camelCase")]
pub struct PolicySelection {
    pub offer_id: String,
    pub offer_version: u64,
    pub catalog_item_id: String,
    pub product_id: String,
    pub selected_options: Vec<Selected>,
    pub quantity: u64,
    pub maximum_unit_item_amount: String,
}

/// A preview of terms (`BuyerOfferPolicyPreview`): the id consent names, and what each offer
/// would do now.
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct PolicyPreview {
    pub preview_id: String,
    pub terms: PolicyTerms,
    pub outcomes: Option<Vec<PolicyOutcome>>,
}

/// What a preview found for one offer (`BuyerOfferPolicyOutcome`): a `target` amount, or
/// `held` with why, and the evidence it read (the Market Price among it).
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct PolicyOutcome {
    pub offer_id: String,
    pub result: PolicyResult,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct PolicyResult {
    pub status: String,
    pub unit_item_amount: Option<String>,
    pub reason: Option<String>,
    pub evidence: serde_json::Map<String, serde_json::Value>,
}

/// The account's policies for some offers (`GET /account/offer-policies?offerId=..`), with the
/// offers' versions as the API read them.
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct OfferPolicies {
    pub items: Vec<OfferPolicy>,
    pub offer_versions: BTreeMap<String, u64>,
}

/// Market following's calls (marketplace's offer-policy client).
pub trait OfferPolicyCalls {
    /// The account's policies that name any of `offer_ids`, in an authority or a preview.
    async fn offer_policies(&self, offer_ids: &[&str]) -> Result<OfferPolicies, ApiError>;
    /// One of the account's policies.
    async fn offer_policy(&self, id: &str) -> Result<OfferPolicy, ApiError>;
    /// A command to a policy (`POST /account/offer-policies/{id}/commands`), as sent.
    async fn command_offer_policy(&self, id: &str, command: &serde_json::Value) -> Result<OfferPolicy, ApiError>;
    /// What became of a marketplace command's attempt (`GET /mutation-attempts/{id}`), unparsed.
    async fn marketplace_attempt(
        &self,
        attempt: &str,
        kind: &str,
        target: &str,
        request_hash: &str,
    ) -> Result<serde_json::Value, ApiError>;
}

impl OfferPolicyCalls for Caller<'_> {
    async fn offer_policies(&self, offer_ids: &[&str]) -> Result<OfferPolicies, ApiError> {
        let query: Vec<String> = offer_ids.iter().map(|id| format!("offerId={}", segment(id))).collect();
        self.read(&format!("{ACCOUNT}/offer-policies?{}", query.join("&")), MARKETPLACE).await
    }

    async fn offer_policy(&self, id: &str) -> Result<OfferPolicy, ApiError> {
        self.read(&format!("{ACCOUNT}/offer-policies/{}", segment(id)), MARKETPLACE).await
    }

    async fn command_offer_policy(&self, id: &str, command: &serde_json::Value) -> Result<OfferPolicy, ApiError> {
        let path = format!("{ACCOUNT}/offer-policies/{}/commands", segment(id));
        Ok(self.write(self.request(Method::POST, &path, MARKETPLACE).json(command)).await?.0)
    }

    async fn marketplace_attempt(
        &self,
        attempt: &str,
        kind: &str,
        target: &str,
        request_hash: &str,
    ) -> Result<serde_json::Value, ApiError> {
        let path = format!(
            "/api/marketplace/mutation-attempts/{}?kind={}&target={}&requestHash={}",
            segment(attempt),
            segment(kind),
            segment(target),
            segment(request_hash)
        );
        self.read(&path, MARKETPLACE).await
    }
}

/// The Seller Desk's attention queue (`SellerAttentionQueue`): the items in the order the API
/// sorts them, the counts by severity, and each source's health.
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(default)]
pub struct AttentionQueue {
    pub items: Vec<AttentionItem>,
    pub rollup: AttentionRollup,
    pub sources: Vec<AttentionSource>,
    pub degraded: bool,
}

/// An item of the queue (`SellerAttentionItem`): a semantic `code` and its `params`, which the
/// page puts in its own words, and where to fix it.
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AttentionItem {
    pub id: String,
    pub source: String,
    pub severity: String,
    pub summary: AttentionSummary,
    pub deep_link: AttentionLink,
    #[serde(default)]
    pub due_at: Option<String>,
    pub observed_at: String,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct AttentionSummary {
    pub code: String,
    #[serde(default)]
    pub params: serde_json::Map<String, serde_json::Value>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct AttentionLink {
    pub surface: String,
    pub href: String,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(default, rename_all = "camelCase")]
pub struct AttentionRollup {
    pub total: u64,
    pub by_severity: Severities,
}

#[derive(Clone, Copy, Debug, Default, Deserialize, Serialize)]
#[serde(default)]
pub struct Severities {
    pub critical: u64,
    pub warning: u64,
    pub info: u64,
}

/// A source's health: `available`, or `unavailable` with the API's internal reason.
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AttentionSource {
    pub id: String,
    pub status: String,
    #[serde(default)]
    pub item_count: u64,
    #[serde(default)]
    pub reason: Option<String>,
}

/// The account holder's preferences in Identity (`GET /api/identity/preferences`): the time zone
/// they chose (`UTC` until they choose one).
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UserPreferences {
    #[serde(default)]
    pub time_zone: Option<String>,
}

pub trait PreferenceCalls {
    async fn user_preferences(&self) -> Result<UserPreferences, ApiError>;
}

impl PreferenceCalls for Caller<'_> {
    async fn user_preferences(&self) -> Result<UserPreferences, ApiError> {
        self.read("/api/identity/preferences", IDENTITY).await
    }
}

/// The Seller Desk home's own read.
pub trait DeskCalls {
    async fn seller_attention_queue(&self) -> Result<AttentionQueue, ApiError>;
}

impl DeskCalls for Caller<'_> {
    async fn seller_attention_queue(&self) -> Result<AttentionQueue, ApiError> {
        self.read(&format!("{ACCOUNT}/seller-attention-queue"), MARKETPLACE).await
    }
}

const REPRICING: &str = "/api/marketplace/account/repricing-policies";

/// A policy's scope (`RepricingPolicyScope`).
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(tag = "kind", rename_all = "kebab-case")]
pub enum RepricingScope {
    AllListings,
    #[serde(rename_all = "camelCase")]
    CatalogFilter {
        category_ids: Vec<String>,
    },
    #[serde(rename_all = "camelCase")]
    ListingSet {
        listing_ids: Vec<String>,
    },
}

/// A row of the policy list (`RepricingPolicyListRow`): the fields the list shows.
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RepricingPolicyRow {
    pub policy_id: Option<String>,
    pub name: Option<String>,
    pub scope: Option<RepricingScope>,
    /// `active`, `paused` or `deleted`.
    pub status: String,
    pub max_changes_per_day: Option<u64>,
    #[serde(default)]
    pub changes_used_today: u64,
}

/// The account-wide halt (`RepricingHaltState`).
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RepricingHalt {
    pub engaged: bool,
    pub engaged_at: Option<String>,
    pub released_at: Option<String>,
    /// The halt's last request, when Pricing says (`configuration`).
    #[serde(default)]
    pub configuration: ConfigurationStatus,
}

/// What came of a repricing configuration write, a policy's or the halt's
/// (`RepricingConfigurationReceipt`): the request's key and revision, and whether it is installed,
/// still pending (nothing changed yet), or replaced by a later request before it was installed.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(tag = "status", rename_all = "kebab-case", rename_all_fields = "camelCase")]
pub enum ConfigurationReceipt {
    Applied { request_key: String, requested_revision: u64, installed_revision: u64 },
    AcceptedPending { request_key: String, requested_revision: u64 },
    SupersededByRevision { request_key: String, requested_revision: u64, replacing_revision: u64 },
}

impl ConfigurationReceipt {
    pub fn request_key(&self) -> &str {
        match self {
            Self::Applied { request_key, .. }
            | Self::AcceptedPending { request_key, .. }
            | Self::SupersededByRevision { request_key, .. } => request_key,
        }
    }

    pub fn requested_revision(&self) -> u64 {
        match self {
            Self::Applied { requested_revision, .. }
            | Self::AcceptedPending { requested_revision, .. }
            | Self::SupersededByRevision { requested_revision, .. } => *requested_revision,
        }
    }

    pub fn applied(&self) -> bool {
        matches!(self, Self::Applied { .. })
    }

    /// A receipt as `parseRepricingConfigurationReceipt` takes one: a key of 1 to 200 characters, a
    /// first revision of 1, an installed revision that is the request's, a later replacing one.
    fn valid(&self) -> bool {
        let key = self.request_key();
        let revision = self.requested_revision();
        !key.is_empty()
            && key.chars().count() <= 200
            && revision > 0
            && match self {
                Self::Applied { installed_revision, .. } => *installed_revision == revision,
                Self::AcceptedPending { .. } => true,
                Self::SupersededByRevision { replacing_revision, .. } => *replacing_revision > revision,
            }
    }
}

/// A policy's or the halt's configuration as its read carries it (`RepricingConfigurationStatus`):
/// the pilot reads only its last request.
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ConfigurationStatus {
    pub request: Option<ConfigurationReceipt>,
}

impl ConfigurationStatus {
    /// The last request, while it is not installed.
    pub fn unsettled(&self) -> Option<&ConfigurationReceipt> {
        self.request.as_ref().filter(|request| !request.applied())
    }
}

/// A configuration write's answer: its receipt, and the commit receipt an installed write carries
/// for the read after it.
#[derive(Debug)]
pub struct Configured {
    pub receipt: ConfigurationReceipt,
    pub after: Option<Receipt>,
}

/// A dry run's counts (`RepricingDryRunSummary`).
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", default)]
pub struct RepricingDryRunSummary {
    pub flags: BTreeMap<String, u64>,
    pub outcomes: BTreeMap<String, u64>,
    pub skip_reasons: BTreeMap<String, u64>,
    pub delta_buckets: BTreeMap<String, u64>,
    pub within_tolerance: u64,
    pub listings_evaluated: u64,
}

/// A dry run (`RepricingDryRun`): the body it evaluated, as the API keeps it.
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RepricingDryRun {
    pub dry_run_id: String,
    #[serde(default)]
    pub body: serde_json::Value,
    /// `queued`, `running`, `completed` or `failed`.
    pub status: String,
    pub requested_at: String,
    pub completed_at: Option<String>,
    pub consumed_at: Option<String>,
    pub summary: Option<RepricingDryRunSummary>,
    pub updated_at: String,
}

impl RepricingDryRun {
    pub fn finished(&self) -> bool {
        matches!(self.status.as_str(), "completed" | "failed")
    }
}

/// The anchor a listing's evaluation used (`RepricingPolicyListingTrace.anchor`).
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RepricingTraceAnchor {
    pub source: String,
    /// `hard-ask`, `any-ask`, `market-estimate`, `last-sold` or `curve-objective`.
    pub stratum: String,
    /// The sales a last sold price is the middle of, newest first. Nothing before Pricing recorded them.
    #[serde(default)]
    pub sales: Vec<RepricingTraceSale>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RepricingTraceSale {
    pub amount: String,
    pub sold_at: String,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct RepricingExhaustedAnchor {
    pub source: String,
}

/// Which price limits a listing's evaluation met (`RepricingClampTrace`).
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", default)]
pub struct RepricingClamps {
    pub floor: bool,
    pub ceiling: bool,
    pub max_move: bool,
    pub evidence_floor: bool,
}

/// One listing's result in a dry run (`RepricingPolicyListingTrace`).
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RepricingTrace {
    pub shipping_benefit: Option<ShippingBenefit>,
    pub listing_id: String,
    #[serde(default)]
    pub rule_index: usize,
    /// `changed`, `skipped`, `pause-requested` or `notify-only`.
    pub outcome: String,
    pub skip_reason: Option<String>,
    pub anchor: Option<RepricingTraceAnchor>,
    #[serde(default)]
    pub exhausted_anchors: Vec<RepricingExhaustedAnchor>,
    #[serde(default)]
    pub flags: Vec<String>,
    #[serde(default)]
    pub market_source: Option<String>,
    #[serde(default)]
    pub clamps: RepricingClamps,
    pub target_price_amount: Option<String>,
    pub current_price_amount: String,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ShippingBenefit {
    pub threshold: String,
    pub estimated_gain: Option<String>,
    pub reason: String,
}

/// A policy a scope would overlap, and how many listings (`RepricingScopePreview`).
#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct RepricingOverlap {
    pub name: String,
    pub count: u64,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", default)]
pub struct RepricingScopePreview {
    pub matching: u64,
    pub governed: u64,
    pub shadowed_by: Vec<RepricingOverlap>,
    pub taken_from: Vec<RepricingOverlap>,
}

/// What the editor starts from (`RepricingAuthoringPrerequisites`).
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", default)]
pub struct RepricingPrerequisites {
    pub listing_currency_codes: Vec<String>,
    pub has_cost_basis: bool,
    /// Which Pricing Goal versions a seller may choose (the Adoption Gate's `goalAdoption`).
    pub goal_adoption: Vec<GoalAdoption>,
    /// The Repricing Presets Pricing offers, in its order.
    pub presets: Vec<PresetControls>,
    /// The currency and floor a new policy starts from.
    pub editor_defaults: EditorDefaults,
}

/// A preset's controls (`RepricingPresetControls`): its knob, and the listing age it reads, if any.
#[derive(Clone, Debug, Default, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct PresetControls {
    pub preset: String,
    pub knob: PresetRange,
    pub age_days: Option<PresetRange>,
}

/// How far a control goes and where it starts.
#[derive(Clone, Copy, Debug, Default, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct PresetRange {
    pub min: i64,
    pub max: i64,
    pub default_value: i64,
}

impl PresetRange {
    /// `value` held to the range.
    pub fn hold(self, value: i64) -> i64 {
        value.clamp(self.min, self.max)
    }
}

/// The account's starting currency and floor (`RepricingEditorDefaults`).
#[derive(Clone, Debug, Default, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct EditorDefaults {
    pub currency_code: Option<String>,
    pub floor: DefaultFloor,
}

/// `cost-basis-plus-margin` with its margin, or `absolute`.
#[derive(Clone, Debug, Default, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct DefaultFloor {
    pub mode: String,
    pub margin_percent: Option<f64>,
}

impl RepricingPrerequisites {
    /// The controls of `preset`, when Pricing offers it.
    pub fn preset(&self, preset: &str) -> Option<&PresetControls> {
        self.presets.iter().find(|controls| controls.preset == preset)
    }

    /// A seller may choose this Pricing Goal version now.
    pub fn selectable(&self, goal_id: &str, goal_version: f64) -> bool {
        self.goal_adoption.iter().any(|goal| goal.goal_id == goal_id && goal.goal_version == goal_version && goal.selectable)
    }
}

/// A registered Pricing Goal version and whether a seller may choose it (`GoalAdoption`).
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", default)]
pub struct GoalAdoption {
    pub goal_id: String,
    pub goal_version: f64,
    pub selectable: bool,
}

/// A category a policy can use.
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RepricingCategory {
    pub id: String,
    pub name: String,
    /// Its name told apart from the rest of the list; `None` from a Pricing that does not say it.
    pub label: Option<String>,
    /// The names above it, its game first; `None` when Pricing could not read them.
    pub path: Option<Vec<String>>,
}

impl RepricingCategory {
    /// What a seller reads.
    pub fn label(&self) -> &str {
        self.label.as_deref().unwrap_or(&self.name)
    }

    /// Whether some of these read the same because Pricing could not read where they are.
    pub fn indistinct(categories: &[Self]) -> bool {
        let mut labels = std::collections::HashSet::new();
        categories
            .iter()
            .filter(|category| category.path.is_none())
            .any(|category| !labels.insert(category.label().to_lowercase()))
    }
}

/// A repricing policy as Pricing folds it (`RepricingPolicyState`): what its page shows.
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RepricingPolicy {
    #[serde(default)]
    pub shipping_terms: Vec<ShippingTerms>,
    pub name: Option<String>,
    pub scope: Option<RepricingScope>,
    #[serde(default)]
    pub excluded_listing_ids: Vec<String>,
    #[serde(default)]
    pub rules: Vec<RepricingRule>,
    pub max_changes_per_day: Option<u64>,
    /// `active`, `paused` or `deleted`.
    pub status: String,
    pub updated_at: Option<String>,
    /// The policy's last request, when Pricing says (`configuration`).
    #[serde(default)]
    pub configuration: ConfigurationStatus,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ShippingTerms {
    pub revision: u64,
    pub rule_index: usize,
    pub currency_code: String,
    pub enabled: bool,
    pub multiple: bool,
    pub threshold: Option<String>,
    pub cost_below: Option<String>,
    pub cost_above: Option<String>,
    pub cost_source: Option<String>,
    pub evidence_unavailable: Option<bool>,
    pub nearby_sales_needed: Option<u64>,
    pub nearby_minimum: Option<String>,
    pub nearby_maximum: Option<String>,
    pub eligible_orders: Option<u64>,
    pub observed_orders: Option<u64>,
    pub observed_below: Option<String>,
    pub observed_above: Option<String>,
    /// With no threshold yet: a threshold where the seller's own orders' shipping cost steps up,
    /// and the average net cost below and at or above it that the saved rule would use.
    pub suggested_threshold: Option<String>,
    pub suggested_below: Option<String>,
    pub suggested_above: Option<String>,
}

/// A rule: the conditions a listing must meet, and how it is priced (`RepricingRule`). The first
/// rule a listing meets prices it.
#[derive(Clone, Debug, Deserialize)]
pub struct RepricingRule {
    #[serde(default)]
    pub conditions: Vec<RepricingCondition>,
    pub directive: RepricingDirective,
}

/// A rule's condition (`RepricingRuleCondition`). One Pricing adds later reads as `Other` rather
/// than failing the page, and the page says it cannot show it.
#[derive(Clone, Debug, Deserialize)]
#[serde(tag = "type", rename_all = "kebab-case")]
pub enum RepricingCondition {
    #[serde(rename_all = "camelCase")]
    Category {
        category_id: String,
    },
    ItemGrading {
        grading: String,
    },
    QuantityAtLeast {
        quantity: f64,
    },
    ListingAgeAtLeast {
        days: f64,
    },
    CostBasisPresent,
    CostBasisAbsent,
    CompetingListingCountAtLeast {
        count: f64,
    },
    #[serde(rename_all = "camelCase")]
    ScheduleWindow {
        #[serde(default)]
        days_of_week: Vec<u8>,
        start_time: String,
        end_time: String,
    },
    #[serde(other)]
    Other,
}

/// How a rule prices a listing (`RepricingRuleDirective`). Its amounts are in `currency_code`; a
/// historical rule without one shows them bare.
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RepricingDirective {
    pub currency_code: Option<String>,
    #[serde(default)]
    pub anchor_chain: Vec<RepricingAnchor>,
    pub offset: RepricingOffset,
    pub floor: RepricingFloor,
    pub ceiling: Option<RepricingCeiling>,
    pub tolerance: RepricingTolerance,
    pub rounding: RepricingRounding,
    pub max_move_percent: Option<f64>,
    pub terminal: RepricingTerminal,
}

/// Where a rule's price starts (`RepricingAnchor`), tried in the chain's order.
#[derive(Clone, Debug, Deserialize)]
#[serde(tag = "source", rename_all = "kebab-case")]
pub enum RepricingAnchor {
    MarketEstimate,
    LowestCompetingAsk {
        /// `any` for a listing of any kind, else manual listings only.
        strata: Option<String>,
        band: Option<RepricingBand>,
    },
    CompPercentile {
        percentile: f64,
    },
    LastSold,
    #[serde(rename_all = "camelCase")]
    CurveObjective {
        goal_id: String,
        #[serde(default)]
        parameters: BTreeMap<String, f64>,
    },
    #[serde(other)]
    Other,
}

/// How far below the market estimate a listing of any kind may anchor.
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RepricingBand {
    pub min_percent_of_ground: f64,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(tag = "mode", rename_all = "kebab-case")]
pub enum RepricingOffset {
    Percent {
        percent: f64,
    },
    Absolute {
        amount: String,
    },
    #[serde(other)]
    Other,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(tag = "mode", rename_all = "kebab-case")]
pub enum RepricingFloor {
    Absolute {
        amount: String,
    },
    #[serde(rename_all = "camelCase")]
    CostBasisPlusMargin {
        margin_percent: f64,
        absolute_fallback_amount: String,
    },
    #[serde(other)]
    Other,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(tag = "mode", rename_all = "kebab-case")]
pub enum RepricingCeiling {
    Absolute {
        amount: String,
    },
    Percent {
        percent: f64,
    },
    #[serde(other)]
    Other,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(tag = "mode", rename_all = "kebab-case")]
pub enum RepricingTolerance {
    Percent {
        percent: f64,
    },
    Absolute {
        amount: String,
    },
    #[serde(other)]
    Other,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(tag = "mode", rename_all = "kebab-case")]
pub enum RepricingRounding {
    None,
    Charm,
    #[serde(rename_all = "camelCase")]
    Increment {
        increment_amount: String,
    },
    #[serde(other)]
    Other,
}

/// What a rule does when no anchor in its chain has a price (`RepricingTerminalBehavior`). A
/// pause's reason is the seller's own text and is not shown.
#[derive(Clone, Debug, Deserialize)]
#[serde(tag = "kind", rename_all = "kebab-case")]
pub enum RepricingTerminal {
    Hold,
    Pause,
    FallbackPrice {
        amount: String,
    },
    PriceAtFloor,
    NotifyOnly,
    #[serde(other)]
    Other,
}

/// The account's changes today (`RepricingBudget`).
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct RepricingBudget {
    pub changes_used: u64,
}

/// A listing's latest evaluation by a policy (`RepricingActivityRow`).
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RepricingActivityRow {
    pub listing_id: String,
    #[serde(default)]
    pub listing: RepricingActivityListing,
    pub evaluated_at: String,
    pub trace: RepricingTrace,
    pub frozen_until: Option<String>,
    /// How many of the product's listings the spiral breaker froze.
    #[serde(default)]
    pub affected_listing_count: u64,
    /// What sold after the listing's last price change near a shipping threshold.
    pub shipping_threshold_sales: Option<ShippingThresholdSales>,
}

/// The listing an activity row is about (`RepricingActivityListing`): its names, that Marketplace
/// has no such listing, or that the names could not be read.
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(tag = "status", rename_all = "kebab-case")]
pub enum RepricingActivityListing {
    #[serde(rename_all = "camelCase")]
    Found {
        title: Option<String>,
        subtitle: Option<String>,
        product_summary: Option<String>,
    },
    Missing,
    #[default]
    #[serde(other)]
    Unavailable,
}

/// A listing's last price change near a shipping threshold and what sold at that price after it
/// (`shippingThresholdSales`). Sales are observed, not attributed to the price.
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ShippingThresholdSales {
    /// `snapped`, `kept` or `floor`.
    pub decision: String,
    pub price_amount: String,
    pub applied_at: String,
    /// Sales counted in the applied currency; none when the change recorded no currency.
    pub units: Option<u64>,
    /// The threshold a snapped price sits under; none for kept or floor.
    pub threshold_amount: Option<String>,
    /// The currency the price was applied in and the sales are counted in, never the listing's current
    /// one or the policy's current rule's; none for a change recorded before it was traced.
    pub currency_code: Option<String>,
}

/// A page of a policy's activity, the cursor of the next, and each filter's count.
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct RepricingActivityPage {
    pub rows: Vec<RepricingActivityRow>,
    pub next: Option<String>,
    pub filter_counts: BTreeMap<String, u64>,
}

/// A refused dry run or write: the API's error and the messages its `details` carry
/// (`pricingValidationMessages`).
#[derive(Debug)]
pub struct PricingRefusal {
    pub error: ApiError,
    pub details: Vec<String>,
}

impl From<ApiError> for PricingRefusal {
    fn from(error: ApiError) -> Self {
        PricingRefusal { error, details: Vec::new() }
    }
}

/// A write's receipt, or what the API refused it for, with its details.
async fn pricing_answer(req: reqwest::RequestBuilder) -> Result<(serde_json::Value, Option<Receipt>), PricingRefusal> {
    let res = req.send().await.map_err(ApiError::from)?;
    let status = StatusCode::from_u16(res.status().as_u16()).unwrap_or(StatusCode::BAD_GATEWAY);
    let receipt = Receipt::from_response(res.headers());
    let body: serde_json::Value = res.json().await.unwrap_or_default();
    if status.is_success() {
        return Ok((body, receipt));
    }
    Err(pricing_refusal(status, &body))
}

/// What Pricing refused a write for (`status`, and its body's `error`).
fn pricing_refusal(status: StatusCode, body: &serde_json::Value) -> PricingRefusal {
    let error = &body["error"];
    let details = error["details"]
        .as_array()
        .map(|details| details.iter().filter_map(|d| d["message"].as_str().map(str::to_owned)).collect())
        .unwrap_or_default();
    let error = ApiError::Status {
        status,
        code: error["code"].as_str().filter(|c| !c.is_empty()).map(str::to_owned),
        message: error["message"].as_str().unwrap_or_default().to_owned(),
    };
    PricingRefusal { error, details }
}

/// A configuration write's answer, as `parseConfigurationResponse` reads it: 200 or 201 with an
/// installed request's receipt, 202 with a pending one's, 409 with the receipt of one a later
/// request replaced. Any other pairing, or a body that is not a receipt, is a 502; a 409 without a
/// receipt (`concurrency_conflict`, `goal_apply_refused`) and any other error are refusals.
async fn configuration_answer(req: reqwest::RequestBuilder) -> Result<(serde_json::Value, Configured), PricingRefusal> {
    let res = req.send().await.map_err(ApiError::from)?;
    let status = StatusCode::from_u16(res.status().as_u16()).unwrap_or(StatusCode::BAD_GATEWAY);
    let after = Receipt::from_response(res.headers());
    let body: serde_json::Value = res.json().await.unwrap_or_default();
    let answered = status.is_success() || (status == StatusCode::CONFLICT && body["status"].is_string());
    if !answered {
        return Err(pricing_refusal(status, &body));
    }
    let unreadable =
        |message: String| PricingRefusal::from(ApiError::Status { status: StatusCode::BAD_GATEWAY, code: None, message });
    let receipt: ConfigurationReceipt = serde_json::from_value(body.clone())
        .map_err(|error| unreadable(format!("a configuration receipt the page cannot read: {error}")))?;
    let paired = match &receipt {
        ConfigurationReceipt::Applied { .. } => matches!(status, StatusCode::OK | StatusCode::CREATED),
        ConfigurationReceipt::AcceptedPending { .. } => status == StatusCode::ACCEPTED,
        ConfigurationReceipt::SupersededByRevision { .. } => status == StatusCode::CONFLICT,
    };
    if !receipt.valid() || !paired {
        return Err(unreadable(format!("a configuration receipt the page cannot read ({status})")));
    }
    Ok((body, Configured { receipt, after }))
}

/// `req` sent as `attempt` (Pricing's `Idempotency-Key`), when the form drew one; without it,
/// Pricing makes one up, as for marketplace's request without a key.
fn attempted(req: reqwest::RequestBuilder, attempt: Option<&str>) -> reqwest::RequestBuilder {
    match attempt {
        Some(attempt) => req.header(IDEMPOTENCY_KEY, attempt),
        None => req,
    }
}

/// The Seller Desk repricing page's calls (Pricing's `repricing-policies` routes).
pub trait RepricingCalls {
    async fn repricing_policies(&self) -> Result<Vec<RepricingPolicyRow>, ApiError>;
    async fn repricing_halt(&self) -> Result<RepricingHalt, ApiError>;
    /// The account's requests not installed yet, the policies' and the halt's
    /// (`configuration-requests`, at most 100).
    async fn repricing_configuration_requests(&self) -> Result<Vec<ConfigurationReceipt>, ApiError>;
    async fn repricing_dry_runs(&self, limit: u32) -> Result<Vec<RepricingDryRun>, ApiError>;
    async fn repricing_prerequisites(&self) -> Result<RepricingPrerequisites, ApiError>;
    async fn repricing_categories(&self) -> Result<Vec<RepricingCategory>, ApiError>;
    /// How many listings a scope matches and whose they are now (a read, posted).
    async fn repricing_scope_preview(&self, input: &serde_json::Value) -> Result<RepricingScopePreview, ApiError>;
    async fn repricing_dry_run(&self, id: &str) -> Result<RepricingDryRun, ApiError>;
    async fn repricing_dry_run_traces(&self, id: &str, after: Option<&str>) -> Result<Vec<RepricingTrace>, ApiError>;
    async fn start_repricing_dry_run(&self, body: &serde_json::Value) -> Result<RepricingDryRun, PricingRefusal>;
    /// The policy body a preset's controls compile to (`presets/compile`, a read, posted).
    async fn compile_repricing_preset(&self, controls: &serde_json::Value) -> Result<serde_json::Value, PricingRefusal>;
    /// Each write is sent as the form's `attempt`, when it drew one, and answers its request's
    /// receipt: the same attempt sent again answers the same request.
    async fn create_repricing_policy(
        &self,
        attempt: Option<&str>,
        dry_run_id: &str,
        name: &str,
    ) -> Result<Configured, PricingRefusal>;
    /// `pause`, `resume` or `delete` a policy.
    async fn repricing_lifecycle(
        &self,
        attempt: Option<&str>,
        policy_id: &str,
        change: &str,
    ) -> Result<Configured, PricingRefusal>;
    async fn set_repricing_halt(&self, attempt: Option<&str>, engaged: bool) -> Result<Configured, PricingRefusal>;
    /// The policy, and its JSON as Pricing answered it, which a revise edits.
    async fn repricing_policy(&self, id: &str) -> Result<(RepricingPolicy, serde_json::Value), ApiError>;
    /// Replaces the policy's body (`revise`).
    async fn revise_repricing_policy(
        &self,
        attempt: Option<&str>,
        id: &str,
        body: &serde_json::Value,
    ) -> Result<Configured, PricingRefusal>;
    async fn save_shipping_terms(
        &self,
        attempt: Option<&str>,
        id: &str,
        body: &serde_json::Value,
    ) -> Result<Configured, PricingRefusal>;
    async fn repricing_budget(&self) -> Result<RepricingBudget, ApiError>;
    /// A page of the policy's activity under `filter`, after the listing `after`.
    async fn repricing_activity(
        &self,
        id: &str,
        filter: Option<&str>,
        after: Option<&str>,
    ) -> Result<RepricingActivityPage, ApiError>;
}

impl RepricingCalls for Caller<'_> {
    async fn repricing_policies(&self) -> Result<Vec<RepricingPolicyRow>, ApiError> {
        self.read(REPRICING, PRICING).await
    }

    async fn repricing_halt(&self) -> Result<RepricingHalt, ApiError> {
        self.read(&format!("{REPRICING}/halt"), PRICING).await
    }

    async fn repricing_configuration_requests(&self) -> Result<Vec<ConfigurationReceipt>, ApiError> {
        self.read(&format!("{REPRICING}/configuration-requests"), PRICING).await
    }

    async fn repricing_dry_runs(&self, limit: u32) -> Result<Vec<RepricingDryRun>, ApiError> {
        self.read(&format!("{REPRICING}/dry-runs?limit={limit}"), PRICING).await
    }

    async fn repricing_prerequisites(&self) -> Result<RepricingPrerequisites, ApiError> {
        self.read(&format!("{REPRICING}/authoring-prerequisites"), PRICING).await
    }

    async fn repricing_categories(&self) -> Result<Vec<RepricingCategory>, ApiError> {
        self.read(&format!("{REPRICING}/categories"), PRICING).await
    }

    async fn repricing_scope_preview(&self, input: &serde_json::Value) -> Result<RepricingScopePreview, ApiError> {
        let req = self.request(Method::POST, &format!("{REPRICING}/scope-preview"), PRICING).json(input);
        Ok(self.write(req).await?.0)
    }

    async fn repricing_dry_run(&self, id: &str) -> Result<RepricingDryRun, ApiError> {
        self.read(&format!("{REPRICING}/dry-runs/{}", segment(id)), PRICING).await
    }

    async fn repricing_dry_run_traces(&self, id: &str, after: Option<&str>) -> Result<Vec<RepricingTrace>, ApiError> {
        let after = after.map(|after| format!("&after={}", segment(after))).unwrap_or_default();
        self.read(&format!("{REPRICING}/dry-runs/{}/traces?limit=100{after}", segment(id)), PRICING).await
    }

    async fn start_repricing_dry_run(&self, body: &serde_json::Value) -> Result<RepricingDryRun, PricingRefusal> {
        let req = self.request(Method::POST, &format!("{REPRICING}/dry-runs"), PRICING).json(body);
        let (run, _) = pricing_answer(req).await?;
        serde_json::from_value(run).map_err(|error| {
            PricingRefusal::from(ApiError::Status {
                status: StatusCode::BAD_GATEWAY,
                code: None,
                message: format!("a dry run the page cannot read: {error}"),
            })
        })
    }

    async fn compile_repricing_preset(&self, controls: &serde_json::Value) -> Result<serde_json::Value, PricingRefusal> {
        let req = self.request(Method::POST, &format!("{REPRICING}/presets/compile"), PRICING).json(controls);
        Ok(pricing_answer(req).await?.0)
    }

    async fn create_repricing_policy(
        &self,
        attempt: Option<&str>,
        dry_run_id: &str,
        name: &str,
    ) -> Result<Configured, PricingRefusal> {
        let body = serde_json::json!({ "dryRunId": dry_run_id, "name": name });
        let req = attempted(self.request(Method::POST, REPRICING, PRICING), attempt).json(&body);
        Ok(configuration_answer(req).await?.1)
    }

    async fn repricing_lifecycle(
        &self,
        attempt: Option<&str>,
        policy_id: &str,
        change: &str,
    ) -> Result<Configured, PricingRefusal> {
        let req = self.request(Method::POST, &format!("{REPRICING}/{}/{change}", segment(policy_id)), PRICING);
        Ok(configuration_answer(attempted(req, attempt)).await?.1)
    }

    async fn set_repricing_halt(&self, attempt: Option<&str>, engaged: bool) -> Result<Configured, PricingRefusal> {
        let req = attempted(self.request(Method::POST, &format!("{REPRICING}/halt"), PRICING), attempt)
            .json(&serde_json::json!({ "engaged": engaged }));
        Ok(configuration_answer(req).await?.1)
    }

    async fn repricing_policy(&self, id: &str) -> Result<(RepricingPolicy, serde_json::Value), ApiError> {
        let raw: serde_json::Value = self.read(&format!("{REPRICING}/{}", segment(id)), PRICING).await?;
        let policy = serde_json::from_value(raw.clone()).map_err(|error| ApiError::Status {
            status: StatusCode::BAD_GATEWAY,
            code: None,
            message: format!("a repricing policy the page cannot read: {error}"),
        })?;
        Ok((policy, raw))
    }

    async fn revise_repricing_policy(
        &self,
        attempt: Option<&str>,
        id: &str,
        body: &serde_json::Value,
    ) -> Result<Configured, PricingRefusal> {
        let req = self.request(Method::POST, &format!("{REPRICING}/{}/revise", segment(id)), PRICING);
        Ok(configuration_answer(attempted(req, attempt).json(body)).await?.1)
    }

    async fn save_shipping_terms(
        &self,
        attempt: Option<&str>,
        id: &str,
        body: &serde_json::Value,
    ) -> Result<Configured, PricingRefusal> {
        let req = self.request(Method::POST, &format!("{REPRICING}/{}/shipping-terms", segment(id)), PRICING);
        Ok(configuration_answer(attempted(req, attempt).json(body)).await?.1)
    }

    async fn repricing_budget(&self) -> Result<RepricingBudget, ApiError> {
        self.read(&format!("{REPRICING}/budget"), PRICING).await
    }

    async fn repricing_activity(
        &self,
        id: &str,
        filter: Option<&str>,
        after: Option<&str>,
    ) -> Result<RepricingActivityPage, ApiError> {
        let query: Vec<String> = [("filter", filter), ("after", after)]
            .into_iter()
            .filter_map(|(key, value)| value.map(|value| format!("{key}={}", segment(value))))
            .collect();
        let query = if query.is_empty() { String::new() } else { format!("?{}", query.join("&")) };
        self.read(&format!("{REPRICING}/{}/activity{query}", segment(id)), PRICING).await
    }
}

const BULK_REPRICE: &str = "/api/marketplace/account/bulk-reprice";

/// A bulk reprice job (`BulkRepriceJobStatus`, a durable job's public snapshot).
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BulkRepriceJob {
    pub job_id: String,
    /// `queued`, `running`, `completed` or `failed`.
    pub status: String,
    #[serde(default)]
    pub progress: BulkRepriceProgress,
    pub result: Option<BulkRepriceResult>,
    pub error_message: Option<String>,
}

impl BulkRepriceJob {
    pub fn finished(&self) -> bool {
        matches!(self.status.as_str(), "completed" | "failed")
    }
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(default)]
pub struct BulkRepriceProgress {
    pub completed: u64,
    pub total: u64,
    pub message: Option<String>,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(default)]
pub struct BulkRepriceResult {
    pub applied: u64,
    pub unchanged: u64,
    pub failed: u64,
    /// Rows the job ended without a known result for.
    pub unconfirmed: u64,
}

/// Bulk reprice's calls (Pricing's `bulk-reprice` routes). While Pricing has bulk reprice switched
/// off, every one answers 404.
pub trait BulkRepriceCalls {
    /// Whether Pricing has bulk reprice on: its tree answers `GET /` only while it is, 404
    /// otherwise.
    async fn bulk_reprice_available(&self) -> Result<bool, ApiError>;
    async fn bulk_reprice_job(&self, id: &str) -> Result<BulkRepriceJob, ApiError>;
    /// Start a job for `csv_text` (a file's text and name, or pasted rows) as `attempt` (Pricing's
    /// `Idempotency-Key`): the same attempt sent again answers its first job, and different rows
    /// under it are refused (409 `attempt_conflict`).
    async fn start_bulk_reprice(&self, attempt: &str, csv_text: &str, filename: Option<&str>)
    -> Result<BulkRepriceJob, ApiError>;
    async fn cancel_bulk_reprice(&self, id: &str) -> Result<BulkRepriceJob, ApiError>;
    /// The template (`template.csv`) or a job's results (`jobs/{id}/results.csv`), as Pricing sends it.
    async fn bulk_reprice_csv(&self, path: &str) -> Result<reqwest::Response, ApiError>;
}

impl BulkRepriceCalls for Caller<'_> {
    async fn bulk_reprice_available(&self) -> Result<bool, ApiError> {
        match self.read::<serde::de::IgnoredAny>(BULK_REPRICE, PRICING).await {
            Ok(_) => Ok(true),
            Err(error) if error.status() == Some(StatusCode::NOT_FOUND) => Ok(false),
            Err(error) => Err(error),
        }
    }

    async fn bulk_reprice_job(&self, id: &str) -> Result<BulkRepriceJob, ApiError> {
        self.read(&format!("{BULK_REPRICE}/jobs/{}", segment(id)), PRICING).await
    }

    async fn start_bulk_reprice(
        &self,
        attempt: &str,
        csv_text: &str,
        filename: Option<&str>,
    ) -> Result<BulkRepriceJob, ApiError> {
        let body = serde_json::json!({ "csvText": csv_text, "sourceFilename": filename });
        let req = self.request(Method::POST, BULK_REPRICE, PRICING).header(IDEMPOTENCY_KEY, attempt).json(&body);
        let (job, _) = pricing_answer(req).await.map_err(|refusal| refusal.error)?;
        serde_json::from_value(job).map_err(|error| ApiError::Status {
            status: StatusCode::BAD_GATEWAY,
            code: None,
            message: format!("a bulk reprice job the page cannot read: {error}"),
        })
    }

    async fn cancel_bulk_reprice(&self, id: &str) -> Result<BulkRepriceJob, ApiError> {
        let req = self
            .request(Method::POST, &format!("{BULK_REPRICE}/jobs/{}/cancel", segment(id)), PRICING)
            .json(&serde_json::json!({}));
        let (job, _) = pricing_answer(req).await.map_err(|refusal| refusal.error)?;
        serde_json::from_value(job).map_err(|error| ApiError::Status {
            status: StatusCode::BAD_GATEWAY,
            code: None,
            message: format!("a bulk reprice job the page cannot read: {error}"),
        })
    }

    async fn bulk_reprice_csv(&self, path: &str) -> Result<reqwest::Response, ApiError> {
        let res = self.request(Method::GET, &format!("{BULK_REPRICE}/{path}"), PRICING).send().await?;
        if res.status().is_success() {
            return Ok(res);
        }
        let status = StatusCode::from_u16(res.status().as_u16()).unwrap_or(StatusCode::BAD_GATEWAY);
        Err(ApiError::Status { status, code: None, message: String::new() })
    }
}

const RECOMMENDATIONS: &str = "/api/marketplace/account/recommendations";
const RECOMMENDATION_JOBS: &str = "/api/marketplace/account/recommendation-jobs";

/// A pricing recommendation (`AccountRecommendationListItem`): the fields the page shows.
#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct Recommendation {
    pub recommendation_id: String,
    pub catalog_catalog_item_id: String,
    /// `active-listing-price-update`, `draft-listing-price-update` or `draft-listing-create`.
    pub action_type: String,
    /// `proposed`, `applied`, `dismissed` or `failed`.
    pub status: String,
    pub catalog_item_title: Option<String>,
    pub catalog_item_language_code: Option<String>,
    pub catalog_item_subtitle: Option<String>,
    pub catalog_item_status: Option<String>,
    pub market_price_amount: Option<f64>,
    pub market_currency: String,
    /// `competition` or `offer`.
    pub market_signal_type: String,
    pub current_price_amount: Option<f64>,
    pub recommended_list_amount: Option<f64>,
    pub recommendation_reason: Option<String>,
    pub last_error: Option<String>,
    #[serde(default)]
    pub stock_on_hand_quantity: u64,
    #[serde(default)]
    pub active_listing_count: u64,
    pub lowest_listing_price_amount: Option<f64>,
    #[serde(default)]
    pub active_offer_count: u64,
    pub highest_offer_price_amount: Option<f64>,
    #[serde(default)]
    pub delivered_quantity: u64,
    #[serde(default)]
    pub returned_quantity: u64,
}

impl Recommendation {
    /// Applied or dismissed, so there is nothing left to decide.
    pub fn settled(&self) -> bool {
        matches!(self.status.as_str(), "applied" | "dismissed")
    }
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(default)]
pub struct Recommendations {
    pub items: Vec<Recommendation>,
}

/// A recommendation job (`PricingRecommendationJobStatus`): Refresh, Apply or Dismiss.
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RecommendationJob {
    pub job_id: String,
    /// `queued`, `running`, `completed` or `failed`.
    pub status: String,
    #[serde(default)]
    pub progress: BulkRepriceProgress,
    pub error_message: Option<String>,
    pub result: Option<RecommendationJobResult>,
}

impl RecommendationJob {
    pub fn finished(&self) -> bool {
        matches!(self.status.as_str(), "completed" | "failed")
    }

    /// Whether the job ended without knowing if it applied this recommendation.
    pub fn left_unconfirmed(&self, recommendation_id: &str) -> bool {
        self.finished()
            && self
                .result
                .as_ref()
                .is_some_and(|result| result.unconfirmed_recommendation_ids.iter().any(|id| id == recommendation_id))
    }

    /// Why the job, which ended, did not apply this recommendation.
    pub fn refusal(&self, recommendation_id: &str) -> Option<&str> {
        let refused = &self.result.as_ref().filter(|_| self.finished())?.refused_recommendations;
        refused.iter().find(|refused| refused.recommendation_id == recommendation_id).map(|refused| refused.reason.as_str())
    }
}

/// What a recommendation job has come to so far.
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", default)]
pub struct RecommendationJobResult {
    pub unconfirmed_recommendation_ids: Vec<String>,
    pub refused_recommendations: Vec<RecommendationRefusal>,
}

/// A recommendation a job did not apply, and why, in Pricing's words.
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RecommendationRefusal {
    pub recommendation_id: String,
    pub reason: String,
}

/// The prices the page showed for a recommendation the seller applies.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ApprovedPrice {
    pub recommendation_id: String,
    pub price_amount: String,
    pub price_currency_code: String,
    /// The listing's price; none for a listing still to be created.
    pub current_price_amount: Option<String>,
}

/// The recommendations' calls (Pricing's `recommendations` and `recommendation-jobs` routes).
pub trait RecommendationCalls {
    /// The first 100, as marketplace's loader reads them.
    async fn recommendations(&self) -> Result<Recommendations, ApiError>;
    async fn recommendation_job(&self, id: &str) -> Result<RecommendationJob, ApiError>;
    /// `refresh` (no ids), `apply` (at the prices in `approved`, and at no other) or `dismiss` the
    /// recommendations `ids`: the job that does it.
    async fn recommendation_command(
        &self,
        command: &str,
        ids: &[String],
        approved: &[ApprovedPrice],
    ) -> Result<RecommendationJob, ApiError>;
}

impl RecommendationCalls for Caller<'_> {
    async fn recommendations(&self) -> Result<Recommendations, ApiError> {
        self.read(&format!("{RECOMMENDATIONS}?limit=100&offset=0"), PRICING).await
    }

    async fn recommendation_job(&self, id: &str) -> Result<RecommendationJob, ApiError> {
        self.read(&format!("{RECOMMENDATION_JOBS}/{}", segment(id)), PRICING).await
    }

    async fn recommendation_command(
        &self,
        command: &str,
        ids: &[String],
        approved: &[ApprovedPrice],
    ) -> Result<RecommendationJob, ApiError> {
        let body = match command {
            "refresh" => serde_json::json!({}),
            "apply" => serde_json::json!({ "recommendationIds": ids, "approvedPrices": approved }),
            _ => serde_json::json!({ "recommendationIds": ids }),
        };
        let req = self.request(Method::POST, &format!("{RECOMMENDATIONS}/{command}"), PRICING).json(&body);
        let (job, _) = pricing_answer(req).await.map_err(|refusal| refusal.error)?;
        serde_json::from_value(job).map_err(|error| ApiError::Status {
            status: StatusCode::BAD_GATEWAY,
            code: None,
            message: format!("a recommendation job the page cannot read: {error}"),
        })
    }
}

/// The path of a recommendation job's status stream (server-sent events, each the job).
pub fn recommendation_job_events(id: &str) -> String {
    format!("{RECOMMENDATION_JOBS}/{}/events", segment(id))
}

/// The path of a bulk reprice job's status stream (server-sent events, each the job).
pub fn bulk_reprice_job_events(id: &str) -> String {
    format!("{BULK_REPRICE}/jobs/{}/events", segment(id))
}

/// The path of a dry run's status stream (`/dry-runs/{id}/events`, server-sent `status` events).
pub fn repricing_dry_run_events(id: &str) -> String {
    format!("{REPRICING}/dry-runs/{}/events", segment(id))
}

/// The bounded context the repricing routes read and write, for a request built by hand.
pub const PRICING_CONTEXT: &str = PRICING;

const WALLET_FUNDINGS: &str = "/api/marketplace/account/wallet-fundings";
/// Settlement's record of each payment the prepaid balance holds.
const PREPAID_LOTS: &str = "/api/settlement/wallet/prepaid-funding-candidates";
/// Starting a payment, and asking the provider where one stands, can take longer than the
/// client's 10 s.
const FUNDING_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(30);

/// Whether the account can add money to its prepaid balance now, and how much
/// (`WalletFundingAvailability`). An answer without `available` is no.
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", default)]
pub struct FundingAvailability {
    pub available: bool,
    /// Earlier versions of Payments only offered cards.
    pub allowed_methods: Option<Vec<String>>,
    /// Why not, as Payments' code.
    pub reason: Option<String>,
    pub minimum_amount: String,
    /// The most one payment can add now, the account's own limits included.
    pub maximum_amount: String,
    /// The most added money the account may hold, and how much more fits under it. The answer also has
    /// them when a limit is why it is no.
    pub maximum_balance_amount: Option<String>,
    pub balance_remaining_amount: Option<String>,
    /// The lower limits of an account that is still new.
    pub new_account: Option<NewAccountLimits>,
    pub spend_wait_hours: SpendWaitHours,
}

/// `until` is missing when Identity has no record of when the account was created.
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", default)]
pub struct NewAccountLimits {
    pub until: Option<String>,
    pub maximum_amount: String,
    pub rolling_thirty_day_maximum_amount: String,
}

/// How long money added now waits before it can be spent, by how it is paid in.
#[derive(Clone, Copy, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", default)]
pub struct SpendWaitHours {
    pub card: u32,
    #[serde(rename = "bank-account")]
    pub bank: u32,
}

impl FundingAvailability {
    pub fn allows(&self, method: &str) -> bool {
        self.allowed_methods.as_ref().map_or(method == "card", |methods| methods.iter().any(|m| m == method))
    }
}

/// Payments' quote for adding an amount, and the id its payment is started under.
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FundingQuote {
    pub funding_id: String,
    pub quote: FeeQuote,
}

/// A payment into the prepaid balance.
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Funding {
    pub funding_id: String,
    pub payment_method_category: Option<String>,
    pub bank_failure: Option<String>,
    pub bank_failed_at: Option<String>,
    pub refund_before: Option<String>,
    pub requested_amount: String,
    pub fee_amount: String,
    pub gross_amount: String,
    pub refunded_amount: String,
    pub captured_at: Option<String>,
    pub status: Option<String>,
    /// Whether a payment was started. The status can still say `quoted` for one whose start got
    /// no answer.
    pub payment_started: Option<bool>,
    /// What the provider says now, only from a check: `ready`, `declined`, `processing`,
    /// `captured`, `closed`, `unavailable` or `unknown`.
    pub payment_state: Option<String>,
    /// What Stripe's fields are mounted from while it can be paid; never in a data client's answer.
    #[serde(skip_serializing)]
    pub confirmation: Option<FundingConfirmation>,
    /// The refunds asked for of it, as Payments has them.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub refunds: Vec<FundingRefund>,
}

/// A refund to the original payment method, as Payments last recorded it. Whether its money is on hold or
/// back in the balance is Settlement's to say (`PrepaidRefund`).
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", default)]
pub struct FundingRefund {
    pub refund_id: String,
    pub amount: String,
    /// `intent`, `reserved`, `submitting`, `pending`, `unknown`, `committed`, `refused`, ...
    pub status: String,
}

#[derive(Default, Deserialize)]
#[serde(default)]
struct AskedRefund {
    refund: FundingRefund,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FundingConfirmation {
    pub processor_client_secret: String,
    pub publishable_key: String,
}

/// One payment the prepaid balance holds (`SettlementPrepaidFundingCandidate`), and its refunds.
#[derive(Clone, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
pub struct PrepaidLot {
    pub funding_id: String,
    pub captured_at: String,
    pub requested_amount: String,
    pub fee_amount: String,
    pub refunded_amount: String,
    /// What is left of it, money on hold included.
    pub remaining_amount: String,
    /// What a refund of it could ask for now.
    pub refundable_amount: String,
    pub refunds: Vec<PrepaidRefund>,
}

/// The same payment read alone, for whether all of it is still there and set aside by nothing.
#[derive(Clone, Debug, Default, Deserialize, PartialEq, Eq)]
pub struct AddedLot {
    #[serde(default)]
    pub requested_amount: String,
    /// What no purchase, refund or dispute has taken or set aside.
    #[serde(default)]
    pub unreserved_amount: String,
}

/// Money set aside for a refund, as Settlement holds it.
#[derive(Clone, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
pub struct PrepaidRefund {
    pub refund_id: String,
    pub amount: String,
    /// `active` while the money is on hold, `committed` once it left the balance, and `released` or
    /// `credited` once it is back in the balance.
    pub status: String,
    pub reserved_at: String,
}

/// A page of the balance's payments (`SettlementPrepaidFundingCandidates`).
#[derive(Clone, Debug, Deserialize)]
struct PrepaidLotPage {
    revision: u64,
    total_lot_count: usize,
    refundable_total_amount: String,
    items: Vec<PrepaidLot>,
    next_cursor: Option<String>,
}

/// Every payment the prepaid balance holds, at one version of the wallet.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct PrepaidLots {
    /// What refunds of all of them could ask for together, in cents. Less than their own amounts added
    /// up when the account owes money.
    pub refundable: i64,
    pub lots: Vec<PrepaidLot>,
}

/// A read of every page, which counts only when each one shows the same wallet and none is missing.
#[derive(Default)]
struct PrepaidLotRead {
    /// The first page's revision, payment count and total.
    first: Option<(u64, usize, String)>,
    lots: Vec<PrepaidLot>,
}

impl PrepaidLotRead {
    /// The next page's address.
    fn next(&self) -> String {
        match self.first.as_ref().zip(self.lots.last()) {
            Some(((revision, ..), last)) => {
                format!("{PREPAID_LOTS}?limit=100&after={}&revision={revision}", segment(&last.funding_id))
            }
            None => format!("{PREPAID_LOTS}?limit=100"),
        }
    }

    /// Takes a page: whether it was the last, or why the pages do not add up to the whole balance.
    fn take(&mut self, page: PrepaidLotPage) -> Result<bool, &'static str> {
        let head = (page.revision, page.total_lot_count, page.refundable_total_amount);
        if *self.first.get_or_insert_with(|| head.clone()) != head {
            return Err("the wallet changed between pages");
        }
        let last = page.items.last().map(|lot| lot.funding_id.clone());
        for lot in page.items {
            if self.lots.last().is_some_and(|last| last.funding_id >= lot.funding_id) {
                return Err("a payment is repeated or out of order");
            }
            let money = |amount: &str| platform::money::cents(amount).is_some_and(|cents| cents >= 0);
            if !money(&lot.refundable_amount) || !money(&lot.remaining_amount) {
                return Err("a payment's amount is not money");
            }
            self.lots.push(lot);
        }
        match page.next_cursor {
            None if self.lots.len() == head.1 => Ok(true),
            None => Err("payments are missing"),
            Some(cursor) if last.as_ref() != Some(&cursor) => Err("a page does not end at its cursor"),
            Some(_) if self.lots.len() >= head.1 => Err("there are more payments than the balance holds"),
            Some(_) => Ok(false),
        }
    }

    fn done(self) -> Option<PrepaidLots> {
        let refundable = platform::money::cents(&self.first?.2).filter(|cents| *cents >= 0)?;
        Some(PrepaidLots { refundable, lots: self.lots })
    }
}

/// Adding money by card, and asking for it back: Payments takes and refunds it, Settlement holds it.
pub trait FundingCalls {
    /// Whether the account can add funds now, asked for no longer than `wait`.
    async fn funding_availability(&self, wait: std::time::Duration) -> Result<FundingAvailability, ApiError>;
    /// The fee for adding `amount` by card, under `id` when the seller was already quoted. It starts nothing.
    async fn quote_funding(&self, id: Option<&str>, amount: &str, method: &str) -> Result<FundingQuote, ApiError>;
    /// Start the payment `id` at the quote `fingerprint`. Sent again it is the same payment, and
    /// nothing is charged until the seller confirms with Stripe. A `409` is a fee that changed. A
    /// refusal does not say that `id` was never started: `funding` does.
    async fn start_funding(&self, id: &str, amount: &str, method: &str, fingerprint: &str) -> Result<(), ApiError>;
    /// Ask the provider where the payment stands; `None` when the account has none by `id`.
    async fn check_funding(&self, id: &str) -> Result<Option<Funding>, ApiError>;
    /// The payment as Payments last recorded it, the provider not asked.
    async fn funding(&self, id: &str) -> Result<Option<Funding>, ApiError>;
    /// Whether the payment's money is in the prepaid balance.
    async fn funding_added(&self, id: &str) -> Result<Option<AddedLot>, ApiError>;
    /// Every payment the prepaid balance holds, or `None` when they could not all be read at one
    /// version of the wallet. It is not read again by itself.
    async fn prepaid_lots(&self) -> Result<Option<PrepaidLots>, ApiError>;
    /// The account's newest payments as Payments last recorded them, up to 100.
    async fn fundings(&self) -> Result<Vec<Funding>, ApiError>;
    /// Ask for `amount` of the payment `id` back on its card, as the refund `refund`. Sent again it is
    /// the same refund. An answer means the request is recorded, not that the card was refunded, and only
    /// a `400` or `409` is a refusal.
    async fn refund_funding(&self, id: &str, refund: &str, amount: &str) -> Result<String, ApiError>;
}

fn found<T>(read: Result<T, ApiError>) -> Result<Option<T>, ApiError> {
    match read {
        Ok(found) => Ok(Some(found)),
        Err(error) if error.status() == Some(StatusCode::NOT_FOUND) => Ok(None),
        Err(error) => Err(error),
    }
}

impl FundingCalls for Caller<'_> {
    async fn funding_availability(&self, wait: std::time::Duration) -> Result<FundingAvailability, ApiError> {
        let req = self.request(Method::GET, &format!("{WALLET_FUNDINGS}/availability"), PAYMENTS).timeout(wait);
        Ok(self.write(req).await?.0)
    }

    async fn quote_funding(&self, id: Option<&str>, amount: &str, method: &str) -> Result<FundingQuote, ApiError> {
        let mut body = serde_json::json!({ "requestedAmount": amount, "currencyCode": "usd", "paymentMethodCategory": method });
        if let Some(id) = id {
            body["fundingId"] = serde_json::json!(id);
        }
        let (quote, _) = self.write(self.request(Method::POST, WALLET_FUNDINGS, PAYMENTS).json(&body)).await?;
        Ok(quote)
    }

    async fn start_funding(&self, id: &str, amount: &str, method: &str, fingerprint: &str) -> Result<(), ApiError> {
        let body = serde_json::json!({
            "fundingId": id,
            "requestedAmount": amount,
            "currencyCode": "usd",
            "paymentMethodCategory": method,
            "quoteFingerprint": fingerprint,
        });
        let req = self.request(Method::POST, WALLET_FUNDINGS, PAYMENTS).timeout(FUNDING_TIMEOUT).json(&body);
        let (_, _): (Accepted, _) = self.write(req).await?;
        Ok(())
    }

    async fn check_funding(&self, id: &str) -> Result<Option<Funding>, ApiError> {
        let path = format!("{WALLET_FUNDINGS}/{}/check", segment(id));
        let req = self.request(Method::POST, &path, PAYMENTS).timeout(FUNDING_TIMEOUT).json(&serde_json::json!({}));
        found(self.write(req).await.map(|(funding, _)| funding))
    }

    async fn funding(&self, id: &str) -> Result<Option<Funding>, ApiError> {
        found(self.read(&format!("{WALLET_FUNDINGS}/{}", segment(id)), PAYMENTS).await)
    }

    async fn funding_added(&self, id: &str) -> Result<Option<AddedLot>, ApiError> {
        found(self.read(&format!("{PREPAID_LOTS}/{}", segment(id)), SETTLEMENT).await)
    }

    async fn prepaid_lots(&self) -> Result<Option<PrepaidLots>, ApiError> {
        let mut read = PrepaidLotRead::default();
        loop {
            let page: PrepaidLotPage = match self.read(&read.next(), SETTLEMENT).await {
                Ok(page) => page,
                Err(error) if matches!(error.status(), Some(StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN)) => {
                    return Err(error);
                }
                Err(error) => {
                    tracing::warn!("the prepaid balance's payments could not all be read: {error}");
                    return Ok(None);
                }
            };
            match read.take(page) {
                Ok(true) => return Ok(read.done()),
                Ok(false) => {}
                Err(why) => {
                    tracing::warn!("the prepaid balance's payments could not all be read: {why}");
                    return Ok(None);
                }
            }
        }
    }

    async fn fundings(&self) -> Result<Vec<Funding>, ApiError> {
        let body: Items<Funding> = self.read(WALLET_FUNDINGS, PAYMENTS).await?;
        Ok(body.items)
    }

    async fn refund_funding(&self, id: &str, refund: &str, amount: &str) -> Result<String, ApiError> {
        let path = format!("{WALLET_FUNDINGS}/{}/refunds", segment(id));
        let body = serde_json::json!({ "refundId": refund, "amount": amount });
        let req = self.request(Method::POST, &path, PAYMENTS).timeout(FUNDING_TIMEOUT).json(&body);
        let (asked, _): (AskedRefund, _) = self.write(req).await?;
        Ok(asked.refund.status)
    }
}

const SETTLEMENT: &str = "settlement";
const PAYOUTS: &str = "/api/settlement/payouts";

/// A movement of the wallet (`SettlementLedgerEntryRow`), the fields the money page shows.
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(default)]
pub struct WalletEntry {
    pub ledger_entry_id: String,
    /// `sale`, `fee`, `payout`, `payout-reversal`, `rebate`, `adjustment`, ...
    pub kind: String,
    pub amount: String,
    pub currency_code: String,
    /// `available` or `pending`.
    pub funds_status: String,
    pub description: Option<String>,
    pub posted_at: String,
    pub adjustment_display_reference: Option<String>,
    /// `credit` (money in) or `debit` (money out); `amount` is never negative.
    pub direction: String,
    /// The order, payment or payout it came from, when it came from one.
    pub order_id: Option<String>,
    pub payment_id: Option<String>,
    pub payout_id: Option<String>,
}

/// A payout (`SettlementPayoutRow`), the fields the money page shows and its rules read.
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(default)]
pub struct Payout {
    pub payout_id: String,
    pub display_reference: String,
    /// `requested`, `in-transit`, `completed` or `failed`.
    pub status: String,
    pub requested_amount: String,
    pub fee_amount: String,
    pub net_amount: String,
    pub currency_code: String,
    pub requested_at: String,
    pub updated_at: String,
    pub sent_at: Option<String>,
    pub completed_at: Option<String>,
    pub failed_at: Option<String>,
    pub failure_reason: Option<String>,
    /// Stripe's codes and references are for us: a data client does not get them either.
    #[serde(skip_serializing)]
    pub provider_failure_code: Option<String>,
    #[serde(skip_serializing)]
    pub provider_payout_reference: Option<String>,
    /// What the seller wrote with the request.
    pub note: Option<String>,
    #[serde(skip_serializing)]
    pub provider_transfer_reference: Option<String>,
    pub last_provider_event_at: Option<String>,
    pub last_reconciled_at: Option<String>,
}

/// The account's payouts and what Settlement makes of them (`GET /api/settlement/payouts`,
/// `SettlementPayoutSummary`): a page of payouts, whether the summary saw every one, the payout
/// that arrives first, the payouts held from settling, and whether a payout can be requested.
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(default)]
pub struct PayoutSummary {
    pub items: Vec<Payout>,
    pub completeness: PayoutCompleteness,
    pub next_payout: Option<NextPayout>,
    pub blocked_payouts: Vec<BlockedPayout>,
    pub availability: PayoutAvailability,
}

impl PayoutSummary {
    /// Whether the summary covers every payout; when it does not, Settlement leaves the next payout
    /// and the blocked ones out.
    pub fn complete(&self) -> bool {
        self.completeness.kind == "complete"
    }
}

/// Whether the summary saw every payout (`PayoutSummaryCompleteness`): `complete`, or
/// `bounded-incomplete` past Settlement's cap.
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(default)]
pub struct PayoutCompleteness {
    pub kind: String,
    pub total: u64,
}

impl Default for PayoutCompleteness {
    fn default() -> Self {
        PayoutCompleteness { kind: "complete".into(), total: 0 }
    }
}

/// The payout that arrives first, and when (`PayoutSummaryNextPayout`).
#[derive(Clone, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(default)]
pub struct NextPayout {
    pub payout_id: String,
    /// What reaches the seller.
    pub amount: String,
    pub currency_code: String,
    /// ISO 8601, UTC.
    pub estimated_arrival_at: String,
}

/// A payout held from settling (`PayoutSummaryBlockedPayout`).
#[derive(Clone, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(default)]
pub struct BlockedPayout {
    pub payout_id: String,
    pub reference: String,
    /// A money status code, or Settlement's sentence for why the payout failed.
    pub block_reason: String,
    /// `failed`, `missing-provider-reference` or `stale-requested`.
    pub kind: String,
    /// The write that is its next step: `retry` or `run-reconciliation`.
    pub next_action: String,
}

/// Whether a payout can be requested, and if not the money status codes that say why
/// (`PayoutAvailability`).
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(default)]
pub struct PayoutAvailability {
    pub can_request: bool,
    pub unavailable_reasons: Vec<String>,
    /// When the pause after a failed payout ends (ISO 8601, UTC), while `recent-payout-failure` is
    /// among the reasons.
    pub paused_until: Option<String>,
}

/// Whether the account can be paid out (`SettlementPayoutReadinessRow`), the fields the money and
/// payout setup pages read.
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(default)]
pub struct PayoutReadiness {
    /// `ready` once payout setup is complete; `not-started`, `restricted` or another (in progress).
    pub status: String,
    pub missing_requirements: Vec<String>,
    pub advisory_requirements: Vec<String>,
    /// The provider's reason the account is disabled (Stripe's `requirements.disabled_reason`).
    pub disabled_reason: Option<String>,
    pub requirements_deadline: Option<String>,
    /// `not-started`, `pending` or `complete`.
    pub onboarding_status: String,
    /// `inactive`, `pending` or `active`.
    pub transfer_capability_status: String,
    pub payout_capability_status: String,
    /// `missing`, `pending` or `ready`.
    pub payout_destination_status: String,
    pub updated_at: Option<String>,
    /// Settlement's payout setup decision (`PayoutSetupDecision`): what the seller does next
    /// (`restricted_past_due`, `restricted_review`, `restricted_rejected`, `restricted_paused`,
    /// `restricted`, `platform_review`, `complete_requirements`, `add_destination`,
    /// `provider_review` or `none`), whether to recommend support, and which of Stripe's forms
    /// the seller may open.
    pub next_step: String,
    pub support_recommended: bool,
    pub provider_setup_available: bool,
    pub provider_management_available: bool,
}

/// Payout setup's progress as Settlement works it out (`GET /payout-setup/progress`,
/// `PayoutSetupProgress`): the missing and upcoming requirements by group, and the steps.
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(default)]
pub struct PayoutSetupProgress {
    pub missing_requirement_groups: Vec<RequirementGroup>,
    pub advisory_requirement_groups: Vec<RequirementGroup>,
    pub steps: Vec<SetupStep>,
}

/// A group of requirements (`MissingRequirementGroup`): `payout-account`,
/// `identity-and-business`, `account-agreement`, `platform-review` or `verification-review`.
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(default)]
pub struct RequirementGroup {
    pub id: String,
    pub count: u64,
}

/// A step of payout setup (`PayoutSetupProgressStep`): its words are Settlement's English, as
/// marketplace shows them; `status` is `not-started`, `needs-attention`, `pending` or `ready`.
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(default)]
pub struct SetupStep {
    pub id: String,
    pub label: String,
    pub status: String,
    pub detail: String,
}

/// Which of Stripe's Connect components a session is for, and its Settlement endpoint.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ConnectSession {
    /// Account onboarding (`/payout-setup/embedded-session`), with the account's email.
    Onboarding,
    /// Account management (`/payout-setup/account-management-embedded-session`).
    Management,
    /// The notification banner (`/payout-setup/notification-banner-session`).
    Notifications,
}

impl ConnectSession {
    fn path(self) -> &'static str {
        match self {
            ConnectSession::Onboarding => "/api/settlement/payout-setup/embedded-session",
            ConnectSession::Management => "/api/settlement/payout-setup/account-management-embedded-session",
            ConnectSession::Notifications => "/api/settlement/payout-setup/notification-banner-session",
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ClientSecret {
    #[serde(default)]
    client_secret: String,
}

/// The payout amounts the policy in effect offers (`GET /payouts/quick-amounts`).
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(default)]
pub struct QuickAmounts {
    pub minimum_amount: String,
    pub maximum_amount: String,
    pub full_available_amount: String,
}

/// What a payout of an amount would be (`SettlementPayoutPreview`): its fees, what reaches the
/// seller, the balance after it, and whether it can be requested and why not.
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(default)]
pub struct PayoutPreview {
    pub requested_amount: String,
    pub net_amount: String,
    pub estimated_wallet_balance_after: String,
    pub fee_lines: Vec<FeeLine>,
    pub can_request: bool,
    pub unavailable_reason_details: Vec<ReasonDetail>,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(default)]
pub struct FeeLine {
    pub label: String,
    pub amount: String,
}

/// A reason a payout cannot be requested, in Settlement's words (`MoneyStatusDetail`).
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(default)]
pub struct ReasonDetail {
    pub code: String,
    pub message: String,
}

/// A wallet adjustment as the account sees it (`SettlementWalletAdjustmentAccountDetailRow`).
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(default)]
pub struct WalletAdjustment {
    /// `requested`, `approved`, `rejected`, `posted` or `reversed`.
    pub status: String,
    pub display_reference: String,
    /// `credit` or `debit`.
    pub direction: String,
    pub amount: String,
    pub currency_code: String,
    pub reason_code: String,
    pub requested_at: String,
    pub available_balance_after: Option<String>,
    /// The correction this one takes back.
    pub reversal_of_display_reference: Option<String>,
    /// The correction that took this one back.
    pub reversed_by_display_reference: Option<String>,
}

/// The amount a payout preview is for: one of the policy's quick amounts, which Settlement
/// resolves (`amountSelection`), or one the seller typed.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum PayoutAmount {
    Selection(&'static str),
    Typed(String),
}

#[derive(Deserialize)]
struct RequestedPayout {
    id: String,
}

#[derive(Default, Deserialize)]
#[serde(default)]
struct ReconciliationRun {
    progress: ReconciliationProgress,
}

#[derive(Default, Deserialize)]
#[serde(default)]
struct ReconciliationProgress {
    message: Option<String>,
}

/// The money page's calls (Settlement's, as marketplace's `account-desk-money` route makes them).
pub trait MoneyCalls {
    async fn balances(&self) -> Result<Wallet, ApiError>;
    /// The wallet's movements, the API's first page, as marketplace's loader reads them.
    async fn wallet_entries(&self) -> Result<Vec<WalletEntry>, ApiError>;
    /// The account's payouts, the API's first page, with Settlement's summary of them.
    async fn payouts(&self) -> Result<PayoutSummary, ApiError>;
    /// One of the account's payouts; `None` when it has none by `id`.
    async fn payout(&self, id: &str) -> Result<Option<Payout>, ApiError>;
    async fn payout_readiness(&self) -> Result<PayoutReadiness, ApiError>;
    async fn payout_setup_progress(&self) -> Result<PayoutSetupProgress, ApiError>;
    /// Ask Settlement to read the account's payout setup from the provider again: the readiness it
    /// now has and the receipt the next read waits for.
    async fn refresh_payout_setup(&self) -> Result<(PayoutReadiness, Option<Receipt>), ApiError>;
    /// A Stripe Connect session's client secret for one of its components. `contact_email` goes
    /// with onboarding only, as marketplace sends it.
    async fn connect_session(&self, session: ConnectSession, contact_email: Option<&str>) -> Result<String, ApiError>;
    async fn payout_quick_amounts(&self) -> Result<QuickAmounts, ApiError>;
    /// The adjustment by its display reference; `None` when the account has none by it.
    async fn wallet_adjustment(&self, reference: &str) -> Result<Option<WalletAdjustment>, ApiError>;
    /// A payout's preview. It writes nothing.
    async fn preview_payout(&self, amount: &PayoutAmount) -> Result<PayoutPreview, ApiError>;
    /// Request a payout: its id and the receipt the next read waits for. `attempt` is the
    /// `Idempotency-Key`, so a request sent again after a lost answer is the same payout.
    async fn request_payout(
        &self,
        attempt: &str,
        amount: &str,
        note: Option<&str>,
    ) -> Result<(String, Option<Receipt>), ApiError>;
    /// Ask Settlement to check the account's payouts with the provider: what it says it did.
    async fn run_payout_reconciliation(&self) -> Result<Option<String>, ApiError>;
}

impl MoneyCalls for Caller<'_> {
    async fn balances(&self) -> Result<Wallet, ApiError> {
        self.read("/api/settlement/wallet", SETTLEMENT).await
    }

    async fn wallet_entries(&self) -> Result<Vec<WalletEntry>, ApiError> {
        let body: Items<WalletEntry> = self.read("/api/settlement/wallet/entries", SETTLEMENT).await?;
        Ok(body.items)
    }

    async fn payouts(&self) -> Result<PayoutSummary, ApiError> {
        self.read(PAYOUTS, SETTLEMENT).await
    }

    async fn payout(&self, id: &str) -> Result<Option<Payout>, ApiError> {
        match self.read(&format!("{PAYOUTS}/{}", segment(id)), SETTLEMENT).await {
            Ok(payout) => Ok(Some(payout)),
            Err(error) if error.status() == Some(StatusCode::NOT_FOUND) => Ok(None),
            Err(error) => Err(error),
        }
    }

    async fn payout_readiness(&self) -> Result<PayoutReadiness, ApiError> {
        self.read("/api/settlement/payout-readiness", SETTLEMENT).await
    }

    async fn payout_setup_progress(&self) -> Result<PayoutSetupProgress, ApiError> {
        self.read("/api/settlement/payout-setup/progress", SETTLEMENT).await
    }

    async fn refresh_payout_setup(&self) -> Result<(PayoutReadiness, Option<Receipt>), ApiError> {
        let req = self.request(Method::POST, "/api/settlement/payout-setup/refresh", SETTLEMENT).json(&serde_json::json!({}));
        self.write(req).await
    }

    async fn connect_session(&self, session: ConnectSession, contact_email: Option<&str>) -> Result<String, ApiError> {
        let email = contact_email.map(str::trim).filter(|e| !e.is_empty()).filter(|_| session == ConnectSession::Onboarding);
        let body = match email {
            Some(email) => serde_json::json!({ "contactEmail": email }),
            None => serde_json::json!({}),
        };
        let req = self.request(Method::POST, session.path(), SETTLEMENT).json(&body);
        let (secret, _): (ClientSecret, _) = self.write(req).await?;
        Ok(secret.client_secret)
    }

    async fn payout_quick_amounts(&self) -> Result<QuickAmounts, ApiError> {
        self.read(&format!("{PAYOUTS}/quick-amounts"), SETTLEMENT).await
    }

    async fn wallet_adjustment(&self, reference: &str) -> Result<Option<WalletAdjustment>, ApiError> {
        match self.read(&format!("/api/settlement/wallet/adjustments/{}", segment(reference)), SETTLEMENT).await {
            Ok(adjustment) => Ok(Some(adjustment)),
            Err(error) if error.status() == Some(StatusCode::NOT_FOUND) => Ok(None),
            Err(error) => Err(error),
        }
    }

    async fn preview_payout(&self, amount: &PayoutAmount) -> Result<PayoutPreview, ApiError> {
        let body = match amount {
            PayoutAmount::Selection(selection) => serde_json::json!({ "amountSelection": selection }),
            PayoutAmount::Typed(amount) => serde_json::json!({ "amount": amount }),
        };
        let req = self.request(Method::POST, &format!("{PAYOUTS}/preview"), SETTLEMENT).json(&body);
        let (preview, _) = self.write(req).await?;
        Ok(preview)
    }

    async fn request_payout(
        &self,
        attempt: &str,
        amount: &str,
        note: Option<&str>,
    ) -> Result<(String, Option<Receipt>), ApiError> {
        let body = serde_json::json!({ "amount": amount, "destinationReference": null, "note": note });
        let req = self.request(Method::POST, PAYOUTS, SETTLEMENT).header("idempotency-key", attempt).json(&body);
        let (requested, receipt): (RequestedPayout, _) = self.write(req).await?;
        Ok((requested.id, receipt))
    }

    async fn run_payout_reconciliation(&self) -> Result<Option<String>, ApiError> {
        let req = self
            .request(Method::POST, &format!("{PAYOUTS}/reconciliation/run"), SETTLEMENT)
            .json(&serde_json::json!({ "limit": 100 }));
        let (run, _): (ReconciliationRun, _) = self.write(req).await?;
        Ok(run.progress.message.filter(|m| !m.trim().is_empty()))
    }
}

const PAYMENTS: &str = "payments";
const ACCOUNT_PAYMENTS: &str = "/api/marketplace/account/payments";

/// A payment as its buyer reads it (`PaymentsPaymentDetail`, `GET /account/payments/{id}`), the
/// fields the payment page reads. Moments are ISO 8601 (`2026-10-28T13:05:00.123Z`).
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(default)]
pub struct AccountPayment {
    pub payment_id: String,
    pub buyer_account_id: String,
    pub order_ids: Vec<String>,
    pub amount: String,
    pub balance_credit_amount: String,
    pub processor_amount: String,
    pub marketplace_checkout_fee_amount: String,
    pub payment_method_category: Option<String>,
    pub currency_code: String,
    pub processor_name: String,
    /// None while Payments has no provider payment to name: it is still asking for one, or the
    /// provider refused to make it. The kind is None with it.
    pub processor_payment_reference: Option<String>,
    /// The provider's client secret: `cs_..` for a Checkout Session (Stripe's Checkout Elements),
    /// `pi_.._secret_..` for a Payment Intent (the Payment Element).
    pub processor_client_secret: Option<String>,
    pub processor_redirect_url: Option<String>,
    pub processor_status: String,
    pub processor_publishable_key: Option<String>,
    /// `checkout-session`, `payment-intent` or `balance-credit`.
    pub processor_payment_kind: Option<String>,
    pub saved_checkout_instrument_id: Option<String>,
    pub source_context: Option<String>,
    pub source_reference_id: Option<String>,
    /// `pending-confirmation`, `captured`, `failed`, `cancelled`, `refunded`, `partially-refunded`,
    /// `disputed` or another (in progress).
    pub status: String,
    pub failure_code: Option<String>,
    pub failure_message: Option<String>,
    pub created_at: String,
    pub updated_at: String,
    pub captured_at: Option<String>,
    pub failed_at: Option<String>,
    pub cancelled_at: Option<String>,
    pub refunded_at: Option<String>,
    pub refunded_amount: String,
    /// The dispute's last report, its end included: not when it opened.
    pub disputed_at: Option<String>,
    /// `open` (a bank's question too), `won` or `lost`.
    pub dispute_state: Option<String>,
    pub dispute_ended_at: Option<String>,
    pub provider_events: Vec<ProviderEvent>,
    /// What the provider waits for the buyer to do. Only a read that asked the provider has it.
    pub buyer_action: Option<BuyerAction>,
}

/// What the provider waits for the buyer to do before it takes a payment (`BuyerPaymentAction`).
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(default)]
pub struct BuyerAction {
    /// `confirm-bank-deposits`: the buyer typed a bank account in, and confirms it by the small
    /// deposits the provider sent to it.
    pub kind: String,
    /// `amounts` (two deposits, told by their amounts) or `descriptor-code` (one, told by the code
    /// in its description).
    pub deposit_type: String,
    pub arrives_at: Option<String>,
    /// The provider's page that takes the answer.
    pub url: String,
}

/// What the provider told Payments about a payment (`paymentsProviderEventSchema`).
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(default)]
pub struct ProviderEvent {
    pub provider_event_id: String,
    pub event_kind: String,
    pub received_at: String,
}

/// A payment's order as Payments reads it for its buyer (`PaymentsAccountOrderInput`), the fields
/// the payment page reads.
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(default)]
pub struct PaymentOrder {
    pub order_id: String,
    pub buyer_email: Option<String>,
    pub shipping_destination_snapshot: Option<PaymentDestination>,
    pub total_amount: String,
    pub marketplace_sales_fee_amount: String,
    pub seller_payout_amount: String,
    pub sales_tax_amount: Option<String>,
    pub status: String,
    /// The seller's condition photos committed when an offer was accepted, a set per line.
    pub listing_evidence: Vec<PaymentEvidence>,
}

/// A line's condition photos as the seller committed them when the offer was accepted.
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(default)]
pub struct PaymentEvidence {
    pub line_id: String,
    pub item_title: String,
    pub gallery: Vec<GalleryImage>,
}

/// Where an order ships, as the order recorded it.
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(default, rename_all = "camelCase")]
pub struct PaymentDestination {
    pub name: String,
    pub line1: String,
    pub line2: Option<String>,
    pub city: String,
    pub state: String,
    pub postal_code: String,
    pub country: String,
    pub email: Option<String>,
}

#[derive(Deserialize)]
struct PaymentOrders {
    #[serde(default)]
    orders: Vec<PaymentOrder>,
}

/// The payment page's reads.
pub trait PaymentCalls {
    /// The buyer's payment; `None` when the account has none by `id`.
    async fn account_payment(&self, id: &str) -> Result<Option<AccountPayment>, ApiError>;
    /// The buyer's payment after Payments asked the provider for its status
    /// (`?readProcessorStatus=1`), as the payment page's loader reads it.
    async fn account_payment_from_processor(&self, id: &str) -> Result<Option<AccountPayment>, ApiError>;
    /// The payment's orders (`GET /account/order-inputs?orderIds=..`).
    async fn payment_orders(&self, ids: &[String]) -> Result<Vec<PaymentOrder>, ApiError>;
    /// What Payments quotes for paying a payment's orders again (`GET /account/checkout/status`),
    /// with its wallet credit and method.
    async fn checkout_status(&self, payment: &AccountPayment) -> Result<PaymentPreview, ApiError>;
    /// What Payments quotes for paying `order_ids` (`GET /account/checkout/status`), `credit` of it
    /// from the wallet (none when `None`), by `method`.
    async fn quote(
        &self,
        order_ids: &[String],
        currency: &str,
        credit: Option<&str>,
        method: &str,
    ) -> Result<PaymentPreview, ApiError>;
    /// A payment for `order_ids` at the quote `fingerprint` (`POST /account/payments`, marketplace's
    /// Start payment), `credit` of it from the wallet.
    async fn start_payment(
        &self,
        order_ids: &[String],
        credit: Option<&str>,
        method: &str,
        fingerprint: &str,
        client: Option<corten::ClientIp>,
    ) -> Result<(AccountPayment, Option<Receipt>), ApiError>;
    /// A new payment for a failed or closed one's orders at the quote `fingerprint`
    /// (`POST /account/checkout/recover`), the provider sent back to `return_path`.
    async fn recover_payment(
        &self,
        payment: &AccountPayment,
        fingerprint: &str,
        return_path: &str,
        client: Option<corten::ClientIp>,
    ) -> Result<(AccountPayment, Option<Receipt>), ApiError>;
}

impl PaymentCalls for Caller<'_> {
    async fn account_payment(&self, id: &str) -> Result<Option<AccountPayment>, ApiError> {
        match self.read(&format!("{ACCOUNT_PAYMENTS}/{}", segment(id)), PAYMENTS).await {
            Ok(payment) => Ok(Some(payment)),
            Err(error) if error.status() == Some(StatusCode::NOT_FOUND) => Ok(None),
            Err(error) => Err(error),
        }
    }

    async fn account_payment_from_processor(&self, id: &str) -> Result<Option<AccountPayment>, ApiError> {
        match self.read(&format!("{ACCOUNT_PAYMENTS}/{}?readProcessorStatus=1", segment(id)), PAYMENTS).await {
            Ok(payment) => Ok(Some(payment)),
            Err(error) if error.status() == Some(StatusCode::NOT_FOUND) => Ok(None),
            Err(error) => Err(error),
        }
    }

    async fn payment_orders(&self, ids: &[String]) -> Result<Vec<PaymentOrder>, ApiError> {
        if ids.is_empty() {
            return Ok(Vec::new());
        }
        let ids = ids.iter().map(|id| segment(id)).collect::<Vec<_>>().join(",");
        let orders: PaymentOrders = self.read(&format!("/api/marketplace/account/order-inputs?orderIds={ids}"), PAYMENTS).await?;
        Ok(orders.orders)
    }

    async fn checkout_status(&self, payment: &AccountPayment) -> Result<PaymentPreview, ApiError> {
        let method = payment.payment_method_category.as_deref().unwrap_or("card");
        self.quote(&payment.order_ids, &payment.currency_code, Some(&payment.balance_credit_amount), method).await
    }

    async fn quote(
        &self,
        order_ids: &[String],
        currency: &str,
        credit: Option<&str>,
        method: &str,
    ) -> Result<PaymentPreview, ApiError> {
        let ids = order_ids.iter().map(|id| segment(id)).collect::<Vec<_>>().join(",");
        let credit = credit.map(|c| format!("&requestedBalanceCreditAmount={}", segment(c))).unwrap_or_default();
        let path = format!(
            "/api/marketplace/account/checkout/status?orderIds={ids}&currencyCode={}{credit}&paymentMethodCategory={}",
            segment(currency),
            segment(method)
        );
        self.read(&path, PAYMENTS).await
    }

    async fn start_payment(
        &self,
        order_ids: &[String],
        credit: Option<&str>,
        method: &str,
        fingerprint: &str,
        client: Option<corten::ClientIp>,
    ) -> Result<(AccountPayment, Option<Receipt>), ApiError> {
        let body = serde_json::json!({
            "orderIds": order_ids,
            "requestedBalanceCreditAmount": credit,
            "paymentMethodCategory": method,
            "marketplaceCheckoutFeeQuoteFingerprint": fingerprint,
        });
        self.write(from_visitor(self.request(Method::POST, ACCOUNT_PAYMENTS, PAYMENTS).json(&body), client)).await
    }

    async fn recover_payment(
        &self,
        payment: &AccountPayment,
        fingerprint: &str,
        return_path: &str,
        client: Option<corten::ClientIp>,
    ) -> Result<(AccountPayment, Option<Receipt>), ApiError> {
        let body = serde_json::json!({
            "orderIds": payment.order_ids,
            "currencyCode": payment.currency_code,
            "requestedBalanceCreditAmount": payment.balance_credit_amount,
            "paymentMethodCategory": payment.payment_method_category.as_deref().unwrap_or("card"),
            "marketplaceCheckoutFeeQuoteFingerprint": fingerprint,
            "returnUrlPath": return_path,
        });
        let req = self.request(Method::POST, "/api/marketplace/account/checkout/recover", PAYMENTS).json(&body);
        self.write(from_visitor(req, client)).await
    }
}

const PAYMENT_METHODS: &str = "/api/marketplace/account/payment-methods";

/// A saved payment method as its account manages it (`savedCheckoutInstrumentSnapshot` with the
/// management fields, `GET /account/payment-methods`), the fields the page reads.
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(default)]
pub struct PaymentMethod {
    pub instrument_id: String,
    pub account_id: String,
    /// `card`, `bank-account` or `platform-credit`.
    pub payment_method_category: String,
    pub display_label: String,
    /// `ready`, `setup-required` or `removed`.
    pub readiness: String,
    pub is_default: bool,
    pub created_at: String,
}

/// A setup session for a new payment method (`savedCheckoutSetupSessionSnapshot`): Stripe's
/// SetupIntent secret and the publishable key its fields mount with, or a page of the provider's.
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(default)]
pub struct SetupSession {
    pub setup_reference_id: String,
    pub processor_client_secret: Option<String>,
    pub processor_redirect_url: Option<String>,
    pub processor_publishable_key: Option<String>,
}

#[derive(Deserialize)]
struct SetupReconciled {
    #[serde(default)]
    instrument: Option<PaymentMethod>,
}

/// A change to a saved payment method (`POST /account/payment-methods/{id}/default` or `/remove`).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum MethodChange {
    Default,
    Remove,
}

/// The payment methods page's calls. Each write is a Saved Checkout Instrument Attempt: the body
/// names the account the page was drawn for (`account_changed` when it is not the caller's) and
/// the attempt, which Payments applies once.
pub trait PaymentMethodCalls {
    /// The account's payment methods, removed ones too.
    async fn payment_methods(&self) -> Result<Vec<PaymentMethod>, ApiError>;
    /// What came of a setup: the payment method it saved, or `None` while the provider has not said.
    async fn reconcile_setup(&self, setup: &str) -> Result<Option<PaymentMethod>, ApiError>;
    /// Ask the provider again about every payment method (Refresh).
    async fn reconcile_payment_methods(&self) -> Result<(), ApiError>;
    /// Start adding a payment method, coming back to `return_path`.
    async fn start_setup(&self, account: &str, attempt: &str, return_path: &str) -> Result<SetupSession, ApiError>;
    /// Make a payment method the default, or remove it; the receipt the next read waits for.
    async fn change_payment_method(
        &self,
        change: MethodChange,
        instrument: &str,
        account: &str,
        attempt: &str,
    ) -> Result<Option<Receipt>, ApiError>;
}

impl PaymentMethodCalls for Caller<'_> {
    async fn payment_methods(&self) -> Result<Vec<PaymentMethod>, ApiError> {
        let body: Items<PaymentMethod> = self.read(PAYMENT_METHODS, PAYMENTS).await?;
        Ok(body.items)
    }

    async fn reconcile_setup(&self, setup: &str) -> Result<Option<PaymentMethod>, ApiError> {
        let path = format!("{PAYMENT_METHODS}/setup-sessions/{}/reconcile", segment(setup));
        let req = self.request(Method::POST, &path, PAYMENTS).json(&serde_json::json!({}));
        let (body, _): (SetupReconciled, _) = self.write(req).await?;
        Ok(body.instrument)
    }

    async fn reconcile_payment_methods(&self) -> Result<(), ApiError> {
        let req = self.request(Method::POST, &format!("{PAYMENT_METHODS}/reconcile"), PAYMENTS).json(&serde_json::json!({}));
        let _: (serde_json::Value, _) = self.write(req).await?;
        Ok(())
    }

    async fn start_setup(&self, account: &str, attempt: &str, return_path: &str) -> Result<SetupSession, ApiError> {
        let body = serde_json::json!({ "accountId": account, "attemptId": attempt, "returnUrlPath": return_path });
        let req = self.request(Method::POST, &format!("{PAYMENT_METHODS}/setup-sessions"), PAYMENTS).json(&body);
        let (setup, _) = self.write(req).await?;
        Ok(setup)
    }

    async fn change_payment_method(
        &self,
        change: MethodChange,
        instrument: &str,
        account: &str,
        attempt: &str,
    ) -> Result<Option<Receipt>, ApiError> {
        let verb = match change {
            MethodChange::Default => "default",
            MethodChange::Remove => "remove",
        };
        let path = format!("{PAYMENT_METHODS}/{}/{verb}", segment(instrument));
        let body = serde_json::json!({ "accountId": account, "attemptId": attempt });
        let (_, receipt): (serde_json::Value, _) = self.write(self.request(Method::POST, &path, PAYMENTS).json(&body)).await?;
        Ok(receipt)
    }
}

const SUPPORT: &str = "platform-operations";
const SUPPORT_REQUESTS: &str = "/api/marketplace/support-requests";

/// A Support Request as its participant reads it (`SupportRequestDetailResponse`: Platform
/// Operations' detail row and its flow, already scoped to the viewer's role), the fields the page
/// reads. Moments are as the read model writes them (`2026-10-28 13:05:00.123+00`).
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(default)]
pub struct SupportRequest {
    pub support_request_id: String,
    pub display_reference: String,
    pub order_id: String,
    pub buyer_account_id: String,
    pub seller_account_id: String,
    pub status: String,
    pub opened_by_account_id: String,
    pub opened_by_role: String,
    pub opened_at: String,
    pub seller_response_due_at: Option<String>,
    /// The seller can't ship while the payment is disputed, so their time to answer stands still and
    /// has no end for now.
    pub seller_response_paused: bool,
    pub support_review_due_at: Option<String>,
    pub seller_condition_attestation_due_at: Option<String>,
    pub checklist: Vec<SupportChecklistItem>,
    pub pending_offer: Option<SupportOffer>,
    pub resolution: Option<SupportResolution>,
    pub closed_at: Option<String>,
    pub escalated_at: Option<String>,
    pub escalation_reason: Option<String>,
    /// Whether a remedy runs: the page reads only that there is one.
    pub remedy: Option<serde_json::Value>,
    /// The return's shipment while the buyer sends the item back.
    pub return_shipping: Option<ReturnShipping>,
    /// What the refund of a return waits for: `awaiting-return-delivery`, `awaiting-return-inspection`,
    /// `return-condition-disputed`, `return-refund-released`, `return-refund-declined` or none.
    pub return_refund_gate_status: Option<String>,
    /// When the seller's time to check a returned item ends and its refund goes out.
    pub return_refund_release_due_at: Option<String>,
    #[serde(rename = "returnEnding")]
    pub return_ending: Option<ReturnEnding>,
    #[serde(rename = "customerRemedyStatus")]
    pub customer_remedy_status: Option<CustomerRemedyStatus>,
    /// `RemedyCasePresentation`: `decision-pending`, `remedy-in-progress`, ...
    pub case_presentation: String,
    pub evidence: Vec<SupportEvidence>,
    pub responses: Vec<SupportResponse>,
    pub offers: Vec<SupportOffer>,
    pub flow: SupportFlow,
    /// Who acts next, the deadline in effect and what the viewer may do, as the API decides them.
    #[serde(rename = "participantPolicy")]
    pub participant_policy: SupportParticipantPolicy,
}

/// `SupportParticipantPolicy`: who acts next (`buyer`, `seller`, `support`, or nobody once the
/// case is over), the deadline that party works against, and the viewer's actions, empty unless
/// the viewer acts next.
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(default, rename_all = "camelCase")]
pub struct SupportParticipantPolicy {
    pub next_actor: Option<String>,
    pub deadline_at: Option<String>,
    pub actions: Vec<SupportParticipantAction>,
}

/// One action the policy allows: `submit-evidence` (with its checklist item), `accept-offer`,
/// `decline-offer`, `record-response`, `escalate` or `cancel`.
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(default, rename_all = "camelCase")]
pub struct SupportParticipantAction {
    pub kind: String,
    pub checklist_item_key: Option<String>,
}

/// The request's flow, as the API projects it for the viewer (`SupportFlowDetail`).
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", default)]
pub struct SupportFlow {
    pub flow_type: String,
    pub title: String,
    pub automation_summary: String,
    /// The responses the viewer may record: none for a buyer, nor for a seller once escalated.
    pub allowed_responses: Vec<String>,
}

/// A checklist item (`SupportChecklistItem`).
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", default)]
pub struct SupportChecklistItem {
    pub key: String,
    pub label: String,
    /// `buyer`, `seller` or `support`.
    pub owner_role: String,
    pub evidence_types: Vec<String>,
    pub required: bool,
    pub satisfied_at: Option<String>,
}

/// A piece of evidence (`SupportEvidence`), the fields the timeline shows.
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", default)]
pub struct SupportEvidence {
    pub evidence_id: String,
    pub summary: String,
    pub submitted_at: String,
}

/// A response (`SupportResponse`); one that made an offer is shown as its offer.
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", default)]
pub struct SupportResponse {
    pub response_id: String,
    pub summary: String,
    pub submitted_at: String,
    pub offer_id: Option<String>,
}

/// An offer (`SupportOffer`).
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", default)]
pub struct SupportOffer {
    pub offer_id: String,
    pub pending_with_role: String,
    pub resolution_type: String,
    pub refund_amount: Option<String>,
    pub summary: String,
    pub offered_at: String,
    /// `pending`, `accepted` or `declined`.
    pub status: String,
    pub decided_at: Option<String>,
    pub decision_summary: Option<String>,
}

/// How the request was resolved (`SupportResolution`), the fields shown.
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", default)]
pub struct SupportResolution {
    pub resolution_type: String,
    pub summary: String,
    pub refund_amount: Option<String>,
    pub resolved_at: String,
}

/// A participant write as Platform Operations takes it (`participantActions`): what it is, the
/// request it is on, its body as sent and its canonical request, whose hash the API checks.
#[derive(Clone, Debug)]
pub struct ParticipantWrite {
    /// `submit-evidence`, `record-response`, `accept-offer`, `decline-offer`, `escalate`, `cancel`.
    pub action_kind: &'static str,
    pub path: String,
    pub body: serde_json::Value,
    /// `canonicalParticipantRequest`'s text.
    pub canonical: String,
}

/// What `GET .../participant-attempts/{attempt}` says of an attempt (`ParticipantLookup`).
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ParticipantLookup {
    /// `committed`, `confirming`, `not-recorded` or `unknown`.
    pub outcome: String,
    #[serde(default)]
    pub action_kind: Option<String>,
    #[serde(default)]
    pub result: Option<ParticipantResult>,
}

/// The applied attempt's result (`ParticipantResult`), the field the page compares.
#[derive(Clone, Debug, Deserialize)]
pub struct ParticipantResult {
    pub id: String,
}

/// A Support Request participant page's calls (Platform Operations', as marketplace's
/// `account-support-detail` route makes them).
pub trait SupportCalls {
    async fn support_request(&self, id: &str) -> Result<SupportRequest, ApiError>;
    /// Sends `write` as `attempt` (`Idempotency-Key`) with its request hash
    /// (`X-Support-Request-Hash`): the receipt the next read waits for.
    async fn participant_write(&self, write: &ParticipantWrite, attempt: &str, hash: &str) -> Result<Option<Receipt>, ApiError>;
    /// What the API recorded for `attempt` on request `id`, and the receipt of its write.
    async fn participant_attempt(
        &self,
        id: &str,
        action_kind: &str,
        attempt: &str,
        hash: &str,
    ) -> Result<(ParticipantLookup, Option<Receipt>), ApiError>;
}

impl SupportCalls for Caller<'_> {
    async fn support_request(&self, id: &str) -> Result<SupportRequest, ApiError> {
        self.read(&format!("{SUPPORT_REQUESTS}/{}", segment(id)), SUPPORT).await
    }

    async fn participant_write(&self, write: &ParticipantWrite, attempt: &str, hash: &str) -> Result<Option<Receipt>, ApiError> {
        let req = self
            .request(Method::POST, &format!("{SUPPORT_REQUESTS}{}", write.path), SUPPORT)
            .header("idempotency-key", attempt)
            .header("x-support-request-hash", hash)
            .json(&write.body);
        let (_, receipt): (serde_json::Value, _) = self.write(req).await?;
        Ok(receipt)
    }

    async fn participant_attempt(
        &self,
        id: &str,
        action_kind: &str,
        attempt: &str,
        hash: &str,
    ) -> Result<(ParticipantLookup, Option<Receipt>), ApiError> {
        let path = format!(
            "{SUPPORT_REQUESTS}/{}/participant-attempts/{}?requestHash={hash}&actionKind={}",
            segment(id),
            segment(attempt),
            segment(action_kind),
        );
        let (lookup, headers) = self.read_with_headers(&path, SUPPORT).await?;
        Ok((lookup, Receipt::from_response(&headers)))
    }
}

/// A flow a case can be opened in (`SupportFlowSummary`, Platform Operations' flow catalog), the
/// fields the list page reads.
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", default)]
pub struct SupportFlowSummary {
    pub flow_type: String,
    pub title: String,
    /// Who may open it: `buyer`, `seller`.
    pub opened_by: Vec<String>,
    pub post_delivery_open_window_days: Option<u32>,
    /// `None` when support owns the response.
    pub seller_response_hours: Option<u32>,
    pub checklist: Vec<SupportChecklistItem>,
    pub default_resolution: String,
    pub automation_summary: String,
}

/// An order a case can be opened for (`SupportOrderLookup`): the viewer's part in it, its lines,
/// and the case already open for it.
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", default)]
pub struct SupportOrderLookup {
    pub order_id: String,
    /// `buyer` or `seller`.
    pub opened_by_role: String,
    pub status: String,
    pub total_amount: String,
    pub lines: Vec<SupportOrderLine>,
    pub existing_open_request: Option<ExistingCase>,
}

/// An order's line, as the intake lists it.
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", default)]
pub struct SupportOrderLine {
    pub line_id: String,
    pub item_title: String,
    pub product_summary: Option<String>,
    pub quantity: u32,
    pub amount: String,
    pub currency_code: String,
}

/// The case already open for an order.
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ExistingCase {
    pub support_request_id: String,
    pub display_reference: String,
    pub flow_type: String,
    pub status: String,
}

/// A case in the buyer's or the seller's list (`CustomerSupportRequestListRow`), the fields the list
/// draws: its next deadline and its remedy's status for the list's side are the API's.
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(default)]
pub struct SupportCaseRow {
    #[serde(rename = "nextDeadline")]
    pub next_deadline: Option<String>,
    #[serde(rename = "customerRemedyStatus")]
    pub customer_remedy_status: Option<CustomerRemedyStatus>,
    pub support_request_id: String,
    pub display_reference: String,
    pub order_id: String,
    pub flow_type: String,
    pub status: String,
    pub priority: String,
    pub seller_response_due_at: Option<String>,
    pub support_review_due_at: Option<String>,
    pub seller_condition_attestation_due_at: Option<String>,
    pub checklist: Vec<SupportChecklistItem>,
    pub return_shipping: Option<ReturnShipping>,
    #[serde(rename = "returnEnding")]
    pub return_ending: Option<ReturnEnding>,
}

/// Where a case's remedy stands for the list's side (`CustomerRemedyState`).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Deserialize, Serialize)]
pub enum RemedyState {
    #[serde(rename = "proposed-under-review")]
    Proposed,
    #[serde(rename = "awaiting-coverage-approval")]
    AwaitingCoverage,
    #[serde(rename = "return-label-ready")]
    LabelReady,
    #[serde(rename = "in-transit")]
    InTransit,
    #[serde(rename = "awaiting-intake")]
    AwaitingIntake,
    #[serde(rename = "refund-submitted")]
    RefundSubmitted,
    #[serde(rename = "refund-confirmed")]
    RefundConfirmed,
    #[serde(rename = "settlement-reconciliation-pending")]
    ReconciliationPending,
    #[serde(rename = "completed")]
    Completed,
    #[serde(rename = "expired-deadline")]
    Expired,
    #[serde(rename = "carrier-exception")]
    CarrierException,
    #[serde(rename = "refund-failure")]
    RefundFailure,
    #[serde(rename = "manual-review")]
    ManualReview,
    #[serde(rename = "return-ended")]
    ReturnEnded,
    #[default]
    #[serde(rename = "resolution-in-progress", other)]
    InProgress,
}

/// A case's remedy as its buyer or seller sees it (`CustomerRemedyStatusProjection`).
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", default)]
pub struct CustomerRemedyStatus {
    pub state: RemedyState,
    pub terminal: bool,
    /// `underReview`, `fullRefund`, `partialRefund`, `sellerFunded`, `completedCovered` or `covered`.
    pub outcome: String,
    /// `full`, `partial` or none.
    pub coverage: Option<String>,
    pub no_fault_finding: bool,
    /// `return-to-platform`, `return-to-seller` or none.
    pub return_directive: Option<String>,
    /// `carrier-accepted`, `delivered`, `facility-intake`, `operator-release` or immediate.
    pub refund_trigger: Option<String>,
    /// `ship`, `waitForLabel`, `followSupport`, `refundFailure`, `none` or none.
    pub next_action: Option<String>,
    pub amount: String,
    pub currency_code: String,
    pub seller_amount: String,
    pub platform_amount: String,
    pub allocation_currency_code: String,
}

/// A case's return shipment (`return_shipping`).
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(default)]
pub struct ReturnShipping {
    /// `requested`, `ready-to-ship`, `carrier-accepted`, `in-transit`, `delivered`, `cancelled` or `expired`.
    pub status: String,
    /// `pending`, `ready`, `failed` or `voided`.
    pub label_status: String,
    /// `buyer` or `seller`.
    pub cost_payer: String,
    pub tracking_identifier: Option<String>,
    pub label_document_url: Option<String>,
    pub postage_amount_cents: Option<i64>,
    pub postage_currency: Option<String>,
    pub ship_by_deadline_at: Option<String>,
}

/// How far a return is that is still going.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ReturnStage {
    MakingLabel,
    ToSend,
    OnItsWay,
    Back,
}

impl ReturnShipping {
    /// How far the return is, or `None` once it was called off, ran out of time or has no label to come.
    pub fn stage(&self) -> Option<ReturnStage> {
        match (self.status.as_str(), self.label_status.as_str()) {
            ("delivered", _) => Some(ReturnStage::Back),
            ("carrier-accepted" | "in-transit", _) => Some(ReturnStage::OnItsWay),
            ("cancelled" | "expired", _) => None,
            (_, "ready") => Some(ReturnStage::ToSend),
            (_, "pending") => Some(ReturnStage::MakingLabel),
            _ => None,
        }
    }
}

/// What the refund of a returned item waits for once the item is back.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum ReturnCheck {
    /// The time its seller has to check it.
    Open,
    /// Support: the seller said that something is wrong with it.
    Disputed,
    /// Nothing: support decided against a refund, so the item goes back to the buyer.
    Refused,
}

impl ReturnCheck {
    fn of(gate: &str) -> Option<ReturnCheck> {
        match gate {
            "awaiting-return-inspection" => Some(ReturnCheck::Open),
            "return-condition-disputed" => Some(ReturnCheck::Disputed),
            "return-refund-declined" => Some(ReturnCheck::Refused),
            _ => None,
        }
    }
}

impl SupportRequest {
    /// Where the seller's look at the returned item stands. The case itself is usually closed by then.
    pub fn return_check(&self) -> Option<ReturnCheck> {
        self.return_refund_gate_status.as_deref().and_then(ReturnCheck::of)
    }

    /// Whether a remedy decides the refund: one that runs, or a proposed one that support can still approve.
    /// The refund is then never sent for the return alone.
    pub fn remedy_decides(&self) -> bool {
        let proposed = |s: &CustomerRemedyStatus| matches!(s.state, RemedyState::Proposed | RemedyState::AwaitingCoverage);
        self.remedy.as_ref().is_some_and(|r| !r.is_null()) || self.customer_remedy_status.as_ref().is_some_and(proposed)
    }

    /// Whether a proposed remedy ran out of time. Nobody can say then when the refund goes out: it waits for
    /// support, unless support had already sent the proposal back.
    pub fn remedy_ran_out(&self) -> bool {
        !self.remedy_decides() && self.customer_remedy_status.as_ref().is_some_and(|s| s.state == RemedyState::Expired)
    }

    /// The return this case's refund waits for, with how far it is. None once the return ended or its refund
    /// was let go. An item being checked is back, whatever its carrier last said.
    pub fn open_return(&self) -> Option<(&ReturnShipping, ReturnStage)> {
        let over = self.return_ending.is_some()
            || self.return_refund_gate_status.as_deref() == Some("return-refund-released")
            || self.customer_remedy_status.as_ref().is_some_and(|status| status.terminal);
        let shipping = self.return_shipping.as_ref().filter(|_| !over)?;
        let stage = if self.return_check().is_some() { ReturnStage::Back } else { shipping.stage()? };
        Some((shipping, stage))
    }
}

/// A return the refund waited for that ended without the item (`SupportReturnEnding`).
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ReturnEnding {
    /// `label-failed`, `no-label`, `not-shipped` or `cancelled`.
    pub reason: String,
    pub ship_by_deadline_at: String,
    /// What the buyer can still do; none for the seller.
    pub next_step: Option<ReturnNextStep>,
}

/// The one thing left for the buyer of an ended return (`SupportReturnEndingNextStep`).
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(tag = "kind", rename_all = "kebab-case", rename_all_fields = "camelCase")]
pub enum ReturnNextStep {
    WaitForSupport,
    NewerRequest { support_request_id: String, display_reference: String },
    ReportAgain { flow_type: String, report_by: Option<String> },
    AskSupport { flow_type: String },
}

/// Which of the account's cases a list reads.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CaseSide {
    /// The cases on its purchases (it is the buyer).
    Purchases,
    /// The cases on its sales.
    Sales,
}

#[derive(Deserialize)]
struct CaseItems<T> {
    #[serde(default = "Vec::new")]
    items: Vec<T>,
}

#[derive(Deserialize)]
struct Opened {
    id: String,
}

#[derive(Deserialize)]
struct UploadedPhotos {
    #[serde(default)]
    attachments: Vec<UploadedPhoto>,
}

#[derive(Deserialize)]
struct UploadedPhoto {
    reference: String,
}

/// The support list page's calls (Platform Operations', as marketplace's `account-support` route
/// makes them).
pub trait SupportListCalls {
    async fn support_flows(&self) -> Result<Vec<SupportFlowSummary>, ApiError>;
    async fn support_cases(&self, side: CaseSide) -> Result<Vec<SupportCaseRow>, ApiError>;
    async fn support_order(&self, order_id: &str) -> Result<SupportOrderLookup, ApiError>;
    /// Opens a case (`open-support-request`) as `attempt` with its request hash: the case's id
    /// and the receipt the next read waits for.
    async fn open_case(&self, body: &serde_json::Value, attempt: &str, hash: &str)
    -> Result<(String, Option<Receipt>), ApiError>;
    /// What the API recorded for an open's `attempt`, which names no case.
    async fn open_attempt(&self, attempt: &str, hash: &str) -> Result<(ParticipantLookup, Option<Receipt>), ApiError>;
    /// Stages an open's photos as one batch under its participant attempt, before the case exists
    /// (`stageParticipantIntakeAttachments`, `x-support-attachment-operation-id`): their references,
    /// which the open then names as `intakePhotoReferences`.
    async fn stage_intake_photos(
        &self,
        attempt: &str,
        operation: &str,
        order: &str,
        flow: &str,
        lines: &[String],
        photos: &[Photo],
    ) -> Result<Vec<String>, ApiError>;
}

impl SupportListCalls for Caller<'_> {
    async fn support_flows(&self) -> Result<Vec<SupportFlowSummary>, ApiError> {
        let body: CaseItems<SupportFlowSummary> = self.read(&format!("{SUPPORT_REQUESTS}/flows"), SUPPORT).await?;
        Ok(body.items)
    }

    async fn support_cases(&self, side: CaseSide) -> Result<Vec<SupportCaseRow>, ApiError> {
        let side = match side {
            CaseSide::Purchases => "purchases",
            CaseSide::Sales => "sales",
        };
        let body: CaseItems<SupportCaseRow> = self.read(&format!("{SUPPORT_REQUESTS}/{side}"), SUPPORT).await?;
        Ok(body.items)
    }

    async fn support_order(&self, order_id: &str) -> Result<SupportOrderLookup, ApiError> {
        self.read(&format!("{SUPPORT_REQUESTS}/orders/{}", segment(order_id)), SUPPORT).await
    }

    async fn open_case(
        &self,
        body: &serde_json::Value,
        attempt: &str,
        hash: &str,
    ) -> Result<(String, Option<Receipt>), ApiError> {
        let req = self
            .request(Method::POST, SUPPORT_REQUESTS, SUPPORT)
            .header("idempotency-key", attempt)
            .header("x-support-request-hash", hash)
            .json(body);
        let (opened, receipt): (Opened, _) = self.write(req).await?;
        Ok((opened.id, receipt))
    }

    async fn open_attempt(&self, attempt: &str, hash: &str) -> Result<(ParticipantLookup, Option<Receipt>), ApiError> {
        let path = format!("{SUPPORT_REQUESTS}/participant-attempts/{}?requestHash={hash}", segment(attempt));
        let (lookup, headers) = self.read_with_headers(&path, SUPPORT).await?;
        Ok((lookup, Receipt::from_response(&headers)))
    }

    async fn stage_intake_photos(
        &self,
        attempt: &str,
        operation: &str,
        order: &str,
        flow: &str,
        lines: &[String],
        photos: &[Photo],
    ) -> Result<Vec<String>, ApiError> {
        let mut form = reqwest::multipart::Form::new()
            .text("attemptId", attempt.to_owned())
            .text("orderId", order.to_owned())
            .text("flowType", flow.to_owned());
        for line in lines {
            form = form.text("affectedLineIds", line.clone());
        }
        for photo in photos {
            form = form.part("attachments", photo_part(photo)?);
        }
        let path = format!("{SUPPORT_REQUESTS}/participant-attempts/{}/attachments", segment(attempt));
        let req = self
            .request(Method::POST, &path, SUPPORT)
            .header("x-support-attachment-operation-id", operation)
            .timeout(UPLOAD_TIMEOUT)
            .multipart(form);
        let (uploaded, _): (UploadedPhotos, _) = self.write(req).await?;
        Ok(uploaded.attachments.into_iter().map(|a| a.reference).collect())
    }
}

/// The account's import batches (`/api/inventory/import-batches`, Inventory's import-batches API).
const IMPORTS: &str = "/api/inventory/import-batches";

/// A page of import batches (`ListResponse<InventoryImportBatch>`).
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(default)]
pub struct ImportBatchList {
    pub items: Vec<ImportBatch>,
}

/// An import batch (`InventoryImportBatch`), the fields the page shows.
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(default)]
pub struct ImportBatch {
    pub batch_id: String,
    /// `uploaded`, `validating`, `ready-to-commit`, `committing`, `partial`, `committed`,
    /// `failed-safe` or `expired`.
    pub status: String,
    pub source_key: String,
    pub adapter_version: u64,
    pub quantity_mode: String,
    pub default_storage_location_id: Option<String>,
    pub total_count: u64,
    pub accepted_count: u64,
    pub rejected_count: u64,
    pub committed_count: u64,
    pub updated_at: String,
    /// Set when the paired connector read the batch in from the seller's live TCGplayer listings:
    /// a check that is never applied. Absent for every batch a person started.
    pub connector_shadow: Option<ConnectorShadow>,
}

/// What Inventory says of a connector's batch (`InventoryImportConnectorShadow`): when the
/// listings were captured and whether a newer capture replaced it.
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(default)]
pub struct ConnectorShadow {
    pub captured_at: String,
    pub superseded: bool,
}

/// A batch with a page of its rows (`InventoryImportBatchDetail`). Inventory says whether Commit
/// can run and how many rows it would commit.
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
pub struct ImportBatchDetail {
    #[serde(flatten)]
    pub batch: ImportBatch,
    #[serde(default)]
    pub can_commit: bool,
    #[serde(default)]
    pub commit_ready_count: u64,
    /// Rows across the whole batch that wait on the TCGplayer listings review.
    #[serde(default)]
    pub held_count: u64,
    /// Rows ready to import that add stock and have no price Inventory could read, so they start no draft.
    #[serde(default)]
    pub unpriced_count: u64,
    #[serde(default)]
    pub rows: Vec<ImportRow>,
}

/// What resolving a row answers (`InventoryImportBatchResolution`): the batch, of which the page
/// needs only the next row that still needs the seller.
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(default)]
pub struct ImportResolution {
    pub next_needs_seller_row_id: Option<String>,
}

/// A row of a batch (`InventoryImportBatchRow`), the fields the page shows.
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(default)]
pub struct ImportRow {
    pub row_id: String,
    pub row_number: u64,
    /// `accepted`, `rejected` or `committed`.
    pub status: String,
    pub external_reference: Option<ExternalReference>,
    pub row_fingerprint: String,
    /// The row's version as Inventory last wrote it (opaque): with `row_fingerprint`, the facts a
    /// fix is sent against, so a row changed since it was read refuses the fix.
    pub row_version: String,
    pub quantity_mode: String,
    pub quantity_delta: Option<i64>,
    pub set_quantity: Option<i64>,
    pub total_quantity: Option<i64>,
    pub resolution_status: String,
    pub catalog_item_id: Option<String>,
    pub product_id: Option<String>,
    /// The options the row named, as the API takes them.
    pub selected_options: Vec<Selected>,
    /// The matched item's name. None until the row is matched and Inventory has the item.
    pub item_title: Option<String>,
    /// Its language: an English and a Japanese printing can share a title.
    pub item_language_code: Option<String>,
    pub item_subtitle: Option<String>,
    /// Its printing, such as Reverse Foil: two printings of a card share a title.
    pub card_variant: Option<String>,
    /// The chosen options in words, such as a condition or a grade.
    pub product_summary: Option<String>,
    pub seller_sku: Option<String>,
    pub storage_location_id: Option<String>,
    pub listing_price_amount: Option<String>,
    pub listing_price_currency_code: Option<String>,
    pub listing_quantity_cap: Option<i64>,
    pub row_note: Option<String>,
    pub validation_errors: Vec<String>,
    pub committed_inventory_item_id: Option<String>,
    pub committed_listing_id: Option<String>,
    pub committed_at: Option<String>,
    /// Inventory's answer to whether the row still needs the seller.
    pub needs_seller: bool,
    /// Why Inventory holds the row, when it does: `tcgplayer_listing_review` while it waits on
    /// the seller's TCGplayer listings review.
    pub held_reason: Option<String>,
}

impl ImportRow {
    /// Whether the row waits on the seller's TCGplayer listings review.
    pub fn held_for_review(&self) -> bool {
        self.held_reason.as_deref() == Some("tcgplayer_listing_review")
    }
}

/// Where a row came from in another system (`InventoryImportExternalReference`).
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(default, rename_all = "camelCase")]
pub struct ExternalReference {
    pub provider_key: String,
    pub external_key: String,
    pub display_name: Option<String>,
}

/// An import job (`InventoryImportBatchJobStatus`, a durable job's public snapshot).
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(default, rename_all = "camelCase")]
pub struct ImportJob {
    pub job_id: String,
    /// `queued`, `running`, `completed` or `failed`.
    pub status: String,
    pub progress: ImportProgress,
    pub result: Option<ImportJobResult>,
    pub error_message: Option<String>,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(default)]
pub struct ImportProgress {
    pub message: Option<String>,
}

/// What a finished job made: its batch and the receipt of its write.
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(default, rename_all = "camelCase")]
pub struct ImportJobResult {
    pub batch: Option<JobBatch>,
    #[serde(skip_serializing)]
    pub command_receipt: Option<CommandReceipt>,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(default)]
pub struct JobBatch {
    pub batch_id: String,
}

/// A write's receipt in its body (`CommandReceiptMetadata`).
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommandReceipt {
    pub commit_position: Option<String>,
    pub commit_positions: Box<serde_json::value::RawValue>,
}

impl ImportJob {
    /// The receipt of the job's write, for the read after it.
    pub fn receipt(&self) -> Option<Receipt> {
        let receipt = self.result.as_ref()?.command_receipt.as_ref()?;
        Receipt::of_metadata(receipt.commit_position.as_deref(), &receipt.commit_positions)
    }
}

/// A new import, as marketplace's action sends it: the CSV's text (the file's, else the pasted
/// rows), its source, how quantities apply and the default storage location.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NewImport {
    pub csv_text: String,
    pub source_key: String,
    pub quantity_mode: String,
    pub default_storage_location_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source_filename: Option<String>,
}

/// A row's fix (`resolveRow`'s body, exactly these five members): the catalog item, its options,
/// where the stock is, and the row's version and fingerprint as the drawer read them.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RowFix {
    pub catalog_item_id: String,
    pub selected_options: Vec<Selected>,
    pub storage_location_id: String,
    pub expected_row_version: String,
    pub expected_row_fingerprint: String,
}

/// The import screen's calls.
pub trait Imports {
    /// The 25 latest batches (`limit=25&offset=0`, as marketplace's loader reads them).
    async fn import_batches(&self) -> Result<ImportBatchList, ApiError>;
    /// A batch with 100 of its rows from `offset`.
    async fn import_batch(&self, id: &str, offset: u64) -> Result<ImportBatchDetail, ApiError>;
    /// A job, or `None` when it is not the caller's to read (the API's 404).
    async fn import_job(&self, id: &str) -> Result<Option<ImportJob>, ApiError>;
    /// Start a batch's validation, as `attempt` (`Inventory-Mutation-Attempt`): a repeat is the same job.
    async fn create_import(&self, attempt: &str, body: &NewImport) -> Result<ImportJob, ApiError>;
    /// Start committing a batch's accepted rows, as `attempt` (`Inventory-Mutation-Attempt`, which
    /// the API requires).
    async fn commit_import(&self, id: &str, attempt: &str) -> Result<ImportJob, ApiError>;
    /// Resolve a rejected row to a catalog item, its options and a storage location, as `attempt`
    /// (`Inventory-Mutation-Attempt`, which the API requires): the batch as it now is, or the API's
    /// refusal (400, or 409 when the row changed since it was read).
    async fn resolve_import_row(
        &self,
        batch: &str,
        row: &str,
        attempt: &str,
        body: &RowFix,
    ) -> Result<ImportResolution, ApiError>;
    /// Every storage location a row or a batch may name: all that are not archived.
    async fn import_locations(&self) -> Result<LocationList, ApiError>;
    /// The native template or the account's inventory as CSV (`templates/native-csv`,
    /// `exports/native-csv`): the API's answer as it came, to pass on.
    async fn import_csv(&self, which: &str) -> Result<reqwest::Response, ApiError>;
}

impl Imports for Caller<'_> {
    async fn import_batches(&self) -> Result<ImportBatchList, ApiError> {
        self.read(&format!("{IMPORTS}?limit=25&offset=0"), INVENTORY).await
    }

    async fn import_batch(&self, id: &str, offset: u64) -> Result<ImportBatchDetail, ApiError> {
        self.read(&format!("{IMPORTS}/{}?limit=100&offset={offset}", segment(id)), INVENTORY).await
    }

    async fn import_job(&self, id: &str) -> Result<Option<ImportJob>, ApiError> {
        match self.read(&format!("{IMPORTS}/jobs/{}", segment(id)), INVENTORY).await {
            Ok(job) => Ok(Some(job)),
            Err(error) if error.status() == Some(StatusCode::NOT_FOUND) => Ok(None),
            Err(error) => Err(error),
        }
    }

    async fn create_import(&self, attempt: &str, body: &NewImport) -> Result<ImportJob, ApiError> {
        let req = self.request(Method::POST, IMPORTS, INVENTORY).header(ATTEMPT_HEADER, attempt).json(body);
        Ok(self.write(req).await?.0)
    }

    async fn commit_import(&self, id: &str, attempt: &str) -> Result<ImportJob, ApiError> {
        let path = format!("{IMPORTS}/{}/commit", segment(id));
        let req = self.request(Method::POST, &path, INVENTORY).header(ATTEMPT_HEADER, attempt).json(&serde_json::json!({}));
        Ok(self.write(req).await?.0)
    }

    async fn resolve_import_row(
        &self,
        batch: &str,
        row: &str,
        attempt: &str,
        body: &RowFix,
    ) -> Result<ImportResolution, ApiError> {
        let path = format!("{IMPORTS}/{}/rows/{}/resolve", segment(batch), segment(row));
        let req = self.request(Method::POST, &path, INVENTORY).header(ATTEMPT_HEADER, attempt).json(body);
        Ok(self.write(req).await?.0)
    }

    async fn import_locations(&self) -> Result<LocationList, ApiError> {
        self.read(LOCATIONS, INVENTORY).await
    }

    async fn import_csv(&self, which: &str) -> Result<reqwest::Response, ApiError> {
        let res = self.request(Method::GET, &format!("{IMPORTS}/{which}/native-csv"), INVENTORY).send().await?;
        if res.status().is_success() {
            return Ok(res);
        }
        let status = StatusCode::from_u16(res.status().as_u16()).unwrap_or(StatusCode::BAD_GATEWAY);
        Err(ApiError::Status { status, code: None, message: String::new() })
    }
}

/// The seller's TCGplayer listing review (Inventory's channel SKU links, `channel-sku-links` routes).
const CHANNEL_SKUS: &str = "/api/inventory/channel-skus";

/// The listing as TCGplayer's export described it: what the seller recognizes.
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ChannelSkuListing {
    pub product_line: String,
    pub set_name: String,
    pub product_name: String,
    pub number: String,
    pub condition: String,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChannelSkuChoice {
    pub option_id: String,
    pub label: String,
}

/// The one thing the seller can do about a listing (`ChannelSkuReviewAction`).
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(tag = "kind", rename_all = "kebab-case")]
pub enum ChannelSkuAction {
    #[serde(rename_all = "camelCase")]
    ChooseOption {
        dimension_name: String,
        options: Vec<ChannelSkuChoice>,
    },
    Ignore,
    IncludeAgain,
    #[serde(other)]
    Unknown,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChannelSkuItem {
    pub sku_id: String,
    pub revision: u64,
    pub listing: ChannelSkuListing,
    /// A code the page words itself (see `views::sku_review_page::reason`); the API sends no text.
    pub reason: String,
    pub action: ChannelSkuAction,
    /// What the seller answered about the listing, when they can take it back and start over.
    #[serde(default)]
    pub answers: Option<Vec<String>>,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChannelSkuItemPage {
    #[serde(default)]
    pub items: Vec<ChannelSkuItem>,
    pub next_cursor: Option<String>,
    /// The seller's look through the awaiting list, kept by the API: the first page starts it (or
    /// adds to it), and a page after a listing it already showed them adds to it. `None` when this
    /// page continued no look of theirs, so they start again from the first page
    /// (`ChannelSkuAnswer::Form::look`).
    #[serde(default)]
    pub look: Option<String>,
    /// Whether that look has now shown the seller every page, which "the rest are raw" needs.
    #[serde(default)]
    pub look_complete: bool,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChannelSkuCounts {
    pub matched: u64,
    pub needs_you: u64,
    pub awaiting_form: u64,
    pub excluded: u64,
    pub matching: u64,
    /// Of the matched ones, those the seller answered anything about.
    #[serde(default)]
    pub answered: u64,
}

/// The seller's account-level answer about the form of their TCGplayer listings.
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChannelSkuForm {
    pub assertion: Option<String>,
    pub asserted_at: Option<String>,
    pub revision: u64,
    pub awaiting: u64,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChannelSkuReview {
    /// `nothing-yet`, `matching`, `needs-you`, `none-linked` or `all-set`.
    pub status: String,
    pub counts: ChannelSkuCounts,
    pub form: ChannelSkuForm,
    pub needs_you: ChannelSkuItemPage,
}

#[derive(Deserialize)]
struct ChannelSkuReviewBody {
    review: ChannelSkuReview,
}

/// A list of listings the review reads on demand: the ones that need the seller (after the first
/// page the summary carries), the ones waiting on the form answer, the ones Chase Sets cannot stock, or
/// the matched ones the seller answered anything about.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum ChannelSkuGroup {
    NeedsYou,
    AwaitingForm,
    Excluded,
    Answered,
}

impl ChannelSkuGroup {
    fn param(self) -> &'static str {
        match self {
            ChannelSkuGroup::NeedsYou => "needs-you",
            ChannelSkuGroup::AwaitingForm => "awaiting-form",
            ChannelSkuGroup::Excluded => "excluded",
            ChannelSkuGroup::Answered => "answered",
        }
    }
}

/// One answer, with the revision the page read.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ChannelSkuAnswer {
    /// The account-level form answer; `None` takes it back. `raw-except-marked` carries the seller's
    /// look through the awaiting list: the API confirms only what that look showed them, asks about
    /// the rest one by one, and refuses it (409, `channel_sku_unseen`) unless the look is theirs and
    /// reached the last page.
    Form { assertion: Option<String>, revision: u64, look: Option<String> },
    /// The option for the question a listing asks.
    Choose { sku: String, option_id: String, revision: u64 },
    /// Stop stocking a listing, or stock it again.
    Ignore { sku: String, ignored: bool, revision: u64 },
    /// Take back everything answered about a listing and have it decided afresh.
    StartOver { sku: String, revision: u64 },
}

/// How long a page of printings may take to confirm: each is checked and written by itself.
const PRINTINGS_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(60);

/// What became of the listings one answer confirmed the printing of.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChannelSkuConfirmed {
    pub confirmed: u64,
    /// Answered or changed after the seller's page was drawn: left as they are.
    pub changed: u64,
    /// The card has, or may have, another printing of the seller's: each keeps its own question.
    pub needs_look: u64,
}

/// What one answer did with each listing it confirmed the printing of.
#[derive(Clone, Debug, Default, Deserialize)]
pub struct ChannelSkuPrintings {
    #[serde(flatten)]
    pub counts: ChannelSkuConfirmed,
    #[serde(default)]
    pub skus: Vec<ChannelSkuPrinting>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChannelSkuPrinting {
    pub sku_id: String,
    /// `confirmed`, `changed`, `another-printing`, `still-matching` or `other-stock`.
    pub outcome: String,
}

/// The TCGplayer listing review's calls.
pub trait ChannelSkuReviews {
    /// The summary: status, counts, the form answer and the first listings that need the seller.
    async fn channel_sku_review(&self) -> Result<ChannelSkuReview, ApiError>;
    /// Fifty listings of `group` after the listing `after` names, or a hundred that need the seller, as
    /// many as one answer confirms; the awaiting list records the page in the seller's look.
    async fn channel_sku_items(&self, group: ChannelSkuGroup, after: Option<&str>) -> Result<ChannelSkuItemPage, ApiError>;
    /// Send an answer: the API's refusal is its status (400, or 409 when the revision is stale, and
    /// `channel_sku_another_printing` when the card holds the seller's SKUs of another printing).
    async fn answer_channel_sku(&self, answer: &ChannelSkuAnswer) -> Result<(), ApiError>;
    /// Confirm the printing of several listings (SKU and revision) at once. Each is decided by
    /// itself, and sending them again changes nothing.
    async fn confirm_channel_sku_printings(&self, skus: &[(String, u64)]) -> Result<ChannelSkuPrintings, ApiError>;
}

impl ChannelSkuReviews for Caller<'_> {
    async fn channel_sku_review(&self) -> Result<ChannelSkuReview, ApiError> {
        let body: ChannelSkuReviewBody = self.read(CHANNEL_SKUS, INVENTORY).await?;
        Ok(body.review)
    }

    async fn channel_sku_items(&self, group: ChannelSkuGroup, after: Option<&str>) -> Result<ChannelSkuItemPage, ApiError> {
        let limit = if group == ChannelSkuGroup::NeedsYou { 100 } else { 50 };
        let mut path = format!("{CHANNEL_SKUS}/items?group={}&limit={limit}", group.param());
        if let Some(after) = after.filter(|a| !a.is_empty()) {
            path.push_str(&format!("&cursor={}", segment(after)));
        }
        self.read(&path, INVENTORY).await
    }

    async fn answer_channel_sku(&self, answer: &ChannelSkuAnswer) -> Result<(), ApiError> {
        let (path, body) = match answer {
            ChannelSkuAnswer::Form { assertion, revision, look } => (
                format!("{CHANNEL_SKUS}/tcgplayer/form"),
                serde_json::json!({ "assertion": assertion, "revision": revision, "look": look }),
            ),
            ChannelSkuAnswer::Choose { sku, option_id, revision } => (
                format!("{CHANNEL_SKUS}/tcgplayer/{}/answer", segment(sku)),
                serde_json::json!({ "optionId": option_id, "revision": revision }),
            ),
            ChannelSkuAnswer::Ignore { sku, ignored, revision } => (
                format!("{CHANNEL_SKUS}/tcgplayer/{}/ignore", segment(sku)),
                serde_json::json!({ "ignored": ignored, "revision": revision }),
            ),
            ChannelSkuAnswer::StartOver { sku, revision } => {
                (format!("{CHANNEL_SKUS}/tcgplayer/{}/start-over", segment(sku)), serde_json::json!({ "revision": revision }))
            }
        };
        let _: (serde_json::Value, _) = self.write(self.request(Method::POST, &path, INVENTORY).json(&body)).await?;
        Ok(())
    }

    async fn confirm_channel_sku_printings(&self, skus: &[(String, u64)]) -> Result<ChannelSkuPrintings, ApiError> {
        let skus: Vec<_> = skus.iter().map(|(sku, revision)| serde_json::json!({ "skuId": sku, "revision": revision })).collect();
        let path = format!("{CHANNEL_SKUS}/tcgplayer/confirm-printings");
        let body = serde_json::json!({ "skus": skus });
        let request = self.request(Method::POST, &path, INVENTORY).timeout(PRINTINGS_TIMEOUT).json(&body);
        let (confirmed, _) = self.write(request).await?;
        Ok(confirmed)
    }
}

/// What a seller has in stock that is not for sale yet (Marketplace's `unlisted-stock` routes).
const UNLISTED_STOCK: &str = "/api/marketplace/account/unlisted-stock";

/// Items and the copies they hold (`Tally`).
#[derive(Clone, Copy, Debug, Default, Deserialize, Serialize)]
pub struct StockTally {
    pub items: u64,
    pub units: u64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum StockReviewStatus {
    Pricing,
    Ready,
    Listing,
    Completed,
}

/// Where the review puts each item (`UnlistedStockView`).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum StockView {
    Ready,
    NeedsPrice,
    LeftOut,
    CannotList,
    Listed,
    NotListed,
}

impl StockView {
    pub const ALL: [StockView; 6] = [
        StockView::Ready,
        StockView::NeedsPrice,
        StockView::LeftOut,
        StockView::CannotList,
        StockView::Listed,
        StockView::NotListed,
    ];

    /// Its name in the API and in the page's address.
    pub fn param(self) -> &'static str {
        match self {
            StockView::Ready => "ready",
            StockView::NeedsPrice => "needs-price",
            StockView::LeftOut => "left-out",
            StockView::CannotList => "cannot-list",
            StockView::Listed => "listed",
            StockView::NotListed => "not-listed",
        }
    }

    pub fn parse(text: &str) -> Option<StockView> {
        StockView::ALL.into_iter().find(|view| view.param() == text)
    }
}

/// How many items each view holds.
#[derive(Clone, Copy, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "kebab-case")]
pub struct StockViews {
    pub ready: StockTally,
    pub needs_price: StockTally,
    pub left_out: StockTally,
    pub cannot_list: StockTally,
    pub listed: StockTally,
    pub not_listed: StockTally,
}

impl StockViews {
    pub fn of(&self, view: StockView) -> StockTally {
        match view {
            StockView::Ready => self.ready,
            StockView::NeedsPrice => self.needs_price,
            StockView::LeftOut => self.left_out,
            StockView::CannotList => self.cannot_list,
            StockView::Listed => self.listed,
            StockView::NotListed => self.not_listed,
        }
    }

    pub fn total(&self) -> u64 {
        StockView::ALL.into_iter().map(|view| self.of(view).items).sum()
    }
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AskingTotal {
    pub amount: String,
    pub currency_code: String,
}

/// The seller's review of what to list (`UnlistedStockReview`).
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StockReview {
    pub status: StockReviewStatus,
    /// Sent back with prices and with the confirmation: a review that changed since refuses both (409).
    pub revision: u64,
    pub priced_at: Option<String>,
    pub prices_expired: bool,
    pub views: StockViews,
    #[serde(default)]
    pub asking_totals: Vec<AskingTotal>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct UnlistedStock {
    /// What is in stock and not for sale now, whatever the review holds.
    pub unlisted: StockTally,
    pub review: Option<StockReview>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UnlistedItem {
    pub inventory_item_id: String,
    pub title: Option<String>,
    pub subtitle: Option<String>,
    pub product_summary: Option<String>,
    pub quantity: u64,
    pub price_amount: Option<String>,
    pub price_currency_code: Option<String>,
    /// `rules`, `market` or `seller`: where the price came from.
    pub price_basis: Option<String>,
    /// A code the page words itself (see `views::unlisted_stock_page`).
    pub reason: Option<String>,
    pub listing_id: Option<String>,
}

#[derive(Deserialize)]
struct UnlistedItemsBody {
    items: Vec<UnlistedItem>,
}

/// A price the seller typed; `None` leaves the item out.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StockPrice {
    pub inventory_item_id: String,
    pub price_amount: Option<String>,
}

pub trait UnlistedStockCalls {
    async fn unlisted_stock(&self) -> Result<UnlistedStock, ApiError>;
    async fn unlisted_stock_items(&self, view: StockView, limit: u64, offset: u64) -> Result<Vec<UnlistedItem>, ApiError>;
    /// Work out a price for everything not for sale; a review already at work carries on.
    async fn price_unlisted_stock(&self) -> Result<UnlistedStock, ApiError>;
    /// Keep the seller's own prices. The answer has the revision to send next.
    async fn set_stock_prices(&self, revision: u64, prices: &[StockPrice]) -> Result<UnlistedStock, ApiError>;
    /// Put every ready item on sale. Sending it again changes nothing.
    async fn list_unlisted_stock(&self, revision: u64) -> Result<UnlistedStock, ApiError>;
}

impl UnlistedStockCalls for Caller<'_> {
    async fn unlisted_stock(&self) -> Result<UnlistedStock, ApiError> {
        self.read(UNLISTED_STOCK, MARKETPLACE).await
    }

    async fn unlisted_stock_items(&self, view: StockView, limit: u64, offset: u64) -> Result<Vec<UnlistedItem>, ApiError> {
        let path = format!("{UNLISTED_STOCK}/items?view={}&limit={limit}&offset={offset}", view.param());
        let body: UnlistedItemsBody = self.read(&path, MARKETPLACE).await?;
        Ok(body.items)
    }

    async fn price_unlisted_stock(&self) -> Result<UnlistedStock, ApiError> {
        let request = self.request(Method::POST, UNLISTED_STOCK, MARKETPLACE).json(&serde_json::json!({}));
        Ok(self.write(request).await?.0)
    }

    async fn set_stock_prices(&self, revision: u64, prices: &[StockPrice]) -> Result<UnlistedStock, ApiError> {
        let body = serde_json::json!({ "revision": revision, "prices": prices });
        let path = format!("{UNLISTED_STOCK}/prices");
        Ok(self.write(self.request(Method::POST, &path, MARKETPLACE).json(&body)).await?.0)
    }

    async fn list_unlisted_stock(&self, revision: u64) -> Result<UnlistedStock, ApiError> {
        let body = serde_json::json!({ "revision": revision });
        let path = format!("{UNLISTED_STOCK}/confirm");
        Ok(self.write(self.request(Method::POST, &path, MARKETPLACE).json(&body)).await?.0)
    }
}

/// The prices that leave a seller the same on every channel (Marketplace's `same-earnings` routes).
const SAME_EARNINGS: &str = "/api/marketplace/account/same-earnings";

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ItemFee {
    pub bps: i64,
    pub cap_minor: Option<i64>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FeeAbove {
    pub above_minor: i64,
    pub bps: i64,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OrderFeeAbove {
    pub above_minor: i64,
    pub amount_minor: i64,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BuyerPostage {
    pub letter_minor: i64,
    pub parcel_minor: i64,
    pub free_from_minor: Option<i64>,
}

/// What a channel takes from a sale (`ChannelFees`): whole cents and basis points.
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChannelFees {
    pub as_of: String,
    pub item_fees: Vec<ItemFee>,
    pub total_fee_bps: i64,
    pub total_fee_above: Option<FeeAbove>,
    pub order_fee_minor: i64,
    pub order_fee_above: Option<OrderFeeAbove>,
    pub buyer_tax_bps: i64,
    pub buyer_postage: BuyerPostage,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct EarningsReference {
    pub raw: String,
    pub graded: String,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct EarningsFees {
    pub tcgplayer: ChannelFees,
    pub ebay: ChannelFees,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EarningsRules {
    pub rest_of_order_minor: i64,
    pub most_below_bps: i64,
    pub lowest_price_minor: Option<i64>,
    pub fees: EarningsFees,
}

/// The rules a preview is worked out with (`EarningsRequest`).
#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct EarningsRequest {
    pub reference: EarningsReference,
    pub rules: EarningsRules,
}

/// Published fees by selling plan. A plan whose fees nobody has read has none.
#[derive(Clone, Debug, Deserialize)]
pub struct PublishedFees {
    pub tcgplayer: std::collections::BTreeMap<String, Option<ChannelFees>>,
    pub ebay: std::collections::BTreeMap<String, Option<ChannelFees>>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EarningsSetup {
    pub defaults: EarningsRequest,
    pub published_fees: PublishedFees,
}

/// Something for each channel, in the order the page shows them.
#[derive(Clone, Debug, Deserialize)]
pub struct EachChannel<T> {
    pub tcgplayer: T,
    pub ebay: T,
    #[serde(rename = "chase-sets")]
    pub chase_sets: T,
}

impl<T> EachChannel<T> {
    pub fn each(&self) -> [(&'static str, &T); 3] {
        [("tcgplayer", &self.tcgplayer), ("ebay", &self.ebay), ("chase-sets", &self.chase_sets)]
    }
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChannelEarnings {
    pub price_minor: i64,
    pub fees_minor: i64,
    pub keeps_minor: i64,
    /// What a buyer pays before tax for a card on its own.
    pub alone_minor: i64,
    pub limit: Option<String>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChannelTotal {
    pub price_minor: i64,
    pub fees_minor: i64,
    pub keeps_minor: i64,
    /// What a buyer pays before tax for a card on its own.
    pub alone_minor: i64,
    /// Listings whose price each limit decided.
    pub limits: std::collections::BTreeMap<String, u64>,
}

#[derive(Clone, Debug, Deserialize)]
pub struct EarningsTotals {
    pub listings: u64,
    pub units: u64,
    pub unpriced: std::collections::BTreeMap<String, u64>,
    pub channels: EachChannel<ChannelTotal>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EarningsRow {
    pub listing_id: String,
    pub title: Option<String>,
    pub summary: Option<String>,
    pub units: u64,
    pub reference: String,
    pub reason: Option<String>,
    pub channels: Option<EachChannel<ChannelEarnings>>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EarningsPreview {
    pub totals: EarningsTotals,
    pub listings_left_out: u64,
    pub items: Vec<EarningsRow>,
    pub next_offset: Option<u64>,
}

pub trait SameEarningsCalls {
    async fn earnings_setup(&self) -> Result<EarningsSetup, ApiError>;
    /// Works prices out and changes nothing.
    async fn earnings_preview(&self, request: &EarningsRequest, limit: u64, offset: u64) -> Result<EarningsPreview, ApiError>;
}

impl SameEarningsCalls for Caller<'_> {
    async fn earnings_setup(&self) -> Result<EarningsSetup, ApiError> {
        self.read(SAME_EARNINGS, MARKETPLACE).await
    }

    async fn earnings_preview(&self, request: &EarningsRequest, limit: u64, offset: u64) -> Result<EarningsPreview, ApiError> {
        let body = serde_json::json!({
            "reference": request.reference, "rules": request.rules, "limit": limit, "offset": offset,
        });
        let path = format!("{SAME_EARNINGS}/preview");
        Ok(self.write(self.request(Method::POST, &path, MARKETPLACE).json(&body)).await?.0)
    }
}

/// Pricing health (marketplace's `account-desk-pricing-health`, Pricing's `pricing-health` routes).
const PRICING_HEALTH: &str = "/api/marketplace/account/pricing-health";

/// A policy the page can show (`PricingHealthData.policies`).
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct HealthPolicy {
    pub policy_id: String,
    pub name: String,
    pub version: u64,
    pub body_hash: Option<String>,
}

/// Listings and units (`population`, `uncategorized`, a risk bucket).
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct HealthCount {
    pub listing_count: u64,
    pub unit_count: u64,
    /// The uncategorized listings' reasons, by reason.
    pub reasons: BTreeMap<String, u64>,
    /// A risk bucket's value, in the currency's units.
    pub value_amount: String,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct HealthCoverage {
    pub listing_count: u64,
    pub listing_total: u64,
    pub unit_count: u64,
    pub unit_total: u64,
    pub listing_ratio: Option<f64>,
    pub unit_ratio: Option<f64>,
    pub missing_reasons: BTreeMap<String, u64>,
    pub bound_status_count: u64,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct HealthCurveAge {
    pub newest_age_days: Option<f64>,
    pub oldest_age_days: Option<f64>,
    pub stale_count: u64,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct HealthWait {
    pub median_days: Option<f64>,
    pub p90_days: Option<f64>,
}

/// A week's expected sales: each listing's chance of selling, added up, so the count is rarely whole.
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct HealthSales {
    pub listing_count: Option<f64>,
    pub value_amount: String,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct HealthRisk {
    pub hopeless: HealthCount,
    pub slow: HealthCount,
    pub unknown_policy_listing_count: u64,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct HealthProfit {
    pub value: Option<f64>,
    pub cycle_days: Option<f64>,
    pub economics_listing_count: u64,
    pub unavailable_reason: Option<String>,
    pub economics_unavailable_reasons: BTreeMap<String, u64>,
    pub cost_basis_source_kinds: BTreeMap<String, u64>,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct HealthTurn {
    /// A fractional daily return: shown as a percentage.
    pub value: Option<f64>,
    pub cycle_days: Option<f64>,
    pub daily_return_hurdle: Option<f64>,
    pub daily_return_hurdle_source_kinds: BTreeMap<String, u64>,
    pub unavailable_reason: Option<String>,
}

/// One currency's verdict (`RepricingHealthCurrencySummary`); currencies are never added together.
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct HealthCurrency {
    pub listed_value_amount: String,
    pub modeled_value_amount: String,
    pub modeled_value_delta_amount: String,
    pub coverage: HealthCoverage,
    pub curve_age: HealthCurveAge,
    pub expected_wait: HealthWait,
    pub expected_sales: HealthSales,
    pub value_at_risk: HealthRisk,
    pub profit_per_day: HealthProfit,
    pub capital_turn: HealthTurn,
}

/// A stored verdict (`RepricingHealthSummary`).
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct HealthSummary {
    pub captured_at: String,
    pub population: HealthCount,
    pub currencies: BTreeMap<String, HealthCurrency>,
    pub uncategorized: HealthCount,
}

/// The dry run a verdict came from (`PricingHealthRun`).
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct HealthRun {
    pub dry_run_id: String,
    pub completed_at: String,
    pub body_hash: String,
}

/// A goal the Adoption Gate cleared (`GoalChoice`).
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct HealthGoal {
    pub goal_id: String,
    pub goal_version: u64,
    pub parameters: BTreeMap<String, f64>,
}

/// A goal's candidate run (`CandidateMetrics`).
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct HealthCandidate {
    pub goal_id: String,
    pub goal_version: u64,
    pub dry_run_id: String,
    /// `queued`, `running`, `completed` or `failed`.
    pub status: String,
    pub requested_at: String,
    pub body_hash: String,
    pub target_policy_id: String,
    pub target_revision: u64,
    pub listing_count: Option<u64>,
    pub raised: Option<u64>,
    pub lowered: Option<u64>,
    pub held: Option<u64>,
    pub held_reasons: BTreeMap<String, u64>,
    pub value: Option<BTreeMap<String, String>>,
    pub median_wait_days: Option<BTreeMap<String, Option<f64>>>,
    pub p90_wait_days: Option<BTreeMap<String, Option<f64>>>,
    pub bound_status_count: Option<BTreeMap<String, f64>>,
    pub coverage: Option<BTreeMap<String, f64>>,
    pub profit_per_day: Option<BTreeMap<String, Option<f64>>>,
    /// What the apply confirmation shows and Apply goal sends back, as Pricing sent them.
    pub parameters: Option<serde_json::Map<String, serde_json::Value>>,
    pub currency_code: Option<String>,
    pub floor: Option<RepricingFloor>,
    pub guardrails: Option<serde_json::Value>,
    /// How many listings hit each of the policy's limits, by limit (`floor-binding`).
    pub flags: BTreeMap<String, u64>,
}

/// What the page recommends (`Recommendation`).
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct HealthAdvice {
    pub kind: String,
    pub goal_id: Option<String>,
    pub goal_version: Option<u64>,
    pub currency: Option<String>,
    pub delta: Option<f64>,
    pub wait_delta: Option<f64>,
    pub raised: Option<u64>,
    pub lowered: Option<u64>,
    pub held: Option<u64>,
    pub reason: Option<String>,
    pub count: Option<u64>,
}

/// A platform forecast grade (`PricingHealthGrade`).
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct HealthGrade {
    pub goal_id: String,
    pub goal_version: u64,
    pub closed_on: String,
    pub forecast_kind: String,
    pub horizon_days: f64,
    /// `disclosed` or `undisclosed`.
    pub status: String,
    pub values: Option<HealthGradeValues>,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct HealthGradeValues {
    pub sold_share: Option<f64>,
    pub expected_share: Option<f64>,
    pub brier: Option<f64>,
    pub base_rate_brier: Option<f64>,
}

/// The page's read (`PricingHealthData` with `canCompute`).
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct PricingHealth {
    pub policies: Vec<HealthPolicy>,
    pub target: Option<HealthPolicy>,
    pub health: Option<HealthSummary>,
    pub run: Option<HealthRun>,
    pub grades: Vec<HealthGrade>,
    pub computing: bool,
    pub goals: Vec<HealthGoal>,
    pub comparison: Vec<HealthCandidate>,
    pub recommendation: Option<HealthAdvice>,
    /// `comparison`, `advanced-editor` or `create-editor`.
    pub branch: Option<String>,
    pub can_compute: bool,
}

/// Apply goal's request (`ApplyGoalRequest`): the candidate as the page showed it.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ApplyGoal {
    pub dry_run_id: String,
    pub target_revision: u64,
    pub target_body_hash: String,
    pub candidate_body_hash: String,
    pub goal_id: String,
    pub goal_version: u64,
    pub parameters: serde_json::Map<String, serde_json::Value>,
}

/// What applying a goal did (`ApplyGoalResult`).
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct AppliedGoal {
    pub revision: u64,
    pub movement: AppliedMovement,
    pub alerts: AppliedAlerts,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct AppliedMovement {
    pub raised: u64,
    pub lowered: u64,
    pub held: u64,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct AppliedAlerts {
    pub floor_binding: u64,
}

/// What a goal's apply came to: applied, or a request not installed (pending, or replaced by a later
/// one), which changed nothing yet.
#[derive(Clone, Debug)]
pub enum GoalAnswer {
    Applied(AppliedGoal),
    Requested(ConfigurationReceipt),
}

/// Pricing health's calls.
pub trait PricingHealthCalls {
    /// The verdict for `policy`, or Pricing's choice of policy without one.
    async fn pricing_health(&self, policy: Option<&str>) -> Result<PricingHealth, ApiError>;
    /// Compute a verdict, or compare the goals, for `policy` (`compute` or `compare`).
    async fn pricing_health_command(&self, policy: &str, command: &str) -> Result<(), ApiError>;
    async fn apply_pricing_goal(&self, policy: &str, goal: &ApplyGoal) -> Result<GoalAnswer, ApiError>;
}

impl HealthCandidate {
    /// Listings this goal would price below the seller's own floor. Pricing refuses to apply a goal
    /// with any, or with any `below_market_limit` (`floor_binding_conflict`).
    pub fn below_own_floor(&self) -> u64 {
        self.flags.get("floor-binding").copied().unwrap_or(0)
    }

    /// Listings this goal would price below the limit Pricing takes from the market estimate.
    pub fn below_market_limit(&self) -> u64 {
        self.flags.get("evidence-floor-binding").copied().unwrap_or(0)
    }
}

impl PricingHealthCalls for Caller<'_> {
    async fn pricing_health(&self, policy: Option<&str>) -> Result<PricingHealth, ApiError> {
        match policy {
            Some(policy) => self.read(&format!("{PRICING_HEALTH}?policyId={}", segment(policy)), PRICING).await,
            None => self.read(PRICING_HEALTH, PRICING).await,
        }
    }

    async fn pricing_health_command(&self, policy: &str, command: &str) -> Result<(), ApiError> {
        let req = self.request(Method::POST, &format!("{PRICING_HEALTH}/{}/{command}", segment(policy)), PRICING);
        pricing_answer(req).await.map(|_| ()).map_err(|refusal| refusal.error)
    }

    async fn apply_pricing_goal(&self, policy: &str, goal: &ApplyGoal) -> Result<GoalAnswer, ApiError> {
        let path = format!("{PRICING_HEALTH}/{}/apply-goal", segment(policy));
        let req = self.request(Method::POST, &path, PRICING).json(goal);
        let (body, configured) = configuration_answer(req).await.map_err(|refusal| refusal.error)?;
        if !configured.receipt.applied() {
            return Ok(GoalAnswer::Requested(configured.receipt));
        }
        serde_json::from_value(body).map(GoalAnswer::Applied).map_err(|error| ApiError::Status {
            status: StatusCode::BAD_GATEWAY,
            code: None,
            message: format!("an applied goal the page cannot read: {error}"),
        })
    }
}

/// Channels' connection and publication reads and writes (marketplace's channel screens).
const CHANNEL_CONNECTIONS: &str = "/api/channels/connections";
const CHANNEL_PUBLICATION: &str = "/api/channels/publication";
const CHANNELS: &str = "channels";

/// Channels groups current holds by reason. Only seller-facing text and counts cross this boundary.
#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InventorySyncHold {
    pub held_listings: u64,
    pub summary: String,
    pub next_action: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reconnect_id: Option<String>,
    #[serde(default)]
    pub review_listings: bool,
}

#[derive(Deserialize)]
struct InventorySyncHolds {
    items: Vec<InventorySyncHold>,
}

/// A connection as Channels shows it (`PublicChannelConnection`).
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ChannelConnection {
    pub connection_id: String,
    pub provider_key: String,
    /// `sandbox` or `production`.
    pub environment: String,
    /// `pending-setup`, `active`, `paused` or `disconnected`.
    pub status: String,
    pub created_at: String,
    /// What the connection allows now: `pause`, `resume` or `disconnect`, in Channels' order.
    pub allowed_actions: Vec<String>,
    /// The storage locations the connection sells from, in the order they were chosen.
    pub storage_location_ids: Vec<String>,
}

/// A TCGplayer connection's automatic-sales switch and what its order reads show
/// (`TcgplayerAutomaticSalesStatus`). Channels decides each; the page only draws them.
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct AutomaticSales {
    pub enabled: bool,
    /// When sales began counting: the cutoff Channels committed.
    pub absorb_from: Option<String>,
    /// The last time the paired browser read the seller's TCGplayer orders.
    pub last_read_at: Option<String>,
    /// `sign-in`, or `wrong-seller` when another seller is signed in; `None` when no sign-in is needed.
    pub sign_in: Option<String>,
    /// Where the seller signs in, while one is needed.
    pub recovery_url: Option<String>,
    /// Orders whose sale is waiting to record, with nothing for the seller to do.
    pub open_gaps: u64,
    pub to_check: OrdersToCheck,
}

/// The TCGplayer orders Channels could not settle: how many, and the latest of them.
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(default)]
pub struct OrdersToCheck {
    pub count: u64,
    pub orders: Vec<OrderToCheck>,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct OrderToCheck {
    pub order_number: String,
    pub sold_at: Option<String>,
    /// `unmapped`, `location`, `unidentified`, `refused`, `in-check`, `cancelled`, `late` or `sale-absent`.
    pub reasons: Vec<String>,
    pub items: Vec<OrderToCheckItem>,
    /// Items of the order beyond the ones listed.
    pub more_items: u64,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct OrderToCheckItem {
    /// What the seller's TCGplayer export or stock calls it, when Channels knows it.
    pub title: Option<String>,
    /// Its set, number and condition.
    pub description: Option<String>,
    pub product_id: Option<String>,
    pub quantity: u64,
    /// The stock it is matched to, when it is.
    pub inventory_item_id: Option<String>,
}

/// A connection's listings whose price or quantity on the channel is not Chase Sets' own, as the last
/// comparison found them (Channels' `ListingDifferences`).
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ListingDifferences {
    pub provider_key: String,
    /// When the listings were last compared; `None` before the first time.
    pub compared_at: Option<String>,
    /// How many differ in all; `rows` holds at most the first fifty.
    pub total: u64,
    /// Listings and sales on the channel that match nothing here, which no answer settles.
    pub other_count: u64,
    /// The newest comparison could not check everything.
    pub incomplete: bool,
    pub rows: Vec<ListingDifference>,
    /// Listings that ended on the channel and are still for sale here.
    pub ended: EndedListings,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(default)]
pub struct EndedListings {
    pub total: u64,
    pub rows: Vec<EndedListing>,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct EndedListing {
    /// Answered with `keep` once the seller has seen it.
    pub key: String,
    pub title: Option<String>,
    pub detail: Option<String>,
    /// When Chase Sets noticed.
    pub ended_at: String,
}

/// One listing that differs, with both sides' values.
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ListingDifference {
    /// Names the exact difference shown, so an answer never applies to a newer one.
    pub key: String,
    pub title: Option<String>,
    pub detail: Option<String>,
    pub currency: String,
    pub on_channel: ListingSide,
    pub in_chase_sets: ListingSide,
    /// The channel has fewer for sale, so a sale there may not be recorded here yet.
    pub maybe_sold: bool,
    /// The listing here, where its price can be changed for good.
    pub listing_id: Option<String>,
}

#[derive(Clone, Debug, Default, PartialEq, Deserialize)]
#[serde(default)]
pub struct ListingSide {
    pub price: String,
    pub quantity: u64,
}

/// What an answer did: `changed` differences were no longer as the seller saw them, so nothing was
/// done to them.
#[derive(Clone, Copy, Debug, Default, Deserialize)]
#[serde(default)]
pub struct SettledDifferences {
    pub settled: u64,
    pub changed: u64,
    /// Chase Sets sends its values by itself, without a sync of the seller's.
    pub sending: bool,
}

/// What Channels says of a pairing. A state this page does not know fails the read, so the page
/// says it could not be loaded and does not offer to replace it.
#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub enum PairingState {
    #[default]
    Unpaired,
    /// Waiting for the extension to finish.
    Code,
    Expired,
    Paired,
}

/// A connection's browser-extension pairing (`ConnectorPairingDetail`), read only by a seller with
/// `channels.manage`. Channels decides the state; the page only draws it.
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectorPairing {
    pub state: PairingState,
    /// Which pairing this is, as Unpair names it back.
    #[serde(default)]
    pub pairing_id: Option<String>,
    #[serde(default)]
    pub revision: Option<u64>,
    /// When the waiting request ends.
    #[serde(default)]
    pub code_expires_at: Option<String>,
    /// The last time the paired extension checked in.
    #[serde(default)]
    pub last_seen_at: Option<String>,
    /// While paired, whether who paired it is still on the seller's account (`None` otherwise, and
    /// from a Channels that does not say).
    #[serde(default)]
    pub grantor_active: Option<bool>,
}

impl ConnectorPairing {
    /// Paired by someone Channels says is no longer on the account: Channels gives that extension
    /// no work, so sync has stopped until someone on the account pairs again.
    pub fn orphaned(&self) -> bool {
        self.state == PairingState::Paired && self.grantor_active == Some(false)
    }

    /// Paired and working, so asking to pair again would undo it.
    pub fn holds(&self) -> bool {
        self.state == PairingState::Paired && !self.orphaned()
    }
}

/// The pairing request Channels opened (`GeneratedPairingCode`). Only its end is kept: the
/// extension finds the request through the seller's own sign-in, so its code is never read here.
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PairingRequest {
    pub expires_at: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MarketCoverage {
    pub window_hours: u32,
    pub total: u32,
    pub fresh: u32,
    pub not_checked: u32,
    pub unmatched: u32,
    pub latest_minutes: Option<u32>,
}

/// A provider this seller may connect (`ChannelProviderIdentity`).
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ChannelProvider {
    pub provider_key: String,
    /// `sandbox` or `production`.
    pub environment: String,
}

#[derive(Deserialize)]
struct ChannelProviderList {
    items: Vec<ChannelProvider>,
}

/// A page of connections (`ChannelConnectionPage`).
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ChannelConnectionPage {
    pub items: Vec<ChannelConnection>,
    pub next_cursor: Option<String>,
}

/// A connection's publication summary (`ChannelPublicationConnectionSummary`).
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ChannelPublicationSummary {
    pub connection_id: String,
    pub provider_key: String,
    pub environment: String,
    pub connection_status: String,
    /// `configured` or `missing`.
    pub settings_state: String,
    /// Whether Chase Sets can update this channel; no from a Channels that does not say.
    pub sync_available: bool,
    /// Whether the channel shows the listing's own title or description.
    pub uses_listing_text: bool,
    pub review_count: u64,
}

impl ChannelPublicationSummary {
    /// Chase Sets can keep this channel up to date and the seller has not started it.
    pub fn sync_waits(&self) -> bool {
        self.sync_available && self.settings_state != "configured"
    }
}

#[derive(Deserialize)]
struct ChannelPublicationList {
    items: Vec<ChannelPublicationSummary>,
}

/// A connection's publication (`ChannelPublicationConnectionDetail`): its summary, its settings
/// (`None` until the seller saves some), a page of mappings to review, the listings recorded as
/// blocked, and the configuration's stream version, which a write is made at and the page waits for.
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ChannelPublication {
    pub connection: ChannelPublicationSummary,
    pub settings: Option<PublicationSettings>,
    pub shipped_message: ShippedMessageSettings,
    pub mapping_review: MappingReview,
    pub blocked_listings: BlockedListings,
    pub configuration_stream_version: u64,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ShippedMessageSettings {
    pub enabled: bool,
    pub template: String,
    pub is_default: bool,
}

impl Default for ShippedMessageSettings {
    fn default() -> Self {
        Self { enabled: true, template: default_shipped_message_template().to_owned(), is_default: true }
    }
}

pub fn default_shipped_message_template() -> &'static str {
    "Your order has shipped. Track it here: {trackingLink}"
}

/// A connection's publication settings (`ChannelPublicationSettings`), as Channels reads and
/// replaces them.
#[derive(Clone, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", default)]
pub struct PublicationSettings {
    pub title_prefix: String,
    pub title_suffix: String,
    pub description_footer: String,
    /// `None` is every category; an empty list is none.
    pub category_allowlist: Option<Vec<String>>,
    pub excluded_listing_ids: Vec<String>,
    pub publish_quantity_cap: Option<i64>,
    pub low_stock_withhold_units: Option<i64>,
    /// Whole percent added to the Chase Sets price here; `None` publishes the same price.
    pub price_increase_percent: Option<i64>,
}

/// A page of mappings to review (`ChannelMappingReviewPage`).
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", default)]
pub struct MappingReview {
    pub items: Vec<MappingCandidate>,
    pub next_cursor: Option<String>,
    pub completeness: MappingCompleteness,
}

/// Whether the review read every mapping: `complete`, or `incomplete` with Channels' reason.
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(default)]
pub struct MappingCompleteness {
    pub kind: String,
    pub reason: Option<String>,
}

/// A mapping to review (`ChannelMappingReviewQueueItem`), the fields the page shows and decides.
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", default)]
pub struct MappingCandidate {
    /// `category`, `condition` or `attribute`.
    pub dimension: String,
    pub source_key: String,
    pub target_key: Option<String>,
    /// `proposed`, `rejected` or `revoked`.
    pub review_status: String,
}

/// The listings recorded as blocked from publishing (`ChannelPublicationBlockedListingPage`).
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(default)]
pub struct BlockedListings {
    pub items: Vec<BlockedChannelListing>,
    pub total: u64,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", default)]
pub struct BlockedChannelListing {
    pub listing_id: String,
    pub channel_listing_id: String,
    pub item_title: Option<String>,
    pub blocking_reason_codes: Vec<String>,
}

/// A mapping's decision: `accept`, `reject` or `revoke`, with the channel's key for it.
#[derive(Clone, Debug)]
pub struct MappingDecision<'a> {
    pub dimension: &'a str,
    pub source_key: &'a str,
    pub decision: &'a str,
    pub target_key: Option<&'a str>,
}

/// What a publication write answered (`ChannelCommandResult`): `applied` or `unchanged` at a
/// stream version, or `refused` with Channels' code. A write made at a version that is no longer
/// current is Channels' 409, not an answer.
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ChannelCommandAnswer {
    pub kind: String,
    pub stream_version: Option<u64>,
    pub code: Option<String>,
}

/// Channels' eBay connection (`/api/channels/ebay`, marketplace's `createEbayConnectionClient`):
/// its consent, start, callback and declined calls and a connection's detail. Channels answers
/// every refusal 409 with only a code, and 404 from consent while eBay is not configured.
const EBAY: &str = "/api/channels/ebay";

/// What eBay is asked for (`GET /consent`): the OAuth scopes the consent lists, and whether this
/// deployment connects real accounts.
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct EbayConsent {
    /// `sandbox` or `production`; `None` from a Channels that does not say.
    pub environment: Option<String>,
    pub scopes: Vec<String>,
}

/// An eBay connection as the journey reads it (`GET /connections/{id}`): its status, and
/// whether eBay is configured here so it can be authorized again.
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct EbayConnection {
    /// `sandbox` or `production`; `None` from a Channels that does not say.
    pub environment: Option<String>,
    /// `pending-setup`, `active`, `paused` or `disconnected`.
    pub status: String,
    pub authorization_available: bool,
    /// Channels stopped renewing its access, so the seller has to.
    pub renewal_needed: bool,
    /// What the connection's eBay orders show; `None` without `orders.view`.
    pub sales: Option<EbaySales>,
}

/// How far a connection's eBay orders were read and what the seller must check
/// (`EbaySalesStatus`). Channels decides each; the page only draws them.
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct EbaySales {
    /// The seller lets Chase Sets read their eBay orders.
    pub access: bool,
    /// The listings on eBay whose stock the seller manages here.
    pub listings: u64,
    /// Every order up to this moment was read.
    pub read_through: Option<String>,
    /// `access-denied`, `unavailable`, `unreadable` or `too-many-orders` while reads fail.
    pub problem: Option<String>,
    pub to_check: EbayOrdersToCheck,
}

/// The order lines Channels could not settle: how many, and the latest of them.
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(default)]
pub struct EbayOrdersToCheck {
    pub count: u64,
    pub orders: Vec<EbayOrderToCheck>,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct EbayOrderToCheck {
    pub order_id: String,
    pub line_item_id: String,
    pub title: Option<String>,
    /// The stock the listing sells, when Channels knows it.
    pub inventory_item_id: Option<String>,
    pub quantity: Option<u64>,
    pub sold_at: String,
    /// `unmapped`, `refused`, `in-check`, `cancelled`, `refunded` or `quantity-changed`.
    pub reason: String,
    /// Why Channels could not match an `unmapped` line.
    pub detail: Option<String>,
}

/// The seller's answer for one order line (`POST /connections/{id}/orders/checked`).
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EbayOrderAnswer<'a> {
    pub order_id: &'a str,
    pub line_item_id: &'a str,
    /// `handled`, or `record` to take a line sold during a listing check out of stock.
    pub outcome: &'a str,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct EbayStarted {
    authorization_url: String,
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct EbayCallbackAnswer {
    connection_id: Option<String>,
}

/// One of eBay's seller lists as Channels read it (`SetupList`): `complete` with its items, or
/// `incomplete` with none when eBay's answer could not be read whole.
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(default)]
pub struct EbaySetupList {
    pub status: String,
    /// eBay's items as Channels captured them; the page reads an item's id, name and key.
    pub items: Vec<serde_json::Value>,
}

impl EbaySetupList {
    pub fn complete(&self) -> bool {
        self.status == "complete"
    }
}

/// eBay's three policy lists and its inventory locations (`SetupLists`).
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(default)]
pub struct EbaySetupLists {
    pub fulfillment: EbaySetupList,
    pub payment: EbaySetupList,
    #[serde(rename = "return")]
    pub return_: EbaySetupList,
    pub locations: EbaySetupList,
}

impl EbaySetupLists {
    /// The fulfillment, payment and return policies, in the setup form's order.
    pub fn policies(&self) -> [&EbaySetupList; 3] {
        [&self.fulfillment, &self.payment, &self.return_]
    }
}

/// A policy the seller chose (`SetupSelection.policies`).
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct EbayPolicyChoice {
    /// `fulfillment`, `payment` or `return`.
    pub policy_type: String,
    pub policy_id: String,
}

/// A Chase storage location paired with an eBay inventory location (`SetupSelection.locationPairs`).
#[derive(Clone, Debug, Default, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", default)]
pub struct EbayLocationPair {
    pub storage_location_id: String,
    pub merchant_location_key: String,
}

/// The seller's current setup (`SetupSelection`): its generation, which a new selection names as
/// the one it replaces, its policies and its location pairs.
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct EbaySetupSelection {
    pub setup_generation: u64,
    pub policies: Vec<EbayPolicyChoice>,
    pub location_pairs: Vec<EbayLocationPair>,
}

/// A connection's seller setup (`GET /connections/{id}/setup`): what was chosen, if anything,
/// and eBay's lists to choose from.
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(default)]
pub struct EbaySetup {
    pub selection: Option<EbaySetupSelection>,
    pub lists: EbaySetupLists,
    /// What eBay will not take a new listing with, as Channels found it.
    pub problems: Vec<EbaySetupProblem>,
    /// eBay shows something working again that the last check found broken, so it is checked now.
    pub rechecking: bool,
    /// The seller lets Chase Sets create eBay inventory locations.
    #[serde(rename = "canCreateLocations")]
    pub can_create_locations: bool,
}

/// A chosen policy or location that stops new eBay listings (`SetupProblem`).
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(default)]
pub struct EbaySetupProblem {
    /// `fulfillment`, `payment`, `return` or `location`.
    pub item: String,
    /// The policy ID, or the eBay location's key.
    pub key: String,
    /// `missing` from eBay, or `unusable`: a policy for vehicles only, or a location turned off.
    pub reason: String,
}

/// A selection to save (`SelectEbaySellerSetup`), as marketplace's action builds it.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EbaySetupCommand {
    pub expected_setup_generation: u64,
    pub policies: Vec<EbaySetupPolicy>,
    pub location_pairs: Vec<EbaySetupPair>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EbaySetupPolicy {
    pub policy_type: &'static str,
    pub policy_id: String,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EbaySetupPair {
    pub storage_location_id: String,
    /// `None` asks Channels to create the eBay location from the storage location.
    pub merchant_location_key: Option<String>,
}

/// What saving a selection answered: the connection's status after it (`active` once activated).
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(default)]
pub struct EbaySetupSaved {
    pub status: String,
}

/// A storage location a pair may name (marketplace's `readConnectionSetupLocations`).
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(default)]
pub struct SetupLocation {
    pub storage_location_id: String,
    pub name: String,
    pub ship_from_address: ShipsFrom,
}

/// The part of a storage location's address (`AddressSnapshot`) an eBay location is made from.
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ShipsFrom {
    pub postal_code: String,
    pub country: String,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(default)]
struct SetupLocations {
    items: Vec<SetupLocation>,
}

/// The eBay connection's calls.
pub trait EbayCalls {
    /// The scopes eBay is asked for, with `publication` or without.
    async fn ebay_consent(&self, publication: bool) -> Result<EbayConsent, ApiError>;
    /// The account's eBay connection `id`; `None` when it is not one of the account's.
    async fn ebay_connection(&self, id: &str) -> Result<Option<EbayConnection>, ApiError>;
    /// Answer one of connection `id`'s orders to check (`orders.manage`): its sales as they are now.
    async fn answer_ebay_order(&self, id: &str, answer: &EbayOrderAnswer<'_>) -> Result<EbayConnection, ApiError>;
    /// Start consent, again for `connection` or for a new one: eBay's authorization address.
    async fn start_ebay(&self, connection: Option<&str>, publication: bool) -> Result<String, ApiError>;
    /// eBay's answer to consent: the connection it committed.
    async fn ebay_callback(&self, state: &str, code: &str) -> Result<Option<String>, ApiError>;
    /// eBay's answer that consent was declined: the state is used up.
    async fn ebay_declined(&self, state: &str) -> Result<(), ApiError>;
    /// Connection `id`'s seller setup and eBay's lists, read with the connection's credential.
    async fn ebay_setup(&self, id: &str) -> Result<EbaySetup, ApiError>;
    /// Save a selection for connection `id`, which activates it.
    async fn select_ebay_setup(&self, id: &str, command: &EbaySetupCommand) -> Result<EbaySetupSaved, ApiError>;
    /// The seller's active storage locations, the first 200, as marketplace reads them for pairing.
    async fn setup_locations(&self) -> Result<Vec<SetupLocation>, ApiError>;
}

impl EbayCalls for Caller<'_> {
    async fn ebay_consent(&self, publication: bool) -> Result<EbayConsent, ApiError> {
        self.read(&format!("{EBAY}/consent?publication={publication}"), CHANNELS).await
    }

    async fn ebay_connection(&self, id: &str) -> Result<Option<EbayConnection>, ApiError> {
        self.read(&format!("{EBAY}/connections/{}", segment(id)), CHANNELS).await
    }

    async fn answer_ebay_order(&self, id: &str, answer: &EbayOrderAnswer<'_>) -> Result<EbayConnection, ApiError> {
        let path = format!("{EBAY}/connections/{}/orders/checked", segment(id));
        Ok(self.write(self.request(Method::POST, &path, CHANNELS).json(answer)).await?.0)
    }

    async fn start_ebay(&self, connection: Option<&str>, publication: bool) -> Result<String, ApiError> {
        let body = serde_json::json!({ "connectionId": connection, "publication": publication });
        let (started, _) =
            self.write::<EbayStarted>(self.request(Method::POST, &format!("{EBAY}/start"), CHANNELS).json(&body)).await?;
        Ok(started.authorization_url)
    }

    async fn ebay_callback(&self, state: &str, code: &str) -> Result<Option<String>, ApiError> {
        let body = serde_json::json!({ "state": state, "code": code });
        let req = self.request(Method::POST, &format!("{EBAY}/callback"), CHANNELS).json(&body);
        Ok(self.write::<EbayCallbackAnswer>(req).await?.0.connection_id)
    }

    async fn ebay_declined(&self, state: &str) -> Result<(), ApiError> {
        let body = serde_json::json!({ "state": state });
        let req = self.request(Method::POST, &format!("{EBAY}/declined"), CHANNELS).json(&body);
        self.write::<serde::de::IgnoredAny>(req).await.map(|_| ())
    }

    async fn ebay_setup(&self, id: &str) -> Result<EbaySetup, ApiError> {
        self.read(&format!("{EBAY}/connections/{}/setup", segment(id)), CHANNELS).await
    }

    async fn select_ebay_setup(&self, id: &str, command: &EbaySetupCommand) -> Result<EbaySetupSaved, ApiError> {
        let req = self.request(Method::POST, &format!("{EBAY}/connections/{}/setup", segment(id)), CHANNELS).json(command);
        Ok(self.write::<EbaySetupSaved>(req).await?.0)
    }

    async fn setup_locations(&self) -> Result<Vec<SetupLocation>, ApiError> {
        let list: SetupLocations = self.read(LOCATIONS, INVENTORY).await?;
        Ok(list.items)
    }
}

/// The channel screens' calls.
pub trait ChannelCalls {
    async fn inventory_sync_holds(&self) -> Result<Vec<InventorySyncHold>, ApiError>;
    /// A page of connections, of one status (`None`: Channels' default, every one not
    /// disconnected), from `cursor`.
    async fn channel_connections(&self, status: Option<&str>, cursor: Option<&str>) -> Result<ChannelConnectionPage, ApiError>;
    async fn channel_connection(&self, id: &str) -> Result<ChannelConnection, ApiError>;
    async fn market_coverage(&self, id: &str) -> Result<MarketCoverage, ApiError>;
    /// A TCGplayer connection's automatic-sales switch and its order reads (`orders.view`).
    async fn automatic_sales(&self, id: &str) -> Result<AutomaticSales, ApiError>;
    /// Turn automatic sales on or off (`orders.manage`): the committed switch, read again.
    async fn set_automatic_sales(&self, id: &str, enabled: bool) -> Result<AutomaticSales, ApiError>;
    async fn listing_differences(&self, id: &str) -> Result<ListingDifferences, ApiError>;
    /// Answer the differences `keys` names (`channels.manage`): `restore` sends Chase Sets' values,
    /// `keep` leaves the channel's.
    async fn settle_listing_differences(&self, id: &str, decision: &str, keys: &[String])
    -> Result<SettledDifferences, ApiError>;
    /// The seller's answer for one order to check (`orders.manage`): `handled`, or `record` to take
    /// a sale made while stock was being read out of stock. The switch's state, read again.
    async fn answer_order(&self, id: &str, order_number: &str, outcome: &str) -> Result<AutomaticSales, ApiError>;
    /// A connection's browser-extension pairing (`channels.manage`).
    async fn connector_pairing(&self, id: &str) -> Result<ConnectorPairing, ApiError>;
    /// Open a ten-minute request for the seller's extension to pair with a connection
    /// (`channels.manage`; Channels refuses one that is not active or paused). It replaces an
    /// earlier request, a pairing that is no longer live or one whose grantor has left the account,
    /// and Channels refuses it with 409 while someone on the account has the extension paired.
    async fn request_connector_pairing(&self, id: &str) -> Result<PairingRequest, ApiError>;
    /// End the pairing the seller was shown (`channels.manage`). Channels does nothing when it has
    /// already ended, and refuses with 409 when another pairing has taken its place.
    async fn unpair_connector(&self, id: &str, pairing_id: &str, revision: u64) -> Result<(), ApiError>;
    /// The providers this seller may connect in this deployment's environment (none without
    /// `channels.manage`).
    async fn channel_providers(&self) -> Result<Vec<ChannelProvider>, ApiError>;
    /// Connect a provider: the new connection, pending setup.
    async fn connect_channel(&self, provider: &str) -> Result<(ChannelConnection, Option<Receipt>), ApiError>;
    /// `pause`, `resume` or `disconnect` a connection.
    async fn channel_command(&self, id: &str, command: &str) -> Result<(ChannelConnection, Option<Receipt>), ApiError>;
    /// Activate a connection pending setup on the storage locations `locations`.
    async fn activate_channel(&self, id: &str, locations: &[String]) -> Result<(ChannelConnection, Option<Receipt>), ApiError>;
    async fn channel_publications(&self) -> Result<Vec<ChannelPublicationSummary>, ApiError>;
    /// A connection's publication, its mappings to review from `cursor`.
    async fn channel_publication(&self, id: &str, cursor: Option<&str>) -> Result<ChannelPublication, ApiError>;
    /// Replace a connection's publication settings, made at the configuration version `expected`.
    async fn replace_publication_settings(
        &self,
        id: &str,
        settings: &PublicationSettings,
        expected: u64,
    ) -> Result<ChannelCommandAnswer, ApiError>;
    async fn replace_shipped_message_settings(
        &self,
        id: &str,
        settings: &ShippedMessageSettings,
        expected: u64,
    ) -> Result<ChannelCommandAnswer, ApiError>;
    /// Decide a mapping, made at the configuration version `expected`.
    async fn decide_channel_mapping(
        &self,
        id: &str,
        decision: &MappingDecision<'_>,
        expected: u64,
    ) -> Result<ChannelCommandAnswer, ApiError>;
}

impl ChannelCalls for Caller<'_> {
    async fn inventory_sync_holds(&self) -> Result<Vec<InventorySyncHold>, ApiError> {
        Ok(self.read::<InventorySyncHolds>(&format!("{CHANNEL_CONNECTIONS}/sync/holds"), CHANNELS).await?.items)
    }

    async fn channel_connections(&self, status: Option<&str>, cursor: Option<&str>) -> Result<ChannelConnectionPage, ApiError> {
        let mut query = Vec::new();
        if let Some(cursor) = cursor {
            query.push(format!("cursor={}", segment(cursor)));
        }
        if let Some(status) = status {
            query.push(format!("status={}", segment(status)));
        }
        let path =
            if query.is_empty() { CHANNEL_CONNECTIONS.to_owned() } else { format!("{CHANNEL_CONNECTIONS}?{}", query.join("&")) };
        self.read(&path, CHANNELS).await
    }

    async fn channel_connection(&self, id: &str) -> Result<ChannelConnection, ApiError> {
        self.read(&format!("{CHANNEL_CONNECTIONS}/{}", segment(id)), CHANNELS).await
    }

    async fn market_coverage(&self, id: &str) -> Result<MarketCoverage, ApiError> {
        self.read(&format!("{CHANNEL_CONNECTIONS}/{}/market-coverage", segment(id)), CHANNELS).await
    }

    async fn automatic_sales(&self, id: &str) -> Result<AutomaticSales, ApiError> {
        self.read(&format!("{CHANNEL_CONNECTIONS}/{}/automatic-sales", segment(id)), CHANNELS).await
    }

    async fn set_automatic_sales(&self, id: &str, enabled: bool) -> Result<AutomaticSales, ApiError> {
        let body = serde_json::json!({ "enabled": enabled });
        let path = format!("{CHANNEL_CONNECTIONS}/{}/automatic-sales", segment(id));
        Ok(self.write(self.request(Method::POST, &path, CHANNELS).json(&body)).await?.0)
    }

    async fn listing_differences(&self, id: &str) -> Result<ListingDifferences, ApiError> {
        self.read(&format!("{CHANNEL_CONNECTIONS}/{}/listing-differences", segment(id)), CHANNELS).await
    }

    async fn settle_listing_differences(
        &self,
        id: &str,
        decision: &str,
        keys: &[String],
    ) -> Result<SettledDifferences, ApiError> {
        let body = serde_json::json!({ "decision": decision, "keys": keys });
        let path = format!("{CHANNEL_CONNECTIONS}/{}/listing-differences", segment(id));
        Ok(self.write(self.request(Method::POST, &path, CHANNELS).json(&body)).await?.0)
    }

    async fn answer_order(&self, id: &str, order_number: &str, outcome: &str) -> Result<AutomaticSales, ApiError> {
        let body = serde_json::json!({ "orderNumber": order_number, "outcome": outcome });
        let path = format!("{CHANNEL_CONNECTIONS}/{}/orders-to-check", segment(id));
        Ok(self.write(self.request(Method::POST, &path, CHANNELS).json(&body)).await?.0)
    }

    async fn connector_pairing(&self, id: &str) -> Result<ConnectorPairing, ApiError> {
        self.read(&format!("{CHANNEL_CONNECTIONS}/{}/connector-pairing", segment(id)), CHANNELS).await
    }

    async fn request_connector_pairing(&self, id: &str) -> Result<PairingRequest, ApiError> {
        // Channels refuses with 409, under the connection's lock, while someone on the account has
        // the extension paired.
        let path = format!("{CHANNEL_CONNECTIONS}/{}/connector-pairing/code", segment(id));
        let body = serde_json::json!({ "keepPaired": true });
        Ok(self.write(self.request(Method::POST, &path, CHANNELS).json(&body)).await?.0)
    }

    async fn unpair_connector(&self, id: &str, pairing_id: &str, revision: u64) -> Result<(), ApiError> {
        let path = format!("{CHANNEL_CONNECTIONS}/{}/connector-pairing/unpair", segment(id));
        let body = serde_json::json!({ "pairingId": pairing_id, "revision": revision });
        self.write::<serde::de::IgnoredAny>(self.request(Method::POST, &path, CHANNELS).json(&body)).await?;
        Ok(())
    }

    async fn channel_providers(&self) -> Result<Vec<ChannelProvider>, ApiError> {
        Ok(self.read::<ChannelProviderList>(&format!("{CHANNEL_CONNECTIONS}/providers"), CHANNELS).await?.items)
    }

    async fn connect_channel(&self, provider: &str) -> Result<(ChannelConnection, Option<Receipt>), ApiError> {
        let body = serde_json::json!({ "providerKey": provider });
        self.write(self.request(Method::POST, CHANNEL_CONNECTIONS, CHANNELS).json(&body)).await
    }

    async fn channel_command(&self, id: &str, command: &str) -> Result<(ChannelConnection, Option<Receipt>), ApiError> {
        // Pause, Resume and Disconnect take no body (Channels refuses one).
        self.write(self.request(Method::POST, &format!("{CHANNEL_CONNECTIONS}/{}/{command}", segment(id)), CHANNELS)).await
    }

    async fn activate_channel(&self, id: &str, locations: &[String]) -> Result<(ChannelConnection, Option<Receipt>), ApiError> {
        let body = serde_json::json!({ "storageLocationIds": locations });
        self.write(self.request(Method::POST, &format!("{CHANNEL_CONNECTIONS}/{}/activate", segment(id)), CHANNELS).json(&body))
            .await
    }

    async fn channel_publications(&self) -> Result<Vec<ChannelPublicationSummary>, ApiError> {
        Ok(self.read::<ChannelPublicationList>(CHANNEL_PUBLICATION, CHANNELS).await?.items)
    }

    async fn channel_publication(&self, id: &str, cursor: Option<&str>) -> Result<ChannelPublication, ApiError> {
        let query = cursor.map(|c| format!("?cursor={}", segment(c))).unwrap_or_default();
        self.read(&format!("{CHANNEL_PUBLICATION}/{}{query}", segment(id)), CHANNELS).await
    }

    async fn replace_publication_settings(
        &self,
        id: &str,
        settings: &PublicationSettings,
        expected: u64,
    ) -> Result<ChannelCommandAnswer, ApiError> {
        let body = serde_json::json!({ "settings": settings, "expectedStreamVersion": expected });
        let path = format!("{CHANNEL_PUBLICATION}/{}/settings", segment(id));
        Ok(self.write(self.request(Method::PUT, &path, CHANNELS).json(&body)).await?.0)
    }

    async fn replace_shipped_message_settings(
        &self,
        id: &str,
        settings: &ShippedMessageSettings,
        expected: u64,
    ) -> Result<ChannelCommandAnswer, ApiError> {
        let body = serde_json::json!({ "shippedMessage": { "enabled": settings.enabled, "template": settings.template }, "expectedStreamVersion": expected });
        let path = format!("{CHANNEL_PUBLICATION}/{}/shipped-message", segment(id));
        Ok(self.write(self.request(Method::PUT, &path, CHANNELS).json(&body)).await?.0)
    }

    async fn decide_channel_mapping(
        &self,
        id: &str,
        decision: &MappingDecision<'_>,
        expected: u64,
    ) -> Result<ChannelCommandAnswer, ApiError> {
        let body = serde_json::json!({
            "decision": decision.decision,
            "targetKey": decision.target_key,
            "expectedStreamVersion": expected,
        });
        let path = format!(
            "{CHANNEL_PUBLICATION}/{}/mappings/{}/{}/decision",
            segment(id),
            segment(decision.dimension),
            segment(decision.source_key)
        );
        Ok(self.write(self.request(Method::POST, &path, CHANNELS).json(&body)).await?.0)
    }
}
/// A connection's manual TCGplayer sync as Channels answers it (`ManualSyncPanel`): which actions
/// the run allows now is Channels' answer (`actions`), not the page's.
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ManualSyncPanel {
    pub inbound_coverage: InboundCoverage,
    pub run: Option<SyncRun>,
    /// `compose`, `download`, `retry-clamp`, `record-upload-attempt`,
    /// `record-validation-cancellation`, `release`, `ingest-live`, `ingest-staged`, `verify`, `resume-listings`.
    pub actions: Vec<String>,
    /// A sync that is over still holds listings paused here.
    pub listings_paused: bool,
    pub requested_listing_count: u64,
    pub composed_listing_count: u64,
    /// `ready`, `unknown` or `recovery`.
    pub attention_reason: Option<String>,
    pub verification_candidate: Option<VerificationCandidate>,
    /// The server-derived seller-facing state for connector Staged imports.
    pub staged_status: Option<SellerStagedStatus>,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", default)]
pub struct SellerStagedStatus {
    /// `staged-applied`, `moving-live` or `held`.
    pub kind: String,
    pub holds: Vec<SellerStagedHold>,
    /// `none`, `reconnect`, `sign-in`, `review-listings` or `review-staged`.
    pub action: String,
    pub recovery_url: Option<String>,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", default)]
pub struct SellerStagedHold {
    pub reason: String,
    pub held_listings: u64,
    pub summary: String,
    pub next_action: String,
    pub reconnect_id: Option<String>,
    pub review_listings: bool,
}

impl ManualSyncPanel {
    pub fn allows(&self, action: &str) -> bool {
        self.actions.iter().any(|a| a == action)
    }
}

/// Whether a paired connector authorizes inbound data (`live`), and why not (`dark`).
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct InboundCoverage {
    pub state: String,
    pub reason: Option<String>,
}

/// The connection's latest manual run (`ChannelSyncRun`), the fields the panel shows.
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct SyncRun {
    pub run_id: String,
    pub revision: u64,
    pub state: String,
    pub lease_expires_at: String,
    pub upload_attempted_at: Option<String>,
}

/// The Staged snapshot a run awaiting verification is checked against.
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct VerificationCandidate {
    pub snapshot_id: String,
    pub parsed_row_count: u64,
    pub captured_at: String,
}

/// What an export's ingest found (`ManualSyncIngestReceipt`).
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct IngestReceipt {
    /// `live` or `staged`.
    pub surface: String,
    pub probe: IngestProbe,
    pub outcome: IngestOutcome,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct IngestProbe {
    pub file_name: String,
}

/// `ingested` with how many rows were read, or `refused` with Channels' reason.
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct IngestOutcome {
    pub kind: String,
    pub parsed_row_count: Option<u64>,
    pub reason: Option<String>,
}

/// What the seller read off TCGplayer's import, for Verify.
pub struct ImportSummary<'a> {
    pub file_name: &'a str,
    pub date_imported_text: &'a str,
    pub number_of_products: u64,
}

/// A run's write: which run, at which revision.
#[derive(Clone, Copy)]
pub struct RunAt<'a> {
    pub run_id: &'a str,
    pub revision: u64,
}

/// Now, as `new Date().toISOString()` writes it.
pub fn instant_now() -> String {
    use time::format_description::well_known::Rfc3339;
    let now = time::OffsetDateTime::now_utc();
    let now = now.replace_millisecond(now.millisecond()).unwrap_or(now);
    now.format(&Rfc3339).unwrap_or_default()
}

/// The manual sync panel's calls (Channels' `manual-sync` routes).
pub trait ManualSyncCalls {
    async fn manual_sync(&self, id: &str) -> Result<ManualSyncPanel, ApiError>;
    /// Compose a Staged batch from the claimed publication work.
    async fn compose_manual_sync(&self, id: &str) -> Result<(), ApiError>;
    /// Put back on sale what earlier syncs left paused: the panel after it, which says if any still are.
    async fn resume_paused_listings(&self, id: &str) -> Result<ManualSyncPanel, ApiError>;
    /// A run's bodiless write: `retry-clamp`, `release` or `validation-cancelled`.
    async fn manual_sync_step(&self, id: &str, run: RunAt<'_>, step: &str) -> Result<(), ApiError>;
    async fn record_upload_attempt(&self, id: &str, run: RunAt<'_>, file_name: &str) -> Result<(), ApiError>;
    async fn verify_manual_sync(
        &self,
        id: &str,
        run: RunAt<'_>,
        snapshot: &str,
        summary: &ImportSummary<'_>,
    ) -> Result<(), ApiError>;
    /// Ingest a TCGplayer export of `surface` (`live` or `staged`).
    async fn ingest_export(
        &self,
        id: &str,
        surface: &str,
        file_name: &str,
        bytes: bytes::Bytes,
    ) -> Result<IngestReceipt, ApiError>;
    /// Claim the composed run and its Staged CSV, as Channels sends it.
    async fn download_manual_sync(&self, id: &str, run: RunAt<'_>) -> Result<reqwest::Response, ApiError>;
}

fn manual_sync_path(id: &str) -> String {
    format!("{CHANNEL_CONNECTIONS}/{}/manual-sync", segment(id))
}

fn run_path(id: &str, run: RunAt<'_>, step: &str) -> String {
    format!("{}/runs/{}/{step}", manual_sync_path(id), segment(run.run_id))
}

impl ManualSyncCalls for Caller<'_> {
    async fn manual_sync(&self, id: &str) -> Result<ManualSyncPanel, ApiError> {
        self.read(&manual_sync_path(id), CHANNELS).await
    }

    async fn compose_manual_sync(&self, id: &str) -> Result<(), ApiError> {
        let path = format!("{}/compose", manual_sync_path(id));
        self.write::<serde_json::Value>(self.request(Method::POST, &path, CHANNELS)).await.map(|_| ())
    }

    async fn resume_paused_listings(&self, id: &str) -> Result<ManualSyncPanel, ApiError> {
        let path = format!("{}/resume-listings", manual_sync_path(id));
        Ok(self.write(self.request(Method::POST, &path, CHANNELS)).await?.0)
    }

    async fn manual_sync_step(&self, id: &str, run: RunAt<'_>, step: &str) -> Result<(), ApiError> {
        let path = format!("{}?expectedRevision={}", run_path(id, run, step), run.revision);
        self.write::<serde_json::Value>(self.request(Method::POST, &path, CHANNELS)).await.map(|_| ())
    }

    async fn record_upload_attempt(&self, id: &str, run: RunAt<'_>, file_name: &str) -> Result<(), ApiError> {
        let body = serde_json::json!({
            "expectedRevision": run.revision,
            "uploadAttemptedAt": instant_now(),
            "fileName": file_name,
        });
        let req = self.request(Method::POST, &run_path(id, run, "upload-attempt"), CHANNELS).json(&body);
        self.write::<serde_json::Value>(req).await.map(|_| ())
    }

    async fn verify_manual_sync(
        &self,
        id: &str,
        run: RunAt<'_>,
        snapshot: &str,
        summary: &ImportSummary<'_>,
    ) -> Result<(), ApiError> {
        let body = serde_json::json!({
            "expectedRevision": run.revision,
            "verificationSnapshotId": snapshot,
            "importSummary": {
                "fileName": summary.file_name,
                "dateImportedText": summary.date_imported_text,
                "numberOfProducts": summary.number_of_products,
                "recordedAt": instant_now(),
            },
        });
        let req = self.request(Method::POST, &run_path(id, run, "verify"), CHANNELS).json(&body);
        self.write::<serde_json::Value>(req).await.map(|_| ())
    }

    async fn ingest_export(
        &self,
        id: &str,
        surface: &str,
        file_name: &str,
        bytes: bytes::Bytes,
    ) -> Result<IngestReceipt, ApiError> {
        let part = reqwest::multipart::Part::stream(bytes)
            .file_name(file_name.to_owned())
            .mime_str("text/csv")
            .map_err(ApiError::Transport)?;
        let form = reqwest::multipart::Form::new().part("export", part);
        let path = format!("{}/ingest?surface={}", manual_sync_path(id), segment(surface));
        let req = self
            .request(Method::POST, &path, CHANNELS)
            .header("x-channel-export-captured-at", instant_now())
            .timeout(UPLOAD_TIMEOUT)
            .multipart(form);
        Ok(self.write(req).await?.0)
    }

    async fn download_manual_sync(&self, id: &str, run: RunAt<'_>) -> Result<reqwest::Response, ApiError> {
        let path = format!("{}?expectedRevision={}", run_path(id, run, "download"), run.revision);
        let res = self.request(Method::POST, &path, CHANNELS).send().await?;
        if res.status().is_success() {
            return Ok(res);
        }
        let status = StatusCode::from_u16(res.status().as_u16()).unwrap_or(StatusCode::BAD_GATEWAY);
        let body: serde_json::Value = res.json().await.unwrap_or_default();
        let code = body["error"]["code"].as_str().map(str::to_owned);
        Err(ApiError::Status { status, message: code.clone().unwrap_or_default(), code })
    }
}

/// Only the buyer-facing fields of MarketplaceItemListing, never seller readiness or raw uploads.
#[derive(Debug, Deserialize)]
pub struct PublicEvidence {
    listing_id: String,
    product_id: String,
    catalog_catalog_item_id: String,
    listing_stream_version: Option<u64>,
    selected_options: Vec<Selected>,
    status: String,
    pub visible_quantity: u64,
    pub graded_card: Option<GradedCard>,
    pub public_gallery: Vec<GalleryImage>,
}

impl Listing {
    /// The product read is bounded. Missing, delayed or stale rows say nothing about
    /// the existence of photos. In particular never substitute the cheapest row.
    pub async fn load_evidence(&mut self, caller: &Caller<'_>) {
        self.evidence = None;
        if self.status != "active"
            || self.listing_stream_version.unwrap_or(0) == 0
            || self.listing_id.is_empty()
            || self.catalog_catalog_item_id.is_empty()
            || matches!(self.product_id.as_str(), "" | "." | "..")
            || self.visible_quantity.or(self.quantity_cap).unwrap_or(0) == 0
        {
            return;
        }
        let path =
            format!("/api/marketplace/products/{}/listings?listingId={}", segment(&self.product_id), segment(&self.listing_id));
        let read = caller.read::<Items<PublicEvidence>>(&path, MARKETPLACE);
        let Ok(Ok(rows)) = tokio::time::timeout(std::time::Duration::from_millis(750), read).await else {
            tracing::warn!("the public listing evidence read did not complete");
            return;
        };
        self.attach_evidence(rows.items);
    }

    fn attach_evidence(&mut self, rows: Vec<PublicEvidence>) {
        let mut candidates = rows.into_iter().filter(|row| row.listing_id == self.listing_id);
        let Some(row) = candidates.next() else { return };
        if candidates.next().is_none()
            && row.status == "active"
            && row.visible_quantity > 0
            && row.product_id == self.product_id
            && row.catalog_catalog_item_id == self.catalog_catalog_item_id
            && row.listing_stream_version == self.listing_stream_version
            && row.selected_options == self.selected_options
            && row.graded_card == self.graded_card
        {
            self.evidence = Some(std::sync::Arc::new(row));
        }
    }
}

/// The seller's proceeds turnaround (`GET /api/inventory/turnaround`, Inventory's
/// `TurnaroundSummary`). Money is integer cents as text; Inventory attributes it, the page only
/// shows it.
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Turnaround {
    pub currencies: Vec<TurnaroundCurrency>,
    pub sales_without_price: u64,
    /// Lots without an actual paid cost, a currency or a purchase date.
    pub lots_not_attributable: u64,
}

/// One currency's attribution (`TurnaroundReport`).
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct TurnaroundCurrency {
    pub currency_code: String,
    pub waiting_cents: String,
    pub in_lots_unpublished_cents: String,
    pub published_cents: String,
    pub untimed_cents: String,
    pub sales: TurnaroundSales,
    pub lots: TurnaroundLots,
    pub publication: TurnaroundPublication,
    pub hops: TurnaroundHops,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct TurnaroundSales {
    pub total: u64,
    pub with_amount: u64,
    pub timed: u64,
    pub fees_known: u64,
    /// Priced sales whose channel sent no fee; their proceeds are before fees.
    pub fees_not_reported: u64,
    /// Priced sales with one fee for a partly refused line that could not be split; before fees.
    pub fees_not_allocated: u64,
    /// Sold units Inventory refused as already out of stock; they carry no proceeds.
    pub refused_units: u64,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct TurnaroundLots {
    pub total: u64,
    pub usable: u64,
    pub seller_supplied: u64,
    pub import_supplied: u64,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct TurnaroundPublication {
    pub funded_lots: u64,
    pub published_lots: u64,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct TurnaroundHops {
    pub sale_to_receipt: TurnaroundHop,
    pub receipt_to_publication: TurnaroundHop,
    pub sale_to_publication: TurnaroundHop,
}

/// A hop's cents-weighted median; `None` only when no attributed cents cover it.
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct TurnaroundHop {
    pub median_days: Option<f64>,
    pub observations: u64,
}

const TURNAROUND: &str = "/api/inventory/turnaround";

/// The proceeds turnaround read.
pub trait TurnaroundCalls {
    async fn turnaround(&self) -> Result<Turnaround, ApiError>;
}

impl TurnaroundCalls for Caller<'_> {
    async fn turnaround(&self) -> Result<Turnaround, ApiError> {
        self.read(TURNAROUND, INVENTORY).await
    }
}
