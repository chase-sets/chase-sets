//! What a SKU's link is worked out from and how it keeps the answer, for this job and for the API
//! that a seller answers through.
use crate::{
    resolution::{PRINTING_CONFIRMATION, Resolution, Target, candidate_json},
    selection::{Schema, Unreadable, choices_json, read_choices},
};
use serde_json::{Value, json};

/// `lockChannelSkuFormAssertion`: the statement, unanswered when there was none.
pub const STATE_FORM: &str =
    "INSERT INTO inventory_channel_sku_form_assertions (account_id, provider_key, updated_at)
VALUES ($1, 'tcgplayer', date_trunc('milliseconds', statement_timestamp()))
ON CONFLICT (account_id, provider_key) DO NOTHING";
/// Catalog's references for a SKU: its own, and the item its product maps to.
/// Several printings of a card are listed under one product, so such a SKU means
/// its printing's own active item when Catalog has one.
pub const REFERENCES: &str = "SELECT exact.catalog_item_id AS exact_item,
  exact.selected_options::text AS exact_options, COALESCE(
    (SELECT shared.catalog_item_id FROM inventory_catalog_external_catalog_item_references AS shared
     JOIN inventory_catalog_items AS item ON item.catalog_item_id = shared.catalog_item_id
     WHERE shared.provider_key = 'tcgplayer'
       AND shared.external_key = 'product:' || $2::text || ':' || $3::text AND item.status = 'active'),
    (SELECT product.catalog_item_id FROM inventory_catalog_external_catalog_item_references AS product
     WHERE product.provider_key = 'tcgplayer' AND product.external_key = 'product:' || $2::text)
  ) AS product_item
FROM (SELECT 1) AS one
LEFT JOIN inventory_catalog_external_product_references AS exact
  ON exact.provider_key = 'tcgplayer' AND exact.external_key = 'sku:' || $1::text";
pub const ITEM: &str = "SELECT status, language_code, product_schema::text AS product_schema,
  card_variant, card_number, blueprint_id
FROM inventory_catalog_items WHERE catalog_item_id = $1 FOR SHARE";
/// `holdsGradedChannelSkuUnit`.
pub const GRADED: &str = "SELECT EXISTS (
  SELECT 1 FROM inventory_items AS graded_item
  WHERE graded_item.account_id = $1 AND graded_item.catalog_catalog_item_id = $2
    AND graded_item.graded_card IS NOT NULL AND graded_item.total_quantity > 0) AS held";

/// `askedFormSql`: a link that asks whether its SKU is raw or a slab, which its seller neither marked as a
/// slab nor set aside. A statement that all their listings are raw has answered it.
macro_rules! asked_form {
    () => {
        "state = 'needs-you' AND reason = 'choose-form' AND NOT seller_marked_slab AND NOT ignored"
    };
}
pub const ASKED_FORM: &str = asked_form!();
/// `reopenAskedForms`: those of them that such a statement has answered are matched again, from the facts
/// already read and with what else the seller answered.
pub const REOPEN_FORMS: &str = concat!(
    "UPDATE inventory_channel_sku_links SET
       state = 'matching', reason = NULL, catalog_item_id = NULL, dimension_id = NULL,
       question_options = '[]'::jsonb, selected_options = '[]'::jsonb, form_evidence = NULL, raw_candidate = NULL,
       attempts = 0, claim_generation = claim_generation + 1, next_attempt_at = $3::text::timestamptz,
       revision = revision + 1, updated_at = GREATEST(updated_at, $3::text::timestamptz)
     WHERE account_id = $1 AND provider_key = 'tcgplayer' AND sku_id = ANY($2::text[]) AND ",
    asked_form!()
);

/// What `hashtextextended` makes the lock of a card's printing from. The TypeScript takes the same.
pub fn printing_lock(account: &str, card: &str) -> String {
    format!("inventory.channel-sku-printing:{account}:{card}")
}
/// `settledPrintingSql`: a link that is matched, or will be once its seller says that their listings are
/// raw, or whose printing they confirmed. One that asks about it again confirmed it for another card.
macro_rules! settled {
    () => {
        "(link.state = 'matched' OR link.raw_candidate IS NOT NULL
      OR (link.seller_selection @> $4::text::jsonb AND link.dimension_id IS DISTINCT FROM $5))"
    };
}
/// A seller's other links of a card, with their printings and whether those are settled.
pub const PLACED: &str = concat!(
    "SELECT link.facts->>'printing' AS printing,
       ",
    settled!(),
    " AS confirmed
     FROM inventory_channel_sku_links AS link
     WHERE link.account_id = $1 AND link.provider_key = 'tcgplayer' AND link.catalog_item_id = $2
       AND link.sku_id <> $3 AND link.state IN ('matched', 'needs-you')
       AND (NOT link.ignored OR ",
    settled!(),
    ")"
);
/// The choice by which a seller confirmed a printing, as a link's `seller_selection` is searched for it.
pub fn confirmed_printing() -> String {
    json!([{ "dimensionId": PRINTING_CONFIRMATION }]).to_string()
}

/// A Catalog Item as it is stored.
pub struct Card {
    pub id: String,
    pub status: Option<String>,
    pub language: String,
    pub schema: Option<String>,
    pub variant: Option<String>,
    pub number: Option<String>,
    pub blueprint: Option<String>,
}

impl Card {
    /// `catalogTarget`, with the options of Catalog's exact reference and the item the SKU's product
    /// maps to, where it has them.
    pub fn target(
        self,
        exact: Option<&str>,
        product_item: Option<String>,
    ) -> Result<Target, Unreadable> {
        let parsed = |text: &str| serde_json::from_str::<Value>(text).map_err(|_| Unreadable);
        let exact = exact.map(|options| read_choices(&parsed(options)?));
        let schema = self.schema.as_deref().map(parsed).transpose()?;
        Ok(Target {
            item: self.id,
            active: self.status.as_deref() == Some("active"),
            language: self.language,
            schema: Schema::read(schema.as_ref())?,
            exact: exact.transpose()?,
            product_item,
            variant: self.variant,
            number: self.number,
            blueprint: self.blueprint,
            holds_other_printing: false,
        })
    }
}

/// A resolution as a link keeps it, beside its Catalog Item. A link held out
/// keeps that too, so that a change of the item reopens it.
pub struct Written {
    pub state: &'static str,
    pub reason: Option<&'static str>,
    pub dimension: Option<String>,
    pub options: Value,
    pub selected: Value,
    pub product: Option<String>,
    pub evidence: Option<Value>,
    pub raw: Option<Value>,
}

impl Written {
    fn held_out() -> Self {
        Self {
            state: "excluded",
            reason: None,
            dimension: None,
            options: json!([]),
            selected: json!([]),
            product: None,
            evidence: None,
            raw: None,
        }
    }

    /// A SKU that TCGplayer does not list.
    pub fn not_found() -> Self {
        Self {
            reason: Some("not-found-on-channel"),
            ..Self::held_out()
        }
    }

    pub fn of(resolution: Resolution) -> Self {
        let written = Self::held_out();
        match resolution {
            Resolution::Excluded(reason) => Self {
                reason: Some(reason),
                ..written
            },
            Resolution::Matched {
                product, evidence, ..
            } => Self {
                state: "matched",
                selected: choices_json(&product.choices),
                product: Some(product.id),
                evidence,
                ..written
            },
            Resolution::NeedsYou {
                question,
                dimension,
                options,
                selected,
                raw,
            } => Self {
                state: "needs-you",
                reason: Some(question),
                dimension: Some(dimension),
                options: json!(options),
                selected: choices_json(&selected),
                raw: raw.as_ref().map(candidate_json),
                ..written
            },
        }
    }
}
