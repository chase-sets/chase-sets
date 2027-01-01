//! A seller's stock: `inventory-items/read-model/queries.ts` and the reads of its `route.ts`, and
//! `channel-allocations/read-model/queries.ts`.

use crate::{
    Row, counted, distinct, is_object, keyed, not_found, page, receipts, refused, safe, selection,
    text,
};
use chase_sets_api_mounts::{
    Answer, Failed, Query,
    rows::{self, Bind},
};
use chase_sets_event_store::Pool;
use chase_sets_projection_runner::js;
use serde_json::{Value, json};
use std::{collections::HashMap, fmt::Write as _, sync::LazyLock};
use unicode_normalization::UnicodeNormalization;

const USUAL: i64 = 50;
const MOST: f64 = 250.0;
const LONGEST_SEARCH: usize = 100;
const MOST_WORDS: usize = 8;

pub const NOT_FOUND: &str = "Inventory item not found.";

/// `ACCENTED_LETTERS`: every accented Latin letter that is a plain one with marks, above it.
const ACCENTED: &str = "ÀÁÂÃÄÅÇÈÉÊËÌÍÎÏÑÒÓÔÕÖÙÚÛÜÝàáâãäåçèéêëìíîïñòóôõöùúûüýÿĀāĂăĄąĆćĈĉĊċČčĎďĒēĔĕĖėĘęĚěĜĝĞğĠġĢģĤĥĨĩĪīĬĭĮįİĴĵĶķĹĺĻļĽľŃńŅņŇňŌōŎŏŐőŔŕŖŗŘřŚśŜŝŞşŠšŢţŤťŨũŪūŬŭŮůŰűŲųŴŵŶŷŸŹźŻżŽžƠơƯưǍǎǏǐǑǒǓǔǕǖǗǘǙǚǛǜǞǟǠǡǦǧǨǩǪǫǬǭǰǴǵǸǹǺǻȀȁȂȃȄȅȆȇȈȉȊȋȌȍȎȏȐȑȒȓȔȕȖȗȘșȚțȞȟȦȧȨȩȪȫȬȭȮȯȰȱȲȳ";
const PLAIN: &str = "AAAAAACEEEEIIIINOOOOOUUUUYaaaaaaceeeeiiiinooooouuuuyyAaAaAaCcCcCcCcDdEeEeEeEeEeGgGgGgGgHhIiIiIiIiIJjKkLlLlLlNnNnNnOoOoOoRrRrRrSsSsSsSsTtTtUuUuUuUuUuUuWwYyYZzZzZzOoUuAaIiOoUuUuUuUuUuAaAaGgKkOoOojGgNnAaAaAaEeEeIiIiOoOoRrRrUuUuSsTtHhAaEeOoOoOoOoYy";

macro_rules! held {
    () => {
        " LEFT JOIN LATERAL (SELECT SUM(quantity)::integer AS held_quantity FROM inventory_holds \
          WHERE inventory_holds.item_id = item.item_id AND status = 'active') AS active_holds ON true"
    };
}

const MATCHING: &str = concat!(
    "WITH matching_items AS (SELECT item.item_id, item.account_id, item.catalog_catalog_item_id, item.product_id, \
        item.selected_options, item.graded_card, item.storage_location_id, item.total_quantity, \
        COALESCE(active_holds.held_quantity, 0) AS held_quantity, \
        item.total_quantity - COALESCE(active_holds.held_quantity, 0) AS available_quantity, \
        item.acquisition_cost_amount, item.acquisition_cost_currency_code, item.created_at, item.updated_at, \
        COUNT(*) OVER()::integer AS total_count \
        FROM inventory_items AS item",
    held!()
);

const CATALOG: &str = " LEFT JOIN inventory_catalog_items AS catalog_item ON catalog_item.catalog_item_id = item.catalog_catalog_item_id";

const PAGED: &str = "), paged_items AS (SELECT * FROM matching_items ORDER BY updated_at DESC, item_id ASC LIMIT $2 OFFSET $3) \
    SELECT item.total_count, item.item_id, item.account_id, item.catalog_catalog_item_id, item.product_id, \
        item.selected_options, item.graded_card, item.storage_location_id, location.name AS storage_location_name, \
        location.ship_from_code, location.ship_from_address, item.total_quantity, item.held_quantity, item.available_quantity, \
        item.acquisition_cost_amount::text AS acquisition_cost_amount, item.acquisition_cost_currency_code, \
        item.created_at, item.updated_at \
    FROM paged_items AS item \
    INNER JOIN inventory_storage_locations AS location ON location.storage_location_id = item.storage_location_id \
    ORDER BY item.updated_at DESC, item.item_id ASC";

const ONE: &str = concat!(
    "SELECT item.item_id, item.account_id, item.catalog_catalog_item_id, item.product_id, item.selected_options, \
        item.graded_card, item.storage_location_id, location.name AS storage_location_name, location.ship_from_code, \
        location.ship_from_address, item.total_quantity, COALESCE(active_holds.held_quantity, 0) AS held_quantity, \
        item.total_quantity - COALESCE(active_holds.held_quantity, 0) AS available_quantity, \
        item.acquisition_cost_amount::text AS acquisition_cost_amount, item.acquisition_cost_currency_code, \
        item.created_at, item.updated_at \
    FROM inventory_items AS item \
    INNER JOIN inventory_storage_locations AS location ON location.storage_location_id = item.storage_location_id",
    held!(),
    " WHERE item.item_id = $1 AND item.account_id = $2"
);

const HOLDS: &str = "SELECT hold_id, account_id, item_id, quantity, reason, notes, purpose, source_ref, expires_at, status, \
        created_at, updated_at, released_at, release_reason \
    FROM inventory_holds WHERE item_id = $1 AND account_id = $2 ORDER BY created_at DESC, hold_id DESC";

const LEDGER: &str = "SELECT ledger_entry_id, item_id, account_id, occurred_at, kind, quantity_delta, hold_quantity, purpose, reason, \
        CASE WHEN kind = 'adjusted' THEN COALESCE(reason_code, 'correction') ELSE reason_code END AS reason_code, \
        note, sale_price_amount::text AS sale_price_amount, channel, source_ref, actor, event_type, stream_id, \
        stream_version::integer AS stream_version, recorded_at \
    FROM inventory_item_ledger WHERE item_id = $1 AND account_id = $2 \
    ORDER BY occurred_at DESC, ledger_entry_id DESC LIMIT 50";

const NAMES: &str = "SELECT catalog_item_id, language_code, title, subtitle, card_variant, product_schema \
    FROM inventory_catalog_items WHERE catalog_item_id = ANY($1::text[])";

const ALLOCATION: &str = "SELECT account_id, inventory_item_id, mode, partitions, set_at, allocation_revision \
    FROM inventory_channel_stock_allocations WHERE account_id = $1 AND inventory_item_id = $2";

/// Folds the same letters in SQL as [`folded`] does here.
fn folded_sql(value: &str) -> String {
    format!("translate({value}, '{ACCENTED}', '{PLAIN}')")
}

fn folded(text: &str) -> String {
    static LETTERS: LazyLock<HashMap<char, char>> =
        LazyLock::new(|| ACCENTED.chars().zip(PLAIN.chars()).collect());
    let plain = |letter| LETTERS.get(&letter).copied().unwrap_or(letter);
    text.nfc().map(plain).collect()
}

/// `escapeLikePattern`
fn escaped(word: &str) -> String {
    let mut out = String::with_capacity(word.len());
    for letter in word.chars() {
        if matches!(letter, '\\' | '%' | '_') {
            out.push('\\');
        }
        out.push(letter);
    }
    out
}

/// `searchPatterns`: one for each different word that is looked for.
fn patterns(search: &str) -> Vec<String> {
    let search = search.replace('\0', " ");
    let text: String = js::trim(&search).chars().take(LONGEST_SEARCH).collect();
    let text = folded(&text).to_lowercase();
    let words = text
        .split(js::is_whitespace)
        .filter(|word| !word.is_empty());
    let words = distinct(words).into_iter().take(MOST_WORDS);
    words.map(|word| format!("%{}%", escaped(word))).collect()
}

/// How many of an item nobody holds.
const FREE: &str = "item.total_quantity - COALESCE(active_holds.held_quantity, 0)";

/// Which items of an account are asked for, beside by the words of a search.
#[derive(Clone, Copy, Default)]
pub struct Narrowed<'a> {
    pub card: Option<&'a str>,
    pub product: Option<&'a str>,
    pub place: Option<&'a str>,
    pub availability: Option<Availability>,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Availability {
    Available,
    Held,
    Out,
}

impl<'a> Narrowed<'a> {
    fn texts(self) -> impl Iterator<Item = (&'static str, &'a str)> {
        let texts = [
            ("catalog_catalog_item_id", self.card),
            ("product_id", self.product),
            ("storage_location_id", self.place),
        ];
        texts
            .into_iter()
            .filter_map(|(column, text)| Some((column, text?)))
    }
}

/// The statement of a page, with a condition for each of so many words and for all that narrows it.
fn page_sql(words: usize, narrowed: Narrowed<'_>) -> String {
    let mut sql = String::from(MATCHING);
    if words > 0 {
        sql.push_str(CATALOG);
    }
    sql.push_str(" WHERE item.account_id = $1");
    let known = folded_sql(
        "concat_ws(' ', catalog_item.title, catalog_item.subtitle, catalog_item.card_number, catalog_item.card_variant)",
    );
    let sku = folded_sql("sku.normalized_seller_sku");
    for at in 4..4 + words {
        let _ = write!(
            sql,
            " AND ({known} ILIKE ${at} OR (item.catalog_catalog_item_id, item.selected_options) IN \
                (SELECT sku.catalog_item_id, sku.selected_options FROM inventory_import_account_sku_mappings AS sku \
                WHERE sku.account_id = $1 AND {sku} ILIKE ${at}))"
        );
    }
    for (at, (column, _)) in narrowed.texts().enumerate() {
        let _ = write!(sql, " AND item.{column} = ${}", 4 + words + at);
    }
    let _ = match narrowed.availability {
        None => Ok(()),
        Some(Availability::Available) => write!(sql, " AND {FREE} > 0"),
        Some(Availability::Held) => {
            write!(sql, " AND COALESCE(active_holds.held_quantity, 0) > 0")
        }
        Some(Availability::Out) => write!(sql, " AND {FREE} = 0"),
    };
    sql.push_str(PAGED);
    sql
}

/// `GET /items`
pub async fn list(db: &Pool, account: &str, query: &Query) -> Result<Answer, Failed> {
    list_of(db, account, query, Narrowed::default()).await
}

/// `listInventoryItems`
pub async fn list_of(
    db: &Pool,
    account: &str,
    query: &Query,
    narrowed: Narrowed<'_>,
) -> Result<Answer, Failed> {
    let page = match page(query, USUAL as f64, MOST) {
        Ok(page) => page,
        Err(refused) => return Ok(refused),
    };
    let patterns = patterns(js::trim(query.get("search").unwrap_or_default()));
    let sql = page_sql(patterns.len(), narrowed);
    let read = async |limit: i64, offset: i64| {
        let mut binds = vec![Bind::Text(account), Bind::Whole(limit), Bind::Whole(offset)];
        binds.extend(patterns.iter().map(|pattern| Bind::Text(pattern)));
        binds.extend(narrowed.texts().map(|(_, text)| Bind::Text(text)));
        rows::all(db, &sql, &binds).await
    };
    let found = read(page.limit, page.offset).await?;
    // The count comes with the rows, so a page past the last item has none.
    let first = if found.is_empty() && page.offset > 0 {
        read(1, 0).await?.into_iter().next()
    } else {
        found.first().cloned()
    };
    let total = match &first {
        Some(row) => counted(Some(row), "total_count")?,
        None => 0,
    };
    let items = named(db, found).await?;
    let count = items.len();
    Ok(Answer::ok(json!({
        "items": items,
        "total": total,
        "count": count,
        // As they were given, and not as they were held.
        "limit": safe(query.get("limit"), USUAL),
        "offset": safe(query.get("offset"), 0),
    })))
}

/// `GET /items/{id}`: with its holds, the last of its history and what was paid for it.
pub async fn single(db: &Pool, account: &str, id: &str) -> Result<Answer, Failed> {
    let binds = [Bind::Text(id), Bind::Text(account)];
    let row = rows::all(db, ONE, &binds).await?;
    if row.is_empty() {
        return Ok(not_found(NOT_FOUND));
    }
    let holds = rows::all(db, HOLDS, &binds).await?;
    let ledger = rows::all(db, LEDGER, &binds).await?;
    let mut items = named(db, row).await?;
    let mut item = items.pop().ok_or_else(rows::unread)?;
    item.insert("holds".into(), json!(holds));
    item.insert("ledger".into(), json!(ledger));
    let Some(receipts) = receipts::history(db, account, id).await? else {
        return Ok(refused(receipts::UNAVAILABLE));
    };
    item.insert("receiptHistory".into(), receipts.into());
    Ok(Answer::ok(Value::Object(item)))
}

/// `enrichInventoryItemRows`: each item with what Inventory knows of its card.
async fn named(db: &Pool, items: Vec<Row>) -> Result<Vec<Row>, Failed> {
    let ids: Vec<&str> = items
        .iter()
        .map(|row| text(row, "catalog_catalog_item_id"))
        .collect::<Result<_, _>>()?;
    let cards = match distinct(ids) {
        ids if ids.is_empty() => HashMap::new(),
        ids => {
            let cards = rows::all(db, NAMES, &[Bind::Texts(&ids)]).await?;
            keyed(cards, "catalog_item_id")?
        }
    };
    items
        .into_iter()
        .map(|item| {
            let card = cards.get(text(&item, "catalog_catalog_item_id")?);
            Ok(enriched(item, card))
        })
        .collect()
}

fn enriched(mut item: Row, card: Option<&Row>) -> Row {
    item.shift_remove("total_count");
    let known = |column: &str| {
        let value = card.and_then(|card| card.get(column));
        value.cloned().unwrap_or_default()
    };
    let schema = known("product_schema");
    let schema = Some(&schema).filter(|schema| is_object(schema));
    let options = selection::stored(item.get("selected_options"));
    // A schema that cannot be read leaves only this item without words.
    let words = selection::summary(schema, &options).unwrap_or_default();
    if !item.get("graded_card").is_some_and(is_object) {
        item.insert("graded_card".into(), Value::Null);
    }
    if !item.get("ship_from_address").is_some_and(is_object) {
        let nowhere = json!({ "name": "", "line1": "", "city": "", "state": "", "postalCode": "", "country": "US" });
        item.insert("ship_from_address".into(), nowhere);
    }
    item.insert("selected_options".into(), Value::Array(options));
    item.insert("language_code".into(), known("language_code"));
    item.insert("item_title".into(), known("title"));
    item.insert("item_subtitle".into(), known("subtitle"));
    let variant = known("card_variant");
    let printing = variant.as_str().map(js::trim);
    let printing = printing.filter(|printing| !printing.is_empty());
    item.insert("card_variant".into(), json!(printing));
    let words = Some(words).filter(|words| !words.is_empty());
    item.insert("product_summary".into(), json!(words));
    item
}

/// `GET /items/{itemId}/channel-stock-allocation`: shared with every channel until it is set.
pub async fn allocation(db: &Pool, account: &str, id: &str) -> Result<Answer, Failed> {
    let binds = [Bind::Text(account), Bind::Text(id)];
    let row = rows::all(db, ALLOCATION, &binds).await?.into_iter().next();
    let allocation = match row {
        Some(row) => json!({
            "accountId": row["account_id"],
            "inventoryItemId": row["inventory_item_id"],
            "mode": row["mode"],
            "partitions": partitions(&row["partitions"]),
            "revision": counted(Some(&row), "allocation_revision")?,
            "setAt": row["set_at"],
        }),
        None => json!({
            "accountId": account,
            "inventoryItemId": id,
            "mode": "shared-pool",
            "partitions": [],
            "revision": 0,
            "setAt": null,
        }),
    };
    Ok(Answer::ok(json!({ "allocation": allocation })))
}

/// `decodePartitions`: those that are written as they should be.
fn partitions(stored: &Value) -> Vec<Value> {
    let known = |partition: &Value| {
        let channel = partition
            .as_object()?
            .get("channelConnectionId")?
            .as_str()?;
        let units = partition["units"].as_f64()?;
        let is_safe = units.fract() == 0.0 && units.abs() <= 9_007_199_254_740_991.0;
        is_safe.then(|| json!({ "channelConnectionId": channel, "units": units }))
    };
    let stored = stored.as_array().map(Vec::as_slice).unwrap_or_default();
    stored.iter().filter_map(known).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_search_is_its_different_words_without_their_accents() {
        for (search, words) in [
            ("", &[][..]),
            (" \0 ", &[]),
            ("Pok\u{e9}mon  pokemon\tBASE", &["%pokemon%", "%base%"]),
            // An accent of its own is one letter with the one before it.
            ("Poke\u{301}mon", &["%pokemon%"]),
            ("100%_\\", &["%100\\%\\_\\\\%"]),
            ("\u{df} \u{f8}", &["%\u{df}%", "%\u{f8}%"]),
            (
                "a b c d e f g h i j",
                &["%a%", "%b%", "%c%", "%d%", "%e%", "%f%", "%g%", "%h%"],
            ),
        ] {
            assert_eq!(patterns(search), words, "{search:?}");
        }
        assert_eq!(
            patterns(&"x".repeat(150)),
            [format!("%{}%", "x".repeat(100))]
        );
        assert_eq!(ACCENTED.chars().count(), PLAIN.chars().count());
    }

    #[test]
    fn a_word_has_its_own_condition() {
        assert!(!page_sql(0, Narrowed::default()).contains(CATALOG));
        let two = page_sql(2, Narrowed::default());
        assert_eq!(two.matches("ILIKE $4").count(), 2);
        assert_eq!(two.matches("ILIKE $5").count(), 2);
        assert!(!two.contains("$6"));
    }

    #[test]
    fn what_narrows_a_page_comes_after_its_words() {
        let narrowed = Narrowed {
            card: Some("cat_1"),
            place: Some("loc_1"),
            availability: Some(Availability::Held),
            ..Narrowed::default()
        };
        let sql = page_sql(1, narrowed);
        assert!(
            sql.contains(
                " AND item.catalog_catalog_item_id = $5 AND item.storage_location_id = $6"
            )
        );
        assert!(sql.contains(" AND COALESCE(active_holds.held_quantity, 0) > 0), paged_items"));
        assert!(!sql.contains("item.product_id = $") && !sql.contains("$7"));
        let free = |availability| {
            let narrowed = Narrowed {
                availability: Some(availability),
                ..Narrowed::default()
            };
            page_sql(0, narrowed)
        };
        assert!(free(Availability::Available).contains(&format!(" AND {FREE} > 0)")));
        assert!(free(Availability::Out).contains(&format!(" AND {FREE} = 0)")));
    }

    #[test]
    fn only_a_well_written_partition_is_told() {
        let stored = json!([
            { "units": 2, "channelConnectionId": "chc_1", "more": 1 },
            { "channelConnectionId": "chc_2", "units": 1.5 },
            { "channelConnectionId": 3, "units": 1 },
            [],
            null,
        ]);
        let told = partitions(&stored);
        let told: Vec<String> = told.iter().map(js::stringify).collect();
        assert_eq!(told, [r#"{"channelConnectionId":"chc_1","units":2}"#]);
        assert!(partitions(&json!({})).is_empty());
    }

    #[test]
    fn an_item_without_a_card_keeps_its_own_facts() {
        let item = json!({ "total_count": 1, "item_id": "inv_1", "selected_options": null, "graded_card": 1, "ship_from_address": null });
        let Value::Object(item) = item else { panic!() };
        let told = Value::Object(enriched(item, None));
        assert_eq!(
            told.to_string(),
            r#"{"item_id":"inv_1","selected_options":[],"graded_card":null,"ship_from_address":{"name":"","line1":"","city":"","state":"","postalCode":"","country":"US"},"language_code":null,"item_title":null,"item_subtitle":null,"card_variant":null,"product_summary":null}"#
        );
    }

    #[test]
    fn an_option_or_a_schema_that_cannot_be_read_costs_an_item_only_its_words() {
        let told = |schema: Value| {
            let options = json!([null, { "dimensionId": "form", "optionId": "raw" }, { "dimensionId": "condition" }]);
            let item = json!({ "item_id": "inv_1", "selected_options": options });
            let card = json!({ "title": "Weedle", "product_schema": schema });
            let told = enriched(item.as_object().unwrap().clone(), card.as_object());
            ["item_title", "selected_options", "product_summary"].map(|name| told[name].to_string())
        };
        let options = r#"[{"dimensionId":"form","optionId":"raw"}]"#;
        let title = r#""Weedle""#;
        let card = selection::tests::card();
        assert_eq!(told(card), [title, options, r#""Form: Raw""#]);
        assert_eq!(told(json!({})), [title, options, "null"]);
    }

    #[test]
    fn an_item_says_which_printing_it_is() {
        for (variant, told) in [
            (json!(" Foil "), json!("Foil")),
            (json!(" "), Value::Null),
            (Value::Null, Value::Null),
        ] {
            let row = |value: Value| value.as_object().unwrap().clone();
            let card = row(json!({ "card_variant": variant }));
            let item = enriched(row(json!({ "item_id": "inv_1" })), Some(&card));
            assert_eq!(item["card_variant"], told, "{card:?}");
        }
    }
}
