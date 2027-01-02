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
    for sql in [ADDED, ADDED_THERE, MANAGED_THERE, TO_ADD, LOOK] {
        assert!(store.contains(&format!("`{}`", flat(sql))), "{sql}");
    }
    assert!(store.contains(&format!("{:?}", flat(SCANNED))));
    assert!(store.contains("const searchLagSeconds = 60 * 60;") && LAG == 3600.0);
    assert!(store.contains("const lookAgainSeconds = 3 * 60 * 60;") && LOOK_AGAIN == 10_800.0);
    assert!(store.contains("const daySeconds = 24 * 60 * 60;") && DAY == 86_400.0);
    for values in [
        "[target.accountId, target.connectionId, card.itemId, card.listingId],",
        "[environment, lookAgainSeconds, daySeconds],",
        "[streamId, version, daySeconds],",
    ] {
        assert!(store.contains(values), "{values}");
    }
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
    assert!(orders.contains(&format!("await db.query( `{}`, ); }}", flat(SALES))));
}

#[test]
fn the_cards_that_may_have_sold_are_taken_with_the_incumbent_statements() {
    let mut store = flat(STORE_TS);
    let texts = [
        (flat(SCHEMA_TS), "managedSql"),
        (flat(SCHEMA_TS), "watchedSql"),
        (store.clone(), "settledSql"),
        (store.clone(), "reachableSql"),
        (store.clone(), "goneSql"),
        (store.clone(), "onSaleSql"),
    ];
    // One stands in another, so the parts go in from the last to the first.
    for (from, name) in texts.iter().rev() {
        let (_, text) = from.split_once(&format!("const {name} = `")).unwrap();
        let (text, _) = text.split_once("`;").unwrap();
        store = store.replace(&format!("${{{name}}}"), text);
    }
    let store = store.replace("${addedCardVariation}", "added");
    // The database makes the name of a pause, and the ids are bound as texts.
    let hold = flat(HOLD)
        .replace("$2", "$3")
        .replace("$1", "$2")
        .replace("gen_random_uuid()", "$1::uuid");
    let finished = flat(FINISHED).replace("$3::text[]::uuid[]", "$3::uuid[]");
    for sql in [hold, finished, flat(CLOSED), flat(UNNAMED)] {
        assert!(store.contains(&format!("`{sql}`")), "{sql}");
    }
    assert!(store.contains("const slowestSeconds = 60 * 60;") && SLOWEST == 3600.0);
    assert!(store.contains("const settleSeconds = 5 * 60;") && SHOWN == 300.0);
    for text in [
        "[randomUUID(), slowestSeconds, settleSeconds],",
        "[hold.accountId, hold.itemId, hold.holdIds, hold.settled],",
    ] {
        assert!(store.contains(text), "{text}");
    }
}
