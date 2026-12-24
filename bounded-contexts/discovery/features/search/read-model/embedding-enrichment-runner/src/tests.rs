use super::*;

#[test]
fn a_vector_is_written_as_javascript_writes_its_numbers() {
    assert_eq!(literal(&[]), "[]");
    assert_eq!(
        literal(&[1.0, -0.0, 0.1, -1e-7, 1.0 / 3.0, 5e-324, 0.000001]),
        "[1,0,0.1,-1e-7,0.3333333333333333,5e-324,0.000001]"
    );
}

#[cfg(feature = "native-postgres")]
#[test]
fn the_incumbent_still_reads_and_writes_this_way() {
    use crate::postgres::{DIRTY, Enrichment, MARK, STORE};

    let incumbent = include_str!("../../embedding-enrichment.ts");
    // This job reads neither what a row was embedded with nor from another place than
    // the first item.
    let (_, from) = incumbent
        .split_once("`SELECT item.catalog_item_id")
        .unwrap();
    let (select, _) = from.split_once('`').unwrap();
    let mut select = format!("SELECT item.catalog_item_id{select}");
    for (theirs, ours) in [
        ("            item.embedding_model,\n", ""),
        (",\n            item.embedding_updated_at\n", "\n"),
        (
            "       AND ($2::text IS NULL OR item.catalog_item_id > $2)\n",
            "",
        ),
        ("LIMIT $3", "LIMIT $2"),
    ] {
        assert_eq!(select.matches(theirs).count(), 1, "{theirs}");
        select = select.replace(theirs, ours);
    }
    assert_eq!(select, DIRTY);
    assert!(
        incumbent.contains("loadEmbeddingCandidates(input.db, input.provider.model, limit, null)")
    );
    assert!(incumbent.contains(MARK));
    assert!(incumbent.contains("[row.catalog_item_id, document.hash, row.embedded_text_hash]"));
    let store = STORE.replace("$2::text::halfvec", "$2::halfvec");
    assert!(incumbent.contains(&store));
    assert!(incumbent.contains(
        "[candidate.catalogItemId, halfVectorLiteral(vector), input.provider.model, candidate.document.hash]"
    ));

    let jobs = include_str!("../../../../../support/runtime-support/worker-jobs.ts");
    assert!(jobs.contains(&format!("\"{}\"", Enrichment::SCHEDULE.name)));
}
