use super::flat;
use crate::card_origins::*;

const STORE_TS: &str = include_str!("../../../../../ebay-card-origins/read-model/store.ts");
const SCHEMA_TS: &str = include_str!("../../../../../ebay-card-origins/read-model/schema.ts");

#[test]
fn what_became_of_added_cards_is_kept_with_the_incumbent_statements() {
    let (store, schema) = (flat(STORE_TS), flat(SCHEMA_TS));
    let between = |from: &str| {
        let (_, text) = schema.split_once(from).unwrap();
        text.split_once("`;").unwrap().0.to_owned()
    };
    let managed = between("const managedSql = `").replace("${addedCardVariation}", "added");
    let added = between("const addedSql = `").replace("${managedSql}", &managed);
    let store = store
        .replace("${addedSql}", &added)
        .replace("${managedSql}", &managed);
    for sql in [ADDED, ADDED_THERE, MANAGED_THERE, TO_ADD] {
        assert!(store.contains(&format!("`{}`", flat(sql))), "{sql}");
    }
    assert!(store.contains("const searchLagSeconds = 60 * 60;") && LAG == 3600.0);
    assert!(store.contains("const daySeconds = 24 * 60 * 60;") && DAY == 86_400.0);
    assert!(
        store.contains("[target.accountId, target.connectionId, card.itemId, card.listingId],")
    );
    // All that each of these two does.
    let first = format!(
        "if (!reading) return; const latest = await db.query( `{}`, [bindingId, startedAt, daySeconds], ); if (!latest.rows.length) return;",
        flat(LATEST)
    );
    for (unless, sql, values) in [
        (
            first.as_str(),
            FOUND,
            "[bindingId, reading.live, reading.unclear, startedAt, searchLagSeconds]",
        ),
        (
            "if (!sales.length) return;",
            SOLD,
            "[bindingId, sales.map((sale) => sale.listingId), sales.map((sale) => sale.soldAt), searchLagSeconds]",
        ),
    ] {
        let whole = format!("{unless} await db.query( `{}`, {values}, ); }}", flat(sql));
        assert!(store.contains(&whole), "{whole}");
    }
    let orders = flat(include_str!(
        "../../../../../ebay-orders/read-model/added-cards.ts"
    ));
    assert!(orders.contains("export const addedCardVariation = \"added\";"));
}
