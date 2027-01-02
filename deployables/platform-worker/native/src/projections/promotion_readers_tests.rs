use super::*;
use chase_sets_projection_schedule::{Cause, decide::StoredMember};

fn rows(state: Option<&str>, position: Option<i64>, marker: Option<i64>) -> Rows {
    Rows {
        state: state.map(str::to_owned),
        members: vec![StoredMember {
            position,
            marker,
            ..StoredMember::default()
        }],
        ..Rows::default()
    }
}

#[test]
fn they_are_the_typescript_workers() {
    let composition = include_str!("../../../src/worker-job-composition.ts");
    let named = composition
        .split_once("const catalogPromotionReaders = [")
        .and_then(|(_, after)| after.split_once("] as const;"))
        .map(|(named, _)| named.trim());
    let ours = [ITEM_LIST, SEARCH, ITEM_PAGES].map(|replay| {
        assert_eq!(replay.source, "catalog");
        let (context, projection) = (replay.target, replay.projection);
        format!(r#"{{ targetContextName: "{context}", projectionName: "{projection}" }},"#)
    });
    assert_eq!(named, Some(ours.join("\n  ").as_str()));
}

#[test]
fn a_reader_is_as_far_behind_as_its_checkpoint_is() {
    let told = |rows: &Rows, taken| lag(&group(SEARCH), rows, taken).stored.unwrap();
    let stored = |behind, checkpoint, is_rebuilt| Stored {
        behind,
        checkpoint,
        is_rebuilt,
    };
    let active = |position, marker| rows(Some("active"), position, marker);
    assert_eq!(
        told(&active(Some(90), Some(90)), 100),
        stored(10, 90, false)
    );
    // It was read before the last append.
    assert_eq!(told(&active(Some(90), Some(90)), 80), stored(0, 90, false));
    // A group nobody has run yet.
    assert_eq!(told(&rows(None, None, None), 7), stored(7, 0, false));
    // One whose rows are made anew, or have to be.
    let anew = rows(Some("rebuilding"), Some(90), Some(90));
    assert_eq!(told(&anew, 100), stored(10, 90, true));
    assert_eq!(told(&active(Some(90), None), 100), stored(10, 90, true));
    assert_eq!(told(&active(Some(90), Some(40)), 100), stored(10, 90, true));
}

#[test]
fn both_databases_have_a_pool_and_neither_is_told() {
    let address = Address {
        url: "postgresql://reader:secret@pool.example.test/shared",
        database: "shared",
        role: "reader",
        schema: "public",
    };
    let pools = |names: &[&'static str]| names.iter().map(|name| (*name, address)).collect();
    assert!(PromotionReaders::new(pools(&["catalog", "orders"])).is_none());
    let both = PromotionReaders::new(pools(&["catalog", "orders", "discovery"])).unwrap();
    assert_eq!(format!("{both:?}"), "PromotionReaders { .. }");
}

#[test]
fn why_there_is_no_answer_is_a_code_or_a_word() {
    let refused = Failure {
        cause: Cause::Database,
        code: Some("42501".into()),
    };
    assert_eq!(why(refused), "42501");
    assert_eq!(why(Cause::Deadline.into()), Cause::Deadline.word());
}
