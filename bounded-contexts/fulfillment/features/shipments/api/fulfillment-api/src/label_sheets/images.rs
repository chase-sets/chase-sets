//! Labels that are images, as a PDF shows them.

use super::{
    pdf::{Caller, Missed},
    whole::{self, Header, Png},
};
use flate2::{Compression, write::ZlibEncoder};
use png::{BitDepth, ColorType, Decoder, Limits, Transformations};
use std::{
    borrow::Cow,
    io::{self, Cursor, Write},
};

pub struct Image<'a> {
    pub width: u32,
    pub height: u32,
    /// How many bits each value of a point has.
    pub bits: u8,
    pub color: Cow<'static, str>,
    /// How it is packed, with what else a reader has to know of that.
    pub filter: Cow<'static, str>,
    pub content: Cow<'a, [u8]>,
    /// How much of each point is seen, where not all of it is.
    pub alpha: Option<Vec<u8>>,
}

/// What looking through a PNG takes, with what a sheet says of an image and its page.
const LOOKING: usize = 128 * 1024;
/// What the decoder of a PNG and the two that pack it again take, whatever its size.
const DECODING: usize = 2 * 1024 * 1024;
/// How many bytes a point has at most, as it is stored and as it is read.
const POINT: usize = 8;
pub const FLATE: &str = "/FlateDecode";

/// How large the points of a PNG may be when they are packed again, for a small one.
const SPARE: usize = 256 * 1024;

/// How large the points of a PNG may be when they are packed again, and as much what is seen of them. They
/// are packed without the steps that prepare them in a PNG, and may have more bytes each.
fn most_packed(bytes: &[u8]) -> usize {
    3 * bytes.len() + SPARE
}

/// What a PNG takes. One that a PDF shows as it is packed is copied, and stands on the sheet as well before the
/// copy is let go here. Any other is read from that copy, a row at a time or all of it when it is stored in
/// passes, and what is packed again counts in the same way.
pub fn png_cost(bytes: &[u8]) -> usize {
    let header = whole::header(bytes);
    if header.as_ref().is_none_or(Header::is_shown_as_it_is) {
        return LOOKING + 2 * bytes.len();
    }
    let held = header.map_or(0, |header| {
        let rows = if header.is_in_passes {
            header.height
        } else {
            4
        };
        header.width as usize * rows as usize * POINT
    });
    held + DECODING + bytes.len() + 4 * most_packed(bytes)
}

/// How much a sheet grows by the image of a PNG at most.
pub fn png_growth(bytes: &[u8]) -> usize {
    match whole::header(bytes) {
        Some(header) if !header.is_shown_as_it_is() => 2 * most_packed(bytes),
        _ => bytes.len(),
    }
}

impl From<png::DecodingError> for Missed {
    fn from(_: png::DecodingError) -> Self {
        Self::Unread
    }
}

/// Damaged is what is no whole PNG, one that moves, and one that is larger than any label. Nobody hears what one
/// is whose caller has left.
pub fn png(bytes: &[u8], caller: &Caller) -> Result<Image<'static>, Missed> {
    let png = whole::png(bytes, caller).ok_or(Missed::Damaged)?;
    if png.header.is_shown_as_it_is() {
        return as_it_is(png);
    }
    let Png {
        header,
        kept: whole,
        ..
    } = png;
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
            shown.take(row, caller)?;
        }
    } else {
        while let Some(row) = reader.next_row()? {
            shown.take(row.data(), caller)?;
        }
    }
    let alpha = shown.alpha.finish()?.bytes;
    Ok(Image {
        width: header.width,
        height: header.height,
        bits: 8,
        color: color.into(),
        filter: FLATE.into(),
        content: shown.points.finish()?.bytes.into(),
        alpha: (!shown.is_all_seen).then_some(alpha),
    })
}

/// One whose picture is not packed again.
fn as_it_is(png: Png) -> Result<Image<'static>, Missed> {
    let Header {
        width,
        height,
        depth,
        values,
        ..
    } = png.header;
    let color = if png.header.has_palette() {
        let (colors, rest) = png.palette.as_chunks::<3>();
        if !(1..=1 << depth).contains(&colors.len()) || !rest.is_empty() {
            return Err(Missed::Unread);
        }
        let hex: String = png
            .palette
            .iter()
            .map(|value| format!("{value:02x}"))
            .collect();
        format!("[/Indexed /DeviceRGB {} <{hex}>]", colors.len() - 1).into()
    } else if values == 1 {
        "/DeviceGray".into()
    } else {
        "/DeviceRGB".into()
    };
    if !png.is_prepared {
        return Err(Missed::Unread);
    }
    let filter = format!(
        "{FLATE} /DecodeParms << /Predictor 15 /Colors {values} /BitsPerComponent {depth} /Columns {width} >>"
    );
    Ok(Image {
        width,
        height,
        bits: depth,
        color,
        filter: filter.into(),
        content: png.picture().into(),
        alpha: None,
    })
}

/// What is packed, and never more of it than was counted.
pub struct Packed {
    pub bytes: Vec<u8>,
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

pub fn packer(most: usize) -> Packer {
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
    fn take(&mut self, row: &[u8], caller: &Caller) -> io::Result<()> {
        if caller.has_left() {
            return Err(io::ErrorKind::BrokenPipe.into());
        }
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
        bits: 8,
        color: color.into(),
        filter: "/DCTDecode".into(),
        content: bytes.into(),
        alpha: None,
    })
}
