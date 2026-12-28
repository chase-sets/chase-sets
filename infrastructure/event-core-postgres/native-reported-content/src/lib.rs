//! `contracts/event-core/public-event-payloads/platform-operations.ts`: the
//! closed readers of an operator's recorded moderation action and of a Listing
//! Removal Directive, which every consumer of either fact calls first. A
//! refusal is a throw in the incumbent, so it quarantines the stream on both
//! sides.
use serde_json::{Map, Value};

/// Why a record was not read.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Unread {
    /// The incumbent's reader throws.
    Refused,
    /// A time this port does not evaluate.
    Time,
}

/// Actions whose audit must state the operator's reason.
const NOTED_ACTIONS: [&str; 4] = [
    "withdraw-review",
    "redact-review-feedback",
    "withdraw-review-reply",
    "redact-profile-display-name",
];

/// An operator's recorded action and the queue status it sets.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Action {
    pub action_id: String,
    pub target_type: String,
    pub target_id: String,
    pub action: String,
    pub status: &'static str,
    pub note: Option<String>,
    pub operator: Option<String>,
    pub recorded_at: String,
}

/// An operator's directive to remove a listing from sale. Its operator is read
/// and not kept: no consumer uses it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RemovalDirective {
    pub action_id: String,
    pub listing_id: String,
    pub directed_at: String,
}

fn refuse(refused: bool) -> Result<(), Unread> {
    if refused {
        Err(Unread::Refused)
    } else {
        Ok(())
    }
}

/// `String.prototype.trim`: Unicode White_Space without U+0085, plus U+FEFF.
fn trim(text: &str) -> &str {
    text.trim_matches(|c: char| (c.is_whitespace() && c != '\u{85}') || c == '\u{feff}')
}

fn days_in_month(year: u32, month: u32) -> u32 {
    match month {
        4 | 6 | 9 | 11 => 30,
        2 if year.is_multiple_of(4) && (!year.is_multiple_of(100) || year.is_multiple_of(400)) => {
            29
        }
        2 => 28,
        _ => 31,
    }
}

/// `parseStrictTypedUlid`: the prefix, then a canonical ULID.
pub fn strict_ulid(value: &str, prefix: &str) -> bool {
    let Some(body) = value
        .strip_prefix(prefix)
        .and_then(|rest| rest.strip_prefix('_'))
    else {
        return false;
    };
    body.len() == 26
        && body.as_bytes()[0] <= b'7'
        && body
            .bytes()
            .all(|b| b.is_ascii_digit() || (b.is_ascii_uppercase() && !b"ILOU".contains(&b)))
}

/// `parseListingId`: any id Marketplace can hold, many of which are not ULIDs.
pub fn listing_id(value: &str) -> bool {
    value.len() <= 1024
        && value.strip_prefix("lst_").is_some_and(|body| {
            !body.is_empty()
                && body
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"_:.,=|%-".contains(&b))
        })
}

/// `parseUserId`: any id Identity can hold, the named bootstrap administrator's
/// among them.
pub fn user_id(value: &str) -> bool {
    named(value, "usr_")
}

/// `parseAccountId`: any id Identity can hold, those of the system's and seeded
/// accounts among them.
pub fn account_id(value: &str) -> bool {
    named(value, "acc_")
}

/// `parseSupportRequestId`: any id Platform Operations can hold. That is a ULID, 26
/// lowercase hex characters for a request that a released stock reservation opened,
/// or a seed's name.
pub fn support_request_id(value: &str) -> bool {
    strict_ulid(value, "sup")
        || value.strip_prefix("sup_").is_some_and(|body| {
            let hex = |b: u8| b.is_ascii_digit() || (b'a'..=b'f').contains(&b);
            let seeded = |b: u8| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_';
            (body.len() == 26 && body.bytes().all(hex))
                || body
                    .strip_prefix("seed_")
                    .is_some_and(|name| (1..=128).contains(&name.len()) && name.bytes().all(seeded))
        })
}

fn named(value: &str, prefix: &str) -> bool {
    value.strip_prefix(prefix).is_some_and(|body| {
        (1..=128).contains(&body.len())
            && body
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"_-".contains(&b))
    })
}

/// The readers' timezone-bearing ISO instant: seconds, at most three fraction
/// digits, then `Z` or a `+hh:mm` offset, on a real calendar day. A year before
/// 1000 is not evaluated: the readers differ on the first century, and no
/// producer writes either.
pub fn instant(text: &str) -> Result<(), Unread> {
    let b = text.as_bytes();
    let digits = |from: usize, len: usize| {
        b.get(from..from + len)
            .filter(|part| part.iter().all(u8::is_ascii_digit))
            .map(|part| part.iter().fold(0u32, |n, d| n * 10 + u32::from(d - b'0')))
            .ok_or(Unread::Refused)
    };
    let mark = |at: usize, c: u8| refuse(b.get(at) != Some(&c));
    let year = digits(0, 4)?;
    let (month, day) = (digits(5, 2)?, digits(8, 2)?);
    let (hour, minute, second) = (digits(11, 2)?, digits(14, 2)?, digits(17, 2)?);
    for (at, c) in [(4, b'-'), (7, b'-'), (10, b'T'), (13, b':'), (16, b':')] {
        mark(at, c)?;
    }
    let mut at = 19;
    if b.get(at) == Some(&b'.') {
        let count = b[at + 1..]
            .iter()
            .take_while(|c| c.is_ascii_digit())
            .count();
        refuse(!(1..=3).contains(&count))?;
        at += 1 + count;
    }
    match b.get(at) {
        Some(b'Z') => refuse(b.len() != at + 1)?,
        Some(b'+' | b'-') => {
            mark(at + 3, b':')?;
            refuse(b.len() != at + 6 || digits(at + 1, 2)? > 23 || digits(at + 4, 2)? > 59)?;
        }
        _ => return Err(Unread::Refused),
    }
    refuse(!(1..=12).contains(&month) || hour > 23 || minute > 59 || second > 59)?;
    refuse(!(1..=days_in_month(year, month)).contains(&day))?;
    if year < 1000 {
        return Err(Unread::Time);
    }
    Ok(())
}

/// `platformOperationsReportedContentActionsByTargetType` with
/// `REPORTED_CONTENT_STATUS_BY_ACTION`: the status an action sets, `None` for
/// one its target does not accept.
pub fn action_status(target_type: &str, action: &str) -> Option<&'static str> {
    Some(match (target_type, action) {
        ("listing" | "review" | "account-profile", "dismiss") => "dismissed",
        ("listing" | "review", "contact-seller") => "seller-contact-requested",
        ("listing", "unlist") => "manually-unlisted",
        ("listing" | "review" | "account-profile", "escalate-account-suspension") => {
            "suspension-escalated"
        }
        ("review", "withdraw-review") => "review-withdrawn",
        ("review", "redact-review-feedback") => "review-feedback-redacted",
        ("review", "withdraw-review-reply") => "review-reply-withdrawn",
        ("account-profile", "contact-account") => "account-contact-requested",
        ("account-profile", "redact-profile-display-name") => "profile-display-name-redacted",
        _ => return None,
    })
}

/// `parsePlatformOperationsReportedContentActionRecordedPayload`.
pub fn action_recorded(data: &Map<String, Value>) -> Result<Action, Unread> {
    const KEYS: [&str; 7] = [
        "actionId",
        "targetType",
        "targetId",
        "action",
        "note",
        "operatorUserId",
        "recordedAt",
    ];
    refuse(data.len() != KEYS.len() || KEYS.iter().any(|key| !data.contains_key(*key)))?;
    let text = |key: &str| data[key].as_str().ok_or(Unread::Refused);
    let nullable = |key: &str| match &data[key] {
        Value::Null => Ok(None),
        Value::String(text) => Ok(Some(text.as_str())),
        _ => Err(Unread::Refused),
    };
    let unpadded = |text: &str| !text.is_empty() && trim(text) == text;

    let action_id = text("actionId")?;
    refuse(!strict_ulid(action_id, "rca"))?;
    let (target_type, target_id) = (text("targetType")?, text("targetId")?);
    refuse(!unpadded(target_id))?;
    refuse(target_type == "account-profile" && !account_id(target_id))?;
    let action = text("action")?;
    // No target of another type accepts any action.
    let status = action_status(target_type, action).ok_or(Unread::Refused)?;
    let note = nullable("note")?;
    refuse(NOTED_ACTIONS.contains(&action) && note.is_none_or(|note| trim(note).is_empty()))?;
    let operator = nullable("operatorUserId")?;
    refuse(operator.is_some_and(|operator| !unpadded(operator)))?;
    let recorded_at = text("recordedAt")?;
    instant(recorded_at)?;
    Ok(Action {
        action_id: action_id.to_owned(),
        target_type: target_type.to_owned(),
        target_id: target_id.to_owned(),
        action: action.to_owned(),
        status,
        note: note.map(str::to_owned),
        operator: operator.map(str::to_owned),
        recorded_at: recorded_at.to_owned(),
    })
}

/// `parsePlatformOperationsListingRemovalDirectedPayload`.
pub fn listing_removal_directed(data: &Map<String, Value>) -> Result<RemovalDirective, Unread> {
    const KEYS: [&str; 4] = ["actionId", "listingId", "operatorUserId", "directedAt"];
    refuse(data.len() != KEYS.len() || KEYS.iter().any(|key| !data.contains_key(*key)))?;
    let id = |key: &str, reads: fn(&str) -> bool| {
        data[key]
            .as_str()
            .filter(|text| reads(text))
            .ok_or(Unread::Refused)
    };
    let action_id = id("actionId", |text| strict_ulid(text, "rca"))?;
    let listing_id = id("listingId", listing_id)?;
    if !data["operatorUserId"].is_null() {
        id("operatorUserId", user_id)?;
    }
    // Last, so that a time this port does not evaluate hides no refusal.
    let directed_at = data["directedAt"].as_str().ok_or(Unread::Refused)?;
    instant(directed_at)?;
    Ok(RemovalDirective {
        action_id: action_id.to_owned(),
        listing_id: listing_id.to_owned(),
        directed_at: directed_at.to_owned(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const RCA: &str = "rca_01ARZ3NDEKTSV4RRFFQ69G5FAV";
    const ACC: &str = "acc_01ARZ3NDEKTSV4RRFFQ69G5FAV";

    fn audit(extra: Value) -> Map<String, Value> {
        let mut data = json!({
            "actionId": RCA,
            "targetType": "review",
            "targetId": "rvw_1",
            "action": "withdraw-review",
            "note": " spam ",
            "operatorUserId": "usr_1",
            "recordedAt": "2026-12-01T00:00:00.000Z",
        });
        for (key, value) in extra.as_object().unwrap() {
            data[key] = value.clone();
        }
        data.as_object().unwrap().clone()
    }

    #[test]
    fn a_record_is_read_as_it_was_written() {
        assert_eq!(
            action_recorded(&audit(json!({}))),
            Ok(Action {
                action_id: RCA.into(),
                target_type: "review".into(),
                target_id: "rvw_1".into(),
                action: "withdraw-review".into(),
                status: "review-withdrawn",
                note: Some(" spam ".into()),
                operator: Some("usr_1".into()),
                recorded_at: "2026-12-01T00:00:00.000Z".into(),
            })
        );
        for read in [
            json!({"operatorUserId": null}),
            json!({"action": "dismiss", "note": null}),
            json!({"action": "contact-seller", "note": "  "}),
            json!({"targetType": "listing", "action": "unlist", "note": null}),
            json!({"targetType": "account-profile", "targetId": ACC, "action": "redact-profile-display-name"}),
            json!({"targetType": "account-profile", "targetId": "acc_platform_admin", "action": "dismiss"}),
            json!({"recordedAt": "2024-02-29T23:59:59+05:30"}),
            json!({"recordedAt": "2000-02-29T00:00:00Z"}),
            // `trim` keeps U+0085, which Rust counts as whitespace.
            json!({"targetId": "\u{85}"}),
        ] {
            assert!(action_recorded(&audit(read.clone())).is_ok(), "{read}");
        }
    }

    #[test]
    fn the_record_is_closed() {
        for refused in [
            json!({"extra": null}),
            json!({"actionId": "rca_1"}),
            json!({"actionId": ACC}),
            json!({"actionId": 1}),
            json!({"targetType": "offer"}),
            json!({"targetType": "toString", "action": "dismiss"}),
            json!({"targetId": ""}),
            json!({"targetId": " rvw_1"}),
            json!({"targetId": null}),
            json!({"targetType": "account-profile", "targetId": "acc_", "action": "dismiss"}),
            json!({"targetType": "account-profile", "targetId": "usr_1", "action": "dismiss"}),
            json!({"targetType": "account-profile", "targetId": "acc_a.b", "action": "dismiss"}),
            json!({"action": "unlist"}),
            json!({"action": null}),
            json!({"note": null}),
            json!({"note": "\u{feff}\n"}),
            json!({"note": 1}),
            json!({"action": "dismiss", "note": false}),
            json!({"operatorUserId": ""}),
            json!({"operatorUserId": "usr_1 "}),
            json!({"operatorUserId": 1}),
            json!({"recordedAt": null}),
            json!({"recordedAt": "2026-12-01"}),
            json!({"recordedAt": "2026-02-30T00:00:00Z"}),
            json!({"recordedAt": "2023-02-29T00:00:00Z"}),
            json!({"recordedAt": "2100-02-29T00:00:00Z"}),
            json!({"recordedAt": "2026-04-31T00:00:00Z"}),
            json!({"recordedAt": "2026-12-01T00:00:00"}),
            json!({"recordedAt": "2026-12-01T00:00:00.1234Z"}),
            json!({"recordedAt": "2026-12-01T00:00:60Z"}),
            json!({"recordedAt": "2026-12-01T00:00:00+24:00"}),
        ] {
            assert_eq!(
                action_recorded(&audit(refused.clone())),
                Err(Unread::Refused),
                "{refused}"
            );
        }
        for key in audit(json!({})).keys() {
            let mut missing = audit(json!({}));
            missing.remove(key);
            assert_eq!(action_recorded(&missing), Err(Unread::Refused), "{key}");
        }
        assert_eq!(
            action_recorded(&audit(json!({"recordedAt": "0999-12-31T00:00:00Z"}))),
            Err(Unread::Time)
        );
    }

    #[test]
    fn a_removal_directive_is_closed_and_takes_every_listing_and_operator() {
        const LST: &str = "lst_01ARZ3NDEKTSV4RRFFQ69G5FAV";
        let directive = |extra: Value| {
            let mut data = json!({
                "actionId": RCA,
                "listingId": LST,
                "operatorUserId": "usr_01ARZ3NDEKTSV4RRFFQ69G5FAV",
                "directedAt": "2026-12-01T00:00:00+05:30",
            });
            for (key, value) in extra.as_object().unwrap() {
                data[key] = value.clone();
            }
            listing_removal_directed(data.as_object().unwrap())
        };
        for read in [json!({}), json!({"operatorUserId": null})] {
            assert_eq!(
                directive(read),
                Ok(RemovalDirective {
                    action_id: RCA.into(),
                    listing_id: LST.into(),
                    directed_at: "2026-12-01T00:00:00+05:30".into(),
                })
            );
        }
        // Ids that no ULID mint made, up to the longest each reader takes.
        for listing in [
            "lst_f46cffe263134fbdaa36159b52f24c09",
            "lst_slc_chk_01_sll-2",
            "lst_a:b.c,d=e|f%20",
            &format!("lst_{}", "a".repeat(1020)),
        ] {
            let read = directive(json!({"listingId": listing}));
            assert_eq!(read.map(|read| read.listing_id).as_deref(), Ok(listing));
        }
        for operator in ["usr_platform_admin", &format!("usr_{}", "a".repeat(128))] {
            assert!(directive(json!({"operatorUserId": operator})).is_ok());
        }
        for refused in [
            json!({"extra": null}),
            json!({"actionId": LST}),
            json!({"actionId": null}),
            json!({"actionId": "rca_f46cffe263134fbdaa36159b52f24c09"}),
            json!({"listingId": ""}),
            json!({"listingId": "lst_"}),
            json!({"listingId": "lst"}),
            json!({"listingId": RCA}),
            json!({"listingId": "LST_1"}),
            json!({"listingId": " lst_1"}),
            json!({"listingId": "lst_1\n"}),
            json!({"listingId": "lst_1 2"}),
            json!({"listingId": "lst_1/2"}),
            json!({"listingId": "lst_\u{e9}"}),
            json!({"listingId": format!("lst_{}", "a".repeat(1021))}),
            json!({"listingId": 1}),
            json!({"operatorUserId": ""}),
            json!({"operatorUserId": "usr_"}),
            json!({"operatorUserId": ACC}),
            json!({"operatorUserId": "usr_1:2"}),
            json!({"operatorUserId": "usr_1 "}),
            json!({"operatorUserId": format!("usr_{}", "a".repeat(129))}),
            json!({"operatorUserId": 1}),
            json!({"directedAt": null}),
            json!({"directedAt": "2026-12-01"}),
            json!({"directedAt": "2026-02-30T00:00:00Z"}),
            // A refusal comes before a time that is not evaluated.
            json!({"directedAt": "0999-12-31T00:00:00Z", "listingId": "lst_"}),
        ] {
            assert_eq!(
                directive(refused.clone()),
                Err(Unread::Refused),
                "{refused}"
            );
        }
        assert_eq!(
            directive(json!({"directedAt": "0999-12-31T00:00:00Z"})),
            Err(Unread::Time)
        );
        for key in ["actionId", "listingId", "operatorUserId", "directedAt"] {
            let mut missing = json!({
                "actionId": RCA, "listingId": LST, "operatorUserId": null,
                "directedAt": "2026-12-01T00:00:00Z",
            });
            missing.as_object_mut().unwrap().remove(key);
            assert_eq!(
                listing_removal_directed(missing.as_object().unwrap()),
                Err(Unread::Refused),
                "{key}"
            );
        }
    }

    #[test]
    fn a_support_request_id_is_any_that_platform_operations_can_hold() {
        let seeded = |name: &str| format!("sup_seed_{name}");
        for read in [
            "sup_01ARZ3NDEKTSV4RRFFQ69G5FAV".to_owned(),
            "sup_7ZZZZZZZZZZZZZZZZZZZZZZZZZ".to_owned(),
            format!("sup_{}", "0123456789abcdef0123456789"),
            format!("sup_{}", "f".repeat(26)),
            seeded("a"),
            seeded("_case_1"),
            seeded(&"z".repeat(128)),
        ] {
            assert!(support_request_id(&read), "{read}");
        }
        for refused in [
            String::new(),
            "sup_".to_owned(),
            "sup_1".to_owned(),
            "acc_01ARZ3NDEKTSV4RRFFQ69G5FAV".to_owned(),
            "sup_8ZZZZZZZZZZZZZZZZZZZZZZZZZ".to_owned(),
            format!("sup_{}", "f".repeat(25)),
            format!("sup_{}", "f".repeat(27)),
            format!("sup_{}g", "f".repeat(25)),
            format!("sup_{}F", "f".repeat(25)),
            format!("sup_{}\n", "f".repeat(26)),
            format!(" sup_{}", "f".repeat(26)),
            seeded(""),
            seeded("Case"),
            seeded("a-b"),
            seeded("a\n"),
            seeded("\u{e9}"),
            seeded(&"z".repeat(129)),
        ] {
            assert!(!support_request_id(&refused), "{refused}");
        }
    }

    /// The contract text this port follows, by FNV-1a hash.
    #[test]
    fn the_reader_is_the_contracts() {
        for (text, from, to, pin) in [
            (
                include_str!(
                    "../../../../contracts/event-core/public-event-payloads/platform-operations.ts"
                ),
                "export const platformOperationsReportedContentActionsByTargetType",
                "export type PlatformOperationsListingRemovalDirectedPayload",
                0x433a_e0c4_0fa2_ffdb_u64,
            ),
            (
                include_str!(
                    "../../../../contracts/event-core/public-event-payloads/platform-operations.ts"
                ),
                "export type PlatformOperationsListingRemovalDirectedPayload",
                "export type PlatformOperationsRiskAlertActionRecordedPayload",
                0x3c24_af51_ff0b_2f39,
            ),
            (
                include_str!("../../../../contracts/primitives/typed-ids.ts"),
                "export function parseStrictTypedUlid",
                "export type EventId",
                0x0c75_33ce_1e42_af09,
            ),
            (
                include_str!("../../../../contracts/primitives/typed-ids.ts"),
                "export function parseListingId",
                "\n/** Reads any User id",
                0x7202_2ea5_416f_3d36,
            ),
            (
                include_str!("../../../../contracts/primitives/typed-ids.ts"),
                "export function parseUserId",
                "\n}\n",
                0xf687_d5f8_1981_ad69,
            ),
            (
                include_str!("../../../../contracts/primitives/typed-ids.ts"),
                "export function parseAccountId",
                "\n}\n",
                0x5e94_bbaf_df80_4b51,
            ),
            (
                include_str!("../../../../contracts/primitives/typed-ids.ts"),
                "export function parseSupportRequestId",
                "\n}\n",
                0xb8f4_3e48_aa69_7ba7,
            ),
        ] {
            let start = text.find(from).unwrap();
            let end = start + text[start..].find(to).unwrap();
            let hash = text[start..end]
                .bytes()
                .filter(|b| *b != b'\r')
                .fold(0xcbf2_9ce4_8422_2325_u64, |hash, byte| {
                    (hash ^ u64::from(byte)).wrapping_mul(0x0100_0000_01b3)
                });
            assert_eq!(hash, pin, "{from} changed: port it, then pin {hash:#018x}");
        }
    }
}
