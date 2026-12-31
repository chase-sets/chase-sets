//! Labels that are images, as a PDF shows them.

use super::{pdf::Missed, whole};
use flate2::{Compression, write::ZlibEncoder};
use png::{BitDepth, ColorType, Decoder, Limits, Transformations};
use std::{
    borrow::Cow,
    io::{self, Cursor, Write},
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

/// What the decoder of a PNG and the two that pack it again take, whatever its size.
const DECODING: usize = 2 * 1024 * 1024;
/// How many bytes a point has at most, as it is stored and as it is read.
const POINT: usize = 8;

/// How large the points of a PNG may be when they are packed again, for a small one.
const SPARE: usize = 256 * 1024;

/// How large the points of a PNG may be when they are packed again, and as much what is seen of them. They
/// are packed without the steps that prepare them in a PNG, and may have more bytes each.
fn most_packed(bytes: &[u8]) -> usize {
    3 * bytes.len() + SPARE
}

/// What a PNG takes: a copy to read from, a row at a time or all of it when it is stored in passes, and what
/// is packed again, which is on the sheet as well before it is let go here.
pub fn png_cost(bytes: &[u8]) -> usize {
    let held = whole::header(bytes).map_or(0, |header| {
        let rows = if header.is_in_passes {
            header.height
        } else {
            4
        };
        header.width as usize * rows as usize * POINT
    });
    held + DECODING + bytes.len() + 4 * most_packed(bytes)
}

impl From<png::DecodingError> for Missed {
    fn from(_: png::DecodingError) -> Self {
        Self::Unread
    }
}

/// Damaged is what is no whole PNG, one that moves, and one that is larger than any label.
pub fn png(bytes: &[u8]) -> Result<Image<'static>, Missed> {
    let (header, whole) = whole::png(bytes).ok_or(Missed::Damaged)?;
    let limits = Limits {
        bytes: (header.width as usize * 4 * POINT).max(DECODING),
    };
    let mut decoder = Decoder::new_with_limits(Cursor::new(whole), limits);
    decoder.set_transformations(Transformations::EXPAND | Transformations::STRIP_16);
    let mut reader = decoder.read_info()?;
    let (kind, depth) = reader.output_color_type();
    let (color, colors, has_alpha) = match kind {
        ColorType::Grayscale => ("/DeviceGray", 1, false),
        ColorType::GrayscaleAlpha => ("/DeviceGray", 1, true),
        ColorType::Rgb => ("/DeviceRGB", 3, false),
        ColorType::Rgba => ("/DeviceRGB", 3, true),
        ColorType::Indexed => return Err(Missed::Unread),
    };
    if depth != BitDepth::Eight {
        return Err(Missed::Unread);
    }
    let mut shown = Points {
        colors,
        has_alpha,
        is_all_seen: true,
        points: packer(most_packed(bytes)),
        alpha: packer(most_packed(bytes)),
        row: Vec::new(),
    };
    if header.is_in_passes {
        let mut all = vec![0; reader.output_buffer_size().ok_or(Missed::Unread)?];
        let frame = reader.next_frame(&mut all)?;
        for row in all[..frame.buffer_size()].chunks(frame.line_size) {
            shown.take(row)?;
        }
    } else {
        while let Some(row) = reader.next_row()? {
            shown.take(row.data())?;
        }
    }
    let alpha = shown.alpha.finish()?.bytes;
    Ok(Image {
        width: header.width,
        height: header.height,
        color,
        filter: "FlateDecode",
        content: shown.points.finish()?.bytes.into(),
        alpha: (!shown.is_all_seen).then_some(alpha),
    })
}

/// What is packed, and never more of it than was counted.
struct Packed {
    bytes: Vec<u8>,
    most: usize,
}

impl Write for Packed {
    fn write(&mut self, more: &[u8]) -> io::Result<usize> {
        if self.bytes.len() + more.len() > self.most {
            return Err(io::ErrorKind::FileTooLarge.into());
        }
        self.bytes.write(more)
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

type Packer = ZlibEncoder<Packed>;

fn packer(most: usize) -> Packer {
    // At once, because it would take twice as much where it grew.
    let bytes = Vec::with_capacity(most);
    ZlibEncoder::new(Packed { bytes, most }, Compression::default())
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
    fn take(&mut self, row: &[u8]) -> io::Result<()> {
        if !self.has_alpha {
            return self.points.write_all(row);
        }
        let points = row.chunks_exact(self.colors + 1);
        self.row.clear();
        self.row
            .extend(points.clone().flat_map(|point| &point[..self.colors]));
        self.points.write_all(&self.row)?;
        self.row.clear();
        self.row.extend(points.map(|point| point[self.colors]));
        self.is_all_seen &= self.row.iter().all(|seen| *seen == u8::MAX);
        self.alpha.write_all(&self.row)
    }
}

/// `JpegEmbedder`: a JPEG goes into a PDF as it is.
pub fn jpeg(bytes: &[u8]) -> Result<Image<'_>, Missed> {
    let frame = whole::jpeg(bytes).ok_or(Missed::Damaged)?;
    let color = match frame.inks {
        1 => "/DeviceGray",
        3 => "/DeviceRGB",
        // The four inks are stored the other way round.
        4 => "/DeviceCMYK /Decode [1 0 1 0 1 0 1 0]",
        _ => return Err(Missed::Damaged),
    };
    Ok(Image {
        width: frame.width.into(),
        height: frame.height.into(),
        color,
        filter: "DCTDecode",
        content: bytes.into(),
        alpha: None,
    })
}
