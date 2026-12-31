//! The link a creator is given to bring others with: the `referral-link/provision` route of `api.ts`,
//! `provisionReferralLink` of `waitlist/api/runtime.ts` and `waitlist/domain/public-referral-code.ts`.

use crate::{
    NAME,
    signup::{self, Maker, Signup, Stop},
    standing,
};
use chase_sets_api_mounts::{Answer, Body, Failed, coerce, instant};
use chase_sets_event_store::{Pool, now};
use chase_sets_projection_runner::js;
use http::{HeaderValue, StatusCode, header};
use ring::rand::{Random, RandomlyConstructable, SystemRandom, generate};
use serde_json::{Value, json};

pub const PROVISIONED: &str = "public-presence.waitlist-referral-link.provisioned";
pub const VERSION: &str = "referral-link-provisioning/v1";
pub const NO_PROOF: &str = "Same-origin mutation proof is required.";
pub const NOT_MADE: &str = "Referral link provisioning failed.";
/// How often a link is decided again because somebody else changed the signup meanwhile.
pub const TRIES: usize = 8;

/// A link as a signup's events hold it, which is by its digests.
#[derive(Clone, Debug, PartialEq)]
pub struct Link {
    id: String,
    campaign: String,
    link: String,
    at: String,
}

impl Link {
    pub fn stored(event: &Value) -> Option<Self> {
        let text = |name: &str| event[name].as_str().map(str::to_owned);
        Some(Self {
            id: text("provisioningId")?,
            campaign: text("tupleSha256")?,
            link: text("referralLinkSha256")?,
            at: text("issuedAt")?,
        })
    }
}

/// For whom a link is made, and what it says of where somebody found it.
#[derive(Debug, PartialEq)]
struct Asked {
    signup: String,
    medium: String,
    campaign: String,
}

impl Asked {
    /// `normalizeReferralLinkProvisioningRequest`. Nothing more may be said.
    fn of(body: &Value) -> Option<Self> {
        let said = only(body, ["signupId", "tuple"])?;
        let signup = said[0].as_str().filter(|id| standing::is_id(id))?;
        let [source, medium, campaign] =
            only(said[1], ["utm_source", "utm_medium", "utm_campaign"])?;
        (source == "creator").then_some(())?;
        Some(Self {
            signup: signup.to_owned(),
            medium: word(medium)?,
            campaign: word(campaign)?,
        })
    }

    /// The digest of the tuple, which names its parts in order: `jcsStringify`.
    fn digest(&self) -> String {
        signup::digest(&js::stringify(&self.sorted()))
    }

    fn sorted(&self) -> Value {
        json!({
            "utm_campaign": self.campaign,
            "utm_medium": self.medium,
            "utm_source": "creator",
        })
    }

    /// `buildReferralLink`
    fn link(&self, code: &str) -> String {
        // `URLSearchParams` writes every other character that a part can have as it is.
        let written = |text: &str| {
            text.replace('%', "%25")
                .replace('+', "%2B")
                .replace(' ', "+")
        };
        format!(
            "https://chasesets.com/?ref={code}&utm_source=creator&utm_medium={}&utm_campaign={}",
            written(&self.medium),
            written(&self.campaign)
        )
    }
}

/// The values of an object that has these keys and no other.
fn only<'a, const N: usize>(value: &'a Value, keys: [&str; N]) -> Option<[&'a Value; N]> {
    let object = value.as_object().filter(|object| object.len() == N)?;
    let values: Option<Vec<_>> = keys.iter().map(|key| object.get(*key)).collect();
    values?.try_into().ok()
}

/// `normalizeTupleValue`
fn word(value: &Value) -> Option<String> {
    let text = js::trim(value.as_str()?);
    let is_one = text.len() <= 120
        && text.starts_with(|first: char| first.is_ascii_alphanumeric())
        && text
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b" _%+.-".contains(&byte));
    is_one.then(|| text.to_owned())
}

/// Whether a text is made of chance behind this prefix.
fn is_token(text: &str, prefix: &str, least: usize) -> bool {
    text.strip_prefix(prefix).is_some_and(|rest| {
        rest.len() >= least
            && rest
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || b"_-".contains(&byte))
    })
}

/// `assertUtcMillisecondInstant`
fn is_instant(text: &str) -> bool {
    let shape = b"0000-00-00T00:00:00.000Z";
    let is_shaped = text.len() == shape.len()
        && text.bytes().zip(shape).all(|(byte, like)| match like {
            b'0' => byte.is_ascii_digit(),
            _ => byte == *like,
        });
    is_shaped && !text.contains("T24") && instant::is_iso(text)
}

/// `createReferralLinkProvisioningReceipt`. None of what nobody could have been given.
fn receipt(asked: &Asked, code: &str, id: &str, at: &str) -> Option<Value> {
    (is_token(id, "wlp_", 22) && is_instant(at)).then_some(())?;
    let link = asked.link(code);
    // What is signed has its keys in order.
    let sorted = json!({
        "issuedAt": at,
        "provisioningId": id,
        "publicReferralCode": code,
        "referralLink": link,
        "tuple": asked.sorted(),
    });
    let payload = json!({
        "provisioningId": id,
        "publicReferralCode": code,
        "tuple": {
            "utm_source": "creator",
            "utm_medium": asked.medium,
            "utm_campaign": asked.campaign,
        },
        "referralLink": link,
        "issuedAt": at,
    });
    Some(json!({
        "schemaVersion": VERSION,
        "payload": payload,
        "receiptSha256": signup::digest(&js::stringify(&sorted)),
    }))
}

/// The code of a signup that may be given a link.
fn code<'a>(asked: &Asked, signup: &'a Signup) -> Option<&'a str> {
    (signup.id.as_ref() == Some(&asked.signup)).then_some(())?;
    signup
        .code
        .as_deref()
        .filter(|code| is_token(code, "wlr_", 32))
}

/// Bytes nobody can foresee.
pub fn chance<T: RandomlyConstructable>() -> Result<T, Failed> {
    generate(&SystemRandom::new())
        .map(Random::expose)
        .map_err(|_| Failed("the system gives no random bytes".into()))
}

/// What was made for the same tuple before is told again as it was. Else one event says what is made.
async fn make(db: &Pool, asked: &Asked, maker: &Maker) -> Result<Option<Value>, Stop> {
    let mut session = db.session().await?;
    for _ in 0..TRIES {
        let known = signup::read(&mut session, &asked.signup).await?;
        let Some(code) = code(asked, &known.signup) else {
            return Ok(None);
        };
        let (campaign, link) = (asked.digest(), signup::digest(&asked.link(code)));
        let mut links = known.signup.links.iter();
        if let Some(made) = links.find(|made| made.campaign == campaign && made.link == link) {
            return Ok(receipt(asked, code, &made.id, &made.at));
        }
        let id = format!("wlp_{}", signup::written(chance::<[u8; 16]>()?));
        let at = now();
        let provisioned = json!({
            "signupId": asked.signup,
            "provisioningId": id,
            "tupleSha256": campaign,
            "referralLinkSha256": link,
            "performedByUserId": maker.user(),
            "issuedAt": at,
        });
        let event = signup::event(PROVISIONED, provisioned);
        match known.store(&mut session, maker, Some(event)).await {
            Ok(_) => return Ok(receipt(asked, code, &id, &at)),
            Err(Stop::Behind) => {}
            Err(stop) => return Err(stop),
        }
    }
    Ok(None)
}

/// `POST /admin/waitlist/referral-link/provision`, for whoever may see the signups. Why no link was made is
/// not told to the caller, and the log has the kind of a failure alone.
pub async fn provision(db: &Pool, proof: Option<&str>, body: Body, maker: &Maker) -> Answer {
    if proof != Some("1") {
        return Answer::error(StatusCode::FORBIDDEN, "csrf_required", NO_PROOF);
    }
    let body = match body.read().await {
        Ok(body) => body,
        Err(refused) => return refused,
    };
    let asked = coerce::parse(&body).and_then(|body| Asked::of(&body));
    let made = match &asked {
        Some(asked) => make(db, asked, maker).await.unwrap_or_else(|stop| {
            if let Stop::Failed(Failed(kind)) = stop {
                tracing::error!(
                    r#type = "public-presence.referral-link.failed",
                    context = NAME,
                    kind,
                    "A referral link was not made."
                );
            }
            None
        }),
        None => None,
    };
    made.map_or_else(
        || {
            Answer::error(
                StatusCode::BAD_REQUEST,
                "referral_link_provisioning_failed",
                NOT_MADE,
            )
        },
        Answer::ok,
    )
}

/// No answer of the route is kept anywhere.
pub fn unkept(mut answer: Answer) -> Answer {
    for (name, value) in [
        (header::CACHE_CONTROL, "no-store"),
        (header::PRAGMA, "no-cache"),
    ] {
        answer.headers.push((name, HeaderValue::from_static(value)));
    }
    answer
}

#[cfg(test)]
mod tests {
    use super::*;

    const CODE: &str = "wlr_aB3_-aB3_-aB3_-aB3_-aB3_-aB3_-zz";
    const AT: &str = "2026-12-30T10:00:00.000Z";

    fn body(medium: &str, campaign: &str) -> Value {
        json!({
            "tuple": { "utm_medium": medium, "utm_source": "creator", "utm_campaign": campaign },
            "signupId": "wls_1",
        })
    }

    /// The link and the digests are Node 24's.
    #[test]
    fn a_link_and_its_receipt_are_those_of_the_typescript() {
        let asked = Asked::of(&body("\n video 100%+a\u{feff}", "spring_1.2-b")).unwrap();
        let link = "https://chasesets.com/?ref=wlr_aB3_-aB3_-aB3_-aB3_-aB3_-aB3_-zz&utm_source=creator\
            &utm_medium=video+100%25%2Ba&utm_campaign=spring_1.2-b";
        assert_eq!(asked.link(CODE), link);
        assert_eq!(
            asked.digest(),
            "4270df7eed358ecee89ed38d26da0d3d2f080f50c3b28c9bd595f21a02ec31b0"
        );
        assert_eq!(
            signup::digest(link),
            "7e195b1d15a1dce65f4b5d3983c08567ea941fdcc36a0b3fbc3be5d25db28844"
        );
        let told = receipt(&asked, CODE, "wlp_0123456789abcdefghijkl", AT).unwrap();
        let wanted = json!({
            "schemaVersion": "referral-link-provisioning/v1",
            "payload": {
                "provisioningId": "wlp_0123456789abcdefghijkl",
                "publicReferralCode": CODE,
                "tuple": {
                    "utm_source": "creator",
                    "utm_medium": "video 100%+a",
                    "utm_campaign": "spring_1.2-b",
                },
                "referralLink": link,
                "issuedAt": AT,
            },
            "receiptSha256": "15db7d85d995b066acf6c4c44f5ead05a17acc4d22737cd43df9fed80e98f712",
        });
        assert_eq!(js::stringify(&told), js::stringify(&wanted));
    }

    #[test]
    fn what_nobody_was_given_has_no_receipt() {
        let asked = Asked::of(&body("a", "b")).unwrap();
        for (id, at) in [
            ("wlp_0123456789abcdefghijk", AT),
            ("wlp_0123456789abcdefghijk+", AT),
            ("wlr_0123456789abcdefghijkl", AT),
            ("wlp_0123456789abcdefghijkl", "2026-12-30T10:00:00Z"),
            ("wlp_0123456789abcdefghijkl", "2026-02-30T10:00:00.000Z"),
            ("wlp_0123456789abcdefghijkl", "2026-12-30T24:00:00.000Z"),
            ("wlp_0123456789abcdefghijkl", "2026-12-30T10:00:60.000Z"),
            ("wlp_0123456789abcdefghijkl", ""),
        ] {
            assert_eq!(receipt(&asked, CODE, id, at), None, "{id} {at}");
        }
    }

    #[test]
    fn a_request_says_these_things_and_no_more() {
        let longest = "a".repeat(120);
        for (medium, is_one) in [
            ("a", true),
            ("9 _%+.-", true),
            (&*longest, true),
            (&format!(" {longest}\t"), true),
            (&format!("{longest}b"), false),
            ("", false),
            (" ", false),
            ("-a", false),
            ("a&b", false),
            ("a\nb", false),
            ("\u{e9}", false),
        ] {
            for body in [body(medium, "a"), body("a", medium)] {
                assert_eq!(Asked::of(&body).is_some(), is_one, "{body}");
            }
        }
        type Change = fn(&mut Value);
        let changes: [Change; 9] = [
            |body| body["more"] = Value::Null,
            |body| body["tuple"]["utm_term"] = "a".into(),
            |body| body["tuple"]["utm_source"] = "Creator".into(),
            |body| body["tuple"]["utm_medium"] = 1.into(),
            |body| body["tuple"] = json!([]),
            |body| body["signupId"] = "wls_A".into(),
            |body| body["signupId"] = json!(["wls_1"]),
            |body| *body = json!({ "signupId": "wls_1" }),
            |body| *body = Value::Null,
        ];
        for change in changes {
            let mut body = body("a", "b");
            change(&mut body);
            assert_eq!(Asked::of(&body), None, "{body}");
        }
    }

    #[test]
    fn a_link_is_made_with_the_code_of_the_signup_that_is_named() {
        let asked = Asked::of(&body("a", "b")).unwrap();
        let signup = |id: &str, code: Option<&str>| Signup {
            id: Some(id.to_owned()),
            code: code.map(str::to_owned),
            ..Signup::default()
        };
        assert_eq!(code(&asked, &signup("wls_1", Some(CODE))), Some(CODE));
        for other in [
            signup("wls_2", Some(CODE)),
            signup("wls_1", None),
            signup("wls_1", Some("wlr_1")),
            Signup::default(),
        ] {
            assert_eq!(code(&asked, &other), None);
        }
    }
}
