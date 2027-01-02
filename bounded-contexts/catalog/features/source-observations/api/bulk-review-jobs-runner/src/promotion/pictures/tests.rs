use super::*;
use crate::promotion::{Entry, author::tests::author, item::tests::commands};

fn by(provider: &str, facts: Value) -> Author {
    let mut author = author(facts);
    author.revision.provider = provider.into();
    author
}

fn address_of(author: &Author) -> Option<String> {
    let order = choose(&[author], "cat_1", &Item::default()).unwrap()?;
    match order {
        Order::Fetch { address, .. } => Some(address),
        Order::Recut { .. } => None,
    }
}

fn size(folder: &str, hash: &str, version: &str) -> Value {
    let key = format!("{folder}/thumbnail-96w-1x-{hash}-{version}-0123456789ab.webp");
    json!({ "role": "thumbnail", "density": 1, "storageKey": key, "publicUrl": "https://a.test/t" })
}

fn item(sets: Value) -> Item {
    let mut history = Vec::new();
    for command in &commands("cat_1")[..1] {
        let written = Item::read(&history).unwrap().decide(command).unwrap();
        let written = written.unwrap();
        history.push(written.stored());
    }
    history.push(Entry {
        kind: crate::promotion::item::ASSETS_SET.into(),
        payload: json!({ "productAssetSets": sets }),
        by: None,
        at: None,
    });
    Item::read(&history).unwrap()
}

#[test]
fn a_picture_comes_only_from_where_its_provider_keeps_them() {
    let magic = |url: &str| {
        let facts = json!({ "kind": "magic-card-print", "imageUrls": [url] });
        address_of(&by(" Scryfall ", facts))
    };
    let own = "https://cards.scryfall.io/large/a.jpg";
    assert_eq!(magic(&format!(" {own} ")).as_deref(), Some(own));
    let stamped = format!("{own}?1562");
    assert_eq!(magic(&stamped), Some(stamped));
    for other in [
        "http://cards.scryfall.io/a.jpg",
        "https://cards.scryfall.io:8443/a.jpg",
        "https://a@cards.scryfall.io/a.jpg",
        "https://cards.scryfall.io/a.jpg?size=1",
        "https://cards.scryfall.io/a.jpg#a",
        "https://scryfall.io/a.jpg",
        "a.jpg",
    ] {
        assert_eq!(magic(other), None, "{other}");
    }
    let facts = json!({ "kind": "magic-card-print", "imageUrls": [own] });
    assert_eq!(address_of(&by("scrydex", facts)), None);
    let stamped = "https://images.scrydex.com/a.png?1";
    let facts = json!({ "kind": "one-piece-card-print", "imageUrls": [stamped] });
    assert_eq!(address_of(&by("scrydex", facts)), None);
}

#[test]
fn a_host_that_only_others_lead_to_is_not_asked_first() {
    let kept = "https://img.yugipedia.com/a/a.png";
    for provider in ["ygojson", "ygoprodeck"] {
        assert!(is_known(provider, "https://ms.yugipedia.com/a/a.png"));
        assert!(!is_known(provider, kept));
        assert!(is_followed(provider, "https://ms.yugipedia.com/a/a.png"));
        assert!(is_followed(provider, kept));
        for other in [
            "http://img.yugipedia.com/a.png",
            "https://img.yugipedia.com:8443/a.png",
            "https://img.yugipedia.com/a.png?size=1",
            "https://yugipedia.com/a.png",
        ] {
            assert!(!is_followed(provider, other), "{other}");
        }
    }
    assert!(!is_followed("scryfall", kept));
}

#[test]
fn the_operator_reads_the_incumbent_words() {
    let incumbent = include_str!("../../../../promotion/catalog-merge-candidate-application.ts");
    for why in [
        Why::Absent,
        Why::NoPicture,
        Why::TooLarge,
        Why::Late,
        Why::Redirected,
        Why::Unreached,
        Why::Unmade,
    ] {
        assert!(incumbent.contains(&format!("\"{why}\"")), "{why}");
    }
    let answered = "its host answered with HTTP ${request.httpStatus} instead of a picture";
    assert!(incumbent.contains(answered));
    let status = answered.replace("${request.httpStatus}", "403");
    assert_eq!(Why::Answered(403).to_string(), status);
}

#[test]
fn a_lorcana_picture_is_one_of_its_own_provider() {
    let own = "https://cards.lorcast.io/2.avif?1700";
    let facts = json!({
        "kind": "lorcana-card-print",
        "imageUrls": ["https://a.test/1.jpg", format!(" {own} "), own],
    });
    let lorcast = by("Lorcast", facts.clone());
    assert_eq!(address_of(&lorcast).as_deref(), Some(own));
    assert_eq!(evidence_of(&lorcast), Some(json!({ "imageUrls": [own] })));
    // What another one says of it does not count when members are compared.
    for provider in ["scrydex", "scryfall", "tcgplayer", "other"] {
        assert_eq!(evidence_of(&by(provider, facts.clone())), None);
    }
}

#[test]
fn a_pokemon_picture_counts_only_at_its_known_host() {
    let card = |base: &str| {
        let facts = json!({ "kind": "pokemon-card", "imageBaseUrl": base, "imageUrls": [] });
        by("tcgdex", facts)
    };
    for own in [
        "https://assets.tcgdex.net/en/base/1",
        "https://images.pokemontcg.io/smp/SM170_hires.png",
        "https://images.scrydex.com/pokemon/base1-4u/large",
    ] {
        let told = Some(json!({ "imageBaseUrl": own }));
        assert_eq!(evidence_of(&card(own)), told);
    }
    for other in ["https://a.test/1", "http://assets.tcgdex.net/1", "x", ""] {
        assert_eq!(evidence_of(&card(other)), None, "{other}");
    }
}

#[test]
fn no_provider_keeps_its_pictures_at_tcgplayer() {
    assert!(HOSTS.iter().all(|(key, hosts)| {
        *key != "tcgplayer" && hosts.iter().all(|host| !host.contains("tcgplayer"))
    }));
    assert!(!is_known("tcgplayer", "https://images.scrydex.com/1.jpg"));
}

#[test]
fn a_record_that_names_only_other_pictures_is_told_from_one_that_names_none() {
    let own = "https://images.scrydex.com/1.png";
    let named = |urls: Value| names_only_unknown(" Scrydex", &json!({ "imageUrls": urls }));
    assert!(named(json!(["https://a.test/1"])));
    assert!(named(json!(["  ", "x"])));
    assert!(!named(json!(["https://a.test/1", format!(" {own}")])));
    assert!(!named(json!([" "])));
    assert!(!named(json!([])));
    assert!(!names_only_unknown("scrydex", &json!({})));
}

#[test]
fn members_with_different_pictures_are_refused() {
    let card = |url: &str| {
        let url = format!("https://images.scrydex.com/{url}");
        by(
            "scrydex",
            json!({ "kind": "one-piece-card-print", "imageUrls": [url] }),
        )
    };
    let (one, two) = (card("1.png"), card("2.png"));
    let same = choose(&[&one, &one], "cat_1", &Item::default()).unwrap();
    let Some(Order::Fetch {
        way,
        corner,
        is_owned,
        ..
    }) = same
    else {
        panic!("a picture is asked for")
    };
    assert_eq!(
        (way, corner, is_owned),
        (Way::Bounded, Some(3.1 / 63.0), true)
    );
    let told = choose(&[&one, &two], "cat_1", &Item::default()).unwrap_err();
    let code = "promotion-plan-blocked:asset-provenance-ambiguous";
    assert_eq!(told.code.as_deref(), Some(code));
}

#[test]
fn a_sealed_product_shows_the_picture_of_its_own_source_first() {
    let sealed = |provider, url: &str| {
        by(
            provider,
            json!({ "kind": "yugioh-sealed-product", "imageUrls": [url] }),
        )
    };
    let scrydex = sealed("scrydex", "https://images.scrydex.com/1.png");
    let own = sealed("ygojson", "https://ms.yugipedia.com/2.png");
    let order = choose(&[&scrydex, &own], "cat_1", &Item::default()).unwrap();
    let Some(Order::Fetch {
        provider, corner, ..
    }) = order
    else {
        panic!("a picture is asked for")
    };
    assert_eq!((provider.as_str(), corner), ("ygojson", None));
}

#[test]
fn only_a_picture_of_a_kept_kind_may_be_missing() {
    let order = |is_owned| Order::Fetch {
        item: "cat_1".into(),
        way: Way::Bounded,
        provider: "scrydex".into(),
        address: "https://images.scrydex.com/1.png".into(),
        corner: None,
        at: "2026-01-01T00:00:00.000Z".into(),
        held: vec![json!({ "sourceHash": "old" })],
        is_owned,
        is_worked_out: false,
    };
    let failed = Err("not-found".into());
    let told = planned(&order(true), &failed).unwrap().unwrap();
    assert_eq!(told, json!({ "diagnosticCode": "asset-processing-failed" }));
    let told = planned(&order(false), &failed).unwrap_err();
    assert_eq!(told.words, "asset-processing-failed: not-found");
    let detail =
        |density, url| json!({ "role": "catalog-detail", "density": density, "publicUrl": url });
    let set = json!({ "sourceHash": "new", "variants": [detail(2, "b"), detail(1, "a")] });
    let told = planned(&order(true), &Ok(Some(set.clone()))).unwrap();
    let told = told.unwrap();
    assert_eq!(
        told,
        json!({ "productAssetSets": [set], "imageUrls": ["a"] })
    );
    let told = planned(&order(false), &Ok(Some(set.clone()))).unwrap();
    let told = told.unwrap();
    assert_eq!(told, json!({ "productAssetSets": [set] }));
    let same = Ok(Some(json!({ "sourceHash": "old", "variants": [] })));
    assert_eq!(planned(&order(true), &same), Ok(None));
    assert_eq!(planned(&order(true), &Ok(None)), Ok(None));
    assert_eq!(planned(&order(false), &Ok(None)), Ok(None));
}

#[test]
fn a_card_goes_without_a_picture_that_tcgdex_does_not_have() {
    let author = author(json!({
        "kind": "pokemon-card", "imageBaseUrl": "https://assets.tcgdex.net/en/a/1",
    }));
    let mut profile = (*author.version.profile).clone();
    profile["connector"] = json!({ "kind": "tcgdex-json", "highQualityAssetVariant": "high.webp" });
    let mut author = author;
    author.version.profile = std::sync::Arc::new(profile);
    let order = order(&author, "cat_1", &Item::default()).unwrap().unwrap();
    let ended = |cause| {
        let words = "Words.".to_owned();
        let why = Why::default();
        planned(&order, &Err(Unmade { words, cause, why }))
    };
    assert_eq!(ended(Some(Cause::NotFound)), Ok(Some(without())));
    for cause in [None, Some(Cause::Passing), Some(Cause::Invalid)] {
        let told = ended(cause).unwrap_err();
        assert_eq!(told.words, "asset-processing-failed: Words.");
    }
}

#[test]
fn a_card_goes_without_a_picture_that_pokemon_tcg_data_does_not_send() {
    let address = "https://images.pokemontcg.io/smp/SM170_hires.png";
    let facts = json!({ "kind": "pokemon-card", "imageBaseUrl": address });
    let mut author = by("tcgdex", facts);
    let mut profile = (*author.version.profile).clone();
    profile["connector"] = json!({ "kind": "tcgdex-json", "highQualityAssetVariant": "high.webp" });
    author.version.profile = std::sync::Arc::new(profile);
    author.revision.payload = json!({ "localId": "SM170" });
    assert!(is_worked_out(&author.revision));
    let order = order(&author, "cat_1", &Item::default()).unwrap().unwrap();
    let Order::Fetch {
        way, address: at, ..
    } = &order
    else {
        panic!("a picture is asked for")
    };
    // It is the file itself, in no other size.
    assert_eq!((*way, at.as_str()), (Way::PokemonTcgData, address));
    let unmade = Unmade {
        words: "Words.".into(),
        cause: Some(Cause::Invalid),
        why: Why::default(),
    };
    assert_eq!(planned(&order, &Err(unmade)), Ok(Some(without())));
}

#[test]
fn a_prints_own_picture_is_the_file_itself_and_may_be_missing() {
    let address = of_print("base1-4u");
    let facts = json!({ "kind": "pokemon-card", "imageBaseUrl": address });
    let mut author = by("tcgdex", facts.clone());
    let mut profile = (*author.version.profile).clone();
    profile["connector"] = json!({ "kind": "tcgdex-json", "highQualityAssetVariant": "high.webp" });
    author.version.profile = std::sync::Arc::new(profile);
    // The record names the card's picture, and not this one.
    author.revision.payload =
        json!({ "localId": "4", "image": "https://assets.tcgdex.net/en/base/base1/4" });
    assert!(is_worked_out(&author.revision));
    let order = order(&author, "cat_1", &Item::default()).unwrap().unwrap();
    let Order::Fetch {
        way, address: at, ..
    } = &order
    else {
        panic!("a picture is asked for")
    };
    assert_eq!((*way, at), (Way::Scrydex, &address));

    let held = |provider: &str, address: &str| {
        let policy =
            json!({ "sourceProviderKey": provider, "sourceUrlHash": keys::sha256(address) });
        json!({ "sourcePolicy": policy })
    };
    let shared = "https://assets.tcgdex.net/en/base/base1/4/high.webp";
    assert!(is_of_another_print(&facts, &held("tcgdex", shared)));
    assert!(!is_of_another_print(&facts, &held("tcgdex", &address)));
    assert!(!is_of_another_print(&facts, &held("other", shared)));
    let facts =
        json!({ "kind": "pokemon-card", "imageBaseUrl": "https://assets.tcgdex.net/en/a/1" });
    assert!(!is_of_another_print(&facts, &held("tcgdex", shared)));
}

#[test]
fn an_address_is_worked_out_only_where_the_record_names_no_picture() {
    let of = |kind: &str, folder: &str, payload: Value| {
        let base = format!("https://assets.tcgdex.net/en/{folder}/1");
        let mut author = by("tcgdex", json!({ "kind": kind, "imageBaseUrl": base }));
        author.revision.payload = payload;
        let revision = author.revision;
        (may_be_worked_out(&revision), is_worked_out(&revision))
    };
    let unnamed = || json!({ "localId": "1" });
    for (_, folder) in UNNAMED {
        assert_eq!(of("pokemon-card", folder, unnamed()), (true, true));
    }
    for image in [json!(null), json!("")] {
        let payload = json!({ "localId": null, "image": image });
        assert_eq!(of("pokemon-card", "me/mep", payload), (true, true));
    }
    let named = json!({ "localId": "1", "image": "https://assets.tcgdex.net/en/me/mep/1" });
    for payload in [named, json!({ "id": "mep-1" }), json!([1]), Value::Null] {
        assert_eq!(of("pokemon-card", "me/mep", payload), (true, false));
    }
    for folder in ["me/mep2", "sv/sv1", "swsh/swsh12.55"] {
        assert_eq!(of("pokemon-card", folder, unnamed()), (false, false));
    }
    let other = of("one-piece-card-print", "me/mep", unnamed());
    assert_eq!(other, (false, false));
    assert_eq!(folder_of_set("svp"), Some("sv/svp"));
    assert_eq!(folder_of_set("SM12a"), Some("SM/SM12a"));
    assert_eq!(folder_of_set("E1"), None);
    assert_eq!(folder_of_set("sv1"), None);
}

#[test]
fn a_picture_is_cut_again_only_while_each_size_is_an_older_one() {
    let hash = "0123456789abcdef";
    let set = |sizes: Value| json!([{ "sourceHash": hash, "variants": sizes }]);
    let old = size("f", &hash[..12], "trim-alpha-v1");
    let new = size("f", &hash[..12], "card-shape-v1");
    assert!(uncut(&item(set(json!([old])))).is_some());
    assert!(uncut(&item(set(json!([])))).is_none());
    assert!(uncut(&item(set(json!([old, new])))).is_none());
    assert!(uncut(&item(json!([]))).is_none());
}

#[test]
fn a_new_cut_takes_the_place_of_the_address_older_readers_show() {
    let detail =
        |url| json!({ "variants": [{ "role": "catalog-detail", "density": 2, "publicUrl": url }] });
    let (from, to) = (detail("a"), detail("b"));
    let types = |item: &Item| -> Vec<Value> {
        let commands = replaced(item, &from, &to);
        commands
            .iter()
            .map(|command| command["type"].clone())
            .collect()
    };
    let mut held = item(json!([from]));
    assert_eq!(types(&held), ["SetCatalogItemProductAssetSets"]);
    held.told["imageUrls"] = json!(["a"]);
    let both = ["SetCatalogItemImageUrls", "SetCatalogItemProductAssetSets"];
    assert_eq!(types(&held), both);
}

#[test]
fn a_kept_picture_says_where_it_is_and_whose_it_was() {
    let size = |width| Size {
        width,
        height: width * 2,
        bytes: 7,
    };
    let prepared = Prepared {
        source: size(500),
        shown: "fedcba9876543210".into(),
        sizes: SIZES.map(|(_, _, width, _)| size(width)),
    };
    let source = "0123456789abcdef";
    let folder = folder("cat_1");
    let names = names(&folder, source, &prepared.shown, Some(0.1));
    assert_eq!(
        names[0],
        "catalog/items/cat_1/product-image/source-0123456789ab.webp"
    );
    let last = "catalog-detail-960w-2x-0123456789ab-card-shape-v1-fedcba987654.webp";
    assert_eq!(names[6], format!("{folder}/{last}"));
    let of = (
        "scrydex",
        "https://Images.scrydex.com:444/a b.png",
        "2026-01-01T00:00:00.000Z",
    );
    let told = set(&prepared, &names, source, of, "https://a.test//");
    assert_eq!(
        told["sourcePolicy"]["sourceUrlHost"],
        "images.scrydex.com:444"
    );
    assert_eq!(told["source"]["density"], Value::Null);
    let last = &told["variants"][5];
    assert_eq!(last["publicUrl"], format!("https://a.test/{}", names[6]));
    assert_eq!(
        (&last["width"], &last["byteSize"]),
        (&json!(960), &json!(7))
    );
    assert_eq!(address("a", "b c/d&"), "a/b%20c/d%26");
}
