//! Makes the pictures of a photo in a process of its own and keeps them where buyers read them.
//! None of it is inside a transaction, and nothing names a picture until a listing records it.
use crate::{
    photos::{Made, SIZES, Size},
    sha256,
};
pub use chase_sets_object_storage::Settings as BucketSettings;
use chase_sets_object_storage::{Bucket, Public, address};
use futures_util::future::join_all;
use serde_json::{Value, json};
use std::{path::PathBuf, process::Stdio, time::Duration};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    process::Command,
    time::timeout,
};

/// `DEFAULT_LISTING_EVIDENCE_MAX_SOURCE_PIXELS`
pub(crate) const PIXELS: u32 = 25_000_000;
/// The most that is made of one photo.
const MOST: u64 = 32 << 20;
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

/// Where photos are made and kept.
pub struct Studio {
    maker: PathBuf,
    library: PathBuf,
    bucket: Bucket,
    base: String,
}

impl std::fmt::Debug for Studio {
    fn fmt(&self, out: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        out.write_str("Studio")
    }
}

/// Why a photo that can be read was not made or not kept. Another try may do better.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Miss {
    /// The maker did not start, did not end in time or did not say what it made.
    Unmade,
    /// What storage said, in words that are safe to log.
    Unkept(&'static str),
}

impl Miss {
    pub fn code(self) -> &'static str {
        match self {
            Self::Unmade => "photo-not-made",
            Self::Unkept(code) => code,
        }
    }
}

/// The pictures of one photo: the copy that is kept, then its sizes.
#[derive(Debug, PartialEq)]
pub(crate) struct Drawn {
    pub made: Made,
    pub bodies: Vec<Vec<u8>>,
}

impl Studio {
    /// None where a setting cannot be used.
    pub fn new(settings: Settings<'_>) -> Option<Self> {
        let Settings {
            maker,
            library,
            bucket,
            public_url,
        } = settings;
        let host = ["https://", "http://"]
            .iter()
            .find_map(|scheme| public_url.strip_prefix(scheme));
        let is_base = host.is_some_and(|host| {
            !host.is_empty() && !host.contains(|of: char| of.is_whitespace() || "?#@".contains(of))
        });
        let is_usable = is_base && maker.is_absolute() && library.is_absolute();
        is_usable.then_some(Self {
            maker,
            library,
            bucket: Bucket::new(bucket)?,
            base: public_url.into(),
        })
    }

    /// What is made of a photo, or None when it cannot be read or nothing of it is left once
    /// its ground is cut away.
    pub(crate) async fn draw(&self, body: &[u8]) -> Result<Option<Drawn>, Miss> {
        let drawn = timeout(DRAWING, self.process(body)).await;
        let drawn = drawn.ok().flatten().ok_or(Miss::Unmade)?;
        read(&drawn, body).ok_or(Miss::Unmade)
    }

    /// The maker is given nothing but the photo, and ends with this future.
    async fn process(&self, body: &[u8]) -> Option<Vec<u8>> {
        let mut child = Command::new(&self.maker)
            .arg(&self.library)
            .env_clear()
            .current_dir("/")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true)
            .spawn()
            .ok()?;
        let (mut input, output) = child.stdin.take().zip(child.stdout.take())?;
        let asked = format!("{}\n", json!({ "listing": PIXELS }));
        let give = async move {
            // It may refuse the photo before it has all of it.
            let _ = input.write_all(asked.as_bytes()).await;
            let _ = input.write_all(body).await;
            let _ = input.shutdown().await;
        };
        let take = async move {
            let mut made = Vec::new();
            let read = output.take(MOST + 1).read_to_end(&mut made).await;
            read.ok().map(|_| made)
        };
        let ((), made) = tokio::join!(give, take);
        let made = made.filter(|made| made.len() as u64 <= MOST)?;
        let ended = child.wait().await.ok()?;
        ended.success().then_some(made)
    }

    /// Keeps each picture under its key and says where it is read. Every upload has ended once
    /// this has, and after a failure those that were kept are removed again: no listing names
    /// them, so nothing would later.
    pub(crate) async fn keep(
        &self,
        keys: Vec<String>,
        bodies: &[Vec<u8>],
    ) -> Result<Vec<(String, String)>, Miss> {
        let puts = keys.iter().zip(bodies).map(|(key, bytes)| {
            self.bucket.put(Public {
                key,
                bytes,
                content_type: "image/webp",
                cache_control: CACHED,
            })
        });
        let ended = join_all(puts).await;
        if let Some(fault) = ended.iter().find_map(|put| put.as_ref().err()) {
            let kept = keys.iter().zip(&ended).filter(|(_, put)| put.is_ok());
            let kept: Vec<_> = kept.map(|(key, _)| key.clone()).collect();
            self.remove(&kept).await;
            return Err(Miss::Unkept(fault.code()));
        }
        let placed = keys.into_iter().map(|key| {
            let read = address(&self.base, &key);
            (key, read)
        });
        Ok(placed.collect())
    }

    /// Removes pictures that no listing names. What storage does not do now stays.
    pub(crate) async fn remove(&self, keys: &[String]) {
        if !keys.is_empty() {
            let _ = self.bucket.delete(keys).await;
        }
    }
}

/// What the maker said of the photo `body`. The outer None is for what it does not say.
pub(crate) fn read(said: &[u8], body: &[u8]) -> Option<Option<Drawn>> {
    let at = said.iter().position(|byte| *byte == b'\n')?;
    let (line, mut rest) = (&said[..at], &said[at + 1..]);
    let line: Value = serde_json::from_slice(line).ok()?;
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
