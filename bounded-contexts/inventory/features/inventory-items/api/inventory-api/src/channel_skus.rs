//! What a seller still has to answer about their TCGplayer listings: the reads of
//! `channel-sku-links/api/runtime.ts`, `read-model/store.ts` and `read-model/card-key.ts`.
//!
//! The list held on the question of form keeps what its reader was shown (`review_looks.rs`).

use crate::{Row, counted, distinct, keyed, refused, review_looks, safe, selection, text};
use chase_sets_api_mounts::{
    Answer, Caller, Failed, Query,
    rows::{self, Bind},
};
use chase_sets_event_store::Pool;
use http::StatusCode;
use serde_json::{Map, Value, json};
use std::{collections::HashMap, sync::LazyLock};

const USUAL: i64 = 20;
const MOST: i64 = 100;
/// `channelSkuPrintingConfirmationDimensionId`: a question about no dimension of the card.
pub const PRINTING: &str = "channel-sku:printing";
pub const CURSOR_REFUSED: &str = "Channel SKU review cursor is invalid.";
/// The code of an answer that is not taken, and of a group there is none of.
pub const REFUSED: &str = "channel_sku_refused";

/// `ChannelSkuHeldReason`, each of which a screen has words for.
pub const REASONS: [&str; 16] = [
    "confirm-raw-listings",
    "choose-form",
    "choose-condition",
    "choose-printing",
    "choose-language",
    "choose-details",
    "not-in-catalog",
    "language-not-in-catalog",
    "printing-not-in-catalog",
    "condition-not-in-catalog",
    "catalog-reference-conflict",
    "not-found-on-channel",
    "ignored",
    "matching",
    "not-read",
    "linked-elsewhere",
];

/// `isUnreadChannelSku`: a listing TCGplayer was asked about eight times without saying what it is. It is asked
/// about again as before.
pub(crate) const UNREAD: &str = "(state = 'matching' AND facts IS NULL AND attempts >= 8)";

/// `answeredSql`: a matched listing that the seller answered something about.
const ANSWERED: &str = "state = 'matched' AND NOT ignored AND seller_selection <> '[]'::jsonb";

/// `cardWordsSql`
fn words(value: &str) -> String {
    format!(
        "btrim(regexp_replace(translate(lower({value}), 'àáâãäåçèéêëìíîïñòóôõöùúûüý', 'aaaaaaceeeeiiiinooooouuuuy'), \
         '[^a-z0-9]+', ' ', 'g'))"
    )
}

/// `cardKeySql`, which has an index for a Catalog Item.
pub(crate) fn card_key(name: &str, number: &str) -> String {
    let words = words(name);
    let digits = format!("substring(split_part({number}, '/', 1) from '([0-9]+)[^0-9]*$')");
    format!(
        "(CASE WHEN {digits} IS NULL THEN NULLIF(regexp_replace({words}, ' sealed product$', ''), '') \
         ELSE NULLIF(split_part({words}, ' ', 1), '') || '|' || regexp_replace({digits}, '^0+([0-9])', '\\1') END)"
    )
}

/// `productKeyPattern`
const PRODUCT: &str = "'^product:[1-9][0-9]{0,15}$'";

/// `candidatesSql`: the cards a listing looks like, where Catalog does not name its SKU.
pub(crate) fn candidates(link: &str) -> String {
    let named = words(&format!(
        "regexp_replace({link}.listing->>'setName', '^.*(: | - )', '')"
    ));
    let set = format!("NULLIF({named}, '')");
    let subtitle = words("coalesce(card.subtitle, '')");
    let key = card_key("card.title", "card.card_number");
    format!(
        "FROM inventory_catalog_items AS card \
            JOIN inventory_catalog_external_catalog_item_references AS product \
                ON product.catalog_item_id = card.catalog_item_id AND product.provider_key = 'tcgplayer' \
                AND product.external_key ~ {PRODUCT} \
            WHERE {key} = {link}.card_key AND card.status = 'active' \
                AND substr(product.external_key, 9) <> ALL({link}.refused_product_ids) \
                AND (cardinality({link}.refused_product_ids) < 8 \
                    OR coalesce(position(' ' || {set} || ' ' in ' ' || {subtitle} || ' ') > 0, false)) \
                AND NOT EXISTS (SELECT 1 FROM inventory_catalog_external_product_references AS own \
                    WHERE own.provider_key = 'tcgplayer' AND own.external_key = 'sku:' || {link}.sku_id)"
    )
}

/// `readableSql`: whether there is a TCGplayer product to read a listing's SKU from. Catalog names
/// it, or a card the listing resembles does.
static READABLE: LazyLock<String> = LazyLock::new(|| {
    let candidates = candidates("inventory_channel_sku_links");
    format!(
        "((SELECT count(*) = 1 AND bool_and(named_product.external_key ~ {PRODUCT}) \
            FROM inventory_catalog_external_product_references AS named_sku \
            JOIN inventory_catalog_external_catalog_item_references AS named_product \
                ON named_product.provider_key = 'tcgplayer' \
                AND named_product.catalog_item_id = named_sku.catalog_item_id \
                AND named_product.external_key LIKE 'product:%' \
            WHERE named_sku.provider_key = 'tcgplayer' \
                AND named_sku.external_key = 'sku:' || inventory_channel_sku_links.sku_id) \
        OR EXISTS (SELECT 1 {candidates}))"
    )
});

/// Materialized, so that whether a SKU is readable is worked out once for each.
static COUNTS: LazyLock<String> = LazyLock::new(|| {
    format!(
        "WITH link AS MATERIALIZED (SELECT state, reason, ignored, seller_selection, \
                (state <> 'matching' OR facts IS NOT NULL OR {}) AS readable, {UNREAD} AS unread \
            FROM inventory_channel_sku_links WHERE account_id = $1) \
        SELECT count(*) FILTER (WHERE state = 'matched' AND NOT ignored) AS matched, \
            count(*) FILTER (WHERE state = 'needs-you' AND reason <> 'confirm-raw-listings' AND NOT ignored) AS needs_you, \
            count(*) FILTER (WHERE state = 'needs-you' AND reason = 'confirm-raw-listings' AND NOT ignored) AS awaiting_form, \
            count(*) FILTER (WHERE state = 'excluded' OR ignored OR NOT readable OR unread) AS excluded, \
            count(*) FILTER (WHERE state = 'matching' AND NOT ignored AND readable AND NOT unread) AS matching, \
            count(*) FILTER (WHERE {ANSWERED}) AS answered \
        FROM link",
        *READABLE
    )
});

const STATEMENT: &str = "SELECT assertion, asserted_at, revision FROM inventory_channel_sku_form_assertions \
    WHERE account_id = $1 AND provider_key = 'tcgplayer'";

const SCHEMAS: &str = "SELECT catalog_item_id, product_schema FROM inventory_catalog_items WHERE catalog_item_id = ANY($1::text[])";

#[derive(Clone, Copy)]
enum Group {
    NeedsYou,
    AwaitingForm,
    Excluded,
    Answered,
}

/// The empty cursor stands for the first page.
fn listed(group: Group) -> String {
    let is_in = match group {
        Group::NeedsYou => {
            "state = 'needs-you' AND reason <> 'confirm-raw-listings' AND NOT ignored"
        }
        Group::AwaitingForm => {
            "state = 'needs-you' AND reason = 'confirm-raw-listings' AND NOT ignored"
        }
        Group::Answered => ANSWERED,
        Group::Excluded => &format!(
            "(state = 'excluded' OR ignored OR {UNREAD} OR (state = 'matching' AND facts IS NULL AND NOT {}))",
            *READABLE
        ),
    };
    format!(
        "SELECT sku_id, listing, state, reason, facts, catalog_item_id, dimension_id, question_options, \
            seller_selection, ignored, revision, \
            ({UNREAD} AND {}) AS unread \
         FROM inventory_channel_sku_links WHERE account_id = $1 AND {is_in} \
            AND ($2::text = '' OR (length(sku_id), sku_id) > (length($2::text), $2::text)) \
         ORDER BY length(sku_id), sku_id LIMIT $3",
        *READABLE
    )
}

/// `SKU_ID`
pub(crate) fn is_sku(text: &str) -> bool {
    (1..=16).contains(&text.len())
        && !text.starts_with('0')
        && text.bytes().all(|byte| byte.is_ascii_digit())
}

/// `GET /channel-skus/items`
pub async fn items(db: &Pool, caller: &Caller, query: &Query) -> Result<Answer, Failed> {
    let account = &caller.account_id;
    let group = match query.get("group") {
        Some("needs-you") => Group::NeedsYou,
        Some("awaiting-form") => Group::AwaitingForm,
        Some("excluded") => Group::Excluded,
        Some("answered") => Group::Answered,
        _ => {
            let status = StatusCode::BAD_REQUEST;
            return Ok(Answer::refused(status, REFUSED, None));
        }
    };
    let limit = query.get("limit").filter(|limit| !limit.is_empty());
    let Some(limit) = safe(limit, USUAL) else {
        let status = StatusCode::BAD_REQUEST;
        return Ok(Answer::refused(status, "invalid_query", None));
    };
    let after = query.get("cursor");
    if !after.is_none_or(is_sku) {
        return Ok(refused(CURSOR_REFUSED));
    }
    let (from, limit) = (after.unwrap_or_default(), limit.clamp(1, MOST));
    if !matches!(group, Group::AwaitingForm) {
        let page = page(db, account, group, from, limit).await?;
        return Ok(Answer::ok(page.told()));
    }
    // Read before the page: a statement that changes in between makes the look stale, never wider.
    let statement = rows::all(db, STATEMENT, &[Bind::Text(account)])
        .await?
        .pop();
    let revision = match &statement {
        Some(row) => counted(Some(row), "revision")?,
        None => 0,
    };
    let page = page(db, account, group, from, limit).await?;
    let shown = review_looks::Page {
        after,
        seen: page.seen.iter().cloned().collect(),
        next: page.next.clone(),
    };
    let by = [account.as_str(), caller.user_id.as_str()];
    let (look, is_whole) = review_looks::record(db, by, revision.max(1), shown).await?;
    let mut told = page.told();
    told["look"] = look.into();
    told["lookComplete"] = is_whole.into();
    Ok(Answer::ok(told))
}

/// `GET /channel-skus`: one status, the counts and the first questions.
pub async fn review(db: &Pool, account: &str) -> Result<Answer, Failed> {
    let of = [Bind::Text(account)];
    let counts = rows::all(db, &COUNTS, &of).await?.pop();
    let count = |column| counted(counts.as_ref(), column);
    let (matched, matching) = (count("matched")?, count("matching")?);
    let (needs_you, awaiting) = (count("needs_you")?, count("awaiting_form")?);
    let excluded = count("excluded")?;
    let statement = rows::all(db, STATEMENT, &of).await?.pop();
    let first = match needs_you {
        0 => json!({ "items": [], "nextCursor": null }),
        _ => page(db, account, Group::NeedsYou, "", USUAL).await?.told(),
    };
    let status = if matched + matching + needs_you + awaiting + excluded == 0 {
        "nothing-yet"
    } else if needs_you + awaiting > 0 {
        "needs-you"
    } else if matching > 0 {
        "matching"
    } else if matched == 0 {
        "none-linked"
    } else {
        "all-set"
    };
    let said = |column: &str| statement.as_ref().map(|row| row[column].clone());
    let revision = match &statement {
        Some(row) => counted(Some(row), "revision")?,
        None => 0,
    };
    Ok(Answer::ok(json!({
        "review": {
            "status": status,
            "counts": {
                "matched": matched,
                "needsYou": needs_you,
                "awaitingForm": awaiting,
                "excluded": excluded,
                "matching": matching,
                "answered": count("answered")?,
            },
            "form": {
                "assertion": said("assertion"),
                "assertedAt": said("asserted_at"),
                "revision": revision,
                "awaiting": awaiting,
            },
            "needsYou": first,
        },
    })))
}

struct Listed {
    items: Vec<Value>,
    /// The revision each listing was shown at.
    seen: Vec<(String, i64)>,
    next: Option<String>,
}

impl Listed {
    fn told(self) -> Value {
        json!({ "items": self.items, "nextCursor": self.next })
    }
}

async fn page(
    db: &Pool,
    account: &str,
    group: Group,
    after: &str,
    limit: i64,
) -> Result<Listed, Failed> {
    let binds = [Bind::Text(account), Bind::Text(after), Bind::Whole(limit)];
    let links = rows::all(db, &listed(group), &binds).await?;
    let asked = links
        .iter()
        .filter(|link| asks_of_card(link) || !answers(link).is_empty());
    let ids = distinct(asked.filter_map(|link| link["catalog_item_id"].as_str()));
    let cards = match ids.as_slice() {
        [] => HashMap::new(),
        ids => {
            let cards = rows::all(db, SCHEMAS, &[Bind::Texts(ids)]).await?;
            keyed(cards, "catalog_item_id")?
        }
    };
    let items = links.iter().map(|link| item(link, &cards));
    let items = items.collect::<Result<Vec<_>, _>>()?;
    let seen = links.iter().map(|link| {
        let revision = counted(Some(link), "revision")?;
        Ok((text(link, "sku_id")?.to_owned(), revision))
    });
    let seen = seen.collect::<Result<Vec<_>, Failed>>()?;
    let last = seen.last().filter(|_| links.len() as i64 == limit);
    let next = last.map(|(sku, _)| sku.clone());
    Ok(Listed { items, seen, next })
}

/// `channelSkuHeldReason`
fn reason(link: &Row, otherwise: &'static str) -> Value {
    let known = link["reason"]
        .as_str()
        .filter(|reason| REASONS.contains(reason));
    known.unwrap_or(otherwise).into()
}

/// Whether a listing waits for an answer about one of its card's own dimensions.
fn asks_of_card(link: &Row) -> bool {
    let named = |column: &str| link[column].as_str().filter(|name| !name.is_empty());
    let dimension = named("dimension_id");
    let is_printing = dimension == Some(PRINTING) && !link["facts"].is_null();
    link["ignored"] != true
        && link["state"] == "needs-you"
        && !is_printing
        && dimension.is_some()
        && named("catalog_item_id").is_some()
}

/// What the seller answered about a listing that they can start over, as it is stored: nothing where they
/// cannot (`canStartOver`).
fn answers(link: &Row) -> &[Value] {
    let can_start_over =
        link["ignored"] != true && link["state"] != "matching" && !link["facts"].is_null();
    let answers = link["seller_selection"]
        .as_array()
        .filter(|_| can_start_over);
    answers.map(Vec::as_slice).unwrap_or_default()
}

/// `answersOf`: the same in Catalog's words. What Catalog no longer names is left out.
fn told(answers: &[Value], link: &Row, schema: Option<&Value>) -> Vec<Value> {
    let mut told = Vec::new();
    for answer in answers {
        if answer["dimensionId"] == PRINTING {
            told.push(link["facts"]["printing"].clone());
            continue;
        }
        // A card that cannot be read names nothing.
        let labels = selection::labels(schema, &answer["dimensionId"], &answer["optionId"]);
        told.extend(labels.unwrap_or_default());
    }
    told
}

/// `reviewItem`: a listing, and the one thing its seller may do about it.
fn item(link: &Row, cards: &HashMap<String, Row>) -> Result<Value, Failed> {
    let options = link["question_options"].as_array();
    let options = options.map(Vec::as_slice).unwrap_or_default();
    let ignore = || json!({ "kind": "ignore" });
    let card = link["catalog_item_id"]
        .as_str()
        .and_then(|id| cards.get(id));
    let schema = card.and_then(|card| card.get("product_schema"));
    let (reason, action) = if link["ignored"] == true {
        ("ignored".into(), json!({ "kind": "include-again" }))
    } else if link["state"] == "matched" {
        ("linked".into(), ignore())
    } else if asks_of_card(link) {
        let dimension = text(link, "dimension_id")?;
        // A card that cannot be read has nothing to ask.
        match selection::question(schema, dimension, options).unwrap_or_default() {
            Some(question) => (reason(link, "choose-details"), Value::Object(question)),
            None => ("not-in-catalog".into(), ignore()),
        }
    } else if link["state"] == "needs-you"
        && link["dimension_id"] == PRINTING
        && !link["facts"].is_null()
    {
        match options {
            [option] if selection::is_truthy(Some(option)) => {
                let printing = printing(option, link["facts"].get("printing"));
                (reason(link, "choose-printing"), printing)
            }
            _ => ("not-in-catalog".into(), ignore()),
        }
    } else if link["unread"] == true {
        ("not-read".into(), ignore())
    } else {
        (reason(link, "not-in-catalog"), ignore())
    };
    let mut item = json!({
        "skuId": link["sku_id"],
        "revision": counted(Some(link), "revision")?,
        "listing": link["listing"],
        "reason": reason,
        "action": action,
    });
    let answers = answers(link);
    if !answers.is_empty() {
        item["answers"] = told(answers, link, schema).into();
    }
    Ok(item)
}

/// The one option is the listing's own printing, as TCGplayer names it.
fn printing(option: &Value, label: Option<&Value>) -> Value {
    let mut told = Map::from_iter([("optionId".to_owned(), option.clone())]);
    if let Some(label) = label {
        told.insert("label".into(), label.clone());
    }
    json!({ "kind": "choose-option", "dimensionId": PRINTING, "dimensionName": "", "options": [told] })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn link(change: Value) -> Row {
        let mut link = json!({
            "sku_id": "77", "listing": { "productName": "Weedle" }, "state": "needs-you", "reason": "choose-condition",
            "facts": { "printing": "Holofoil" }, "catalog_item_id": "cat_1", "dimension_id": "condition",
            "question_options": ["nm"], "ignored": false, "revision": "3",
            "seller_selection": [], "unread": false,
        });
        for (name, value) in change.as_object().unwrap() {
            link[name] = value.clone();
        }
        let Value::Object(link) = link else { panic!() };
        link
    }

    #[test]
    fn a_listing_has_the_one_action_its_state_leaves() {
        let Value::Object(card) = json!({ "product_schema": selection::tests::card() }) else {
            panic!()
        };
        let cards = HashMap::from([("cat_1".to_owned(), card)]);
        let told = |change: Value| {
            let told = item(&link(change), &cards).unwrap();
            (
                told["reason"].as_str().unwrap().to_owned(),
                told["action"].to_string(),
            )
        };
        let ignore = r#"{"kind":"ignore"}"#;
        for (change, reason, action) in [
            (
                json!({}),
                "choose-condition",
                r#"{"kind":"choose-option","dimensionId":"condition","dimensionName":"Condition","options":[{"optionId":"nm","label":"Near Mint"}]}"#,
            ),
            (
                json!({ "reason": "unknown", "dimension_id": "form", "question_options": ["raw"] }),
                "choose-details",
                r#"{"kind":"choose-option","dimensionId":"form","dimensionName":"Form","options":[{"optionId":"raw","label":"Raw"}]}"#,
            ),
            (
                json!({ "ignored": true }),
                "ignored",
                r#"{"kind":"include-again"}"#,
            ),
            // The card no longer has what was asked, or is not here.
            (
                json!({ "question_options": ["gone"] }),
                "not-in-catalog",
                ignore,
            ),
            (
                json!({ "catalog_item_id": "cat_2" }),
                "not-in-catalog",
                ignore,
            ),
            (
                json!({ "state": "excluded", "reason": "printing-not-in-catalog" }),
                "printing-not-in-catalog",
                ignore,
            ),
            (
                json!({ "state": "matching", "reason": null }),
                "not-in-catalog",
                ignore,
            ),
            (
                json!({ "state": "matching", "reason": null, "unread": true }),
                "not-read",
                ignore,
            ),
            (
                json!({ "state": "matching", "unread": true, "ignored": true }),
                "ignored",
                r#"{"kind":"include-again"}"#,
            ),
            (
                json!({ "reason": "choose-printing", "dimension_id": PRINTING, "question_options": ["printing:holofoil"] }),
                "choose-printing",
                r#"{"kind":"choose-option","dimensionId":"channel-sku:printing","dimensionName":"","options":[{"optionId":"printing:holofoil","label":"Holofoil"}]}"#,
            ),
            (
                json!({ "dimension_id": PRINTING, "question_options": ["a", "b"] }),
                "not-in-catalog",
                ignore,
            ),
        ] {
            assert_eq!(
                told(change.clone()),
                (reason.to_owned(), action.to_owned()),
                "{change}"
            );
        }
        assert_eq!(item(&link(json!({})), &cards).unwrap()["revision"], 3);
        let Value::Object(card) = json!({ "product_schema": {} }) else {
            panic!()
        };
        let cards = HashMap::from([("cat_1".to_owned(), card)]);
        let told = item(&link(json!({})), &cards).unwrap();
        assert_eq!(told["reason"], "not-in-catalog");
        assert_eq!(told["action"], json!({ "kind": "ignore" }));
    }

    #[test]
    fn a_listing_says_what_its_seller_answered() {
        let Value::Object(card) = json!({ "product_schema": selection::tests::card() }) else {
            panic!()
        };
        let cards = HashMap::from([("cat_1".to_owned(), card)]);
        let chosen =
            |dimension: &str, option: &str| json!({ "dimensionId": dimension, "optionId": option });
        let chose = json!([
            chosen("form", "slab"),
            chosen("gone", "x"),
            chosen(PRINTING, "printing:x"),
            chosen("form", "gone"),
            chosen("grade", "ten"),
        ]);
        for (change, answers) in [
            (json!({}), json!(["Graded", "Holofoil", "10"])),
            (
                json!({ "state": "matched" }),
                json!(["Graded", "Holofoil", "10"]),
            ),
            (
                json!({ "state": "excluded" }),
                json!(["Graded", "Holofoil", "10"]),
            ),
            (json!({ "catalog_item_id": "cat_2" }), json!(["Holofoil"])),
            (
                json!({ "seller_selection": [chosen("gone", "x")] }),
                json!([]),
            ),
            (json!({ "seller_selection": [] }), Value::Null),
            (json!({ "ignored": true }), Value::Null),
            (json!({ "state": "matching" }), Value::Null),
            (json!({ "facts": null }), Value::Null),
        ] {
            let mut given = json!({ "seller_selection": chose });
            for (name, value) in change.as_object().unwrap() {
                given[name] = value.clone();
            }
            let told = item(&link(given), &cards).unwrap();
            assert_eq!(told["answers"], answers, "{change}");
            assert_eq!(told.get("answers").is_none(), answers.is_null(), "{change}");
        }
        let matched = item(&link(json!({ "state": "matched" })), &cards).unwrap();
        assert_eq!(matched["reason"], "linked");
        assert_eq!(matched["action"], json!({ "kind": "ignore" }));
    }

    #[test]
    fn a_cursor_is_a_sku() {
        for (text, is_one) in [
            ("1", true),
            ("9999999999999999", true),
            ("10000000000000000", false),
            ("01", false),
            ("", false),
            ("1a", false),
            ("1\n", false),
        ] {
            assert_eq!(is_sku(text), is_one, "{text:?}");
        }
    }
}
