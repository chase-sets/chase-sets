use super::*;

/// A card of SV1a, above its printed count.
pub fn japanese() -> Card {
    Card {
        id: Some("SV1a-078".into()),
        set: Some("SV1a".into()),
        number: Some("078".into()),
        official: json!(73),
        category: Some("Pokemon".into()),
        illustrator: Some("Mitsuhiro Arita".into()),
        hp: json!(70),
        retreat: json!(1),
        attacks: json!([
            { "cost": ["Water"], "damage": 20 },
            { "cost": ["Water", "Colorless"], "damage": "50+" },
        ]),
        ..Card::default()
    }
}

/// The four cards of an English set, the last with the same artwork.
pub fn english(rarity: &str) -> Vec<Card> {
    let own = |at: usize| Card {
        observation: format!("obs_{at}"),
        external: format!("sv02-{at}"),
        hash: format!("hash_{at}"),
        id: Some(format!("sv02-{at}")),
        set: Some("sv02".into()),
        number: Some(at.to_string()),
        official: json!(2),
        total: json!(4),
        category: Some("Trainer".into()),
        ..Card::default()
    };
    let mut all: Vec<Card> = (1..=4).map(own).collect();
    all[3] = Card {
        category: Some("Pokemon".into()),
        illustrator: Some("MITSUHIRO  ARITA".into()),
        rarity: Some(rarity.into()),
        hp: json!(70.0),
        retreat: json!(1),
        attacks: json!([
            { "cost": ["Water"], "damage": "20" },
            { "cost": ["Water", "Colorless"], "damage": "50\u{d7}" },
        ]),
        ..own(4)
    };
    all
}

fn told(card: &Card, english: Vec<Card>) -> Option<String> {
    matching(card, english).map(|print| print.observation)
}

pub const RARITY: &str = "Illustration rare";

#[test]
fn the_print_of_the_same_artwork_settles_the_rarity() {
    for rarity in SHARED {
        assert_eq!(told(&japanese(), english(rarity)).as_deref(), Some("obs_4"));
    }
    // The first by its id speaks for several that agree.
    let mut all = english(RARITY);
    all[2] = Card {
        observation: "obs_3".into(),
        id: Some("sv02-3".into()),
        number: Some("3".into()),
        ..all[3].clone()
    };
    all.reverse();
    assert_eq!(told(&japanese(), all.clone()).as_deref(), Some("obs_3"));
    for other in [Some("Ultra Rare".into()), None] {
        all[0].rarity = other;
        assert_eq!(told(&japanese(), all.clone()), None);
    }
}

#[test]
fn any_other_card_keeps_none() {
    type Change = fn(&mut Card);
    let changes: [Change; 14] = [
        |card| card.rarity = Some("Rare".into()),
        |card| card.set = Some("SV5K".into()),
        |card| card.set = None,
        |card| card.number = Some("073".into()),
        |card| card.number = Some("78a".into()),
        |card| card.number = None,
        |card| card.official = Value::Null,
        |card| card.category = Some("Trainer".into()),
        |card| card.illustrator = Some("-".into()),
        |card| card.illustrator = Some("Mitsuhiro Arito".into()),
        |card| card.hp = json!(0),
        |card| card.retreat = Value::Null,
        |card| card.attacks = json!([]),
        |card| card.attacks[0]["damage"] = json!(30),
    ];
    for (at, change) in changes.iter().enumerate() {
        let mut card = japanese();
        change(&mut card);
        assert_eq!(told(&card, english(RARITY)), None, "{at}");
    }
    let mut card = japanese();
    card.rarity = Some(" ".into());
    assert!(told(&card, english(RARITY)).is_some());
    assert_eq!(told(&card, english("Rare")), None);
    assert_eq!(told(&card, english("illustration rare")), None);
}

#[test]
fn a_set_that_is_not_whole_settles_nothing() {
    let mut card = japanese();
    let mut lacking = english(RARITY);
    lacking.remove(0);
    assert_eq!(told(&card, lacking), None);
    assert_eq!(told(&card, Vec::new()), None);
    for total in [Value::Null, json!(0)] {
        let mut all = english(RARITY);
        all[0].total = total;
        assert_eq!(told(&card, all), None);
    }
    // Both sets that reprinted a set have to be.
    card.set = Some("SV7a".into());
    let of = |set: &str| {
        let mut all = english(RARITY);
        for print in &mut all {
            print.set = Some(set.into());
            print.id = print.id.as_ref().map(|id| format!("{set}{id}"));
        }
        all
    };
    assert_eq!(told(&card, of("sv07")), None);
    assert!(told(&card, [of("sv07"), of("sv08")].concat()).is_some());
}

#[test]
fn a_key_names_the_set_it_begins_with() {
    assert_eq!(sets_of("SV2P-078:reverse"), ["sv02"]);
    assert_eq!(sets_of("SV7a-078"), ["sv07", "sv08"]);
    assert_eq!(sets_of("SV8a"), ["sv08.5"]);
    assert!(sets_of("sv2p-078").is_empty());
    assert!(sets_of("").is_empty());
}
