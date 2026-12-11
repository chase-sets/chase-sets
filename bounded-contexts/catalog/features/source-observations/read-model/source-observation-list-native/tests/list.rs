use catalog_source_observation_list::{
    InvalidCount, ListInput, ListResponse, Parameter, assemble, plan,
};

#[test]
fn list_is_ordered_and_bounded_without_returning_raw_provider_payload() {
    let read = plan(ListInput::default());
    assert_eq!(
        read.count.sql.trim_end(),
        "SELECT COUNT(*) as count FROM catalog_source_observations"
    );
    assert!(read.count.parameters.is_empty());
    assert!(
        read.page
            .sql
            .contains("ORDER BY observed_at DESC, observation_id ASC")
    );
    assert!(read.page.sql.ends_with("LIMIT $1 OFFSET $2"));
    assert!(!read.page.sql.contains("source_payload"));
    assert!(!read.page.sql.contains("SELECT *"));
    for name in [
        "source_updated_at",
        "observed_at",
        "promoted_at",
        "updated_at",
    ] {
        assert!(read.page.sql.contains(&format!(
            "to_char({name} AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.US\"Z\"') AS {name}"
        )));
    }
    assert_eq!(
        read.page.parameters,
        [Parameter::Integer(50), Parameter::Integer(0)]
    );
}

#[test]
fn count_and_page_use_the_same_catalog_scope_and_only_page_gets_pagination() {
    let read = plan(ListInput {
        provider: Some(" \u{feff} "),
        source: Some(" tcgdex "),
        language: Some(" en "),
        product_line_id: Some(" pokemon "),
        series_id: Some(" sv "),
        expansion_id: Some(" SV1 "),
        set_id: Some("ignored-set"),
        status: Some(" eligible "),
        search: Some("  Pikachu %_  "),
        limit: Some(1.9),
        offset: Some(2.9),
    });
    let filter = "WHERE provider_key = $1 AND language_code = $2 AND coalesce(source_payload->>'productLineId', source_payload->'detail'->>'productLineId', normalized->>'productLineId', normalized->'mergeIdentity'->>'productLineId') = $3 AND normalized->>'seriesId' = $4 AND (LOWER(normalized->>'setId') = LOWER($5) OR LOWER(normalized->>'expansionId') = LOWER($5) OR LOWER(normalized->>'setName') = LOWER($5) OR LOWER(normalized->>'expansionName') = LOWER($5)) AND status = ANY($6::text[]) AND to_tsvector('simple', coalesce(normalized->>'name', '') || ' ' || coalesce(normalized->>'expansionName', normalized->>'setName', '') || ' ' || external_key) @@ plainto_tsquery('simple', $7)";
    assert_eq!(
        read.count.sql,
        format!("SELECT COUNT(*) as count FROM catalog_source_observations {filter}")
    );
    assert!(read.page.sql.contains(filter));
    assert!(read.page.sql.ends_with("LIMIT $8 OFFSET $9"));
    assert!(!read.page.sql.contains("Pikachu"));
    assert_eq!(
        read.count.parameters,
        [
            Parameter::Text("tcgdex"),
            Parameter::Text("en"),
            Parameter::Text("pokemon"),
            Parameter::Text("sv"),
            Parameter::Text("SV1"),
            Parameter::TextArray(&["observed", "changed"]),
            Parameter::Text("Pikachu %_"),
        ]
    );
    assert_eq!(&read.page.parameters[..7], read.count.parameters.as_slice());
    assert_eq!(
        &read.page.parameters[7..],
        [Parameter::Integer(1), Parameter::Integer(2)]
    );
}

#[test]
fn another_provider_uses_exact_coordinate_keys_and_literal_status() {
    let read = plan(ListInput {
        provider: Some(" scryfall "),
        source: Some("tcgdex"),
        expansion_id: Some(" "),
        set_id: Some(" dmu "),
        status: Some("promoted"),
        limit: Some(0.0),
        offset: Some(f64::INFINITY),
        ..ListInput::default()
    });
    assert_eq!(
        read.count.sql,
        "SELECT COUNT(*) as count FROM catalog_source_observations WHERE provider_key = $1 AND ((normalized->>'setId') = $2 OR (normalized->>'expansionId') = $2 OR (normalized->>'setName') = $2) AND status = $3"
    );
    assert_eq!(
        read.page.parameters,
        [
            Parameter::Text("scryfall"),
            Parameter::Text("dmu"),
            Parameter::Text("promoted"),
            Parameter::Integer(50),
            Parameter::Integer(0),
        ]
    );
}

#[test]
fn clamps_truncated_numbers_and_does_not_trim_nel() {
    let page = |limit, offset| {
        plan(ListInput {
            search: Some("\u{0085}"),
            limit: Some(limit),
            offset: Some(offset),
            ..ListInput::default()
        })
        .page
        .parameters
    };
    assert_eq!(
        page(9_000.0, 90_000.0),
        [
            Parameter::Text("\u{0085}"),
            Parameter::Integer(500),
            Parameter::Integer(10_000)
        ]
    );
    assert_eq!(
        page(0.9, -2.9),
        [
            Parameter::Text("\u{0085}"),
            Parameter::Integer(1),
            Parameter::Integer(0)
        ]
    );
    assert_eq!(
        page(f64::NAN, -0.0),
        [
            Parameter::Text("\u{0085}"),
            Parameter::Integer(50),
            Parameter::Integer(0)
        ]
    );
}

#[test]
fn response_keeps_the_page_length_distinct_from_total_and_refuses_invalid_totals() {
    assert_eq!(
        assemble(Some(3), vec!["observation-2"]),
        Ok(ListResponse {
            items: vec!["observation-2"],
            total: 3,
            count: 1,
        })
    );
    assert_eq!(assemble::<()>(Some(0), vec![]).unwrap().count, 0);
    assert_eq!(assemble::<()>(None, vec![]), Err(InvalidCount::Missing));
    for total in [-1, 1 << 53] {
        assert_eq!(
            assemble::<()>(Some(total), vec![]),
            Err(InvalidCount::OutOfRange)
        );
    }
}
