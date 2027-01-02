use chase_sets_discovery_set_browse::{
    GridResult, Picture, PrintingCount, ReferenceBatch, ReferenceRecord, SectionRow,
    SetBrowseError, SetBrowseReads, SetGrid, SetLookup, SetPrintings, SetRecord, SetSections,
    browse_set,
};
use serde_json::{Value, json};
use std::collections::HashMap;

#[derive(Debug, PartialEq, Eq)]
enum Call {
    Lookup(String),
    Printings(String),
    Batch(Vec<String>),
    Sections(String),
    Grid(Option<Vec<String>>),
}

#[derive(Default)]
struct Fixture {
    calls: Vec<Call>,
    set: Option<SetRecord>,
    graph: HashMap<String, ReferenceRecord>,
    total: Option<usize>,
    printings: Vec<PrintingCount>,
    sections: Vec<SectionRow>,
    fail_batch: bool,
}

impl SetBrowseReads for Fixture {
    type Item = &'static str;
    type Error = &'static str;

    async fn lookup_set(&mut self, read: SetLookup<'_>) -> Result<Option<SetRecord>, Self::Error> {
        assert_eq!(read.type_keys(), ["set", "expansion"]);
        assert!(
            read.statement()
                .contains("redirect.entity_kind = 'reference-record'")
        );
        assert!(
            read.statement()
                .contains("record.type_key = ANY($2::text[])")
        );
        assert!(
            read.statement()
                .contains("ORDER BY (record.slug = $1) DESC\n     LIMIT 1")
        );
        self.calls.push(Call::Lookup(read.slug.into()));
        Ok(self.set.take())
    }

    async fn reference_batch(
        &mut self,
        read: ReferenceBatch<'_>,
    ) -> Result<Vec<ReferenceRecord>, Self::Error> {
        assert!(
            read.statement()
                .ends_with("WHERE reference_record_id = ANY($1)")
        );
        self.calls.push(Call::Batch(read.ids.to_vec()));
        if self.fail_batch {
            return Err("synthetic reference read failed");
        }
        Ok(read
            .ids
            .iter()
            .filter_map(|id| self.graph.remove(id))
            .collect())
    }

    async fn set_printings(
        &mut self,
        read: SetPrintings<'_>,
    ) -> Result<Vec<PrintingCount>, Self::Error> {
        assert!(read.statement().contains("&& $1::text[]"));
        let [token] = read.tokens();
        self.calls.push(Call::Printings(token));
        Ok(self.printings.clone())
    }

    async fn set_sections(
        &mut self,
        read: SetSections<'_>,
    ) -> Result<Vec<SectionRow>, Self::Error> {
        assert_eq!(read.type_keys(), ["set", "expansion"]);
        assert!(read.statement().contains("record.reference_record_id = $1"));
        self.calls.push(Call::Sections(read.release_id.into()));
        Ok(self.sections.clone())
    }

    async fn search_grid(
        &mut self,
        read: SetGrid<'_>,
    ) -> Result<GridResult<Self::Item>, Self::Error> {
        assert_eq!(
            read,
            SetGrid {
                reference_id: "ref_set",
                type_key: "expansion",
                edition: read.edition,
                status: "active",
                limit: 60,
                include_total: true,
                load_facets: false,
                load_market_summaries: true,
            },
        );
        let edition = read.edition.map(|of| of.field_values.clone());
        self.calls.push(Call::Grid(edition));
        Ok(GridResult {
            total: self.total,
            items: vec!["item-2", "item-1"],
        })
    }
}

fn set(status: &str, attributes: Value) -> SetRecord {
    SetRecord {
        reference_record_id: "ref_set".into(),
        type_key: "expansion".into(),
        key: "new".into(),
        slug: "new-set".into(),
        name: "New Set".into(),
        attributes,
        logo: Some(Picture {
            url: "https://assets.test/logo.webp".into(),
            width: 640,
            height: 231,
        }),
        symbol: None,
        status: status.into(),
        updated_at: "2026-11-30 00:00:00+00".into(),
    }
}

fn node(id: &str, type_key: &str, name: &str, edges: &[&str]) -> (String, ReferenceRecord) {
    (
        id.into(),
        ReferenceRecord {
            reference_record_id: id.into(),
            type_key: type_key.into(),
            name: name.into(),
            attributes: json!({}),
            relationships: Value::Array(
                edges.iter().map(|id| json!({"referenceId": id})).collect(),
            ),
        },
    )
}

#[tokio::test]
async fn keeps_404_inputs_and_reference_errors_from_running_the_grid() {
    for selected in [
        None,
        Some(set("draft", json!({}))),
        Some(set("archived", json!({}))),
    ] {
        let mut fixture = Fixture {
            set: selected,
            ..Fixture::default()
        };
        assert!(
            browse_set(&mut fixture, "old-set", None)
                .await
                .unwrap()
                .is_none()
        );
        assert_eq!(fixture.calls, [Call::Lookup("old-set".into())]);
    }

    let mut fixture = Fixture {
        set: Some(set("active", json!({}))),
        fail_batch: true,
        ..Fixture::default()
    };
    assert_eq!(
        browse_set(&mut fixture, "old-set", None).await.unwrap_err(),
        SetBrowseError::Read("synthetic reference read failed")
    );
    assert_eq!(
        fixture.calls,
        [
            Call::Lookup("old-set".into()),
            Call::Printings("9:expansionref_set".into()),
            Call::Batch(vec!["ref_set".into()])
        ]
    );
}

#[tokio::test]
async fn refuses_a_null_relationship_before_reading_the_grid() {
    let (root, mut record) = node("ref_set", "expansion", "New Set", &[]);
    record.relationships = json!([null]);
    let mut fixture = Fixture {
        set: Some(set("active", json!({}))),
        graph: HashMap::from([(root, record)]),
        ..Fixture::default()
    };
    assert_eq!(
        browse_set(&mut fixture, "new-set", None).await.unwrap_err(),
        SetBrowseError::NullRelationship
    );
    assert_eq!(
        fixture.calls,
        [
            Call::Lookup("new-set".into()),
            Call::Printings("9:expansionref_set".into()),
            Call::Batch(vec!["ref_set".into()])
        ]
    );
}

#[tokio::test]
async fn uses_the_resolved_reference_for_the_grid_and_serializes_the_original_wire_fields() {
    let mut fixture = Fixture {
        set: Some(set(
            "active",
            serde_json::from_str(
                r#"{
            "z-set-code":"  ABC ", "abbreviation":"second", "release-date":" 2026-11-30 ",
            "card-count":" 24 ", "printed-card-count":99
        }"#,
            )
            .unwrap(),
        )),
        graph: HashMap::from([
            node(
                "ref_set",
                "expansion",
                "New Set",
                &["leaf", "near", "missing", "near"],
            ),
            node("leaf", "series", "Series", &["deep", "ref_set"]),
            node("near", "product-line", "Nearest Game", &["ref_set"]),
            node("deep", "product-line", "Deeper Game", &[]),
        ]),
        total: Some(68),
        ..Fixture::default()
    };

    let result = browse_set(&mut fixture, "old-set", None)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        serde_json::to_value(result).unwrap(),
        json!({
            "reference_record_id":"ref_set", "type_key":"expansion", "key":"new",
            "slug":"new-set", "name":"New Set", "code":"  ABC ", "game":"Nearest Game",
            "logo":{"url":"https://assets.test/logo.webp","width":640,"height":231}, "symbol":null,
            "release_date":" 2026-11-30 ", "reference_card_count":24, "status":"active",
            "item_count":68, "editions":[], "edition":null, "release":null, "sections":[], "items":["item-2","item-1"], "updated_at":"2026-11-30 00:00:00+00",
        })
    );
    assert_eq!(
        fixture.calls,
        [
            Call::Lookup("old-set".into()),
            Call::Printings("9:expansionref_set".into()),
            Call::Batch(vec!["ref_set".into()]),
            Call::Batch(vec!["leaf".into(), "near".into(), "missing".into()]),
            Call::Batch(vec!["deep".into()]),
            Call::Sections("ref_set".into()),
            Call::Grid(None),
        ]
    );
}

#[tokio::test]
async fn an_edition_is_a_page_of_its_items_and_an_unknown_one_is_none() {
    let fixture = || {
        let row = |value: &str, items| PrintingCount {
            value: value.into(),
            label: value.into(),
            items,
        };
        Fixture {
            set: Some(set("active", json!({}))),
            total: Some(102),
            printings: vec![
                row("1st Edition", 102),
                row("Unlimited", 80),
                row("Standard Set", 6),
                row("Standard Set Foil", 16),
            ],
            ..Fixture::default()
        }
    };
    let mut asked = fixture();
    let page = browse_set(&mut asked, "new-set", Some("1st-edition")).await;
    let page = page.unwrap().unwrap();
    let keys: Vec<_> = page.editions.iter().map(|of| of.key).collect();
    assert_eq!(keys, ["1st-edition", "unlimited"]);
    assert_eq!(page.edition.as_ref(), Some(&page.editions[0]));
    let grid = Call::Grid(Some(vec!["1st Edition".into()]));
    assert_eq!(asked.calls.last(), Some(&grid));

    let mut asked = fixture();
    let page = browse_set(&mut asked, "new-set", Some("shadowless")).await;
    assert!(page.unwrap().is_none());
    assert_eq!(
        asked.calls.last(),
        Some(&Call::Printings("9:expansionref_set".into()))
    );
}

#[tokio::test]
async fn a_section_names_its_release_and_both_name_the_sections() {
    let row = |id: &str, slug: &str, name: &str, items| SectionRow {
        reference_record_id: id.into(),
        slug: slug.into(),
        name: name.into(),
        items,
    };
    let (id, mut gallery) = node("ref_set", "expansion", "Crown Zenith Galarian Gallery", &[]);
    gallery.relationships = json!([
        {"relationshipType": "part-of", "referenceId": "series"},
        {"relationshipType": "section-of", "referenceId": "release"},
    ]);
    let mut asked = Fixture {
        set: Some(set("active", json!({}))),
        graph: HashMap::from([(id, gallery)]),
        sections: vec![
            row("release", "crown-zenith", "Crown Zenith", 0),
            row("ref_set", "gallery", "Crown Zenith Galarian Gallery", 70),
        ],
        ..Fixture::default()
    };
    let page = browse_set(&mut asked, "gallery", None).await;
    let page = serde_json::to_value(page.unwrap().unwrap()).unwrap();
    assert!(asked.calls.contains(&Call::Sections("release".into())));
    assert_eq!(
        page["release"],
        json!({"slug": "crown-zenith", "name": "Crown Zenith"})
    );
    let sections = json!([{"slug": "gallery", "name": "Galarian Gallery", "item_count": 70}]);
    assert_eq!(page["sections"], sections);

    let mut asked = Fixture {
        set: Some(set("active", json!({}))),
        sections: vec![
            row("ref_set", "crown-zenith", "Crown Zenith", 0),
            row("gallery", "gallery", "Crown Zenith Galarian Gallery", 70),
        ],
        ..Fixture::default()
    };
    let page = browse_set(&mut asked, "crown-zenith", None).await;
    let page = serde_json::to_value(page.unwrap().unwrap()).unwrap();
    assert_eq!(page["release"], Value::Null);
    assert_eq!(page["sections"], sections);
}

#[tokio::test]
async fn caps_reference_expansion_and_falls_back_to_page_count_only_without_a_total() {
    for (total, expected) in [(None, 2), (Some(0), 0)] {
        let mut fixture = Fixture {
            set: Some(set("active", json!([]))),
            graph: HashMap::from([
                node("ref_set", "expansion", "New Set", &["a"]),
                node("a", "series", "A", &["b"]),
                node("b", "series", "B", &["c"]),
                node("c", "series", "C", &["d"]),
                node("d", "series", "D", &["too-far"]),
                node("too-far", "product-line", "Out of range", &[]),
            ]),
            total,
            ..Fixture::default()
        };
        let result = browse_set(&mut fixture, "new-set", None)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(result.item_count, expected);
        assert_eq!(
            (
                result.game,
                result.code,
                result.release_date,
                result.reference_card_count
            ),
            (None, None, None, None)
        );
        assert_eq!(fixture.calls.len(), 9);
        assert_eq!(fixture.calls[6], Call::Batch(vec!["d".into()]));
        assert_eq!(fixture.calls[7], Call::Sections("ref_set".into()));
        assert_eq!(fixture.calls[8], Call::Grid(None));
        assert!(fixture.graph.contains_key("too-far"));
    }
}

#[tokio::test]
async fn preserves_js_string_and_safe_integer_attribute_rules() {
    for (card_count, expected) in [
        (json!(4.0), Some(4)),
        (json!("\u{feff}00004\u{00a0}"), Some(4)),
        (json!("9007199254740991"), Some(9_007_199_254_740_991)),
        (json!("9007199254740992"), None),
        (json!("\u{0085}4"), None),
        (json!("1e3"), None),
        (json!(2.5), None),
        (json!(0), None),
        (json!(true), None),
        (json!(null), None),
    ] {
        let mut fixture = Fixture {
            set: Some(set(
                "active",
                json!({
                    "abbreviation":"\u{feff}", "code":2, "provider-set-code":"provider",
                    "release-date":"\u{feff}", "card-count":card_count, "printed-card-count":50,
                }),
            )),
            ..Fixture::default()
        };
        let result = browse_set(&mut fixture, "new-set", None)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(result.reference_card_count, expected);
        assert_eq!(result.code.as_deref(), Some("provider"));
        assert_eq!(result.release_date, None);
    }
}
