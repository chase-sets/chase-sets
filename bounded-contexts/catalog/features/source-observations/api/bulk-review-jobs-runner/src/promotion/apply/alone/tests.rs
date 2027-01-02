use super::*;
use crate::promotion::{
    By, Entry,
    apply::tests::{WORKED_OUT, facts, item as made_of, picture, unnamed, world_of},
    item::{self, Item},
    pictures::{Cause, Unmade, Why},
    profile::Pinned,
    rollout::Work,
    tests::{MOVED, World, done},
};
use std::sync::Arc;

const RECORD: &str = "catalog.source-observation-o1";
const CARD: &str = "one-piece-card-print";

fn contract() -> Value {
    json!({ "sourceObservation": { "externalKey": "id" }, "unitKey": "u" })
}

/// Adds what a provider says of the card.
fn record(world: &mut World, id: &str, kind: &str, facts: &Value) {
    let version = &world.versions[0];
    let fingerprint = retained::fingerprint(version, contract()).unwrap();
    let payload = json!({
        "observationId": id, "providerKey": "scrydex", "externalKey": "card-1",
        "languageCode": "en", "sourceRecordHash": "h", "observedAt": "2026-01-01T00:00:00.000Z",
        "sourceProfileKey": "cards", "sourceProfileVersion": "1",
        "sourceMappingFingerprint": fingerprint, "sourcePayload": {}, "normalized": facts,
    });
    let stream = format!("{}{id}", source::STREAM);
    world.add(
        &stream,
        &format!("catalog.source-observation.{kind}"),
        payload,
    );
}

/// A card one provider told about, without a picture.
fn world() -> World {
    let mut world = World {
        contract: contract(),
        versions: world_of(CARD).versions,
        ..World::default()
    };
    let mut facts = facts(CARD);
    facts["imageUrls"] = json!([]);
    record(&mut world, "o1", "recorded", &facts);
    world
}

const PROMOTE: Task = Task::Promote { as_draft: false };

fn run_with(
    world: &mut World,
    settings: &[(&str, &str)],
    made: &Made,
    steps: usize,
) -> Result<Step<Rest>, Refusal> {
    run_task(world, &PROMOTE, settings, made, steps)
}

fn run_task(
    world: &mut World,
    task: &Task,
    settings: &[(&str, &str)],
    made: &Made,
    steps: usize,
) -> Result<Step<Rest>, Refusal> {
    let setting = |name: &str| {
        let found = settings.iter().find(|(known, _)| *known == name);
        found.map(|(_, value)| (*value).to_owned())
    };
    let work = match task.is_promotion() {
        true => Work::Promotion,
        false => Work::Reapply,
    };
    let rollout = Rollout::read(work, setting).unwrap();
    let unit = Unit {
        observation: " o1 ",
        task,
        // What could not be made for a reason was tried, so there is a store.
        stores: made
            .as_ref()
            .err()
            .is_none_or(|unmade| unmade.cause.is_some()),
        rollout: &rollout,
    };
    done(async {
        let mut step = begin(world, unit).await?;
        for _ in 1..steps {
            step = match step {
                Step::Again => begin(world, unit).await?,
                Step::Next(rest) => go_on(world, unit, *rest, None).await?,
                Step::Picture(_, rest) => go_on(world, unit, *rest, Some(made.clone())).await?,
                Step::Busy | Step::End(_) => break,
            };
        }
        Ok(step)
    })
}

fn told(step: Result<Step<Rest>, Refusal>) -> Told {
    match step.unwrap() {
        Step::End(told) => told,
        step => panic!("{step:?}"),
    }
}

fn run(world: &mut World) -> Told {
    told(run_with(world, &[], &Err("none".into()), 9))
}

fn refusal(world: &mut World) -> String {
    let told = run(world);
    assert_eq!(told.status, "failed", "{}", told.value);
    assert_eq!(told.value["observationId"], "o1");
    assert_eq!(told.value["reason"], json!(told.reason));
    told.reason.unwrap()
}

#[test]
fn an_observation_becomes_an_item_and_says_so() {
    let mut world = world();
    let told = run(&mut world);
    let (stream, made) = made_of(&world);
    let id = &stream[item::STREAM.len()..];
    assert_eq!(id, keys::source_target("o1"));
    let value = json!({
        "observationId": "o1", "status": "promoted", "catalogItemId": id, "reason": null,
    });
    assert_eq!((told.status, &told.value), ("promoted", &value));
    assert_eq!(made.field("id-rarity"), Some(&json!("Rare")));
    assert_eq!(world.kinds(RECORD), ["recorded", "promoted"]);
    let last = &world.streams[RECORD][1].payload;
    let bindings = world
        .streams
        .keys()
        .filter(|of| of.starts_with(keys::STREAM));
    let bindings: Vec<_> = bindings.cloned().collect();
    assert!(!bindings.is_empty());
    let execution = &world.streams[&bindings[0]].last().unwrap().payload["execution"];
    let expected = json!({
        "catalogItemId": id, "promotedAt": "2026-01-01T00:00:00.000Z",
        "promotionProfileKey": "cards", "promotionProfileVersion": "1",
        "promotionPlanFingerprint": execution["planFingerprint"],
    });
    assert_eq!(*last, expected);
    // Once more: the Item is what it should be, and its observation says nothing new.
    assert_eq!(run(&mut world), told);
    assert_eq!(world.kinds(RECORD).len(), 2);
    let again = Item::read(&world.streams[&stream]).unwrap();
    assert_eq!(again.told["fieldValues"], made.told["fieldValues"]);
}

#[test]
fn whoever_comes_next_finishes_what_was_begun() {
    let mut whole = world();
    run(&mut whole);
    let (stream, _) = made_of(&whole);
    for steps in 1..=3 {
        let mut world = world();
        run_with(&mut world, &[], &Err("none".into()), steps).unwrap();
        assert_eq!(run(&mut world).status, "promoted");
        assert_eq!(world.streams[&stream], whole.streams[&stream], "{steps}");
    }
    // Its Item has all of the plan, or a part of it as an earlier release left it.
    for kept in 0..=whole.streams[&stream].len() {
        let mut world = whole.clone();
        world.streams.get_mut(RECORD).unwrap().truncate(1);
        world.streams.get_mut(&stream).unwrap().truncate(kept);
        let told = run(&mut world);
        assert_eq!(told.status, "promoted", "{kept}: {}", told.value);
        assert_eq!(world.streams[&stream], whole.streams[&stream], "{kept}");
        assert_eq!(world.kinds(RECORD), ["recorded", "promoted"]);
    }
}

#[test]
fn a_changed_record_changes_its_item() {
    let mut world = world();
    run(&mut world);
    let (stream, _) = made_of(&world);
    let mut changed = world.streams[RECORD][0].payload["normalized"].clone();
    changed["rarity"] = "Secret".into();
    record(&mut world, "o1", "changed", &changed);
    let told = run(&mut world);
    assert_eq!(told.status, "promoted", "{}", told.value);
    let now = Item::read(&world.streams[&stream]).unwrap();
    assert_eq!(now.field("id-rarity"), Some(&json!("Secret")));
    assert_eq!(
        world.kinds(RECORD),
        ["recorded", "promoted", "changed", "promoted"]
    );
}

#[test]
fn an_item_of_an_earlier_revision_is_refreshed() {
    let mut whole = world();
    run(&mut whole);
    let (stream, _) = made_of(&whole);
    // Whoever made it stopped before the observation said so, and its record changed since.
    whole.streams.get_mut(RECORD).unwrap().truncate(1);
    let first = whole.streams[RECORD][0].payload.clone();
    let mut world = whole.clone();
    recorded(&mut world, secret(&first));
    let told = run(&mut world);
    assert_eq!(told.status, "promoted", "{}", told.value);
    let now = Item::read(&world.streams[&stream]).unwrap();
    assert_eq!(now.field("id-rarity"), Some(&json!("Secret")));
    assert_eq!(world.kinds(RECORD), ["recorded", "recorded", "promoted"]);

    // One that has only a part of its plan can be finished by that plan alone.
    let mut world = whole;
    world.streams.get_mut(&stream).unwrap().pop();
    recorded(&mut world, secret(&first));
    assert_eq!(refusal(&mut world), "promotion-target-resume-conflict");
}

fn recorded(world: &mut World, payload: Value) {
    world.add(RECORD, "catalog.source-observation.recorded", payload);
}

/// What the record says once its provider calls the card another rarity.
fn secret(first: &Value) -> Value {
    let mut since = first.clone();
    since["normalized"]["rarity"] = "Secret".into();
    since["sourceRecordHash"] = "h2".into();
    since
}

/// Somebody edits an Item, which a refresh takes back and the end of its first plan does not.
fn edit(world: &mut World, stream: &str) -> usize {
    let mut kinds = world.streams[stream].iter().map(|entry| &entry.kind);
    let kind = kinds.rfind(|kind| kind.contains("field"));
    let kind = kind.expect("an Item has fields").clone();
    let edited = json!({ "fieldId": "id-rarity", "value": "Common" });
    world.add(stream, &kind, edited);
    world.streams[stream].len()
}

#[test]
fn an_item_of_the_same_revision_is_completed() {
    let mut whole = world();
    run(&mut whole);
    let (stream, _) = made_of(&whole);
    whole.streams.get_mut(RECORD).unwrap().truncate(1);
    let first = whole.streams[RECORD][0].payload.clone();
    // Its provider only dates the same record anew, whatever the import calls that.
    let mut dated = first.clone();
    dated["observedAt"] = "2026-02-01T00:00:00.000Z".into();
    dated["status"] = "observed".into();
    for kind in ["recorded", "refreshed"] {
        let mut world = whole.clone();
        let length = edit(&mut world, &stream);
        let kind = format!("catalog.source-observation.{kind}");
        world.add(RECORD, &kind, dated.clone());
        assert_eq!(run(&mut world).status, "promoted", "{kind}");
        assert_eq!(world.streams[&stream].len(), length, "{kind}");
    }

    // A record that changed and went back to what it said before is not the same all along.
    let mut world = whole;
    let length = edit(&mut world, &stream);
    recorded(&mut world, secret(&first));
    recorded(&mut world, first.clone());
    assert_eq!(run(&mut world).status, "promoted");
    assert!(world.streams[&stream].len() > length);

    // One that changed before its plan was bound, and not since, has that plan completed.
    let mut world = self::world();
    recorded(&mut world, secret(&first));
    run(&mut world);
    world.streams.get_mut(RECORD).unwrap().truncate(2);
    let (stream, _) = made_of(&world);
    let length = edit(&mut world, &stream);
    assert_eq!(run(&mut world).status, "promoted");
    assert_eq!(world.streams[&stream].len(), length);
}

#[test]
fn an_item_that_is_the_same_card_is_joined() {
    let mut world = world();
    run(&mut world);
    let (stream, _) = made_of(&world);
    let id = stream[item::STREAM.len()..].to_owned();
    // Another record of the card, whose rules lead to that Item.
    let mut facts = facts(CARD);
    facts["imageUrls"] = json!([]);
    facts["externalCatalogItemReferences"] = json!([]);
    let mut own = world.clone();
    own.streams.remove(RECORD);
    own.streams
        .retain(|stream, _| !stream.starts_with(keys::STREAM));
    record(&mut own, "o1", "recorded", &facts);
    own.held = vec![id.clone()];
    let told = run(&mut own);
    assert_eq!(told.reason, None);
    assert_eq!(told.value["catalogItemId"], id);

    own.held = vec!["cat_a".into(), "cat_b".into()];
    facts["externalCatalogItemReferences"] =
        json!([{ "providerKey": "scrydex", "externalKey": "other" }]);
    own.streams.remove(RECORD);
    record(&mut own, "o1", "recorded", &facts);
    let words =
        "Multiple Catalog Items match this Source Observation's external catalog item references.";
    assert_eq!(refusal(&mut own), words);
}

#[test]
fn what_is_not_promoted_says_why() {
    let mut none = World::default();
    assert_eq!(refusal(&mut none), "Source observation was not found.");

    let stopped = [("CATALOG_INTEGRATION_CONTROL_PLANE_MODE", "read-only")];
    let told_of = |world: &mut World, settings: &[(&str, &str)]| {
        told(run_with(world, settings, &Err("none".into()), 9))
    };
    let told = told_of(&mut world(), &stopped);
    let words = "Catalog Integration Control Plane read-only mode is active.";
    assert_eq!(
        (told.reason.as_deref(), &told.value["observationId"]),
        (Some(words), &json!(" o1 "))
    );
    let stopped = [("CATALOG_INTEGRATION_PROMOTION_DISABLED", "scrydex")];
    let told = told_of(&mut world(), &stopped);
    assert_eq!(
        (told.status, &told.value["observationId"]),
        ("failed", &json!("o1"))
    );

    let mut rejected = world();
    rejected.add(
        RECORD,
        "catalog.source-observation.rejected",
        json!({ "reason": "no" }),
    );
    let told = run(&mut rejected);
    let value = json!({
        "observationId": "o1", "status": "skipped", "catalogItemId": null,
        "referenceRecordId": null, "reason": "Source observation is rejected.",
    });
    assert_eq!((told.status, told.value), ("skipped", value));

    let mut changed = world();
    let same = changed.streams[RECORD][0].payload["normalized"].clone();
    record(&mut changed, "o1", "changed", &same);
    let words = "Changed source observation is missing its promoted Catalog Item.";
    assert_eq!(refusal(&mut changed), words);

    let mut other = world();
    other.streams.get_mut(RECORD).unwrap()[0].payload["normalized"]["kind"] =
        "yugioh-card-print".into();
    let words = "Catalog promotion for provider 'scrydex' requires a Catalog Item source observation. Normalized kind 'yugioh-card-print' is not promotable.";
    assert_eq!(refusal(&mut other), words);

    let mut other = world();
    other.versions[0].is_active = false;
    let words = "Provider 'scrydex' does not support Catalog Item promotion.";
    assert_eq!(refusal(&mut other), words);
}

#[test]
fn a_row_that_is_behind_its_stream_is_not_gone_by() {
    let mut late = world();
    let found = done(late.observation("o1")).unwrap();
    late.streams.get_mut(RECORD).unwrap()[0].payload["normalized"]["rarity"] = "Secret".into();
    late.outdated = vec![found.clone()];
    let words = "promotion-target-source-projection-outdated";
    assert_eq!(refusal(&mut late), words);
    // Unless whoever moved it promoted it.
    let mut promoted = found.clone().unwrap();
    promoted.row.status = "promoted".into();
    promoted.row.item = Some("cat_x".into());
    late.outdated = vec![Some(promoted), found];
    let told = run(&mut late);
    let value = json!({
        "observationId": "o1", "status": "promoted", "catalogItemId": "cat_x",
        "referenceRecordId": null, "reason": null,
    });
    assert_eq!(told.value, value);
}

#[test]
fn a_card_whose_picture_cannot_be_had_is_not_promoted() {
    let pictured = || {
        let mut world = world();
        world.streams.get_mut(RECORD).unwrap()[0].payload["normalized"] = facts(CARD);
        world
    };
    let mut failed = pictured();
    let told_of = told(run_with(&mut failed, &[], &Err("fetch failed".into()), 9));
    let value = json!({
        "observationId": "o1", "status": "failed", "catalogItemId": null,
        "reason": "fetch failed", "diagnosticCode": "asset-processing-failed",
    });
    assert_eq!(told_of.value, value);
    // Nothing says that its keys lead to an Item either.
    let mut streams = failed.streams.iter();
    let is_of = |stream: &str| {
        [item::STREAM, keys::STREAM]
            .iter()
            .any(|of| stream.starts_with(of))
    };
    assert!(streams.all(|(stream, history)| !is_of(stream) || history.is_empty()));

    let mut world = pictured();
    let told = told(run_with(&mut world, &[], &Ok(Some(picture("a"))), 9));
    assert_eq!(told.status, "promoted", "{}", told.value);
    let (_, made) = made_of(&world);
    assert_eq!(made.told["productAssetSets"], json!([picture("a")]));
}

/// What the Item of this world shows, and its pictures.
fn shown(world: &World) -> [Value; 2] {
    let (_, made) = made_of(world);
    ["imageUrls", "productAssetSets"].map(|member| made.told[member].clone())
}

/// A world in which the record names these pictures.
fn naming(urls: &Value) -> World {
    let mut world = world();
    world.streams.get_mut(RECORD).unwrap()[0].payload["normalized"]["imageUrls"] = urls.clone();
    world
}

const ELSEWHERE: &str = "https://a.example/1.png";
const REAPPLY: Task = Task::Reapply(Choice::Now);

#[test]
fn a_card_with_a_refused_picture_becomes_an_item_without_one() {
    // One that is not asked for, and one that led away from its provider.
    let own = json!([ELSEWHERE, "https://images.scrydex.com/1.png"]);
    for urls in [json!([ELSEWHERE]), own] {
        let mut world = naming(&urls);
        let told = told(run_with(&mut world, &[], &Ok(None), 9));
        assert_eq!(told.status, "promoted", "{}", told.value);
        assert_eq!(shown(&world), [json!([]), json!([])]);
    }
}

#[test]
fn an_item_keeps_its_picture_when_the_next_one_is_refused() {
    let mut world = naming(&json!(["https://images.scrydex.com/1.png"]));
    told(run_with(&mut world, &[], &Ok(Some(picture("a"))), 9));
    let before = shown(&world);
    assert_eq!(before[1], json!([picture("a")]));
    let again = |world: &mut World| told(run_task(world, &REAPPLY, &[], &Ok(None), 9));
    assert_eq!(again(&mut world).status, "reapplied");
    assert_eq!(shown(&world), before);

    // Unless it shows an address that is refused now.
    let (stream, _) = made_of(&world);
    let shows = json!({ "imageUrls": [ELSEWHERE] });
    world.add(&stream, "catalog.catalog-item.image-urls-set", shows);
    assert_eq!(again(&mut world).status, "reapplied");
    assert_eq!(shown(&world)[0], json!([ELSEWHERE]));
    let named = &mut world.streams.get_mut(RECORD).unwrap()[0].payload["normalized"];
    named["imageUrls"] = json!([ELSEWHERE]);
    assert_eq!(again(&mut world).status, "reapplied");
    assert_eq!(shown(&world), before);
}

/// The pictures that the one it asks for is compared with.
fn compared(world: &mut World, task: &Task) -> Value {
    let made = Ok(Some(picture("b")));
    let mut steps = 1..9;
    let held = steps.find_map(|steps| match run_task(world, task, &[], &made, steps) {
        Ok(Step::Picture(order, _)) => match *order {
            Order::Fetch { held, .. } => Some(held),
            Order::Recut { .. } => None,
        },
        _ => None,
    });
    // Each key of a card names the plan that was begun.
    let mut held = held.expect("a picture is asked for");
    held.dedup();
    held.into()
}

#[test]
fn a_picture_is_known_by_its_item_and_by_a_plan_that_was_begun() {
    let mut whole = world();
    whole.streams.get_mut(RECORD).unwrap()[0].payload["normalized"] = facts(CARD);
    told(run_with(&mut whole, &[], &Ok(Some(picture("a"))), 9));
    let (stream, _) = made_of(&whole);
    let mut begun = whole.clone();
    // The plan of an Item that is whole adds nothing to what the Item has.
    assert_eq!(compared(&mut whole, &REAPPLY), json!([picture("a")]));

    begun.streams.get_mut(RECORD).unwrap().truncate(1);
    begun.streams.get_mut(&stream).unwrap().truncate(3);
    let (_, item) = made_of(&begun);
    assert_eq!(super::list(&item.told, "productAssetSets").len(), 0);
    assert_eq!(compared(&mut begun, &PROMOTE), json!([picture("a")]));
}

#[test]
fn an_item_keeps_the_picture_an_operator_chose() {
    let known = json!(["https://images.scrydex.com/1.png"]);
    let mut world = naming(&known);
    let made = |name: &str| Ok(Some(picture(name)));
    told(run_with(&mut world, &[], &made("a"), 9));
    let (stream, _) = made_of(&world);
    for urls in [json!([ELSEWHERE]), json!([])] {
        let shows = json!({ "imageUrls": ["https://a.test/1"] });
        world.add(&stream, item::IMAGES_SET, shows);
        world.add(&stream, item::IMAGES_SET, json!({ "imageUrls": urls }));
        let before = shown(&world);
        // Nobody is asked for one, so nothing can go wrong with it.
        let none = Err("fetch failed".into());
        let told = told(run_task(&mut world, &REAPPLY, &[], &none, 9));
        assert_eq!(told.status, "reapplied", "{}", told.value);
        assert_eq!(shown(&world), before);
    }
    // One that is given back a picture of its own gets the next one.
    let shows = json!({ "imageUrls": ["https://a.test/1"] });
    world.add(&stream, item::IMAGES_SET, shows);
    told(run_task(&mut world, &REAPPLY, &[], &made("b"), 9));
    assert_eq!(shown(&world)[1], json!([picture("b")]));
}

#[test]
fn a_plan_goes_on_with_its_own_picture() {
    let mut whole = world();
    whole.streams.get_mut(RECORD).unwrap()[0].payload["normalized"] = facts(CARD);
    told(run_with(&mut whole, &[], &Ok(Some(picture("a"))), 9));
    let (stream, _) = made_of(&whole);
    let expected = whole.streams[&stream].clone();
    whole.streams.get_mut(RECORD).unwrap().truncate(1);
    whole.streams.get_mut(&stream).unwrap().truncate(3);
    let mut renamed = picture("a");
    renamed["variants"][0]["publicUrl"] = "https://a.test/2".into();
    let told = told(run_with(&mut whole, &[], &Ok(Some(renamed)), 9));
    assert_eq!(told.status, "promoted", "{}", told.value);
    assert_eq!(whole.streams[&stream], expected);
}

/// A card whose record names no picture, with what TCGdex answers at the address that was worked out.
fn promo() -> World {
    let mut world = unnamed();
    world.contract = contract();
    let fingerprint = retained::fingerprint(&world.versions[0], contract()).unwrap();
    let record = &mut world.streams.get_mut(RECORD).unwrap()[0].payload;
    record["sourceMappingFingerprint"] = fingerprint.into();
    for (member, said) in [
        ("cardVariantLabel", "Standard Set"),
        ("cardVariantKey", "normal"),
        ("category", "Pokemon"),
        ("expansionId", "mep"),
    ] {
        record["normalized"][member] = said.into();
    }
    world
}

fn refused(cause: Cause) -> Made {
    let words = "Words.".into();
    let cause = Some(cause);
    let why = Why::default();
    Err(Unmade { words, cause, why })
}

/// The next record of that card, which says something else of it.
fn renewed(world: &mut World, rarity: &str) {
    let mut payload = world.streams[RECORD][0].payload.clone();
    payload["normalized"]["rarity"] = rarity.into();
    world.add(RECORD, "catalog.source-observation.changed", payload);
}

#[test]
fn a_card_without_a_picture_where_one_was_looked_for_is_promoted() {
    for cause in [Cause::NotFound, Cause::Invalid] {
        let mut world = promo();
        let first = told(run_with(&mut world, &[], &refused(cause), 9));
        assert_eq!(first.status, "promoted", "{}", first.value);
        assert_eq!(first.value.get("diagnosticCode"), None);
        assert_eq!(shown(&world), [json!([]), json!([])]);
        // It gets one once there is one, and keeps it when there is none any more.
        renewed(&mut world, "Secret");
        let second = told(run_with(&mut world, &[], &Ok(Some(picture("a"))), 9));
        assert_eq!(second.status, "promoted", "{}", second.value);
        let before = shown(&world);
        assert_eq!(before[1], json!([picture("a")]));
        renewed(&mut world, "Common");
        let third = told(run_with(&mut world, &[], &refused(cause), 9));
        assert_eq!(third.status, "promoted", "{}", third.value);
        assert_eq!(shown(&world), before);
        let (_, made) = made_of(&world);
        assert_eq!(made.field("id-rarity"), Some(&json!("Common")));
    }
    let mut named = promo();
    let record = &mut named.streams.get_mut(RECORD).unwrap()[0].payload;
    record["sourcePayload"]["image"] = WORKED_OUT.into();
    for (mut world, cause) in [(named, Cause::NotFound), (promo(), Cause::Passing)] {
        let told = told(run_with(&mut world, &[], &refused(cause), 9));
        assert_eq!(
            (told.status, told.reason.as_deref()),
            ("failed", Some("Words."))
        );
    }
}

/// What a refresh of an earlier release wrote to its Item, one command at a time, once it had bound
/// its plan. This one binds it only. It found no picture.
fn bound_before(world: &mut World) -> Vec<Entry> {
    let rollout = Rollout::read(Work::Promotion, |_: &str| None).unwrap();
    let unit = Unit {
        observation: "o1",
        task: &PROMOTE,
        stores: true,
        rollout: &rollout,
    };
    let writes: Result<Vec<session::Write>, Refusal> = done(async {
        let mut step = begin(world, unit).await?;
        let (placed, resolved) = loop {
            step = match step {
                Step::Again => begin(world, unit).await?,
                Step::Next(rest) => go_on(world, unit, *rest, None).await?,
                Step::Picture(_, rest) => match *rest {
                    Rest::Referred(placed, resolved) => break (placed, resolved),
                    rest => panic!("{rest:?}"),
                },
                step => panic!("{step:?}"),
            };
        };
        let Placed {
            author,
            mapping,
            mut session,
            mode,
            ..
        } = placed;
        assert_eq!(mode, Mode::Refresh);
        let Author { revision, version } = &author;
        let wanted = single::Wanted {
            version,
            provider: &revision.provider,
            external: &revision.external,
            mode,
            item: &session.target,
            facts: revision.facts(),
            mapping: &mapping,
            reference: &resolved.target,
            picture: Picture::Kept,
        };
        let plan = planned(world, wanted, held(&session)?, false).await?;
        let item = session.target.clone();
        let asked = session::Plan {
            item: &item,
            mode: mode.name(),
            commands: &plan.commands,
            fingerprint: &plan.fingerprint,
        };
        let history = world.streams[&session.item_stream()].clone();
        let (_, writes) = session.prepare(asked, &history)?;
        assert!(stored(world, &writes).await?);
        Ok(writes)
    });
    let execution = &writes.unwrap()[0].events[0].payload["execution"];
    let batches = list(execution, "batches").iter();
    let events = batches.flat_map(|batch| batch.as_array().unwrap());
    let entry = |event: &Value| Entry {
        kind: event["eventType"].as_str().unwrap().into(),
        payload: event["payload"].clone(),
        by: None,
        at: None,
    };
    events.map(entry).collect()
}

#[test]
fn a_plan_without_a_picture_is_finished_when_there_is_one() {
    let written = |world: &World, stream: &str| -> Vec<(String, Value)> {
        let history = world.streams[stream].iter();
        let of = |entry: &Entry| (entry.kind.to_string(), entry.payload.clone());
        history.map(of).collect()
    };
    for is_refresh in [false, true] {
        let mut whole = promo();
        told(run_with(&mut whole, &[], &refused(Cause::NotFound), 9));
        let (stream, _) = made_of(&whole);
        if is_refresh {
            renewed(&mut whole, "Secret");
            let events = bound_before(&mut whole);
            whole.streams.get_mut(&stream).unwrap().extend(events);
        } else {
            whole.streams.get_mut(RECORD).unwrap().truncate(1);
        }
        let held = whole.streams[&stream].len();
        // An earlier release stopped before the last of what it wrote to its Item, or before its
        // record said so.
        for kept in [held - 1, held] {
            let mut world = whole.clone();
            world.streams.get_mut(&stream).unwrap().truncate(kept);
            let again = told(run_with(&mut world, &[], &Ok(Some(picture("a"))), 9));
            assert_eq!(again.status, "promoted", "{}", again.value);
            // A refresh that its Item holds all of is finished, so this is a further one.
            let is_finished = is_refresh && kept == held;
            let pictures = match is_finished {
                true => json!([picture("a")]),
                false => json!([]),
            };
            assert_eq!(shown(&world)[1], pictures, "{is_refresh} {kept}");
            if !is_finished {
                assert_eq!(written(&world, &stream), written(&whole, &stream));
            }
            let task = Task::Reapply(Choice::Now);
            told(run_task(&mut world, &task, &[], &Ok(Some(picture("a"))), 9));
            assert_eq!(shown(&world)[1], json!([picture("a")]));
        }
    }
}

#[test]
fn a_refresh_that_stopped_before_its_record_said_so_takes_the_picture_there_is_now() {
    let mut world = promo();
    told(run_with(&mut world, &[], &refused(Cause::NotFound), 9));
    renewed(&mut world, "Secret");
    told(run_with(&mut world, &[], &refused(Cause::NotFound), 9));
    assert_eq!(shown(&world)[1], json!([]));
    // All it writes to its Item is one append, so the Item holds all of it or nothing.
    world.streams.get_mut(RECORD).unwrap().pop();
    let again = told(run_with(&mut world, &[], &Ok(Some(picture("a"))), 9));
    assert_eq!(again.status, "promoted", "{}", again.value);
    assert_eq!(shown(&world)[1], json!([picture("a")]));
}

/// One that a provider told of a set.
fn a_set() -> World {
    let mut world = world();
    let mut profile = (*world.versions[0].profile).clone();
    profile["normalizedObservationMapping"]["kind"] = "one-piece-set-reference".into();
    profile["capabilities"] = json!(["reference-data-promotion"]);
    world.versions[0].profile = Arc::new(profile);
    let facts = json!({
        "kind": "one-piece-set-reference", "languageCode": "en", "name": "Base",
        "setId": "base", "setCode": "OP01", "setName": "Base", "releaseDate": null,
    });
    world.streams.remove(RECORD);
    record(&mut world, "o1", "recorded", &facts);
    world
}

#[test]
fn a_set_becomes_a_record() {
    let mut world = a_set();
    let told = run(&mut world);
    let value = json!({
        "observationId": "o1", "status": "promoted", "catalogItemId": null,
        "referenceRecordId": "ref_set", "reason": null,
    });
    assert_eq!((told.status, &told.value), ("promoted", &value));
    assert_eq!(
        world.kinds("catalog.reference-record-ref_set"),
        ["created", "published"]
    );
    assert_eq!(world.kinds(RECORD), ["recorded", "reference-promoted"]);
    let last = &world.streams[RECORD][1].payload;
    assert_eq!(last["referenceRecordId"], "ref_set");
    let whole = r#"{"providerKey":"scrydex","profileKey":"cards","profileVersion":"1","normalizedKind":"one-piece-set-reference","referenceRecordId":"ref_set","setCode":"OP01","setName":"Base","releaseDate":null}"#;
    let fingerprint = format!("sha256:{}", keys::sha256(whole));
    assert_eq!(last["promotionPlanFingerprint"], fingerprint);
    assert_eq!(run(&mut world), told);
    assert_eq!(world.kinds(RECORD).len(), 2);
    let again = reapplied(&mut world, &Choice::Now);
    let value = json!({
        "observationId": "o1", "status": "reapplied", "catalogItemId": null,
        "referenceRecordId": "ref_set", "reason": null,
    });
    assert_eq!((again.status, &again.value), ("reapplied", &value));
    let said = world.streams[RECORD].last().unwrap();
    let kind = "catalog.source-observation.reference-promotion-plan-recorded";
    assert_eq!(said.kind, kind);
    assert_eq!(said.payload["promotionPlanFingerprint"], fingerprint);
}

#[test]
fn a_set_whose_record_changed_since_says_nothing_of_it() {
    let mut world = a_set();
    let before = done(world.observation("o1")).unwrap();
    let mut since = world.streams[RECORD][0].payload.clone();
    since["sourceRecordHash"] = "h2".into();
    world.add(RECORD, "catalog.source-observation.recorded", since);
    // Its row is read once for each step, and once more when a promotion was refused.
    world.outdated = vec![before.clone(); 9];
    assert_eq!(refusal(&mut world), source::CHANGED_SINCE);
    assert_eq!(world.kinds(RECORD), ["recorded", "recorded"]);
    world.outdated.clear();
    assert_eq!(run(&mut world).status, "promoted");

    let mut row = before.unwrap();
    row.row.status = "promoted".into();
    row.record = Some("ref_set".into());
    world.outdated = vec![Some(row); 9];
    let told = reapplied(&mut world, &Choice::Now);
    assert_eq!(told.reason.as_deref(), Some(source::CHANGED_SINCE));
    assert_eq!(world.kinds(RECORD).len(), 3);
}

#[test]
fn a_revision_is_the_last_one_until_an_import_says_something_else() {
    let mut world = world();
    let row = done(world.observation("o1")).unwrap().unwrap().row;
    let is_last = |world: &World| row.is_last_of(&world.streams[RECORD]);
    assert!(is_last(&world));
    run(&mut world);
    // What a promotion, a review or a part of a record says does not change it.
    let part = json!({ "observationId": "o1" });
    let kind = "catalog.source-observation.source-payload-chunk-recorded";
    world.add(RECORD, kind, part);
    assert!(is_last(&world));
    let record = world.streams[RECORD][0].payload.clone();
    for (member, other) in [
        ("sourceRecordHash", "h2"),
        ("sourceProfileKey", "others"),
        ("sourceProfileVersion", "2"),
        ("sourceMappingFingerprint", "m2"),
    ] {
        let mut since = record.clone();
        since[member] = other.into();
        let mut world = world.clone();
        world.add(RECORD, "catalog.source-observation.changed", since);
        assert!(!is_last(&world), "{member}");
    }
    let mut same = record;
    same["sourceProfileKey"] = " Cards ".into();
    world.add(RECORD, "catalog.source-observation.refreshed", same);
    assert!(is_last(&world));
    assert!(!row.is_last_of(&[]));
}

#[test]
fn a_revision_is_another_by_its_content_its_profile_or_its_mapping() {
    let row = done(world().observation("o1")).unwrap().unwrap().row;
    let dated = Revision {
        observed_at: None,
        status: "changed".into(),
        ..row.clone()
    };
    assert!(row.is_same(&dated));
    let others: [fn(&mut Revision) -> &mut String; 4] = [
        |of| &mut of.hash,
        |of| &mut of.profile,
        |of| &mut of.profile_version,
        |of| &mut of.mapping_fingerprint,
    ];
    for (at, member) in others.into_iter().enumerate() {
        let mut other = row.clone();
        member(&mut other).push('x');
        assert!(!row.is_same(&other) && !other.is_same(&row), "{at}");
    }
}

fn reapplied(world: &mut World, choice: &Choice) -> Told {
    let task = Task::Reapply(choice.clone());
    told(run_task(world, &task, &[], &Err("none".into()), 9))
}

#[test]
fn a_promoted_observation_is_brought_up_to_date() {
    let mut world = world();
    let id = run(&mut world).value["catalogItemId"].clone();
    let (stream, _) = made_of(&world);
    // Its Item is behind it, as one that a changed profile would make another thing of.
    let edited = json!({ "fieldId": "id-rarity", "value": "Common" });
    let mut kinds = world.streams[&stream].iter().map(|entry| &entry.kind);
    let kind = kinds.rfind(|kind| kind.contains("field"));
    let kind = kind.expect("an Item has fields").clone();
    world.add(&stream, &kind, edited);
    let told = reapplied(&mut world, &Choice::Now);
    let value = json!({
        "observationId": "o1", "status": "reapplied", "catalogItemId": id, "reason": null,
    });
    assert_eq!((told.status, &told.value), ("reapplied", &value));
    let now = Item::read(&world.streams[&stream]).unwrap();
    assert_eq!(now.field("id-rarity"), Some(&json!("Rare")));
    assert_eq!(
        world.kinds(RECORD),
        ["recorded", "promoted", "promotion-plan-recorded"]
    );
    let last = &world.streams[RECORD][2].payload;
    assert_eq!(last.get("promotedAt"), None);
    let fingerprint = &world.streams[RECORD][1].payload["promotionPlanFingerprint"];
    assert_ne!(&last["promotionPlanFingerprint"], fingerprint);
    assert_eq!(last["promotionProfileKey"], "cards");
    // It says so every time.
    let held = world.streams[&stream].len();
    assert_eq!(reapplied(&mut world, &Choice::Original).status, "reapplied");
    assert_eq!(world.streams[&stream].len(), held);
    assert_eq!(world.kinds(RECORD).len(), 4);
}

#[test]
fn only_a_promoted_observation_is_brought_up_to_date() {
    let mut never = world();
    let told_of = reapplied(&mut never, &Choice::Now);
    let value = json!({
        "observationId": "o1", "status": "skipped", "catalogItemId": null,
        "referenceRecordId": null, "reason": "Source observation is observed.",
    });
    assert_eq!((told_of.status, told_of.value), ("skipped", value));

    let mut world = world();
    run(&mut world);
    let mut lost = world.clone();
    let mut row = done(lost.observation("o1")).unwrap().unwrap();
    row.row.item = None;
    lost.outdated = vec![Some(row)];
    let words = "Promoted source observation is missing its Catalog Item.";
    let told_of = reapplied(&mut lost, &Choice::Now);
    assert_eq!(told_of.reason.as_deref(), Some(words));

    // An observation that is promoted already is not brought up to date for that.
    let pinned = Pinned {
        version: "2".into(),
        ..world.versions[0].pinned()
    };
    let then = Choice::Then { pinned, unit: None };
    let words = "Catalog provider profile version scrydex@2 from the integration job snapshot was not found.";
    let told_of = reapplied(&mut world, &then);
    assert_eq!(
        (told_of.status, told_of.reason.as_deref()),
        ("failed", Some(words))
    );

    let task = Task::Reapply(Choice::Now);
    for (setting, stops) in [
        ("CATALOG_INTEGRATION_PROMOTION_DISABLED", false),
        ("CATALOG_INTEGRATION_REAPPLY_DISABLED", true),
    ] {
        let settings = [(setting, "scrydex")];
        let step = run_task(&mut world, &task, &settings, &Err("none".into()), 9);
        assert_eq!(told(step).status == "failed", stops, "{setting}");
    }
}

#[test]
fn a_picture_that_cannot_be_had_is_told_without_its_code() {
    let mut world = world();
    world.streams.get_mut(RECORD).unwrap()[0].payload["normalized"] = facts(CARD);
    told(run_with(&mut world, &[], &Ok(Some(picture("a"))), 9));
    let task = Task::Reapply(Choice::Now);
    let step = run_task(&mut world, &task, &[], &Err("fetch failed".into()), 9);
    let value = json!({
        "observationId": "o1", "status": "failed", "catalogItemId": null, "reason": "fetch failed",
    });
    assert_eq!(told(step).value, value);
}

#[test]
fn a_stream_that_moves_ends_the_try_and_the_next_one_does_it() {
    let note = || {
        let entry = Entry {
            kind: "catalog.source-observation.deferred".into(),
            payload: json!({ "reviewStatus": "observed" }),
            by: None,
            at: None,
        };
        Some((RECORD.to_owned(), entry))
    };
    let mut world = world();
    world.others = vec![note(), None];
    let ended = run_with(&mut world, &[], &Err("none".into()), 9);
    assert_eq!(ended.unwrap_err().words, MOVED);
    assert_eq!(run(&mut world).status, "promoted");
    // While its Item is stored, which ends it with nothing written.
    let mut world = self::world();
    world.others = vec![note()];
    assert_eq!(refusal(&mut world), CHANGED_MEANWHILE);
    let mut streams = world.streams.iter();
    let own = [item::STREAM, keys::STREAM];
    assert!(streams.all(|(stream, history)| {
        history.is_empty() || !own.iter().any(|of| stream.starts_with(of))
    }));
    assert_eq!(run(&mut world).status, "promoted");
}

#[test]
fn a_revision_an_import_replaced_writes_no_item() {
    let mut world = world();
    let before = done(world.observation("o1")).unwrap();
    let mut since = world.streams[RECORD][0].payload.clone();
    since["sourceRecordHash"] = "h2".into();
    recorded(&mut world, since);
    world.outdated = vec![before; 9];
    let streams = world.streams.clone();
    assert_eq!(refusal(&mut world), source::CHANGED_SINCE);
    assert_eq!(
        world.streams.keys().collect::<Vec<_>>(),
        streams.keys().collect::<Vec<_>>()
    );
    world.outdated.clear();
    assert_eq!(run(&mut world).status, "promoted");
}

#[test]
fn an_update_writes_what_changes_or_what_somebody_else_said_last() {
    let mut world = world();
    run(&mut world);
    let (stream, _) = made_of(&world);
    let own = || Some(By::Observation("o1".into()));
    assert!(world.streams[&stream].iter().all(|entry| entry.by == own()));
    let bound = |world: &World| -> usize {
        let streams = world.streams.iter();
        let of_keys = streams.filter(|(of, _)| of.starts_with(keys::STREAM));
        of_keys.map(|(_, history)| history.len()).sum()
    };
    let (before, keys) = (world.streams[&stream].len(), bound(&world));
    assert_eq!(reapplied(&mut world, &Choice::Now).status, "reapplied");
    assert_eq!(
        (world.streams[&stream].len(), bound(&world)),
        (before, keys)
    );

    // Somebody says the same of the rarity, and the observation says it again for itself.
    let same = json!({ "fieldId": "id-rarity", "value": "Rare" });
    world.add(&stream, item::FIELD_SET, same.clone());
    for _ in 0..2 {
        reapplied(&mut world, &Choice::Now);
        let history = &world.streams[&stream];
        assert_eq!(history.len(), before + 2);
        let last = history.last().unwrap();
        assert_eq!((&last.payload, &last.by), (&same, &own()));
    }
    assert_eq!(bound(&world), keys);
}

#[test]
fn a_profile_that_is_withdrawn_meanwhile_promotes_nothing() {
    let rollout = Rollout::read(Work::Promotion, |_| None).unwrap();
    let unit = Unit {
        observation: "o1",
        task: &PROMOTE,
        stores: false,
        rollout: &rollout,
    };
    let mut world = world();
    let mut step = done(begin(&mut world, unit)).unwrap();
    for _ in 0..9 {
        let Step::Next(rest) = step else {
            panic!("{step:?}")
        };
        if matches!(*rest, Rest::Referred(..)) {
            world.versions[0].seal = "another".into();
            step = done(go_on(&mut world, unit, *rest, None)).unwrap();
            break;
        }
        step = done(go_on(&mut world, unit, *rest, None)).unwrap();
    }
    let told = told(Ok(step));
    let words = "promotion-target-profile-selection-changed";
    assert_eq!(told.reason.as_deref(), Some(words));
    assert_eq!(world.kinds(RECORD), ["recorded"]);
}
