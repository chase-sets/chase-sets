//! A card eBay does not have yet, as `new-listing.test.ts` has it.
use super::{Asked, IDS_TS, Reply, asking, nothing_found, replies};
use crate::{
    condition::Condition,
    draft::{self, Found, offers, publish, save},
    judge::{Facts, New, Problem as Fault, Scope, Slab, Stopped, judge},
    matching::{Assignment, Link},
};
use chase_sets_channels_desired_state_runner::compose::{Connection, Listing, Quantity, Settings};
use chase_sets_channels_ebay_setup_check_runner::problems::{LOCATION, Problem, Reason};
use chase_sets_channels_ebay_setup_runner::{Chosen, Pair, Selection};
use chase_sets_channels_outbound_operations_runner::offer::Refusal;
use serde_json::{Value, json};

const RAW: [(&str, &str); 2] = [
    ("dim_seed_form", "chc_seed_form_raw"),
    ("dim_seed_condition", "chc_seed_condition_excellent"),
];
const SLAB: [(&str, &str); 3] = [
    ("dim_seed_form", "chc_seed_form_graded"),
    ("dim_seed_grading_company", "chc_seed_grading_company_psa"),
    ("dim_seed_grade", "chc_seed_grade_mint_9"),
];
const NEW_TS: &str = include_str!("../../../../../ebay-publication/domain/new-listing.ts");
const NO_GAME: &str = "ctg_seed_collectible_cards";
const PHOTO: &str = "https://photos.example/1.webp";

fn scope() -> Scope {
    let chosen = |id: &str| Chosen {
        id: id.into(),
        fingerprint: String::new(),
    };
    let policy = |kind: &str| (kind.to_owned(), chosen(&format!("{kind}-1")));
    Scope {
        connection: Connection {
            id: "conn".into(),
            account: "acc".into(),
            provider: "ebay".into(),
            connected: true,
        },
        settings: Settings::default(),
        setup: Selection {
            connection: "conn".into(),
            generation: 1,
            policies: ["fulfillment", "payment", "return"].map(policy).into(),
            locations: vec![Pair {
                storage: "storage-1".into(),
                location: chosen("warehouse-1"),
            }],
        },
        problems: Vec::new(),
        scan: nothing_found(),
        listed: Vec::new(),
    }
}

fn choose(listing: &mut Listing, options: &[(&str, &str)]) {
    let named = |(id, option): &(&str, &str)| json!({ "dimensionId": id, "optionId": option });
    listing.options = options.iter().map(named).collect();
    let mut pairs: Vec<_> = options
        .iter()
        .map(|(id, it)| format!("{id}:{it}"))
        .collect();
    pairs.sort_unstable();
    listing.option_key = pairs.join("|");
}

fn facts(change: impl FnOnce(&mut Facts)) -> Facts {
    let mut listing = Listing {
        revision: 7,
        status: "active".into(),
        pause: None,
        available: true,
        catalog_item: "cat-1".into(),
        options: Value::Null,
        option_key: String::new(),
        categories: vec!["ctg_seed_singles".into()],
        texts: ["Dragonite 4/62", "Fossil Holofoil Rare", "Excellent"].map(|t| Some(t.into())),
        graded: None,
        price: Some(("20.00".into(), "USD".into())),
        quantity: Quantity::Units(3),
    };
    choose(&mut listing, &RAW);
    let mut facts = Facts {
        listing_id: "listing-synthetic".into(),
        listing,
        item_id: "itm_01-A".into(),
        storage: Some("storage-1".into()),
        products: vec!["567".into()],
        games: Vec::new(),
    };
    change(&mut facts);
    facts
}

fn ready(change: impl FnOnce(&mut Facts)) -> New {
    judge(&scope(), &facts(change)).unwrap()
}

fn card() -> New {
    ready(|_| {})
}

fn slab(it: &mut Facts, certificate: &Value) {
    choose(&mut it.listing, &SLAB);
    it.listing.graded = Some(json!({
        "gradingCompany": "PSA",
        "grade": "9",
        "certificationNumber": certificate,
        "population": null,
        "conditionDescriptors": [],
    }));
}

fn graded(certificate: &Value) -> New {
    ready(|it| slab(it, certificate))
}

fn pairs(pairs: &[(&str, &str)]) -> Vec<(String, String)> {
    let owned = |(a, b): &(&str, &str)| ((*a).to_owned(), (*b).to_owned());
    pairs.iter().map(owned).collect()
}

#[test]
fn a_card_is_described_from_what_chase_sets_knows() {
    let known = New {
        sku: "itm01A".into(),
        title: "Dragonite 4/62 Fossil Holofoil Rare".into(),
        description: "<p>Dragonite 4/62</p><p>Fossil Holofoil Rare</p><p>Excellent</p>".into(),
        game: Some("Pok\u{e9}mon TCG".into()),
        card: "Dragonite".into(),
        number: Some("4/62".into()),
        condition: Condition {
            condition: "USED_VERY_GOOD".into(),
            descriptors: pairs(&[("40001", "400015")]),
        },
        certificate: None,
        quantity: 3,
        price: 2_000,
        location: "warehouse-1".into(),
        policies: ["fulfillment-1", "payment-1", "return-1"].map(str::to_owned),
    };
    assert_eq!(card(), known);
}

#[test]
fn a_slab_names_its_grade_and_a_certificate_that_identifies_it() {
    let slab = graded(&json!(" 1234 5678 "));
    assert_eq!(slab.title, "PSA 9 Dragonite 4/62 Fossil Holofoil Rare");
    assert_eq!(slab.condition.condition, "LIKE_NEW");
    assert_eq!(
        slab.condition.descriptors,
        pairs(&[("27501", "275010"), ("27502", "275022")])
    );
    assert_eq!(slab.certificate.as_deref(), Some("12345678"));
    for unknown in [Value::Null, json!("N/A"), json!("1".repeat(31))] {
        assert_eq!(graded(&unknown).certificate, None, "{unknown}");
    }
    let longest = graded(&json!("1".repeat(30)));
    assert_eq!(longest.certificate, Some("1".repeat(30)));
}

#[test]
fn the_sellers_own_price_rule_is_followed() {
    let mut scope = scope();
    scope.settings.percent = Some(10);
    let listing = judge(&scope, &facts(|_| {})).unwrap();
    assert_eq!(listing.price, 2_200);
}

#[test]
fn a_long_title_keeps_whole_words_and_names_are_shown_as_text() {
    let named = |name: String, subtitle: &str| {
        let subtitle = Some(subtitle.to_owned());
        ready(|it| {
            it.listing.texts[0] = Some(name);
            it.listing.texts[1] = subtitle;
        })
    };
    let sea = "Okina of the Hidden Sea ".repeat(3);
    let long = named(format!("{sea}12"), "Fire & <Ice>");
    assert_eq!(long.title, format!("{sea}12 Fire"));
    assert_eq!(
        long.card,
        "Okina of the Hidden Sea Okina of the Hidden Sea Okina of the"
    );
    assert_eq!(long.number.as_deref(), Some("12"));
    let shown = "<p>Fire &#38; &#60;Ice&#62;</p>";
    assert!(long.description.contains(shown), "{}", long.description);

    let plain = named("Dragonite".into(), "");
    assert_eq!((plain.card.as_str(), plain.number), ("Dragonite", None));
    assert_eq!(plain.title, "Dragonite");
    assert_eq!(plain.description, "<p>Dragonite</p><p>Excellent</p>");

    // One word alone is cut where it has to be, counted as JavaScript counts.
    let word = named("\u{1f409}".repeat(41), "");
    assert_eq!(word.title, "\u{1f409}".repeat(40));
    let odd = named(format!("a{}", "\u{1f409}".repeat(41)), "");
    assert_eq!(odd.title, format!("a{}\u{fffd}", "\u{1f409}".repeat(39)));
}

#[test]
fn a_card_is_listed_under_the_game_catalog_files_it_under() {
    let games = [
        (
            "ctg_seed_singles",
            "ctg_seed_pokemon_tcg",
            "Pok\u{e9}mon TCG",
        ),
        (
            "ctg_seed_magic_card_prints",
            "ctg_seed_magic_the_gathering",
            "Magic: The Gathering",
        ),
        (
            "ctg_seed_yugioh_card_prints",
            "ctg_seed_yugioh",
            "Yu-Gi-Oh! TCG",
        ),
        (
            "ctg_seed_one_piece_card_prints",
            "ctg_seed_one_piece_card_game",
            "One Piece CCG",
        ),
        (
            "ctg_seed_lorcana_card_prints",
            "ctg_seed_lorcana",
            "Disney Lorcana",
        ),
    ];
    for (prints, whole, game) in games {
        for category in [prints, whole] {
            assert!(IDS_TS.contains(&format!("\"{category}\"")), "{category}");
            let listed = ready(|it| {
                it.listing.categories = vec!["another".into(), category.into()];
            });
            assert_eq!(listed.game.as_deref(), Some(game));
            // A category Catalog has no name for keeps this one.
            let listed = ready(|it| {
                it.listing.categories = vec![category.into()];
                it.games = vec![(category.into(), None)];
            });
            assert_eq!(listed.game.as_deref(), Some(game));
        }
    }
}

#[test]
fn catalogs_own_name_for_a_game_comes_first() {
    let filed = |it: &mut Facts, categories: &[(&str, Option<&str>)]| {
        let named = |(id, name): &(&str, Option<&str>)| ((*id).into(), name.map(Into::into));
        it.games = categories.iter().map(named).collect();
        it.listing.categories = it.games.iter().map(|(id, _)| id.clone()).collect();
    };
    let named =
        |categories: &[(&str, Option<&str>)]| ready(|it| filed(it, categories)).game.unwrap();
    let pokemon = "ctg_seed_pokemon_tcg";
    let blood = Some(" Flesh and Blood ");
    assert_eq!(named(&[("one", blood)]), "Flesh and Blood");
    assert_eq!(named(&[(pokemon, Some("Cards"))]), "Cards");
    assert_eq!(named(&[(pokemon, Some(""))]), "Pok\u{e9}mon TCG");
    // Two categories may name the same game, and one may name none.
    let same = [
        ("one", blood),
        ("two", Some("Flesh and Blood")),
        ("x", None),
    ];
    assert_eq!(named(&same), "Flesh and Blood");
    let both = [(pokemon, None), ("one", Some("Pok\u{e9}mon TCG"))];
    assert_eq!(named(&both), "Pok\u{e9}mon TCG");

    let singles = "ctg_seed_singles";
    let magic = "ctg_seed_magic_card_prints";
    for several in [
        &[("one", blood), ("two", Some("Digimon Card Game"))][..],
        &[("one", blood), (pokemon, None)],
        &[(singles, None), (magic, None)],
        &[("one", blood), ("two", Some(" "))],
        &[("one", Some(" "))],
        &[("one", None)],
    ] {
        refused("not one game", Fault::Game, &scope(), |it| {
            filed(it, several)
        });
    }
}

/// A sticker of no game, as Catalog files one.
fn sticker(it: &mut Facts) {
    it.listing.categories = vec![NO_GAME.into()];
    it.listing.texts[0] = Some("Pikachu 25".into());
    it.listing.texts[1] = Some("1998 Merlin Pok\u{e9}mon Stickers, Sticker".into());
}

#[test]
fn a_card_of_no_game_goes_to_ebays_category_for_such_cards() {
    assert!(IDS_TS.contains(&format!("\"{NO_GAME}\"")));
    let raw = ready(sticker);
    let stated = Condition {
        condition: "USED_VERY_GOOD".into(),
        descriptors: pairs(&[("40001", "400011")]),
    };
    assert_eq!((raw.game.as_deref(), &raw.condition), (None, &stated));
    let item = draft::item_body(&raw, &json!([PHOTO]));
    assert!(
        item.contains(r#""aspects":{"Card Name":["Pikachu 25"]},"#),
        "{item}"
    );
    let terms = draft::terms(&raw);
    assert!(terms.contains(r#""categoryId":"183050""#), "{terms}");

    let slab = ready(|it| {
        slab(it, &json!("12345678"));
        sticker(it);
        // The category may be known without a game.
        it.games = vec![(NO_GAME.into(), None)];
    });
    assert_eq!(
        slab.title,
        "PSA 9 Pikachu 25 1998 Merlin Pok\u{e9}mon Stickers, Sticker"
    );
    assert_eq!(
        slab.condition.descriptors,
        pairs(&[("27501", "275010"), ("27502", "275022")])
    );
    assert_eq!(slab.certificate.as_deref(), Some("12345678"));

    // Its number is optional, so nothing is taken from its name for one.
    for name in ["Apollo 11", "Queen of Hearts Q"] {
        let named = ready(|it| {
            sticker(it);
            it.listing.texts[0] = Some(name.into());
        });
        assert_eq!((named.card.as_str(), named.number), (name, None));
    }
}

#[test]
fn a_card_of_no_game_is_filed_nowhere_else_and_has_a_grader_of_that_category() {
    let trainers = "ctg_seed_trainer_cards";
    assert!(IDS_TS.contains(&format!("\"{trainers}\"")));
    for (categories, games) in [
        (&[NO_GAME, "ctg_seed_singles"][..], &[][..]),
        // A game's category that does not name its game.
        (&[NO_GAME, trainers], &[]),
        (&[trainers, NO_GAME], &[(trainers, None)]),
        (&[NO_GAME], &[(NO_GAME, Some("Pok\u{e9}mon TCG"))]),
    ] {
        refused("filed elsewhere", Fault::Game, &scope(), |it| {
            sticker(it);
            it.listing.categories = categories.iter().map(|id| (*id).into()).collect();
            let named = |(id, name): &(&str, Option<&str>)| ((*id).into(), name.map(Into::into));
            it.games = games.iter().map(named).collect();
        });
    }
    refused("a grader of games only", Fault::Game, &scope(), |it| {
        slab(it, &json!("12345678"));
        let ace = "chc_seed_grading_company_ace";
        choose(&mut it.listing, &[SLAB[0], (SLAB[1].0, ace), SLAB[2]]);
        sticker(it);
    });
    // What is not known to be a condition is told as that first.
    refused("no such condition", Fault::Condition, &scope(), |it| {
        choose(&mut it.listing, &[RAW[0], (RAW[1].0, "another-scale")]);
        sticker(it);
    });
}

fn refused(
    what: &str,
    why: impl Into<Option<Fault>>,
    scope: &Scope,
    change: impl FnOnce(&mut Facts),
) {
    let judged = judge(scope, &facts(change));
    let why = why.into().map_or(Stopped::Unavailable, Stopped::Problem);
    assert_eq!(judged, Err(why), "{what}");
}

#[test]
fn a_card_waits_only_for_what_is_wrong_with_its_own_setup() {
    let with = |problems: &[(&'static str, &str, Reason)]| Scope {
        problems: problems
            .iter()
            .map(|(item, key, reason)| Problem {
                item,
                key: (*key).into(),
                reason: *reason,
            })
            .collect(),
        ..scope()
    };
    let same = || facts(|_| {});
    for problem in [
        ("fulfillment", "fulfillment-1", Reason::Missing),
        ("payment", "payment-1", Reason::Unusable),
        (LOCATION, "warehouse-1", Reason::Missing),
        (LOCATION, "warehouse-1", Reason::Unusable),
    ] {
        let judged = judge(&with(&[problem]), &same());
        assert_eq!(judged, Err(Stopped::SETUP), "{problem:?}");
    }
    let elsewhere = (LOCATION, "warehouse-2", Reason::Missing);
    assert_eq!(judge(&with(&[elsewhere]), &same()), Ok(card()));
    let both = with(&[elsewhere, (LOCATION, "warehouse-1", Reason::Missing)]);
    assert_eq!(judge(&both, &same()), Err(Stopped::SETUP));

    // Another reason comes first: such a card does not wait for the setup.
    let broken = with(&[("return", "return-1", Reason::Missing)]);
    refused("no price", Fault::Price, &broken, |it| {
        it.listing.price = None
    });
    refused("no storage", Fault::Location, &broken, |it| {
        it.storage = None
    });
    refused("sold out", None, &broken, |it| {
        it.listing.quantity = Quantity::Units(0)
    });
}

#[test]
fn a_card_the_seller_has_to_look_at_is_left() {
    let within = |change: fn(&mut Scope)| {
        let mut scope = scope();
        change(&mut scope);
        scope
    };
    let same = |_: &mut Facts| {};
    let held = within(|it| it.scan.held_items = vec!["itm_01-A".into()]);
    refused("a held item", Fault::Matches, &held, same);
    let held = within(|it| it.scan.held_products = vec!["567".into()]);
    refused("a held product", Fault::Matches, &held, same);
    // Only one that Chase Sets manages here is nothing to look at.
    for (managed, connection, why) in [
        (false, "conn", Some(Fault::Matches)),
        (true, "another", Some(Fault::Matches)),
        (true, "conn", None),
    ] {
        let mut known = scope();
        known.scan.assigned = vec![Assignment {
            link: Link {
                connection_id: connection.into(),
                binding_id: "seller".into(),
                channel_listing_id: "cl".into(),
                listing_id: "listing-synthetic".into(),
                inventory_item_id: "itm_01-A".into(),
                external_listing_id: "123".into(),
                external_offer_id: "900".into(),
                variation: "a".repeat(64),
            },
            managed,
        }];
        refused("one it is already sold by", why, &known, same);
    }
    let left = within(|it| it.settings.excluded = vec!["listing-synthetic".into()]);
    refused("left out", Fault::Settings, &left, same);
    // A missing price counts for more than the seller's own rules, and being sold out for most.
    refused("left out", Fault::Price, &left, |it| {
        it.listing.price = None
    });
    refused("left out", None, &left, |it| {
        it.listing.quantity = Quantity::Units(0)
    });
    let left = within(|it| it.settings.categories = Some(vec!["another".into()]));
    refused("a category left out", Fault::Settings, &left, same);

    let all = &scope();
    refused("sealed", Fault::Sealed, all, |it| {
        choose(&mut it.listing, &[])
    });
    refused("no game", Fault::Game, all, |it| {
        it.listing.categories = vec!["another".into()];
    });
    refused("an unknown condition", Fault::Condition, all, |it| {
        let scale = ("dim_seed_condition", "another-scale");
        choose(&mut it.listing, &[RAW[0], scale]);
    });
    for (what, amount) in [
        ("no price", None),
        ("below eBay's least", Some(("0.98", "USD"))),
        ("another currency", Some(("20.00", "EUR"))),
    ] {
        refused(what, Fault::Price, all, |it| {
            it.listing.price = amount.map(|(a, c)| (a.into(), c.into()));
        });
    }
    let least = ready(|it| it.listing.price = Some(("0.99".into(), "USD".into())));
    assert_eq!(least.price, 99);
    refused("another storage", Fault::Location, all, |it| {
        it.storage = Some("storage-2".into())
    });
    refused("no storage", Fault::Location, all, |it| it.storage = None);
    refused("low stock", Fault::Settings, all, |it| {
        it.listing.quantity = Quantity::Withheld
    });
    refused("sold out", None, all, |it| {
        it.listing.quantity = Quantity::Units(0)
    });
    refused("paused", None, all, |it| {
        it.listing.status = "paused".into();
        it.listing.pause = Some("seller".into());
    });
    refused("no name", None, all, |it| it.listing.texts[0] = None);
    let unread = judge(all, &facts(|it| it.listing.option_key = "another".into()));
    assert_eq!(unread, Err(Stopped::Unread));
}

#[test]
fn a_seller_is_told_the_first_thing_that_stops_a_card() {
    type Change = fn(&mut Facts);
    // Each comes before those after it.
    let all: [(Fault, Change); 5] = [
        (Fault::Sealed, |it| choose(&mut it.listing, &[])),
        (Fault::Game, |it| it.listing.categories = vec!["x".into()]),
        (Fault::Condition, |it| {
            if it.listing.options != json!([]) {
                let scale = ("dim_seed_condition", "another-scale");
                choose(&mut it.listing, &[RAW[0], scale]);
            }
        }),
        (Fault::Price, |it| {
            it.listing.price = Some(("0.98".into(), "USD".into()));
        }),
        (Fault::Location, |it| it.storage = None),
    ];
    let mut broken = scope();
    broken.problems = vec![Problem {
        item: "return",
        key: "return-1".into(),
        reason: Reason::Missing,
    }];
    for (at, (first, _)) in all.iter().enumerate() {
        refused(first.as_str(), *first, &broken, |it| {
            all[at..].iter().for_each(|(_, change)| change(it));
        });
    }
    assert_eq!(judge(&broken, &facts(|_| {})), Err(Stopped::SETUP));

    let listed = "export const newListingProblems = [";
    let (_, rest) = NEW_TS.split_once(listed).unwrap();
    let (told, _) = rest.split_once(']').unwrap();
    let told: Vec<&str> = told.split('"').skip(1).step_by(2).collect();
    assert_eq!(told, Fault::ALL.map(Fault::as_str));
}

#[test]
fn a_slab_that_ebay_has_already_is_left_and_every_other_card_is_not() {
    let mut scope = scope();
    let seen = |certificate: &str| Slab {
        title: Some(format!("PSA 9 {certificate}")),
        certificate: certificate.into(),
    };
    // One without a number that identifies it is no other's.
    scope.listed = ["12345678", "N/A"].map(seen).into();
    let same = |it: &mut Facts| slab(it, &json!("# 1234 5678"));
    let on_ebay = Err(Stopped::OnEbay(seen("12345678")));
    assert_eq!(judge(&scope, &facts(same)), on_ebay);
    for other in [json!("87654321"), json!("N/A"), Value::Null] {
        let judged = judge(&scope, &facts(|it| slab(it, &other)));
        assert!(judged.is_ok(), "{other}");
    }
    assert_eq!(judge(&scope, &facts(|_| {})), Ok(card()));

    // It does not wait for a setup that is broken as well.
    scope.problems = vec![Problem {
        item: "return",
        key: "return-1".into(),
        reason: Reason::Missing,
    }];
    assert_eq!(judge(&scope, &facts(same)), on_ebay);
    let raw = judge(&scope, &facts(|_| {}));
    assert_eq!(raw, Err(Stopped::SETUP));
}

/// Where a request went, without what every address starts with.
fn path(asked: &Asked) -> String {
    asked.line.replace("/sell/inventory/v1/", "")
}

fn refusing(status: u16, body: &Value) -> impl FnMut(&Asked) -> Reply {
    move |_| Some((status, body.to_string()))
}

#[tokio::test]
async fn the_item_is_stored_before_its_offer_and_nothing_sells_until_it_is_published() {
    let listing = card();
    let photos = json!([PHOTO]);
    let answers = replies(vec![
        (204, Value::Null),
        (201, json!({ "offerId": "900" })),
        (200, json!({ "listingId": "123" })),
    ]);
    let (came, asked) = asking(answers, async |ebay| {
        let offer = save(ebay, "token", &listing, &photos, None).await;
        let offer = offer.unwrap_or_else(|_| panic!("refused"));
        let listed = publish(ebay, "token", &offer).await;
        (offer, listed.unwrap_or_else(|_| panic!("refused")))
    })
    .await;
    assert_eq!(came, ("900".into(), "123".into()));
    let paths: Vec<_> = asked.iter().map(path).collect();
    assert_eq!(
        paths,
        [
            "PUT inventory_item/itm01A",
            "POST offer",
            "POST offer/900/publish"
        ]
    );
    // The incumbent's member order, so both send the same text.
    let item = concat!(
        r#"{"availability":{"shipToLocationAvailability":{"quantity":3}},"#,
        r#""condition":"USED_VERY_GOOD","conditionDescriptors":[{"name":"40001","values":["400015"]}],"#,
        r#""product":{"title":"Dragonite 4/62 Fossil Holofoil Rare","#,
        r#""description":"<p>Dragonite 4/62</p><p>Fossil Holofoil Rare</p><p>Excellent</p>","#,
        r#""aspects":{"Game":["Pok"#,
        "\u{e9}",
        r#"mon TCG"],"Card Name":["Dragonite"],"Card Number":["4/62"]},"#,
        r#""imageUrls":["https://photos.example/1.webp"]}}"#,
    );
    assert_eq!(asked[0].body, item);
    let offer = concat!(
        r#"{"sku":"itm01A","marketplaceId":"EBAY_US","format":"FIXED_PRICE","#,
        r#""availableQuantity":3,"categoryId":"183454","merchantLocationKey":"warehouse-1","#,
        r#""listingDuration":"GTC","pricingSummary":{"price":{"currency":"USD","value":"20.00"}},"#,
        r#""listingPolicies":{"fulfillmentPolicyId":"fulfillment-1","paymentPolicyId":"payment-1","#,
        r#""returnPolicyId":"return-1"}}"#,
    );
    assert_eq!(asked[1].body, offer);
    assert_eq!(asked[2].body, "");
    let language = "content-language: en-us";
    assert!(
        asked[0].head.to_lowercase().contains(language),
        "{}",
        asked[0].head
    );
}

#[tokio::test]
async fn the_draft_an_earlier_try_left_is_changed_and_a_slab_states_its_certificate() {
    let slab = graded(&json!("12345678"));
    let photos = json!([PHOTO]);
    let answers = replies(vec![(204, Value::Null), (204, Value::Null)]);
    let (offer, asked) = asking(answers, async |ebay| {
        save(ebay, "token", &slab, &photos, Some("901")).await.ok()
    })
    .await;
    assert_eq!(offer.as_deref(), Some("901"));
    let paths: Vec<_> = asked.iter().map(path).collect();
    assert_eq!(paths, ["PUT inventory_item/itm01A", "PUT offer/901"]);
    assert_eq!(
        asked[0].json()["conditionDescriptors"],
        json!([
            { "name": "27501", "values": ["275010"] },
            { "name": "27502", "values": ["275022"] },
            { "name": "27503", "additionalInfo": "12345678" },
        ])
    );
    let terms = asked[1].json();
    assert_eq!(
        (terms.get("sku"), &terms["categoryId"]),
        (None, &json!("183454"))
    );
}

#[tokio::test]
async fn ebays_own_words_are_passed_on_when_it_refuses() {
    let error = json!({ "errorId": 25002, "message": "Short", "longMessage": "Add a set name." });
    let body = json!({ "errors": [error] });
    let photos = json!([PHOTO]);
    let (came, asked) = asking(refusing(400, &body), async |ebay| {
        save(ebay, "token", &card(), &photos, None).await
    })
    .await;
    let Err(refused) = came else {
        panic!("not refused");
    };
    assert!(refused.refusal == Refusal::Validation && !refused.passing());
    assert_eq!(refused.said.as_deref(), Some("Add a set name."));
    assert_eq!(asked.len(), 1);

    let body = json!({});
    let (came, asked) = asking(refusing(500, &body), async |ebay| {
        publish(ebay, "token", "900").await
    })
    .await;
    // What was published is unknown then, and nobody asks twice here.
    assert!(came.is_err_and(|refused| refused.passing()));
    assert_eq!(asked.len(), 1);
}

#[tokio::test]
async fn a_partial_answer_is_never_taken_for_no_offers() {
    let read = async |status: u16, body: Value| {
        let (came, asked) = asking(refusing(status, &body), async |ebay| {
            offers(ebay, "token", "itm01A").await
        })
        .await;
        assert_eq!(
            asked.iter().map(path).collect::<Vec<_>>(),
            ["GET offer?sku=itm01A"]
        );
        came
    };
    let offer = json!({
        "offerId": "900",
        "sku": "itm01A",
        "marketplaceId": "EBAY_US",
        "format": "FIXED_PRICE",
    });
    let live = json!({ "status": "PUBLISHED", "listing": { "listingId": "123" } });
    let live = super::with(offer.clone(), &live);
    let found = |listing: Option<&str>, managed_kind| Found {
        offer: "900".into(),
        listing: listing.map(str::to_owned),
        published: listing.is_some(),
        managed_kind,
    };
    let one = read(200, json!({ "total": 1, "offers": [live] })).await;
    assert!(one.is_ok_and(|offers| offers == [found(Some("123"), true)]));
    let auction = super::with(offer.clone(), &json!({ "format": "AUCTION" }));
    assert_eq!(
        draft::found(&json!({ "offers": [auction] }), "itm01A"),
        Some(vec![found(None, false)])
    );
    let none = json!({ "errors": [{ "errorId": 25713, "message": "Not available" }] });
    assert!(read(404, none).await.is_ok_and(|offers| offers.is_empty()));
    let other = super::with(offer.clone(), &json!({ "sku": "other" }));
    for partial in [
        json!({}),
        json!({ "total": 2, "offers": [offer] }),
        json!({ "total": 1, "offers": [other] }),
    ] {
        let came = read(200, partial).await;
        assert!(came.is_err_and(|refused| refused.refusal == Refusal::Unavailable));
    }
}
