//! A line's sale and what the order says of it afterwards.
use crate::record::{Line, Order};
use chase_sets_channels_observation_retry_runner::observation::{self, sha256};
use chase_sets_projection_runner::js;
use serde_json::{Value, json};

/// The line of an outcome that is about the whole order.
pub const WHOLE: &str = "order";

/// How a line is named among its order's outcomes.
pub fn identity(line: &Line<'_>) -> String {
    js::stringify(&json!([line.product, line.sku]))
}

/// `tcgplayerSaleKey`: what Inventory records the line's sale under, once.
pub fn key(account: &str, connection: &str, order: &str, product: &str, sku: &str) -> Value {
    let mut line = observation::Line {
        product,
        sku,
        identity: "",
        quantity: &Value::Null,
        unit_price: "",
    };
    let identity = observation::line_identity(order, &line);
    line.identity = &identity;
    observation::sale_key(account, connection, &line)
}

/// A sale as its line describes it.
#[derive(Debug, Clone, PartialEq)]
pub struct Sale<'v> {
    pub line: Line<'v>,
    pub sku: &'v str,
    /// When it was made, in milliseconds.
    pub sold: i64,
    pub key: Value,
    /// `channelSaleFingerprint` of the key.
    pub fingerprint: String,
    /// What a later read of the line is compared with.
    pub facts: String,
}

impl<'v> Sale<'v> {
    /// None for a line TCGplayer did not identify. `sold_at` is the order's
    /// `soldAt` as `toISOString` renders it.
    pub fn of(
        account: &str,
        connection: &str,
        order: &Order<'_>,
        sold_at: &str,
        line: Line<'v>,
    ) -> Option<Self> {
        let (product, sku) = (line.product?, line.sku?);
        let quantity = Value::from(line.quantity);
        let read = observation::Line {
            product,
            sku,
            identity: "",
            quantity: &quantity,
            unit_price: line.unit_price,
        };
        let key = key(account, connection, order.number, product, sku);
        Some(Self {
            line,
            sku,
            sold: order.sold,
            fingerprint: fingerprint(&key),
            facts: observation::sale_fingerprint(&read, sold_at),
            key,
        })
    }
}

/// The digest of a text whose members keep the order the incumbent writes them
/// in.
fn fingerprint(key: &Value) -> String {
    let members = [
        "version",
        "providerKey",
        "sellerEnvironmentLineage",
        "orderLineIdentity",
    ];
    let members = members.map(|name| format!("\"{name}\":{}", js::stringify(&key[name])));
    sha256(&format!("{{{}}}", members.join(",")))
}

/// `LineOutcome`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Outcome {
    /// The line, or `WHOLE`.
    pub identity: String,
    /// Something is still to be done.
    pub gap: bool,
    /// What the seller is asked about it.
    pub reason: Option<&'static str>,
    pub detail: Option<&'static str>,
}

impl Outcome {
    pub fn sale(identity: impl Into<String>, reason: Option<&'static str>) -> Self {
        Self {
            identity: identity.into(),
            gap: false,
            reason,
            detail: None,
        }
    }

    pub fn gap(identity: impl Into<String>, reason: Option<&'static str>) -> Self {
        Self {
            gap: true,
            ..Self::sale(identity, reason)
        }
    }

    /// As it is stored.
    pub fn stored(&self) -> Value {
        json!({
            "identity": self.identity,
            "state": if self.gap { "gap" } else { "sale" },
            "reason": self.reason,
            "detail": self.detail,
        })
    }
}
