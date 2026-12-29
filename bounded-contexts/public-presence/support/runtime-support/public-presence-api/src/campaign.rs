//! Whether the campaign brings the sellers the first wave needs, and which channels bring them.
//! `getCampaignQualityMetrics` and `getCampaignChannelAttribution` of `waitlist/read-model/queries.ts`,
//! with `waitlist/read-model/campaign-admission-bar-policy.ts`.

use crate::waitlist::{REAL, counted};
use chase_sets_api_mounts::{Answer, Failed, rows};
use chase_sets_event_store::Pool;
use serde_json::{Map, Value, json};

/// `WAITLIST_GAMES`
pub const GAMES: [&str; 5] = [
    "pokemon",
    "magic-the-gathering",
    "yu-gi-oh",
    "disney-lorcana",
    "one-piece-card-game",
];
/// `WAITLIST_INVENTORY_SIZES`
pub const SIZES: [&str; 4] = ["under_100", "100_to_500", "500_to_2000", "2000_plus"];

/// `WAVE_ONE_ADMISSION_BAR`
pub const QUALIFIED_SELLERS: i64 = 50;
pub const QUALIFIED_SELLERS_PER_GAME: i64 = 5;
pub const SIGNUPS: i64 = 500;

const SELLER: &str = "role IN ('sell', 'both')";
/// One who named a game and how much there is to sell.
const QUALIFIED: &str = "role IN ('sell', 'both') AND jsonb_array_length(games) > 0 \
    AND inventory_size IS NOT NULL";

/// Everything the page counts, in one pass over the signups.
fn counts() -> String {
    let of = |rows: &str, name: &str| format!("count(*) FILTER (WHERE {rows})::int4 AS \"{name}\"");
    let mut counts = vec![
        "count(*)::int4 AS signups".to_owned(),
        of(SELLER, "sellers"),
        of(QUALIFIED, "qualified"),
        of(&format!("{SELLER} AND has_store_link"), "links"),
    ];
    counts.extend(SIZES.map(|size| of(&format!("{SELLER} AND inventory_size = '{size}'"), size)));
    counts.extend(GAMES.map(|game| {
        let named = format!("{QUALIFIED} AND games @> '[\"{game}\"]'::jsonb");
        of(&named, game)
    }));
    format!("SELECT {} FROM {REAL} AS signups", counts.join(", "))
}

/// The channels that brought most, 25 of them.
fn channels() -> String {
    format!(
        "SELECT utm_source, utm_medium, utm_campaign, count(*)::int4 AS signup_count, \
            count(*) FILTER (WHERE {SELLER})::int4 AS seller_signup_count, \
            count(*) FILTER (WHERE {QUALIFIED})::int4 AS qualified_seller_count \
        FROM {REAL} AS signups GROUP BY utm_source, utm_medium, utm_campaign \
        ORDER BY signup_count DESC, utm_source NULLS LAST, utm_medium NULLS LAST, \
            utm_campaign NULLS LAST LIMIT 25"
    )
}

/// How many percent of the sellers have a shop elsewhere, to one decimal.
fn percent(links: i64, sellers: i64) -> Value {
    if sellers == 0 {
        return 0.into();
    }
    let tenths = (links as f64 / sellers as f64 * 1000.0 + 0.5).floor();
    match tenths as i64 {
        whole if whole % 10 == 0 => (whole / 10).into(),
        _ => (tenths / 10.0).into(),
    }
}

fn told(counts: &Map<String, Value>, channels: Vec<Map<String, Value>>) -> Result<Answer, Failed> {
    let of = |name: &str| counted(counts, name);
    let each = |names: &[&str]| -> Result<Map<String, Value>, Failed> {
        let counts = names
            .iter()
            .map(|name| Ok(((*name).to_owned(), of(name)?.into())));
        counts.collect()
    };
    let (signups, qualified) = (of("signups")?, of("qualified")?);
    let mut coverage = Vec::new();
    let mut is_covered = true;
    for game in GAMES {
        let sellers = of(game)?;
        let covered = sellers >= QUALIFIED_SELLERS_PER_GAME;
        is_covered &= covered;
        coverage.push(json!({
            "game": game,
            "qualifiedSellerCount": sellers,
            "covered": covered,
        }));
    }
    let (has_signups, has_sellers) = (signups >= SIGNUPS, qualified >= QUALIFIED_SELLERS);
    Ok(Answer::ok(json!({
        "quality": {
            "totalSignups": signups,
            "sellerSignupCount": of("sellers")?,
            "qualifiedSellerCount": qualified,
            "storeLinkCount": of("links")?,
            "storeLinkPercent": percent(of("links")?, of("sellers")?),
            "inventorySizeDistribution": each(&SIZES)?,
            "qualifiedSellersByGame": each(&GAMES)?,
        },
        "channelAttribution": channels,
        "admissionBar": {
            "goals": {
                "minQualifiedSellers": QUALIFIED_SELLERS,
                "minQualifiedSellersPerGame": QUALIFIED_SELLERS_PER_GAME,
                "minTotalSignups": SIGNUPS,
            },
            "totalSignups": signups,
            "qualifiedSellerCount": qualified,
            "totalSignupsMet": has_signups,
            "qualifiedSellersMet": has_sellers,
            "gameCoverage": coverage,
            "allGamesCovered": is_covered,
            "admitted": has_signups && has_sellers && is_covered,
        },
    })))
}

/// `GET /admin/waitlist/campaign-analytics`
pub async fn read(db: &Pool) -> Result<Answer, Failed> {
    let counts = counted_now(db).await?;
    let channels = rows::all(db, &channels(), &[]).await?;
    told(&counts, channels)
}

/// `evaluateWaveOneAdmissionBar`: whether the campaign brought enough for the first wave.
pub async fn is_enough(db: &Pool) -> Result<bool, Failed> {
    let told = told(&counted_now(db).await?, Vec::new())?;
    Ok(told.body["admissionBar"]["admitted"] == true)
}

async fn counted_now(db: &Pool) -> Result<Map<String, Value>, Failed> {
    let rows = rows::all(db, &counts(), &[]).await?;
    rows.into_iter().next().ok_or_else(rows::unread)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_share_is_rounded_to_a_tenth_as_in_javascript() {
        for (links, sellers, told) in [
            (0, 0, "0"),
            (0, 7, "0"),
            (1, 3, "33.3"),
            (2, 3, "66.7"),
            (1, 2, "50"),
            (1, 16, "6.3"),
            (1, 2_000, "0.1"),
            (1, 2_001, "0"),
            (3, 3, "100"),
        ] {
            assert_eq!(
                percent(links, sellers).to_string(),
                told,
                "{links}/{sellers}"
            );
        }
    }

    /// The first wave is let in when every number is reached, and not one before.
    #[test]
    fn the_first_wave_is_let_in_when_every_number_is_reached() {
        let reached = |name: &str| match name {
            "signups" => SIGNUPS,
            "qualified" => QUALIFIED_SELLERS,
            _ => QUALIFIED_SELLERS_PER_GAME,
        };
        let names = ["signups", "sellers", "qualified", "links"];
        let names: Vec<&str> = names.into_iter().chain(SIZES).chain(GAMES).collect();
        let bar = |short: &str| {
            let counts = names.iter().map(|name| {
                let count = reached(name) - i64::from(*name == short);
                ((*name).to_owned(), count.into())
            });
            let answer = told(&counts.collect(), Vec::new()).unwrap();
            let bar = &answer.body["admissionBar"];
            [
                "totalSignupsMet",
                "qualifiedSellersMet",
                "allGamesCovered",
                "admitted",
            ]
            .map(|name| bar[name].as_bool().unwrap())
        };
        assert_eq!(bar(""), [true; 4]);
        assert_eq!(bar("signups"), [false, true, true, false]);
        assert_eq!(bar("qualified"), [true, false, true, false]);
        for game in GAMES {
            assert_eq!(bar(game), [true, true, false, false], "{game}");
        }
    }
}
