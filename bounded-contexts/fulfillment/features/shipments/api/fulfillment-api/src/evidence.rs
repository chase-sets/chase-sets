//! The pictures a facility keeps of what it took in: `evidence.ts` of `return-shipments`. A new one is kept
//! in `evidence_upload.rs`. They are private objects of the bucket the TypeScript API keeps them in.

use crate::{
    intake::{Stop, asked, thrown},
    returns, text,
};
use chase_sets_api_mounts::{
    Answer, Call, Failed, File, Hosted, Setting,
    rows::{Bind, all, unread},
};
use chase_sets_event_store::{Pool, now, room::makes};
use chase_sets_object_storage::{Bucket, Fault, Object, Settings};
use chase_sets_projection_runner::{
    js,
    time::{self, Parsed},
};
use http::{HeaderName, HeaderValue, StatusCode, header};
use serde_json::Value;
use sha2::{Digest, Sha256};

const KIND: &str = "MARKETPLACE_LISTING_PHOTO_STORAGE_KIND";
const BUCKET: &str = "MARKETPLACE_LISTING_PHOTO_S3_BUCKET";
const REGION: &str = "MARKETPLACE_LISTING_PHOTO_S3_REGION";
const ENDPOINT: &str = "MARKETPLACE_LISTING_PHOTO_S3_ENDPOINT";
const KEY_ID: &str = "MARKETPLACE_LISTING_PHOTO_S3_ACCESS_KEY_ID";
const SECRET: &str = "MARKETPLACE_LISTING_PHOTO_S3_SECRET_ACCESS_KEY";
const PATH_STYLE: &str = "MARKETPLACE_LISTING_PHOTO_S3_FORCE_PATH_STYLE";

const fn setting(name: &'static str) -> Setting {
    Setting {
        name,
        is_needed: false,
    }
}

/// Where the pictures are. Without a bucket, the TypeScript API answers what needs one.
pub const SETTINGS: [Setting; 7] = [
    setting(KIND),
    setting(BUCKET),
    setting(REGION),
    setting(ENDPOINT),
    setting(KEY_ID),
    setting(SECRET),
    setting(PATH_STYLE),
];

/// `RETURN_INTAKE_EVIDENCE_MAX_BYTES`
pub const MOST: usize = 10 * 1024 * 1024;
/// `contentTypeExtensions`
pub const KINDS: [(&str, &str); 3] = [
    ("image/jpeg", "jpg"),
    ("image/png", "png"),
    ("image/webp", "webp"),
];

pub const ELSEWHERE: &str = "Evidence does not belong to this facility intake.";
pub const MISSING: &str = "Evidence object was not found.";
pub const ALTERED: &str = "Evidence object does not match its audited metadata.";
pub const NOT_FOUND: &str = "Evidence was not found.";
pub const EXPIRED: &str = "Evidence retention has expired.";

/// `getReturnIntakeEvidenceReference`
const REFERENCE: &str = "\
SELECT evidence->>'storageKey' AS storage_key,
       evidence->>'contentType' AS content_type,
       evidence->>'retentionUntil' AS retention_until
FROM (
  SELECT jsonb_array_elements(facility_intake->'evidence') AS evidence
  FROM fulfillment_return_shipment_operator_pages
  WHERE facility_id = $2 AND facility_intake IS NOT NULL
  UNION ALL
  SELECT jsonb_array_elements(evidence) AS evidence
  FROM fulfillment_unidentified_return_package_pages
  WHERE facility_id = $2
) attachments
WHERE evidence->>'attachmentId' = $1
LIMIT 1";

/// The bucket, where the TypeScript API keeps pictures in one and this host can use it.
pub fn bucket(hosted: &Hosted) -> Option<Bucket> {
    let of = |name| hosted.setting(name);
    let path_style = match of(PATH_STYLE).map(str::to_ascii_lowercase).as_deref() {
        None | Some("0" | "false" | "no" | "off") => false,
        Some("1" | "true" | "yes" | "on") => true,
        Some(_) => return None,
    };
    if of(KIND) != Some("s3") {
        return None;
    }
    Bucket::new(Settings {
        bucket: of(BUCKET)?,
        region: of(REGION)?,
        endpoint: of(ENDPOINT),
        access_key_id: of(KEY_ID)?,
        secret_access_key: of(SECRET)?,
        path_style,
    })
}

pub fn failed(fault: Fault) -> Failed {
    Failed(format!("the pictures of a facility: {}", fault.code()))
}

/// What a body says of a picture that was kept before.
#[derive(Debug, PartialEq)]
struct Picture<'a> {
    key: String,
    kind: &'static str,
    digest: &'a str,
    /// None for what no object can be as long as.
    length: Option<usize>,
}

/// `evidenceStorageKey`
pub fn key(facility: &str, id: &str, digest: &str, ending: &str) -> String {
    let segment = segment(facility);
    format!("return-intake/{segment}/{id}/{digest}.{ending}")
}

/// `facilityStorageSegment`
fn segment(facility: &str) -> String {
    let mut segment = String::new();
    for letter in js::trim(facility).chars() {
        if letter.is_ascii_alphanumeric() || matches!(letter, '_' | '-') {
            segment.push(letter);
        } else {
            // One for each half of a pair, as the pattern without a flag replaces it.
            segment.extend(std::iter::repeat_n('_', letter.len_utf16()));
        }
    }
    segment
}

impl<'a> Picture<'a> {
    fn of(facility: &str, said: &'a Value) -> Result<Self, Stop> {
        if said.is_null() {
            return Err(thrown().into());
        }
        let of = |name: &str| said.get(name).and_then(Value::as_str);
        let known = |(kind, _): &&(&str, &str)| Some(*kind) == of("contentType");
        let named = (of("attachmentId"), of("sha256"), KINDS.iter().find(known));
        let (Some(id), Some(digest), Some((kind, ending))) = named else {
            return Err(Stop::Told(ELSEWHERE));
        };
        let key = key(facility, id, digest, ending);
        asked(of("storageKey") == Some(&key), ELSEWHERE)?;
        // No other key was ever used.
        let is_plain = |part: &str| {
            let is_odd = |letter: char| !letter.is_ascii_alphanumeric() && letter != '_';
            !part.is_empty() && !part.contains(is_odd)
        };
        asked(
            !segment(facility).is_empty() && is_plain(id) && is_plain(digest),
            MISSING,
        )?;
        let length = said.get("byteSize").and_then(Value::as_f64);
        let length = length.filter(|length| length.fract() == 0.0 && *length > 0.0);
        Ok(Self {
            key,
            kind,
            digest,
            length: length.map(|length| length as usize),
        })
    }

    /// No more than this is read of the object.
    fn most(&self) -> usize {
        self.length.map_or(MOST, |length| length.min(MOST))
    }

    fn is(&self, object: &Object) -> bool {
        let kind = object.content_type.as_deref();
        let bytes = object.bytes.as_deref();
        kind.is_none_or(|kind| kind == self.kind)
            && bytes.is_some_and(|bytes| {
                Some(bytes.len()) == self.length && digest(bytes) == self.digest
            })
    }
}

fn digest(bytes: &[u8]) -> String {
    let digest = Sha256::digest(bytes);
    digest.iter().map(|byte| format!("{byte:02x}")).collect()
}

/// `verifyStoredReturnIntakeEvidence`. One object after another, so that no more than one is held.
pub async fn verify(bucket: &Bucket, facility: &str, evidence: &[Value]) -> Result<(), Stop> {
    let pictures = evidence.iter().map(|said| Picture::of(facility, said));
    let pictures = pictures.collect::<Result<Vec<_>, _>>()?;
    let Some(most) = pictures.iter().map(Picture::most).max() else {
        return Ok(());
    };
    makes(most).await?;
    for (at, picture) in pictures.iter().enumerate() {
        if pictures[..at].contains(picture) {
            continue;
        }
        let object = bucket.object(&picture.key, picture.most()).await;
        let object = object.map_err(failed)?.ok_or(Stop::Told(MISSING))?;
        asked(picture.is(&object), ALTERED)?;
    }
    Ok(())
}

/// One picture of a parcel, for whoever works at the facility that took it in.
pub async fn picture(db: &Pool, bucket: Option<&Bucket>, call: Call) -> Result<Answer, Failed> {
    let Some(bucket) = bucket else {
        return Ok(Answer::relayed());
    };
    let facility = returns::asked(&call.query, "facilityId");
    if facility.is_empty() {
        return Ok(returns::invalid(returns::NO_FACILITY));
    }
    let of = [call.params.get("attachmentId"), facility].map(Bind::Text);
    let none = || Ok(Answer::error(StatusCode::NOT_FOUND, "not_found", NOT_FOUND));
    let found = all(db, REFERENCE, &of).await?;
    let Some(reference) = found.first() else {
        return none();
    };
    // A time that is none has not passed.
    let until = reference.get("retention_until").and_then(Value::as_str);
    let has_passed = match (until.map(time::parse), time::parse(&now())) {
        (Some(Parsed::Ms(until)), Parsed::Ms(now)) => until <= now,
        (Some(Parsed::Unknown), _) => return Err(unread()),
        _ => false,
    };
    if has_passed {
        let status = StatusCode::GONE;
        return Ok(Answer::error(status, "evidence_expired", EXPIRED));
    }
    let (key, kind) = (
        text(reference, "storage_key")?,
        text(reference, "content_type")?,
    );
    let (kind, _) = KINDS
        .iter()
        .find(|(known, _)| *known == kind)
        .ok_or_else(unread)?;
    makes(MOST).await?;
    let Some(object) = bucket.object(key, MOST).await.map_err(failed)? else {
        return none();
    };
    let bytes = object.bytes.ok_or_else(|| failed(Fault::Invalid))?;
    let mut answer = Answer::file(File::shown(kind, bytes));
    answer.headers = shown().into();
    Ok(answer)
}

/// A picture is for whoever asked for it. The host adds that nothing in it may run.
fn shown() -> [(HeaderName, HeaderValue); 2] {
    [
        (header::CACHE_CONTROL, "private, no-store"),
        (header::X_CONTENT_TYPE_OPTIONS, "nosniff"),
    ]
    .map(|(name, value)| (name, HeaderValue::from_static(value)))
}

#[cfg(test)]
mod tests {
    use super::*;
    use chase_sets_api_mounts::Limits;
    use serde_json::json;
    use std::{sync::Arc, time::Duration};

    const DIGEST: &str = "ca978112ca1bbdcafac231b39a23dc4da786eff8147c4e72b9807785afee48bb";

    fn said(change: Value) -> Value {
        let mut said = json!({
            "attachmentId": "rie_1",
            "storageKey": format!("return-intake/fac_a_b/rie_1/{DIGEST}.png"),
            "contentType": "image/png",
            "byteSize": 1,
            "sha256": DIGEST,
        });
        let change = change.as_object().unwrap().clone();
        said.as_object_mut().unwrap().extend(change);
        said
    }

    #[test]
    fn a_picture_is_kept_under_its_facility_its_id_and_its_digest() {
        let good = said(json!({}));
        let picture = Picture::of(" fac_a b\n", &good).unwrap();
        assert_eq!((picture.kind, picture.length), ("image/png", Some(1)));
        for (facility, change, words) in [
            ("fac_a_c", json!({}), ELSEWHERE),
            ("fac_a b", json!({ "attachmentId": "rie_2" }), ELSEWHERE),
            ("fac_a b", json!({ "attachmentId": 1 }), ELSEWHERE),
            ("fac_a b", json!({ "contentType": "image/gif" }), ELSEWHERE),
            ("fac_a b", json!({ "contentType": "image/jpeg" }), ELSEWHERE),
            ("fac_a b", json!({ "storageKey": null }), ELSEWHERE),
            (
                "fac_a b",
                json!({ "attachmentId": "..", "storageKey": format!("return-intake/fac_a_b/../{DIGEST}.png") }),
                MISSING,
            ),
            (
                " ",
                json!({ "storageKey": format!("return-intake//rie_1/{DIGEST}.png") }),
                MISSING,
            ),
        ] {
            let told = said(change);
            assert_eq!(Picture::of(facility, &told), Err(Stop::Told(words)));
        }
        assert_eq!(
            Picture::of("fac_a b", &Value::Null),
            Err(Stop::Failed(thrown()))
        );
        assert_eq!(
            Picture::of("fac_a b", &json!("rie_1")),
            Err(Stop::Told(ELSEWHERE))
        );
    }

    #[test]
    fn a_facility_is_named_in_a_key_by_what_every_store_takes() {
        assert_eq!(segment(" fac 1/\u{e9}\u{1f0cf}-_\n"), "fac_1____-_");
    }

    #[test]
    fn an_object_is_the_picture_that_was_kept() {
        let object = |kind: Option<&str>, bytes: Option<&str>| Object {
            content_type: kind.map(str::to_owned),
            bytes: bytes.map(|bytes| bytes.as_bytes().to_vec()),
        };
        assert_eq!(digest(b"a"), DIGEST);
        let picture = |length| Picture {
            key: String::new(),
            kind: "image/png",
            digest: DIGEST,
            length,
        };
        let one = picture(Some(1));
        assert!(one.is(&object(Some("image/png"), Some("a"))));
        assert!(one.is(&object(None, Some("a"))));
        assert!(!one.is(&object(Some("image/jpeg"), Some("a"))));
        assert!(!one.is(&object(None, Some("b"))));
        assert!(!one.is(&object(None, None)));
        assert!(!picture(Some(2)).is(&object(None, Some("a"))));
        assert!(!picture(None).is(&object(None, Some("a"))));
        for (length, most) in [
            (json!(5), 5),
            (json!(5.0), 5),
            (json!(1e300), MOST),
            (json!(1.5), MOST),
            (json!(0), MOST),
            (json!("5"), MOST),
        ] {
            let said = said(json!({ "byteSize": length }));
            assert_eq!(Picture::of("fac_a_b", &said).unwrap().most(), most);
        }
    }

    #[test]
    fn pictures_need_a_whole_bucket() {
        let whole = [
            (KIND, "s3"),
            (BUCKET, "pictures"),
            (REGION, "auto"),
            (KEY_ID, "id"),
            (SECRET, "secret"),
        ];
        let limits = chase_sets_event_store::Limits {
            connections: 1,
            idle: Duration::ZERO,
            wait: Duration::ZERO,
            idle_transaction: None,
        };
        // Nothing is asked of it.
        let pool = Pool::new("postgresql://nowhere.invalid/none", limits);
        let counting = Arc::new(Limits::new(pool));
        let is_one = |settings: &[(&'static str, &str)]| {
            let settings = settings
                .iter()
                .map(|(name, value)| (*name, (*value).into()));
            let hosted = Hosted::new([].into(), settings.collect(), counting.clone());
            bucket(&hosted).is_some()
        };
        assert!(is_one(&whole));
        assert!(!is_one(&[]));
        for (without, _) in whole {
            let rest = whole.into_iter().filter(|(name, _)| *name != without);
            let rest: Vec<_> = rest.collect();
            assert!(!is_one(&rest), "{without}");
        }
        for (name, value, is_so) in [
            (KIND, "filesystem", false),
            (PATH_STYLE, "Yes", true),
            (PATH_STYLE, "maybe", false),
            (ENDPOINT, "http://127.0.0.1:9000", true),
            (ENDPOINT, "http://pictures.test", false),
        ] {
            let mut settings = whole.to_vec();
            settings.retain(|(set, _)| *set != name);
            settings.push((name, value));
            assert_eq!(is_one(&settings), is_so, "{name} {value}");
        }
    }
}
