//! The photos a seller sends for a listing, one that takes the place of another, and a photo as a JPEG:
//! three routes of `route.ts`, and `addListingPhotos`, `replaceListingPhoto` and `getListingPhotoJpeg` of
//! `runtime.ts`. A new listing that comes with its photos has them made here too ([`Adding`]).
//!
//! Pictures are made by a program of their own and kept in the bucket before the listing names them. What
//! was kept for a change that is not made is removed again. Where this host has no room, no program or no
//! bucket for it, the TypeScript API answers instead, and nothing was stored then.

use crate::{
    NAME,
    attempts::is_id,
    authored_text::rejection,
    changes::{Maker, event},
    documents, listing,
    listing_changes::{Refused, Stop, changed},
    listing_photo_changes::is_token,
    listing_photo_lines::{Lines, Place},
    photos, streams,
};
use chase_sets_api_mounts::{
    Answer, Body, Failed, File, Hosted,
    form::{Entry, Form},
    text_of,
};
use chase_sets_event_store::{
    Append, Expected, NewEvent, Pool, StoreError, append, create_id, now, room,
};
use chase_sets_marketplace_inventory_supply_runner::listing::{Listing, STREAM, Status};
use chase_sets_marketplace_listing_photos::{
    CONTENT_TYPES, limits,
    photos::{active, merged, stored_bytes},
    sha256,
    studio::{BucketSettings, Drawn, Files, LARGEST_JPEG, Miss, Settings, Studio},
};
use chase_sets_marketplace_offer_policy_runner::schema::datetime;
use chase_sets_marketplace_public_gallery::{PHOTO_BASE, PHOTO_STORAGE};
use chase_sets_projection_runner::js;
use http::{HeaderMap, HeaderValue, StatusCode, header};
use serde_json::{Value, json};
use std::path::PathBuf;

/// The most bytes of one form, which is all the room there is for files. A larger one, and one that does
/// not say how large it is, is the TypeScript API's.
pub const LARGEST_FORM: usize = 64 * 1024 * 1024;

/// The most bytes of a form beside its files, which are copied: names, texts and all else that is said of them. A form
/// that says more is the TypeScript API's too.
pub const LARGEST_WORDS: usize = 1024 * 1024;

pub const BUCKET: &str = "MARKETPLACE_LISTING_PHOTO_S3_BUCKET";
pub const REGION: &str = "MARKETPLACE_LISTING_PHOTO_S3_REGION";
pub const ENDPOINT: &str = "MARKETPLACE_LISTING_PHOTO_S3_ENDPOINT";
pub const KEY_ID: &str = "MARKETPLACE_LISTING_PHOTO_S3_ACCESS_KEY_ID";
pub const SECRET: &str = "MARKETPLACE_LISTING_PHOTO_S3_SECRET_ACCESS_KEY";
pub const PATH_STYLE: &str = "MARKETPLACE_LISTING_PHOTO_S3_FORCE_PATH_STYLE";
/// Each setting of where photos are kept.
pub const KEPT_IN: [&str; 8] = [
    PHOTO_BASE,
    PHOTO_STORAGE,
    BUCKET,
    REGION,
    ENDPOINT,
    KEY_ID,
    SECRET,
    PATH_STYLE,
];
/// The program that makes the pictures of a photo, and the libvips it does so with, as the worker's host is
/// told them.
pub const MAKER: &str = "NATIVE_LISTING_PICTURE_MAKER";
pub const LIBRARY: &str = "NATIVE_LISTING_PICTURE_LIBRARY";

/// `LISTING_PHOTO_JPEG_RATE_LIMIT_SURFACE`
pub const SURFACE: &str = "marketplace.listing-photo.jpeg-download.account";

const NO_FORM: (&str, &str) = (
    "listing_photo_multipart_required",
    "Upload listing photos using the photo form.",
);
const NO_PHOTO: (&str, &str) = (
    "listing_photo_replacement_required",
    "Choose a replacement photo.",
);
const EVIDENCE: (&str, &str) = (
    "listing_evidence_invalid",
    "Check the listing photos and try again.",
);
const BUSY: &str = "Too many photos are being processed right now. Try again in a minute.";
const TOO_SLOW: &str = "The photos took too long to process. Try again in a minute. If you added several, \
    add fewer at once.";

/// What makes and keeps photos, where this host was given that, and the lines before it.
pub struct Photos {
    studio: Option<Studio>,
    lines: Lines,
}

impl Photos {
    pub fn new(hosted: &Hosted) -> Self {
        Self {
            studio: studio(|name| hosted.setting(name)),
            lines: Lines::new(),
        }
    }
}

/// None without a bucket the TypeScript API keeps photos in too, or without the program.
fn studio<'a>(of: impl Fn(&str) -> Option<&'a str>) -> Option<Studio> {
    let (bucket, public_url) = bucket(&of)?;
    Studio::new(Settings {
        maker: PathBuf::from(of(MAKER)?),
        library: PathBuf::from(of(LIBRARY)?),
        bucket,
        public_url,
    })
}

/// Where photos are kept, for whoever makes none. None without a bucket the TypeScript API keeps them in too.
pub fn files<'a>(of: impl Fn(&str) -> Option<&'a str>) -> Option<Files> {
    let (bucket, public_url) = bucket(of)?;
    Files::new(bucket, public_url)
}

/// The bucket, and where anyone reads what it keeps.
fn bucket<'a>(of: impl Fn(&str) -> Option<&'a str>) -> Option<(BucketSettings<'a>, &'a str)> {
    if of(PHOTO_STORAGE) != Some("s3") {
        return None;
    }
    let path_style = match of(PATH_STYLE).map(str::to_ascii_lowercase).as_deref() {
        None | Some("0" | "false" | "no" | "off") => false,
        Some("1" | "true" | "yes" | "on") => true,
        Some(_) => return None,
    };
    let bucket = BucketSettings {
        bucket: of(BUCKET)?,
        region: of(REGION)?,
        endpoint: of(ENDPOINT),
        access_key_id: of(KEY_ID)?,
        secret_access_key: of(SECRET)?,
        path_style,
    };
    Some((bucket, of(PHOTO_BASE)?))
}

/// A refusal, or the answer of somebody else.
fn told(answer: Answer) -> Stop {
    Stop::Told(answer)
}

fn refused((code, words): (&str, &str)) -> Stop {
    told(Answer::error(StatusCode::BAD_REQUEST, code, words))
}

fn unavailable(code: &str, words: &str) -> Answer {
    Answer::error(StatusCode::SERVICE_UNAVAILABLE, code, words)
}

pub fn busy() -> Answer {
    unavailable("listing_photos_busy", BUSY).retry_after(60)
}

fn too_slow() -> Answer {
    unavailable("listing_photos_too_slow", TOO_SLOW)
}

/// What is refused here and nowhere else, by its name in the TypeScript.
#[cfg(test)]
pub fn refusals() -> [(&'static str, Answer); 5] {
    let refused = |(code, words)| Answer::error(StatusCode::BAD_REQUEST, code, words);
    [
        ("photo-multipart-required", refused(NO_FORM)),
        ("photo-replacement-required", refused(NO_PHOTO)),
        ("evidence-invalid", refused(EVIDENCE)),
        ("photos-busy", busy()),
        ("photos-too-slow", too_slow()),
    ]
}

impl From<Miss> for Stop {
    fn from(miss: Miss) -> Self {
        match miss {
            Miss::Slow => told(too_slow()),
            Miss::Unmade => {
                tracing::warn!(
                    r#type = "marketplace.listing-photo.maker-failed",
                    "The program that makes the pictures of a photo gave none. The TypeScript API is asked."
                );
                told(Answer::relayed())
            }
            Miss::Unkept(code) => Failed(format!("the photos of a listing: {code}")).into(),
        }
    }
}

/// A photo as a form has it.
#[derive(Debug, PartialEq)]
pub struct Sent<'a> {
    bytes: &'a [u8],
    kind: String,
    name: Option<String>,
    alt: Option<String>,
}

/// `value.trim() || null`
fn said(text: &str) -> Option<String> {
    let text = js::trim(text);
    (!text.is_empty()).then(|| text.to_owned())
}

impl<'a> Sent<'a> {
    /// `fileToPhotoUpload`: None for a file without a byte.
    fn of(entry: Entry<'a>, alt: Option<&str>) -> Option<Self> {
        match entry {
            Entry::File(file) if !file.bytes.is_empty() => Some(Self {
                bytes: file.bytes,
                kind: file.kind(),
                name: said(file.name),
                alt: alt.and_then(said),
            }),
            _ => None,
        }
    }

    /// `parseListingPhotoUploads`: each text is of the file with its number, those without a byte included.
    pub fn all(form: &'a Form<'a>) -> Vec<Self> {
        let texts = form.all("listingPhotoAltText").map(|entry| match entry {
            Entry::Field(text) => text.into_owned(),
            Entry::File(_) => "[object File]".to_owned(),
        });
        let texts: Vec<_> = texts.collect();
        let files = form.all("evidence");
        let files = files.filter(|entry| matches!(entry, Entry::File(_)));
        let sent = files
            .enumerate()
            .map(|(at, file)| Self::of(file, texts.get(at).map(String::as_str)));
        sent.flatten().collect()
    }

    /// What it is said to be and how large it is.
    fn check(&self, limits: &limits::Limits) -> Result<(), Stop> {
        let is_one = CONTENT_TYPES.contains(&self.kind.as_str());
        match is_one && self.bytes.len() <= limits.upload {
            true => Ok(()),
            false => Err(Refused::Rejected.into()),
        }
    }
}

/// `assertSafeAuthoredText`: what is written of a photo, where it is new.
fn safe(alt: Option<&str>, before: &Value) -> Result<(), Stop> {
    let new = alt.filter(|alt| *before != **alt);
    match new.and_then(rejection) {
        Some(unsafe_text) => Err(refused(unsafe_text.told())),
        None => Ok(()),
    }
}

/// `resolveListingGatePolicy`
async fn limits(db: &Pool) -> Result<limits::Limits, Failed> {
    let found = documents::in_force(db, limits::KEY, &now()).await?;
    let read = limits::Limits::read(found.as_ref().map(|found| &found.value));
    read.ok_or_else(documents::unread)
}

/// `assertEvidenceCountAndBytesWithinBudget`
fn fits(shown: &[Value], added: &[Drawn], limits: &limits::Limits) -> Result<(), Stop> {
    let unread = |_| Failed("a listing's photos could not be read".into());
    let bytes: i64 = added.iter().map(|drawn| drawn.made.bytes()).sum();
    let count = active(shown).count() + added.len();
    let fits =
        count <= limits.count && stored_bytes(shown).map_err(unread)? + bytes <= limits.total;
    fits.then_some(()).ok_or_else(|| refused(EVIDENCE))
}

/// A listing as its events tell it now.
struct Seen {
    listing: Listing,
    photos: Vec<Value>,
    version: i64,
}

impl Seen {
    async fn read(db: &Pool, account: &str, id: &str) -> Result<Self, Stop> {
        let facts = streams::whole(db, &format!("{STREAM}{id}"), None).await?;
        let facts = facts.facts;
        let listing = listing::folded(&facts, id)?;
        let listing = listing.filter(|listing| listing.account == account);
        Ok(Self {
            listing: listing.ok_or(Refused::Missing)?,
            photos: photos::folded(&facts)?,
            version: facts.len() as i64,
        })
    }

    /// The photo of this id, if the listing shows it.
    fn shown(&self, id: &str) -> Option<&Value> {
        active(&self.photos).find(|photo| photo["photoId"] == id)
    }

    fn stays_open(&self) -> Result<(), Stop> {
        match self.listing.status {
            Status::Withdrawn => Err(Refused::Rejected.into()),
            _ => Ok(()),
        }
    }
}

/// What one change was made with.
struct Change<'a> {
    db: &'a Pool,
    maker: &'a Maker,
    studio: &'a Studio,
    lines: &'a Lines,
    id: &'a str,
    /// The keys of what is kept already. Whatever is here in the end is removed, so it is emptied once the
    /// listing names it, or may do so.
    kept: Vec<String>,
}

impl Change<'_> {
    /// The pictures of one photo, kept under a new id, and the photo as a listing records it.
    async fn make(
        &mut self,
        place: &Place<'_>,
        sent: &Sent<'_>,
        at: &str,
    ) -> Result<(Drawn, Value), Stop> {
        let drawn = {
            let turn = place.turn().await;
            let _turn = turn.ok_or_else(|| told(too_slow()))?;
            self.studio.draw(sent.bytes).await?
        };
        let mut drawn = drawn.ok_or_else(|| refused(EVIDENCE))?;
        let photo = create_id("lpho");
        let keys = drawn.made.keys(self.id, &photo);
        let stored = self.studio.keep(keys.clone(), &drawn.bodies).await?;
        self.kept.extend(keys);
        drawn.bodies.clear();
        let mut photo = drawn.made.recorded(&photo, &stored, at);
        photo["originalFilename"] = json!(sent.name);
        photo["altText"] = json!(sent.alt);
        Ok((drawn, photo))
    }

    /// `normalizePhotoUploads`: the photos that came, made and kept, for a listing that has `shown`.
    async fn draw(&mut self, sent: &[Sent<'_>], shown: &[Value]) -> Result<Vec<Value>, Stop> {
        let mut added = Vec::new();
        if sent.is_empty() {
            return Ok(added);
        }
        for one in sent {
            safe(one.alt.as_deref(), &Value::Null)?;
        }
        let limits = limits(self.db).await?;
        let before = active(shown).count();
        if before + sent.len() > limits.count {
            return Err(Refused::Rejected.into());
        }
        let at = now();
        let mut drawn = Vec::new();
        let lines = self.lines;
        let place = lines.upload(self.maker.account());
        let place = place.ok_or_else(|| told(busy()))?;
        for (one, order) in sent.iter().zip(before..) {
            one.check(&limits)?;
            let (made, mut photo) = self.make(&place, one, &at).await?;
            photo["sortOrder"] = order.into();
            drawn.push(made);
            added.push(photo);
        }
        drop(place);
        fits(shown, &drawn, &limits)?;
        Ok(added)
    }

    /// `addListingPhotos`: the version of the listing that has them.
    async fn add(&mut self, sent: &[Sent<'_>]) -> Result<i64, Stop> {
        let seen = Seen::read(self.db, self.maker.account(), self.id).await?;
        let added = self.draw(sent, &seen.photos).await?;
        let decide = |seen: &Seen| {
            let evidence = all(&seen.photos, added);
            Ok(event(
                "marketplace.listing.photos-added",
                json!({ "evidence": evidence }),
            ))
        };
        self.record(decide).await
    }

    /// Appends what is decided of the listing as it is now, and tells its version after that.
    async fn record(
        &mut self,
        decide: impl FnOnce(&Seen) -> Result<NewEvent, Stop>,
    ) -> Result<i64, Stop> {
        let seen = Seen::read(self.db, self.maker.account(), self.id).await?;
        seen.stays_open()?;
        let events = [decide(&seen)?];
        let appending = Append {
            stream: &format!("{STREAM}{}", self.id),
            expected: Expected::Version(seen.version),
            context: &self.maker.context,
            events: &events,
        };
        let mut session = self.db.session().await.map_err(Failed::from)?;
        let stored = append(&mut session, appending).await;
        // Of a database that failed nobody knows whether the listing names them now.
        if matches!(stored, Ok(_) | Err(StoreError::Db(_))) {
            self.kept.clear();
        }
        let stored = stored?;
        self.maker.commits.record(NAME, &stored);
        Ok(seen.version + stored.len() as i64)
    }

    fn told(&self, version: i64, status: &str) -> Answer {
        Answer::ok(json!({ "id": self.id, "version": version, "status": status }))
    }
}

/// These photos and those that were added.
fn all(shown: &[Value], added: Vec<Value>) -> Vec<Value> {
    let each = added.into_iter();
    each.fold(shown.to_vec(), |photos, one| merged(&photos, one))
}

/// The photos a new listing comes with. Whoever has one calls [`Adding::end`] before the answer.
pub struct Adding<'a> {
    change: Change<'a>,
    sent: &'a [Sent<'a>],
}

impl<'a> Adding<'a> {
    /// None where nothing makes photos.
    pub fn new(
        db: &'a Pool,
        maker: &'a Maker,
        photos: &'a Photos,
        id: &'a str,
        sent: &'a [Sent<'a>],
    ) -> Option<Self> {
        let change = Change {
            db,
            maker,
            studio: photos.studio.as_ref()?,
            lines: &photos.lines,
            id,
            kept: Vec::new(),
        };
        Some(Self { change, sent })
    }

    /// The photos as the creation of their listing records them.
    pub async fn draw(&mut self) -> Result<Vec<Value>, Stop> {
        let drawn = self.change.draw(self.sent, &[]).await?;
        Ok(all(&[], drawn))
    }

    /// Puts them into a listing that is there already, and tells its version after that.
    pub async fn add(&mut self) -> Result<i64, Stop> {
        self.change.add(self.sent).await
    }

    /// The listing names what was kept, or nobody can say that it does not.
    pub fn named(&mut self) {
        self.change.kept.clear();
    }

    /// Removes what was kept for nothing.
    pub async fn end(self) {
        self.change.studio.remove(&self.change.kept).await;
    }
}

/// What a request asks for.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Step<'a> {
    Add,
    /// The photo of this id goes.
    Replace(&'a str),
}

/// `isMultipartRequest`: what a request says its body is, where it says that it is a form with files.
pub fn form_kind(headers: &HeaderMap) -> Option<String> {
    let kind = text_of(headers, "content-type")?;
    kind.contains("multipart/form-data")
        .then(|| kind.to_string())
}

/// None is a form that says more beside its files than is read here.
pub fn read<'a>(kind: &str, form: &'a [u8]) -> Result<Option<Form<'a>>, Failed> {
    let form = Form::read_within(kind, form, LARGEST_WORDS);
    form.ok_or_else(|| Failed("a form with photos could not be read".into()))
}

/// Photos for the listing `id` of the session's account.
pub async fn change(
    db: &Pool,
    maker: &Maker,
    photos: &Photos,
    step: Step<'_>,
    id: &str,
    headers: &HeaderMap,
    body: Body,
) -> Result<Answer, Failed> {
    room::changes_only_databases();
    let Some(studio) = &photos.studio else {
        return Ok(Answer::relayed());
    };
    let Some(kind) = form_kind(headers) else {
        return changed(Err(refused(NO_FORM)));
    };
    let form = match body.read_files(LARGEST_FORM).await {
        Ok(Some(form)) => form,
        Ok(None) => return Ok(Answer::relayed()),
        Err(refused) => return Ok(refused),
    };
    let Some(form) = read(&kind, &form)? else {
        return Ok(Answer::relayed());
    };
    let mut change = Change {
        db,
        maker,
        studio,
        lines: &photos.lines,
        id,
        kept: Vec::new(),
    };
    let made = match step {
        Step::Add => add(&mut change, &form).await,
        Step::Replace(photo) => replace(&mut change, &form, photo).await,
    };
    studio.remove(&change.kept).await;
    changed(made)
}

/// `addListingPhotos`
async fn add(change: &mut Change<'_>, form: &Form<'_>) -> Result<Answer, Stop> {
    if !is_id(change.id) {
        return Err(Refused::Address.into());
    }
    let version = change.add(&Sent::all(form)).await?;
    Ok(change.told(version, "photos-added"))
}

/// `replaceListingPhoto`
async fn replace(change: &mut Change<'_>, form: &Form<'_>, replaced: &str) -> Result<Answer, Stop> {
    let alt = form.text("listingPhotoAltText");
    let sent = form.get("listingPhoto");
    let sent = sent.and_then(|entry| Sent::of(entry, Some(&alt)));
    let mut sent = sent.ok_or_else(|| refused(NO_PHOTO))?;
    if !is_id(change.id) {
        return Err(Refused::Address.into());
    }
    let seen = Seen::read(change.db, change.maker.account(), change.id).await?;
    let gone = || Stop::from(Refused::Rejected);
    let target = seen.shown(replaced).ok_or_else(gone)?;
    safe(sent.alt.as_deref(), &target["altText"])?;
    let limits = limits(change.db).await?;
    sent.check(&limits)?;
    // What is not said again stays as it is.
    let or = |name: &str| said(&form.text(name)).or_else(|| kept(target, name));
    let (slot, view) = (or("slotId"), or("viewKind"));
    let captured = said(&form.text("capturedAt"));
    sent.alt = sent.alt.take().or_else(|| kept(target, "altText"));
    let (made, mut photo) = {
        let lines = change.lines;
        let place = lines.upload(change.maker.account());
        let place = place.ok_or_else(|| told(busy()))?;
        change.make(&place, &sent, &now()).await?
    };
    photo["slotId"] = json!(slot);
    photo["viewKind"] = json!(view);
    photo["sortOrder"] = target["sortOrder"].clone();
    photo["capturedAt"] = json!(captured);
    photo["replacesPhotoId"] = replaced.into();
    let others = seen.photos.iter();
    let others = others.filter(|photo| photo["photoId"] != replaced);
    let others: Vec<_> = others.cloned().collect();
    fits(&others, &[made], &limits)?;
    let decide = |seen: &Seen| replacing(seen, replaced, photo);
    let version = change.record(decide).await?;
    Ok(change.told(version, "photo-replaced"))
}

/// What a photo says of itself already.
fn kept(photo: &Value, name: &str) -> Option<String> {
    photo[name].as_str().map(str::to_owned)
}

/// `ReplaceListingPhoto`, of the listing as it is now.
fn replacing(seen: &Seen, replaced: &str, mut photo: Value) -> Result<NewEvent, Stop> {
    let rejected = || Stop::from(Refused::Rejected);
    let target = seen.shown(replaced).ok_or_else(rejected)?;
    for name in ["slotId", "viewKind"] {
        if photo[name].is_null() {
            photo[name] = target[name].clone();
        }
        let token = kept(&photo, name);
        let token = token.as_deref().and_then(said);
        if !token.as_deref().is_none_or(is_token) {
            return Err(rejected());
        }
        photo[name] = json!(token);
    }
    if !photo["capturedAt"].as_str().is_none_or(datetime) {
        return Err(rejected());
    }
    let alt = photo["altText"].as_str().and_then(said);
    safe(alt.as_deref(), &target["altText"])?;
    photo["altText"] = json!(alt);
    Ok(event(
        "marketplace.listing.photo-replaced",
        json!({ "replacedPhotoId": replaced, "photo": photo }),
    ))
}

/// `parseStrictTypedUlid`, whose time is one there is.
fn is_strict(id: &str, prefix: &str) -> bool {
    let is_digit = |byte: u8| {
        byte.is_ascii_digit()
            || byte.is_ascii_uppercase() && !matches!(byte, b'I' | b'L' | b'O' | b'U')
    };
    id.strip_prefix(prefix).is_some_and(|id| {
        id.len() == 26 && id.bytes().all(is_digit) && matches!(id.as_bytes()[0], b'0'..=b'7')
    })
}

/// Whether an address can name a listing, as `parseListingId` has it, and a photo. It is asked before a download is
/// counted.
pub fn is_address(id: &str, photo: &str) -> bool {
    let is_listing = id.len() > 4 && id.starts_with("lst_") && is_id(id);
    is_listing && is_strict(photo, "lpho_")
}

impl Photos {
    /// Whether what a listing keeps of a photo can be read here.
    pub fn is_open(&self) -> bool {
        self.studio.is_some()
    }

    /// `getListingPhotoJpeg`: a photo of the listing `id` of `account`, for a page elsewhere.
    pub async fn jpeg(
        &self,
        db: &Pool,
        account: &str,
        id: &str,
        photo: &str,
    ) -> Result<Answer, Failed> {
        let Some(studio) = &self.studio else {
            return Ok(Answer::relayed());
        };
        changed(self.converted(studio, db, account, id, photo).await)
    }

    async fn converted(
        &self,
        studio: &Studio,
        db: &Pool,
        account: &str,
        id: &str,
        photo: &str,
    ) -> Result<Answer, Stop> {
        let seen = match Seen::read(db, account, id).await {
            Err(Stop::Refused(Refused::Missing)) => return Ok(nothing()),
            seen => seen?,
        };
        let Some(photo) = seen.shown(photo) else {
            return Ok(nothing());
        };
        let source = &photo["assetSet"]["source"];
        let bytes = source["byteSize"].as_u64();
        let bytes = bytes.and_then(|bytes| usize::try_from(bytes).ok());
        let unread = || Failed("a listing's photo names no file".into());
        let (key, bytes) = source["storageKey"]
            .as_str()
            .zip(bytes)
            .ok_or_else(unread)?;
        let place = self.lines.download(account);
        let place = place.ok_or_else(|| told(busy()))?;
        let turn = place.turn().await;
        room::makes(bytes).await.map_err(Failed::from)?;
        let Some(kept) = studio.kept(key, bytes).await? else {
            return Ok(nothing());
        };
        let jpeg = match studio.jpeg(&kept).await {
            // Nobody is told here that it took too long.
            Err(Miss::Slow) => return Ok(Answer::relayed()),
            jpeg => jpeg?,
        };
        drop((turn, kept));
        shown(jpeg)
    }
}

fn nothing() -> Answer {
    Answer::error(StatusCode::NOT_FOUND, "not_found", listing::NOT_FOUND)
}

fn shown(jpeg: Vec<u8>) -> Result<Answer, Stop> {
    if jpeg.len() > LARGEST_JPEG {
        return Err(Failed("a listing's photo is too large as a JPEG".into()).into());
    }
    let tag = format!("\"{}\"", sha256(&jpeg));
    let tag = HeaderValue::try_from(tag).map_err(|_| Failed("a hash is no header".into()))?;
    let mut answer = Answer::file(File::shown("image/jpeg", jpeg));
    let for_whom = HeaderValue::from_static("private, max-age=0, must-revalidate");
    answer.headers = vec![(header::ETAG, tag), (header::CACHE_CONTROL, for_whom)];
    Ok(answer)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::listing::tests::{created, facts};
    use chase_sets_api_mounts::{Caller, Commits};
    use std::time::Duration;

    const FORM: &str = "multipart/form-data; boundary=x";

    fn part(name: &str, file: Option<(&str, &str)>, bytes: &str) -> String {
        let (file, kind) = match file {
            Some((file, kind)) => (
                format!("; filename=\"{file}\""),
                format!("\r\nContent-Type: {kind}"),
            ),
            None => Default::default(),
        };
        let said = format!("Content-Disposition: form-data; name=\"{name}\"{file}{kind}");
        format!("--x\r\n{said}\r\n\r\n{bytes}\r\n")
    }

    fn form(parts: &[String]) -> Vec<u8> {
        format!("{}--x--\r\n", parts.concat()).into_bytes()
    }

    fn photo(id: &str) -> Value {
        json!({
            "photoId": id, "originalFilename": null, "altText": "Front", "slotId": "front", "viewKind": "front",
            "status": "active", "sortOrder": 3, "capturedAt": null, "uploadedAt": "2026-12-01T00:00:00.000Z",
            "assetRevision": "rev_0123456789abcdef", "replacesPhotoId": null,
            "assetSet": {
                "kind": "listing-photo", "sourceHash": "0123456789abcdef",
                "source": { "role": "source", "byteSize": 100 }, "variants": [{ "role": "zoom", "byteSize": 20 }]
            }
        })
    }

    fn seen(events: &[(&str, Value)]) -> Seen {
        let facts = facts(events);
        Seen {
            listing: listing::folded(&facts, "lst_1").unwrap().unwrap(),
            photos: photos::folded(&facts).unwrap(),
            version: facts.len() as i64,
        }
    }

    fn with_photos(ids: &[&str]) -> Seen {
        let mut listing = created();
        listing["evidence"] = ids.iter().map(|id| photo(id)).collect();
        seen(&[("created", listing)])
    }

    #[test]
    fn each_text_is_of_the_file_with_its_number() {
        let file = |name, bytes| part("evidence", Some((name, "IMAGE/PNG")), bytes);
        let text = |text| part("listingPhotoAltText", None, text);
        let body = form(&[
            text(" one "),
            file("a.png", "a"),
            part("evidence", None, "a field is no file"),
            text("two"),
            file("empty.png", ""),
            text("\u{feff}three "),
            file(" ", "c"),
            file("d.png", "d"),
        ]);
        let form = Form::read(FORM, &body).unwrap();
        let sent = |bytes, name: Option<&str>, alt: Option<&str>| Sent {
            bytes,
            kind: "image/png".into(),
            name: name.map(str::to_owned),
            alt: alt.map(str::to_owned),
        };
        assert_eq!(
            Sent::all(&form),
            [
                sent(b"a", Some("a.png"), Some("one")),
                sent(b"c", None, Some("three")),
                sent(b"d", Some("d.png"), None),
            ]
        );
    }

    #[test]
    fn a_photo_is_one_of_three_kinds_and_no_larger_than_the_policy_says() {
        let limits = limits::Limits {
            upload: 2,
            ..limits::LAUNCH
        };
        let check = |kind: &str, bytes: &'static [u8]| {
            let (kind, name, alt) = (kind.to_owned(), None, None);
            let sent = Sent {
                bytes,
                kind,
                name,
                alt,
            };
            sent.check(&limits)
        };
        for kind in ["image/jpeg", "image/png", "image/webp"] {
            assert_eq!(check(kind, b"12"), Ok(()));
            assert_eq!(check(kind, b"123"), Err(Refused::Rejected.into()));
        }
        for kind in ["image/gif", "image/png; q=1", "", "text/plain"] {
            assert_eq!(check(kind, b"1"), Err(Refused::Rejected.into()), "{kind}");
        }
    }

    #[test]
    fn a_photo_takes_the_place_of_one_that_is_shown() {
        let seen = with_photos(&["lpho_1", "lpho_2"]);
        let new = |changes: Value| {
            let mut new = photo("lpho_3");
            for (name, value) in changes.as_object().unwrap() {
                new[name] = value.clone();
            }
            new
        };
        let silent = new(json!({ "slotId": null, "viewKind": null, "altText": " Back " }));
        let made = replacing(&seen, "lpho_1", silent).unwrap();
        assert_eq!(made.kind, "marketplace.listing.photo-replaced");
        let said = new(json!({ "slotId": "front", "viewKind": "front", "altText": "Back" }));
        assert_eq!(
            made.payload,
            json!({ "replacedPhotoId": "lpho_1", "photo": said })
        );
        for refused in [
            json!({ "slotId": "Not a token" }),
            json!({ "viewKind": "Not a token" }),
            json!({ "capturedAt": "yesterday" }),
        ] {
            let made = replacing(&seen, "lpho_1", new(refused.clone()));
            assert_eq!(made.err(), Some(Refused::Rejected.into()), "{refused}");
        }
        let hidden = replacing(&seen, "lpho_1", new(json!({ "altText": "\u{202e}a" })));
        assert!(matches!(hidden.err(), Some(Stop::Told(_))));
        // One that went meanwhile has no place to take.
        let gone = replacing(&with_photos(&["lpho_2"]), "lpho_1", photo("lpho_3"));
        assert_eq!(gone.err(), Some(Refused::Rejected.into()));
    }

    #[test]
    fn what_a_listing_shows_has_a_limit_in_photos_and_bytes() {
        let shown = with_photos(&["lpho_1", "lpho_2"]).photos;
        let limits = |count, total| limits::Limits {
            count,
            total,
            ..limits::LAUNCH
        };
        assert_eq!(fits(&shown, &[], &limits(2, 240)), Ok(()));
        for limits in [limits(1, 240), limits(2, 239)] {
            assert_eq!(fits(&shown, &[], &limits), Err(refused(EVIDENCE)));
        }
    }

    #[test]
    fn an_address_names_a_listing_and_a_photo() {
        let id = "01KDTBWZ3P9Q8R7S6T5V4W3X2Y";
        let (listing, photo) = (format!("lst_{id}"), format!("lpho_{id}"));
        assert!(is_address(&listing, &photo));
        assert!(is_address("lst_1", &photo));
        assert!(is_address("lst_a:b.c,d=e|f%g-h", &photo));
        assert!(is_address(&format!("lst_{}", "x".repeat(1020)), &photo));
        for listing in [
            "lst_",
            "lst_ x",
            "lst_\n",
            "lst_\u{e9}",
            &format!("lst_{}", "x".repeat(1021)),
        ] {
            assert!(!is_address(listing, &photo), "{listing}");
        }
        for (listing, photo) in [
            (&photo, &photo),
            (&listing, &listing),
            (&listing, &photo.to_ascii_lowercase()),
            (&listing, &format!("{photo}0")),
            (&listing, &photo.replace('K', "U")),
            (&listing, &photo.replace("_0", "_8")),
        ] {
            assert!(!is_address(listing, photo), "{listing} {photo}");
        }
    }

    /// Every setting a studio needs, as a deployment gives them.
    fn settings() -> Vec<(&'static str, &'static str)> {
        let program = if cfg!(windows) { "C:/maker" } else { "/maker" };
        vec![
            (PHOTO_STORAGE, "s3"),
            (BUCKET, "photos"),
            (REGION, "nyc3"),
            (ENDPOINT, "https://bucket.invalid"),
            (KEY_ID, "id"),
            (SECRET, "secret"),
            (MAKER, program),
            (LIBRARY, program),
            (PHOTO_BASE, "https://photos.example"),
        ]
    }

    fn with(settings: &[(&'static str, &'static str)]) -> Option<Studio> {
        studio(|name| {
            settings
                .iter()
                .find(|(of, _)| *of == name)
                .map(|(_, value)| *value)
        })
    }

    #[test]
    fn photos_are_made_where_every_setting_says_how() {
        assert!(with(&settings()).is_some());
        for at in 0..settings().len() {
            let mut some = settings();
            let (name, _) = some.remove(at);
            // Without one a bucket is where the provider of the region has it.
            assert_eq!(with(&some).is_some(), name == ENDPOINT, "{name}");
        }
        for (style, is_open) in [("TRUE", true), ("off", true), ("maybe", false)] {
            let mut some = settings();
            some.push((PATH_STYLE, style));
            assert_eq!(with(&some).is_some(), is_open, "{style}");
        }
        let mut local = settings();
        local[0].1 = "local";
        assert!(with(&local).is_none());
    }

    /// What a request is told whose database never answers.
    async fn asked(step: Step<'_>, id: &str, kind: &str, body: Vec<u8>) -> Result<Answer, Failed> {
        let limits = chase_sets_event_store::Limits {
            connections: 1,
            idle: Duration::ZERO,
            wait: Duration::from_millis(50),
            idle_transaction: None,
        };
        let db = Pool::new("postgresql://nowhere.invalid/none", limits);
        let caller = Caller {
            tenant_id: "tnt_1".into(),
            user_id: "usr_1".into(),
            account_id: "acc_1".into(),
            permissions: vec!["listings.manage"],
        };
        let maker = Maker::new(&caller, None, Commits::default());
        let photos = Photos {
            studio: with(&settings()),
            lines: Lines::new(),
        };
        let headers = HeaderMap::from_iter([(header::CONTENT_TYPE, kind.parse().unwrap())]);
        let body = Body::new(async move { Ok(body.into()) });
        change(&db, &maker, &photos, step, id, &headers, body).await
    }

    #[tokio::test]
    async fn what_a_form_lacks_is_told_before_the_listing_is_read() {
        let code = |told: Result<Answer, Failed>| told.unwrap().body["error"]["code"].clone();
        let one = |name| form(&[part(name, Some(("a.png", "image/png")), "a")]);
        let steps = [Step::Add, Step::Replace("lpho_1")];
        for step in steps {
            let told = asked(step, "lst 1", "application/json", b"{}".to_vec()).await;
            assert_eq!(code(told), "listing_photo_multipart_required");
        }
        let told = asked(steps[1], "lst 1", FORM, one("evidence")).await;
        assert_eq!(code(told), "listing_photo_replacement_required");
        for (step, name) in steps.into_iter().zip(["evidence", "listingPhoto"]) {
            let told = asked(step, "lst 1", FORM, one(name)).await;
            assert_eq!(told.unwrap().status, StatusCode::BAD_REQUEST);
            assert!(asked(step, "lst_1", FORM, one(name)).await.is_err());
        }
        assert!(
            asked(Step::Add, "lst_1", FORM, b"no form".to_vec())
                .await
                .is_err()
        );
    }
}
