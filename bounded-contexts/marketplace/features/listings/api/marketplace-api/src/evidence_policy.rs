//! What a listing must show before it is published, as an operator sets it: `route.ts` and `runtime.ts` of
//! the listing evidence policy.

use crate::{
    NAME, Row, changes, counted, documents, evidence, evidence_rules, listings::escaped, text,
};
use chase_sets_api_mounts::{
    Answer, Body, Failed, Query,
    rows::{self, Bind},
};
use chase_sets_event_store::{Pool, Type, now};
use chase_sets_marketplace_inventory_supply_runner::policy::{KEY, Policy};
use chase_sets_policy_documents::{
    Change, Definition, Maker, Stop,
    body::{Fields, Window},
    found,
};
use chase_sets_projection_runner::js;
use http::StatusCode;
use serde_json::{Value, json};

/// Every document of the policy, the latest first, and how its window lies to a time. A window is in whole
/// milliseconds, as the TypeScript reads it.
const DOCUMENTS: &str = "SELECT document.document_id, document.status, document.value, \
    document.effective_from::text AS effective_from, \
    document.effective_until::text AS effective_until, document.updated_at::text AS updated_at, \
    COUNT(history.history_id) AS version, \
    date_trunc('milliseconds', document.effective_from) > $2::text::timestamptz AS is_ahead, \
    COALESCE(date_trunc('milliseconds', document.effective_until) <= $2::text::timestamptz, false) \
    AS is_over \
    FROM platform_policy_documents AS document \
    LEFT JOIN platform_policy_document_history AS history \
    ON history.document_id = document.document_id \
    WHERE document.policy_key = $1 GROUP BY document.document_id \
    ORDER BY document.effective_from DESC, document.updated_at DESC, document.document_id DESC";

/// `ListingEvidencePolicyLifecycle`
const LIFECYCLES: [&str; 5] = ["draft", "validated", "active", "superseded", "rejected"];

/// `GET /listing-evidence-policy`
pub async fn overview(db: &Pool) -> Result<Answer, Failed> {
    let now = now();
    let found = documents::in_force(db, KEY, &now).await?;
    let version = match &found {
        Some(found) => Some(documents::versions(db, &found.id).await?),
        None => None,
    };
    let found = found.as_ref();
    let read = match found {
        Some(found) => Read::of(&found.value)?,
        None => Read::of(&evidence::compiled()?)?,
    };
    let current = json!({
        "policyId": found.map(|found| &found.id),
        "version": version,
        "hash": read.hash,
        "lifecycle": read.lifecycle,
        "effectiveFrom": found.map(|found| &found.from),
        "effectiveUntil": found.map(|found| &found.until),
        "value": read.value,
    });
    let documents = rows::all(db, DOCUMENTS, &[Bind::Text(KEY), Bind::Text(&now)]).await?;
    let documents = documents.iter().map(|document| {
        let read = Read::of(document.get("value").ok_or_else(rows::unread)?)?;
        let status = text(document, "status")?;
        let is = |column: &str| document.get(column).and_then(Value::as_bool);
        let is = |column| is(column).ok_or_else(rows::unread);
        let lifecycle = match status {
            "active" if is("is_ahead")? => "scheduled",
            "active" if is("is_over")? => "superseded",
            _ => read.lifecycle,
        };
        Ok(json!({
            "policyId": document.get("document_id"),
            "version": counted(Some(document), "version")?,
            "lifecycle": lifecycle,
            "status": status,
            "hash": read.hash,
            "effectiveFrom": document.get("effective_from"),
            "effectiveUntil": document.get("effective_until"),
            "updatedAt": document.get("updated_at"),
        }))
    });
    Ok(Answer::ok(json!({
        "policyKey": KEY,
        "current": current,
        "documents": documents.collect::<Result<Vec<_>, Failed>>()?,
    })))
}

/// A policy in the one form every command stores.
#[derive(Debug)]
struct Read {
    value: Value,
    hash: String,
    lifecycle: &'static str,
}

impl Read {
    /// `decodeListingEvidencePolicyValue`, with what it tells beside the rules.
    fn of(stored: &Value) -> Result<Self, Failed> {
        let policy = Policy::read(stored).map_err(|_| documents::unread())?;
        let word = |of: &Value, name: &str| {
            let word = of.get(name).and_then(Value::as_str);
            let word = word.filter(|word| !word.is_empty() && js::trim(word) == *word);
            word.map(str::to_owned).ok_or_else(documents::unread)
        };
        let lifecycle = word(stored, "lifecycle")?;
        let lifecycle = LIFECYCLES.into_iter().find(|known| *known == lifecycle);
        let source = match stored.get("sourcePolicyDocumentId") {
            Some(Value::Null) => None,
            _ => Some(word(stored, "sourcePolicyDocumentId")?),
        };
        let validation = match stored.get("validation") {
            Some(Value::Null) => None,
            Some(validation) => Some(json!({
                "validatedAt": word(validation, "validatedAt")?,
                "policyHash": word(validation, "policyHash")?,
                "impactPreviewHash": word(validation, "impactPreviewHash")?,
            })),
            None => return Err(documents::unread()),
        };
        let lifecycle = lifecycle.ok_or_else(documents::unread)?;
        let hashed = policy.hashed();
        Ok(Self {
            value: json!({
                "schemaVersion": hashed["schemaVersion"],
                "policyName": word(stored, "policyName")?,
                "lifecycle": lifecycle,
                "sourcePolicyDocumentId": source,
                "validation": validation,
                "rules": hashed["rules"],
            }),
            hash: policy.hash().map_err(|_| documents::unread())?,
            lifecycle,
        })
    }
}

pub const POLICY: Definition = Definition {
    context: NAME,
    source: NAME,
    key: KEY,
    schema: "Guided Listing Evidence Policy v1: stable identity/trait/price/seller selectors with additive photo-slot, image, trust, and acknowledgment requirements",
};

pub const MISSING: &str = "Listing Evidence Policy document was not found.";
pub const NOT_ACTIVE: &str =
    "Rollback drafts can only be created from a retained active policy version.";

/// A document of this policy as JSON, whatever became of it.
const STORED: &str = "SELECT json_build_object('status', status, 'value', value)::text \
    FROM platform_policy_documents WHERE document_id = $1 AND policy_key = $2";

/// `POST /listing-evidence-policy/drafts`
pub async fn draft(db: &Pool, maker: &Maker, body: Body) -> Result<Answer, Failed> {
    let body = match changes::sent(body).await {
        Ok(Some(body)) => body,
        Ok(None) => return Stop::refused(changes::UNREADABLE).answer(),
        Err(refused) => return Ok(refused),
    };
    let asked = async {
        let body = Fields::of(&body, "policyName")?;
        let name = body.text("policyName")?;
        let rules = body.get("rules").filter(|rules| !rules.is_null());
        store(db, maker, &name, rules.unwrap_or(&json!([])), None).await
    };
    asked.await.or_else(Stop::answer)
}

/// `POST /listing-evidence-policy/documents/{id}/rollback-draft`
pub async fn rollback(db: &Pool, maker: &Maker, id: &str) -> Result<Answer, Failed> {
    let asked = async {
        let document = found(db, STORED, &[(&id, Type::TEXT), (&KEY, Type::TEXT)]).await?;
        let document = document.flatten().ok_or_else(|| Stop::refused(MISSING))?;
        let document: Value = serde_json::from_str(&document).map_err(|_| documents::unread())?;
        let policy = evidence_rules::decoded(&document["value"])?;
        if document["status"] != "active" || policy["lifecycle"] != "active" {
            return Err(Stop::refused(NOT_ACTIVE));
        }
        let name = policy["policyName"].as_str().unwrap_or_default();
        let name = format!("Rollback to {name}");
        store(db, maker, &name, &policy["rules"], Some(id)).await
    };
    asked.await.or_else(Stop::answer)
}

/// `createDraft`: a document that is not in force until it is activated.
async fn store(
    db: &Pool,
    maker: &Maker,
    name: &str,
    rules: &Value,
    source: Option<&str>,
) -> Result<Answer, Stop> {
    let value = evidence_rules::decoded(&json!({
        "schemaVersion": 1,
        "policyName": name,
        "lifecycle": "draft",
        "sourcePolicyDocumentId": source,
        "validation": null,
        "rules": rules,
    }))?;
    let from_now = json!({});
    let window = Window::read(Fields::of(&from_now, "")?, &now(), &documents::WINDOW)?;
    let change = Change {
        is_active: false,
        window: &window,
        value: &value,
    };
    let made = chase_sets_policy_documents::change(db, POLICY, None, &change, maker).await?;
    let told = json!({
        "policyId": made.body["id"],
        "version": made.body["version"],
        "lifecycle": "draft",
    });
    Ok(Answer::new(StatusCode::CREATED, told))
}

/// How many cards, and how many products, are told of those that match.
const MOST_LISTED: usize = 50;

const MATCHES: &str = "CONCAT_WS(' ', item.title, item.subtitle) ILIKE ALL ($1::text[])";

/// The cards `chosen` says. A subtitle has the set and the number.
fn items(chosen: &str) -> String {
    format!(
        "SELECT item.catalog_item_id AS id, \
         CONCAT_WS(', ', item.title, NULLIF(item.subtitle, '')) AS label \
         FROM marketplace_catalog_items AS item WHERE {chosen} \
         ORDER BY item.title, item.subtitle, item.catalog_item_id LIMIT $2"
    )
}

/// The products in anybody's stock that `chosen` says, each by its card and then its options.
fn products(chosen: &str) -> String {
    format!(
        "SELECT found.id, CONCAT_WS(', ', COALESCE(found.title, found.id), \
         NULLIF(found.subtitle, ''), named.options) AS label \
         FROM (SELECT product.id, product.selected_options, item.title, item.subtitle \
         FROM (SELECT DISTINCT ON (product_id) product_id AS id, catalog_catalog_item_id, \
         selected_options FROM marketplace_supply_items ORDER BY product_id, item_id) AS product \
         LEFT JOIN marketplace_catalog_items AS item \
         ON item.catalog_item_id = product.catalog_catalog_item_id WHERE {chosen} \
         ORDER BY item.title, item.subtitle, product.id LIMIT $2) AS found \
         LEFT JOIN LATERAL ( \
         SELECT string_agg(COALESCE(NULLIF(option.label, ''), option.code, \
         selected.choice->>'optionId'), ', ' ORDER BY selected.place) AS options \
         FROM jsonb_array_elements(found.selected_options) WITH ORDINALITY AS selected(choice, place) \
         LEFT JOIN marketplace_catalog_dimension_options AS option \
         ON option.option_id = selected.choice->>'optionId' \
         ) AS named ON true \
         ORDER BY found.title, found.subtitle, found.id"
    )
}

/// What else a rule can be of, each list whole and by the names a reader knows.
const BLUEPRINTS: &str = "SELECT blueprint_id AS id, name AS label FROM marketplace_catalog_blueprints \
    ORDER BY name, blueprint_id";
const CATEGORIES: &str = "SELECT category_id AS id, name AS label FROM marketplace_catalog_categories \
    ORDER BY name, category_id";
const DIMENSIONS: &str = "SELECT dimension_id AS id, name AS label FROM marketplace_catalog_dimensions \
    ORDER BY name, dimension_id";
const OPTIONS: &str = "SELECT option_id AS id, COALESCE(NULLIF(label, ''), code, option_id) AS label, \
    dimension_id AS \"parentId\" FROM marketplace_catalog_dimension_options \
    ORDER BY dimension_id, label, option_id";

/// What the cards and products are narrowed to. Those named by their ids are told besides the ones that match.
#[derive(Debug, Default)]
pub struct Search<'a> {
    pub words: &'a str,
    pub items: Vec<&'a str>,
    pub products: Vec<&'a str>,
}

impl<'a> Search<'a> {
    pub fn of(query: &'a Query) -> Self {
        Self {
            words: query.get("search").unwrap_or_default(),
            items: query.all("catalogItemId").collect(),
            products: query.all("productId").collect(),
        }
    }

    /// Each word by itself, as `LIKE` reads it, so a title, a set and a number can stand in any order.
    fn patterns(&self) -> Vec<String> {
        let words = self.words.split(js::is_whitespace);
        let words = words.filter(|word| !word.is_empty());
        words.map(|word| format!("%{}%", escaped(word))).collect()
    }
}

/// The first that match, those of `ids` that are not among them, and whether more match.
async fn listed(
    db: &Pool,
    sql: fn(&str) -> String,
    id: &str,
    patterns: &[&str],
    ids: &[&str],
) -> Result<(Vec<Row>, bool), Failed> {
    let most = [Bind::Texts(patterns), Bind::Whole(MOST_LISTED as i64 + 1)];
    let mut told = rows::all(db, &sql(MATCHES), &most).await?;
    let has_more = told.len() > MOST_LISTED;
    told.truncate(MOST_LISTED);
    if !ids.is_empty() {
        let those = [Bind::Texts(ids), Bind::Whole(ids.len() as i64)];
        let named = rows::all(db, &sql(&format!("{id} = ANY($1::text[])")), &those).await?;
        let is_new = |row: &Row| told.iter().all(|told| told.get("id") != row.get("id"));
        let named: Vec<Row> = named.into_iter().filter(is_new).collect();
        told.extend(named);
    }
    Ok((told, has_more))
}

/// `GET /listing-evidence-policy/selectors`
pub async fn selectors(db: &Pool, search: &Search<'_>) -> Result<Answer, Failed> {
    let patterns = search.patterns();
    let patterns: Vec<&str> = patterns.iter().map(String::as_str).collect();
    let (cards, more_cards) =
        listed(db, items, "item.catalog_item_id", &patterns, &search.items).await?;
    let (stocked, more_stocked) =
        listed(db, products, "product.id", &patterns, &search.products).await?;
    Ok(Answer::ok(json!({
        "catalogItems": cards,
        "hasMoreCatalogItems": more_cards,
        "products": stocked,
        "hasMoreProducts": more_stocked,
        "blueprints": rows::all(db, BLUEPRINTS, &[]).await?,
        "categories": rows::all(db, CATEGORIES, &[]).await?,
        "dimensions": rows::all(db, DIMENSIONS, &[]).await?,
        "options": rows::all(db, OPTIONS, &[]).await?,
        "gradedTraits": [{ "id": "graded-item", "label": "Graded item present" }],
        "sellerRiskLevels": [
            { "id": "low", "label": "Low risk" },
            { "id": "medium", "label": "Medium risk" },
            { "id": "high", "label": "High risk" },
        ],
    })))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn compiled() -> Value {
        evidence::compiled().unwrap()
    }

    #[test]
    fn a_policy_is_told_as_every_command_stores_it() {
        let mut stored = compiled();
        assert_eq!(
            js::stringify(&Read::of(&stored).unwrap().value),
            js::stringify(&stored)
        );
        stored["lifecycle"] = "validated".into();
        stored["sourcePolicyDocumentId"] = "pol_1".into();
        stored["validation"] = json!({
            "validatedAt": "2026-12-01T00:00:00.000Z",
            "policyHash": "sha256:1",
            "impactPreviewHash": "sha256:2",
        });
        let read = Read::of(&stored).unwrap();
        assert_eq!(js::stringify(&read.value), js::stringify(&stored));
        assert_eq!(read.lifecycle, "validated");
        assert_eq!(read.hash, Read::of(&compiled()).unwrap().hash);
        stored["note"] = "is left out".into();
        assert_eq!(Read::of(&stored).unwrap().value.get("note"), None);
    }

    #[test]
    fn a_search_is_cut_into_words() {
        let query = Query::parse(Some(
            "search=+Mr.%09Mime%C2%A0%2364++50%25_&catalogItemId=cat_1&catalogItemId=&productId=p&search=no",
        ));
        let search = Search::of(&query);
        assert_eq!(
            search.patterns(),
            ["%Mr.%", "%Mime%", "%#64%", "%50\\%\\_%"]
        );
        assert_eq!(search.items, ["cat_1", ""]);
        assert_eq!(search.products, ["p"]);
        assert!(Search::default().patterns().is_empty());
    }

    #[test]
    fn a_policy_in_another_form_is_none() {
        let half = json!({ "validatedAt": "2026-12-01T00:00:00.000Z", "policyHash": "sha256:1" });
        for (name, value) in [
            ("schemaVersion", json!(2)),
            ("policyName", json!("")),
            ("policyName", json!(" Evidence")),
            ("lifecycle", json!("scheduled")),
            ("lifecycle", Value::Null),
            ("sourcePolicyDocumentId", json!("")),
            ("sourcePolicyDocumentId", json!(1)),
            ("validation", json!({})),
            ("validation", half),
            ("rules", Value::Null),
        ] {
            let mut stored = compiled();
            stored[name] = value;
            assert!(Read::of(&stored).is_err(), "{name}");
        }
        for name in [
            "policyName",
            "lifecycle",
            "sourcePolicyDocumentId",
            "validation",
        ] {
            let mut stored = compiled();
            stored.as_object_mut().unwrap().remove(name);
            assert!(Read::of(&stored).is_err(), "{name}");
        }
    }
}
