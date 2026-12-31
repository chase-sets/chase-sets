//! Labels that are images, as a PDF shows them.

use flate2::{Compression, write::ZlibEncoder};
use png::{BitDepth, ColorType, Decoder, Limits, Transformations};
use std::{
    borrow::Cow,
    io::{Cursor, Write},
};

pub struct Image<'a> {
    pub width: u32,
    pub height: u32,
    pub color: &'static str,
    pub filter: &'static str,
    pub content: Cow<'a, [u8]>,
    /// How much of each point is seen, where not all of it is.
    pub alpha: Option<Vec<u8>>,
}

/// The most points a PNG has. A page of letter paper has 34 million at 600 to the inch.
const MOST_POINTS: usize = 40_000_000;
/// What the decoder of a PNG and the two that pack it again take, whatever its size.
const DECODING: usize = 2 * 1024 * 1024;
/// How many bytes a point has at most, as it is stored and as it is read.
const POINT: usize = 8;

/// How wide and high a PNG says it is and whether it is stored in passes, behind its signature and the
/// head of its first chunk.
fn sides(bytes: &[u8]) -> Option<(usize, usize, bool)> {
    let side = |from: usize| {
        Some(u32::from_be_bytes(
            bytes.get(from..from + 4)?.try_into().ok()?,
        ))
    };
    let is_in_passes = *bytes.get(28)? != 0;
    Some((side(16)? as usize, side(20)? as usize, is_in_passes))
}

/// What a PNG takes: a row at a time, and all of it only when it is stored in passes. Packed again it can
/// be larger than it was, for it is packed with less effort than some take.
pub fn png_cost(bytes: &[u8]) -> usize {
    let held = sides(bytes).map_or(0, |(width, height, is_in_passes)| {
        let rows = if is_in_passes { height } else { 4 };
        width.saturating_mul(rows).saturating_mul(POINT)
    });
    held.saturating_add(DECODING + 2 * bytes.len())
}

/// None for what is no whole PNG, for one that moves, and for one that is larger than any label.
pub fn png(bytes: &[u8]) -> Option<Image<'static>> {
    let (width, height, is_in_passes) = sides(bytes)?;
    if width.checked_mul(height)? > MOST_POINTS {
        return None;
    }
    let limits = Limits {
        bytes: width.checked_mul(4 * POINT)?.max(DECODING),
    };
    let mut decoder = Decoder::new_with_limits(Cursor::new(bytes), limits);
    decoder.set_transformations(Transformations::EXPAND | Transformations::STRIP_16);
    let mut reader = decoder.read_info().ok()?;
    let is_moving = |it: &png::AnimationControl| it.num_frames > 1;
    if reader.info().animation_control().is_some_and(is_moving) {
        return None;
    }
    let (kind, depth) = reader.output_color_type();
    let (color, colors, has_alpha) = match kind {
        ColorType::Grayscale => ("/DeviceGray", 1, false),
        ColorType::GrayscaleAlpha => ("/DeviceGray", 1, true),
        ColorType::Rgb => ("/DeviceRGB", 3, false),
        ColorType::Rgba => ("/DeviceRGB", 3, true),
        ColorType::Indexed => return None,
    };
    if depth != BitDepth::Eight || width == 0 || height == 0 {
        return None;
    }
    let mut shown = Points {
        colors,
        has_alpha,
        is_all_seen: true,
        points: packer(),
        alpha: packer(),
        row: Vec::new(),
    };
    if is_in_passes {
        let mut all = vec![0; reader.output_buffer_size()?];
        let frame = reader.next_frame(&mut all).ok()?;
        for row in all[..frame.buffer_size()].chunks(frame.line_size) {
            shown.take(row)?;
        }
    } else {
        while let Some(row) = reader.next_row().ok()? {
            shown.take(row.data())?;
        }
    }
    let alpha = shown.alpha.finish().ok()?;
    Some(Image {
        width: u32::try_from(width).ok()?,
        height: u32::try_from(height).ok()?,
        color,
        filter: "FlateDecode",
        content: shown.points.finish().ok()?.into(),
        alpha: (!shown.is_all_seen).then_some(alpha),
    })
}

type Packer = ZlibEncoder<Vec<u8>>;

fn packer() -> Packer {
    ZlibEncoder::new(Vec::new(), Compression::default())
}

/// The points of an image, their colors apart from how much of them is seen.
struct Points {
    colors: usize,
    has_alpha: bool,
    is_all_seen: bool,
    points: Packer,
    alpha: Packer,
    row: Vec<u8>,
}

impl Points {
    fn take(&mut self, row: &[u8]) -> Option<()> {
        if !self.has_alpha {
            return self.points.write_all(row).ok();
        }
        let points = row.chunks_exact(self.colors + 1);
        self.row.clear();
        self.row
            .extend(points.clone().flat_map(|point| &point[..self.colors]));
        self.points.write_all(&self.row).ok()?;
        self.row.clear();
        self.row.extend(points.map(|point| point[self.colors]));
        self.is_all_seen &= self.row.iter().all(|seen| *seen == u8::MAX);
        self.alpha.write_all(&self.row).ok()
    }
}

/// `JpegEmbedder`: a JPEG goes into a PDF as it is.
pub fn jpeg(bytes: &[u8]) -> Option<Image<'_>> {
    let pair = |at: usize| Some(u16::from_be_bytes([*bytes.get(at)?, *bytes.get(at + 1)?]));
    let mut at = 2;
    loop {
        let marker = pair(at)?;
        at += 2;
        // A frame begins with any of these but the three that are something else.
        if (0xffc0..=0xffcf).contains(&marker) && ![0xffc4, 0xffc8, 0xffcc].contains(&marker) {
            break;
        }
        // Its length counts itself, so nothing else has less than two.
        at += usize::from(pair(at)?.max(2));
    }
    let (depth, height, width) = (*bytes.get(at + 2)?, pair(at + 3)?, pair(at + 5)?);
    let color = match *bytes.get(at + 7)? {
        1 => "/DeviceGray",
        3 => "/DeviceRGB",
        // The four inks are stored the other way round.
        4 => "/DeviceCMYK /Decode [1 0 1 0 1 0 1 0]",
        _ => return None,
    };
    (depth == 8 && width > 0 && height > 0).then_some(Image {
        width: width.into(),
        height: height.into(),
        color,
        filter: "DCTDecode",
        content: bytes.into(),
        alpha: None,
    })
}
