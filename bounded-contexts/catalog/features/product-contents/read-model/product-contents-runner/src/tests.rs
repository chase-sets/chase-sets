use super::*;
use serde_json::json;

fn map(value: Value) -> Map<String, Value> {
    match value {
        Value::Object(map) => map,
        other => panic!("{other}"),
    }
}

fn s(text: &str) -> Option<String> {
    Some(text.to_owned())
}

fn stored(version: i64, kind: &str, options: Value) -> Stored {
    Stored {
        version,
        kind: kind.into(),
        payload: json!({"containerCatalogItemId": "ci_1", "containerSelectedOptions": options}),
    }
}

fn pair(dimension: &str, option: &str) -> Pair {
    (dimension.into(), option.into())
}

#[test]
fn the_replay_names_the_incumbent_group() {
    assert!(REPLAY.valid());
    assert_eq!(REPLAY.checkpoint, format!("{PROJECTION}:catalog:v1"));
    assert_eq!(
        REPLAY.lease,
        format!("projection-group:catalog.{PROJECTION}")
    );
}

/// The replay is the incumbent subscription as Catalog's worker graph
/// declares it, so a change there fails here.
#[test]
fn the_replay_matches_the_worker_graph_contract() {
    let contract: Value = serde_json::from_str(include_str!(
        "../../../../../tests/worker-graph.contract.json"
    ))
    .unwrap();
    let found: Vec<&Value> = contract["runners"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|s| s["projectionName"] == json!(PROJECTION))
        .collect();
    assert_eq!(found.len(), 1);
    let s = found[0];
    assert_eq!(s["subscriptionName"], json!(REPLAY.subscription));
    assert_eq!(s["handlerKind"], json!("projection"));
    assert_eq!(s["sourceContextName"], json!(REPLAY.source));
    assert_eq!(s["targetContextName"], json!(REPLAY.target));
    assert_eq!(s["subscriptionVersion"], json!(REPLAY.version));
    assert_eq!(s["checkpointKey"], json!(REPLAY.checkpoint));
    assert_eq!(s["errorPolicy"], json!("strict-per-stream"));
    assert_eq!(
        s["checkpointBatchSize"],
        json!(REPLAY.checkpoint_stride.get())
    );
    assert!(matches!(REPLAY.cascades, Cascades::Disabled));
    for unset in [
        "projectionCascadeChunkSize",
        "projectionTransactionTimeoutMs",
        "projectionStatementTimeoutMs",
    ] {
        assert_eq!(s[unset], json!("<undefined>"), "{unset}");
    }
    assert_eq!(s["inlineApply"], json!(false));
    assert_eq!(s["streamPrefixes"], json!(STREAM_PREFIXES));
    assert_eq!(s["eventTypes"], json!(EVENT_TYPES));
    let handlers: Vec<&str> = s["handlers"]
        .as_object()
        .unwrap()
        .keys()
        .map(String::as_str)
        .collect();
    assert_eq!(handlers, EVENT_TYPES);
}

/// Catalog declares a truncating group over the one table, with no revision
/// of its own.
#[test]
fn the_context_declares_the_reset_and_tables() {
    let context: Value = serde_json::from_str(include_str!("../../../../../context.json")).unwrap();
    let groups: Vec<&Value> = context["projectionGroups"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|g| g["projectionName"] == json!(PROJECTION))
        .collect();
    assert_eq!(groups.len(), 1);
    assert_eq!(groups[0]["resetStrategy"], json!("truncate-owned-tables"));
    assert_eq!(groups[0]["ownedTables"], json!(OWNED_TABLES));
    assert_eq!(groups[0]["sourceContextNames"], json!([REPLAY.source]));
    assert_eq!(groups[0]["requiredDuringBootstrap"], json!(false));
    assert!(groups[0].get("projectionRevision").is_none());
    assert_eq!(REPLAY.revision, 1);
    assert_eq!(
        TRUNCATE,
        format!("TRUNCATE TABLE {}", OWNED_TABLES.join(", "))
    );
}

/// The handler, the guard, the stream read and the statements are the
/// incumbent's text, with their binds in order, so a change there fails here.
#[test]
fn the_statements_are_the_incumbent_text() {
    let runtime = include_str!("../../../api/runtime.ts");
    for text in [
        r#"        projectionName: "catalog-product-contents-projection",
        handlers: {
          "catalog.product-contents.resolved": async (event, context) => {
            await replaceResolvedProductContents(
              deps,
              resolveProjectionDb(context, deps.db),
              event.data as ProductContentsResolvedFact,
              event.streamVersion,
              "ambient",
            );
          },
        },"#,
        r#"  if (await shouldWriteResolvedProductContents(deps, db, fact, factVersion)) {
    await replaceResolvedProductContentsRows(db, fact);
  }"#,
        r#"  await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
    `catalog.product-contents:${fact.containerCatalogItemId}`,
  ]);
  const { retained } = await readProductContentsAuthoringState(
    deps,
    fact.containerCatalogItemId,
    fact.containerSelectedOptions ?? undefined,
    db,
  );
  return !retained || retained.streamVersion <= factVersion;"#,
        r#"  const normalizedSelectedOptions = normalizeOptionalSelectedOptions(selectedOptions);
  const streamId = `catalog.product-contents-${normalizeRequiredId(
    containerCatalogItemId,
    "Product Contents require a container Catalog Item.",
  )}`;"#,
        r#"      ? { readStream: (input) => readInTransaction(transactionDb, input) }"#,
        r#"  const existingEvents = await readCompleteStream(reader, { streamId });"#,
        r#"  const resolved = [...existingEvents]
    .reverse()
    .find(
      (event) =>
        event.eventType === "catalog.product-contents.resolved" &&
        sameSelectedOptions(
          (event.payload as ProductContentsResolvedFact).containerSelectedOptions,
          normalizedSelectedOptions,
        ),
    );"#,
        r#"    stableHash(normalizeOptionalSelectedOptions(left ?? undefined)) ===
    stableHash(normalizeOptionalSelectedOptions(right ?? undefined))"#,
        r#"  const normalized = selectedOptions
    .map((entry) => ({
      dimensionId: entry.dimensionId.trim(),
      optionId: entry.optionId.trim(),
    }))
    .filter((entry) => entry.dimensionId.length > 0 && entry.optionId.length > 0)"#,
        r#"  ensureUniqueBy(
    normalized,
    (entry) => entry.dimensionId,
    "Product Contents selected options must be unique per dimension.",
  );"#,
        r#"  const normalized = value.trim();
  assert(normalized.length > 0, message);"#,
        "  return value === null || value === undefined ? null : JSON.stringify(value);",
        r#"    [fact.containerCatalogItemId, fact.containerProductId],
  );

  for (const line of fact.lines) {"#,
        r#"      [
        line.lineId,
        line.containerCatalogItemId,
        jsonOrNull(line.containerSelectedOptions),
        line.containerProductId,
        line.containedCatalogItemId,
        jsonOrNull(line.containedSelectedOptions),
        line.containedProductId,
        line.quantity,
        line.contentTypeId,
        JSON.stringify(line.contentTypeDisplayName ?? localizedTextMapFromEnglish(line.contentTypeId)),
        line.contentTypeDiscoverySearchWeight,
        line.inclusionPolicyId,
        line.inclusionPolicyDisplayName ? JSON.stringify(line.inclusionPolicyDisplayName) : null,
        JSON.stringify(line.provenance),
        line.resolutionStatus,
        line.targetLifecycleStatus,
        fact.resolvedFactHash,
        fact.resolverVersion,
        fact.resolvedAt,
      ],"#,
    ] {
        assert_eq!(runtime.matches(text).count(), 1, "{text}");
    }
    for sql in [DELETE_SQL, UPSERT_SQL] {
        assert_eq!(runtime.matches(&format!("`{sql}`")).count(), 1, "{sql}");
    }
    let store =
        include_str!("../../../../../../../infrastructure/event-core-postgres/event-store.ts");
    assert!(store.contains(
        "    WHERE stream_id = $1\n      AND stream_version >= $2\n    ORDER BY stream_version ASC\n    LIMIT $3"
    ));
    assert!(store.contains("    readStreamInTransaction: readStream,"));
    let storage = include_str!("../../../../../../../contracts/event-core/storage.ts");
    assert!(storage.contains(&format!(
        "export const EVENT_STORE_READ_PAGE_SIZE_MAX = {STREAM_PAGE};"
    )));
    let localization = include_str!("../../../../../../../contracts/localization/core.ts");
    assert!(localization.contains(
        "export function localizedTextMapFromEnglish(value: string): LocalizedTextMap {\n  return normalizeLocalizedTextMap({\n    defaultLocale,\n    values: { en: value },\n  });"
    ));
}

#[test]
fn a_selection_is_trimmed_filtered_and_compared_as_a_set() {
    assert_eq!(selection(None), Ok(None));
    assert_eq!(selection(Some(&Value::Null)), Ok(None));
    assert_eq!(selection(Some(&json!([]))), Ok(Some(vec![])));
    assert_eq!(
        selection(Some(&json!([
            {"dimensionId": " d2 ", "optionId": "o2\u{a0}"},
            {"dimensionId": "d1", "optionId": "o1", "extra": [1]},
            {"dimensionId": "d3", "optionId": "  "},
            {"dimensionId": "", "optionId": "o4"}
        ]))),
        Ok(Some(vec![pair("d1", "o1"), pair("d2", "o2")]))
    );
    // A repeated dimension throws only after blank pairs are dropped.
    assert_eq!(
        selection(Some(&json!([
            {"dimensionId": "d1", "optionId": "o1"},
            {"dimensionId": " d1", "optionId": "o2"}
        ]))),
        Err(Stop::Poison("a dimension is selected twice"))
    );
    assert!(
        selection(Some(&json!([
            {"dimensionId": "d1", "optionId": "o1"},
            {"dimensionId": "d1", "optionId": " "}
        ])))
        .is_ok()
    );
}

#[test]
fn a_selection_the_incumbent_cannot_normalize_throws() {
    for bad in [
        json!("x"),
        json!({}),
        json!(1),
        json!(true),
        json!([null]),
        json!(["d1"]),
        json!([[]]),
        json!([{"dimensionId": 1, "optionId": "o1"}]),
        json!([{"dimensionId": "d1"}]),
        json!([{"dimensionId": "d1", "optionId": null}]),
    ] {
        assert!(
            matches!(selection(Some(&bad)), Err(Stop::Poison(_))),
            "{bad}"
        );
    }
}

#[test]
fn a_dimension_outside_printable_ascii_stalls() {
    for id in ["caf\u{e9}", "a\u{1}b", "a\tb", "\u{1f600}"] {
        assert_eq!(
            selection(Some(&json!([{"dimensionId": id, "optionId": "o1"}]))),
            Err(Stop::Selection),
            "{id:?}"
        );
        // An option id is only compared for equality, so it does not stall.
        assert_eq!(
            selection(Some(&json!([{"dimensionId": "d1", "optionId": id}]))),
            Ok(Some(vec![pair("d1", id)])),
            "{id:?}"
        );
    }
    // A trimmed edge or a dropped blank pair is not compared.
    assert!(
        selection(Some(
            &json!([{"dimensionId": "d1", "optionId": "\u{a0}o1\t"}])
        ))
        .is_ok()
    );
    assert!(selection(Some(&json!([{"dimensionId": "d\u{e9}", "optionId": " "}]))).is_ok());
}

#[test]
fn the_target_locks_the_untrimmed_id_and_reads_the_trimmed_stream() {
    let t = target(&map(
        json!({"containerCatalogItemId": " ci_1 ", "containerSelectedOptions": null}),
    ))
    .unwrap();
    assert_eq!(t.lock, "catalog.product-contents: ci_1 ");
    assert_eq!(t.stream, "catalog.product-contents-ci_1");
    assert_eq!(t.selection, None);
    for bad in [
        json!({}),
        json!({"containerCatalogItemId": 7}),
        json!({"containerCatalogItemId": [" "]}),
        json!({"containerCatalogItemId": " \n"}),
    ] {
        assert!(
            matches!(target(&map(bad.clone())), Err(Stop::Poison(_))),
            "{bad}"
        );
    }
    // The selection is normalized before the id is read: its throw comes
    // first, then the id's, and only then the stall.
    assert_eq!(
        target(&map(
            json!({"containerCatalogItemId": "ci_1", "containerSelectedOptions": [{"dimensionId": "\u{e9}", "optionId": "o"}]})
        )),
        Err(Stop::Selection)
    );
    assert_eq!(
        target(&map(
            json!({"containerCatalogItemId": 7, "containerSelectedOptions": "x"})
        )),
        Err(Stop::Poison("selected options are not an array"))
    );
    for id in [json!(7), json!(" ")] {
        assert!(
            matches!(
                target(&map(
                    json!({"containerCatalogItemId": id, "containerSelectedOptions": [{"dimensionId": "\u{e9}", "optionId": "o"}]})
                )),
                Err(Stop::Poison(_))
            ),
            "{id}"
        );
    }
}

#[test]
fn the_newest_resolved_fact_with_the_same_selection_guards_the_write() {
    let none = Target {
        lock: String::new(),
        stream: String::new(),
        selection: None,
    };
    let one = Target {
        selection: Some(vec![pair("d1", "o1"), pair("d2", "o2")]),
        ..Target {
            lock: String::new(),
            stream: String::new(),
            selection: None,
        }
    };
    let history = vec![
        stored(1, "catalog.product-contents.replaced", json!(null)),
        stored(2, RESOLVED, json!(null)),
        stored(3, "catalog.product-contents.replaced", json!([])),
        stored(
            4,
            RESOLVED,
            json!([{"dimensionId": "d2", "optionId": "o2"}, {"dimensionId": "d1", "optionId": "o1"}]),
        ),
        stored(5, RESOLVED, json!([])),
    ];
    // No selection: version 2 is the newest match.
    assert_eq!(writes(&none, &history, 1), Ok(false));
    assert_eq!(writes(&none, &history, 2), Ok(true));
    assert_eq!(writes(&none, &history, 9), Ok(true));
    // The same pairs in another order match version 4.
    assert_eq!(writes(&one, &history, 3), Ok(false));
    assert_eq!(writes(&one, &history, 4), Ok(true));
    // An empty selection is not no selection.
    let empty = Target {
        selection: Some(vec![]),
        ..Target {
            lock: String::new(),
            stream: String::new(),
            selection: None,
        }
    };
    assert_eq!(writes(&empty, &history, 4), Ok(false));
    // No match, and an empty stream, write.
    let other = Target {
        selection: Some(vec![pair("d9", "o9")]),
        ..Target {
            lock: String::new(),
            stream: String::new(),
            selection: None,
        }
    };
    assert_eq!(writes(&other, &history, 1), Ok(true));
    assert_eq!(writes(&none, &[], 1), Ok(true));
}

#[test]
fn a_newer_resolved_fact_the_incumbent_cannot_normalize_throws_first() {
    let none = Target {
        lock: String::new(),
        stream: String::new(),
        selection: None,
    };
    let history = vec![
        stored(2, RESOLVED, json!(null)),
        stored(4, RESOLVED, json!("x")),
    ];
    assert!(matches!(writes(&none, &history, 2), Err(Stop::Poison(_))));
    // Older than the match, it is never visited.
    let history = vec![
        stored(2, RESOLVED, json!("x")),
        stored(4, RESOLVED, json!(null)),
    ];
    assert_eq!(writes(&none, &history, 4), Ok(true));
    // A replaced fact's selection is not read.
    let history = vec![stored(4, "catalog.product-contents.replaced", json!("x"))];
    assert_eq!(writes(&none, &history, 4), Ok(true));
}

#[test]
fn a_newer_resolved_fact_with_a_dimension_outside_printable_ascii_is_not_the_match() {
    let fact = Target {
        lock: String::new(),
        stream: String::new(),
        selection: Some(vec![pair("d1", "o1")]),
    };
    // It cannot equal the fact's printable selection, so the older match decides.
    let newer = json!([{"dimensionId": "d\u{e9}", "optionId": "o1"}]);
    let same = json!([{"dimensionId": "d1", "optionId": "o1"}]);
    let history = vec![
        stored(2, RESOLVED, same.clone()),
        stored(5, RESOLVED, newer.clone()),
    ];
    assert_eq!(writes(&fact, &history, 3), Ok(true));
    let history = vec![stored(4, RESOLVED, same), stored(5, RESOLVED, newer)];
    assert_eq!(writes(&fact, &history, 3), Ok(false));
}

#[test]
fn a_throw_anywhere_in_a_written_fact_outranks_a_bind_stall() {
    // An array product id stalls the delete, but lines that are not iterable throw.
    let fact =
        map(json!({"containerCatalogItemId": "ci_1", "containerProductId": ["p"], "lines": {}}));
    assert!(matches!(statements(&fact), Err(Stop::Poison(_))));
    // An object line id stalls the first upsert, but the next line is null.
    let fact = map(
        json!({"containerCatalogItemId": "ci_1", "lines": [{"lineId": {"x": 1}, "contentTypeDisplayName": "Card"}, null]}),
    );
    assert!(matches!(statements(&fact), Err(Stop::Poison(_))));
    // With no throw, the first stall decides.
    let fact = map(
        json!({"containerCatalogItemId": "ci_1", "containerProductId": ["p"], "lines": [{"lineId": {"x": 1}, "contentTypeDisplayName": "Card"}]}),
    );
    assert_eq!(
        statements(&fact),
        Err(Stop::ArrayBind("containerProductId"))
    );
    // Otherwise the delete comes first, then each line in order.
    let fact = map(
        json!({"containerCatalogItemId": "ci_1", "lines": [{"lineId": "l1", "contentTypeDisplayName": "Card"}, {"lineId": "l2", "contentTypeDisplayName": "Card"}]}),
    );
    let planned = statements(&fact).unwrap();
    assert_eq!(
        planned.iter().map(|s| s.sql).collect::<Vec<_>>(),
        [DELETE_SQL, UPSERT_SQL, UPSERT_SQL]
    );
    assert_eq!(planned[1].values[0].as_deref(), Some("l1"));
    assert_eq!(planned[2].values[0].as_deref(), Some("l2"));
    // An empty string of lines runs the delete alone.
    let fact = map(json!({"containerCatalogItemId": "ci_1", "lines": ""}));
    assert_eq!(statements(&fact).unwrap().len(), 1);
}

#[test]
fn a_page_must_continue_contiguously_with_readable_rows() {
    let row = |v: i64, p: Value, m: Value| (v, RESOLVED.to_owned(), p, m);
    assert_eq!(
        page(
            vec![
                row(3, json!({}), json!({})),
                row(4, json!({"a": 1}), json!(null))
            ],
            3
        )
        .map(|p| p.len()),
        Ok(2)
    );
    assert_eq!(page(vec![], 1), Ok(vec![]));
    for rows in [
        vec![row(2, json!({}), json!({}))],
        vec![row(1, json!({}), json!({})), row(3, json!({}), json!({}))],
        vec![row(1, json!([]), json!({}))],
        vec![row(1, json!({}), json!([]))],
        vec![row(1, json!({}), json!("x"))],
    ] {
        assert_eq!(page(rows, 1), Err(Stop::History));
    }
}

#[test]
fn the_delete_binds_the_untrimmed_container_and_its_product() {
    assert_eq!(
        delete(&map(
            json!({"containerCatalogItemId": " ci_1", "containerProductId": "ci_1::d1:o1"})
        )),
        Ok(Statement {
            sql: DELETE_SQL,
            values: vec![s(" ci_1"), s("ci_1::d1:o1")],
        })
    );
    assert_eq!(
        delete(&map(json!({"containerCatalogItemId": "ci_1"})))
            .unwrap()
            .values,
        vec![s("ci_1"), None]
    );
    assert_eq!(
        delete(&map(
            json!({"containerCatalogItemId": "ci_1", "containerProductId": ["p"]})
        )),
        Err(Stop::ArrayBind("containerProductId"))
    );
    assert_eq!(
        delete(&map(
            json!({"containerCatalogItemId": "ci_1", "containerProductId": {"p": 1}})
        )),
        Err(Stop::ObjectBind("containerProductId"))
    );
}

#[test]
fn the_lines_are_an_array_or_an_empty_string() {
    assert_eq!(
        lines(&map(json!({"lines": [1, 2]}))).map(<[Value]>::len),
        Ok(2)
    );
    assert_eq!(lines(&map(json!({"lines": ""}))).map(<[Value]>::len), Ok(0));
    assert_eq!(
        lines(&map(json!({"lines": "ab"}))),
        Err(Stop::Poison("a line is not an object"))
    );
    for bad in [
        json!({}),
        json!({"lines": null}),
        json!({"lines": {}}),
        json!({"lines": 3}),
    ] {
        assert_eq!(
            lines(&map(bad)),
            Err(Stop::Poison("the lines are not iterable"))
        );
    }
}

#[test]
fn a_line_binds_the_incumbent_values_in_order() {
    let fact = map(
        json!({"resolvedFactHash": "h1", "resolverVersion": 2, "resolvedAt": "2026-12-01T00:00:00.000Z"}),
    );
    let line = json!({
        "lineId": "l1",
        "containerCatalogItemId": "ci_1",
        "containerSelectedOptions": [{"optionId": "o1", "dimensionId": "d1"}],
        "containerProductId": "ci_1::d1:o1",
        "containedCatalogItemId": "ci_2",
        "containedSelectedOptions": null,
        "containedProductId": null,
        "quantity": 3,
        "contentTypeId": "booster",
        "contentTypeDisplayName": {"defaultLocale": "en", "values": {"en": "Booster"}},
        "contentTypeDiscoverySearchWeight": 0.25,
        "inclusionPolicyId": "pol",
        "inclusionPolicyDisplayName": {"defaultLocale": "en", "values": {"en": "Guaranteed"}},
        "provenance": {"source": "seed"},
        "resolutionStatus": "resolved",
        "targetLifecycleStatus": "published"
    });
    assert_eq!(
        upsert(&fact, &line),
        Ok(Statement {
            sql: UPSERT_SQL,
            values: vec![
                s("l1"),
                s("ci_1"),
                s(r#"[{"dimensionId":"d1","optionId":"o1"}]"#),
                s("ci_1::d1:o1"),
                s("ci_2"),
                None,
                None,
                s("3"),
                s("booster"),
                s(r#"{"defaultLocale":"en","values":{"en":"Booster"}}"#),
                s("0.25"),
                s("pol"),
                s(r#"{"defaultLocale":"en","values":{"en":"Guaranteed"}}"#),
                s(r#"{"source":"seed"}"#),
                s("resolved"),
                s("published"),
                s("h1"),
                s("2"),
                s("2026-12-01T00:00:00.000Z"),
            ],
        })
    );
}

#[test]
fn a_line_falls_back_and_binds_absent_members_as_the_incumbent_does() {
    let fact = map(json!({}));
    let values = |line: Value| upsert(&fact, &line).unwrap().values;
    // No display name: the trimmed content type id in English, or no values.
    assert_eq!(
        values(json!({"contentTypeId": " card "}))[9],
        s(r#"{"defaultLocale":"en","values":{"en":"card"}}"#)
    );
    assert_eq!(
        values(json!({"contentTypeId": " ", "contentTypeDisplayName": null}))[9],
        s(r#"{"defaultLocale":"en","values":{}}"#)
    );
    // Any other display name is its JSON text, even a string or false.
    assert_eq!(
        values(json!({"contentTypeDisplayName": "Card"}))[9],
        s(r#""Card""#)
    );
    assert_eq!(
        values(json!({"contentTypeDisplayName": false}))[9],
        s("false")
    );
    // A falsy policy name binds NULL; a truthy one its JSON text.
    for falsy in [json!(""), json!(0), json!(-0.0), json!(false), json!(null)] {
        assert_eq!(
            values(json!({"contentTypeId": "c", "inclusionPolicyDisplayName": falsy.clone()}))[12],
            None,
            "{falsy}"
        );
    }
    assert_eq!(
        values(json!({"contentTypeId": "c", "inclusionPolicyDisplayName": "x"}))[12],
        s(r#""x""#)
    );
    assert_eq!(
        values(json!({"contentTypeId": "c", "inclusionPolicyDisplayName": []}))[12],
        s("[]")
    );
    // Missing provenance binds NULL; null provenance its JSON text.
    assert_eq!(values(json!({"contentTypeId": "c"}))[13], None);
    assert_eq!(
        values(json!({"contentTypeId": "c", "provenance": null}))[13],
        s("null")
    );
    // Selected options: null and missing bind NULL; anything else its JSON text.
    assert_eq!(
        values(json!({"contentTypeId": "c", "containerSelectedOptions": "x"}))[2],
        s(r#""x""#)
    );
    assert_eq!(
        values(json!({"contentTypeId": "c", "containedSelectedOptions": 1.5}))[5],
        s("1.5")
    );
    // Numbers and booleans bound directly go through String.
    let v = values(
        json!({"contentTypeId": 7, "contentTypeDisplayName": {}, "quantity": true, "lineId": 1e21}),
    );
    assert_eq!(
        (v[0].clone(), v[7].clone(), v[8].clone()),
        (s("1e+21"), s("true"), s("7"))
    );
}

#[test]
fn a_line_the_incumbent_cannot_read_throws_before_any_bind_refusal() {
    let fact = map(json!({"resolvedFactHash": ["h"]}));
    for line in [
        json!(null),
        json!("a"),
        json!(3),
        json!(true),
        json!([]),
        json!({}),
        json!({"contentTypeId": 7}),
        json!({"contentTypeId": null, "lineId": {"x": 1}}),
    ] {
        assert!(
            matches!(upsert(&fact, &line), Err(Stop::Poison(_))),
            "{line}"
        );
    }
    assert_eq!(
        upsert(&fact, &json!({"contentTypeId": "c", "lineId": {"x": 1}})),
        Err(Stop::ObjectBind("lineId"))
    );
    assert_eq!(
        upsert(&fact, &json!({"contentTypeId": "c"})),
        Err(Stop::ArrayBind("resolvedFactHash"))
    );
}

#[test]
fn only_resolved_facts_with_an_object_payload_are_read() {
    let row = |payload: Value| Fact {
        id: "evt_1".into(),
        stream: "catalog.product-contents-ci_1".into(),
        version: 2,
        position: 9,
        kind: RESOLVED.into(),
        payload,
        recorded_at: String::new(),
        occurred_at: String::new(),
        trace_id: None,
    };
    assert!(data(&row(json!({}))).is_ok());
    for bad in [json!([]), json!("x"), json!(null)] {
        assert_eq!(data(&row(bad)), Err(Stop::Data));
    }
}
