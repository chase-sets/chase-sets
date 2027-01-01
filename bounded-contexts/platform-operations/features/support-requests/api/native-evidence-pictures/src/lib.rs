//! A picture that somebody sends to show what happened to an order, drawn anew so that nothing of its file
//! is kept but what it shows: `evidence-canonicalization.ts`. Fulfillment keeps the pictures of a parcel
//! this way too.
//!
//! What is kept is named by its digest, and a request may be repeated at the TypeScript API, so this draws
//! the same bytes or nothing at all: a host shows that it does with the five pictures the TypeScript API
//! shows it with, before it takes anybody's.

use chase_sets_picture_maker::{Maker, Miss, said};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{sync::Arc, time::Duration};
use tokio::sync::{OnceCell, Semaphore};

mod container;
mod place;
#[cfg(test)]
mod tests;

pub use place::{Able, BUCKET_SETTINGS, PICTURE_SETTINGS, bucket, pictures};

/// `SUPPORT_EVIDENCE_ATTACHMENT_MAX_BYTES`, for the picture that comes and for the one that is kept.
pub const MOST: usize = 10 * 1024 * 1024;
/// `SUPPORT_EVIDENCE_MAX_PIXELS`
const PIXELS: u32 = 25_000_000;
/// The pictures being drawn and waiting for it: `SUPPORT_EVIDENCE_CANONICALIZATION_CONCURRENCY` and
/// `SUPPORT_EVIDENCE_CANONICALIZATION_QUEUE_CAPACITY`.
const PLACES: usize = 1 + 10;
/// How long one may take. The TypeScript API has no limit here.
const DRAWING: Duration = Duration::from_secs(40);

/// `SUPPORT_EVIDENCE_RASTER_PROFILE`
pub const PROFILE: &str = "support-evidence-raster/v1";

/// One line for every context of this process, as the TypeScript API has one.
static LINE: Semaphore = Semaphore::const_new(PLACES);

/// What a picture is, as its sender says.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Kind {
    Jpeg,
    Png,
    Webp,
}

impl Kind {
    const ALL: [Self; 3] = [Self::Jpeg, Self::Png, Self::Webp];

    /// `isSupportEvidenceAttachmentContentType` of a name that is trimmed and in small letters.
    pub fn of(name: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|kind| kind.name() == name)
    }

    pub fn name(self) -> &'static str {
        match self {
            Self::Jpeg => "image/jpeg",
            Self::Png => "image/png",
            Self::Webp => "image/webp",
        }
    }

    /// `contentTypeExtensions`
    pub fn ending(self) -> &'static str {
        match self {
            Self::Jpeg => "jpg",
            Self::Png => "png",
            Self::Webp => "webp",
        }
    }
}

/// `SupportEvidenceCanonicalizationRejection`
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Refusal {
    Unsupported,
    Empty,
    TooLarge,
    /// It is not what its sender says it is.
    Mismatch,
    /// It holds another picture, which would be lost.
    Animated,
    TooManyPixels,
    Undecodable,
    DrawnTooLarge,
    Busy,
    Unavailable,
}

impl Refusal {
    pub const ALL: [Self; 10] = [
        Self::Unsupported,
        Self::Empty,
        Self::TooLarge,
        Self::Mismatch,
        Self::Animated,
        Self::TooManyPixels,
        Self::Undecodable,
        Self::DrawnTooLarge,
        Self::Busy,
        Self::Unavailable,
    ];

    pub fn code(self) -> &'static str {
        match self {
            Self::Unsupported => "unsupported-content-type",
            Self::Empty => "empty",
            Self::TooLarge => "encoded-too-large",
            Self::Mismatch => "signature-mismatch",
            Self::Animated => "animated",
            Self::TooManyPixels => "too-many-pixels",
            Self::Undecodable => "undecodable",
            Self::DrawnTooLarge => "canonical-too-large",
            Self::Busy => "busy",
            Self::Unavailable => "canonicalizer-unavailable",
        }
    }
}

/// `SupportEvidenceCanonicalImage`
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Drawn {
    pub kind: Kind,
    pub bytes: Vec<u8>,
    pub sha256: String,
}

/// `supportEvidenceEncoderFingerprint` of the TypeScript API's image, whose bytes these are.
pub fn encoder() -> Value {
    json!({
        "profile": PROFILE,
        "sharp": "0.35.5",
        "libvips": "8.18.7",
        "platform": "linux",
        "arch": "x64",
        "libc": "glibc",
    })
}

/// A picture with what is known to come of it.
struct Certified {
    body: &'static [u8],
    kind: Kind,
    sha256: &'static str,
    length: usize,
}

macro_rules! certified {
    ($($file:literal $kind:ident $sha256:literal $length:literal;)*) => {
        #[cfg(test)]
        const FILES: [&str; 5] = [$($file),*];
        /// `evidence-canonicalization.goldens.json`
        const CERTIFIED: [Certified; 5] = [$(Certified {
            body: include_bytes!(concat!("../certified/", $file)),
            kind: Kind::$kind,
            sha256: $sha256,
            length: $length,
        }),*];
    };
}

certified! {
    "photo-orientation-6-p3-xmp.jpg" Jpeg "984fca34fddbec4dfb7cba5d0e476f146818cd11472cafd7adef9399c62b9a89" 682;
    "screenshot-alpha-orientation-6-p3-xmp.png" Png "c663b404fe742438d265c62b8b72fa584cbaec3554b8c3d7d9767a0287d75cb7" 176;
    "palette-transparency.png" Png "9d48682b5a7fae5d06a412bbe3f9bcd3604c9a8da563bd4e8bc6899f0d0ba800" 133;
    "rgb-16-bit-p3.png" Png "fc54f0d329e4c31693559ef20f7ef349353d7de76651a93f3cf007cb87d7703b" 100;
    "photo-alpha-orientation-6-p3-xmp.webp" Webp "81487d85a90109330cd310a778a3973efdedb4bdbe6daabc7e7e1ed8fe205598" 258;
}

/// Draws pictures, once it has shown that it can.
#[derive(Debug, Clone)]
pub struct Pictures {
    maker: Maker,
    /// Whether the five came out right, once that is known.
    shown: Arc<OnceCell<bool>>,
}

impl Pictures {
    pub fn new(maker: Maker) -> Self {
        Self {
            maker,
            shown: Arc::default(),
        }
    }

    /// Whether this host draws what the TypeScript API does. Until it is so, nobody's picture is taken. A
    /// program that did not answer is asked again the next time.
    pub async fn is_certified(&self) -> bool {
        let shown = self.shown.get_or_try_init(|| async {
            for one in &CERTIFIED {
                let drawn = drawn(&self.maker, one.body, one.kind).await?;
                let is_same = drawn.is_ok_and(|drawn| {
                    drawn.sha256 == one.sha256 && drawn.bytes.len() == one.length
                });
                if !is_same {
                    return Ok::<_, Miss>(false);
                }
            }
            Ok(true)
        });
        matches!(shown.await, Ok(true))
    }

    /// `canonicalizeSupportEvidenceImage`, when it is this picture's turn. `kind` is as its sender says.
    pub async fn draw(&self, body: &[u8], kind: &str) -> Result<Drawn, Refusal> {
        let _place = LINE.try_acquire().map_err(|_| Refusal::Busy)?;
        if !self.is_certified().await {
            return Err(Refusal::Unavailable);
        }
        let kind = looked_at(body, kind)?;
        let drawn = drawn(&self.maker, body, kind).await;
        drawn.unwrap_or(Err(Refusal::Unavailable))
    }
}

/// What is wrong with a picture before anything of it is decoded.
fn looked_at(body: &[u8], kind: &str) -> Result<Kind, Refusal> {
    let kind = Kind::of(&kind.trim().to_lowercase()).ok_or(Refusal::Unsupported)?;
    if body.is_empty() {
        return Err(Refusal::Empty);
    }
    if body.len() > MOST {
        return Err(Refusal::TooLarge);
    }
    if !container::is(kind, body) {
        return Err(Refusal::Mismatch);
    }
    container::check(kind, body).map(|()| kind)
}

/// The maker's word on one picture. The outer error is for a maker that gave none.
async fn drawn(maker: &Maker, body: &[u8], kind: Kind) -> Result<Result<Drawn, Refusal>, Miss> {
    let asked = json!({ "evidence": kind.name(), "pixels": PIXELS, "bytes": MOST });
    let made = maker.ask(&asked, body, DRAWING).await?;
    read(&made, kind).ok_or(Miss::Unmade)
}

fn read(made: &[u8], kind: Kind) -> Option<Result<Drawn, Refusal>> {
    let (line, bytes) = said(made)?;
    if let Some(word) = line["refused"].as_str() {
        let refusal = Refusal::ALL.into_iter().find(|known| known.code() == word);
        return refusal.map(Err);
    }
    let length = usize::try_from(line["evidence"][2].as_u64()?).ok()?;
    let is_whole = (1..=MOST).contains(&length) && length == bytes.len();
    is_whole.then(|| {
        Ok(Drawn {
            kind,
            sha256: sha256(bytes),
            bytes: bytes.to_vec(),
        })
    })
}

/// A digest as everything kept is named by it.
pub fn sha256(bytes: &[u8]) -> String {
    let digest = Sha256::digest(bytes);
    digest.iter().map(|byte| format!("{byte:02x}")).collect()
}
