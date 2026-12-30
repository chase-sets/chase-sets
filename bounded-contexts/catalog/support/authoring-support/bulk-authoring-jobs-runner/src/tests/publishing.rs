use super::{ITEMS, created, items, named};
use crate::{
    edit::{self, Operation},
    item::{self, State},
    publication::{self, Readiness, Refused, Row, Rules, Stored, Unmet},
};
use chase_sets_catalog_admin_item_runner::{Collation, identity::Identity};
use serde_json::{Value, json};

const LOCALIZATION: &str = include_str!("../../../../../../../contracts/localization/core.ts");

fn collation() -> Collation {
    Collation::new().unwrap()
}

#[test]
fn edits_what_an_item_does_not_have_yet() {
    let row = |status: &str| edit::Row {
        title: "Pikachu".into(),
        blueprint: Some("bp_1".into()),
        status: status.into(),
        categories: json!(["cat_1"]),
        tags: json!(["promo", 3, " first "]),
    };
    let blocked = |operation: &Operation, status: &str| {
        let candidate = operation.candidate("item_1", Some(&row(status))).unwrap();
        assert_eq!(candidate.0["tags"], json!(["first", "promo"]));
        candidate.0["reason"].as_str().map(str::to_owned)
    };
    let text = |text: &str| Some(text.to_owned());
    let assign = |id: &str| Operation::AssignBlueprint(id.into());
    let why = "Blueprint assignment only applies to draft Catalog Items. Current status: active.";
    assert_eq!(blocked(&assign("bp_2"), "active"), text(why));
    assert_eq!(
        blocked(&assign("bp_1"), "draft"),
        text("Catalog Item already uses that blueprint.")
    );
    assert_eq!(blocked(&assign("bp_2"), "draft"), None);
    let category = Operation::AssignCategory("cat_1".into());
    assert_eq!(
        blocked(&category, "active"),
        text("Catalog Item already belongs to that category.")
    );
    assert_eq!(
        blocked(&category, "archived"),
        text("Archived Catalog Items cannot be modified.")
    );
    let elsewhere = Operation::RemoveCategory("cat_2".into());
    assert_eq!(
        blocked(&elsewhere, "active"),
        text("Catalog Item does not belong to that category.")
    );
    let merge = |tags: &[&str]| Operation::MergeTags(tags.iter().map(|&tag| tag.into()).collect());
    assert_eq!(
        blocked(&merge(&["promo"]), "active"),
        text("Catalog Item already has those tags.")
    );
    assert_eq!(blocked(&merge(&["holo"]), "active"), None);
    assert_eq!(blocked(&Operation::ClearTags, "active"), None);
    let missing = Operation::ClearTags.candidate("item_2", None).unwrap();
    assert_eq!(
        (missing.label(), missing.text("outcome")),
        ("item_2", "skipped")
    );

    let state = |changes: &[(&str, Value)]| State::read(&items(changes)).unwrap();
    let draft = state(&[created()]);
    let candidate = merge(&["holo"])
        .candidate("item_1", Some(&row("active")))
        .unwrap();
    let decide = |operation: &Operation, state: &State| operation.decide(state).unwrap();
    // The tags of the stream are merged, not those of the row.
    let tagged = state(&[created(), ("tags-set", json!({ "tags": ["promo", "alt"] }))]);
    for (item, tags) in [
        (&draft, json!(["holo"])),
        (&tagged, json!(["alt", "holo", "promo"])),
    ] {
        assert_eq!(
            decide(&merge(&["holo"]), item),
            Ok(("catalog.catalog-item.tags-set", json!({ "tags": tags })))
        );
    }
    assert_eq!(decide(&category, &state(&[])), Err(item::UNCREATED.into()));
    assert!(decide(&category, &draft).is_ok());
    let held = state(&[
        created(),
        ("category-assigned", json!({ "categoryId": "cat_1" })),
    ]);
    assert_eq!(
        decide(&category, &held),
        Err("Item already belongs to that category.".into())
    );
    assert_eq!(
        decide(&elsewhere, &held),
        Err("Item does not belong to that category.".into())
    );
    let archived = state(&[created(), ("archived", json!({}))]);
    assert_eq!(
        decide(&category, &archived),
        Err("Archived items cannot be modified.".into())
    );
    assert_eq!(
        decide(&assign("bp_2"), &archived),
        Err("Blueprint may only be assigned while draft.".into())
    );
    let removed = state(&[created(), ("draft-removed", json!({}))]);
    assert_eq!(
        decide(&Operation::ClearTags, &removed),
        Err("Removed draft items cannot be modified.".into())
    );

    let mut done = candidate;
    edit::edited(&mut done, &held);
    let edited = json!({
        "catalog_item_id": "item_1", "title": "Pikachu", "status": "draft", "blueprint_id": null,
        "category_ids": ["cat_1"], "tags": [], "outcome": "succeeded", "reason": null,
    });
    assert_eq!(Value::from(done.0), edited);
}

#[test]
fn says_what_the_incumbent_says_of_publishing() {
    let [services, domain] = ITEMS;
    for words in [
        publication::PUBLISH_NONE,
        publication::NOT_DRAFT,
        publication::NO_BLUEPRINT,
        publication::INACTIVE,
        publication::FAILED,
        "Display identity is degraded.",
        "Display identity is outdated. Recheck and retry publication.",
        "Display identity is unavailable. Retry after Catalog projections recover.",
    ] {
        assert!(services.contains(&format!("\"{words}\"")), "{words}");
    }
    for words in [
        "`Missing required field values: ${missingFields.join(\", \")}.`",
        "`unnamed field (${fieldId})`",
        "`Display identity is degraded. Missing: ${missingTokens.join(\", \")}.`",
    ] {
        assert!(services.contains(words), "{words}");
    }
    for words in [publication::NO_DRAFT, publication::UNTITLED] {
        assert!(domain.contains(&format!("\"{words}\"")), "{words}");
    }
    for words in [
        publication::NO_LOCALE,
        publication::BAD_LOCALE,
        publication::NOT_ENGLISH,
        publication::NO_ENGLISH,
    ] {
        assert!(LOCALIZATION.contains(&format!("\"{words}\"")), "{words}");
    }
    assert!(LOCALIZATION.contains(&format!("'{}'", publication::JP)));
    assert!(named(domain, "catalog-item").contains(publication::PUBLISHED));
}

fn text(text: &str) -> Value {
    json!({ "defaultLocale": "en", "values": { "en": text } })
}

fn identity() -> Identity {
    Identity {
        language: "en".into(),
        title: "Pikachu 25/102".into(),
        subtitle: Some("Base Set".into()),
        template: Some(("card".into(), "blueprint".into(), Some("bp_1".into()))),
        hash: "hash".into(),
        status: "resolved",
        missing: Vec::new(),
    }
}

fn row() -> Row {
    Row {
        language: "en".into(),
        title_i18n: text("Pikachu"),
        title: "Pikachu".into(),
        subtitle_i18n: text("Holo"),
        subtitle: Some("Holo".into()),
        status: "draft".into(),
        blueprint: Some("bp_1".into()),
        blueprint_name: Some("Card".into()),
        rules: Rules {
            status: Some("active".into()),
            fields: json!([
                { "fieldId": "f_number", "required": true }, { "fieldId": "f_artist" },
                { "fieldId": "", "required": true },
            ]),
            names: json!({ "f_number": " Number ", "f_blank": " " }),
        },
        fields: json!([{ "fieldId": "f_number", "value": 25 }]),
        categories: json!(["cat_1", "cat_2"]),
        providers: vec!["tcgdex".into()],
        stored: Some(Stored::of(&identity())),
    }
}

/// The item whose row that is.
fn drafted() -> Vec<(&'static str, Value)> {
    let payload = json!({
        "itemId": "item_1", "languageCode": "en", "title": text("Pikachu"),
        "subtitle": text("Holo"), "description": text(""),
    });
    vec![
        ("created", payload),
        ("blueprint-assigned", json!({ "blueprintId": "bp_1" })),
        (
            "field-value-set",
            json!({ "fieldId": "f_number", "value": 25.0 }),
        ),
        ("category-assigned", json!({ "categoryId": "cat_2" })),
        ("category-assigned", json!({ "categoryId": "cat_1" })),
    ]
}

fn command(row: &Row, changes: &[(&str, Value)], rules: &Rules) -> Result<(), Refused> {
    let state = State::read(&items(changes)).unwrap();
    publication::allowed(&state, rules)?;
    row.shows(row.item("item_1").as_ref(), &state, collation())
}

#[test]
fn trusts_a_display_identity_only_when_the_item_still_resolves_to_it() {
    let readiness = |row: &Row, resolved: &Identity| row.readiness(Some(resolved), collation());
    assert_eq!(readiness(&row(), &identity()), Readiness::Current);
    assert_eq!(row().readiness(None, collation()), Readiness::Unavailable);
    let changed: [fn(&mut Identity); 7] = [
        |identity| identity.title = "Raichu".into(),
        |identity| identity.subtitle = None,
        |identity| identity.template = None,
        |identity| identity.hash = "other".into(),
        |identity| identity.status = "degraded",
        |identity| identity.missing = vec!["number".into()],
        |identity| identity.template = Some(("card".into(), "blueprint".into(), None)),
    ];
    for change in changed {
        let mut resolved = identity();
        change(&mut resolved);
        assert_eq!(
            readiness(&row(), &resolved),
            Readiness::Outdated,
            "{resolved:?}"
        );
    }
    let missing = |tokens: &[&str]| {
        let mut resolved = identity();
        resolved.status = "degraded";
        resolved.missing = tokens.iter().map(|&token| token.into()).collect();
        let mut row = row();
        row.stored = Some(Stored::of(&resolved));
        (row, resolved)
    };
    let (degraded, resolved) = missing(&["name", "number"]);
    let tokens = ["name", "number"].map(str::to_owned).to_vec();
    assert_eq!(readiness(&degraded, &resolved), Readiness::Degraded(tokens));
    // Tokens out of order, twice or blank were not written by the resolver.
    for tokens in [&["number", "name"][..], &["a", "a"], &[" "]] {
        let (row, resolved) = missing(tokens);
        assert_eq!(
            readiness(&row, &resolved),
            Readiness::Unavailable,
            "{tokens:?}"
        );
    }
    let broken: [fn(&mut Row); 5] = [
        |row| row.stored = None,
        |row| row.language = "jp".into(),
        |row| row.stored.as_mut().unwrap().version = 2,
        |row| row.stored.as_mut().unwrap().status = "pending".into(),
        |row| row.stored.as_mut().unwrap().missing = json!({}),
    ];
    for breaks in broken {
        let mut row = row();
        breaks(&mut row);
        assert!(!row.comparable(collation()));
        assert_eq!(
            readiness(&row, &identity()),
            Readiness::Unavailable,
            "{row:?}"
        );
    }
}

#[test]
fn previews_what_stands_in_the_way_of_publishing() {
    let current = Readiness::Current;
    let ready = publication::candidate("item_1", Some((&row(), &current)));
    let item = json!({
        "catalog_item_id": "item_1", "title": "Pikachu", "subtitle": "Holo", "status": "draft",
        "blueprint_id": "bp_1", "blueprint_name": "Card", "source_providers": ["tcgdex"],
        "outcome": "ready", "reason": null, "reason_code": null, "retryable": false,
        "display_identity_readiness": "current-resolved", "missing_tokens": [],
        "required_field_ids": ["f_number"],
    });
    assert_eq!(Value::from(ready.0.clone()), item);
    type Change = fn(&mut Row);
    let unmet: [(Change, &str, bool); 6] = [
        (
            |row| row.status = "active".into(),
            publication::NOT_DRAFT,
            false,
        ),
        (|row| row.blueprint = None, publication::NO_BLUEPRINT, true),
        (
            |row| row.rules.status = Some("draft".into()),
            publication::INACTIVE,
            true,
        ),
        (
            |row| row.rules = Rules::default(),
            publication::INACTIVE,
            true,
        ),
        (
            |row| row.fields = json!([]),
            "Missing required field values: Number.",
            true,
        ),
        (
            |row| {
                row.fields = json!([{ "fieldId": "f_artist" }]);
                for field in ["f_set", "f_blank"] {
                    let rule = json!({ "fieldId": field, "required": 1 });
                    row.rules.fields.as_array_mut().unwrap().push(rule);
                }
            },
            "Missing required field values: Number, unnamed field (f_set), unnamed field (f_blank).",
            true,
        ),
    ];
    for (change, words, retryable) in unmet {
        let mut row = row();
        change(&mut row);
        let blocked = publication::candidate("item_1", Some((&row, &current)));
        assert_eq!((blocked.text("reason"), blocked.ready()), (words, false));
        assert_eq!(blocked.text("reason_code"), "publication-precondition");
        assert_eq!(blocked.0["retryable"], retryable, "{words}");
    }
    let missing = publication::candidate("item_2", None);
    assert_eq!(
        (missing.label(), missing.text("status")),
        ("item_2", "missing")
    );
    let members = item.as_object().unwrap().len();
    assert_eq!(
        (missing.text("outcome"), missing.0.len()),
        ("skipped", members)
    );

    // Its command may still set a stale display identity right.
    let tokens = Readiness::Degraded(vec!["name".to_owned(), "number".to_owned()]);
    let stale = publication::candidate("item_1", Some((&row(), &tokens)));
    assert!(stale.ready());
    let words = "Display identity is degraded. Missing: name, number.";
    assert_eq!(stale.text("reason"), words);
    assert_eq!(stale.text("reason_code"), "display-identity-degraded");
    assert_eq!(stale.0["missing_tokens"], json!(["name", "number"]));
    assert_eq!(stale.0["retryable"], true);

    let mut done = stale.clone();
    publication::published(&mut done);
    let mut published = item;
    published["status"] = "active".into();
    published["outcome"] = "published".into();
    assert_eq!(Value::from(done.0), published);
    // A rule leaves what the preview said. A display identity replaces it.
    let mut refused = stale;
    Refused::Rule(publication::NO_DRAFT.into()).tell(&mut refused);
    assert_eq!(refused.text("outcome"), "failed");
    assert_eq!(refused.text("reason"), publication::NO_DRAFT);
    assert_eq!(refused.text("reason_code"), "display-identity-degraded");
    let inactive = Unmet::new("blueprint-inactive", publication::INACTIVE);
    Refused::Unmet(inactive).tell(&mut refused);
    assert_eq!(refused.text("reason"), publication::INACTIVE);
    Refused::Unread.tell(&mut refused);
    assert_eq!(refused.text("reason"), publication::FAILED);
    Refused::Identity(Readiness::Outdated).tell(&mut refused);
    assert_eq!(refused.text("reason_code"), "display-identity-outdated");
    assert_eq!(refused.0["missing_tokens"], json!([]));
}

#[test]
fn tells_what_a_draft_still_needs() {
    let mut row = row();
    assert_eq!(row.precondition(), Value::Null);
    row.fields = json!([]);
    let missing = json!([{ "field_id": "f_number", "name": "Number" }]);
    assert_eq!(
        row.precondition(),
        json!({ "code": "fields-missing", "missing_fields": missing })
    );
    row.rules.status = Some("deprecated".into());
    assert_eq!(row.precondition()["code"], "blueprint-inactive");
    row.blueprint = None;
    assert_eq!(
        row.precondition(),
        json!({ "code": "blueprint-missing", "missing_fields": [] })
    );
}

#[test]
fn publishes_only_what_its_page_shows() {
    let rules = row().rules;
    let refusal = |row: &Row, changes: &[(&str, Value)]| command(row, changes, &rules).unwrap_err();
    assert_eq!(command(&row(), &drafted(), &rules), Ok(()));
    let rule = |words: &str| Refused::Rule(words.into());
    let unmet = |code, words| Refused::Unmet(Unmet::new(code, words));
    assert_eq!(refusal(&row(), &[]), rule(item::UNCREATED));
    let with = |change: &'static str, payload: Value| {
        let mut changes = drafted();
        changes.push((change, payload));
        changes
    };
    let active = with("published", json!({ "blueprintId": "bp_1" }));
    assert_eq!(refusal(&row(), &active), rule(publication::NO_DRAFT));
    let cleared = with("field-value-cleared", json!({ "fieldId": "f_number" }));
    assert_eq!(
        refusal(&row(), &cleared),
        Refused::Unmet(Unmet {
            code: "fields-missing",
            words: "Missing required field values: Number.".into(),
            missing: vec!["f_number".into()],
        })
    );
    assert_eq!(
        refusal(&row(), &[created()]),
        unmet("blueprint-missing", publication::NO_BLUEPRINT)
    );
    assert_eq!(
        command(&row(), &drafted(), &Rules::default()),
        Err(unmet("blueprint-inactive", publication::INACTIVE))
    );

    let outdated = Refused::Identity(Readiness::Outdated);
    let title =
        |title: &str| json!({ "languageCode": "en", "title": text(title), "subtitle": null });
    for (change, payload) in [
        ("metadata-revised", title("Raichu")),
        ("metadata-revised", title("Pikachu")),
        ("blueprint-assigned", json!({ "blueprintId": "bp_2" })),
        (
            "field-value-set",
            json!({ "fieldId": "f_number", "value": 26 }),
        ),
        (
            "field-value-set",
            json!({ "fieldId": "f_artist", "value": null }),
        ),
        ("category-removed", json!({ "categoryId": "cat_2" })),
    ] {
        assert_eq!(
            refusal(&row(), &with(change, payload)),
            outdated,
            "{change}"
        );
    }
    let changed: [fn(&mut Row); 5] = [
        |row| row.language = "ja".into(),
        |row| row.title = "pikachu".into(),
        |row| row.subtitle = None,
        |row| row.categories = json!({}),
        |row| row.fields = json!([{ "fieldId": "f_number", "value": 25 }, { "fieldId": "f_x" }]),
    ];
    for change in changed {
        let mut row = row();
        change(&mut row);
        assert_eq!(refusal(&row, &drafted()), outdated, "{row:?}");
    }
    let mut unreadable = row();
    unreadable.title_i18n = json!({ "defaultLocale": "en" });
    let unavailable = Refused::Identity(Readiness::Unavailable);
    assert_eq!(refusal(&unreadable, &drafted()), unavailable);
}

#[test]
fn refuses_a_title_that_cannot_be_normalized() {
    let refusal = |title: Value, row: &Row| {
        let payload = json!({ "languageCode": "en", "title": title, "subtitle": null });
        let mut changes = drafted();
        changes.push(("metadata-revised", payload));
        command(row, &changes, &row.rules).unwrap_err()
    };
    let stored = |title: Value, shown: &str| {
        let mut row = row();
        (row.title_i18n, row.title) = (title, shown.into());
        (row.subtitle_i18n, row.subtitle) = (Value::Null, None);
        row
    };
    let rule = |words: &str| Refused::Rule(words.into());
    let map = |locale: &str, values: Value| json!({ "defaultLocale": locale, "values": values });
    for (title, shown, words) in [
        (
            map("ja", json!({ "ja": "P" })),
            "P",
            publication::NOT_ENGLISH,
        ),
        (
            map("en", json!({ "en": " " })),
            " ",
            publication::NO_ENGLISH,
        ),
        (
            map("en", json!({ "en": "P", " ": "x" })),
            "P",
            publication::NO_LOCALE,
        ),
        (
            map("en", json!({ "en": "P", "jp": "x" })),
            "P",
            publication::JP,
        ),
        (
            map("en", json!({ "en": "P", "japanese": "x" })),
            "P",
            publication::BAD_LOCALE,
        ),
        (
            map("en", json!({ "en": "P", "\u{e9}": "x" })),
            "P",
            publication::BAD_LOCALE,
        ),
    ] {
        let row = stored(title.clone(), shown);
        assert_eq!(refusal(title, &row), rule(words));
    }
    // A text where a map belongs has no reason of its own.
    assert_eq!(refusal(json!("Pikachu"), &row()), Refused::Unread);
    // The row keeps a map as its event has it, and only a normal one is published.
    let loose = map("en", json!({ "en": "P", "JA": "x" }));
    let outdated = Refused::Identity(Readiness::Outdated);
    assert_eq!(refusal(loose.clone(), &stored(loose, "P")), outdated);
    let blank = Identity {
        title: " ".into(),
        ..identity()
    };
    assert_eq!(
        publication::titled(&blank),
        Err(rule(publication::UNTITLED))
    );
    assert_eq!(publication::titled(&identity()), Ok(()));
}
