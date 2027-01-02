//! Which picture a promoted card gets, and what its Catalog Item then says of it.
//! `seeding/product-asset-normalization.ts` and the picture parts of the application.
use super::{Refusal, alike, author::Author, item::Item, keys, list, profile::small, text};
use chase_sets_projection_runner::{js, notes};
use indexmap::IndexSet;
use serde_json::{Value, json};
use url::Url;

/// Cards whose pictures are kept only from a source that may supply them. A picture of
/// theirs that cannot be made leaves the card without one instead of failing it.
const OWNED: [&str; 5] = [
    "magic-card-print",
    "one-piece-card-print",
    "one-piece-sealed-product",
    "yugioh-card-print",
    "yugioh-sealed-product",
];
/// Who has some of the pictures that TCGdex lacks. That project has ended, so its host may stop answering.
const POKEMON_TCG_DATA: &str = "images.pokemontcg.io";
/// Who has pictures of single prints, where TCGdex has one for the card.
const SCRYDEX: &str = "images.scrydex.com";
/// `scrydexCardBack`: what it answers, as if all were well, for a file it does not have.
pub const SCRYDEX_CARD_BACK: &str =
    "d977d02a927053e6c5b697d30fbadcf97bbe191992ae058bc1bfe10954169633";
/// Where each provider keeps its pictures. Nobody else is asked for one, whatever a record says.
/// TCGplayer has none on purpose: Chase Sets asks nothing of it.
const HOSTS: [(&str, &[&str]); 7] = [
    ("lorcanajson", &["images.lorcanajson.org"]),
    ("lorcast", &["cards.lorcast.io"]),
    ("scrydex", &[SCRYDEX, "cdn.scrydex.com"]),
    ("scryfall", &["cards.scryfall.io"]),
    ("tcgdex", &["assets.tcgdex.net", POKEMON_TCG_DATA, SCRYDEX]),
    ("ygojson", &["ms.yugipedia.com"]),
    ("ygoprodeck", &["images.ygoprodeck.com", "ms.yugipedia.com"]),
];
/// `PICTURE_REDIRECT_HOSTS`: where a provider's own host sends whoever asks it on to. They are asked
/// only then, and no record may name them.
const REDIRECT_HOSTS: [(&str, &[&str]); 2] = [
    ("ygojson", &["img.yugipedia.com"]),
    ("ygoprodeck", &["img.yugipedia.com"]),
];
/// `unnamedPictureFolders`: sets with cards whose picture TCGdex has but does not name, and where it
/// keeps them. A gallery's are under the main set it was packed with. Those of `sm3.5` and `sm7.5`
/// are in a folder named without the dot. Those of the promos and of the Japanese sets are in the
/// set's own folder. Some numbers have none.
const UNNAMED: [(&str, &str); 16] = [
    ("swsh4.5sv", "swsh/swsh4.5"),
    ("swsh9tg", "swsh/swsh9"),
    ("swsh10tg", "swsh/swsh10"),
    ("swsh11tg", "swsh/swsh11"),
    ("swsh12tg", "swsh/swsh12"),
    ("swsh12.5gg", "swsh/swsh12.5"),
    ("sm3.5", "sm/sm35"),
    ("sm7.5", "sm/sm75"),
    ("svp", "sv/svp"),
    ("mep", "me/mep"),
    ("S8b", "S/S8b"),
    ("SM12a", "SM/SM12a"),
    ("S12a", "S/S12a"),
    ("SM8b", "SM/SM8b"),
    ("SV5M", "SV/SV5M"),
    ("SV8", "SV/SV8"),
];
/// The hosts of these add the time of a picture to its address.
const STAMPED: [&str; 2] = ["lorcast", "scryfall"];
/// The sizes a picture is stored in: its use, its density, its width and its quality.
pub const SIZES: [(&str, u32, u32, u32); 6] = [
    ("thumbnail", 1, 96, 78),
    ("thumbnail", 2, 192, 78),
    ("search-card", 1, 224, 80),
    ("search-card", 2, 448, 80),
    ("catalog-detail", 1, 480, 84),
    ("catalog-detail", 2, 960, 84),
];
const TRIMMED: &str = "trim-alpha-v1";
const CUT: &str = "card-shape-v1";
pub const WEBP: &str = "image/webp";
pub const DIAGNOSTIC: &str = "asset-processing-failed";
/// The code in the log of a picture that is not asked for.
pub const REFUSED: &str = "picture-host-refused";
/// `requireCatalogAssetStorage`
pub const UNSTORED: &str =
    "Catalog asset storage is required to promote source observation image assets.";

/// The corner radius of a card of this kind as a part of its width, or None for what is shown
/// as it was pictured.
pub fn corner(kind: &str) -> Option<f64> {
    match kind {
        "pokemon-card" | "one-piece-card-print" => Some(3.1 / 63.0),
        "magic-card-print" | "lorcana-card-print" => Some(2.7 / 63.0),
        "yugioh-card-print" => Some(1.5 / 59.0),
        _ => None,
    }
}

pub fn is_owned(kind: &str) -> bool {
    OWNED.contains(&kind)
}

/// `fillsPictureLater`: whether an applied Item of this kind that has no picture still gets one.
pub fn fills_later(kind: &str) -> bool {
    kind == "pokemon-card" || is_owned(kind)
}

/// `canSupplyCatalogOwnedPromotionImage`
pub fn can_supply(provider: &str) -> bool {
    let provider = small(provider);
    OWNED.iter().any(|kind| supplies(kind, &provider))
}

fn supplies(kind: &str, provider: &str) -> bool {
    match kind {
        "magic-card-print" => provider == "scryfall",
        "one-piece-card-print" | "one-piece-sealed-product" => provider == "scrydex",
        "yugioh-card-print" => provider == "ygoprodeck",
        "yugioh-sealed-product" => matches!(provider, "ygojson" | "scrydex"),
        "lorcana-card-print" | "lorcana-sealed-product" => {
            matches!(provider, "lorcanajson" | "scrydex" | "lorcast")
        }
        _ => false,
    }
}

fn is_lorcana(kind: &str) -> bool {
    matches!(kind, "lorcana-card-print" | "lorcana-sealed-product")
}

fn addresses(facts: &Value) -> impl Iterator<Item = &str> {
    let written = list(facts, "imageUrls").iter().filter_map(Value::as_str);
    written.map(js::trim)
}

/// `isKnownPictureUrl`: whether this is an address of the provider's own pictures.
pub fn is_known(provider: &str, address: &str) -> bool {
    is_on(&HOSTS, provider, address)
}

/// Whether a picture of the provider's is followed to this address.
pub fn is_followed(provider: &str, address: &str) -> bool {
    is_known(provider, address) || is_on(&REDIRECT_HOSTS, provider, address)
}

/// `isPictureUrlOn`
fn is_on(hosts: &[(&str, &[&str])], provider: &str, address: &str) -> bool {
    let hosts = hosts.iter().find(|(key, _)| *key == provider);
    let (Some((_, hosts)), Ok(address)) = (hosts, Url::parse(address)) else {
        return false;
    };
    let is_stamp = |query: &str| {
        let is_number = query.bytes().all(|byte| byte.is_ascii_digit());
        query.is_empty() || (STAMPED.contains(&provider) && is_number)
    };
    address.scheme() == "https"
        && address.host_str().is_some_and(|host| hosts.contains(&host))
        && address.username().is_empty()
        && address.password().unwrap_or_default().is_empty()
        && address.port().is_none()
        && address.fragment().unwrap_or_default().is_empty()
        && address.query().is_none_or(is_stamp)
}

/// `approvedPromotionImageUrls` or `extractApprovedLorcanaImageEvidence`
fn approved(kind: &str, provider: &str, facts: &Value) -> IndexSet<String> {
    let provider = small(provider);
    if !supplies(kind, &provider) {
        return IndexSet::new();
    }
    let known = addresses(facts).filter(|address| is_known(&provider, address));
    known.map(Into::into).collect()
}

/// `namesOnlyUnknownPictures`
pub fn names_only_unknown(provider: &str, facts: &Value) -> bool {
    let provider = small(provider);
    let named = addresses(facts).filter(|address| !address.is_empty());
    let mut named = named.peekable();
    named.peek().is_some() && !named.any(|address| is_known(&provider, address))
}

/// Where a card has its picture, but for its size at TCGdex.
fn base(facts: &Value) -> Option<&str> {
    let base = text(facts, "imageBaseUrl").filter(|base| !base.is_empty())?;
    (facts["kind"] == "pokemon-card").then_some(base)
}

/// `pokemonTcgDataPicture`: the address of a file there.
pub fn of_pokemon_tcg_data(file: &str) -> String {
    format!("https://{POKEMON_TCG_DATA}/{file}")
}

/// `isPokemonTcgDataPicture`
pub fn is_of_pokemon_tcg_data(base: &str) -> bool {
    base.starts_with(&of_pokemon_tcg_data(""))
}

/// The address of a print's own picture there.
pub fn of_print(file: &str) -> String {
    format!("https://{SCRYDEX}/pokemon/{file}/large")
}

/// `isPrintPicture`
pub fn is_of_print(base: &str) -> bool {
    base.strip_prefix("https://")
        .and_then(|rest| rest.strip_prefix(SCRYDEX))
        .is_some_and(|path| path.starts_with("/pokemon/"))
}

/// `tcgdexPictureFile`: TCGdex has a picture in several sizes, and the others have the file itself there.
pub fn file(base: &str, size: &str) -> String {
    match is_of_pokemon_tcg_data(base) || is_of_print(base) {
        true => base.into(),
        false => format!("{base}/{size}"),
    }
}

/// Where the pictures of this set are, if its cards do not say so.
pub fn folder_of_set(set: &str) -> Option<&'static str> {
    let own = UNNAMED.iter().find(|(of, _)| *of == set);
    own.map(|(_, folder)| *folder)
}

/// `mayShowUnnamedPicture`: whether what the provider sent has to be read to know if this address was
/// worked out.
pub fn may_be_worked_out(of: &super::source::Revision) -> bool {
    let base = base(of.facts()).unwrap_or_default();
    let mut folders = UNNAMED.iter().map(|(_, folder)| format!("/{folder}/"));
    is_of_pokemon_tcg_data(base)
        || is_of_print(base)
        || folders.any(|folder| base.contains(&folder))
}

/// `isUnnamedTcgdexPicture`: whether Catalog worked the address out because the record names no
/// picture, or not this print's. Then there may be none. What is not a card as TCGdex sends one says
/// nothing.
pub fn is_worked_out(of: &super::source::Revision) -> bool {
    let sent = &of.payload;
    let is_named =
        || super::is_truthy(&sent["image"]) && !is_of_print(base(of.facts()).unwrap_or_default());
    may_be_worked_out(of) && sent.get("localId").is_some() && !is_named()
}

/// `imageEvidence`: what a record says of its picture.
pub fn evidence(kind: &str, provider: &str, facts: &Value) -> Option<Value> {
    if let Some(base) = base(facts).filter(|base| is_known("tcgdex", base)) {
        return Some(json!({ "imageBaseUrl": base }));
    }
    let urls = approved(kind, provider, facts);
    (!urls.is_empty()).then(|| json!({ "imageUrls": Vec::from_iter(urls) }))
}

pub fn evidence_of(author: &Author) -> Option<Value> {
    let Author { revision, .. } = author;
    evidence(revision.kind(), &revision.provider, revision.facts())
}

/// How a picture is asked for, and in which words it fails.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Way {
    Bounded,
    Lorcana,
    /// As it is already in the format pictures are kept in.
    Tcgdex,
    /// In another format, from a host that may be gone for good. So what it does not send is no picture.
    PokemonTcgData,
    /// In another format too, and a file it lacks is answered with a picture of its own.
    Scrydex,
}

impl Way {
    /// Whether it is asked for as the pictures of TCGdex's cards are.
    pub fn is_of_tcgdex(self) -> bool {
        matches!(self, Self::Tcgdex | Self::PokemonTcgData | Self::Scrydex)
    }
}

/// A picture to make before a candidate's writes go on.
#[derive(Debug, Clone, PartialEq)]
pub enum Order {
    Fetch {
        item: String,
        way: Way,
        provider: String,
        address: String,
        corner: Option<f64>,
        at: String,
        /// The pictures its Item has, and then those that a begun plan gives it. One of the same
        /// source is not made again.
        held: Vec<Value>,
        is_owned: bool,
        /// `is_worked_out`
        is_worked_out: bool,
    },
    /// `remakeProductAssetVariants`: the kept source in its card's own shape.
    Recut {
        item: String,
        current: Value,
        corner: Option<f64>,
    },
}

/// A picture as the Catalog says it, or why there is none. Ok(None) if its address, or one that it
/// led to, is not the provider's own: `PictureHostRefusedError`.
pub type Made = Result<Option<Value>, Unmade>;

/// Why there is no picture.
#[derive(Debug, Clone, PartialEq)]
pub struct Unmade {
    pub words: String,
    pub cause: Option<Cause>,
    pub why: Why,
}

/// `pictureFailureWords`: the same for the operator who promoted the card. It names no address.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum Why {
    Absent,
    /// The status of an answer that had no picture.
    Answered(u16),
    NoPicture,
    TooLarge,
    Late,
    Redirected,
    Unreached,
    /// It was not the answer of its host.
    #[default]
    Unmade,
}

impl std::fmt::Display for Why {
    fn fmt(&self, out: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        out.write_str(match self {
            Self::Absent => "its host has no file at the address",
            Self::Answered(status) => {
                return write!(
                    out,
                    "its host answered with HTTP {status} instead of a picture"
                );
            }
            Self::NoPicture => "its host answered with something that is not a picture",
            Self::TooLarge => "its file is too large",
            Self::Late => "its host took too long",
            Self::Redirected => "its host redirects to an address Catalog does not follow",
            Self::Unreached => "its host could not be reached",
            Self::Unmade => "its file could not be read as a picture, or not be stored",
        })
    }
}

/// `pictureRequestFailure`: what only the pictures of TCGdex's cards are asked about.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Cause {
    /// It has no picture there.
    NotFound,
    /// It refused, or sent something else than a picture.
    Invalid,
    /// It could not answer just now.
    Passing,
}

impl Unmade {
    /// `isMissingPicture`: whether TCGdex answered without one, which asking again would not change.
    pub fn is_missing(&self) -> bool {
        matches!(self.cause, Some(Cause::NotFound | Cause::Invalid))
    }
}

impl From<&str> for Unmade {
    fn from(words: &str) -> Self {
        Self {
            words: words.into(),
            cause: None,
            why: Why::default(),
        }
    }
}

/// `prepareCandidateAssets` up to its request: the picture these records ask for.
pub fn choose(authors: &[&Author], item: &str, target: &Item) -> Result<Option<Order>, Refusal> {
    let mut pictured: Vec<(&Author, Value)> = Vec::new();
    for author in authors {
        pictured.extend(evidence_of(author).map(|told| (*author, told)));
    }
    let is_sealed = |author: &Author| author.kind() == "yugioh-sealed-product";
    if pictured
        .iter()
        .any(|(author, _)| is_sealed(author) && author.is_of("ygojson"))
    {
        pictured.retain(|(author, _)| !is_sealed(author) || !author.is_of("scrydex"));
    }
    let Some((author, first)) = pictured.first() else {
        return Ok(None);
    };
    if pictured.iter().any(|(_, other)| !alike(first, other)) {
        return Err(Refusal::blocked(
            "asset-provenance-ambiguous",
            "approved members carry different product image evidence",
        ));
    }
    order(author, item, target)
}

/// The picture one record asks for: `storePromotionProductAssetSet` up to its request. Whether the
/// address of a Pokémon card is known is not looked at yet.
pub fn order(author: &Author, item: &str, target: &Item) -> Result<Option<Order>, Refusal> {
    let (kind, facts) = (author.kind(), author.revision.facts());
    let provider = small(&author.revision.provider);
    let (way, provider, address) = if let Some(base) = base(facts) {
        let connector = &author.version.profile["connector"];
        let size = text(connector, "highQualityAssetVariant");
        let Some(size) = size.filter(|_| connector["kind"] == "tcgdex-json") else {
            let provider = text(&author.version.profile, "providerKey").unwrap_or_default();
            return Err(refusal(&format!(
                "Catalog provider '{provider}' does not use the TCGdex JSON connector."
            )));
        };
        let way = if is_of_pokemon_tcg_data(base) {
            Way::PokemonTcgData
        } else if is_of_print(base) {
            Way::Scrydex
        } else {
            Way::Tcgdex
        };
        (way, "tcgdex".into(), Some(file(base, size)))
    } else {
        let way = match is_lorcana(kind) {
            true => Way::Lorcana,
            false => Way::Bounded,
        };
        let first = approved(kind, &provider, facts).first().cloned();
        (way, provider, first)
    };
    let epoch = || "1970-01-01T00:00:00.000Z".into();
    Ok(address.map(|address| Order::Fetch {
        item: item.into(),
        way,
        provider,
        address,
        corner: corner(kind),
        at: author.revision.observed_at.clone().unwrap_or_else(epoch),
        held: list(&target.told, "productAssetSets").to_vec(),
        is_owned: is_owned(kind),
        is_worked_out: is_worked_out(&author.revision),
    }))
}

/// The only record of why there is no picture, as a card may be promoted without. Only identifiers
/// and codes are in it.
pub fn log(item: &str, provider: Option<&str>, code: Option<&str>, status: Option<u16>) {
    let line = json!({
        "operation": "catalog.promotion-picture.failed",
        "catalogItemId": item,
        "providerKey": provider,
        "code": code,
        "httpStatus": status,
    });
    notes::warn(line);
}

fn refusal(words: &str) -> Refusal {
    Refusal::coded(DIAGNOSTIC.into(), words)
}

/// The same part where a card goes without.
pub fn without() -> Value {
    json!({ "diagnosticCode": DIAGNOSTIC })
}

/// The part of a plan its picture is, once it was asked for.
pub fn planned(order: &Order, made: &Made) -> Result<Option<Value>, Refusal> {
    let Order::Fetch {
        held,
        is_owned,
        is_worked_out,
        ..
    } = order
    else {
        return Ok(None);
    };
    let made = match made {
        Ok(None) => return Ok(None),
        Ok(Some(set)) => Ok(set),
        Err(unmade) => Err(unmade),
    };
    match made {
        Ok(set) if !is_owned => Ok(Some(json!({ "productAssetSets": [set] }))),
        Ok(set) if holds(held, text(set, "sourceHash").unwrap_or_default()).is_some() => Ok(None),
        Ok(set) => Ok(Some(json!({
            "productAssetSets": [set],
            "imageUrls": shown(set),
        }))),
        Err(unmade) if *is_owned || unmade.cause == Some(Cause::NotFound) => Ok(Some(without())),
        Err(unmade) if *is_worked_out && unmade.is_missing() => Ok(Some(without())),
        Err(unmade) => Err(refusal(&unmade.words)),
    }
}

/// The picture of these that was made of a source.
pub fn holds<'a>(held: &'a [Value], source: &str) -> Option<&'a Value> {
    held.iter().find(|set| set["sourceHash"] == source)
}

/// `productAssetSetCompatibilityImageUrls`: the one address older readers show.
pub fn shown(set: &Value) -> Vec<&str> {
    let sizes = || list(set, "variants").iter();
    let is_detail = |size: &&Value| size["role"] == "catalog-detail";
    let exact = sizes().find(|size| is_detail(size) && size["density"].as_f64() == Some(1.0));
    let one = exact.or_else(|| sizes().find(is_detail));
    let url = one.and_then(|size| text(size, "publicUrl"));
    url.filter(|url| !url.is_empty()).into_iter().collect()
}

/// `onlyPicture`
pub fn only(item: &Item) -> Option<&Value> {
    match list(&item.told, "productAssetSets") {
        [picture] if item.is_open() => Some(picture),
        _ => None,
    }
}

/// `namesPrintPicture`
pub fn names_print(facts: &Value) -> bool {
    base(facts).is_some_and(is_of_print)
}

/// `hasOtherPrintPicture`: whether the record names a picture of this very print, and the Item's was
/// made from another file.
pub fn is_of_another_print(facts: &Value, picture: &Value) -> bool {
    let policy = &picture["sourcePolicy"];
    let is_of_tcgdex =
        text(policy, "sourceProviderKey").is_some_and(|key| super::profile::same(key, "tcgdex"));
    base(facts).is_some_and(|base| {
        is_of_print(base) && is_of_tcgdex && policy["sourceUrlHash"] != keys::sha256(base)
    })
}

/// `uncutCardPicture`: the only picture of an Item, if it was made before cards were cut to
/// their shape.
pub fn uncut(item: &Item) -> Option<&Value> {
    let picture = only(item)?;
    let source: String = text(picture, "sourceHash")?.chars().take(12).collect();
    let before = format!("-{source}-{TRIMMED}-");
    let sizes = list(picture, "variants");
    let is_before =
        |size: &Value| text(size, "storageKey").is_some_and(|key| key.contains(&before));
    (!sizes.is_empty() && sizes.iter().all(is_before)).then_some(picture)
}

/// `replacePicture`: the commands that put one picture in another's place.
pub fn replaced(item: &Item, from: &Value, to: &Value) -> Vec<Value> {
    let mut commands = Vec::new();
    if alike(&item.told["imageUrls"], &json!(shown(from))) {
        commands.push(images(to));
    }
    commands.push(sets(&json!([to])));
    commands
}

pub fn images(set: &Value) -> Value {
    json!({ "type": "SetCatalogItemImageUrls", "imageUrls": shown(set) })
}

pub fn sets(sets: &Value) -> Value {
    json!({ "type": "SetCatalogItemProductAssetSets", "productAssetSets": sets })
}

/// Where an Item's pictures are kept.
pub fn folder(item: &str) -> String {
    format!("catalog/items/{item}/product-image")
}

/// One size as it was made.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Size {
    pub width: u32,
    pub height: u32,
    pub bytes: usize,
}

/// What a source was made into: its own size, the hash of the picture its sizes were
/// taken from, and those.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Prepared {
    pub source: Size,
    pub shown: String,
    pub sizes: [Size; 6],
}

/// Where a picture is kept: the source first, then each of its `SIZES`.
pub fn names(folder: &str, source: &str, shown: &str, corner: Option<f64>) -> Vec<String> {
    let begin = |hash: &str| hash.chars().take(12).collect::<String>();
    let (source, shown) = (begin(source), begin(shown));
    let version = if corner.is_some() { CUT } else { TRIMMED };
    let mut names = vec![format!("{folder}/source-{source}.webp")];
    names.extend(SIZES.map(|(role, density, width, _)| {
        format!("{folder}/{role}-{width}w-{density}x-{source}-{version}-{shown}.webp")
    }));
    names
}

/// `joinPublicUrl`
pub fn address(base: &str, name: &str) -> String {
    let base = base.trim_end_matches('/');
    let mut url = format!("{base}/");
    for byte in name.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' => url.push(byte.into()),
            // What `encodeURIComponent` leaves as it is, and what parts a name.
            b'/' | b'-' | b'_' | b'.' | b'!' | b'~' | b'*' | b'\'' | b'(' | b')' => {
                url.push(byte.into());
            }
            _ => url.push_str(&format!("%{byte:02X}")),
        }
    }
    url
}

fn variant(
    role: &str,
    density: Option<u32>,
    size: &Size,
    name: &str,
    base: &str,
    at: &str,
) -> Value {
    json!({
        "role": role,
        "width": size.width,
        "height": size.height,
        "density": density,
        "mediaType": WEBP,
        "storageKey": name,
        "publicUrl": address(base, name),
        "byteSize": size.bytes,
        "generatedAt": at,
    })
}

/// The sizes of a picture as the Catalog says them, each kept under one of these names.
pub fn sizes(prepared: &Prepared, names: &[String], base: &str, at: &str) -> Vec<Value> {
    let all = SIZES.iter().zip(&prepared.sizes).zip(names);
    all.map(|(((role, density, ..), size), name)| {
        variant(role, Some(*density), size, name, base, at)
    })
    .collect()
}

/// `normalizeProductAssetSet`: a new picture as the Catalog says it.
pub fn set(
    prepared: &Prepared,
    names: &[String],
    source: &str,
    (provider, address, at): (&str, &str, &str),
    base: &str,
) -> Value {
    let host = Url::parse(address).ok().and_then(|url| {
        let host = url.host_str()?.to_lowercase();
        Some(
            url.port()
                .map_or(host.clone(), |port| format!("{host}:{port}")),
        )
    });
    let (first, rest) = names.split_first().expect("a picture has a source");
    json!({
        "kind": "product-image",
        "sourceHash": source,
        "sourcePolicy": {
            "sourceProviderKey": provider,
            "sourceUrlHost": host,
            "sourceUrlHash": keys::sha256(address),
            "sourceContentType": WEBP,
            "approval": "catalog-owned-rehost-approved",
            "rehostingBehavior": "store-source-and-webp-display-variants",
            "retention": {
                "policyKey": "catalog-product-image-retention-v1",
                "retentionKind": "retain-while-referenced",
                "previewRetentionDays": 90,
                "takedownPath": "catalog-asset-takedown",
                "removalSlaDays": 30,
            },
        },
        "source": variant("source", None, &prepared.source, first, base, at),
        "variants": sizes(prepared, rest, base, at),
    })
}

#[cfg(test)]
mod tests;
