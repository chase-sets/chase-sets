use super::*;
use crate::promotion::{
    item::tests::entries,
    profile::{Row, tests::version},
};

/// Records, and what the incumbent's planner made of them: each as a new Item and as one that is
/// there, with each thing a plan may do about its picture. Its hash is of everything the plan does.
fn told() -> Value {
    serde_json::from_str(include_str!("plans.json")).unwrap()
}

fn of(facts: &Value) -> (Version, Mapping) {
    let kind = text(facts, "kind").unwrap();
    let own = version("cards", "1");
    let mut profile = (*own.profile).clone();
    profile["providerKey"] = "scrydex".into();
    profile["normalizedObservationMapping"]["kind"] = kind.into();
    let row = Row {
        provider: own.provider,
        key: own.key,
        version: own.version,
        unit: own.unit,
        lifecycle: own.lifecycle,
        is_active: true,
        profile,
        contract_unit: None,
        seal: String::new(),
    };
    let names = [
        "cardNumber",
        "cardName",
        "expansion",
        "rarity",
        "cardVariant",
        "cardIllustrator",
        "releaseYear",
        "set",
        "packCount",
    ];
    let mut fields: Value = names
        .map(|name| (name.to_owned(), json!(format!("fld_{name}"))))
        .into_iter()
        .collect();
    if kind == "lorcana-card-print" {
        fields["inkColor"] = "fld_ink".into();
    }
    if ["lorcana-card-print", "one-piece-card-print"].contains(&kind) {
        fields["finish"] = "fld_finish".into();
    }
    let blueprint_key = match kind {
        "pokemon-card" => "pokemon-card-single",
        kind => kind,
    };
    let mapping = Mapping {
        blueprint: "bpr".into(),
        blueprint_key: blueprint_key.into(),
        category: "ctg".into(),
        fields,
    };
    (Version::read(row).unwrap(), mapping)
}

fn draft(facts: &Value, mode: Mode, picture: Picture<'_>) -> Result<Draft, Refusal> {
    let (version, mapping) = of(facts);
    let wanted = Wanted {
        version: &version,
        provider: "scrydex",
        external: " c-1 ",
        mode,
        item: "cat_1",
        facts,
        mapping: &mapping,
        reference: "rec",
        picture,
    };
    wanted.draft()
}

fn nameless(hash: &str) -> Identity {
    Identity {
        language: "en".into(),
        title: String::new(),
        subtitle: None,
        template: None,
        hash: hash.into(),
        status: "degraded",
        missing: vec!["template".into()],
    }
}

/// An Item another plan made.
fn made() -> Item {
    let draft = draft(&told()["records"][0], Mode::Create, Picture::Named).unwrap();
    let written = Item::default().decide_all(&draft.commands).unwrap();
    Item::read(&entries(written)).unwrap()
}

#[test]
fn a_plan_is_the_one_the_incumbent_makes() {
    let told = told();
    let item = made();
    for plan in list(&told, "plans") {
        let at = plan["record"].as_u64().unwrap() as usize;
        let facts = &told["records"][at];
        let mode = match text(plan, "mode") {
            Some("create") => Mode::Create,
            _ => Mode::Refresh,
        };
        let picture = match text(plan, "picture").unwrap() {
            "stored" => Picture::Stored(&told["picture"]),
            "kept" => Picture::Kept,
            "unchecked" => Picture::Unchecked,
            _ => Picture::Named,
        };
        let draft = draft(facts, mode, picture).unwrap();
        let identity = nameless(text(plan, "identity").unwrap());
        let planned = draft.planned(&item, &identity, true).unwrap();
        let count = plan["commands"].as_u64().unwrap() as usize;
        let of = format!("{at} {} {picture:?}", mode.name());
        assert_eq!(planned.commands.len(), count, "{of}");
        let wanted = text(plan, "fingerprint").unwrap();
        assert_eq!(planned.fingerprint, wanted, "{of}");
        assert_eq!(planned.with(&planned.commands), wanted);
    }
}

#[test]
fn a_new_item_takes_every_command_of_its_plan() {
    for facts in list(&told(), "records") {
        let draft = draft(facts, Mode::Create, Picture::Named).unwrap();
        let written = Item::default().decide_all(&draft.commands).unwrap();
        assert!(written.iter().all(Option::is_some));
    }
}

#[test]
fn an_item_without_a_whole_name_is_planned_as_a_draft_only() {
    let facts = &told()["records"][0];
    let mut item = made();
    let lacking = nameless("h");
    let refused = |mode, item: &Item, as_draft| {
        let draft = draft(facts, mode, Picture::Named).unwrap();
        draft.planned(item, &lacking, as_draft).err()
    };
    let words = Some(Refusal::plain("No display template targets this item."));
    assert_eq!(refused(Mode::Create, &item, false), words);
    assert_eq!(refused(Mode::Refresh, &item, false), words);
    assert_eq!(refused(Mode::Refresh, &item, true), None);
    item.told["status"] = "active".into();
    assert_eq!(refused(Mode::Refresh, &item, true), words);
    assert_eq!(refused(Mode::Create, &item, true), None);
}

#[test]
fn an_item_keeps_the_card_back_it_has() {
    let facts = &told()["records"][0];
    let draft = draft(facts, Mode::Refresh, Picture::Named).unwrap();
    let mut item = made();
    let count = |item: &Item| {
        let planned = draft.planned(item, &nameless("h"), true).unwrap();
        planned.commands.len()
    };
    let before = count(&item);
    item.told["imageFallback"] = json!({ "url": "own" });
    assert_eq!(count(&item), before - 1);
}

#[test]
fn a_record_that_lacks_something_says_all_of_it() {
    let mut facts = told()["records"][4].clone();
    facts["setCode"] = " ".into();
    facts["packCount"] = "1".into();
    facts["productContentsPromotion"]["lines"] = json!([
        {}, { "candidateContentTypeIds": ["a", "b"], "candidateCatalogItemIds": ["c", "d", " "] },
    ]);
    let refused = draft(&facts, Mode::Create, Picture::Named).unwrap_err();
    let words = [
        "Magic sealed product promotion requires a non-empty normalized field at 'normalized.setCode'.",
        "Magic sealed product promotion requires a finite normalized number at 'normalized.packCount'.",
        "Product Contents promotion requires a configured Product Content Type for each line.",
        "Product Contents promotion requires one reviewed contained Catalog Item target for each line.",
        "Product Contents promotion found multiple possible Product Content Types; review must choose one before writing Product Contents.",
        "Product Contents promotion found multiple possible contained Catalog Item targets; review must choose one before writing Product Contents.",
    ];
    assert_eq!(refused, Refusal::plain(words.join(" ")));
}

#[test]
fn a_profile_has_to_map_the_record_to_a_field_of_its_set() {
    let facts = &told()["records"][3];
    let (_, mut mapping) = of(facts);
    let (version, _) = of(&told()["records"][0]);
    mapping.fields.as_object_mut().unwrap().remove("set");
    let wanted = Wanted {
        version: &version,
        provider: "scrydex",
        external: "c",
        mode: Mode::Create,
        item: "cat_1",
        facts,
        mapping: &mapping,
        reference: "rec",
        picture: Picture::Named,
    };
    let words = "Catalog promotion planning cannot use profile kind 'pokemon-card' for normalized kind 'magic-card-print'. Magic card print promotion requires this Catalog field mapping.";
    assert_eq!(wanted.draft().unwrap_err(), Refusal::plain(words));
}
