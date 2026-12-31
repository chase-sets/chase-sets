//! Records a sale a seller made on another channel, as Inventory's
//! `createInventoryExternalChannelSaleRuntime` does: once for each sale key, out
//! of what the active holds leave, with the rest written down as a shortfall.
//! Records also that the channel cancelled such a sale, as its
//! `cancelExternalChannelSale` does. The jobs that read a channel's orders call it. It has no lease or checkpoint
//! of its own. See the README for where it differs.
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use chase_sets_inventory_order_reservation_runner::stock::Held;
use chase_sets_projection_runner::{
    Fact, js,
    time::{self, Parsed},
};
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};

#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(test)]
mod tests;

const RECORDED: &str = "inventory.external-channel-sale.recorded";
const CANCELLED: &str = "inventory.external-channel-sale.cancelled";
const ADJUSTED: &str = "inventory.item.adjusted";
const CLAIMED: &str = "inventory.item.stock-authority-claimed";
const COLLIDED: &str = "inventory.hold-collision-recorded";

const REASON: &str = "External channel sale";
const REASON_CODE: &str = "sold-external-channel";
const MODE: &str = "protect-orders";
const POLICY: &str = "https://github.com/chase-sets/chase-sets/issues/7354#issuecomment-5381318708";
const POLICY_REVISION: u32 = 1;
/// The most orders a sale may name as protected.
const ORDERS: usize = 10_000;

/// An event to append.
type Decision = (&'static str, Value);

/// A command as `normalizeExternalChannelSaleCommand` returns it.
#[derive(Clone, Debug, PartialEq)]
pub struct Command {
    /// What identifies the sale and is stored of it.
    given: Map<String, Value>,
    /// The listing the channel sold it from. Only the stock change names it, so a
    /// retry that names another one, or none, is the same sale.
    listing: Option<String>,
}

impl Command {
    /// None is a command the incumbent refuses.
    pub fn read(command: &Value) -> Option<Self> {
        let mut command = command.as_object()?.clone();
        for (name, value) in &mut command {
            let sound = match name.as_str() {
                "saleKey" => sale_key(value),
                "requestedQuantity" => value
                    .as_i64()
                    .is_some_and(|units| (1..=i64::from(i32::MAX)).contains(&units)),
                "accountId"
                | "inventoryItemId"
                | "storageLocationId"
                | "connectionAuditReference"
                | "listingId" => value.as_str().is_some_and(reference),
                "unitPriceAmount" | "shippingCollectedAmount" | "channelFeeAmount" => {
                    value.as_str().is_some_and(amount)
                }
                "currencyCode" => value.as_str().is_some_and(|code| {
                    code.len() == 3 && code.bytes().all(|c| c.is_ascii_uppercase())
                }),
                "soldAt" => {
                    *value = instant(value.as_str()?)?.into();
                    true
                }
                _ => false,
            };
            if !sound {
                return None;
            }
        }
        let has = |name: &&str| command.contains_key(*name);
        let required = [
            "accountId",
            "inventoryItemId",
            "storageLocationId",
            "saleKey",
            "requestedQuantity",
        ];
        let amounts = [
            "unitPriceAmount",
            "shippingCollectedAmount",
            "channelFeeAmount",
        ];
        let whole = required.iter().all(has) && (has(&"currencyCode") || !amounts.iter().any(has));
        if !whole {
            return None;
        }
        let listing = command.remove("listingId");
        let listing = listing.and_then(|id| id.as_str().map(str::to_owned));
        Some(Self {
            given: command,
            listing,
        })
    }

    pub fn account(&self) -> &str {
        self.text("accountId")
    }

    pub fn item(&self) -> &str {
        self.text("inventoryItemId")
    }

    pub fn location(&self) -> &str {
        self.text("storageLocationId")
    }

    fn text(&self, name: &str) -> &str {
        self.given[name].as_str().unwrap_or_default()
    }

    fn units(&self) -> i64 {
        self.given["requestedQuantity"].as_i64().unwrap_or_default()
    }

    /// `externalChannelSaleStreamId`.
    pub fn stream(&self) -> String {
        sale_stream(&self.given["saleKey"])
    }

    /// `externalChannelSaleCommandFingerprint`: the digest of a text whose
    /// members keep the order the incumbent writes them in.
    pub fn fingerprint(&self) -> String {
        let mut text = String::from(r#"{"saleKeyVersion":"v1""#);
        for name in [
            "accountId",
            "inventoryItemId",
            "storageLocationId",
            "requestedQuantity",
            "unitPriceAmount",
            "currencyCode",
            "soldAt",
            "shippingCollectedAmount",
            "channelFeeAmount",
        ] {
            let value = match self.given.get(name) {
                Some(value) => js::stringify(value),
                // A currency without a price is written beside a null one.
                None if name == "unitPriceAmount" && self.given.contains_key("currencyCode") => {
                    "null".into()
                }
                None => continue,
            };
            text.push_str(&format!(r#","{name}":{value}"#));
        }
        text.push_str(&format!(
            r#","collisionMode":"{MODE}","collisionPolicyRef":"{POLICY}","collisionPolicyRevision":{POLICY_REVISION},"reasonCode":"{REASON_CODE}"}}"#
        ));
        let digest = Sha256::digest(text);
        digest.iter().map(|byte| format!("{byte:02x}")).collect()
    }

    /// `externalChannelSaleShortfallKey`.
    fn shortfall(&self) -> String {
        let mut bytes = b"ExternalChannelSaleShortfall/v1".to_vec();
        bytes.extend(key_bytes(&self.given["saleKey"]));
        bytes.extend(POLICY_REVISION.to_be_bytes());
        bytes.extend(self.fingerprint().into_bytes());
        format!("inventory.sale-shortfall-v1-{}", digest(&bytes))
    }

    /// What it takes of an item with `total` units and these active holds, which
    /// keep `held` of them: `planInventoryHoldCollision` when orders are
    /// protected.
    fn take<'h>(&self, total: i64, held: i64, holds: &'h [Held]) -> Taken<'h> {
        let (requested, available) = (self.units(), total - held);
        let applied = requested.min(available);
        let mut orders = Vec::new();
        if applied < requested {
            let of_order = |hold: &'h Held| Some((hold, hold.order.as_ref()?));
            orders.extend(holds.iter().filter_map(of_order));
            orders.sort_by(|(a, _), (b, _)| (a.since, &a.id).cmp(&(b.since, &b.id)));
        }
        Taken {
            total,
            held,
            applied,
            refused: requested - applied,
            orders,
        }
    }

    /// The item's event: the units that left or, when it had none to give, the
    /// claim that still moves its stream, so no hold can take the same stock.
    fn item_event(&self, taken: &Taken<'_>) -> Decision {
        let item = self.item();
        if taken.applied == 0 {
            let claim = json!({
                "itemId": item, "authorityRef": format!("collision:{item}"),
                "operation": "stock-reduction", "quantity": self.units(),
            });
            return (CLAIMED, claim);
        }
        let mut adjusted = json!({
            "itemId": item, "quantityDelta": -taken.applied, "reason": REASON,
            "reasonCode": REASON_CODE, "sourceRef": null,
        });
        if let Some(listing) = &self.listing {
            let mut sale = json!({ "saleId": self.stream(), "listingId": listing });
            if let Some(at) = self.given.get("soldAt") {
                sale["soldAt"] = at.clone();
            }
            adjusted["channelSale"] = sale;
        }
        (ADJUSTED, adjusted)
    }

    /// The collision's event, when the holds left too little.
    fn collision(&self, id: &str, at: &str, taken: &Taken<'_>) -> Option<Decision> {
        let orders = taken.orders.iter().map(|(hold, [order, request])| {
            json!({
                "holdId": hold.id, "orderId": order, "reservationRequestId": request,
                "quantity": hold.quantity, "disposition": "protected",
            })
        });
        (taken.refused > 0).then(|| {
            let collision = json!({
                "collisionId": id, "accountId": self.account(), "itemId": self.item(),
                "storageLocationId": self.location(), "reason": REASON, "mode": MODE,
                "authorizedByRole": null, "requestedQuantity": self.units(),
                "appliedQuantity": taken.applied, "refusedQuantity": taken.refused,
                "heldQuantity": taken.held, "availableQuantity": taken.applied,
                "releasedHoldQuantity": 0, "totalQuantityBefore": taken.total,
                "totalQuantityAfter": taken.total - taken.applied,
                "affectedOrders": orders.collect::<Vec<_>>(), "recordedAt": at,
            });
            (COLLIDED, collision)
        })
    }

    /// The sale as it is committed. `adjustment` is the item event that took
    /// something, and `orders` the protected ones.
    fn sale(
        &self,
        id: &str,
        at: &str,
        applied: i64,
        adjustment: Option<&str>,
        orders: &[String],
    ) -> Value {
        let refused = self.units() - applied;
        json!({
            "saleKey": self.given["saleKey"], "saleStreamId": self.stream(), "saleEventId": id,
            "accountId": self.account(), "inventoryItemId": self.item(),
            "storageLocationId": self.location(), "requestedQuantity": self.units(),
            "appliedQuantity": applied, "refusedQuantity": refused,
            "protectedOrderIds": orders, "collisionPolicyRef": POLICY,
            "collisionPolicyRevision": POLICY_REVISION,
            "inventoryAdjustmentEventId": adjustment,
            "saleShortfallKey": (refused > 0).then(|| self.shortfall()), "committedAt": at,
        })
    }

    /// The payload of the event that commits `sale`.
    fn event(&self, sale: &Value) -> Value {
        let mut payload = self.given.clone();
        for (name, value) in [
            ("eventVersion", json!(1)),
            ("commandFingerprint", self.fingerprint().into()),
            ("collisionMode", MODE.into()),
            ("collisionPolicyRef", POLICY.into()),
            ("collisionPolicyRevision", POLICY_REVISION.into()),
            ("reasonCode", REASON_CODE.into()),
            ("result", sale.clone()),
        ] {
            payload.insert(name.into(), value);
        }
        payload.into()
    }

    /// The command a stored sale was recorded with.
    fn stored(event: &Fact) -> Option<Self> {
        let mut stored = event.payload.as_object()?.clone();
        for name in [
            "eventVersion",
            "commandFingerprint",
            "collisionMode",
            "collisionPolicyRef",
            "collisionPolicyRevision",
            "reasonCode",
            "result",
        ] {
            stored.remove(name);
        }
        Self::read(&stored.into())
    }

    /// `rehydrateExternalChannelSale` of a stream that holds something: the sale
    /// it committed for `account`, if that is this command's. None is a stream
    /// that says anything else, which is not told apart from another command's.
    fn committed(&self, history: &[Fact], account: &str) -> Option<Value> {
        let [event] = history else {
            return None;
        };
        let sale = event.payload.get("result")?;
        let stored = Self::stored(event)?;
        let applied = sale.get("appliedQuantity")?.as_i64()?;
        let adjustment = sale.get("inventoryAdjustmentEventId")?.as_str();
        let orders = sale.get("protectedOrderIds")?.as_array()?.iter();
        let orders = orders.map(|id| id.as_str().map(str::to_owned));
        let orders: Vec<String> = orders.collect::<Option<_>>()?;
        let named = |id: &str| id.starts_with("evt_") && reference(id);
        let sound = event.version == 1
            && event.kind == RECORDED
            && stored.account() == account
            && stored.stream() == self.stream()
            && stored.fingerprint() == self.fingerprint()
            && (0..=stored.units()).contains(&applied)
            && adjustment.is_some() == (applied > 0)
            && named(&event.id)
            && adjustment.is_none_or(|id| named(id) && id != event.id)
            && listed(&orders);
        // The rest of it follows from these, so writing it again must give it.
        let again = stored.sale(&event.id, &event.occurred_at, applied, adjustment, &orders);
        (sound && js::identity(&event.payload) == js::identity(&stored.event(&again)))
            .then(|| sale.clone())
    }
}

/// A sale its channel cancelled: `CancelExternalChannelSaleCommand`. It may be one
/// Inventory never recorded.
#[derive(Clone, Debug, PartialEq)]
pub struct Cancellation {
    account: String,
    key: Value,
}

impl Cancellation {
    /// The sale `account` was to have recorded under this key. None is a key the
    /// incumbent refuses.
    pub fn read(account: &str, key: Value) -> Option<Self> {
        (reference(account) && sale_key(&key)).then(|| Self {
            account: account.into(),
            key,
        })
    }

    /// The stream of the sale itself.
    fn sale(&self) -> String {
        sale_stream(&self.key)
    }

    /// `externalChannelSaleCancellationStreamId`.
    pub fn stream(&self) -> String {
        let digest = digest(&key_bytes(&self.key));
        format!("inventory.external-channel-sale-cancellation-v1-{digest}")
    }

    /// The item the sale is of and the event that took it out of stock, or None
    /// when nothing was taken. An error is a history that is no sale of the account.
    fn taken(&self, history: &[Fact]) -> Result<Option<(String, String)>, ()> {
        let Some(event) = history.first() else {
            return Ok(None);
        };
        let command = Command::stored(event).ok_or(())?;
        let sale = command.committed(&history[..1], &self.account).ok_or(())?;
        if event.stream != self.sale() || command.stream() != event.stream {
            return Err(());
        }
        let change = sale["inventoryAdjustmentEventId"].as_str();
        Ok(change.map(|change| (command.item().into(), change.into())))
    }

    /// What Marketplace gives the units back from. `change` is the stock change with
    /// its position, and `listing` the one it names.
    fn event(&self, item: &str, listing: &str, change: (&str, &str)) -> Decision {
        let payload = json!({
            "eventVersion": 1, "saleId": self.sale(), "accountId": self.account,
            "inventoryItemId": item, "listingId": listing,
            "stockChange": { "eventId": change.0, "globalPosition": change.1 },
        });
        (CANCELLED, payload)
    }
}

/// `externalChannelSaleStreamId`.
fn sale_stream(key: &Value) -> String {
    let digest = digest(&key_bytes(key));
    format!("inventory.external-channel-sale-v1-{digest}")
}

/// `externalChannelSaleCanonicalKeyBytes`.
fn key_bytes(key: &Value) -> Vec<u8> {
    let mut bytes = b"ExternalChannelSaleKey/v1".to_vec();
    for part in [
        "providerKey",
        "sellerEnvironmentLineage",
        "orderLineIdentity",
    ] {
        let part = key[part].as_str().unwrap_or_default();
        // At most 256 bytes.
        bytes.extend((part.len() as u32).to_be_bytes());
        bytes.extend(part.as_bytes());
    }
    bytes
}

/// What a sale takes of an item's stock.
#[derive(Debug, PartialEq, Eq)]
struct Taken<'h> {
    total: i64,
    held: i64,
    applied: i64,
    refused: i64,
    /// When some is refused, the order holds that were protected, oldest first.
    orders: Vec<(&'h Held, &'h [String; 2])>,
}

impl Taken<'_> {
    /// `protectedOrderIds`, or none where the incumbent refuses them.
    fn protected(&self) -> Option<Vec<String>> {
        let orders = self.orders.iter().map(|(_, [order, _])| order.clone());
        let mut orders: Vec<String> = orders.collect();
        js::sort(&mut orders);
        orders.dedup();
        listed(&orders).then_some(orders)
    }
}

/// `assertProtectedOrderIds`, for ids each after the one before.
fn listed(orders: &[String]) -> bool {
    let ascending = |pair: &[String]| pair[0].encode_utf16().lt(pair[1].encode_utf16());
    orders.len() <= ORDERS
        && orders.iter().all(|id| reference(id))
        && orders.windows(2).all(ascending)
}

/// `parseExternalChannelSaleKey`.
fn sale_key(key: &Value) -> bool {
    let provider = |text: &str| {
        text.len() <= 64
            && text.starts_with(|c: char| c.is_ascii_lowercase())
            && text
                .bytes()
                .all(|c| matches!(c, b'a'..=b'z' | b'0'..=b'9' | b'-'))
    };
    let member = |name: &str, sound: &dyn Fn(&str) -> bool| key[name].as_str().is_some_and(sound);
    let opaque = |text: &str| text.len() <= 256 && canonical(text);
    key.as_object().is_some_and(|key| key.len() == 4)
        && member("version", &|text| text == "v1")
        && member("providerKey", &provider)
        && member("sellerEnvironmentLineage", &opaque)
        && member("orderLineIdentity", &opaque)
}

/// `isValidReference`.
fn reference(text: &str) -> bool {
    text.chars().count() <= 128 && canonical(text)
}

/// Text in NFC, with something in it, no space around it and no code point the
/// incumbent forbids. A Rust text holds no surrogate, which it forbids too.
fn canonical(text: &str) -> bool {
    let forbidden = |c: char| {
        let code = u32::from(c);
        matches!(code, 0..=0x1f | 0x7f..=0x9f | 0xfdd0..=0xfdef) || code & 0xfffe == 0xfffe
    };
    !text.is_empty()
        && js::trim(text) == text
        && !text.contains(forbidden)
        && unicode_normalization::is_nfc(text)
}

/// `isCanonicalMoneyAmount`.
fn amount(text: &str) -> bool {
    let digits = |text: &str| text.bytes().all(|c| c.is_ascii_digit());
    text.split_once('.').is_some_and(|(whole, cents)| {
        cents.len() == 2
            && digits(cents)
            && (1..=10).contains(&whole.len())
            && digits(whole)
            && (whole == "0" || !whole.starts_with('0'))
    })
}

/// `normalizeRfc3339Instant`: a time with its seconds and zone, and at most a
/// millisecond's precision. A year before 1000 is refused too.
fn instant(text: &str) -> Option<String> {
    let fraction = text.get(19..)?.strip_prefix('.').unwrap_or_default();
    let digits = fraction.bytes().take_while(u8::is_ascii_digit).count();
    if text.as_bytes()[10] != b'T' || text.ends_with('z') || digits > 3 {
        return None;
    }
    match time::parse(text) {
        Parsed::Ms(at) => time::iso(at),
        Parsed::NaN | Parsed::Unknown => None,
    }
}

fn digest(bytes: &[u8]) -> String {
    URL_SAFE_NO_PAD.encode(Sha256::digest(bytes))
}
