use super::*;

fn state(history: &[Fact]) -> Link {
    Link::load(history).unwrap()
}

/// What a case sends of its listing while the creation waits.
fn sent(case: &Case, shown: Option<Shown>) -> Option<Composed> {
    let composed = case.composed().unwrap();
    awaiting::compose(&case.link, case.listing.as_ref(), composed, shown)
}

/// That as an intent, a price and a quantity, with its draft's revision.
fn draft(case: &Case, shown: Option<Shown>) -> Option<(&'static str, i64, i64, i64)> {
    match sent(case, shown)? {
        Composed::Desired {
            intent,
            content,
            hash,
        } => {
            let again = canonical(&json!({ "intent": intent, "draft": content }));
            assert_eq!(hash, sha256(&again));
            let number = |path| content.pointer(path).unwrap().as_i64().unwrap();
            Some((
                intent,
                number("/price/amountMinor"),
                number("/quantity"),
                number("/listingRevision"),
            ))
        }
        other => panic!("{other:?}"),
    }
}

/// The history with one more desired state.
fn after(history: &[Fact], desired: Value) -> Vec<Fact> {
    let next = std::iter::once(fact(link::DESIRED, desired));
    history.iter().map(copy).chain(next).collect()
}

/// The TCGplayer listing of `history` at revision 4 and 30 dollars with `units` for sale.
fn now(history: &[Fact], units: i64) -> Case {
    changed("tcgplayer", |case| {
        case.link = state(history);
        case.listed().revision = 4;
        case.listed().price = Some(("30.00".into(), "USD".into()));
        case.listed().quantity = Quantity::Units(units);
    })
}

fn shown(quantity: i64, price: Option<i64>) -> Option<Shown> {
    let price = price.map(|amount| Price {
        amount,
        currency: "USD".into(),
    });
    Some(Shown { quantity, price })
}

#[test]
fn a_listing_no_channel_has_waits_whatever_became_of_it() {
    for case in [
        now(&[], 3),
        now(&[], 0),
        now(&[row("managed"), row("ended")], 3),
    ] {
        assert_eq!(sent(&case, None), None);
    }
}

#[test]
fn what_was_sent_last_is_only_lowered() {
    let asked = [fact(link::DESIRED, desired(1))];
    assert_eq!(draft(&now(&asked, 2), None), Some(("publish", 2140, 2, 4)));
    let published = published();
    assert_eq!(
        draft(&now(&published, 2), None),
        Some(("update", 2140, 2, 4))
    );
    for units in [3, 4] {
        assert_eq!(sent(&now(&published, units), None), None);
    }
    // The change to one may never have arrived, so three are still shown.
    let fewer = with(desired(3), "/draft/quantity", json!(1));
    let lowered = after(&published, fewer);
    assert_eq!(draft(&now(&lowered, 2), None), Some(("update", 2140, 2, 4)));
    assert_eq!(sent(&now(&lowered, 3), None), None);
    // Nor does one taken off come back.
    let (_, delist) = now(&published, 0).decided().unwrap();
    let ended = after(&published, delist);
    assert_eq!(sent(&now(&ended, 1), None), None);
}

#[test]
fn a_row_the_seller_had_starts_from_what_the_channel_shows() {
    let had = [row("managed")];
    assert_eq!(
        draft(&now(&had, 2), shown(3, Some(1111))),
        Some(("update", 1111, 2, 4))
    );
    let own = Some(("update", 3210, 2, 4));
    assert_eq!(draft(&now(&had, 2), shown(3, None)), own);
    assert_eq!(draft(&now(&had, 2), None), own);
    for units in [3, 4] {
        assert_eq!(sent(&now(&had, units), shown(3, Some(1111))), None);
    }
}

#[test]
fn an_end_goes_out_unless_the_card_alone_asks_for_it() {
    let published = published();
    let refused = |units| {
        let mut case = now(&published, units);
        case.set().categories = Some(Vec::new());
        case
    };
    let gone = refused(0);
    assert_eq!(sent(&gone, None), Some(gone.composed().unwrap()));
    assert_eq!(sent(&refused(3), None), None);
    assert_eq!(draft(&refused(2), None), Some(("update", 2140, 2, 4)));
    // Nothing was composed that a row the seller had could be sent.
    let mut had = now(&[row("managed")], 2);
    had.set().categories = Some(Vec::new());
    assert_eq!(sent(&had, shown(3, None)), None);
    // Why it is not for sale here at all still reaches the link.
    let mut paused = now(&published, 2);
    paused.connection.active = false;
    assert_eq!(sent(&paused, None), Some(paused.composed().unwrap()));
    paused.settings = None;
    let missing = Composed::Blocked(vec!["publication-settings-missing"]);
    assert_eq!(sent(&paused, None), Some(missing));
}
