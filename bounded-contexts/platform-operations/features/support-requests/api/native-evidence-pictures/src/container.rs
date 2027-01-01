//! What the bytes of a picture say of themselves before they are decoded: whether they are what their
//! sender says, and whether another picture is in the file. libvips would decode the first and say nothing
//! of the rest. Only a rendering aid of a photo, its gain map or a smaller preview, may be left behind.
use crate::{Kind, Refusal};

const PNG: &[u8] = b"\x89PNG\r\n\x1a\n";
const WEBP_ANIMATION: u8 = 0x02;

const START_OF_SCAN: u8 = 0xda;
const APP1: u8 = 0xe1;
const APP2: u8 = 0xe2;

const NUMBER_OF_IMAGES: u16 = 0xb001;
const ENTRY: u16 = 0xb002;
const ENTRY_BYTES: usize = 16;
/// What an indexed image is: its type with the data format bits above, which are zero for a JPEG.
const TYPE: u32 = 0x07ff_ffff;
const UNDEFINED_IMAGE: u32 = 0;
/// The large thumbnails, from VGA to 16K.
const PREVIEWS: std::ops::RangeInclusive<u32> = 0x01_0001..=0x01_0005;
const PRIMARY: u32 = 0x03_0000;
const GAIN_MAP: u32 = 0x05_0000;
/// The photo, a gain map and at most two previews.
const MOST_INDEXED: usize = 4;
/// How far the shape of a companion may be from the photo's.
const TOLERANCE: f64 = 0.02;

const XMP: &[u8] = b"http://ns.adobe.com/xap/1.0/\0";
const GAIN_MAP_XMP: [(&[u8], &[u8]); 2] = [
    (b"http://ns.adobe.com/hdr-gain-map/1.0/", b":GainMapMax"),
    (
        b"http://ns.apple.com/HDRGainMap/1.0/",
        b":HDRGainMapVersion",
    ),
];
const ISO_GAIN_MAP: &[u8] = b"urn:iso:std:iso:ts:21496:-1\0";
const ISO_VERSION_BYTES: usize = 4;

const TIFF_HEADER: usize = 8;
const TIFF_LONG: u16 = 4;
const TIFF_UNDEFINED: u16 = 7;

/// `SIGNATURES`
pub fn is(kind: Kind, body: &[u8]) -> bool {
    match kind {
        Kind::Jpeg => body.starts_with(b"\xff\xd8\xff"),
        Kind::Png => body.starts_with(PNG),
        Kind::Webp => body.starts_with(b"RIFF") && body.get(8..12) == Some(b"WEBP"),
    }
}
/// `CONTAINER_REJECTION`, of a body with the signature of its kind.
pub fn check(kind: Kind, body: &[u8]) -> Result<(), Refusal> {
    let is_animated = match kind {
        Kind::Jpeg => return jpeg(body),
        Kind::Png => is_animated_png(body),
        Kind::Webp => {
            body.get(12..16) == Some(b"VP8X")
                && body
                    .get(20)
                    .is_some_and(|flags| flags & WEBP_ANIMATION != 0)
        }
    };
    match is_animated {
        true => Err(Refusal::Animated),
        false => Ok(()),
    }
}

fn is_animated_png(body: &[u8]) -> bool {
    let mut at = PNG.len();
    while let Some(head) = body.get(at..at.saturating_add(8)) {
        match &head[4..] {
            b"acTL" => return true,
            // An animation is said before the first of these.
            b"IDAT" => return false,
            _ => {}
        }
        let length = u32::from_be_bytes([head[0], head[1], head[2], head[3]]);
        at = at.saturating_add(12 + length as usize);
    }
    false
}

/// `jpegIndexRejection`: a header that cannot be read may hide an index, so it is not decoded.
fn jpeg(body: &[u8]) -> Result<(), Refusal> {
    let mut index = None;
    let mut indexes = 0;
    let header = walked(body, |marker, start, data| {
        if is_index(marker, data) {
            indexes += 1;
            index = Some((start + 4, &data[4..]));
        }
    });
    let header = header.ok_or(Refusal::Undecodable)?;
    let (at, index) = match index {
        None => return Ok(()),
        Some(_) if indexes > 1 => return Err(Refusal::Undecodable),
        Some(index) => index,
    };
    let images = indexed(index).ok_or(Refusal::Undecodable)?;
    let Some((photo, others @ [_, ..])) = images.split_first() else {
        return Ok(());
    };
    let is_photo = matches!(photo.kind, PRIMARY | UNDEFINED_IMAGE);
    let is_accompanied = header.frame.is_some_and(|frame| {
        others.iter().all(|image| {
            let start = at.saturating_add(image.offset);
            let data = body.get(start..start.saturating_add(image.size));
            start > header.scan && data.is_some_and(|data| is_companion(image.kind, data, frame))
        })
    });
    match is_photo && images.len() <= MOST_INDEXED && is_accompanied {
        true => Ok(()),
        false => Err(Refusal::Animated),
    }
}

#[derive(Clone, Copy)]
struct Frame {
    width: f64,
    height: f64,
}

struct Header {
    /// None where the header says none, or more than one.
    frame: Option<Frame>,
    scan: usize,
}

/// `isMpfSegment`
fn is_index(marker: u8, data: &[u8]) -> bool {
    marker == APP2 && data.starts_with(b"MPF\0")
}
/// `readJpegHeader`: gives `visit` each segment before the first scan, with where its data starts. None
/// where a segment does not fit.
fn walked<'a>(body: &'a [u8], mut visit: impl FnMut(u8, usize, &'a [u8])) -> Option<Header> {
    let mut frames = 0;
    let mut frame = None;
    let mut at = 2;
    loop {
        while matches!(body.get(at..at + 2), Some([0xff, 0xff])) {
            at += 1;
        }
        let [0xff, marker, high, low] = *body.get(at..at + 4)? else {
            return None;
        };
        if marker == START_OF_SCAN {
            let frame = frame.filter(|_| frames == 1);
            return Some(Header { frame, scan: at });
        }
        let end = at + 2 + usize::from(u16::from_be_bytes([high, low]));
        let data = body.get(at + 4..end)?;
        if is_start_of_frame(marker) {
            frames += 1;
            if let [_, h1, h2, w1, w2, ..] = *data {
                frame = Some(Frame {
                    width: u16::from_be_bytes([w1, w2]).into(),
                    height: u16::from_be_bytes([h1, h2]).into(),
                });
            }
        }
        visit(marker, at + 4, data);
        at = end;
    }
}

/// SOF0 to SOF15, but not the three other markers that lie among them.
fn is_start_of_frame(marker: u8) -> bool {
    matches!(marker, 0xc0..=0xcf) && !matches!(marker, 0xc4 | 0xc8 | 0xcc)
}
/// `isCompanionImage`
fn is_companion(kind: u32, image: &[u8], photo: Frame) -> bool {
    if !is(Kind::Jpeg, image) {
        return false;
    }
    let (mut has_index, mut is_noted) = (false, false);
    let header = walked(image, |marker, _, data| {
        has_index |= is_index(marker, data);
        is_noted |= notes_gain_map(marker, data);
    });
    let Some(Frame { width, height }) = header.and_then(|header| header.frame) else {
        return false;
    };
    let (across, down) = (width * photo.height, height * photo.width);
    if has_index || (across - down).abs() > TOLERANCE * across.max(down) {
        return false;
    }
    let (pixels, most) = (width * height, photo.width * photo.height);
    if PREVIEWS.contains(&kind) {
        return pixels < most;
    }
    (kind == GAIN_MAP || (kind == UNDEFINED_IMAGE && is_noted)) && pixels <= most
}

/// `isGainMapNote`
fn notes_gain_map(marker: u8, data: &[u8]) -> bool {
    let has = |part: &[u8]| data.windows(part.len()).any(|window| window == part);
    match marker {
        // The photo carries this too, but with nothing more than a version.
        APP2 => {
            data.starts_with(ISO_GAIN_MAP) && data.len() > ISO_GAIN_MAP.len() + ISO_VERSION_BYTES
        }
        APP1 => {
            data.len() > XMP.len()
                && data.starts_with(XMP)
                && GAIN_MAP_XMP
                    .iter()
                    .any(|(space, name)| has(space) && has(name))
        }
        _ => false,
    }
}

#[derive(Debug, PartialEq)]
struct Indexed {
    kind: u32,
    size: usize,
    offset: usize,
}

/// `mpfIndexedImages`: a TIFF header whose offsets count from its start, with one index that fits it.
fn indexed(header: &[u8]) -> Option<Vec<Indexed>> {
    let is_little = match header.get(..2)? {
        b"II" => true,
        b"MM" => false,
        _ => return None,
    };
    let short = |at: usize| {
        let bytes = header.get(at..at.checked_add(2)?)?.try_into().ok()?;
        Some(match is_little {
            true => u16::from_le_bytes(bytes),
            false => u16::from_be_bytes(bytes),
        })
    };
    let long = |at: usize| {
        let bytes = header.get(at..at.checked_add(4)?)?.try_into().ok()?;
        Some(match is_little {
            true => u32::from_le_bytes(bytes),
            false => u32::from_be_bytes(bytes),
        })
    };
    let start = long(4)? as usize;
    if short(2)? != 42 || start < TIFF_HEADER {
        return None;
    }
    let entries = usize::from(short(start)?);
    // The word after the entries is part of the index.
    let end = start + 2 + 12 * entries + 4;
    if end > header.len() {
        return None;
    }
    let mut tags: Vec<(u16, u16, u32, u32)> = Vec::new();
    for entry in (0..entries).map(|at| start + 2 + 12 * at) {
        let tag = short(entry)?;
        if tags.iter().any(|(known, ..)| *known == tag) {
            return None;
        }
        tags.push((tag, short(entry + 2)?, long(entry + 4)?, long(entry + 8)?));
    }
    let of = |tag: u16| tags.iter().find(|(known, ..)| *known == tag);
    let (_, TIFF_LONG, 1, images @ 1..) = *of(NUMBER_OF_IMAGES)? else {
        return None;
    };
    let (_, TIFF_UNDEFINED, count, from) = *of(ENTRY)? else {
        return None;
    };
    let (images, count, from) = (images as usize, count as usize, from as usize);
    let to = from.checked_add(count)?;
    let is_clear = from >= TIFF_HEADER && (to <= start || from >= end);
    if Some(count) != images.checked_mul(ENTRY_BYTES) || !is_clear || to > header.len() {
        return None;
    }
    let image = |at: usize| {
        let record = from + ENTRY_BYTES * at;
        Some(Indexed {
            kind: long(record)? & TYPE,
            size: long(record + 4)? as usize,
            offset: long(record + 8)? as usize,
        })
    };
    (0..images).map(image).collect()
}
