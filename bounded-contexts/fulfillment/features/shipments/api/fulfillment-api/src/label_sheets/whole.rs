//! Whether an image is whole, before any of it is decoded: `label-image.ts`.

use super::pdf::Caller;
use flate2::{Crc, Decompress, FlushDecompress, Status};

/// `maxLabelImagePoints`: a page of letter paper has 34 million at 600 to the inch.
const MOST_POINTS: u64 = 40_000_000;
/// The bytes of the largest palette.
const PALETTE: usize = 3 * 256;
/// How much of a picture is looked at at once.
const PIECE: usize = 32 * 1024;

/// Where each pass of a PNG begins and how far apart its points are: across and down.
const PASSES: [[usize; 4]; 7] = [
    [0, 0, 8, 8],
    [4, 0, 8, 8],
    [0, 4, 4, 8],
    [2, 0, 4, 4],
    [0, 2, 2, 4],
    [1, 0, 2, 2],
    [0, 1, 1, 2],
];

/// What a PNG says of itself.
pub struct Header {
    pub width: u32,
    pub height: u32,
    pub is_in_passes: bool,
    kind: u8,
    /// How many bits each value of a point has, and how many of those it has.
    pub depth: u8,
    pub values: u8,
    /// Whether one of its colors is told to be clear.
    has_clear: bool,
}

impl Header {
    /// `pngColors`
    fn read(said: &[u8]) -> Option<Self> {
        let said: &[u8; 13] = said.try_into().ok()?;
        let side = |from: usize| {
            let side = u32::from_be_bytes(said[from..from + 4].try_into().ok()?);
            (side > 0).then_some(side)
        };
        let [depth, kind, compression, filter, passes] = [8, 9, 10, 11, 12].map(|at| said[at]);
        let (values, depths): (u8, &[u8]) = match kind {
            0 => (1, &[1, 2, 4, 8, 16]),
            2 => (3, &[8, 16]),
            3 => (1, &[1, 2, 4, 8]),
            4 => (2, &[8, 16]),
            6 => (4, &[8, 16]),
            _ => return None,
        };
        let header = Self {
            width: side(0)?,
            height: side(4)?,
            is_in_passes: passes == 1,
            kind,
            depth,
            values,
            has_clear: false,
        };
        let is_known = depths.contains(&depth) && compression == 0 && filter == 0 && passes <= 1;
        (is_known && u64::from(header.width) * u64::from(header.height) <= MOST_POINTS)
            .then_some(header)
    }

    pub fn has_palette(&self) -> bool {
        self.kind == 3
    }

    /// Whether a PDF shows its picture as it is packed, for a reader of those knows how a PNG prepares its rows.
    pub fn is_shown_as_it_is(&self) -> bool {
        [0, 2, 3].contains(&self.kind) && self.depth <= 8 && !self.is_in_passes && !self.has_clear
    }

    /// The length of a row of this many points, with the byte before them that names how they were prepared.
    fn row(&self, width: usize) -> usize {
        let bits = usize::from(self.values) * usize::from(self.depth);
        1 + (width * bits).div_ceil(8)
    }

    /// What its picture unpacks to.
    fn unpacked(&self) -> usize {
        let (width, height) = (self.width as usize, self.height as usize);
        let rows = |width: usize, height: usize| match width {
            0 => 0,
            _ => self.row(width) * height,
        };
        if !self.is_in_passes {
            return rows(width, height);
        }
        let pass = |[x, y, across, down]: [usize; 4]| {
            let points =
                |side: usize, from: usize, apart| side.saturating_sub(from).div_ceil(apart);
            rows(points(width, x, across), points(height, y, down))
        };
        PASSES.into_iter().map(pass).sum()
    }
}

struct Chunk<'a> {
    name: &'a [u8],
    said: &'a [u8],
    /// With its length before it and its checksum behind it.
    whole: &'a [u8],
}

impl<'a> Chunk<'a> {
    fn at(bytes: &'a [u8], at: usize) -> Option<Self> {
        let length = u32::from_be_bytes(bytes.get(at..at + 4)?.try_into().ok()?);
        let whole = bytes.get(at..at.checked_add(length as usize)?.checked_add(12)?)?;
        Some(Self {
            name: &whole[4..8],
            said: &whole[8..whole.len() - 4],
            whole,
        })
    }

    fn is_unchanged(&self) -> bool {
        let (said, sum) = self.whole.split_at(self.whole.len() - 4);
        let mut crc = Crc::new();
        crc.update(&said[4..]);
        crc.sum().to_be_bytes() == sum
    }
}

const SIGNATURE: &[u8] = b"\x89PNG\r\n\x1a\n";

/// What a PNG says of itself. Whether its picture is whole is not looked at.
pub fn header(bytes: &[u8]) -> Option<Header> {
    let mut header = None;
    let mut has_clear = false;
    let mut at = SIGNATURE.len();
    loop {
        let chunk = Chunk::at(bytes, at)?;
        at += chunk.whole.len();
        match chunk.name {
            b"IHDR" => header = Some(Header::read(chunk.said)?),
            b"tRNS" => has_clear = true,
            b"IEND" => break,
            _ => {}
        }
    }
    header.map(|header| Header {
        has_clear,
        ..header
    })
}

/// A PNG that is whole.
pub struct Png {
    pub header: Header,
    /// The chunks that carry its picture.
    pub kept: Vec<u8>,
    /// Three bytes for each color, or more bytes than any palette has.
    pub palette: Vec<u8>,
    /// Whether every row says that it was prepared in one of the five ways there are. Not known of passes.
    pub is_prepared: bool,
}

impl Png {
    /// Its packed picture alone.
    pub fn picture(self) -> Vec<u8> {
        let mut kept = self.kept;
        let (mut at, mut end) = (SIGNATURE.len(), 0);
        while let Some((name, length)) =
            Chunk::at(&kept, at).map(|chunk| (chunk.name == b"IDAT", chunk.said.len()))
        {
            let from = at + 8;
            at = from + length + 4;
            if name {
                kept.copy_within(from..from + length, end);
                end += length;
            }
        }
        kept.truncate(end);
        kept
    }
}

/// `wholePng`, which leaves out what is only a note about the picture.
pub fn png(bytes: &[u8], caller: &Caller) -> Option<Png> {
    if !bytes.starts_with(SIGNATURE) {
        return None;
    }
    let mut kept = Vec::with_capacity(bytes.len());
    kept.extend_from_slice(SIGNATURE);
    let mut picture: Option<(Header, Picture)> = None;
    let mut palette = None;
    let mut has_clear = false;
    let mut at = SIGNATURE.len();
    loop {
        let chunk = Chunk::at(bytes, at)?;
        at += chunk.whole.len();
        if chunk.name == b"acTL" {
            // How many frames it has.
            let frames = chunk.said.first_chunk().copied().map(u32::from_be_bytes)?;
            if frames > 1 {
                return None;
            }
        }
        if ![b"IHDR", b"PLTE", b"tRNS", b"IDAT", b"IEND"].contains(&chunk.name.try_into().ok()?) {
            continue;
        }
        if !chunk.is_unchanged() {
            return None;
        }
        kept.extend_from_slice(chunk.whole);
        match (chunk.name, &mut picture) {
            (b"IHDR", None) => {
                let header = Header::read(chunk.said)?;
                let picture_of = Picture::new(&header);
                picture = Some((header, picture_of));
            }
            (b"IHDR", _) | (_, None) => return None,
            (b"PLTE", _) => palette = Some(chunk.said),
            (b"tRNS", _) => has_clear = true,
            (b"IDAT", Some((_, picture))) => picture.take(chunk.said, caller)?,
            (b"IEND", _) => break,
            _ => {}
        }
    }
    let (header, picture) = picture?;
    let colors = palette.unwrap_or_default();
    (picture.is_whole && (palette.is_some() || !header.has_palette())).then(|| Png {
        header: Header {
            has_clear,
            ..header
        },
        kept,
        palette: colors[..colors.len().min(PALETTE + 1)].to_vec(),
        is_prepared: picture.is_prepared,
    })
}

/// The packed points of a PNG as they are looked through, a piece at a time.
struct Picture {
    stream: Decompress,
    piece: Vec<u8>,
    expected: u64,
    is_whole: bool,
    /// The length of a row, and how much of the picture is before the next one.
    row: u64,
    next: u64,
    is_prepared: bool,
}

impl Picture {
    fn new(header: &Header) -> Self {
        Self {
            stream: Decompress::new(true),
            piece: vec![0; PIECE],
            expected: header.unpacked() as u64,
            is_whole: false,
            row: header.row(header.width as usize) as u64,
            next: 0,
            is_prepared: true,
        }
    }

    /// None for what does not unpack to exactly the picture, or not to what its checksum says.
    fn take(&mut self, mut packed: &[u8], caller: &Caller) -> Option<()> {
        while !self.is_whole {
            if caller.has_left() {
                return None;
            }
            let (read, written) = (self.stream.total_in(), self.stream.total_out());
            let status = self
                .stream
                .decompress(packed, &mut self.piece, FlushDecompress::None)
                .ok()?;
            if self.stream.total_out() > self.expected {
                return None;
            }
            while self.next < self.stream.total_out() {
                let at = usize::try_from(self.next - written).ok()?;
                self.is_prepared &= self.piece[at] <= 4;
                self.next += self.row;
            }
            if status == Status::StreamEnd {
                self.is_whole = self.stream.total_out() == self.expected;
                return self.is_whole.then_some(());
            }
            let read = usize::try_from(self.stream.total_in() - read).ok()?;
            let written = usize::try_from(self.stream.total_out() - written).ok()?;
            packed = &packed[read..];
            // A full piece may have more behind it that is read already.
            if packed.is_empty() && written < self.piece.len() {
                return Some(());
            }
            if read == 0 && written == 0 {
                return None;
            }
        }
        Some(())
    }
}

/// What the frame of a JPEG says of it.
pub struct Frame {
    pub width: u16,
    pub height: u16,
    pub inks: u8,
}

/// `wholeJpeg`: its first frame, when it has its end as well. A PDF reader looks no further than the frame,
/// so it would print the top of a label that was cut off.
pub fn jpeg(bytes: &[u8]) -> Option<Frame> {
    let pair = |at: usize| Some(u16::from_be_bytes([*bytes.get(at)?, *bytes.get(at + 1)?]));
    let mut first = None;
    let mut at = 2;
    if pair(0)? != 0xffd8 {
        return None;
    }
    loop {
        let (marker, length) = (pair(at)?, usize::from(pair(at + 2)?));
        let said = bytes.get(at + 4..at + 2 + length)?;
        at += 2 + length;
        // A frame begins with any of these but the three that are something else.
        if (0xffc0..=0xffcf).contains(&marker) && ![0xffc4, 0xffc8, 0xffcc].contains(&marker) {
            let [8, up, down, left, right, inks, ..] = *said else {
                return None;
            };
            let [height, width] = [[up, down], [left, right]].map(u16::from_be_bytes);
            let points = u64::from(width) * u64::from(height);
            if points == 0 || points > MOST_POINTS {
                return None;
            }
            first.get_or_insert(Frame {
                width,
                height,
                inks,
            });
        }
        match marker {
            0xffda => {
                let is_ended = bytes[at..].windows(2).any(|pair| pair == b"\xff\xd9");
                return first.filter(|_| is_ended);
            }
            0..0xffc0 => return None,
            _ => {}
        }
    }
}
