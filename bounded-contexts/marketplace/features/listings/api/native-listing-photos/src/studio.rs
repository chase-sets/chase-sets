//! Makes the pictures of a photo in a process of its own and keeps them where buyers read them.
//! None of it is inside a transaction, and nothing names a picture until a listing records it.
use crate::{
    photos::{Made, SIZES, Size},
    sha256,
};
pub use chase_sets_object_storage::Settings as BucketSettings;
use chase_sets_object_storage::{Bucket, Fault, Public, address};
use chase_sets_picture_maker::{self as maker, Maker, said};
use futures_util::future::join_all;
use serde_json::{Value, json};
use std::{path::PathBuf, time::Duration};

/// `DEFAULT_LISTING_EVIDENCE_MAX_SOURCE_PIXELS`
pub(crate) const PIXELS: u32 = 25_000_000;
/// `STORED_LISTING_PHOTO_MAX_PIXELS`
pub(crate) const STORED_PIXELS: u32 = 24_000_000;
/// `LISTING_PHOTO_JPEG_MAX_BYTES`
pub const LARGEST_JPEG: usize = 15_000_000;
/// How long the maker may take.
pub const DRAWING: Duration = Duration::from_secs(20);
/// `LISTING_PHOTO_CACHE_CONTROL`
pub(crate) const CACHED: &str = "public, max-age=31536000, immutable";

/// The host's settings for the photos of listings.
#[derive(Clone)]
pub struct Settings<'a> {
    /// The `chase-sets-catalog-picture-maker` program, and the libvips that sharp ships with.
    pub maker: PathBuf,
    pub library: PathBuf,
    pub bucket: BucketSettings<'a>,
    /// Where anyone reads what the bucket keeps.
    pub public_url: &'a str,
}

/// Where photos are kept, and where anyone reads them.
pub struct Files {
    bucket: Bucket,
    base: String,
}

impl std::fmt::Debug for Files {
    fn fmt(&self, out: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        out.write_str("Files")
    }
}

/// A picture that is kept a second time.
#[derive(Debug)]
pub struct Copied {
    pub from: String,
    pub to: String,
    /// The most bytes it can have.
    pub most: usize,
}

/// Where photos are made and kept.
pub struct Studio {
    maker: Maker,
    files: Files,
}

impl std::fmt::Debug for Studio {
    fn fmt(&self, out: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        out.write_str("Studio")
    }
}

/// Why a photo that can be read was not made or not kept. Another try may do better.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Miss {
    /// The maker did not start, or did not say what it made.
    Unmade,
    /// The maker did not end in time.
    Slow,
    /// What storage said, in words that are safe to log.
    Unkept(&'static str),
}

impl Miss {
    pub fn code(self) -> &'static str {
        match self {
            Self::Unmade | Self::Slow => "photo-not-made",
            Self::Unkept(code) => code,
        }
    }
}

impl From<maker::Miss> for Miss {
    fn from(miss: maker::Miss) -> Self {
        match miss {
            maker::Miss::Unmade => Self::Unmade,
            maker::Miss::Slow => Self::Slow,
        }
    }
}

/// The pictures of one photo: the copy that is kept, then its sizes.
#[derive(Debug, PartialEq)]
pub struct Drawn {
    pub made: Made,
    pub bodies: Vec<Vec<u8>>,
}

impl Files {
    /// None where a setting cannot be used.
    pub fn new(bucket: BucketSettings<'_>, public_url: &str) -> Option<Self> {
        let host = ["https://", "http://"]
            .iter()
            .find_map(|scheme| public_url.strip_prefix(scheme));
        let is_base = host.is_some_and(|host| {
            !host.is_empty() && !host.contains(|of: char| of.is_whitespace() || "?#@".contains(of))
        });
        is_base.then_some(Self {
            bucket: Bucket::new(bucket)?,
            base: public_url.into(),
        })
    }

    /// Keeps each of these pictures under another key as well, and says where that is read. None for one that is
    /// not there. Every copy has ended once this has, and what was kept before a failure stays.
    pub async fn copies(&self, of: &[Copied]) -> Result<Vec<Option<String>>, Miss> {
        let ended = join_all(of.iter().map(|one| self.copy(one))).await;
        let unkept = |fault: Fault| Miss::Unkept(fault.code());
        ended.into_iter().map(|one| one.map_err(unkept)).collect()
    }

    async fn copy(&self, Copied { from, to, most }: &Copied) -> Result<Option<String>, Fault> {
        let Some(bytes) = self.bucket.get(from, *most).await? else {
            return Ok(None);
        };
        self.put(to, &bytes).await?;
        Ok(Some(address(&self.base, to)))
    }

    /// Whether something is kept under every key. None of it is read.
    pub async fn are_kept(&self, keys: &[&str]) -> Result<bool, Miss> {
        for found in join_all(keys.iter().map(|key| self.bucket.object(key, 0))).await {
            if found.map_err(|fault| Miss::Unkept(fault.code()))?.is_none() {
                return Ok(false);
            }
        }
        Ok(true)
    }

    async fn put(&self, key: &str, bytes: &[u8]) -> Result<(), Fault> {
        let picture = Public {
            key,
            bytes,
            content_type: "image/webp",
            cache_control: CACHED,
        };
        self.bucket.put(picture).await
    }

    async fn remove(&self, keys: &[String]) {
        if !keys.is_empty() {
            let _ = self.bucket.delete(keys).await;
        }
    }
}

impl Studio {
    /// None where a setting cannot be used.
    pub fn new(settings: Settings<'_>) -> Option<Self> {
        Some(Self {
            maker: Maker::new(settings.maker, settings.library)?,
            files: Files::new(settings.bucket, settings.public_url)?,
        })
    }

    /// What is made of a photo, or None when it cannot be read or nothing of it is left once
    /// its ground is cut away.
    pub async fn draw(&self, body: &[u8]) -> Result<Option<Drawn>, Miss> {
        let asked = json!({ "listing": PIXELS });
        let drawn = self.maker.ask(&asked, body, DRAWING).await?;
        read(&drawn, body).ok_or(Miss::Unmade)
    }

    /// The copy that is kept of a photo, as a JPEG.
    pub async fn jpeg(&self, kept: &[u8]) -> Result<Vec<u8>, Miss> {
        let asked = json!({ "jpeg": STORED_PIXELS });
        let made = self.maker.ask(&asked, kept, DRAWING).await?;
        read_jpeg(&made).ok_or(Miss::Unmade)
    }

    /// Keeps each picture under its key and says where it is read. Every upload has ended once
    /// this has, and after a failure all of them are removed again, those too of which nobody
    /// knows whether they were kept: no listing names them, so nothing would later.
    pub async fn keep(
        &self,
        keys: Vec<String>,
        bodies: &[Vec<u8>],
    ) -> Result<Vec<(String, String)>, Miss> {
        let puts = keys.iter().zip(bodies);
        let ended = join_all(puts.map(|(key, bytes)| self.files.put(key, bytes))).await;
        if let Some(fault) = ended.iter().find_map(|put| put.as_ref().err()) {
            self.remove(&keys).await;
            return Err(Miss::Unkept(fault.code()));
        }
        let placed = keys.into_iter().map(|key| {
            let read = address(&self.files.base, &key);
            (key, read)
        });
        Ok(placed.collect())
    }

    /// What is kept under a key, or None where there is nothing. More than `most` bytes are a miss.
    pub async fn kept(&self, key: &str, most: usize) -> Result<Option<Vec<u8>>, Miss> {
        let kept = self.files.bucket.get(key, most).await;
        kept.map_err(|fault| Miss::Unkept(fault.code()))
    }

    /// Removes pictures that no listing names. What storage does not do now stays.
    pub async fn remove(&self, keys: &[String]) {
        self.files.remove(keys).await;
    }
}

/// The JPEG the maker answers with.
pub(crate) fn read_jpeg(made: &[u8]) -> Option<Vec<u8>> {
    let (line, jpeg) = said(made)?;
    let length = usize::try_from(line["jpeg"][2].as_u64()?).ok()?;
    (length > 0 && length == jpeg.len()).then(|| jpeg.to_vec())
}

/// What the maker said of the photo `body`. The outer None is for what it does not say.
pub(crate) fn read(made: &[u8], body: &[u8]) -> Option<Option<Drawn>> {
    let (line, mut rest) = said(made)?;
    if line["error"].is_string() {
        return Some(None);
    }
    let mut bodies = Vec::new();
    let mut size = |of: &Value| {
        let side = |of: &Value| u32::try_from(of.as_u64()?).ok();
        let [width, height, bytes] = of.as_array()?.as_slice() else {
            return None;
        };
        let bytes = usize::try_from(bytes.as_u64()?).ok()?;
        let (one, left) = rest.split_at_checked(bytes)?;
        rest = left;
        bodies.push(one.to_vec());
        Some(Size {
            width: side(width)?,
            height: side(height)?,
            bytes,
        })
    };
    let kept = size(&line["source"])?;
    let sizes: Option<Vec<Size>> = line["sizes"].as_array()?.iter().map(size).collect();
    let sizes: [Size; SIZES.len()] = sizes?.try_into().ok()?;
    let shown = line["shown"].as_str()?;
    let whole = rest.is_empty() && bodies.first().is_some_and(|kept| sha256(kept) == shown);
    whole.then(|| {
        Some(Drawn {
            made: Made {
                source_hash: sha256(body),
                kept_hash: shown.into(),
                kept,
                sizes,
            },
            bodies,
        })
    })
}
