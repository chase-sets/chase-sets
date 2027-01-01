//! The pictures of a case: one of them as it is kept, and new ones before any evidence names them. The two
//! `attachments` routes of `support-requests/api/route.ts` that a case has, with `attachment-intake.ts`.
//!
//! What a picture is drawn from is never kept, and nothing is stored of an upload before all of its pictures
//! are drawn. Until then this host leaves it to the TypeScript API as it came where it has no room for it,
//! or nothing that draws.

use crate::{
    attachment_store::Storing,
    evidence_access::{self as access, Action, NO_CASE, NOBODY, Refused, UNAVAILABLE, Who},
    participants::is_id,
    saying::Maker,
    steps::{EVIDENCE, OPENED},
};
use chase_sets_api_mounts::{
    Answer, Body, Bytes, Call, Caller, Commits, File, Granted, Hosted,
    form::{Entry, Form},
    text_of,
};
use chase_sets_event_store::{
    Pool, Recorded,
    room::{changes_only_databases, makes},
};
use chase_sets_object_storage::Bucket;
use chase_sets_support_cleanup_locator_runner::operation::{MAX_COUNT, Owner, operation_id};
use chase_sets_support_evidence_pictures::{
    Drawn, Kind, MOST, Pictures, Refusal, bucket, pictures, sha256,
};
use http::{HeaderMap, HeaderName, HeaderValue, StatusCode, header};
use std::time::{Duration, Instant};

/// `SUPPORT_ATTACHMENT_OPERATION_HEADER`
pub const OPERATION: &str = "x-support-attachment-operation-id";
/// `SUPPORT_ATTACHMENT_INTAKE_MAX_BYTES`
pub const LARGEST: usize = MOST * MAX_COUNT + 64 * 1024;
/// The most bytes of a form beside its pictures.
const LARGEST_WORDS: usize = 1024 * 1024;
/// `SUPPORT_ATTACHMENT_INTAKE_DEADLINE_MS`
const ARRIVING: Duration = Duration::from_secs(30);
/// No picture is begun after this, whoever still waits for the answer.
const DRAWING: Duration = Duration::from_secs(40);

/// A refusal: its status, its code and its words.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct Told(pub StatusCode, pub &'static str, pub &'static str);

const fn bad(code: &'static str, words: &'static str) -> Told {
    Told(StatusCode::BAD_REQUEST, code, words)
}

pub const NO_OPERATION: Told = bad("invalid-operation-id", UNAVAILABLE);
pub const NO_LENGTH: Told = Told(
    StatusCode::LENGTH_REQUIRED,
    "content-length-required",
    UNAVAILABLE,
);
pub const OTHER_LENGTH: Told = bad("invalid-content-length", UNAVAILABLE);
pub const TOO_MUCH: Told = Told(
    StatusCode::PAYLOAD_TOO_LARGE,
    "intake-too-large",
    "Your photos are too large to send together. Choose up to 5 photos of 10 MB or smaller each.",
);
pub const TOO_MANY: Told = Told(
    StatusCode::PAYLOAD_TOO_LARGE,
    "too-many-files",
    "Choose no more than 5 photos.",
);
pub const TOO_SLOW: Told = Told(
    StatusCode::REQUEST_TIMEOUT,
    "intake-deadline",
    "Your photos took too long to arrive. Check your connection, then send them again.",
);
pub const NO_FORM: Told = bad("invalid-multipart", UNAVAILABLE);
pub const NO_PICTURES: Told = bad("invalid-content", UNAVAILABLE);
const OTHER_TYPE: &str = "A file isn't a JPEG, PNG or WebP photo, or its name says it is another type. Save it as one of those, or choose another photo.";
pub const UNSUPPORTED: Told = bad("invalid-content-type", OTHER_TYPE);
pub const MISMATCH: Told = bad("invalid-content", OTHER_TYPE);
pub const LARGE: Told = bad(
    "too-large",
    "A photo is over 10 MB. Save a smaller copy of it, or choose another photo.",
);
pub const LARGE_ONCE_DRAWN: Told = bad(
    "too-large",
    "A photo is over 10 MB once we convert it to store it. Save a smaller copy of it, or choose another photo.",
);
pub const PIXELS: Told = bad(
    "invalid-content",
    "A photo has too many pixels. The limit is 25 million. Take it again at a lower resolution, such as 12 MP, or choose another photo.",
);
pub const SEVERAL: Told = bad(
    "invalid-content",
    "A file holds more than one picture, as 3D and animated photos can. Take it again as a single photo, or choose another photo.",
);
pub const UNREADABLE: Told = bad(
    "invalid-content",
    "A photo is damaged or incomplete, so we can't open it. Take it again, or choose another photo.",
);
/// The upload of that name is somebody else's.
pub const OTHER_UPLOAD: Told = bad("operation-conflict", UNAVAILABLE);
/// The same upload may be sent again.
pub const NOT_NOW: Told = Told(
    StatusCode::SERVICE_UNAVAILABLE,
    "storage-unavailable",
    UNAVAILABLE,
);
pub const FAILED: Told = Told(
    StatusCode::SERVICE_UNAVAILABLE,
    "attachment_upload_failed",
    UNAVAILABLE,
);
const NO_PICTURE: Told = Told(StatusCode::NOT_FOUND, "not_found", "Attachment not found.");
const NOT_SHOWN: Told = Told(
    StatusCode::SERVICE_UNAVAILABLE,
    "evidence_unavailable",
    UNAVAILABLE,
);

impl Told {
    pub fn answer(self) -> Answer {
        Answer::error(self.0, self.1, self.2)
    }
}

/// Why no picture is kept or shown.
#[derive(Debug, PartialEq)]
pub enum Stop {
    Told(Answer),
    /// Nothing was stored, and the TypeScript API does it.
    Elsewhere,
}

impl From<Told> for Stop {
    fn from(told: Told) -> Self {
        Self::Told(told.answer())
    }
}

impl From<Refused> for Stop {
    fn from(refused: Refused) -> Self {
        Self::Told(refused.answer())
    }
}

/// What a handler that ended so answers.
pub fn answered(done: Result<Answer, Stop>) -> Answer {
    match done {
        Ok(answer) | Err(Stop::Told(answer)) => answer,
        Err(Stop::Elsewhere) => Answer::relayed(),
    }
}

/// A refusal that is told once what comes before it is stored. What goes elsewhere goes there now.
pub fn deferred<T>(done: Result<T, Stop>) -> Result<Result<T, Answer>, Stop> {
    match done {
        Ok(done) => Ok(Ok(done)),
        Err(Stop::Told(answer)) => Ok(Err(answer)),
        Err(Stop::Elsewhere) => Err(Stop::Elsewhere),
    }
}

/// Where pictures are kept, and what draws them.
pub struct Files {
    bucket: Option<Bucket>,
    pictures: Option<Pictures>,
}

impl Files {
    pub fn new(hosted: &Hosted) -> Self {
        Self {
            bucket: bucket(|name| hosted.setting(name)).map(Bucket::patient),
            pictures: pictures(|name| hosted.setting(name)),
        }
    }

    /// Whether this host can show one.
    pub fn shows(&self) -> bool {
        self.bucket.is_some()
    }

    /// Whether this host may take some.
    pub fn draws(&self) -> bool {
        self.shows() && self.pictures.is_some()
    }

    /// Both, where this host draws what the TypeScript API would.
    pub async fn taking(&self) -> Result<(&Pictures, &Bucket), Stop> {
        let both = self.pictures.as_ref().zip(self.bucket.as_ref());
        let (pictures, bucket) = both.ok_or(Stop::Elsewhere)?;
        match pictures.is_certified().await {
            true => Ok((pictures, bucket)),
            false => Err(Stop::Elsewhere),
        }
    }
}

/// A picture as evidence names it: `parseSupportEvidenceAttachmentReference`.
#[derive(Debug, Eq, PartialEq)]
struct Reference<'a> {
    id: &'a str,
    sha256: &'a str,
    kind: Kind,
}

impl<'a> Reference<'a> {
    fn of(text: &'a str) -> Option<Self> {
        let mut parts = text.strip_prefix("support-attachment:v1:")?.split(':');
        let (id, sha256, ending) = (parts.next()?, parts.next()?, parts.next()?);
        let of = id.strip_prefix("sea_")?;
        let is_id = !of.is_empty() && of.bytes().all(|byte| byte.is_ascii_alphanumeric());
        let is_digit = |byte: u8| matches!(byte, b'0'..=b'9' | b'a'..=b'f');
        let is_digest = sha256.len() == 64 && sha256.bytes().all(is_digit);
        let mut kinds = [Kind::Jpeg, Kind::Png, Kind::Webp].into_iter();
        let kind = kinds.find(|kind| kind.ending() == ending)?;
        (is_id && is_digest && parts.next().is_none()).then_some(Self { id, sha256, kind })
    }

    /// `attachmentStorageKey` of a case whose id needs no other letters.
    fn key(&self, case: &str) -> String {
        let Self { id, sha256, kind } = self;
        format!("support-evidence/{case}/{id}/{sha256}.{}", kind.ending())
    }
}

/// The first picture of this id that evidence of the case names.
fn named<'a>(events: &'a [Recorded], id: &str) -> Option<Reference<'a>> {
    let opened = events.iter().rposition(|one| one.event.kind == OPENED);
    let since = &events[opened.unwrap_or(0)..];
    let evidence = since.iter().filter(|one| one.event.kind == EVIDENCE);
    let named = evidence.filter_map(|one| {
        let evidence = one.event.payload.get("evidence")?;
        evidence.get("attachments")?.as_array()
    });
    let references = named
        .flatten()
        .filter_map(|one| Reference::of(one.as_str()?));
    references.into_iter().find(|reference| reference.id == id)
}

/// `GET /support-requests/:id/attachments/:attachmentId`
pub async fn show(
    db: &Pool,
    files: &Files,
    call: Call,
    membership: &str,
    granted: &[Granted],
) -> Result<Answer, Stop> {
    let id = call.params.get("id");
    if !is_id("sup", id) {
        return Err(NO_CASE.into());
    }
    let caller = call.caller.as_ref().ok_or(NOBODY)?;
    changes_only_databases();
    let bucket = files.bucket.as_ref().ok_or(Stop::Elsewhere)?;
    let who = Who {
        caller,
        membership,
        granted,
    };
    let maker = quiet(caller);
    let action = Action::Download;
    let (decision, events) = access::decided(db, action, who, id).await?;
    if decision.refused().is_none() {
        // Once it is recorded, no other host may be asked any more.
        makes(MOST).await.map_err(|_| Stop::Elsewhere)?;
    }
    access::record(db, action, who, id, &decision, &maker).await?;
    if let Some(refused) = decision.refused() {
        return Err(refused.into());
    }
    let reference = named(&events, call.params.get("attachmentId")).ok_or(NO_PICTURE)?;
    let found = bucket.private_object(&reference.key(id), MOST).await;
    let object = found.map_err(|_| NOT_SHOWN)?.ok_or(NO_PICTURE)?;
    let kind = reference.kind.name();
    let bytes = object.bytes.filter(|bytes| {
        // A type without a word in it says nothing.
        let said = object.content_type.as_deref();
        let said = said.filter(|said| !said.is_empty());
        said.is_none_or(|said| said == kind) && sha256(bytes) == reference.sha256
    });
    let mut answer = Answer::file(File::shown(kind, bytes.ok_or(NO_PICTURE)?));
    answer.headers = shown().into();
    Ok(answer)
}

/// A picture is for whoever asked for it, and nothing in it may run.
fn shown() -> [(HeaderName, HeaderValue); 3] {
    [
        (header::CACHE_CONTROL, "private, no-store"),
        (header::CONTENT_DISPOSITION, "inline"),
        (header::X_CONTENT_TYPE_OPTIONS, "nosniff"),
    ]
    .map(|(name, value)| (name, HeaderValue::from_static(value)))
}

/// `POST /support-requests/:id/attachments`
pub async fn upload(
    db: &Pool,
    files: &Files,
    call: Call,
    membership: &str,
    granted: &[Granted],
) -> Result<Answer, Stop> {
    let Call {
        caller,
        params,
        headers,
        body,
        ..
    } = call;
    let id = params.get("id");
    if !is_id("sup", id) {
        return Err(NO_CASE.into());
    }
    let caller = caller.as_ref().ok_or(NOBODY)?;
    changes_only_databases();
    let (pictures, bucket) = files.taking().await?;
    let who = Who {
        caller,
        membership,
        granted,
    };
    let maker = quiet(caller);
    let action = Action::Upload;
    let (decision, _) = access::decided(db, action, who, id).await?;
    let taken = match decision.refused() {
        // Nothing of what they send is looked at.
        Some(refused) => Err(refused.answer()),
        None => deferred(taken(pictures, &headers, body).await)?,
    };
    access::record(db, action, who, id, &decision, &maker).await?;
    let (operation, drawn) = taken.map_err(Stop::Told)?;
    let storing = Storing {
        db,
        bucket,
        maker: &maker,
        owner: owner(&maker, id, &operation),
    };
    Ok(Answer::new(
        StatusCode::CREATED,
        storing.store(&drawn).await?,
    ))
}

/// What is stored of photos names no trace, and no answer tells of it.
pub fn quiet(caller: &Caller) -> Maker {
    Maker::new(caller, None, Commits::default())
}

pub fn owner(maker: &Maker, case: &str, operation: &str) -> Owner {
    Owner {
        tenant: maker.context.tenant_id.clone(),
        account: maker.context.for_account_id.clone(),
        request: case.to_owned(),
        operation: operation.to_owned(),
    }
}

async fn taken(
    pictures: &Pictures,
    headers: &HeaderMap,
    body: Body,
) -> Result<(String, Vec<Drawn>), Stop> {
    let operation = named_upload(headers)?;
    let sent = Sent::read(headers, body).await?;
    let drawn = drawn(pictures, &sent.form()?).await?;
    Ok((operation, drawn))
}

/// `validateSupportAttachmentOperationId` of the header that names the upload.
pub fn named_upload(headers: &HeaderMap) -> Result<String, Told> {
    let named = text_of(headers, OPERATION).filter(|named| operation_id(named));
    named.ok_or(NO_OPERATION)
}

/// A form with pictures as it came.
pub struct Sent {
    kind: String,
    bytes: Bytes,
}

impl Sent {
    /// `readSupportAttachmentFormData`, before the form itself is looked at.
    pub async fn read(headers: &HeaderMap, body: Body) -> Result<Self, Stop> {
        let length = text_of(headers, "content-length").ok_or(NO_LENGTH)?;
        let is_number = !length.is_empty() && length.bytes().all(|byte| byte.is_ascii_digit());
        if !is_number {
            return Err(OTHER_LENGTH.into());
        }
        if length
            .parse::<usize>()
            .is_ok_and(|length| length <= LARGEST)
        {
            let kind = text_of(headers, "content-type").unwrap_or_default();
            let boundary = boundary(&kind).ok_or(NO_FORM)?;
            let kind = format!("multipart/form-data; boundary=\"{boundary}\"");
            let reading = tokio::time::timeout(ARRIVING, body.read_files(LARGEST));
            return match reading.await.map_err(|_| TOO_SLOW)? {
                Ok(Some(bytes)) => Ok(Self { kind, bytes }),
                Ok(None) => Err(Stop::Elsewhere),
                // It is not as long as it said.
                Err(_) => Err(OTHER_LENGTH.into()),
            };
        }
        Err(TOO_MUCH.into())
    }

    pub fn form(&self) -> Result<Form<'_>, Stop> {
        let form = Form::read_within(&self.kind, &self.bytes, LARGEST_WORDS);
        // One that says more than this host copies is none of its own.
        let form = form.ok_or(NO_FORM)?.ok_or(Stop::Elsewhere)?;
        match form.files() > MAX_COUNT {
            true => Err(TOO_MANY.into()),
            false => Ok(form),
        }
    }
}

/// `boundedContentType`: the boundary of a form that names it last. A form that holds no files has none.
fn boundary(kind: &str) -> Option<&str> {
    let (essence, _) = kind.split_once(';')?;
    let is_form = essence.trim().eq_ignore_ascii_case("multipart/form-data");
    let mut ends = kind.match_indices(';').map(|(at, _)| &kind[at + 1..]);
    let last = ends.find_map(|rest| {
        let rest = rest.trim_start();
        let name = rest.get(..9)?;
        let given = name
            .eq_ignore_ascii_case("boundary=")
            .then(|| rest[9..].trim_end())?;
        match given.strip_prefix('"').and_then(|of| of.strip_suffix('"')) {
            Some(quoted) => (!quoted.contains('"')).then_some(quoted),
            None => {
                (!given.contains(|next: char| next == ';' || next.is_whitespace())).then_some(given)
            }
        }
    });
    let is_one = |byte: u8| byte.is_ascii_alphanumeric() || b"'()+_,-./:=?".contains(&byte);
    last.filter(|of| {
        let is_whole = of.bytes().all(|byte| is_one(byte) || byte == b' ');
        is_form && (1..=70).contains(&of.len()) && is_whole && !of.ends_with(' ')
    })
}

/// The pictures of a form, drawn anew one after another. The first that is refused ends it. All the room
/// that they take from here on is taken before anything is stored.
pub async fn drawn(pictures: &Pictures, form: &Form<'_>) -> Result<Vec<Drawn>, Stop> {
    let began = Instant::now();
    let mut all = Vec::new();
    for entry in form.all("attachments") {
        let Entry::File(file) = entry else {
            continue;
        };
        if began.elapsed() > DRAWING {
            return Err(NOT_NOW.into());
        }
        let one = pictures.draw(file.bytes, &file.kind()).await;
        let one = one.map_err(refused)?;
        takes(one.bytes.len()).await?;
        all.push(one);
    }
    // Each is read again from where it is kept, one at a time.
    let most = all.iter().map(|one| one.bytes.len()).max();
    takes(most.ok_or(NO_PICTURES)?).await?;
    Ok(all)
}

async fn takes(bytes: usize) -> Result<(), Stop> {
    makes(bytes).await.map_err(|_| Stop::Elsewhere)
}

fn refused(refusal: Refusal) -> Stop {
    let told = match refusal {
        Refusal::Unavailable => return Stop::Elsewhere,
        Refusal::Busy => NOT_NOW,
        Refusal::Unsupported => UNSUPPORTED,
        Refusal::Mismatch => MISMATCH,
        Refusal::TooLarge => LARGE,
        Refusal::DrawnTooLarge => LARGE_ONCE_DRAWN,
        Refusal::TooManyPixels => PIXELS,
        Refusal::Animated => SEVERAL,
        Refusal::Empty | Refusal::Undecodable => UNREADABLE,
    };
    told.into()
}

#[cfg(test)]
mod tests {
    use super::*;
    use chase_sets_event_store::Stored;
    use http::HeaderName;
    use serde_json::{Value, json};

    const SHA: &str = "984fca34fddbec4dfb7cba5d0e476f146818cd11472cafd7adef9399c62b9a89";

    #[test]
    fn a_form_names_its_boundary_last() {
        let long = "b".repeat(70);
        for (kind, is) in [
            ("multipart/form-data; boundary=ab", Some("ab")),
            ("Multipart/Form-Data;boundary=\"a b\" ", Some("a b")),
            ("multipart/form-data; charset=x; BOUNDARY=ab", Some("ab")),
            (
                &format!("multipart/form-data; boundary={long}"),
                Some(&*long),
            ),
            (&format!("multipart/form-data; boundary={long}b"), None),
            ("multipart/form-data; boundary=ab; charset=x", None),
            ("multipart/form-data; boundary=\"ab \"", None),
            ("multipart/form-data; boundary=\"a\"b", None),
            ("multipart/form-data; boundary=a{b", None),
            ("multipart/form-data; boundary=", None),
            ("multipart/form-data", None),
            ("multipart/mixed; boundary=ab", None),
            ("application/x-www-form-urlencoded", None),
            ("", None),
        ] {
            assert_eq!(boundary(kind), is, "{kind}");
        }
    }

    fn headers(of: &[(&'static str, &str)]) -> HeaderMap {
        let headers = of.iter().map(|(name, value)| {
            let value = HeaderValue::from_str(value).unwrap();
            (HeaderName::from_static(name), value)
        });
        headers.collect()
    }

    /// What is wrong with a body of `length` bytes that says to be one.
    async fn read(length: Option<&str>, kind: &str, body: &'static [u8]) -> Result<usize, Stop> {
        let mut of = vec![("content-type", kind)];
        of.extend(length.map(|length| ("content-length", length)));
        let body = Body::new(async move { Ok(body.into()) });
        let sent = Sent::read(&headers(&of), body).await?;
        sent.form().map(|form| form.files())
    }

    #[tokio::test]
    async fn a_form_is_refused_with_the_first_thing_that_is_wrong_with_it() {
        const FORM: &str = "multipart/form-data; boundary=b";
        const FILE: &str =
            "--b\r\ncontent-disposition: form-data; name=\"a\"; filename=\"\"\r\n\r\n.\r\n";
        let files = |many: usize| -> &'static [u8] {
            let form = FILE.repeat(many) + "--b--";
            form.into_bytes().leak()
        };
        let most = LARGEST.to_string();
        let more = (LARGEST + 1).to_string();
        for (length, kind, body, told) in [
            (None, "", files(1), NO_LENGTH),
            (Some("-1"), "", files(1), OTHER_LENGTH),
            (Some(""), "", files(1), OTHER_LENGTH),
            (Some(&*more), "", files(1), TOO_MUCH),
            (Some("99999999999999999999999"), "", files(1), TOO_MUCH),
            (Some(&*most), "application/json", files(1), NO_FORM),
            (Some("9"), FORM, b"--c--", NO_FORM),
            (Some("9"), FORM, files(6), TOO_MANY),
        ] {
            let stop = read(length, kind, body).await.unwrap_err();
            assert_eq!(stop, told.into(), "{length:?} {kind}");
        }
        assert_eq!(read(Some("9"), FORM, files(5)).await, Ok(5));
        assert_eq!(read(Some("9"), FORM, b"--b--").await, Ok(0));
    }

    #[test]
    fn an_upload_is_named_by_one_strict_id() {
        let id = "sao_01KDWZ0000000000000000000A";
        let named = |of: &[(&'static str, &str)]| named_upload(&headers(of));
        assert_eq!(named(&[(OPERATION, id)]), Ok(id.into()));
        assert_eq!(named(&[]), Err(NO_OPERATION));
        for other in [
            "",
            "sao_81KDWZ0000000000000000000A",
            "sao_01kdwz0000000000000000000a",
            "sup_01KDWZ0000000000000000000A",
            "sao_01KDWZ0000000000000000000A/..",
        ] {
            assert_eq!(named(&[(OPERATION, other)]), Err(NO_OPERATION), "{other}");
        }
    }

    fn event(kind: &str, payload: Value) -> Recorded {
        let event = Stored {
            id: "evt_1".into(),
            version: 1,
            position: 1,
            kind: kind.into(),
            payload,
            metadata: Value::Null,
            performed_by_user_id: "usr_1".into(),
            for_account_id: "acc_1".into(),
        };
        Recorded {
            event,
            tenant_id: "tnt_1".into(),
            occurred_at: String::new(),
            recorded_at: String::new(),
        }
    }

    /// Only evidence of the case itself names a picture, and only in the one form there is.
    #[test]
    fn a_picture_is_found_by_what_evidence_says() {
        let whole = |id: &str, ending: &str| format!("support-attachment:v1:{id}:{SHA}:{ending}");
        for odd in [
            whole("sea_", "jpg"),
            whole("sea_../x", "jpg"),
            whole("sea_A", "gif"),
            whole("sea_A", "jpg:"),
            format!("support-attachment:v1:sea_A:{}:jpg", SHA.to_uppercase()),
            format!("x{}", whole("sea_A", "jpg")),
            String::new(),
        ] {
            assert_eq!(Reference::of(&odd), None, "{odd}");
        }
        let proof = |attachments: Value| {
            event(
                EVIDENCE,
                json!({ "evidence": { "attachments": attachments } }),
            )
        };
        let events = [
            event(OPENED, json!({})),
            proof(json!([])),
            proof(json!([
                "https://elsewhere.test/a.jpg",
                7,
                whole("sea_A", "jpg")
            ])),
            proof(json!([whole("sea_B", "webp"), whole("sea_A", "png")])),
            event(
                "support.support-request.closed",
                json!({ "attachments": [whole("sea_C", "jpg")] }),
            ),
        ];
        let key = |id: &str| named(&events, id).map(|one| one.key("sup_1"));
        assert_eq!(
            key("sea_A"),
            Some(format!("support-evidence/sup_1/sea_A/{SHA}.jpg"))
        );
        assert_eq!(
            key("sea_B"),
            Some(format!("support-evidence/sup_1/sea_B/{SHA}.webp"))
        );
        for other in ["sea_C", "sea_a", "", "../sea_A"] {
            assert_eq!(key(other), None, "{other}");
        }
    }

    #[test]
    fn a_picture_nobody_can_draw_here_is_drawn_elsewhere() {
        for refusal in Refusal::ALL {
            let stop = refused(refusal);
            assert_eq!(stop == Stop::Elsewhere, refusal == Refusal::Unavailable);
        }
        assert!(answered(Err(Stop::Elsewhere)).is_relayed());
        assert_eq!(deferred::<()>(Err(Stop::Elsewhere)), Err(Stop::Elsewhere));
        let told = deferred::<()>(Err(SEVERAL.into()));
        assert_eq!(told, Ok(Err(SEVERAL.answer())));
    }
}
