//! A picture that somebody at a facility takes of what arrived: `POST /evidence` of `createReturnIntakeRoutes`
//! and `storeReturnIntakeEvidence` of `evidence.ts`. What is kept is drawn anew, a private object of the
//! bucket, and nobody is told of it before it is there.

use crate::{evidence, returns, taking::RETENTION_DAYS};
use chase_sets_api_mounts::{
    Answer, Call, Failed, Hosted,
    form::{Entry, File, Form},
    text_of,
};
use chase_sets_event_store::{create_id, now, room::makes};
use chase_sets_object_storage::{Bucket, Private};
use chase_sets_picture_maker::Maker;
use chase_sets_projection_runner::{
    js,
    time::{self, Parsed},
};
use chase_sets_support_evidence_pictures::{Drawn, Kind, MOST, Pictures, Refusal};
use http::StatusCode;
use serde_json::json;
use std::path::PathBuf;

/// The program that draws a picture, and the libvips it does so with, as for the photos of a listing.
pub const MAKER: &str = "NATIVE_LISTING_PICTURE_MAKER";
pub const LIBRARY: &str = "NATIVE_LISTING_PICTURE_LIBRARY";

/// The most bytes of a form beside its picture.
const LARGEST_WORDS: usize = 1024 * 1024;
/// The most bytes of one form. A larger one is the TypeScript API's, and so is one that does not say how
/// large it is.
pub const LARGEST_FORM: usize = MOST + LARGEST_WORDS;

/// `defaultReturnIntakeEvidenceSecurityScanner`: what it looks for, and in how many bytes.
pub const SCANNED: &str = "EICAR-STANDARD-ANTIVIRUS-TEST-FILE";
pub const LOOKED_AT: usize = 4096;

pub const NO_PICTURE: &str = "Facility and evidence file are required.";
/// A refusal: its code and its words.
pub type Told = (&'static str, &'static str);
const UNAVAILABLE: &str = "storage-unavailable";
pub const OTHER_TYPE: Told = (
    "invalid-content-type",
    "Evidence must be a JPEG, PNG, or WebP image.",
);
pub const SIZE: Told = (
    "too-large",
    "Evidence must be non-empty and no larger than 10 MB.",
);
pub const MISMATCH: Told = (
    "invalid-content",
    "Evidence content does not match its declared image type.",
);
pub const REJECTED: Told = (
    "security-rejected",
    "Evidence was rejected by the security scan.",
);
pub const NOT_NOW: Told = (
    UNAVAILABLE,
    "Intake evidence can't be processed right now. Try again later.",
);
pub const TOO_LARGE: Told = (
    "too-large",
    "This photo is too large to store. Take it again at a lower resolution.",
);
pub const MANY: Told = (
    "invalid-content",
    "This file holds more than one image, as 3D and animated photos can. Take it again as a single photo.",
);
pub const UNREADABLE: Told = (
    "invalid-content",
    "This photo can't be read as a JPEG, PNG, or WebP image. Take it again.",
);

/// What draws a picture, and where it is kept.
pub struct Keeping {
    pictures: Pictures,
    bucket: Bucket,
}

impl Keeping {
    /// None without a bucket the TypeScript API keeps pictures in too, or without the program.
    pub fn new(hosted: &Hosted) -> Option<Self> {
        let path = |name| hosted.setting(name).map(PathBuf::from);
        let maker = Maker::new(path(MAKER)?, path(LIBRARY)?)?;
        Some(Self {
            pictures: Pictures::new(maker),
            bucket: evidence::bucket(hosted)?.patient(),
        })
    }
}

/// `canonicalizationError`
pub fn told(refusal: Refusal) -> Told {
    match refusal {
        Refusal::Busy | Refusal::Unavailable => NOT_NOW,
        Refusal::DrawnTooLarge | Refusal::TooLarge | Refusal::TooManyPixels => TOO_LARGE,
        Refusal::Animated => MANY,
        Refusal::Unsupported | Refusal::Empty | Refusal::Mismatch | Refusal::Undecodable => {
            UNREADABLE
        }
    }
}

/// `refusalResponse`
fn refused((code, words): Told) -> Answer {
    let status = match code {
        UNAVAILABLE => StatusCode::SERVICE_UNAVAILABLE,
        _ => StatusCode::BAD_REQUEST,
    };
    Answer::error(status, code, words)
}

/// `hasExpectedSignature`
fn begins_as(kind: Kind, body: &[u8]) -> bool {
    match kind {
        Kind::Jpeg => body.starts_with(b"\xff\xd8\xff"),
        Kind::Png => body.starts_with(b"\x89PNG\r\n\x1a\n"),
        Kind::Webp => body.starts_with(b"RIFF") && body.get(8..12) == Some(b"WEBP"),
    }
}

fn is_clean(body: &[u8]) -> bool {
    let start = &body[..body.len().min(LOOKED_AT)];
    let start = String::from_utf8_lossy(start).to_uppercase();
    !start.contains(SCANNED)
}

/// What is wrong with a file before anything of it is decoded.
fn checked(file: File<'_>) -> Result<Kind, Told> {
    let kind = Kind::of(js::trim(&file.kind())).ok_or(OTHER_TYPE)?;
    if file.bytes.is_empty() || file.bytes.len() > MOST {
        return Err(SIZE);
    }
    if !begins_as(kind, file.bytes) {
        return Err(MISMATCH);
    }
    is_clean(file.bytes).then_some(kind).ok_or(REJECTED)
}

/// A picture for a facility that is named. Nothing that is taken in names it yet.
pub async fn keep(keeping: Option<&Keeping>, call: Call) -> Result<Answer, Failed> {
    let Some(keeping) = keeping else {
        return Ok(Answer::relayed());
    };
    if !keeping.pictures.is_certified().await {
        return Ok(Answer::relayed());
    }
    let form_kind = text_of(&call.headers, "content-type").unwrap_or_default();
    let form = match call.body.read_files(LARGEST_FORM).await {
        Ok(Some(form)) => form,
        Ok(None) => return Ok(Answer::relayed()),
        Err(refused) => return Ok(refused),
    };
    let form = match Form::read_within(&form_kind, &form, LARGEST_WORDS) {
        Some(Some(form)) => form,
        // It says more than this host copies.
        Some(None) => return Ok(Answer::relayed()),
        None => return Ok(returns::invalid(NO_PICTURE)),
    };
    let facility = form.text("facilityId");
    let facility = js::trim(&facility);
    let file = match form.get("evidence") {
        Some(Entry::File(file)) if !facility.is_empty() => file,
        _ => return Ok(returns::invalid(NO_PICTURE)),
    };
    let uploaded = now();
    let kind = match checked(file) {
        Ok(kind) => kind,
        Err(told) => return Ok(refused(told)),
    };
    makes(MOST).await?;
    let drawn = match keeping.pictures.draw(file.bytes, kind.name()).await {
        Ok(drawn) => drawn,
        // Nothing was kept, and the TypeScript API may have a program that answers.
        Err(Refusal::Unavailable) => return Ok(Answer::relayed()),
        Err(refusal) => return Ok(refused(told(refusal))),
    };
    let attachment = kept(&keeping.bucket, facility, &uploaded, &drawn).await?;
    let mut answer = Answer::ok(json!({ "attachment": attachment }));
    answer.status = StatusCode::CREATED;
    Ok(answer)
}

async fn kept(
    bucket: &Bucket,
    facility: &str,
    uploaded: &str,
    drawn: &Drawn,
) -> Result<serde_json::Value, Failed> {
    let id = create_id("rie");
    let (kind, digest) = (drawn.kind, &drawn.sha256);
    let key = evidence::key(facility, &id, digest, kind.ending());
    let until = until(uploaded)?;
    let object = Private {
        key: &key,
        bytes: &drawn.bytes,
        content_type: kind.name(),
    };
    bucket.put_private(object).await.map_err(evidence::failed)?;
    Ok(json!({
        "attachmentId": id,
        "storageKey": key,
        "contentType": kind.name(),
        "byteSize": drawn.bytes.len(),
        "sha256": digest,
        "uploadedAt": uploaded,
        "retentionUntil": until,
        "securityScanStatus": "clean",
    }))
}

/// The day it is kept for.
fn until(uploaded: &str) -> Result<String, Failed> {
    let until = match time::parse(uploaded) {
        Parsed::Ms(ms) => time::iso(time::add_days(ms, RETENTION_DAYS)),
        _ => None,
    };
    until.ok_or_else(|| Failed("the time of a picture could not be read".into()))
}
#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_picture_begins_as_what_it_is_said_to_be() {
        let webp = b"RIFF\x04\0\0\0WEBPVP8 ";
        let all: [(Kind, &[u8]); 3] = [
            (Kind::Jpeg, b"\xff\xd8\xff\xe0"),
            (Kind::Png, b"\x89PNG\r\n\x1a\n\0"),
            (Kind::Webp, webp),
        ];
        for (kind, _) in all {
            for (other, body) in all {
                assert_eq!(begins_as(kind, body), kind == other, "{kind:?} {other:?}");
            }
            assert!(!begins_as(kind, b"RIFF"));
        }
    }

    #[test]
    fn only_the_start_of_a_file_is_scanned() {
        let sample = SCANNED.to_lowercase();
        let after = |gap: usize| [vec![b'.'; gap], sample.clone().into_bytes()].concat();
        assert!(!is_clean(&after(0)));
        assert!(!is_clean(&after(LOOKED_AT - SCANNED.len())));
        assert!(is_clean(&after(LOOKED_AT - SCANNED.len() + 1)));
        assert!(is_clean(b""));
    }

    #[test]
    fn a_file_is_looked_at_before_it_is_drawn() {
        let png = b"\x89PNG\r\n\x1a\n";
        let bad = [&png[..], SCANNED.as_bytes()].concat();
        let long = [&png[..], &vec![0; MOST]].concat();
        for (kind, body, told) in [
            (" Image/PNG ", &png[..], Ok(Kind::Png)),
            ("image/gif", &png[..], Err(OTHER_TYPE)),
            ("image/png; a=b", &png[..], Err(OTHER_TYPE)),
            ("image/png", b"", Err(SIZE)),
            ("image/png", &long, Err(SIZE)),
            ("image/jpeg", &png[..], Err(MISMATCH)),
            ("image/png", &bad, Err(REJECTED)),
        ] {
            let form = [
                format!("--b\r\nContent-Disposition: form-data; name=\"evidence\"; filename=\"\"\r\nContent-Type: {kind}\r\n\r\n").as_bytes(),
                body,
                b"\r\n--b--\r\n",
            ]
            .concat();
            let form = Form::read("multipart/form-data; boundary=b", &form).unwrap();
            let Some(Entry::File(file)) = form.get("evidence") else {
                panic!("a file without a name is a file");
            };
            assert_eq!(checked(file), told, "{kind}");
        }
    }

    #[test]
    fn a_refusal_says_whether_to_come_back() {
        for refusal in Refusal::ALL {
            let answer = refused(told(refusal));
            let is_later = matches!(refusal, Refusal::Busy | Refusal::Unavailable);
            let status = if is_later { 503 } else { 400 };
            assert_eq!(answer.status.as_u16(), status, "{refusal:?}");
        }
    }

    #[test]
    fn a_picture_is_kept_for_a_year_of_days() {
        let until = until("2027-03-01T10:00:00.001Z").unwrap();
        assert_eq!(until, "2028-02-29T10:00:00.001Z");
    }
}
