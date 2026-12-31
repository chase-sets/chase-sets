use super::*;

fn fact(version: i64, kind: &str, payload: Value) -> Fact {
    Fact {
        id: format!("evt_{version}"),
        stream: "catalog.product-measures-i".into(),
        version,
        position: version,
        kind: kind.into(),
        payload,
        recorded_at: String::new(),
        occurred_at: String::new(),
        trace_id: None,
    }
}

fn item(rules: Value, order: Value) -> Item {
    Item {
        id: "i".into(),
        blueprint: "bp".into(),
        categories: json!(["a", "b"]),
        fields: json!([null, { "fieldId": "count", "value": 1 }, { "fieldId": "form", "value": "box" }]),
        rules,
        order,
        applicability: json!([]),
    }
}

fn profile(version: &str) -> Profile {
    Profile {
        active: true,
        blueprint: None,
        categories: json!([]),
        options: json!([]),
        fields: json!([]),
        snapshot: json!({ "measureVersion": version }),
    }
}

fn ids(rules: Value, order: Value) -> Result<Vec<String>, Stop> {
    let found = products(&item(rules, order))?;
    Ok(found.into_iter().map(|product| product.id).collect())
}

/// The version of the profile each Product took.
fn taken(item: &Item, profiles: &[Profile]) -> Vec<(String, String)> {
    let measures = resolve(item, profiles).unwrap();
    let text = |measure: &Value, name: &str| measure[name].as_str().unwrap().to_owned();
    measures
        .iter()
        .map(|m| (text(m, "productId"), text(m, "measureVersion")))
        .collect()
}

#[test]
fn only_the_reactions_facts_with_an_object_payload_are_applied() {
    for kind in EVENT_TYPES {
        assert_eq!(subscribed(&fact(1, kind, json!({}))), Ok(true));
        assert_eq!(subscribed(&fact(1, kind, json!([]))), Err(Stop::Data));
    }
    assert_eq!(subscribed(&fact(1, RESOLVED, json!(null))), Ok(false));
    assert_eq!(item_id("catalog.item-x-1"), Ok("x-1"));
    assert_eq!(item_id("catalog.items-x"), Err(Stop::Poison));
}

#[test]
fn the_replay_matches_the_worker_graph_contract() {
    let contract: Value = serde_json::from_str(include_str!(
        "../../../../../tests/worker-graph.contract.json"
    ))
    .unwrap();
    assert!(REPLAY.valid());
    let found: Vec<&Value> = contract["runners"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|s| s["projectionName"] == json!(REPLAY.projection))
        .collect();
    assert_eq!(found.len(), 1);
    let s = found[0];
    assert_eq!(s["subscriptionName"], json!(REPLAY.subscription));
    assert_eq!(s["handlerKind"], json!("reaction"));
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
        "streamPrefixes",
    ] {
        assert_eq!(s[unset], json!("<undefined>"), "{unset}");
    }
    assert_eq!(s["inlineApply"], json!(false));
    assert_eq!(s["eventTypes"], json!(EVENT_TYPES));
    let (name, target) = (REPLAY.projection, REPLAY.target);
    let version = REPLAY.version;
    assert_eq!(
        REPLAY.checkpoint,
        format!("{name}:{}:v{version}", REPLAY.source)
    );
    assert_eq!(REPLAY.lease, format!("projection-group:{target}.{name}"));
}

/// Catalog declares a replay-only reaction group that owns no table.
#[test]
fn the_context_declares_the_reaction_and_its_reset() {
    let context: Value = serde_json::from_str(include_str!("../../../../../context.json")).unwrap();
    let named = |list: &str, key: &str| -> Vec<Value> {
        let groups = context[list].as_array().unwrap().iter();
        groups
            .filter(|g| g[key] == json!(REPLAY.projection))
            .cloned()
            .collect()
    };
    let groups = named("projectionGroups", "projectionName");
    assert_eq!(groups.len(), 1);
    assert_eq!(groups[0]["handlerKind"], json!("reaction"));
    assert_eq!(groups[0]["resetStrategy"], json!("replay-only"));
    assert_eq!(groups[0]["ownedTables"], json!(OWNED_TABLES));
    assert_eq!(groups[0]["sourceContextNames"], json!([REPLAY.source]));
    assert!(groups[0].get("projectionRevision").is_none());
    assert_eq!(REPLAY.revision, 1);
    let reactions = named("eventReactions", "reactionName");
    assert_eq!(reactions.len(), 1);
    assert_eq!(reactions[0]["sourceContextName"], json!(REPLAY.source));
    assert_eq!(reactions[0]["subscriptionVersion"], json!(REPLAY.version));
    assert_eq!(reactions[0]["eventTypes"], json!(EVENT_TYPES));
    let index = include_str!("../../../../../index.ts");
    for kind in EVENT_TYPES {
        let handler =
            format!("\"{kind}\": services.productMeasures.resolveMeasuresForCatalogItemEvent,");
        assert_eq!(index.matches(&handler).count(), 1, "{kind}");
    }
}

/// The incumbent rules this port follows, by the FNV-1a hash of each one's
/// text. A change to a rule fails here: port it, then pin its new hash.
#[test]
fn the_rules_are_the_incumbent_text() {
    let runtime = include_str!("../../../api/runtime.ts");
    let publication = include_str!("../../../api/publication.ts");
    let queries = include_str!("../../queries.ts");
    let pins = [
        (
            runtime,
            "const catalogItemStreamPrefix",
            "type ",
            0x101e_3337_a27c_8d49,
        ),
        (
            runtime,
            "async function resolveCatalogItemMeasures(",
            "type CatalogItemResolutionState",
            0xdd46_6404_4ae6_97b6,
        ),
        (
            runtime,
            "async function resolveMeasuresForCatalogItemEvent(",
            "async function replaceResolvedProductMeasuresAtomically(",
            0xc8dd_a6c2_d01b_278f,
        ),
        (
            runtime,
            "function resolveProductMeasures(",
            "async function replaceResolvedProductMeasures(",
            0x3772_9535_29dd_07ff,
        ),
        (
            runtime,
            "const catalogProductRowSql",
            "",
            0x6beb_2ddf_6f43_37d1,
        ),
        (
            publication,
            "const publicationPayloadBudgetBytes",
            "",
            0x4539_6f12_3534_813a,
        ),
        (
            queries,
            "export const optionApplicabilitySql",
            "export async function listProductMeasureProfiles(",
            0x42c9_994e_e505_7d6a,
        ),
        (
            queries,
            "export async function listProductMeasureProfiles(",
            "export async function listResolvedProductMeasuresByProductIds(",
            0xdaa9_efff_4c85_29b3,
        ),
        (
            queries,
            "export function fieldValuesFromUnknown(",
            "function selectedOptionsFromUnknown(",
            0x45f1_4aa2_ef4d_37d8,
        ),
        (
            queries,
            "function selectedOptionsFromUnknown(",
            "",
            0xf6a3_a47b_d2d9_22b4,
        ),
    ];
    let changed: Vec<_> = pins
        .iter()
        .filter_map(|(text, from, to, pin): &(&str, &str, &str, u64)| {
            let start = text.find(from).unwrap_or_else(|| panic!("{from}"));
            let end = match *to {
                "" => text.len(),
                to => start + text[start..].find(to).unwrap_or_else(|| panic!("{to}")),
            };
            let hash = text[start..end]
                .bytes()
                .filter(|b| *b != b'\r')
                .fold(0xcbf2_9ce4_8422_2325_u64, |hash, byte| {
                    (hash ^ u64::from(byte)).wrapping_mul(0x0100_0000_01b3)
                });
            (hash != *pin).then(|| format!("{from} {hash:#018x}"))
        })
        .collect();
    assert!(changed.is_empty(), "{changed:#?}");
}

#[test]
fn a_blueprint_names_every_product_its_rules_allow() {
    let grade = json!({ "dimensionId": "g", "allowedOptionIds": ["9", "10", "9"], "required": true,
        "appliesWhen": [{ "dimensionId": "f", "optionIds": ["slab"] }] });
    let form = json!({ "dimensionId": "f", "allowedOptions": [{ "optionId": "raw" }, { "optionId": "" }],
        "allowedOptionIds": ["slab"], "required": true });
    let language = json!({ "dimensionId": "l", "allowedOptionIds": ["en"] });
    assert_eq!(
        ids(
            json!([grade, form, language]),
            json!(["f", "g", "l", "gone"])
        )
        .unwrap(),
        [
            "i::f:raw|g:-|l:en|gone:-",
            "i::f:raw|g:-|l:-|gone:-",
            "i::f:slab|g:9|l:en|gone:-",
            "i::f:slab|g:9|l:-|gone:-",
            "i::f:slab|g:10|l:en|gone:-",
            "i::f:slab|g:10|l:-|gone:-",
        ]
    );
    // A required Dimension with no Option allows no Product; one before the
    // Dimension it depends on never applies.
    let bare = json!({ "dimensionId": "d", "required": true });
    assert!(ids(json!([bare]), json!(["d"])).unwrap().is_empty());
    assert_eq!(ids(json!([grade, form]), json!(["g"])).unwrap(), ["i::g:-"]);
    for (rules, order, expected) in [
        (json!([]), json!(["d"]), "i::"),
        (json!({}), json!(["d"]), "i::"),
        (json!([bare]), json!([]), "i::"),
        (json!([bare]), json!(null), "i::"),
        (
            json!([null, "x", {}]),
            json!(["d", null, 7]),
            "i::d:-|null:-|7:-",
        ),
    ] {
        assert_eq!(ids(rules, order).unwrap(), [expected]);
    }
}

#[test]
fn an_option_that_does_not_apply_to_the_rest_of_a_selection_names_no_product() {
    let rules = json!([
        { "dimensionId": "g", "allowedOptionIds": ["9", "black"], "required": true },
        { "dimensionId": "c", "allowedOptionIds": ["psa", "bgs"], "required": true },
        { "dimensionId": "l", "allowedOptionIds": ["gold"] },
    ]);
    let named = |applicability: Value| {
        let item = Item {
            applicability,
            ..item(rules.clone(), json!(["g", "c", "l"]))
        };
        let found = products(&item)?.into_iter().map(|product| product.id);
        Ok::<Vec<String>, Stop>(found.collect())
    };
    let every = [
        "i::g:9|c:psa|l:gold",
        "i::g:9|c:psa|l:-",
        "i::g:9|c:bgs|l:gold",
        "i::g:9|c:bgs|l:-",
        "i::g:black|c:psa|l:gold",
        "i::g:black|c:psa|l:-",
        "i::g:black|c:bgs|l:gold",
        "i::g:black|c:bgs|l:-",
    ];
    let clause =
        |dimension: &str, options: Value| json!({ "dimensionId": dimension, "optionIds": options });
    let option = |dimension: &str, option: &str, clauses: Value| json!({ "dimensionId": dimension, "optionId": option, "appliesWhen": clauses });
    // An Option without clauses always applies, and so does one that nothing
    // selects.
    for applies in [
        json!([]),
        json!([
            option("g", "black", json!([])),
            option("g", "9", json!(null))
        ]),
        json!([
            option("g", "10", json!([clause("c", json!([]))])),
            option("x", "black", json!([clause("c", json!([]))]))
        ]),
    ] {
        assert_eq!(named(applies).unwrap(), every);
    }
    // The first names a Dimension after its own, the second needs both clauses.
    let restricted = json!([
        option("g", "black", json!([clause("c", json!(["bgs", "cgc"]))])),
        option(
            "l",
            "gold",
            json!([
                clause("g", json!(["9", "black"])),
                clause("c", json!(["bgs"]))
            ])
        ),
    ]);
    assert_eq!(
        named(restricted).unwrap(),
        [every[1], every[2], every[3], every[6], every[7]]
    );
    // A clause on a Dimension that is not selected never holds.
    let never = json!([
        option("g", "9", json!([clause("x", json!(["y"]))])),
        option("g", "black", json!([clause("l", json!(["gold"]))]))
    ]);
    assert_eq!(named(never).unwrap(), [every[4], every[6]]);
    for (clauses, stop) in [
        (json!("bgs"), Stop::Poison),
        (json!([null]), Stop::Poison),
        (json!([clause("c", json!([{}]))]), Stop::Shape),
    ] {
        assert_eq!(named(json!([option("g", "9", clauses)])), Err(stop));
    }
    // The incumbent throws on one of the two and coerces the other.
    let odd = json!([{ "dimensionId": ["d"] }]);
    let throws = json!([option("d", "x", json!([null]))]);
    let both = Item {
        applicability: throws,
        ..item(odd, json!(["d"]))
    };
    assert_eq!(products(&both), Err(Stop::Poison));
    let odd = json!([option("d", "x", json!([clause("c", json!([{}]))]))]);
    let both = Item {
        applicability: odd,
        ..item(json!([{ "allowedOptions": [null] }]), json!(["d"]))
    };
    assert_eq!(products(&both), Err(Stop::Poison));
}

#[test]
fn a_dimension_the_order_holds_twice_keeps_its_last_option() {
    let rules = json!([{ "dimensionId": "d", "allowedOptionIds": ["x", "y", ""], "required": 1 }]);
    let found = products(&item(rules, json!(["d", "d"]))).unwrap();
    assert_eq!(found.len(), 9);
    let pair = |option: &str| ("d".to_owned(), option.to_owned());
    let named = |id: &str| {
        let named = found.iter().filter(|product| product.id == id);
        named.collect::<Vec<_>>()
    };
    assert!(
        named("i::d:y|d:y")
            .iter()
            .all(|product| product.selected == [pair("y"), pair("y")])
    );
    assert_eq!(named("i::d:y|d:y").len(), 3);
    // An Option without a name names a Product but is not a selection.
    assert!(
        named("i::d:|d:")
            .iter()
            .all(|product| product.selected.is_empty())
    );
}

#[test]
fn a_rule_the_incumbent_throws_on_quarantines_and_one_it_coerces_oddly_stalls() {
    for (rule, stop) in [
        (json!({ "allowedOptions": [null] }), Stop::Poison),
        (json!({ "allowedOptions": "raw" }), Stop::Poison),
        (json!({ "allowedOptionIds": {} }), Stop::Poison),
        (json!({ "appliesWhen": [null] }), Stop::Poison),
        (json!({ "appliesWhen": [{ "optionIds": 1 }] }), Stop::Poison),
        (json!({ "dimensionId": ["d"] }), Stop::Shape),
        (json!({ "allowedOptionIds": [{}] }), Stop::Shape),
        // The incumbent coerces the first and still throws on the second.
        (
            json!({ "allowedOptionIds": [["x"]], "appliesWhen": [null] }),
            Stop::Poison,
        ),
        (
            json!({ "allowedOptions": [{ "optionId": {} }, null] }),
            Stop::Poison,
        ),
        (
            json!({ "appliesWhen": [{ "optionIds": [{}] }, { "optionIds": 1 }] }),
            Stop::Poison,
        ),
    ] {
        assert_eq!(ids(json!([rule]), json!([])), Err(stop), "{rule}");
    }
    let throws = json!({ "allowedOptions": [null] });
    let stalls = json!({ "dimensionId": ["d"] });
    assert_eq!(ids(json!([stalls, throws]), json!([[]])), Err(Stop::Poison));
    let odd = Item {
        categories: json!([{}]),
        ..item(json!([throws]), json!([]))
    };
    assert_eq!(resolve(&odd, &[]), Err(Stop::Poison));
    let odd = Item {
        categories: json!([{}]),
        ..item(json!([]), json!([]))
    };
    assert_eq!(resolve(&odd, &[]), Err(Stop::Shape));
}

#[test]
fn a_product_takes_the_first_profile_it_matches() {
    let rules =
        json!([{ "dimensionId": "f", "allowedOptionIds": ["raw", "slab"], "required": true }]);
    let item = item(rules, json!(["f"]));
    let both = |version: &str| {
        vec![
            ("i::f:raw".to_owned(), version.to_owned()),
            ("i::f:slab".into(), version.into()),
        ]
    };
    let skipped = [
        Profile {
            active: false,
            ..profile("no")
        },
        Profile {
            blueprint: Some("other".into()),
            ..profile("no")
        },
        Profile {
            categories: json!(["a", "c"]),
            ..profile("no")
        },
        Profile {
            options: json!([{ "dimensionId": "f", "optionId": "gone" }]),
            ..profile("no")
        },
        Profile {
            fields: json!([{ "fieldId": "form", "value": "pack" }]),
            ..profile("no")
        },
        Profile {
            fields: json!([{ "fieldId": "form", "value": "box" }, { "fieldId": "other", "value": "box" }]),
            ..profile("no")
        },
    ];
    for (index, profile_skipped) in skipped.into_iter().enumerate() {
        assert_eq!(
            taken(&item, &[profile_skipped, profile("yes")]),
            both("yes"),
            "{index}"
        );
    }
    let matched = Profile {
        blueprint: Some("bp".into()),
        categories: json!(["b"]),
        // Entries without two texts match nothing and ask for nothing.
        options: json!([null, { "dimensionId": "f" }]),
        fields: json!([{ "fieldId": "form", "value": "box" }, { "fieldId": "count", "value": 1 }]),
        ..profile("first")
    };
    assert_eq!(taken(&item, &[matched, profile("later")]), both("first"));
    let unnamed = Profile {
        blueprint: Some(String::new()),
        ..profile("any")
    };
    assert_eq!(taken(&item, &[unnamed]), both("any"));
    let slab = Profile {
        options: json!([{ "dimensionId": "f", "optionId": "slab" }]),
        ..profile("slab")
    };
    assert_eq!(taken(&item, &[slab]), [("i::f:slab".into(), "slab".into())]);
}

#[test]
fn a_measure_is_the_snapshot_under_the_products_own_identity() {
    let rules = json!([{ "dimensionId": "f", "allowedOptionIds": ["raw"] }]);
    let item = item(rules, json!(["f"]));
    let stored = Profile {
        snapshot: json!({ "unitWeightOunces": 0.07, "productId": "stored", "selectedOptions": [1] }),
        ..profile("v")
    };
    assert_eq!(
        resolve(&item, &[stored]).unwrap(),
        [
            json!({ "unitWeightOunces": 0.07, "catalogItemId": "i", "productId": "i::f:raw",
                "selectedOptions": [{ "dimensionId": "f", "optionId": "raw" }] }),
            json!({ "unitWeightOunces": 0.07, "catalogItemId": "i", "productId": "i::f:-", "selectedOptions": [] }),
        ]
    );
    let with = |snapshot| {
        resolve(
            &item,
            &[Profile {
                snapshot,
                ..profile("v")
            }],
        )
    };
    assert_eq!(with(json!(null)).unwrap().len(), 2);
    assert_eq!(with(json!("text")), Err(Stop::Shape));
}

fn measure(id: usize, note: usize) -> Value {
    json!({
        "catalogItemId": "i", "productId": format!("i::d:{id:04}"), "measureVersion": "x".repeat(note),
        "unitLengthInches": 3.5, "unitWidthInches": 2.5, "unitHeightInches": 0.1, "unitWeightOunces": 1,
        "selectedOptions": [{ "dimensionId": "d", "optionId": format!("{id:04}") }],
        "physicalFlags": ["rigid"], "stackBehavior": "stackable-thickness",
        "source": "profile", "confidence": "measured"
    })
}

fn stored(events: &[Decision], after: i64) -> Vec<Fact> {
    (after + 1..)
        .zip(events)
        .map(|(version, event)| fact(version, event.kind, event.payload.clone()))
        .collect()
}

fn copy(history: &[Fact]) -> Vec<Fact> {
    let facts = history.iter();
    facts
        .map(|f| fact(f.version, &f.kind, f.payload.clone()))
        .collect()
}

#[test]
fn a_publication_that_says_the_same_is_not_repeated() {
    let products = || vec![measure(1, 1), measure(2, 1)];
    let first = publish("i", &[], products()).unwrap();
    assert_eq!(first.len(), 1);
    assert_eq!(first[0].kind, RESOLVED);
    let history = stored(&first, 0);
    assert!(publish("i", &history, products()).unwrap().is_empty());
    let mut later = copy(&history);
    later.push(fact(2, "catalog.catalog-item.other", json!({})));
    assert!(publish("i", &later, products()).unwrap().is_empty());
    // 1 and 1.0 are one number.
    let mut float = products();
    float[0]["unitWeightOunces"] = json!(1.0);
    assert!(publish("i", &history, float).unwrap().is_empty());
    let mut reversed = products();
    reversed.reverse();
    assert_eq!(publish("i", &history, reversed).unwrap().len(), 1);
    assert_eq!(publish("i", &history, vec![]).unwrap().len(), 1);
}

#[test]
fn a_large_publication_is_recorded_in_parts_and_read_back() {
    let products: Vec<Value> = (0..300).map(|id| measure(id, 200)).collect();
    let events = publish("i", &[], products.clone()).unwrap();
    let (completion, parts) = events.split_last().unwrap();
    assert!(parts.len() > 1);
    assert_eq!(completion.kind, COMPLETED);
    assert_eq!(completion.payload["partCount"], parts.len());
    assert_eq!(completion.payload["productCount"], 300);
    for (index, part) in parts.iter().enumerate() {
        assert_eq!(
            (part.kind, &part.payload["partIndex"]),
            (PART_RECORDED, &json!(index))
        );
        assert!(bytes(&part.payload) <= BUDGET);
        // The next Product would not have fitted.
        if index + 1 < parts.len() {
            assert!(bytes(&part.payload) + bytes(&products[0]) + 1 > BUDGET);
        }
    }
    let history = stored(&events, 0);
    let again = |history: &[Fact]| publish("i", history, products.clone()).unwrap().len();
    assert_eq!(again(&history), 0);
    // An unfinished publication, one with a part missing, one with another
    // event among its parts and one that does not digest are published again.
    let last = history.len() - 1;
    assert_eq!(again(&history[..last]), events.len());
    assert_eq!(again(&history[1..]), events.len());
    let mut broken = copy(&history);
    broken[0].kind = "catalog.catalog-item.other".into();
    assert_eq!(again(&broken), events.len());
    let mut broken = copy(&history);
    broken[last].payload["productsDigest"] = json!("0".repeat(64));
    assert_eq!(again(&broken), events.len());
}

#[test]
fn a_publication_no_event_can_hold_is_refused() {
    assert_eq!(
        publish("i", &[], vec![measure(1, BUDGET)]),
        Err(Stop::TooLarge(Some(
            measure(1, 0)["productId"].as_str().unwrap().to_owned()
        )))
    );
    // Exactly the budget is one event; one byte more is parts.
    let spare = BUDGET - bytes(&json!({ "catalogItemId": "i", "products": [measure(1, 0)] }));
    assert_eq!(publish("i", &[], vec![measure(1, spare)]).unwrap().len(), 1);
    assert_eq!(
        publish("i", &[], vec![measure(1, spare + 1)]),
        Err(Stop::TooLarge(Some(
            measure(1, 0)["productId"].as_str().unwrap().to_owned()
        )))
    );
}
