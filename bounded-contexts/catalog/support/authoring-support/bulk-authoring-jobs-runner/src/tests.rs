use crate::{
    Candidate, Outcome, Refusal, Unread, come,
    edit::{self, Operation},
    item::{self, State},
    items_result,
    lifecycle::{self, SUBJECTS, Subject},
    progress,
    selection::{self, Selection},
    unique, whole_result,
};
use chase_sets_projection_runner::Fact;
use serde_json::{Value, json};
use std::collections::HashSet;

mod publishing;

const JOBS: &str = include_str!("../../bulk-authoring-jobs.ts");
const LIFECYCLE: &str = include_str!("../../../runtime-support/bulk-lifecycle.ts");
const FILTERED: &str = include_str!("../../../runtime-support/filtered-ids.ts");
const ITEMS: [&str; 2] = [
    include_str!("../../../../features/catalog-items/api/runtime.ts"),
    include_str!("../../../../features/catalog-items/domain/domain.ts"),
];
const REFERENCE_DATA: [&str; 2] = [
    include_str!("../../../../features/reference-data/api/runtime.ts"),
    include_str!("../../../../features/reference-data/domain/domain.ts"),
];
/// The services and the domain of each subject.
const SOURCES: [[&str; 2]; 8] = [
    [
        include_str!("../../../../features/dimensions/api/runtime.ts"),
        include_str!("../../../../features/dimensions/domain/domain.ts"),
    ],
    [
        include_str!("../../../../features/fields/api/runtime.ts"),
        include_str!("../../../../features/fields/domain/domain.ts"),
    ],
    [
        include_str!("../../../../features/components/api/runtime.ts"),
        include_str!("../../../../features/components/domain/domain.ts"),
    ],
    [
        include_str!("../../../../features/blueprints/api/runtime.ts"),
        include_str!("../../../../features/blueprints/domain/domain.ts"),
    ],
    [
        include_str!("../../../../features/categories/api/runtime.ts"),
        include_str!("../../../../features/categories/domain/domain.ts"),
    ],
    REFERENCE_DATA,
    REFERENCE_DATA,
    ITEMS,
];

fn fact(kind: &str, payload: Value) -> Fact {
    Fact {
        id: "evt_1".into(),
        stream: "catalog.item-item_1".into(),
        version: 1,
        position: 1,
        kind: kind.into(),
        payload,
        recorded_at: "2026-12-24T00:00:00.000Z".into(),
        occurred_at: "2026-12-24T00:00:00.000Z".into(),
        trace_id: None,
    }
}

fn of(record: &str, changes: &[(&str, Value)]) -> Vec<Fact> {
    let kind = |change: &str| format!("catalog.{record}.{change}");
    let facts = changes.iter();
    facts
        .map(|(change, payload)| fact(&kind(change), payload.clone()))
        .collect()
}

fn items(changes: &[(&str, Value)]) -> Vec<Fact> {
    of("catalog-item", changes)
}

fn created() -> (&'static str, Value) {
    let title = json!({ "defaultLocale": "en", "values": { "en": "Pikachu" } });
    let payload = json!({
        "itemId": "item_1", "languageCode": "en", "title": title, "subtitle": null,
        "description": { "defaultLocale": "en", "values": {} },
    });
    ("created", payload)
}

fn subject(jobs: &str) -> &'static Subject {
    Subject::of(&format!("catalog.authoring.{jobs}.lifecycle")).unwrap()
}

/// Every `"catalog.<record>.<change>"` a source writes.
fn named<'a>(source: &'a str, record: &str) -> HashSet<&'a str> {
    let start = format!("catalog.{record}.");
    let quoted = source.split('"');
    quoted.filter(|text| text.starts_with(&start)).collect()
}

#[test]
fn says_what_the_incumbent_says_of_each_record_and_knows_all_its_events() {
    for (subject, [services, domain]) in SUBJECTS.iter().zip(SOURCES) {
        assert!(JOBS.contains(&format!("case \"{}\":", subject.job)));
        assert!(
            services.contains(&format!("`{}${{", subject.stream)),
            "{}",
            subject.stream
        );
        let (uncreated, created, quiet) = subject.words();
        assert!(domain.contains(&format!("\"{uncreated}\"")), "{uncreated}");
        let mut known: HashSet<&str> = quiet.iter().copied().chain([created]).collect();
        for action in subject.actions {
            let blocked = format!("`{} Current status: ${{status}}.`", action.blocked);
            assert!(services.contains(&blocked), "{blocked}");
            assert!(services.contains(&format!("action: \"{}\"", action.name)));
            assert!(
                domain.contains(&format!("\"{}\"", action.refused)),
                "{}",
                action.refused
            );
            known.insert(action.event);
        }
        if subject.stream != item::STREAM {
            let record = subject
                .stream
                .trim_start_matches("catalog.")
                .trim_end_matches('-');
            assert_eq!(named(domain, record), known, "{record}");
        }
    }
    assert!(SOURCES[3][1].contains(&format!("\"{}\"", lifecycle::UNORDERED)));
    assert!(SOURCES[3][1].contains(&format!("\"{}\"", lifecycle::CLOSED)));
    assert!(LIFECYCLE.contains("\"Record was not found.\""));
    assert!(LIFECYCLE.contains(&format!("\"{}\"", lifecycle::CHOOSE_ONE)));
    assert!(LIFECYCLE.contains("`Unknown bulk action: ${action}.`"));
}

#[test]
fn follows_every_event_of_an_item() {
    for kind in named(ITEMS[1], "catalog-item") {
        let payload = json!({
            "itemId": "item_1", "blueprintId": "bp", "fieldId": "f", "categoryId": "c", "tags": [],
        });
        let history = [fact(kind, payload)];
        assert!(State::read(&history).is_ok(), "{kind}");
    }
    assert_eq!(State::read(&items(&[("renamed", json!({}))])), Err(Unread));
    assert_eq!(
        State::read(&items(&[("tags-set", json!({ "tags": [1] }))])),
        Err(Unread)
    );
    assert_eq!(
        State::read(&items(&[("category-assigned", json!({}))])),
        Err(Unread)
    );
}

#[test]
fn says_what_the_incumbent_says_of_items() {
    let [services, domain] = ITEMS;
    for words in [
        item::NOT_FOUND,
        item::NO_DRAFT,
        item::REMOVE_NONE,
        edit::NO_BLUEPRINT,
        edit::NO_CATEGORY,
        edit::NO_TAGS,
        edit::EDIT_NONE,
        "Catalog Item already uses that blueprint.",
        "Archived Catalog Items cannot be modified.",
        "Catalog Item already belongs to that category.",
        "Catalog Item does not belong to that category.",
        "Catalog Item already has no tags.",
        "Catalog Item already has those tags.",
    ] {
        assert!(services.contains(&format!("\"{words}\"")), "{words}");
    }
    let blueprint = "`Blueprint assignment only applies to draft Catalog Items. Current status: ${candidate.status}.`";
    assert!(services.contains(blueprint));
    for words in [
        item::UNCREATED,
        item::NO_DRAFT,
        "Blueprint may only be assigned while draft.",
        "Archived items cannot be modified.",
        "Removed draft items cannot be modified.",
        "Item already belongs to that category.",
        "Item does not belong to that category.",
    ] {
        assert!(domain.contains(&format!("\"{words}\"")), "{words}");
    }
    assert!(JOBS.contains(&format!("\"{}\"", edit::INVALID)));
    assert!(named(domain, "catalog-item").contains(item::REMOVED));
}

fn fnv(text: &str) -> u64 {
    text.bytes().fold(0xcbf2_9ce4_8422_2325, |hash, byte| {
        (hash ^ u64::from(byte)).wrapping_mul(0x0100_0000_01b3)
    })
}

/// The one section of a source from a declaration up to a later one.
fn section<'a>(source: &'a str, from: &str, to: &str) -> &'a str {
    assert_eq!(source.matches(from).count(), 1, "{from}");
    let start = source.find(from).unwrap();
    let length = source[start..].find(to).unwrap();
    &source[start..start + length]
}

/// What this port copies in Rust. A change to any of it fails here until the port has
/// been looked at again.
#[test]
fn the_incumbent_s_code_is_the_code_this_port_follows() {
    let [services, item] = ITEMS;
    let decided = |subject: usize, record: &str| {
        let from = format!("export const decide{record}:");
        let to = format!("function requireCreated{record}(");
        section(SOURCES[subject][1], &from, &to)
    };
    let listed = |source: &'static str, record: &str, one: &str| {
        let from = format!("function {record}ListQuery(");
        section(source, &from, &format!("export async function {one}("))
    };
    let item_queries = include_str!("../../../../features/catalog-items/read-model/queries.ts");
    let sections = [
        ("the jobs", JOBS),
        ("bulk lifecycles", LIFECYCLE),
        ("every match of a filter", FILTERED),
        ("dimensions", decided(0, "Dimension")),
        ("fields", decided(1, "Field")),
        ("components", decided(2, "Component")),
        ("blueprints", decided(3, "Blueprint")),
        ("categories", decided(4, "Category")),
        (
            "reference data",
            section(
                REFERENCE_DATA[1],
                "export const decideReferenceType:",
                "function requireCreatedReferenceType(",
            ),
        ),
        (
            "an item's blueprint",
            section(
                item,
                "case \"AssignBlueprintToCatalogItem\":",
                "case \"SetCatalogItemFieldValue\":",
            ),
        ),
        (
            "an item's categories and its publication",
            section(
                item,
                "case \"AssignCatalogItemToCategory\":",
                "case \"ReviseCatalogItemMetadata\":",
            ),
        ),
        (
            "an item's tags",
            section(
                item,
                "case \"SetCatalogItemTags\":",
                "case \"SetCatalogItemImageUrls\":",
            ),
        ),
        (
            "an item's end and its state",
            section(
                item,
                "case \"ArchiveCatalogItem\":",
                "function assertCatalogItemCanBeRevised(",
            ),
        ),
        (
            "the publish command",
            section(
                services,
                "function createCatalogItemCommandHandler(",
                "type EvaluatedPublicationReadiness =",
            ),
        ),
        (
            "publication readiness",
            section(
                services,
                "async function publicationReadinessForRows(",
                "async function previewBulkPublish(",
            ),
        ),
        (
            "items published, removed and edited together",
            &services[services.find("async function publishBulk(").unwrap()..],
        ),
        (
            "dimension filters",
            listed(
                include_str!("../../../../features/dimensions/read-model/queries.ts"),
                "dimension",
                "getDimension",
            ),
        ),
        (
            "field filters",
            listed(
                include_str!("../../../../features/fields/read-model/queries.ts"),
                "field",
                "getField",
            ),
        ),
        (
            "component filters",
            listed(
                include_str!("../../../../features/components/read-model/queries.ts"),
                "component",
                "getComponentDetail",
            ),
        ),
        (
            "blueprint filters",
            listed(
                include_str!("../../../../features/blueprints/read-model/queries.ts"),
                "blueprint",
                "getBlueprintDetail",
            ),
        ),
        (
            "category filters",
            listed(
                include_str!("../../../../features/categories/read-model/queries.ts"),
                "category",
                "getCategoryDetail",
            ),
        ),
        (
            "reference data filters",
            listed(
                include_str!("../../../../features/reference-data/read-model/queries.ts"),
                "referenceType",
                "getReferenceRecord",
            ),
        ),
        (
            "item filters",
            &item_queries[item_queries
                .find("export async function listCatalogItemIdsForBulkPublishFilter(")
                .unwrap()..],
        ),
    ];
    let pins = sections.map(|(name, text)| (name, text.len(), fnv(text)));
    assert_eq!(
        pins,
        [
            ("the jobs", 29523, 0x99d9_7ea2_858a_1ab5),
            ("bulk lifecycles", 9009, 0x7eae_31cd_b129_0026),
            ("every match of a filter", 577, 0x0043_3541_1972_8eac),
            ("dimensions", 8873, 0xb5c9_74ff_de40_036e),
            ("fields", 3326, 0x311b_964f_8144_582a),
            ("components", 6370, 0x3b7c_9cca_0c90_c463),
            ("blueprints", 6868, 0x964c_c7a6_7ae0_184a),
            ("categories", 3660, 0xf5e1_9579_a4af_9152),
            ("reference data", 12113, 0x560a_023a_3139_1782),
            ("an item's blueprint", 343, 0xf432_ea5d_c3a0_57ef),
            (
                "an item's categories and its publication",
                1399,
                0x8cdc_83e0_6197_87c5
            ),
            ("an item's tags", 421, 0xfef8_abd9_9266_07b6),
            ("an item's end and its state", 8498, 0x0e57_5d05_cd54_76a0),
            ("the publish command", 5796, 0x17ce_b3d2_9e97_3513),
            ("publication readiness", 5322, 0xf933_2590_a4ea_0d1e),
            (
                "items published, removed and edited together",
                22418,
                0xe5d1_d1a5_7579_450d
            ),
            ("dimension filters", 1599, 0x5db9_dda9_bd18_1dbf),
            ("field filters", 1773, 0xbe06_31fe_4ad0_4df2),
            ("component filters", 1899, 0xe4a6_691c_4c23_491d),
            ("blueprint filters", 2285, 0x97d3_0693_ae4b_6660),
            ("category filters", 2088, 0xbb85_b6e7_5559_2352),
            ("reference data filters", 4753, 0xe495_3eb3_2e06_13fa),
            ("item filters", 14596, 0x46f7_266c_b974_6f0f),
        ]
    );
}

#[test]
fn reads_the_selection_a_job_stores() {
    assert_eq!(Selection::read(None), Ok(None));
    assert_eq!(Selection::read(Some(&Value::Null)), Ok(None));
    let ids = json!({ "mode": "ids", "ids": ["a", " b "] });
    assert_eq!(
        Selection::read(Some(&ids)),
        Ok(Some(Selection::Ids(vec!["a", " b "])))
    );
    for broken in [
        json!({ "mode": "ids" }),
        json!({ "mode": "ids", "ids": [1] }),
    ] {
        assert_eq!(Selection::read(Some(&broken)), Err(Unread));
    }
    let filter = json!({ "mode": "filter", "query": { "status": "draft" } });
    let Ok(Some(Selection::Filter(Some(query)))) = Selection::read(Some(&filter)) else {
        panic!("a filter with a query");
    };
    assert_eq!(query["status"], "draft");
    let bare = json!({ "mode": "filter" });
    assert_eq!(
        Selection::read(Some(&bare)),
        Ok(Some(Selection::Filter(None)))
    );
    let total = |selection: Value| selection::total(&json!({ "selection": selection }));
    assert_eq!(
        total(json!({ "mode": "ids", "ids": ["a", " b ", "a "] })),
        2
    );
    assert_eq!(total(json!({ "mode": "ids", "ids": [" "] })), 0);
    assert_eq!([total(filter), total(Value::Null)], [1, 1]);
}

#[test]
fn binds_only_what_an_asker_filtered_by() {
    let binds = |list: &selection::List, query: Value| {
        let query = query.as_object().unwrap().clone();
        list.values(Some(&query)).map(|binds| {
            let binds = binds.into_iter();
            binds
                .map(|bind| bind.unwrap_or("-".into()))
                .collect::<Vec<_>>()
        })
    };
    let fields = binds(
        &selection::FIELDS,
        json!({ "search": "50%_\\", "valueType": "", "filterable": "true", "sortable": "maybe" }),
    );
    assert_eq!(
        fields.unwrap(),
        ["-", "%50\\%\\_\\\\%", "-", "true", "-", "-"]
    );
    let records = json!({ "attributeKey": "code", "attributeValue": "a_b" });
    let records = binds(&selection::REFERENCE_RECORDS, records).unwrap();
    assert_eq!(records[5..], ["code", "a\\_b"]);
    // A value without its key filters nothing.
    let alone = json!({ "attributeValue": "a_b" });
    let alone = binds(&selection::REFERENCE_RECORDS, alone).unwrap();
    assert_eq!(alone[5..], ["-", "-"]);
    let categories = binds(&selection::CATEGORIES, json!({ "hierarchy": "root" }));
    assert_eq!(categories.unwrap(), ["-", "-", "-", "root"]);
    assert_eq!(binds(&selection::ITEMS, json!({ "tag": 7 })), Err(Unread));
    for list in SUBJECTS.iter().map(|subject| &subject.list) {
        let binds = list.values(None).unwrap();
        let last = format!("${}", binds.len());
        let next = format!("${}", binds.len() + 1);
        assert!(
            list.find.contains(&last) && !list.find.contains(&next),
            "{}",
            list.find
        );
        assert!(binds.iter().all(Option::is_none));
    }
}

#[test]
fn asks_each_record_for_the_status_its_action_needs() {
    let dimensions = subject("dimensions");
    let activate = lifecycle::action(dimensions, "activate").unwrap();
    let ready = activate.candidate("dim_1", Some(("Grade", "draft")));
    let record = json!({
        "id": "dim_1", "label": "Grade", "status": "draft", "outcome": "ready", "reason": null,
    });
    assert!(ready.ready());
    assert_eq!(Value::from(ready.0.clone()), record);
    let blocked = activate.candidate("dim_1", Some(("Grade", "active")));
    assert!(!blocked.ready());
    assert_eq!(blocked.text("outcome"), "skipped");
    let why = "Only draft Dimensions can be activated. Current status: active.";
    assert_eq!(blocked.text("reason"), why);
    let missing = activate.candidate("dim_2", None);
    assert_eq!(
        (missing.label(), missing.text("status")),
        ("dim_2", "missing")
    );
    assert_eq!(missing.text("reason"), "Record was not found.");
    let mut done = ready;
    activate.done(&mut done);
    assert_eq!(
        (done.text("status"), done.text("outcome")),
        ("active", "succeeded")
    );
    assert_eq!(done.0["reason"], Value::Null);
    let unknown = lifecycle::action(dimensions, "publish").unwrap_err();
    assert_eq!(unknown.0, "Unknown bulk action: publish.");
    assert_eq!(Subject::of("catalog.authoring.items.publish"), None);
}

#[test]
fn decides_on_the_status_a_stream_leaves() {
    let fields = subject("fields");
    let [activate, deprecate, archive] = fields.actions else {
        panic!("three actions");
    };
    let field = |changes: &[(&str, Value)]| of("field", changes);
    let made = ("created", json!({ "fieldId": "f" }));
    let bare = |change: &'static str| (change, json!({}));
    let words = |refusal: &str| Ok(Some(Refusal::from(refusal)));
    assert_eq!(
        fields.decide(activate, &[]),
        words("Field must be created first.")
    );
    let draft = field(&[made.clone(), bare("configured")]);
    assert_eq!(fields.decide(activate, &draft), Ok(None));
    assert_eq!(
        fields.decide(deprecate, &draft),
        words("Only active fields can be deprecated.")
    );
    let old = field(&[made.clone(), bare("activated"), bare("deprecated")]);
    assert_eq!(fields.decide(archive, &old), Ok(None));
    assert_eq!(
        fields.decide(activate, &old),
        words("Only draft fields can be activated.")
    );
    let strange = field(&[made, bare("renamed")]);
    assert_eq!(fields.decide(activate, &strange), Err(Unread));

    let subject = subject("items");
    let archive = &subject.actions[0];
    let active = items(&[created(), ("published", json!({ "blueprintId": "bp" }))]);
    assert_eq!(subject.decide(archive, &active), Ok(None));
    let archived = items(&[created(), ("archived", json!({}))]);
    assert_eq!(
        subject.decide(archive, &archived),
        words("Only draft or active items can be archived.")
    );
    assert_eq!(subject.decide(archive, &[]), words(item::UNCREATED));
}

#[test]
fn publishes_a_blueprint_whose_order_names_each_dimension_once() {
    let blueprints = subject("blueprints");
    let publish = &blueprints.actions[0];
    let made = ("created", json!({ "blueprintId": "bp" }));
    let rules = |dimensions: &[&str]| {
        let rules = dimensions
            .iter()
            .map(|id| json!({ "dimensionId": id, "allowedOptionIds": ["chc"] }));
        let rules: Vec<_> = rules.collect();
        ("dimensions-set", json!({ "dimensionRules": rules }))
    };
    let order = |dimensions: &[&str]| {
        let payload = json!({ "canonicalDimensionOrder": dimensions });
        ("product-resolution-rules-set", payload)
    };
    let decide = |changes: &[(&str, Value)]| {
        let refused = blueprints
            .decide(publish, &of("blueprint", changes))
            .unwrap();
        refused.is_none()
    };
    assert!(decide(std::slice::from_ref(&made)));
    assert!(decide(&[
        made.clone(),
        rules(&["a", "b"]),
        order(&["b", "a"])
    ]));
    assert!(!decide(&[made.clone(), rules(&["a", "b"]), order(&["a"])]));
    assert!(!decide(&[made.clone(), rules(&["a", "b"])]));
    // A dimension taken away leaves the order too, but one added is not in it.
    assert!(decide(&[
        made.clone(),
        rules(&["a", "b"]),
        order(&["b", "a"]),
        rules(&["b"])
    ]));
    assert!(!decide(&[
        made.clone(),
        rules(&["a"]),
        order(&["a"]),
        rules(&["a", "b"])
    ]));
    assert!(!decide(&[
        made.clone(),
        rules(&["a", "a"]),
        order(&["a", "a"])
    ]));
    // Every dimension allows an option, which is asked after the order.
    let open = |id: &str| json!({ "dimensionId": id, "allowedOptionIds": [] });
    let set = |rules: Value| ("dimensions-set", json!({ "dimensionRules": rules }));
    let closed = [made.clone(), set(json!([open("a")])), order(&["a"])];
    let refused = |changes: &[(&str, Value)]| {
        blueprints
            .decide(publish, &of("blueprint", changes))
            .unwrap()
    };
    assert_eq!(refused(&closed), Some(lifecycle::CLOSED.into()));
    assert_eq!(refused(&closed[..2]), Some(lifecycle::UNORDERED.into()));
    let [made, closed, order] = closed;
    assert!(decide(&[made.clone(), closed, order, rules(&["a"])]));
    let broken = of("blueprint", &[made, ("dimensions-set", json!({}))]);
    assert_eq!(blueprints.decide(publish, &broken), Err(Unread));
}

#[test]
fn removes_only_drafts() {
    let ready = item::removal("item_1", Some(("Pikachu", "draft")));
    assert!(ready.ready());
    let blocked = item::removal("item_1", Some(("Pikachu", "active")));
    assert_eq!(
        (blocked.text("outcome"), blocked.text("reason")),
        ("skipped", item::NO_DRAFT)
    );
    let missing = item::removal("item_2", None);
    assert_eq!(
        (missing.label(), missing.text("reason")),
        ("item_2", item::NOT_FOUND)
    );
    let state = |changes: &[(&str, Value)]| State::read(&items(changes)).unwrap();
    assert_eq!(item::remove(&state(&[])), Some(item::UNCREATED.into()));
    assert_eq!(item::remove(&state(&[created()])), None);
    let gone = state(&[created(), ("draft-removed", json!({}))]);
    assert_eq!(item::remove(&gone), Some(item::NO_DRAFT.into()));
    let mut done = ready;
    item::removed(&mut done);
    let candidate = json!({
        "catalog_item_id": "item_1", "title": "Pikachu", "status": "removed",
        "outcome": "succeeded", "reason": null,
    });
    assert_eq!(Value::from(done.0), candidate);
}

#[test]
fn reads_an_edit_as_the_incumbent_normalizes_it() {
    let read = |operation: Value| Operation::read(Some(&operation));
    let blueprint = json!({ "action": "assignBlueprint", "blueprintId": " bp_1 " });
    assert_eq!(
        read(blueprint),
        Ok(Operation::AssignBlueprint("bp_1".into()))
    );
    let tags = json!({ "action": "setTags", "tags": ["b", " a", "B", "", "b "] });
    let normal = ["a", "b", "B"].map(str::to_owned).to_vec();
    assert_eq!(read(tags), Ok(Operation::SetTags(normal)));
    for (operation, words) in [
        (
            json!({ "action": "assignBlueprint", "blueprintId": "  " }),
            edit::NO_BLUEPRINT,
        ),
        (
            json!({ "action": "removeCategory", "categoryId": "" }),
            edit::NO_CATEGORY,
        ),
        (
            json!({ "action": "mergeTags", "tags": [" "] }),
            edit::NO_TAGS,
        ),
        (json!({ "action": "mergeTags", "tags": [1] }), edit::INVALID),
        (json!({ "action": "assignCategory" }), edit::INVALID),
        (json!({ "action": "rename" }), edit::INVALID),
        (json!(null), edit::INVALID),
    ] {
        assert_eq!(read(operation), Err(words.into()));
    }
    assert_eq!(Operation::read(None), Err(edit::INVALID.into()));
}

#[test]
fn adds_up_what_became_of_a_jobs_records() {
    let candidate = |id: &str, outcome: Outcome| {
        let record = json!({ "id": id, "label": id.to_uppercase(), "status": "draft" });
        Candidate::new(record, outcome, None)
    };
    let candidates = vec![
        candidate("a", Outcome::Succeeded),
        candidate("b", Outcome::Skipped),
        candidate("c", Outcome::Failed),
        candidate("d", Outcome::Succeeded),
    ];
    let running = json!({
        "phase": "running", "completed": 3, "total": 4, "currentName": "C", "status": "failed",
    });
    assert_eq!(come(3, 4, &candidates[2]), running);
    let listed: Vec<Value> = candidates.iter().map(|c| c.0.clone().into()).collect();
    let result = json!({
        "action": "publish", "ids": ["a", "b", "c", "d"], "total": 4, "succeeded_count": 2,
        "skipped_count": 1, "failed_count": 1, "candidates": listed,
    });
    assert_eq!(whole_result("publish", "ids", candidates), result);
    let ended = |outcome: &str| json!({ "outcome": outcome });
    let published = items_result(
        false,
        vec!["x".into()],
        vec![ended("published"), ended("failed")],
    );
    let result = json!({
        "item_ids": ["x"], "total": 2, "published_count": 1, "failed_count": 1, "skipped_count": 0,
        "candidates": [{ "outcome": "published" }, { "outcome": "failed" }],
    });
    assert_eq!(published, result);
    assert_eq!(
        items_result(true, vec![], vec![ended("succeeded")])["succeeded_count"],
        1
    );
    let done = json!({
        "phase": "completed", "completed": 1, "total": 1, "currentName": null, "status": "completed",
    });
    assert_eq!(progress("completed", 1, 1), done);
    assert_eq!(unique([" a", "b", "a ", "", "b"]), ["a", "b"]);
}
