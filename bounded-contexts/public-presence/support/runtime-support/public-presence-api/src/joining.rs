//! Somebody signs up: `POST /waitlist` of `api.ts`, `submitWaitlistSignup` of `waitlist/api/runtime.ts`,
//! and `RecordWaitlistSignup` and `WithdrawWaitlistMarketingConsent` of `waitlist/domain/domain.ts`.

use crate::{
    cohort::{self, is_true, refused},
    referral::{TRIES, chance},
    signup::{self, Known, Maker, RESERVED, Sells, Stop},
    standing::{self, NO_ID},
};
use chase_sets_api_mounts::{Answer, Failed, coerce};
use chase_sets_event_store::{Append, Expected, NewEvent, Pool, Session, StoreError, append_all};
use chase_sets_projection_runner::js;
use http::StatusCode;
use serde_json::{Map, Value, json};

pub const RECORDED: &str = "public-presence.waitlist-signup.recorded";
pub const UPDATED: &str = "public-presence.waitlist-signup.updated";
pub const CODE_RESERVED: &str = "public-presence.waitlist-referral-code.reserved";
pub const CODE_ISSUED: &str = "public-presence.waitlist-referral-code.issued";

pub const NO_EMAIL: &str = "Enter a valid email address.";
pub const NO_ROLE: &str = "Choose the marketplace workflow you want early access for.";
pub const NO_INTEREST: &str = "Choose at least one interest.";
pub const NOT_JOINED: &str = "Join the waitlist before withdrawing consent.";
const NO_ZERO: &str = "A signup must not hold a null character.";

/// `allowedInterests`, in the order an event has them.
pub const INTERESTS: [&str; 5] = [
    "bulk-listing",
    "efficient-shipping",
    "low-sales-fees",
    "pricing-tools",
    "set-completion",
];
const ROLES: [&str; 3] = ["buy", "sell", "both"];
/// The texts that say where somebody came from.
const CAME_FROM: [&str; 6] = [
    "referrer",
    "utmSource",
    "utmMedium",
    "utmCampaign",
    "utmContent",
    "utmTerm",
];

/// What a request says, each value as JavaScript makes a text or a truth of it.
#[derive(Debug, PartialEq)]
struct Said {
    email: String,
    role: String,
    interests: Vec<String>,
    wants_news: bool,
    brought_by: Option<String>,
    sells: Sells,
    source: Value,
}

impl Said {
    /// None where the TypeScript fails: a value that no text can be made of.
    fn of(body: &Value) -> Option<Self> {
        let text = |name: &str| match body.get(name) {
            None | Some(Value::Null) => Some(String::new()),
            Some(value) => coerce::string(value),
        };
        let texts = |name: &str| match body.get(name).and_then(Value::as_array) {
            Some(values) => values.iter().map(coerce::string).collect(),
            None => Some(Vec::new()),
        };
        let role = text("role")?;
        // Whoever only buys has nothing to sell, whatever is said of it.
        let sells = cohort::sold(body)?;
        Some(Self {
            email: text("email")?,
            interests: texts("interests")?,
            wants_news: body.get("marketingConsent").is_some_and(is_true),
            brought_by: body
                .get("referredBySignupId")
                .and_then(Value::as_str)
                .and_then(brought_by),
            sells: if role == "buy" {
                Sells::default()
            } else {
                sells
            },
            role,
            source: source(body.get("source"))?,
        })
    }

    /// The event of a new signup, or the words it is refused with.
    fn recorded(&self, id: &str, email: &str, at: &str) -> Result<NewEvent, &'static str> {
        if !ROLES.contains(&&*self.role) {
            return Err(NO_ROLE);
        }
        let has = |interest: &&str| self.interests.iter().any(|said| said == interest);
        let interests: Vec<_> = INTERESTS.into_iter().filter(has).collect();
        if interests.is_empty() {
            return Err(NO_INTEREST);
        }
        let shop = self.sells.shop.as_deref();
        let texts = self.source.as_object().into_iter().flat_map(Map::values);
        let mut texts = texts.filter_map(Value::as_str).chain(shop).chain([email]);
        // No text of the database holds this one.
        if texts.any(|text| text.contains('\0')) {
            return Err(NO_ZERO);
        }
        let recorded = json!({
            "signupId": id,
            "email": email,
            "role": self.role,
            "interests": interests,
            "emailConsentAcceptedAt": at,
            "marketingConsentAcceptedAt": self.wants_news.then_some(at),
            "source": self.source,
            "referredBySignupId": self.brought_by.as_ref().filter(|by| *by != id),
            "cohortQuality": self.sells.told(),
            "recordedAt": at,
        });
        Ok(signup::event(RECORDED, recorded))
    }
}

/// `normalizeReferralCode`
fn brought_by(text: &str) -> Option<String> {
    let id = js::trim(text).to_lowercase();
    standing::is_id(&id).then_some(id)
}

/// `normalizeSource`
fn source(said: Option<&Value>) -> Option<Value> {
    let part = |name: &str| said.and_then(|said| said.get(name));
    let page = match part("pagePath") {
        None | Some(Value::Null) => "/".to_owned(),
        Some(value) => coerce::string(value)?,
    };
    let page = match js::trim(&page) {
        "" => "/",
        page => page,
    };
    let mut source = Map::from_iter([("pagePath".to_owned(), page.into())]);
    for name in CAME_FROM {
        let text = part(name).and_then(Value::as_str).map(js::trim);
        let text = text.filter(|text| !text.is_empty());
        source.insert(name.to_owned(), text.into());
    }
    Some(source.into())
}

/// `normalizeEmail`: `/^[^\s@]+@[^\s@]+\.[^\s@]+$/`.
fn email(said: &str) -> Option<String> {
    let email = js::trim(said).to_lowercase();
    let (name, host) = email.split_once('@')?;
    let is_one = !name.is_empty()
        && !host.contains('@')
        && !email.contains(js::is_whitespace)
        && host
            .match_indices('.')
            .any(|(at, _)| at > 0 && at + 1 < host.len());
    is_one.then_some(email)
}

/// A number in the digits `Number.prototype.toString(36)` has.
fn in_base_36(mut number: u128) -> String {
    let mut digits = Vec::new();
    loop {
        digits.push(char::from_digit((number % 36) as u32, 36).expect("a digit below 36"));
        number /= 36;
        if number == 0 {
            return digits.into_iter().rev().collect();
        }
    }
}

/// `stableWaitlistSignupId`: the id an address has unless another address has it.
fn usual_id(email: &str) -> String {
    let hash = email.chars().fold(5381_u32, |hash, one| {
        let unit = one.encode_utf16(&mut [0; 2])[0];
        hash.wrapping_mul(33).wrapping_add(unit.into())
    });
    format!("wls_{}", in_base_36(hash.into()))
}

/// `generateWaitlistSignupId`
fn fresh_id(chance: [u8; 16]) -> String {
    format!("wls_{:0>25}", in_base_36(u128::from_be_bytes(chance)))
}

/// `findSignup`: the signup an address has, or an empty one under the id that a new one gets.
async fn find(session: &mut Session, email: &str) -> Result<(String, Known), Failed> {
    let reserved = signup::reserved(session, email).await?;
    let is_reserved = reserved.is_some();
    let id = reserved.map_or_else(|| usual_id(email), |reserved| reserved.signup);
    let known = signup::read(session, &id).await?;
    if !is_reserved && known.signup.id.is_some() && known.signup.email != email {
        let id = fresh_id(chance()?);
        let known = signup::read(session, &id).await?;
        return Ok((id, known));
    }
    Ok((id, known))
}

/// What turns the news off for somebody who joins again without asking for them. Joining again changes
/// nothing else.
fn withdrawn(
    id: &str,
    known: &Known,
    wants_news: bool,
    at: &str,
) -> Result<Option<NewEvent>, Stop> {
    let signup = &known.signup;
    if wants_news || signup.wants_news.is_null() {
        return Ok(None);
    }
    if signup.source.is_null() || signup.agreed.is_null() {
        return Err(Stop::Refused(NOT_JOINED));
    }
    if !signup.interests.is_array() {
        return Err(signup::unknown().into());
    }
    let updated = json!({
        "signupId": id,
        "email": signup.email,
        "role": signup.role,
        "interests": signup.interests,
        "emailConsentAcceptedAt": signup.agreed,
        "marketingConsentAcceptedAt": null,
        "source": signup.source,
        "cohortQuality": signup.sells.told(),
        "updatedAt": at,
    });
    Ok(Some(signup::event(UPDATED, updated)))
}

/// `POST /waitlist`
pub async fn join(db: &Pool, body: &Value, maker: &Maker) -> Result<Answer, Failed> {
    let website = body.get("website").and_then(Value::as_str);
    if website.is_some_and(|text| !js::trim(text).is_empty()) {
        return Ok(Answer::error(
            StatusCode::BAD_REQUEST,
            "spam_rejected",
            NO_ID,
        ));
    }
    let Some(said) = Said::of(body) else {
        return Ok(refused(NO_ID));
    };
    match save(db, &said, maker).await {
        Ok(answer) => Ok(answer),
        Err(stop) => stop.told(refused),
    }
}

async fn save(db: &Pool, said: &Said, maker: &Maker) -> Result<Answer, Stop> {
    let email = email(&said.email).ok_or(Stop::Refused(NO_EMAIL))?;
    let mut session = db.session().await?;
    for _ in 0..TRIES {
        let (id, known) = find(&mut session, &email).await?;
        if known.signup.id.is_some() {
            let event = withdrawn(&id, &known, said.wants_news, &maker.at)?;
            let version = known.store(&mut session, maker, event).await?;
            let told = json!({ "id": id, "version": version, "status": "already-joined" });
            return Ok(Answer::ok(told));
        }
        let recorded = said.recorded(&id, &email, &maker.at);
        let recorded = recorded.map_err(Stop::Refused)?;
        let key = signup::written(chance::<[u8; 24]>()?);
        let code = format!("wlr_{}", signup::written(chance::<[u8; 24]>()?));
        let digest = signup::digest(&code);
        let reserves = |stream: String, event| (stream, 0, vec![event]);
        let issued = json!({ "signupId": id, "publicReferralCode": code, "issuedAt": maker.at });
        let streams = [
            reserves(
                signup::stream_of(&email),
                signup::event(
                    RESERVED,
                    json!({
                        "signupId": id,
                        "answersKeyDigest": signup::digest(&key),
                        "reservedAt": maker.at,
                    }),
                ),
            ),
            reserves(
                format!("public-presence.waitlist-referral-code-{digest}"),
                signup::event(
                    CODE_RESERVED,
                    json!({ "codeDigest": digest, "reservedAt": maker.at }),
                ),
            ),
            (
                known.stream,
                known.version,
                vec![recorded, signup::event(CODE_ISSUED, issued)],
            ),
        ];
        let appends = streams.each_ref().map(|(stream, version, events)| Append {
            stream,
            expected: Expected::Version(*version),
            context: maker.context(),
            events,
        });
        let stored = match append_all(&mut session, &appends).await {
            Ok(stored) => stored,
            // Nothing was stored: whoever came first is found the next time.
            Err(StoreError::Conflict) => continue,
            Err(error) => return Err(error.into()),
        };
        for events in &stored {
            maker.record(events);
        }
        let last = stored.last().and_then(|events| events.last());
        let version = last.map_or(known.version, |event| event.version);
        let told = json!({ "id": id, "version": version, "status": "joined", "answersKey": key });
        return Ok(Answer::new(StatusCode::CREATED, told));
    }
    Err(Failed("a signup could not be settled beside others".into()).into())
}
#[cfg(test)]
mod tests {
    use super::*;
    use crate::signup::{Signup, tests::sells};

    const AT: &str = "2026-12-30T10:00:00.000Z";

    fn body() -> Value {
        json!({
            "email": " One@Example.TEST\n",
            "role": "sell",
            "interests": ["set-completion", ["bulk-listing"], "set-completion", "none", null],
            "marketingConsent": "no",
            "referredBySignupId": " WLS_2 ",
            "games": ["pokemon"],
            "hasStoreLink": 1,
            "storeUrl": " https://shop.example.test ",
            "inventorySize": "under_100",
            "source": { "pagePath": " ", "referrer": "\ta ", "utmSource": "", "utmMedium": 1 },
        })
    }

    /// What the event of a signup says, or why there is none.
    fn told(body: &Value) -> Result<Value, &'static str> {
        let said = Said::of(body).unwrap();
        let email = email(&said.email).ok_or(NO_EMAIL)?;
        let event = said.recorded("wls_1", &email, AT)?;
        assert_eq!(event.kind, RECORDED);
        Ok(event.payload)
    }

    fn with(name: &str, value: Value) -> Value {
        let mut body = body();
        body[name] = value;
        body
    }

    #[test]
    fn a_signup_says_what_was_asked_for() {
        let source = json!({
            "pagePath": "/",
            "referrer": "a",
            "utmSource": null,
            "utmMedium": null,
            "utmCampaign": null,
            "utmContent": null,
            "utmTerm": null,
        });
        let wanted = json!({
            "signupId": "wls_1",
            "email": "one@example.test",
            "role": "sell",
            "interests": ["bulk-listing", "set-completion"],
            "emailConsentAcceptedAt": AT,
            "marketingConsentAcceptedAt": AT,
            "source": source,
            "referredBySignupId": "wls_2",
            "cohortQuality": sells(),
            "recordedAt": AT,
        });
        assert_eq!(told(&body()), Ok(wanted));
        for (name, value, part, wanted) in [
            (
                "marketingConsent",
                json!(""),
                "marketingConsentAcceptedAt",
                json!(null),
            ),
            (
                "marketingConsent",
                json!(null),
                "marketingConsentAcceptedAt",
                json!(null),
            ),
            // Nobody brings themselves.
            (
                "referredBySignupId",
                json!("wls_1"),
                "referredBySignupId",
                json!(null),
            ),
            (
                "referredBySignupId",
                json!("wls-2"),
                "referredBySignupId",
                json!(null),
            ),
            (
                "referredBySignupId",
                json!(["wls_2"]),
                "referredBySignupId",
                json!(null),
            ),
            ("role", json!(["both"]), "role", json!("both")),
            (
                "role",
                json!("buy"),
                "cohortQuality",
                Sells::default().told(),
            ),
            ("hasStoreLink", json!(0), "cohortQuality", {
                let mut sells = sells();
                sells["hasStoreLink"] = false.into();
                sells["storeUrl"] = Value::Null;
                sells
            }),
        ] {
            let told = told(&with(name, value.clone())).unwrap();
            assert_eq!(told[part], wanted, "{name} {value}");
        }
        for (source, page) in [
            (json!(null), "/"),
            (json!("a"), "/"),
            (json!([]), "/"),
            (json!({ "pagePath": null }), "/"),
            (json!({ "pagePath": 1 }), "1"),
            (json!({ "pagePath": " /a?b " }), "/a?b"),
        ] {
            let told = told(&with("source", source.clone())).unwrap();
            assert_eq!(told["source"]["pagePath"], page, "{source}");
            assert_eq!(told["source"].as_object().unwrap().len(), 7);
        }
    }

    #[test]
    fn a_signup_is_refused_in_order() {
        for (changes, words) in [
            (
                json!({ "email": "one", "role": "", "interests": [] }),
                NO_EMAIL,
            ),
            (json!({ "email": null }), NO_EMAIL),
            (json!({ "role": "Sell", "interests": [] }), NO_ROLE),
            (json!({ "role": null }), NO_ROLE),
            (json!({ "interests": "bulk-listing" }), NO_INTEREST),
            (json!({ "interests": ["none"] }), NO_INTEREST),
            (json!({ "email": "a\0@b.c" }), NO_ZERO),
            (json!({ "storeUrl": "https://a.b\0" }), NO_ZERO),
            (json!({ "source": { "utmTerm": "a\0" } }), NO_ZERO),
            (json!({ "source": { "pagePath": "\0" } }), NO_ZERO),
        ] {
            let mut body = body();
            for (name, value) in changes.as_object().unwrap() {
                body[name] = value.clone();
            }
            assert_eq!(told(&body), Err(words), "{changes}");
        }
        for (name, value) in [
            ("email", json!({ "toString": 1 })),
            ("role", json!({ "toString": 1 })),
            ("interests", json!([{ "toString": 1 }])),
            ("games", json!([{ "toString": 1 }])),
            ("source", json!({ "pagePath": { "toString": 1 } })),
        ] {
            assert_eq!(Said::of(&with(name, value)), None, "{name}");
        }
    }

    /// Which of these are one, Node 24 says.
    #[test]
    fn an_email_is_one_as_in_the_typescript() {
        for (text, is_one) in [
            ("a@b.c", true),
            ("a@b..c", true),
            ("a@.b.c", true),
            ("a@..c", true),
            ("a@...", true),
            ("a@b.c.", true),
            ("a@b.c\u{feff}", true),
            ("a@b\u{85}.c", true),
            ("a@.c", false),
            ("a@b.", false),
            ("a@b", false),
            ("a@@b.c", false),
            ("a@b@c.d", false),
            ("@b.c", false),
            ("a b@c.d", false),
            ("a@b\u{a0}.c", false),
            ("", false),
        ] {
            assert_eq!(email(text).is_some(), is_one, "{text}");
        }
        assert_eq!(email(" A@B.CD\n").as_deref(), Some("a@b.cd"));
    }

    /// The ids are Node 24's.
    #[test]
    fn an_id_is_made_as_in_the_typescript() {
        for (email, id) in [
            ("one@example.test", "wls_9v8yu9"),
            ("\u{e9}\u{1f409}@b.c", "wls_v7tqbi"),
            ("a@b.c", "wls_45sjuh"),
        ] {
            assert_eq!(usual_id(email), id, "{email}");
        }
        assert_eq!(usual_id("a~"), usual_id("b]"));
        let counted = std::array::from_fn(|place| place as u8);
        for (chance, id) in [
            ([0; 16], "wls_0000000000000000000000000"),
            ([255; 16], "wls_f5lxx1zz5pnorynqglhzmsp33"),
            (counted, "wls_000avh9he7dy896m08s18udxr"),
        ] {
            assert_eq!(fresh_id(chance), id);
            assert!(standing::is_id(id));
        }
    }

    #[test]
    fn joining_again_turns_the_news_off_and_changes_nothing_else() {
        let first = told(&body()).unwrap();
        let known = |event: &Value| Known {
            signup: Signup::of([(RECORDED, event)]).unwrap(),
            stream: String::new(),
            version: 1,
        };
        let again = "2026-12-31T10:00:00.000Z";
        let off = withdrawn("wls_1", &known(&first), false, again)
            .unwrap()
            .unwrap();
        assert_eq!(off.kind, UPDATED);
        let mut wanted = first.clone();
        let parts = wanted.as_object_mut().unwrap();
        parts.remove("referredBySignupId");
        parts.remove("recordedAt");
        parts.insert("marketingConsentAcceptedAt".into(), Value::Null);
        parts.insert("updatedAt".into(), again.into());
        assert_eq!(off.payload, wanted);

        assert!(matches!(
            withdrawn("wls_1", &known(&first), true, again),
            Ok(None)
        ));
        let mut quiet = first.clone();
        quiet["marketingConsentAcceptedAt"] = Value::Null;
        assert!(matches!(
            withdrawn("wls_1", &known(&quiet), false, again),
            Ok(None)
        ));
        for name in ["source", "emailConsentAcceptedAt"] {
            let mut odd = first.clone();
            odd[name] = Value::Null;
            let refused = withdrawn("wls_1", &known(&odd), false, again).err();
            assert_eq!(refused, Some(Stop::Refused(NOT_JOINED)), "{name}");
        }
        let mut odd = first;
        odd["interests"] = Value::Null;
        let failed = withdrawn("wls_1", &known(&odd), false, again).err();
        assert_eq!(failed, Some(signup::unknown().into()));
    }
}
