//! Makes the picture a promotion asks for, outside any transaction: asks its provider for it,
//! has a process of its own make its sizes and keeps them in the bucket the Catalog shows its
//! pictures from. All of it is safe to repeat: the same picture has the same names and bytes.
use crate::promotion::{
    list,
    pictures::{self, Cause, Made, Order, Prepared, SIZES, Size, Unmade, WEBP, Way, Why},
    text,
};
pub use chase_sets_object_storage::Settings as BucketSettings;
use chase_sets_object_storage::{Bucket, Public};
use chase_sets_projection_runner::postgres::{Error, append::now};
use reqwest::{
    Client, Response, Url,
    header::{ACCEPT, CONTENT_LENGTH, CONTENT_TYPE, LOCATION},
    redirect::Policy,
};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{future::poll_fn, path::PathBuf, process::Stdio, task::Poll, time::Duration};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    process::Command,
    sync::Semaphore,
    time::timeout,
};

#[cfg(test)]
mod tests;

/// Who asks. The hosts of some providers refuse a client that does not say.
const AGENT: &str = "ChaseSets/1.0 (+https://chasesets.com)";
const LARGEST: usize = 10 << 20;
/// How long a picture may take to come, `PICTURE_TIMEOUT_MS` and `LORCANA_PICTURE_TIMEOUT_MS`.
const DEADLINE: Duration = Duration::from_secs(15);
// `BoundedHttpObjectErrorCode`
const ABSENT: &str = "not-found";
const INVALID: &str = "response-invalid";
const ENDLESS: &str = "response-too-large";
const LATE: &str = "deadline-exceeded";
const ASTRAY: &str = "redirect-refused";
const CUT: &str = "transport-failed";
/// What the incumbent says when a picture takes longer than it waits for one.
const ABORTED: &str = "The operation was aborted due to timeout";
/// `MAX_REDIRECTS`
const REDIRECTS: usize = 3;
/// The most a kept source may be, and all that is made of a picture.
const KEPT: usize = 32 << 20;
/// How long one picture may take, all in all. The claim is renewed before it and the pass has to
/// have room for the step after it.
pub const LIMIT: Duration = Duration::from_secs(45);
/// `ASSET_CACHE_CONTROL`
const CACHED: &str = "public, max-age=31536000, immutable";

/// What the incumbent says of a failure without words of its own.
const FAILED: &str = "Catalog asset processing failed.";
/// How many characters are kept of what the maker says of a picture it cannot make.
const LONGEST: usize = 300;
const UNREACHED: &str = "fetch failed";

/// Where pictures are made and kept.
pub struct Studio {
    /// Follows no redirect by itself.
    client: Client,
    stand_in: Option<String>,
    maker: PathBuf,
    library: PathBuf,
    bucket: Bucket,
    base: String,
    /// One picture is made at a time, however many lanes ask for one: each maker may take as much
    /// memory as it is allowed.
    turn: Semaphore,
    limit: Duration,
    /// How long a picture may take to come, with every address it leads to.
    patience: Duration,
}

impl std::fmt::Debug for Studio {
    fn fmt(&self, out: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        out.write_str("Studio")
    }
}

/// The host's settings for its pictures.
#[derive(Clone)]
pub struct StudioSettings<'a> {
    /// The `chase-sets-catalog-picture-maker` program, and the libvips that sharp ships with.
    pub maker: PathBuf,
    pub library: PathBuf,
    pub bucket: BucketSettings<'a>,
    /// Where anyone reads what the bucket keeps.
    pub public_url: &'a str,
    /// Answers for `https://host/path` at `<stand_in>/host/path`: a plain HTTP address of this
    /// machine, for a fixture.
    pub stand_in: Option<&'a str>,
}

/// Why there is no picture.
#[derive(Debug, Clone, PartialEq)]
struct Miss {
    words: String,
    /// Safe to log, unlike the words, which may name an address.
    code: Option<&'static str>,
    status: Option<u16>,
    cause: Option<Cause>,
    why: Why,
}

/// Why no address answered, of those a picture leads to.
enum Unled {
    /// The first one is not the provider's.
    Unknown,
    /// A later one is not.
    Away,
    /// There were too many.
    Round,
    Late,
    Unreached,
}

impl Miss {
    /// `BoundedHttpObjectError`
    fn bounded(code: &'static str, status: Option<u16>) -> Self {
        let why = match (code, status) {
            (ABSENT, _) => Why::Absent,
            (INVALID, Some(status)) => Why::Answered(status),
            (INVALID, None) => Why::NoPicture,
            (ENDLESS, _) => Why::TooLarge,
            (LATE, _) => Why::Late,
            (ASTRAY, _) => Why::Redirected,
            _ => Why::Unreached,
        };
        Self {
            why,
            ..Self::coded(code, status)
        }
    }

    fn coded(code: &'static str, status: Option<u16>) -> Self {
        Self {
            words: code.into(),
            code: Some(code),
            status,
            cause: None,
            why: Why::default(),
        }
    }

    fn told(words: impl Into<String>) -> Self {
        Self {
            words: words.into(),
            code: None,
            status: None,
            cause: None,
            why: Why::default(),
        }
    }

    /// Asking again would not change it.
    fn settled(self) -> Self {
        let why = match (self.why, self.status) {
            (why @ (Why::Answered(_) | Why::TooLarge), _) => why,
            (_, Some(status)) => Why::Answered(status),
            (_, None) => Why::NoPicture,
        };
        Self {
            cause: Some(Cause::Invalid),
            why,
            ..self
        }
    }

    /// Whoever was asked did not answer, or not to the end.
    fn passing(self) -> Self {
        Self {
            cause: Some(Cause::Passing),
            why: Why::Unreached,
            ..self
        }
    }
}

/// What the maker made: the source, where it had to be put in Catalog's format first, and its
/// sizes in the order of `SIZES`.
#[derive(Debug, PartialEq)]
enum Reply {
    /// Why it can make nothing of the picture, in its own words.
    Refused(String),
    Held(String),
    New {
        source: Option<Vec<u8>>,
        hash: String,
        prepared: Prepared,
        sizes: Vec<Vec<u8>>,
    },
}

/// What there is of any picture without a studio.
pub fn unstored() -> Made {
    Err(pictures::UNSTORED.into())
}

impl Studio {
    /// None where a setting cannot be used.
    pub fn new(settings: StudioSettings<'_>) -> Option<Self> {
        let StudioSettings {
            maker,
            library,
            bucket,
            public_url,
            stand_in,
        } = settings;
        let stand_in = match stand_in {
            None => None,
            Some(base) => Some(here(base)?),
        };
        let client = Client::builder()
            .no_proxy()
            .user_agent(AGENT)
            .timeout(DEADLINE)
            .pool_max_idle_per_host(0)
            .redirect(Policy::none())
            .build();
        let is_base = Url::parse(public_url)
            .is_ok_and(|url| matches!(url.scheme(), "https" | "http") && url.query().is_none());
        let paths = [&maker, &library];
        let is_usable = is_base && paths.iter().all(|path| path.is_absolute());
        is_usable.then_some(Self {
            client: client.ok()?,
            stand_in,
            maker,
            library,
            bucket: Bucket::new(bucket)?,
            base: public_url.into(),
            turn: Semaphore::new(1),
            limit: LIMIT,
            patience: DEADLINE,
        })
    }

    /// The picture as the Catalog says it, or why there is none, which is also logged.
    pub async fn make(&self, order: &Order) -> Made {
        let made = match timeout(self.limit, self.made(order)).await {
            Ok(made) => made,
            Err(_) => Err(Miss::coded(LATE, None)),
        };
        let is_tcgdex = matches!(order, Order::Fetch { way, .. } if way.is_of_tcgdex());
        made.map(Some).or_else(|miss| {
            let (item, provider) = match order {
                Order::Fetch { item, provider, .. } => (item, Some(provider.as_str())),
                Order::Recut { item, current, .. } => {
                    (item, text(&current["sourcePolicy"], "sourceProviderKey"))
                }
            };
            pictures::log(item, provider, miss.code, miss.status);
            match miss.code {
                Some(pictures::REFUSED) => Ok(None),
                _ => Err(Unmade {
                    words: miss.words,
                    cause: miss.cause.filter(|_| is_tcgdex),
                    why: miss.why,
                }),
            }
        })
    }

    async fn made(&self, order: &Order) -> Result<Value, Miss> {
        match order {
            Order::Fetch {
                item,
                way,
                provider,
                address,
                corner,
                at,
                held,
                ..
            } => {
                let body = self.fetched(*way, provider, address).await?;
                if *way == Way::Scrydex && is_card_back(&body) {
                    return Err(Miss {
                        cause: Some(Cause::NotFound),
                        why: Why::Absent,
                        ..Miss::told(format!("Scrydex has no picture at {address}."))
                    });
                }
                // TCGdex's own is kept as it came. Of its cards, no picture is looked for among the held ones.
                let is_encoded = *way == Way::Tcgdex;
                let known = held.iter().filter(|_| !way.is_of_tcgdex());
                let known: Vec<_> = known.filter_map(|set| text(set, "sourceHash")).collect();
                let (hash, mut prepared, source, sizes) =
                    match self.process(&body, is_encoded, *corner, &known).await? {
                        Reply::Refused(_)
                            if matches!(way, Way::PokemonTcgData | Way::Scrydex) =>
                        {
                            let of = match way {
                                Way::Scrydex => "Scrydex",
                                _ => "Pokemon TCG Data",
                            };
                            let words = format!("{of} picture cannot be read for {address}.");
                            return Err(Miss::told(words).settled());
                        }
                        Reply::Refused(words) => return Err(Miss::told(words)),
                        Reply::Held(hash) => {
                            let set = pictures::holds(held, &hash).cloned();
                            return set.ok_or_else(|| Miss::told(FAILED));
                        }
                        Reply::New {
                            source,
                            hash,
                            prepared,
                            sizes,
                        } => (hash, prepared, source.unwrap_or(body), sizes),
                    };
                prepared.source.bytes = source.len();
                let folder = pictures::folder(item);
                let names = pictures::names(&folder, &hash, &prepared.shown, *corner);
                let bodies = std::iter::once(&source).chain(&sizes);
                self.keep(names.iter().zip(bodies)).await?;
                let from = (provider.as_str(), address.as_str(), at.as_str());
                Ok(pictures::set(&prepared, &names, &hash, from, &self.base))
            }
            Order::Recut {
                current, corner, ..
            } => {
                let name = text(&current["source"], "storageKey").unwrap_or_default();
                let kept = self.bucket.get(name, KEPT).await.map_err(unkept)?;
                let missing = "Product asset source image is not in storage.";
                let body = kept.ok_or_else(|| Miss::told(missing))?;
                let (hash, prepared, sizes) = match self.process(&body, true, *corner, &[]).await? {
                    Reply::New {
                        hash,
                        prepared,
                        sizes,
                        ..
                    } => (hash, prepared, sizes),
                    Reply::Refused(words) => return Err(Miss::told(words)),
                    Reply::Held(_) => return Err(Miss::told(FAILED)),
                };
                if current["sourceHash"] != hash {
                    let words = "Stored product asset source does not match its source hash.";
                    return Err(Miss::told(words));
                }
                let folder = name.rsplit_once('/').map_or(name, |(folder, _)| folder);
                let names = pictures::names(folder, &hash, &prepared.shown, *corner);
                self.keep(names[1..].iter().zip(&sizes)).await?;
                let at = now().map_err(|_: Error| Miss::told(FAILED))?;
                let mut set = current.clone();
                let sizes = pictures::sizes(&prepared, &names[1..], &self.base, &at);
                set["variants"] = sizes.into();
                Ok(set)
            }
        }
    }

    /// Where a picture is asked for at an address its provider may be asked at.
    fn address(&self, address: &str) -> Result<Url, Unled> {
        let url = Url::parse(address).map_err(|_| Unled::Unknown)?;
        let Some(base) = &self.stand_in else {
            return Ok(url);
        };
        let path = url.as_str().strip_prefix("https://").unwrap_or_default();
        Url::parse(&format!("{base}/{path}")).map_err(|_| Unled::Unreached)
    }

    /// `fetchKnownPicture`: the answer of an address or of one it leads to, each looked at before it is
    /// asked.
    async fn led(&self, provider: &str, address: &str, accept: &str) -> Result<Response, Unled> {
        let unread = |error: reqwest::Error| match error.is_timeout() {
            true => Unled::Late,
            false => Unled::Unreached,
        };
        let mut address = address.to_owned();
        for redirects in 0..=REDIRECTS {
            match redirects {
                0 if !pictures::is_known(provider, &address) => return Err(Unled::Unknown),
                1.. if !pictures::is_followed(provider, &address) => return Err(Unled::Away),
                _ => {}
            }
            let url = self.address(&address)?;
            let request = self.client.get(url).header(ACCEPT, accept);
            let reply = request.send().await.map_err(unread)?;
            let to = reply.headers().get(LOCATION);
            let to = to.filter(|to| reply.status().is_redirection() && !to.is_empty());
            let Some(to) = to else {
                return Ok(reply);
            };
            let to: String = to.as_bytes().iter().copied().map(char::from).collect();
            let next = Url::parse(&address).and_then(|from| from.join(&to));
            address = next.map(String::from).unwrap_or_default();
        }
        Err(Unled::Round)
    }

    async fn fetched(&self, way: Way, provider: &str, address: &str) -> Result<Vec<u8>, Miss> {
        match way {
            Way::Bounded => {
                let asked = timeout(self.patience, self.bounded(provider, address)).await;
                asked.unwrap_or_else(|_| Err(Miss::bounded(LATE, None)))
            }
            Way::Lorcana | Way::Tcgdex | Way::PokemonTcgData | Way::Scrydex => {
                let asked = timeout(self.patience, self.asked(way, provider, address)).await;
                let asked = asked.unwrap_or_else(|_| Err(Miss::coded(LATE, None)));
                let asked = asked.map_err(|miss| match miss.code {
                    Some(LATE) => Miss {
                        words: ABORTED.into(),
                        ..miss.passing()
                    },
                    _ => miss,
                });
                asked.map_err(|miss| match way {
                    // Only the pictures of TCGdex's cards are told apart.
                    Way::Lorcana => Miss {
                        why: Why::default(),
                        ..miss
                    },
                    Way::PokemonTcgData if miss.cause.is_some() || miss.code == Some(ENDLESS) => {
                        miss.settled()
                    }
                    _ => miss,
                })
            }
        }
    }

    async fn asked(&self, way: Way, provider: &str, address: &str) -> Result<Vec<u8>, Miss> {
        let reply = self.led(provider, address, "*/*").await;
        let reply = reply.map_err(|unled| match unled {
            Unled::Unknown | Unled::Away => Miss::coded(pictures::REFUSED, None),
            Unled::Round => Miss::told("A picture address redirected too many times."),
            Unled::Late => Miss::coded(LATE, None).passing(),
            Unled::Unreached => Miss::told(UNREACHED).passing(),
        })?;
        let status = reply.status();
        let of = match way {
            Way::Lorcana => "Lorcana image asset",
            _ => "TCGdex asset",
        };
        if !status.is_success() {
            let status = status.as_u16();
            let words = format!("{of} request failed with {status} for {address}.");
            let (cause, why) = match status {
                404 => (Cause::NotFound, Why::Absent),
                408 | 429 | 500.. => (Cause::Passing, Why::Unreached),
                _ => (Cause::Invalid, Why::Answered(status)),
            };
            return Err(Miss {
                status: Some(status),
                cause: Some(cause),
                why,
                ..Miss::told(words)
            });
        }
        let kind = kind_of(&reply);
        let is_lorcana = way == Way::Lorcana;
        let wanted = match way {
            Way::PokemonTcgData | Way::Scrydex => "image/png",
            _ => WEBP,
        };
        if is_lorcana && !kind.to_lowercase().starts_with("image/") {
            let words = format!("{of} response must be an image for {address}.");
            return Err(Miss::told(words));
        }
        let body = body(reply).await.map_err(|unread| match unread {
            Unread::Endless => Miss::bounded(ENDLESS, None),
            Unread::Late => Miss::coded(LATE, None),
            Unread::Cut => Miss::told("terminated").passing(),
        })?;
        // Without a type it is taken for what it should be.
        if !is_lorcana && !["", wanted].contains(&kind.as_str()) {
            let words = format!("TCGdex high quality asset must be {wanted} for {address}.");
            return Err(Miss {
                cause: Some(Cause::Invalid),
                why: Why::Answered(status.as_u16()),
                ..Miss::told(words)
            });
        }
        Ok(body)
    }

    /// `readBoundedHttpObject`, and that it is a picture.
    async fn bounded(&self, provider: &str, address: &str) -> Result<Vec<u8>, Miss> {
        let reply = self.led(provider, address, "image/*").await;
        let reply = reply.map_err(|unled| match unled {
            Unled::Unknown => Miss::coded(pictures::REFUSED, None),
            Unled::Away | Unled::Round => Miss::bounded(ASTRAY, None),
            Unled::Late => Miss::bounded(LATE, None),
            Unled::Unreached => Miss::bounded(CUT, None),
        })?;
        let status = reply.status();
        match status.as_u16() {
            404 => return Err(Miss::bounded(ABSENT, Some(404))),
            // These have no body.
            code if !status.is_success() || [204, 205].contains(&code) => {
                return Err(Miss::bounded(INVALID, Some(code)));
            }
            _ => {}
        }
        let kind = kind_of(&reply);
        let body = body(reply).await.map_err(|unread| match unread {
            Unread::Endless => Miss::bounded(ENDLESS, None),
            Unread::Late => Miss::bounded(LATE, None),
            Unread::Cut => Miss::bounded(CUT, None),
        })?;
        if !kind.to_lowercase().starts_with("image/") {
            let words = "Catalog promotion image response must be an image.";
            return Err(Miss::told(words));
        }
        Ok(body)
    }

    /// Has a process of its own make the sizes of a picture, once no other is at work. It is given
    /// nothing but the picture, and ends with this future.
    async fn process(
        &self,
        body: &[u8],
        is_encoded: bool,
        corner: Option<f64>,
        held: &[&str],
    ) -> Result<Reply, Miss> {
        let _turn = self.turn.acquire().await.map_err(|_| Miss::told(FAILED))?;
        let failed = |_: std::io::Error| Miss::told(FAILED);
        let mut child = Command::new(&self.maker)
            .arg(&self.library)
            .env_clear()
            .current_dir("/")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true)
            .spawn()
            .map_err(failed)?;
        let pipes = child.stdin.take().zip(child.stdout.take());
        let (mut input, output) = pipes.ok_or_else(|| Miss::told(FAILED))?;
        let asked = json!({ "encoded": is_encoded, "corner": corner, "held": held });
        let asked = format!("{asked}\n");
        let give = async move {
            // It may refuse the picture before it has all of it.
            let _ = input.write_all(asked.as_bytes()).await;
            let _ = input.write_all(body).await;
            let _ = input.shutdown().await;
        };
        let take = async move {
            let mut made = Vec::new();
            let most = u64::try_from(KEPT).unwrap_or(u64::MAX);
            output.take(most + 1).read_to_end(&mut made).await?;
            Ok(made)
        };
        let ((), made) = tokio::join!(give, take);
        let made = made.map_err(failed)?;
        let status = child.wait().await.map_err(failed)?;
        if !status.success() || made.len() > KEPT {
            return Err(Miss::told(FAILED));
        }
        reply(&made).ok_or_else(|| Miss::told(FAILED))
    }

    /// Uploads all of them together, and says which failed first once every one has ended.
    async fn keep<'a>(
        &self,
        all: impl Iterator<Item = (&'a String, &'a Vec<u8>)>,
    ) -> Result<(), Miss> {
        let puts = all.map(|(key, bytes)| {
            Box::pin(self.bucket.put(Public {
                key,
                bytes,
                content_type: WEBP,
                cache_control: CACHED,
            }))
        });
        let mut puts: Vec<_> = puts.collect();
        let mut kept = Ok(());
        poll_fn(|context| {
            puts.retain_mut(|put| match put.as_mut().poll(context) {
                Poll::Pending => true,
                Poll::Ready(ended) => {
                    kept = kept.and(ended);
                    false
                }
            });
            match puts.is_empty() {
                true => Poll::Ready(()),
                false => Poll::Pending,
            }
        })
        .await;
        kept.map_err(unkept)
    }
}

fn unkept(fault: chase_sets_object_storage::Fault) -> Miss {
    let code = fault.code();
    Miss {
        words: format!("Catalog asset storage failed ({code})."),
        ..Miss::coded(code, None)
    }
}

/// What the maker said, but for the length of a source that it did not write. None is for what it
/// does not say.
fn reply(made: &[u8]) -> Option<Reply> {
    let at = made.iter().position(|byte| *byte == b'\n')?;
    let (line, mut rest) = (&made[..at], &made[at + 1..]);
    let line: Value = serde_json::from_slice(line).ok()?;
    if let Some(words) = text(&line, "error") {
        return Some(Reply::Refused(words.chars().take(LONGEST).collect()));
    }
    if let Some(hash) = text(&line, "held") {
        return Some(Reply::Held(hash.into()));
    }
    let number = |of: &Value| usize::try_from(of.as_u64()?).ok();
    let side = |of: &Value| u32::try_from(of.as_u64()?).ok();
    let mut taken = |bytes: usize| {
        let (one, left) = rest.split_at_checked(bytes)?;
        rest = left;
        Some(one.to_vec())
    };
    let [width, height, encoded] = list(&line, "source") else {
        return None;
    };
    let source = match encoded {
        Value::Null => None,
        bytes => Some(taken(number(bytes)?)?),
    };
    let mut sizes = Vec::new();
    let mut bodies = Vec::new();
    for size in list(&line, "sizes") {
        let bytes = number(&size[2])?;
        bodies.push(taken(bytes)?);
        sizes.push(Size {
            width: side(&size[0])?,
            height: side(&size[1])?,
            bytes,
        });
    }
    let sizes: [Size; SIZES.len()] = sizes.try_into().ok()?;
    let is_hash = |of: &str| of.len() == 64 && of.bytes().all(|byte| byte.is_ascii_hexdigit());
    let said = |member| text(&line, member).filter(|of| is_hash(of));
    let prepared = Prepared {
        source: Size {
            width: side(width)?,
            height: side(height)?,
            bytes: 0,
        },
        shown: said("shown")?.into(),
        sizes,
    };
    let hash = said("hash")?.into();
    rest.is_empty().then_some(Reply::New {
        source,
        hash,
        prepared,
        sizes: bodies,
    })
}

/// `scrydexCardBack`
fn is_card_back(body: &[u8]) -> bool {
    let digest = Sha256::digest(body);
    let hash: String = digest.iter().map(|byte| format!("{byte:02x}")).collect();
    hash == pictures::SCRYDEX_CARD_BACK
}

enum Unread {
    Late,
    Endless,
    Cut,
}

async fn body(mut reply: Response) -> Result<Vec<u8>, Unread> {
    let declared = reply.headers().get(CONTENT_LENGTH);
    let declared = declared.and_then(|length| length.to_str().ok()?.parse::<u64>().ok());
    if declared.is_some_and(|length| length > LARGEST as u64) {
        return Err(Unread::Endless);
    }
    let mut body = Vec::new();
    loop {
        match reply.chunk().await {
            Ok(Some(part)) if part.len() > LARGEST - body.len() => return Err(Unread::Endless),
            Ok(Some(part)) => body.extend_from_slice(&part),
            Ok(None) => return Ok(body),
            Err(error) if error.is_timeout() => return Err(Unread::Late),
            Err(_) => return Err(Unread::Cut),
        }
    }
}

/// The type an answer says it is of, without its parameters.
fn kind_of(reply: &Response) -> String {
    let kind = reply.headers().get(CONTENT_TYPE);
    let kind = kind.and_then(|kind| kind.to_str().ok()).unwrap_or_default();
    let kind = kind.split(';').next().unwrap_or_default();
    kind.trim().to_owned()
}

/// The address of a stand-in without its last slash.
fn here(base: &str) -> Option<String> {
    let url = Url::parse(base).ok()?;
    let is_here = matches!(url.host_str()?, "localhost" | "127.0.0.1" | "[::1]");
    let is_plain = url.scheme() == "http"
        && url.username().is_empty()
        && url.password().is_none()
        && url.query().is_none()
        && url.fragment().is_none();
    (is_here && is_plain).then(|| url.as_str().trim_end_matches('/').to_owned())
}
