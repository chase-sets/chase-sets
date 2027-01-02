//! `prepareProductAssetSource` with `sharpImageProcessor`, both of
//! `seeding/product-asset-normalization.ts`.
use crate::{
    evidence, limits, listing,
    vips::{Api, Asked, Input, Output, Pixels, TOO_LARGE},
};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::io::{self, BufRead, BufReader, Read, Write};

/// `PRODUCT_ASSET_VARIANT_SPECS`: each width and quality.
const SIZES: [(i32, i32); 6] = [
    (96, 78),
    (192, 78),
    (224, 80),
    (448, 80),
    (480, 84),
    (960, 84),
];
/// `CARD_PROPORTIONS`
const CARD: std::ops::RangeInclusive<f64> = 0.66..=0.77;
/// How Catalog keeps a source.
const SOURCE: Output = Output::Webp {
    quality: 100,
    effort: 4,
    lossless: false,
};
/// `VARIANT_ENCODER_EFFORT`
const EFFORT: i32 = 2;

/// The most bytes of a picture of the Catalog, of a photo of a listing, and of the line before them.
const LARGEST: u64 = 32 << 20;
const LARGEST_PHOTO: u64 = 100 << 20;
const LINE: u64 = 1 << 20;
/// The most pixels of a picture of the Catalog, in millions. One of so many is made within the memory
/// there is for it, in every format a provider sends.
const MEGAPIXELS: i64 = 8;

/// What the first line asks for.
enum Request {
    Catalog(Wanted),
    /// A photo of a seller's listing, of no more pixels than these.
    Listing(i64),
    /// The copy that is kept of such a photo, of no more pixels than these.
    Jpeg(i64),
    Evidence(evidence::Wanted),
}

impl Request {
    fn read(line: &[u8]) -> Option<Self> {
        let told: Value = serde_json::from_slice(line).ok()?;
        if !told["evidence"].is_null() {
            return evidence::Wanted::read(&told).map(Self::Evidence);
        }
        let most = |most: &Value| most.as_i64().filter(|most| *most > 0);
        match (&told["listing"], &told["jpeg"]) {
            (Value::Null, Value::Null) => Wanted::read(&told).map(Self::Catalog),
            (pixels, Value::Null) => most(pixels).map(Self::Listing),
            (Value::Null, pixels) => most(pixels).map(Self::Jpeg),
            _ => None,
        }
    }

    fn largest(&self) -> u64 {
        match self {
            Self::Catalog(_) | Self::Evidence(_) => LARGEST,
            Self::Listing(_) | Self::Jpeg(_) => LARGEST_PHOTO,
        }
    }
}

struct Wanted {
    encoded: bool,
    corner: Option<f64>,
    held: Vec<String>,
}

impl Wanted {
    fn read(told: &Value) -> Option<Self> {
        let held = told["held"].as_array()?.iter();
        Some(Self {
            encoded: told["encoded"].as_bool()?,
            corner: match &told["corner"] {
                Value::Null => None,
                corner => Some(corner.as_f64()?),
            },
            held: held
                .map(|hash| Some(hash.as_str()?.to_owned()))
                .collect::<Option<_>>()?,
        })
    }
}

/// What there is to say, and the bytes after it.
#[derive(Debug, PartialEq)]
pub struct Told(pub Value, pub Vec<Vec<u8>>);

pub fn serve(library: &str, input: impl Read, mut output: impl Write) -> io::Result<()> {
    let refused = || io::Error::from(io::ErrorKind::InvalidInput);
    let mut input = BufReader::new(input);
    let mut line = Vec::new();
    (&mut input).take(LINE).read_until(b'\n', &mut line)?;
    let request = Request::read(&line).ok_or_else(refused)?;
    if matches!(request, Request::Catalog(_)) && !limits::for_catalog() {
        return Err(io::Error::other("no limit"));
    }
    let mut body = Vec::new();
    let largest = request.largest();
    input.take(largest + 1).read_to_end(&mut body)?;
    if body.len() as u64 > largest {
        return Err(refused());
    }
    let api = Api::open(library).map_err(io::Error::other)?;
    let refused = |words| Told(json!({ "error": words }), Vec::new());
    let Told(line, bodies) = match request {
        Request::Catalog(wanted) => {
            let api = api.of_at_most(MEGAPIXELS * 1_000_000);
            made(&api, &wanted, &body).unwrap_or_else(|words| refused(plain(words)))
        }
        Request::Listing(most_pixels) => {
            let api = api.of_at_most(most_pixels);
            let photo = listing::made(&api, &body).map_err(io::Error::other)?;
            photo.unwrap_or_else(refused)
        }
        Request::Jpeg(most_pixels) => {
            let api = api.of_at_most(most_pixels);
            listing::jpeg(&api, &body).unwrap_or_else(refused)
        }
        Request::Evidence(wanted) => {
            if !limits::for_lossless() {
                return Err(io::Error::last_os_error());
            }
            evidence::made(api, &wanted, &body).map_err(io::Error::other)?
        }
    };
    serde_json::to_writer(&mut output, &line)?;
    output.write_all(b"\n")?;
    for body in &bodies {
        output.write_all(body)?;
    }
    output.flush()
}

/// Why a picture is not made, with the limit where it has too many pixels.
fn plain(words: String) -> String {
    match words.as_str() {
        TOO_LARGE => format!(
            "The picture has more than {MEGAPIXELS} million pixels, the most Catalog makes."
        ),
        _ => words,
    }
}

fn made(api: &Api, wanted: &Wanted, body: &[u8]) -> Result<Told, String> {
    if body.is_empty() {
        return Err("Input Bit Array is empty".into());
    }
    // A kept source has the hash of the file as it came or of its copy here.
    let known = |hash: &str| {
        let is_held = wanted.held.iter().any(|held| held == hash);
        is_held.then(|| Told(json!({ "held": hash }), Vec::new()))
    };
    let received = hex(body);
    if let Some(known) = known(&received) {
        return Ok(known);
    }
    let encoded = match wanted.encoded {
        true => None,
        false => Some(
            api.run(Input::Encoded(body), &Asked::default(), SOURCE)?
                .bytes,
        ),
    };
    let source = encoded.as_deref().unwrap_or(body);
    let hash = encoded.as_deref().map_or(received, hex);
    if let Some(known) = known(&hash) {
        return Ok(known);
    }
    let display = display(api, source, wanted.corner)?;
    let (width, height) = api.size(source)?;
    let mut sizes = Vec::new();
    let mut bodies = Vec::from_iter(encoded.clone());
    for (width, quality) in SIZES {
        let output = Output::Webp {
            quality,
            effort: EFFORT,
            lossless: false,
        };
        let asked = Asked {
            width: Some(width),
            ..Asked::default()
        };
        let size = api.run(Input::Raw(&display), &asked, output)?;
        sizes.push(json!([size.width, size.height, size.bytes.len()]));
        bodies.push(size.bytes);
    }
    let line = json!({
        "source": [width, height, encoded.map(|encoded| encoded.len())],
        "hash": hash,
        "shown": hash_of(&display),
        "sizes": sizes,
    });
    Ok(Told(line, bodies))
}

/// `normalizeDisplaySource`
fn display(api: &Api, source: &[u8], corner: Option<f64>) -> Result<Pixels, String> {
    if let Some(corner) = corner
        && let Some(card) = card(api, source, corner)?
    {
        return Ok(card);
    }
    let asked = Asked {
        trim: Some(None),
        ensure_alpha: true,
        ..Asked::default()
    };
    api.run(Input::Encoded(source), &asked, Output::Raw)
}

/// `cardPicture`: with its transparent ground cut away or, where that is not the shape of a
/// card, the ground its first pixel has.
fn card(api: &Api, source: &[u8], corner: f64) -> Result<Option<Pixels>, String> {
    let asked = Asked {
        ensure_alpha: true,
        ..Asked::default()
    };
    let decoded = api.run(Input::Encoded(source), &asked, Output::Raw)?;
    for ground in [Some([0.0; 4]), None] {
        let mut card = if ground.is_some() && fills_its_frame(&decoded) {
            decoded.clone()
        } else {
            let asked = Asked {
                trim: Some(ground),
                ..Asked::default()
            };
            api.run(Input::Raw(&decoded), &asked, Output::Raw)?
        };
        let (short, long) = (card.width.min(card.height), card.width.max(card.height));
        if CARD.contains(&(f64::from(short) / f64::from(long))) {
            let radius = corner * f64::from(short);
            cut_corners(&mut card, radius);
            return Ok(Some(card));
        }
    }
    Ok(None)
}

/// `fillsItsFrame`: whether the middle of each edge is opaque, so that nothing transparent would be cut
/// away. The search for that goes by the median of 3 by 3 pixels, so a block of them has to be.
fn fills_its_frame(picture: &Pixels) -> bool {
    let [width, height, bands] =
        [picture.width, picture.height, picture.bands].map(|of| usize::try_from(of).unwrap_or(0));
    if width < 3 || height < 3 {
        return false;
    }
    let middle = ((width - 3) / 2, (height - 3) / 2);
    let blocks = [
        (middle.0, 0),
        (middle.0, height - 3),
        (0, middle.1),
        (width - 3, middle.1),
    ];
    blocks.into_iter().all(|(left, top)| {
        (0..9).all(|at| {
            let pixel = (top + at / 3) * width + left + at % 3;
            picture.bytes.get((pixel + 1) * bands - 1) == Some(&255)
        })
    })
}

/// `cutCorners`: only ever lowers what a pixel lets through.
fn cut_corners(card: &mut Pixels, radius: f64) {
    let (width, height, bands) = (card.width, card.height, card.bands);
    let steps = || (0..).take_while(|at| f64::from(*at) < radius);
    for y in steps() {
        for x in steps() {
            let (right, below) = (f64::from(x) + 0.5, f64::from(y) + 0.5);
            let distance = hypot(radius - f64::from(x) - 0.5, radius - f64::from(y) - 0.5);
            let part = (radius - distance + 0.5).clamp(0.0, 1.0);
            // As Math.round, which takes a half up.
            #[expect(
                clippy::cast_possible_truncation,
                clippy::cast_sign_loss,
                reason = "0 to 255"
            )]
            let alpha = (255.0 * part + 0.5).floor() as u8;
            if right > radius || below > radius || alpha == 255 {
                continue;
            }
            for column in [x, width - 1 - x] {
                for row in [y, height - 1 - y] {
                    let at = (i64::from(row) * i64::from(width) + i64::from(column) + 1)
                        * i64::from(bands)
                        - 1;
                    let pixel = usize::try_from(at).ok();
                    if let Some(pixel) = pixel.and_then(|at| card.bytes.get_mut(at)) {
                        *pixel = (*pixel).min(alpha);
                    }
                }
            }
        }
    }
}

/// V8's `Math.hypot` of two numbers, whose last bit another way of adding may miss.
fn hypot(a: f64, b: f64) -> f64 {
    let (a, b) = (a.abs(), b.abs());
    let most = a.max(b);
    if most == 0.0 {
        return 0.0;
    }
    let (mut sum, mut lost) = (0.0_f64, 0.0_f64);
    for side in [a, b] {
        let part = side / most;
        let term = part * part - lost;
        let next = sum + term;
        lost = (next - sum) - term;
        sum = next;
    }
    sum.sqrt() * most
}

pub fn hex(bytes: &[u8]) -> String {
    told(Sha256::new().chain_update(bytes))
}

/// `hashPicture`
fn hash_of(picture: &Pixels) -> String {
    let Pixels {
        bytes,
        width,
        height,
        bands,
    } = picture;
    let begins = format!("{width}x{height}x{bands} ");
    told(Sha256::new().chain_update(begins).chain_update(bytes))
}

fn told(hash: Sha256) -> String {
    let digest = hash.finalize();
    digest.iter().map(|byte| format!("{byte:02x}")).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_request_says_what_is_wanted_of_its_picture() {
        let read = |line: &str| match Request::read(line.as_bytes()) {
            Some(Request::Catalog(wanted)) => Some(wanted),
            _ => None,
        };
        let wanted = read(r#"{"encoded":false,"corner":0.05,"held":["ab"]}"#).unwrap();
        assert_eq!((wanted.encoded, wanted.corner), (false, Some(0.05)));
        assert_eq!(wanted.held, ["ab"]);
        assert_eq!(
            read(r#"{"encoded":true,"corner":null,"held":[]}"#)
                .unwrap()
                .corner,
            None
        );
        for line in [
            "",
            "{}",
            r#"{"encoded":true,"corner":"1","held":[]}"#,
            r#"{"encoded":true,"corner":1,"held":[1]}"#,
        ] {
            assert!(read(line).is_none(), "{line}");
        }
        let listing = |line: &str| match Request::read(line.as_bytes()) {
            Some(Request::Listing(most)) => Some(most),
            _ => None,
        };
        assert_eq!(listing(r#"{"listing":25000000}"#), Some(25_000_000));
        for line in [
            r#"{"listing":0}"#,
            r#"{"listing":"1"}"#,
            r#"{"listing":true}"#,
        ] {
            assert_eq!(listing(line), None, "{line}");
        }
        let jpeg = |line: &str| match Request::read(line.as_bytes()) {
            Some(Request::Jpeg(most)) => Some(most),
            _ => None,
        };
        assert_eq!(jpeg(r#"{"jpeg":24000000}"#), Some(24_000_000));
        assert_eq!(jpeg(r#"{"jpeg":-1}"#), None);
        assert!(Request::read(br#"{"jpeg":1,"listing":1}"#).is_none());
    }

    #[test]
    fn a_picture_with_too_many_pixels_is_told_how_many_it_may_have() {
        let told = plain(TOO_LARGE.into());
        assert_eq!(
            told,
            "The picture has more than 8 million pixels, the most Catalog makes."
        );
        assert_eq!(
            plain("Input buffer is empty".into()),
            "Input buffer is empty"
        );
    }

    #[test]
    fn a_picture_fills_its_frame_where_the_middle_of_each_edge_is_opaque() {
        for (width, height) in [(3, 3), (4, 7), (25, 8), (26, 26)] {
            let bytes = vec![0; usize::try_from(width * height * 4).unwrap()];
            let mut picture = Pixels {
                bytes,
                width,
                height,
                bands: 4,
            };
            let (middle, side) = ((width - 3) / 2, (height - 3) / 2);
            let edges = [
                (middle, 0),
                (middle, height - 3),
                (0, side),
                (width - 3, side),
            ];
            let alphas = edges.iter().flat_map(|(left, top)| {
                (0..9).map(move |at| ((top + at / 3) * width + left + at % 3) * 4 + 3)
            });
            let alphas: Vec<_> = alphas.map(|at| usize::try_from(at).unwrap()).collect();
            for at in &alphas {
                picture.bytes[*at] = 255;
            }
            assert!(fills_its_frame(&picture));
            for at in alphas {
                picture.bytes[at] = 254;
                assert!(!fills_its_frame(&picture), "{width} {height} {at}");
                picture.bytes[at] = 255;
            }
        }
        let small = Pixels {
            bytes: vec![255; 72],
            width: 2,
            height: 9,
            bands: 4,
        };
        assert!(!fills_its_frame(&small));
    }

    #[test]
    fn corners_are_cut_by_the_incumbents_arithmetic() {
        // Every alpha that these radii give, hashed as the TypeScript's own code gives them.
        let mut all = Sha256::new();
        for step in 1..=400 {
            let radius = f64::from(step) * 0.049_123_456_7;
            #[expect(clippy::cast_possible_truncation, reason = "at most 20")]
            let side = 2 * (radius.ceil() as i32 + 1);
            let bytes = vec![255; usize::try_from(side * side * 4).unwrap()];
            let mut card = Pixels {
                bytes,
                width: side,
                height: side,
                bands: 4,
            };
            cut_corners(&mut card, radius);
            all.update(&card.bytes);
        }
        let all: String = all
            .finalize()
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect();
        assert_eq!(
            all,
            "b5bd125c5154d314fa5442bd11e71f95c774b94b3738617ee5954e068ed60be3"
        );
    }

    #[test]
    fn a_picture_is_hashed_with_its_size() {
        let of = |width, height| {
            hash_of(&Pixels {
                bytes: vec![0, 1, 2, 3, 4, 5, 6, 7],
                width,
                height,
                bands: 4,
            })
        };
        assert_eq!(of(2, 1), hex(b"2x1x4 \0\x01\x02\x03\x04\x05\x06\x07"));
        assert_ne!(of(2, 1), of(1, 2));
    }

    #[test]
    fn a_corner_that_is_cut_already_stays_as_it_is() {
        let mut card = Pixels {
            bytes: vec![0; 40 * 40 * 4],
            width: 40,
            height: 40,
            bands: 4,
        };
        cut_corners(&mut card, 6.0);
        assert!(card.bytes.iter().all(|byte| *byte == 0));
        assert_eq!(hypot(0.0, 0.0), 0.0);
        assert_eq!(hypot(-3.0, 4.0), 5.0);
    }
}
