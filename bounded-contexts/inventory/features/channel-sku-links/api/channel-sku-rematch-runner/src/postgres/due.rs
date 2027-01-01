//! `claimProductReadWork`, `hasEnrichmentWork` and `hasLinks`: which SKUs a seller's extension is to read next, for the API that
//! asks it. All of one turn are on one product of TCGplayer's, so that one read answers them.

use chase_sets_projection_runner::postgres::{Error, Handler};
use std::{collections::HashMap, sync::LazyLock};

/// A column of a row, as the type it is used as.
macro_rules! get {
    ($row:expr, $at:expr) => {
        $row.try_get($at).map_err(|_| Error::State)
    };
}

/// `productKeyPattern`
const PRODUCT: &str = "^product:[1-9][0-9]{0,15}$";

/// `cardWordsSql`
fn words(value: &str) -> String {
    format!(
        "btrim(regexp_replace(translate(lower({value}), 'àáâãäåçèéêëìíîïñòóôõöùúûüý', 'aaaaaaceeeeiiiinooooouuuuy'), '[^a-z0-9]+', ' ', 'g'))"
    )
}

/// `cardKeySql` of a card, which has an index.
fn card_key() -> String {
    let words = words("card.title");
    let digits = "substring(split_part(card.card_number, '/', 1) from '([0-9]+)[^0-9]*$')";
    format!(
        "(CASE WHEN {digits} IS NULL
    THEN NULLIF(regexp_replace({words}, ' sealed product$', ''), '')
    ELSE NULLIF(split_part({words}, ' ', 1), '') || '|' || regexp_replace({digits}, '^0+([0-9])', '\\1') END)"
    )
}

/// `sameSetSql`
fn same_set() -> String {
    let set = words("regexp_replace(link.listing->>'setName', '^.*(: | - )', '')");
    let set = format!("NULLIF({set}, '')");
    let card = words("coalesce(card.subtitle, '')");
    format!("coalesce(position(' ' || {set} || ' ' in ' ' || {card} || ' ') > 0, false)")
}

/// `candidatesSql`: the cards a listing looks like, where the catalog does not name its SKU.
fn candidates() -> String {
    let (key, same_set) = (card_key(), same_set());
    format!(
        "FROM inventory_catalog_items AS card
    JOIN inventory_catalog_external_catalog_item_references AS product
      ON product.catalog_item_id = card.catalog_item_id AND product.provider_key = 'tcgplayer'
        AND product.external_key ~ '{PRODUCT}'
    WHERE {key} = link.card_key AND card.status = 'active'
      AND substr(product.external_key, 9) <> ALL(link.refused_product_ids)
      AND (cardinality(link.refused_product_ids) < 8 OR {same_set})
      AND NOT EXISTS (SELECT 1 FROM inventory_catalog_external_product_references AS own
        WHERE own.provider_key = 'tcgplayer' AND own.external_key = 'sku:' || link.sku_id)"
    )
}

/// `readableSql`: whether there is a product to read.
fn readable() -> String {
    let candidates = candidates();
    format!(
        "((SELECT count(*) = 1 AND bool_and(named_product.external_key ~ '{PRODUCT}')
    FROM inventory_catalog_external_product_references AS named_sku
    JOIN inventory_catalog_external_catalog_item_references AS named_product
      ON named_product.provider_key = 'tcgplayer' AND named_product.catalog_item_id = named_sku.catalog_item_id
        AND named_product.external_key LIKE 'product:%'
    WHERE named_sku.provider_key = 'tcgplayer' AND named_sku.external_key = 'sku:' || link.sku_id) OR EXISTS (SELECT 1 {candidates}))"
    )
}

/// Whether anything waits to be read, now or later.
static WAITS: LazyLock<String> = LazyLock::new(|| {
    let readable = readable();
    format!(
        "SELECT 1 FROM inventory_channel_sku_links AS link
     WHERE link.account_id = $1 AND link.provider_key = 'tcgplayer' AND link.state = 'matching' AND link.facts IS NULL
       AND NOT link.ignored AND {readable}
     LIMIT 1"
    )
});
const ANY: &str = "SELECT 1 FROM inventory_channel_sku_links WHERE account_id = $1 AND provider_key = 'tcgplayer' LIMIT 1";
/// The SKU that has waited longest, and the card the catalog says it is of.
static FIRST: LazyLock<String> = LazyLock::new(|| {
    let readable = readable();
    format!(
        "SELECT link.sku_id, reference.catalog_item_id
       FROM inventory_channel_sku_links AS link
       LEFT JOIN inventory_catalog_external_product_references AS reference
         ON reference.provider_key = 'tcgplayer' AND reference.external_key = 'sku:' || link.sku_id
       WHERE link.account_id = $1 AND link.provider_key = 'tcgplayer'
         AND link.state = 'matching' AND link.facts IS NULL AND NOT link.ignored AND link.next_attempt_at <= $2::text::timestamptz
         AND {readable}
       -- The due index alone orders this, so the scan stops at the first SKU that can be read.
       ORDER BY link.next_attempt_at
       LIMIT 1
       FOR UPDATE OF link SKIP LOCKED"
    )
});
/// The product of the card it looks like most.
static LIKELY: LazyLock<String> = LazyLock::new(|| {
    let (candidates, same_set) = (candidates(), same_set());
    format!(
        "SELECT best.product_id
         FROM inventory_channel_sku_links AS link
         CROSS JOIN LATERAL (
           SELECT substr(product.external_key, 9) AS product_id
           {candidates}
           ORDER BY {same_set} DESC, length(product.external_key), product.external_key
           LIMIT 1
         ) AS best
         WHERE link.account_id = $1 AND link.provider_key = 'tcgplayer' AND link.sku_id = $2"
    )
});
/// The other SKUs that look like that card.
static ALIKE: LazyLock<String> = LazyLock::new(|| {
    let candidates = candidates();
    format!(
        "SELECT link.sku_id
         FROM inventory_channel_sku_links AS link
         JOIN inventory_channel_sku_links AS head
           ON head.account_id = link.account_id AND head.provider_key = link.provider_key AND head.sku_id = $3
         WHERE link.account_id = $1 AND link.provider_key = 'tcgplayer' AND link.sku_id <> $3
           AND link.state = 'matching' AND link.facts IS NULL AND NOT link.ignored AND link.next_attempt_at <= $2::text::timestamptz
           AND link.card_key = head.card_key AND link.listing->>'setName' = head.listing->>'setName'
           AND EXISTS (SELECT 1 {candidates} AND product.external_key = 'product:' || $4::text)
         ORDER BY length(link.sku_id), link.sku_id
         LIMIT $5
         FOR UPDATE OF link SKIP LOCKED"
    )
});
/// The other SKUs of the card the catalog names.
const SIBLINGS: &str = "SELECT link.sku_id
         FROM inventory_channel_sku_links AS link
         JOIN inventory_catalog_external_product_references AS reference
           ON reference.provider_key = 'tcgplayer' AND reference.external_key = 'sku:' || link.sku_id
         WHERE link.account_id = $1 AND link.provider_key = 'tcgplayer' AND link.sku_id <> $3
           AND link.state = 'matching' AND link.facts IS NULL AND NOT link.ignored AND link.next_attempt_at <= $2::text::timestamptz
           AND reference.catalog_item_id = $4
         ORDER BY length(link.sku_id), link.sku_id
         LIMIT $5
         FOR UPDATE OF link SKIP LOCKED";
const TAKE: &str = "UPDATE inventory_channel_sku_links AS link
       SET attempts = link.attempts + 1, claim_generation = link.claim_generation + 1,
         candidate_product_id = $5, next_attempt_at = $3::text::timestamptz, updated_at = $4::text::timestamptz
       WHERE link.account_id = $1 AND link.provider_key = 'tcgplayer' AND link.sku_id = ANY($2::text[])
       RETURNING link.sku_id, link.evidence_digest, link.claim_generation";
/// `readTcgplayerProductIdsForSkus`
const PRODUCTS: &str =
    "SELECT sku.external_key AS sku_key, array_agg(DISTINCT product.external_key) AS product_keys
     FROM inventory_catalog_external_product_references AS sku
     JOIN inventory_catalog_external_catalog_item_references AS product
       ON product.provider_key = 'tcgplayer' AND product.catalog_item_id = sku.catalog_item_id
         AND product.external_key LIKE 'product:%'
     WHERE sku.provider_key = 'tcgplayer' AND sku.external_key = ANY($1::text[])
     GROUP BY sku.external_key";

/// A SKU that is to be read, until its time is over or it is asked for again.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Work {
    pub sku: String,
    pub evidence: String,
    pub claim: i64,
    /// None for one whose product the catalog does not say, or not for sure.
    pub product: Option<String>,
}

/// Whether the account has a SKU that is still to be read.
pub async fn waits(handler: &Handler<'_>, account: &str) -> Result<bool, Error> {
    is_any(handler, &WAITS, account).await
}

/// Whether it has one at all.
pub async fn is_known(handler: &Handler<'_>, account: &str) -> Result<bool, Error> {
    is_any(handler, ANY, account).await
}

async fn is_any(handler: &Handler<'_>, sql: &'static str, account: &str) -> Result<bool, Error> {
    let statement = handler.prepare(sql).await?;
    Ok(!handler.query(&statement, &[&account]).await?.is_empty())
}

/// Takes the SKUs of one product that are due at `at`, at most `most` of them, until `until`. Both are times as
/// JavaScript writes them.
pub async fn take(
    handler: &mut Handler<'_>,
    account: &str,
    most: i64,
    (at, until): (&str, &str),
) -> Result<Vec<Work>, Error> {
    let first = handler.prepare(&FIRST).await?;
    let first = handler.query(&first, &[&account, &at]).await?;
    let Some(first) = first.first() else {
        return Ok(Vec::new());
    };
    let (first, card): (String, Option<String>) = (get!(first, 0)?, get!(first, 1)?);
    let mut candidate: Option<String> = None;
    if card.is_none() {
        let likely = handler.prepare(&LIKELY).await?;
        let likely = handler.query(&likely, &[&account, &first]).await?;
        // The catalog has changed since, and the next turn sees it as it is then.
        let Some(likely) = likely.first() else {
            return Ok(Vec::new());
        };
        candidate = Some(get!(likely, 0)?);
    }
    let (sql, like): (&'static str, _) = match &candidate {
        Some(product) => (&ALIKE, product),
        None => (SIBLINGS, card.as_ref().ok_or(Error::State)?),
    };
    let more = handler.prepare(sql).await?;
    let more = handler
        .query(&more, &[&account, &at, &first, like, &(most - 1)])
        .await?;
    let mut skus = vec![first];
    for row in &more {
        skus.push(get!(row, 0)?);
    }
    let keys: Vec<String> = skus.iter().map(|sku| format!("sku:{sku}")).collect();
    let take = handler.prepare(TAKE).await?;
    let taken = handler
        .query(&take, &[&account, &skus, &until, &at, &candidate])
        .await?;
    let products = handler.prepare(PRODUCTS).await?;
    let products = handler.query(&products, &[&keys]).await?;
    let mut known = HashMap::new();
    for row in &products {
        let (sku, products): (String, Vec<String>) = (get!(row, 0)?, get!(row, 1)?);
        if let [product] = &products[..]
            && let Some(product) = product_id(product)
        {
            known.insert(sku, product.to_owned());
        }
    }
    let mut work = Vec::with_capacity(taken.len());
    for row in &taken {
        let sku: String = get!(row, 0)?;
        let named = known.get(&format!("sku:{sku}"));
        work.push(Work {
            product: candidate.as_ref().or(named).cloned(),
            evidence: get!(row, 1)?,
            claim: get!(row, 2)?,
            sku,
        });
    }
    work.sort_by(|one, other| (one.sku.len(), &one.sku).cmp(&(other.sku.len(), &other.sku)));
    Ok(work)
}

/// `/^product:([1-9]\d{0,15})$/`
fn product_id(key: &str) -> Option<&str> {
    let id = key.strip_prefix("product:")?;
    let is_one = (1..=16).contains(&id.len())
        && !id.starts_with('0')
        && id.bytes().all(|byte| byte.is_ascii_digit());
    is_one.then_some(id)
}

#[cfg(test)]
mod tests {
    use super::*;

    const STORE_TS: &str = include_str!("../../../../read-model/store.ts");
    const CARD_KEY_TS: &str = include_str!("../../../../read-model/card-key.ts");
    const RUNTIME_TS: &str = include_str!("../../../runtime.ts");

    /// The text between the first two backticks after `from`.
    fn template(source: &str, from: &str) -> String {
        let (_, rest) = source.split_once(from).expect(from);
        rest.split('`').nth(1).expect(from).to_owned()
    }

    fn flat(text: &str) -> String {
        text.split_whitespace().collect::<Vec<_>>().join(" ")
    }

    /// The TypeScript's statement, with what it is made of put in.
    fn incumbent(from: &str) -> String {
        let words_of =
            |value: &str| template(CARD_KEY_TS, "function cardWordsSql").replace("${value}", value);
        let digits =
            template(CARD_KEY_TS, "const digits =").replace("${number}", "card.card_number");
        let key = template(CARD_KEY_TS, "const digits =");
        assert!(key.starts_with("substring("));
        let (_, key) = CARD_KEY_TS.split_once("const digits =").unwrap();
        let key = template(key, "return")
            .replace("${digits}", &digits)
            .replace("${words}", &words_of("card.title"))
            .replace("\\\\1", "\\1");
        let set = template(CARD_KEY_TS, "function setWordsSql")
            .replace("${setName}", "link.listing->>'setName'");
        let (_, same) = STORE_TS.split_once("function sameSetSql").unwrap();
        let same = template(same, "return")
            .replace("${set}", &format!("NULLIF({}, '')", words_of(&set)))
            .replace("${card}", &words_of("coalesce(card.subtitle, '')"));
        let candidates = template(STORE_TS, "function candidatesSql(")
            .replace("${productKeyPattern}", PRODUCT)
            .replace("${cardKeySql(\"card.title\", \"card.card_number\")}", &key)
            .replace("${maxRefusedProducts}", "8")
            .replace("${sameSetSql(link)}", &same)
            .replace("${link}", "link");
        let referenced = template(STORE_TS, "function referencedSql(")
            .replace("${productKeyPattern}", PRODUCT)
            .replace("${link}", "link");
        let readable = template(STORE_TS, "function readableSql(")
            .replace("${referencedSql(link)}", &referenced)
            .replace("${candidatesSql(link)}", &candidates);
        let statement = template(STORE_TS, from)
            .replace("${readableSql(\"link\")}", &readable)
            .replace("${candidatesSql(\"link\")}", &candidates)
            .replace("${sameSetSql(\"link\")}", &same);
        assert!(!statement.contains("${"), "{statement}");
        flat(&statement)
    }

    #[test]
    fn the_statements_are_the_typescript_ones() {
        assert!(STORE_TS.contains("const maxRefusedProducts = 8;"));
        assert!(STORE_TS.contains(&format!("const productKeyPattern = \"{PRODUCT}\";")));
        let own = |text: &str| flat(&text.replace("::text::timestamptz", ""));
        for (native, from) in [
            (&**WAITS, "function hasMatchingChannelSkuLinks("),
            (ANY, "function hasChannelSkuLinks("),
            (&**FIRST, "const first = await db.query<"),
            (&**LIKELY, "const candidates = await db.query<"),
            (&**ALIKE, "if (input.limit > 1 && candidate !== null) {"),
            (SIBLINGS, "} else if (input.limit > 1) {"),
            (PRODUCTS, "const result = await db.query<{ sku_key: string;"),
        ] {
            assert_eq!(own(native), incumbent(from), "{from}");
        }
        let (_, one) = STORE_TS
            .split_once("function claimDueChannelSkuLinksForOneProduct(")
            .unwrap();
        let take = flat(&template(one, "const result = await db.query<RawRow>("));
        let take = take.replace(
            "RETURNING link.*",
            "RETURNING link.sku_id, link.evidence_digest, link.claim_generation",
        );
        assert_eq!(own(TAKE), take);
    }

    #[test]
    fn a_turn_is_made_as_the_typescript_makes_it() {
        let runtime = flat(RUNTIME_TS);
        for rule in [
            "const rows = await claimDueChannelSkuLinksForOneProduct(deps.db, { accountId: input.accountId, limit: input.limit, leaseUntil: new Date(Date.parse(at) + input.leaseSeconds * 1000).toISOString(), now: at, });",
            "productId: row.candidateProductId ?? products.get(row.skuId) ?? null,",
        ] {
            assert!(runtime.contains(rule), "{rule}");
        }
        let store = flat(STORE_TS);
        for rule in [
            "const head = first.rows[0]; if (!head) return [];",
            "if (head.catalog_item_id === null) {",
            "candidate = candidates.rows[0]?.product_id ?? null;",
            "if (candidate === null) return [];",
            "[input.accountId, skuIds, input.leaseUntil, input.now, candidate],",
            "return result.rows.map(toRow).sort((left, right) => compareSku(left.skuId, right.skuId));",
            "row.product_keys.length === 1 ? /^product:([1-9]\\d{0,15})$/.exec(row.product_keys[0]!)?.[1] : null;",
        ] {
            assert!(store.contains(rule), "{rule}");
        }
        for (key, id) in [
            ("product:7", Some("7")),
            ("product:07", None),
            ("product:", None),
            ("product:12345678901234567", None),
            ("7", None),
        ] {
            assert_eq!(product_id(key), id, "{key}");
        }
    }
}
