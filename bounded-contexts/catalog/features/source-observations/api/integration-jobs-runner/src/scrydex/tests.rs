use super::*;

const CARDS: &str = "scrydex:one-piece:single-card:source-observation-import";
const INK: &str = "scrydex:lorcana:single-card:source-observation-import";
const SETS: &str = "scrydex:one-piece:set:reference-data";
const BOXES: &str = "scrydex:one-piece:sealed-product:source-observation-import";

fn plan(unit: &str, values: &[(&'static str, &str)]) -> Result<Plan, String> {
    let values = values.iter().map(|(name, of)| (*name, (*of).to_owned()));
    Plan::read(unit, &values.collect())
}

fn set(unit: &str, id: &str) -> Plan {
    plan(unit, &[("expansionId", id), ("languageCode", "en")]).unwrap()
}

#[test]
fn a_target_says_what_is_asked_for() {
    let one = plan(CARDS, &[("cardId", " OP01-001 ")]).unwrap();
    assert_eq!(one.wanted, Wanted::Card);
    assert!(!one.has_pages());
    assert_eq!(
        one.url(),
        "https://api.scrydex.com/onepiece/v1/cards/OP01-001"
    );
    let one = plan(BOXES, &[("sealedProductId", "a/b")]).unwrap();
    assert_eq!(one.wanted, Wanted::SealedProduct);
    assert_eq!(
        one.url(),
        "https://api.scrydex.com/onepiece/v1/sealed/a%2Fb"
    );
    assert_eq!(
        set(SETS, "OP01").url(),
        "https://api.scrydex.com/onepiece/v1/expansions/OP01"
    );
    for (unit, values, words) in [
        (
            CARDS,
            &[][..],
            "Scrydex One Piece card import planning requires expansionId or cardId.",
        ),
        (
            CARDS,
            &[("cardId", " ")],
            "Scrydex One Piece card import planning requires cardId.",
        ),
        (
            SETS,
            &[("cardId", "1")],
            "Scrydex One Piece set reference import planning requires expansionId.",
        ),
        (
            "scrydex:lorcana:sealed-product:source-observation-import",
            &[],
            "Scrydex Lorcana sealed-product import planning requires expansionId or sealedProductId.",
        ),
        (
            "a:b",
            &[],
            "Scrydex adapter does not support Catalog integration unit 'a:b'.",
        ),
    ] {
        assert_eq!(plan(unit, values), Err(words.into()));
    }
}

#[test]
fn a_set_is_asked_for_page_by_page() {
    let first = |plan: &Plan| {
        let pages = plan.pages();
        pages.next().map(|url| url.replace(HOST, ""))
    };
    let select = "&select=id%2Cname%2Cnumber%2C";
    let asked = first(&set(CARDS, "OP01")).unwrap();
    let start = "onepiece/v1/cards?page=1&page_size=250&q=printings%3AOP01";
    assert!(asked.starts_with(&format!("{start}{select}")), "{asked}");
    let asked = first(&set(INK, "a \"b\" c")).unwrap();
    let start =
        "lorcana/v1/cards?page=1&page_size=250&q=expansion.id%3A%22a+%5C%22b%5C%22+c%22&select=id";
    assert!(asked.starts_with(start), "{asked}");
    let asked = first(&set(BOXES, "OP 01")).unwrap();
    let start = "onepiece/v1/expansions/OP%2001/sealed?page=1&page_size=100&select=id%2Cname";
    assert!(asked.starts_with(start), "{asked}");
}

fn many(count: usize) -> Vec<Value> {
    vec![json!({}); count]
}

#[test]
fn the_next_page_is_the_one_an_answer_says() {
    let page = |body: &Value| {
        let mut pages = set(BOXES, "OP01").pages();
        let found = pages.take(body, &Bound::new(None)).map(<[Value]>::len);
        let next = pages.next().map(|url| {
            let place = url.split("&page_size").next().unwrap();
            place.replace("https://api.scrydex.com/onepiece/v1/", "")
        });
        found.map(|found| (found, next, pages.total()))
    };
    let second = Some("expansions/OP01/sealed?page=2".to_owned());
    let counted =
        json!({ "data": many(2), "page": 1, "page_size": 2, "totalCount": 3, "count": 2 });
    assert_eq!(page(&counted), Ok((2, second.clone(), Some((3, 2)))));
    let whole = json!({ "data": many(2), "page": 1, "pageSize": 2, "total_count": 2 });
    assert_eq!(page(&whole), Ok((2, None, Some((2, 2)))));
    for (member, value) in [
        ("page", json!(2)),
        ("count", json!(1)),
        ("page_size", json!(0)),
        ("totalCount", json!("3")),
        ("totalCount", json!(1)),
        ("totalCount", Value::Null),
        ("data", json!({})),
    ] {
        let mut wrong = counted.clone();
        wrong[member] = value;
        assert_eq!(page(&wrong), Err(UNPAGED.into()), "{member}");
    }
    for (body, found, next) in [
        (json!([1, 2]), 2, None),
        (
            json!({ "items": [1], "total_pages": "2" }),
            1,
            second.clone(),
        ),
        (
            json!({ "results": [1], "meta": { "total_pages": 1 } }),
            1,
            None,
        ),
        (
            json!({ "pagination": { "total_pages": 3 } }),
            0,
            second.clone(),
        ),
        (
            json!({ "data": many(100), "hasMore": true }),
            100,
            second.clone(),
        ),
        (json!({ "data": many(99), "has_more": true }), 99, None),
        (
            json!({ "data": many(100), "meta": { "has_more": false } }),
            100,
            None,
        ),
        (
            json!({ "next_page": "cards?page=7" }),
            0,
            Some("cards?page=7".into()),
        ),
        (
            json!({ "nextPage": "https://api.scrydex.com/onepiece/v1/cards?page=8" }),
            0,
            Some("cards?page=8".into()),
        ),
    ] {
        assert_eq!(page(&body), Ok((found, next, None)), "{body}");
    }
    for elsewhere in [
        "https://elsewhere.test/x",
        "http://api.scrydex.com/onepiece/v1/cards?page=2",
        "https://api.scrydex.com:444/x",
        "//elsewhere.test/x",
        "https://me@api.scrydex.com/x",
        "mailto:me",
    ] {
        let body = json!({ "data": many(1), "next_page": elsewhere });
        assert_eq!(page(&body), Err(ELSEWHERE.into()), "{elsewhere}");
    }

    let bound = Bound::new(None);
    let mut pages = set(BOXES, "OP01").pages();
    pages.take(&counted, &bound).unwrap();
    let changed = json!({ "data": many(2), "page": 2, "page_size": 2, "totalCount": 4 });
    assert_eq!(pages.clone().take(&changed, &bound), Err(UNPAGED.into()));
    assert_eq!(
        pages.take(&json!({ "data": [] }), &bound),
        Err(UNPAGED.into())
    );
}

#[test]
fn an_import_asks_little_more_than_it_was_planned_with() {
    for (planned, most) in [(Some(1), 6), (Some(3), 8), (None, 20), (Some(0), 20)] {
        let mut bound = Bound::new(planned);
        let mut pages = set(BOXES, "OP01").pages();
        let mut asked = 0;
        // No answer says how much there is.
        let words = loop {
            if let Err(words) = bound.take(pages.next().unwrap()) {
                break words;
            }
            asked += 1;
            let next = format!("sealed?page={}", asked + 1);
            let body = json!({ "data": many(1), "next_page": next });
            pages.take(&body, &bound).unwrap();
        };
        assert_eq!(asked, most, "{planned:?}");
        let said = format!("It was asked {most} times and is not asked again.");
        assert!(words.ends_with(&said), "{words}");
    }
}

#[test]
fn a_page_that_was_asked_for_is_no_next_page() {
    let first = set(BOXES, "OP01").pages().next().unwrap().to_owned();
    let (place, query) = first.split_once('?').unwrap();
    let mut words: Vec<_> = query.split('&').collect();
    words.reverse();
    let other_way = format!("{place}?{}#top", words.join("&"));
    for back in ["sealed?page=2", "sealed?page=3", &first, &other_way] {
        let mut bound = Bound::new(Some(9));
        let mut pages = set(BOXES, "OP01").pages();
        for next in ["sealed?page=2", "sealed?page=3"] {
            bound.take(pages.next().unwrap()).unwrap();
            let body = json!({ "data": many(1), "next_page": next });
            pages.take(&body, &bound).unwrap();
        }
        bound.take(pages.next().unwrap()).unwrap();
        let body = json!({ "data": many(1), "next_page": back });
        assert_eq!(pages.take(&body, &bound), Err(AGAIN.into()), "{back}");
    }
}

#[test]
fn a_set_is_found_by_any_of_its_names() {
    let plan = set(SETS, "Romance Dawn");
    let items = [
        json!({ "id": "OP02", "name": "Paramount War" }),
        json!({ "id": "OP01", "name": "romance-dawn!", "total": 121, "code": null }),
    ];
    let found = plan.named(&items).unwrap();
    assert_eq!(
        found,
        json!({ "id": "OP01", "name": "romance-dawn!", "total": 121 })
    );
    let body = json!({ "data": [5, { "id": "OP01", "name": " Romance Dawn " }] });
    let sent = plan.set(&body).unwrap();
    let record = plan.reference(sent, "u");
    assert_eq!(
        record,
        json!({
            "kind": "one-piece-set-reference",
            "expansion": { "id": "OP01", "name": "Romance Dawn" },
            "sourceUrl": "u",
        })
    );
    assert_eq!(plan.set(&json!({ "data": { "id": "OP01" } })), None);
}

#[test]
fn each_printing_of_its_own_set_is_a_card() {
    let sent = json!({
        "id": "OP01-001", "name": "Zoro", "number": 1, "type": "Leader", "ink_type": "Ruby",
        "tcgplayer_id": null, "tcgplayerId": 7,
        "images": [{ "small": "http://x/s", "large": "https://x/l" }, "https://x/l", 5],
        "expansion": { "id": "OP01", "code": "op-01", "total": "121" },
        "printings": ["OP01", "", null],
        "variants": [
            { "name": "mangaAltArt", "printings": ["OP-01"], "images": ["https://x/m"] },
            { "name": "foil", "printings": ["OP01", "OP02"] },
            { "name": "reprint", "printings": ["OP02", "OP01"] },
            { "name": "mangaAltArt", "printings": ["op01"], "images": [] },
            {},
        ],
    });
    let cards = set(CARDS, "OP01").cards(&sent, "u").unwrap();
    let said: Vec<_> = cards
        .iter()
        .map(|card| {
            (
                &card["cardVariantKey"],
                &card["cardVariantLabel"],
                &card["card"]["imageUrls"],
            )
        })
        .collect();
    assert_eq!(
        json!(said),
        json!([
            [null, "Foil", ["https://x/l"]],
            ["mangaAltArt", "Manga Alternate Art", null]
        ])
    );
    let card = &cards[0]["card"];
    assert_eq!(card["number"], "1");
    assert_eq!(card["tcgplayer_id"], 7);
    assert_eq!(
        card["expansion"],
        json!({ "id": "OP01", "code": "op-01", "total": "121" })
    );
    assert_eq!(card["printings"], json!(["OP01"]));
    assert_eq!(card["variants"].as_array().unwrap().len(), 4);
    assert_eq!(card.get("ink_type"), None);

    let bare = json!({ "name": "Zoro" });
    let words = "Scrydex One Piece card payload is missing id.";
    assert_eq!(set(CARDS, "OP01").cards(&bare, "u"), Err(words.into()));
    let one = plan(CARDS, &[("cardId", "OP01-001")]).unwrap();
    let card = json!({ "name": "Zoro", "expansion": {}, "id": "OP01-001" });
    let record = json!({ "kind": "one-piece-card", "card": card, "sourceUrl": "u" });
    assert_eq!(one.cards(&bare, "u"), Ok(vec![record]));
}

#[test]
fn a_lorcana_card_in_english_says_so() {
    let language = |card: Value| {
        let cards = set(INK, "TFC").cards(&card, "u").unwrap();
        cards[0]["card"]["language_code"].clone()
    };
    let english = json!({ "id": 1, "language": "English" });
    assert_eq!(language(english.clone()), "en");
    let mut of_set = english.clone();
    of_set["expansion"] = json!({ "language_code": "EN" });
    assert_eq!(language(of_set), "EN");
    let mut own = english;
    own["language_code"] = "de".into();
    assert_eq!(language(own), "de");
    assert_eq!(
        language(json!({ "id": 1, "language": "German" })),
        Value::Null
    );
}

#[test]
fn a_sealed_product_is_found_inside_its_answer() {
    let plan = set(BOXES, "OP01");
    let sent = json!({ "data": [{ "sealed_product": {
        "product_id": 9, "productType": "Booster Box", "images": ["https://x/b"],
        "expansion": { "code": "OP01" }, "languageCode": "en",
    } }] });
    let record = plan.product(&sent, "u").unwrap();
    assert_eq!(
        record,
        json!({
            "kind": "one-piece-sealed-product",
            "sealedProduct": {
                "id": "9",
                "name": "OP01 Booster Box",
                "type": "Booster Box",
                "imageUrls": ["https://x/b"],
                "language_code": "en",
                "expansion": { "code": "OP01" },
            },
            "sealedProductForm": "booster-box",
            "sourceUrl": "u",
        })
    );
    let words = "Scrydex One Piece sealed-product payload is missing id.";
    assert_eq!(
        plan.product(&json!({ "name": "Box" }), "u"),
        Err(words.into())
    );
}

#[test]
fn a_name_says_the_form() {
    for (name, form) in [
        ("Romance Dawn Booster Box", "booster-box"),
        ("Romance Dawn Booster Box Case", "sealed-product"),
        ("The First Chapter Booster Display", "booster-box"),
        ("Collector Booster Display", "collector-booster-box"),
        ("Booster Pack", "booster-pack"),
        ("Booster Pack (3 Packs)", "sealed-product"),
        ("Sleeved Booster Pack x3", "sealed-product"),
        ("Double Pack Set", "sealed-product"),
        ("Starter Deck 1", "starter-deck"),
        ("Starter Deck \u{2013} Set of 2", "sealed-product"),
        ("Foundations Commander Deck", "sealed-product"),
        ("Final Fantasy Commander Deck", "commander-deck"),
        ("2023 Starter Kit", "sealed-product"),
        ("2023\nStarter Kit", "starter-kit"),
        ("Illumineer\u{2019}s Trove", "trove"),
        ("Gift Set", "gift-set"),
        ("Booster Bundle", "sealed-product"),
        ("Mini Booster Box", "sealed-product"),
        ("\u{e9}booster box", "booster-box"),
        ("", "sealed-product"),
    ] {
        assert_eq!(sealed::form(name), form, "{name}");
    }
}

#[test]
fn a_set_is_estimated_by_its_count_and_one_record_by_itself() {
    let usage = Usage {
        check: "checked",
        credits: Some("Some are left."),
        degraded: None,
    };
    let cards = set(CARDS, "OP01").estimate(None, &usage);
    assert_eq!((cards.strategy, cards.requests), (BULK, None));
    assert_eq!((cards.page_size, cards.fields.len()), (Some(250), 13));
    assert!(cards.reason.unwrap().contains("q=printings:<set>"));
    assert_eq!((cards.check.as_str(), cards.fallback), ("checked", None));
    assert_eq!(cards.credits.as_deref(), Some("Some are left."));
    for (counted, requests) in [((0, 250), 1), ((250, 250), 1), ((251, 250), 2), ((7, 3), 3)] {
        let cards = set(INK, "1").estimate(Some(counted), &usage);
        assert_eq!((cards.requests, cards.reason), (Some(requests), None));
        assert_eq!(cards.page_size, Some(counted.1));
    }
    let boxes = set(BOXES, "OP01").estimate(None, &usage);
    assert_eq!((boxes.page_size, boxes.fields.len()), (Some(100), 7));
    let one = set(SETS, "OP01").estimate(None, &usage);
    assert_eq!((one.strategy, one.requests), ("single-record", Some(1)));
    assert_eq!((one.page_size, one.fields.len()), (None, 0));
    assert!(one.fallback.unwrap().starts_with("Selected set-reference"));
}

#[test]
fn what_was_read_of_a_set_is_kept_as_its_list() {
    let cards = [
        json!({ "id": "OP01-001", "name": "Zoro", "number": "001", "printed_number": "OP01-001",
            "rarity": "Leader", "rarity_code": "L", "type": "Leader", "language_code": "EN",
            "expansion": { "id": "OP02" } }),
        json!({ "id": "OP01-002", "number": "002" }),
    ];
    let options = set(CARDS, "OP01").options(&cards).unwrap();
    assert_eq!(
        options[0],
        json!({ "cardId": "OP01-001", "name": "Zoro #OP01-001", "expansionId": "OP01",
            "number": "001", "printedNumber": "OP01-001", "rarity": "Leader", "rarityCode": "L",
            "type": "Leader", "inkColor": null, "tcgplayerProductId": null, "language": null,
            "languageCode": "EN" })
    );
    assert_eq!(options[1]["name"], "002");
    let words = "Scrydex One Piece card option is missing id.";
    let nameless = [json!({ "name": "Zoro" })];
    assert_eq!(set(INK, "1").options(&nameless), Err(words.into()));

    let boxes = [json!({ "id": "b1", "type": "Booster Box" })];
    let options = set(BOXES, "OP01").options(&boxes).unwrap();
    assert_eq!(
        options[0],
        json!({ "sealedProductId": "b1", "name": "b1", "expansionId": "OP01",
            "type": "Booster Box", "language": null, "languageCode": null })
    );
    let words = "Scrydex One Piece sealed-product option is missing id.";
    assert_eq!(set(BOXES, "OP01").options(&nameless), Err(words.into()));
}
