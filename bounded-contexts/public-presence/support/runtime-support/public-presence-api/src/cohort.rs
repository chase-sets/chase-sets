//! What a signup says it sells, which a visitor tells one part at a time: the `cohort-quality` route of
//! `api.ts` and `ProvideWaitlistCohortQuality` of `waitlist/domain/domain.ts`.

use crate::{
    campaign::{GAMES, SIZES},
    signup::{self, Maker, PROVIDED, Reserved, Sells, Signup, Stop},
    standing::NO_ID,
};
use chase_sets_api_mounts::{Answer, Failed, coerce};
use chase_sets_event_store::{NewEvent, Pool};
use chase_sets_projection_runner::js;
use http::StatusCode;
use serde_json::{Value, json};

pub const UNMATCHED: &str = "These answers could not be matched to your signup.";
const NO_LINK: &str = "A shop's address must not hold a null character.";

/// What a request says. A part it does not name keeps what it was.
#[derive(Debug, Default, PartialEq)]
struct Said {
    /// What the browser that signed up shows.
    key: Option<String>,
    games: Option<Vec<String>>,
    size: Option<Option<String>>,
    has_shop: Option<bool>,
    shop: Option<Option<String>>,
}

impl Said {
    /// None where the TypeScript fails: a game is a value without a text.
    fn of(body: &Value) -> Option<Self> {
        let text = |name: &str| Some(body.get(name)?.as_str().map(str::to_owned));
        let games = body.get("games").and_then(Value::as_array);
        let games = games.map(|games| games.iter().map(coerce::string).collect::<Option<_>>());
        Some(Self {
            key: text("answersKey").flatten(),
            games: match games {
                Some(games) => Some(games?),
                None => None,
            },
            size: text("inventorySize"),
            has_shop: body.get("hasStoreLink").map(is_true),
            shop: text("storeUrl"),
        })
    }

    /// What is sold when this is said too. What nobody can sell, and what is no address, is dropped.
    fn and(self, now: &Sells) -> Sells {
        let has_shop = self.has_shop.unwrap_or(now.has_shop);
        let shop = self.shop.unwrap_or_else(|| now.shop.clone());
        let is_size = |size: &String| SIZES.contains(&&**size);
        Sells {
            games: self.games.map_or_else(|| now.games.clone(), known),
            has_shop,
            shop: shop
                .filter(|_| has_shop)
                .and_then(|shop| address(&shop).map(str::to_owned)),
            size: self
                .size
                .map_or_else(|| now.size.clone(), |size| size.filter(is_size)),
        }
    }
}

/// What somebody sells who says it as they sign up. None as in [`Said::of`].
pub fn sold(body: &Value) -> Option<Sells> {
    Some(Said::of(body)?.and(&Sells::default()))
}

/// `Boolean(value)`
pub fn is_true(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(value) => *value,
        Value::Number(number) => number.as_f64() != Some(0.0),
        Value::String(text) => !text.is_empty(),
        Value::Array(_) | Value::Object(_) => true,
    }
}

/// `normalizeWaitlistGames`
fn known(mut games: Vec<String>) -> Vec<String> {
    games.retain(|game| GAMES.contains(&&**game));
    games.sort_unstable();
    games.dedup();
    games
}

/// `normalizeWaitlistStoreUrl`: `/^https?:\/\/[^\s]+\.[^\s]{2,}[^\s]*$/i` of up to 300 characters.
fn address(text: &str) -> Option<&str> {
    let text = js::trim(text);
    if js::length(text) > 300 || text.contains(js::is_whitespace) {
        return None;
    }
    let (scheme, rest) = text.split_once("://")?;
    if !["http", "https"]
        .iter()
        .any(|known| scheme.eq_ignore_ascii_case(known))
    {
        return None;
    }
    // The first point that has something before it leaves the most behind it.
    let mut points = rest.char_indices().skip(1).filter(|(_, one)| *one == '.');
    let (point, _) = points.next()?;
    (js::length(&rest[point + 1..]) >= 2).then_some(text)
}

/// An unknown signup and a key that is not its own are refused in the same words.
fn decide(
    said: Said,
    id: &str,
    signup: &Signup,
    reserved: Option<&Reserved>,
    at: &str,
) -> Result<Option<NewEvent>, Stop> {
    let holds = |key: &str| reserved.is_some_and(|reserved| reserved.is_held(id, key));
    if signup.id.is_none() || !said.key.as_deref().is_some_and(holds) {
        return Err(Stop::Refused(UNMATCHED));
    }
    // Only sellers are asked what they have.
    if signup.role == "buy" {
        return Ok(None);
    }
    let sells = said.and(&signup.sells);
    if sells == signup.sells {
        return Ok(None);
    }
    // No text of the database holds this one.
    if sells.shop.as_ref().is_some_and(|shop| shop.contains('\0')) {
        return Err(Stop::Refused(NO_LINK));
    }
    let provided = json!({ "signupId": id, "cohortQuality": sells.told(), "providedAt": at });
    Ok(Some(signup::event(PROVIDED, provided)))
}

pub fn refused(message: &str) -> Answer {
    Answer::error(StatusCode::BAD_REQUEST, "validation_failed", message)
}

/// `POST /waitlist/{signupId}/cohort-quality`
pub async fn tell(db: &Pool, id: &str, body: &Value, maker: &Maker) -> Result<Answer, Failed> {
    let Some(said) = Said::of(body) else {
        return Ok(refused(NO_ID));
    };
    match save(db, id, said, maker).await {
        Ok(version) => {
            let told = json!({ "id": id, "version": version, "status": "saved" });
            Ok(Answer::ok(told))
        }
        Err(stop) => stop.told(refused),
    }
}

async fn save(db: &Pool, id: &str, said: Said, maker: &Maker) -> Result<i64, Stop> {
    let mut session = db.session().await?;
    let known = signup::read(&mut session, id).await?;
    let reserved = match &known.signup.id {
        Some(_) => signup::reserved(&mut session, &known.signup.email).await?,
        None => None,
    };
    let event = decide(said, id, &known.signup, reserved.as_ref(), &maker.at)?;
    known.store(&mut session, maker, event).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::signup::{
        RESERVED,
        tests::{recorded, sells},
    };

    const AT: &str = "2026-12-29T10:00:00.000Z";

    fn signup(role: &str) -> Signup {
        Signup::of([("public-presence.waitlist-signup.recorded", &recorded(role))]).unwrap()
    }

    /// What is made of a body with the key of signup 1, whose digest is Node 24's.
    fn made(mut body: Value, signup: &Signup) -> Result<Option<NewEvent>, Stop> {
        body["answersKey"] = "the key".into();
        let key = "3a0aac44832e55528a834fec737786c999e7b8dea8bd601bb59f195237d58b2e";
        let event = json!({ "signupId": "wls_1", "answersKeyDigest": key });
        let reserved = Reserved::of(RESERVED, &event);
        decide(
            Said::of(&body).unwrap(),
            "wls_1",
            signup,
            reserved.as_ref(),
            AT,
        )
    }

    /// What a seller then sells, or none when nothing changes.
    fn told(body: Value) -> Option<Value> {
        let event = made(body, &signup("sell")).unwrap()?;
        assert_eq!(event.kind, PROVIDED);
        assert_eq!(event.payload["signupId"], "wls_1");
        assert_eq!(event.payload["providedAt"], AT);
        Some(event.payload["cohortQuality"].clone())
    }

    fn with(name: &str, value: Value) -> Option<Value> {
        let mut sells = sells();
        sells[name] = value;
        Some(sells)
    }

    #[test]
    fn a_part_that_is_told_replaces_the_one_before() {
        for (body, wanted) in [
            (
                json!({ "games": ["yu-gi-oh", ["pokemon"], "yu-gi-oh", "chess", 1, null, {}] }),
                with("games", json!(["pokemon", "yu-gi-oh"])),
            ),
            (json!({ "games": [] }), with("games", json!([]))),
            (
                json!({ "inventorySize": "2000_plus" }),
                with("inventorySize", json!("2000_plus")),
            ),
            (
                json!({ "inventorySize": 3 }),
                with("inventorySize", json!(null)),
            ),
            (
                json!({ "inventorySize": "all" }),
                with("inventorySize", json!(null)),
            ),
            (json!({ "storeUrl": null }), with("storeUrl", json!(null))),
            (json!({ "storeUrl": "shop" }), with("storeUrl", json!(null))),
            (
                json!({ "storeUrl": "\n HTTP://a.bc\u{feff}" }),
                with("storeUrl", json!("HTTP://a.bc")),
            ),
        ] {
            assert_eq!(told(body.clone()), wanted, "{body}");
        }
        // Without a shop there is no address either.
        for none in [json!(false), json!(null), json!(0), json!(-0.0), json!("")] {
            let mut wanted = with("hasStoreLink", json!(false)).unwrap();
            wanted["storeUrl"] = Value::Null;
            let body = json!({ "hasStoreLink": none, "storeUrl": "https://a.bc" });
            assert_eq!(told(body), Some(wanted), "{none}");
        }
    }

    #[test]
    fn what_says_nothing_new_changes_nothing() {
        for body in [
            json!({}),
            json!({ "games": "yu-gi-oh", "more": 1 }),
            json!({ "games": null }),
            sells(),
            json!({ "games": ["pokemon", "chess"], "hasStoreLink": "no" }),
            json!({ "hasStoreLink": [] }),
        ] {
            assert_eq!(told(body.clone()), None, "{body}");
        }
        let games = || json!({ "games": [] });
        assert_eq!(made(games(), &signup("buy")), Ok(None));
        let nobody = made(games(), &Signup::default());
        assert_eq!(nobody, Err(Stop::Refused(UNMATCHED)));
    }

    #[test]
    fn whoever_shows_no_key_is_told_nothing_of_the_signup() {
        for (role, body) in [
            ("sell", json!({ "games": [] })),
            ("buy", json!({})),
            ("sell", json!({ "answersKey": ["the key"] })),
            ("sell", json!({ "answersKey": "the key" })),
        ] {
            let said = Said::of(&body).unwrap();
            let refused = decide(said, "wls_1", &signup(role), None, AT);
            assert_eq!(refused, Err(Stop::Refused(UNMATCHED)), "{body}");
        }
    }

    #[test]
    fn what_no_text_can_be_made_of_is_refused() {
        assert_eq!(Said::of(&json!({ "games": [{ "toString": 1 }] })), None);
        let zero = made(json!({ "storeUrl": "https://a.b\0" }), &signup("both"));
        assert_eq!(zero, Err(Stop::Refused(NO_LINK)));
    }

    /// The expected values are Node 24's.
    #[test]
    fn an_address_is_one_as_in_the_typescript() {
        let longest = format!("https://a.{}", "b".repeat(290));
        for (text, is_one) in [
            ("https://a.bc", true),
            ("hTTps://a.bc/d?e=f#g", true),
            ("http://a.b.c", true),
            ("https://..ab", true),
            ("https://a.\u{1f409}", true),
            ("https://\u{1f409}.ab", true),
            ("https://a.b\u{85}", true),
            (&longest, true),
            (&format!("{longest}b"), false),
            ("https://a.b", false),
            ("https://.ab", false),
            ("https://.a", false),
            ("https://ab", false),
            ("https://a.b c", false),
            ("https://a b.cd", false),
            ("https:/a.bc", false),
            ("ftp://a.bc", false),
            ("xhttps://a.bc", false),
            ("http\u{17f}://a.bc", false),
            ("", false),
        ] {
            assert_eq!(address(text).is_some(), is_one, "{text}");
        }
    }
}
