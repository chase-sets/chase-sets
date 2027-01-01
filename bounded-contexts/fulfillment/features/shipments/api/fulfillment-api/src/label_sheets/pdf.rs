//! One PDF of many labels, each page of it as large as the stock it is printed on: `label-sheets.ts`.
//!
//! What a carrier made is not trusted. A document is first weighed by its bytes, so that what its parser may
//! need is known before it runs, and what it holds compressed is bounded while it is read.

use super::{
    document::{Contents, Document, Id, Page, READING, Value, Word, Words, entries, unfiltered},
    images::{self, Image},
};
use std::{
    collections::HashMap,
    io::{self, Write},
    mem,
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
};

/// The most pages one sheet has.
pub const MOST_PAGES: usize = 250;
/// How much the pages of one document may say that are made of several streams, and how much more it may be packed.
const CONTENT: usize = 2 * 1024 * 1024;
const PACKING: usize = 16 * 1024;
/// How much one object may say besides what is in its stream.
const WRITTEN: usize = 512 * 1024;
/// What packing and unpacking take, whatever their size.
const WORKING: usize = 512 * 1024;
/// What a page of a document takes besides what is drawn on it.
const PAGE: usize = 1024;
/// What an object's place and its line in the table at the end take.
const LISTED: usize = 40;
/// What an object takes beside what it says, its line in the table at the end included.
const HEAD: usize = 100;
/// The most that the page of an image and what says how it is stored take.
const PLACED: usize = 4 * 1024;
/// How much larger than its document what is taken of it may be, for a small one.
const SPARE: usize = 256 * 1024;

/// The label stock a package prints on: 4x6 for a parcel, and an envelope label of 7x3 for a letter.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Size {
    Parcel,
    Letter,
}

impl Size {
    pub const ALL: [Self; 2] = [Self::Parcel, Self::Letter];

    pub fn name(self) -> &'static str {
        match self {
            Self::Parcel => "4x6",
            Self::Letter => "7x3",
        }
    }

    pub fn named(name: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|size| size.name() == name)
    }

    /// Its page in points, as it feeds the printer.
    fn points(self) -> [f64; 2] {
        match self {
            Self::Parcel => [288.0, 432.0],
            Self::Letter => [504.0, 216.0],
        }
    }
}

/// Why a label is not on a sheet. No sheet leaves one out.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Missed {
    /// It cannot be printed, or not on this sheet.
    Damaged,
    /// It is not read here. The TypeScript reads more kinds.
    Unread,
}

/// A PDF that is not read here, whole or not.
#[derive(Debug)]
pub struct Unreadable;

impl From<Unreadable> for Missed {
    fn from(_: Unreadable) -> Self {
        Self::Unread
    }
}

impl From<io::Error> for Missed {
    fn from(_: io::Error) -> Self {
        Self::Unread
    }
}

impl From<io::Error> for Unreadable {
    fn from(_: io::Error) -> Self {
        Self
    }
}

/// Whether anybody still waits for a sheet. A label is drawn where nothing can stop it from outside, so it asks
/// this again and again.
#[derive(Clone, Debug, Default)]
pub struct Caller(Arc<AtomicBool>);

impl Caller {
    pub fn has_left(&self) -> bool {
        self.0.load(Ordering::Relaxed)
    }
}

/// Says so once it is dropped.
pub struct Waits(pub Caller);

impl Drop for Waits {
    fn drop(&mut self) {
        self.0.0.store(true, Ordering::Relaxed);
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Kind {
    Pdf,
    Png,
    Jpeg,
}

impl Kind {
    /// `labelDocumentType`
    pub fn of(bytes: &[u8]) -> Option<Self> {
        let known: [(&[u8], _); 3] = [
            (b"%PDF-", Self::Pdf),
            (b"\x89PNG\r\n\x1a\n", Self::Png),
            (b"\xff\xd8\xff", Self::Jpeg),
        ];
        let mut known = known.into_iter();
        known
            .find(|(start, _)| bytes.starts_with(start))
            .map(|(_, kind)| kind)
    }

    /// The most that putting a document on a sheet takes, what the sheet grows by included.
    pub fn cost(self, bytes: &[u8]) -> usize {
        match self {
            // What pages of several streams say is there twice, and what an object says up to three times while it grows.
            Self::Pdf => {
                READING + 2 * CONTENT + PACKING + 3 * WRITTEN + WORKING + self.growth(bytes)
            }
            Self::Png => images::png_cost(bytes) + PLACED,
            Self::Jpeg => self.growth(bytes),
        }
    }

    /// The most that a sheet grows by it.
    fn growth(self, bytes: &[u8]) -> usize {
        match self {
            Self::Pdf => most_of(bytes) + MOST_PAGES * PAGE,
            Self::Png => images::png_growth(bytes) + PLACED,
            Self::Jpeg => bytes.len() + PLACED,
        }
    }
}

/// How much a sheet may grow by a PDF. What is on it once is copied once, so an honest one never comes near.
fn most_of(bytes: &[u8]) -> usize {
    2 * bytes.len() + SPARE
}

/// A sheet as it grows. Each label is a part of the file by itself, so none is moved when the next one comes.
pub struct Sheet {
    size: Size,
    caller: Caller,
    parts: Vec<Vec<u8>>,
    /// How long those are.
    before: usize,
    /// The part that is written.
    file: Vec<u8>,
    /// Where each object begins, by its number from 1.
    starts: Vec<usize>,
    pages: Vec<usize>,
}

const CATALOG: usize = 1;
const PAGES: usize = 2;
const INFO: usize = 3;

impl Sheet {
    pub fn new(size: Size, caller: Caller) -> Self {
        let mut sheet = Self {
            size,
            caller,
            parts: Vec::new(),
            before: 0,
            file: Vec::new(),
            starts: vec![0; INFO],
            pages: Vec::new(),
        };
        // The second line says that the file is not all text.
        sheet
            .file
            .extend_from_slice(b"%PDF-1.7\n%\xe2\xe3\xcf\xd3\n");
        sheet.close();
        sheet
    }

    /// How large it is by now.
    fn len(&self) -> usize {
        self.before + self.file.len()
    }

    /// How much memory it takes by now, and will for its end.
    pub fn takes(&self) -> usize {
        self.len() + LISTED * self.starts.len()
    }

    fn close(&mut self) {
        let mut part = mem::take(&mut self.file);
        part.shrink_to_fit();
        self.before += part.len();
        self.parts.push(part);
    }

    fn number(&mut self) -> usize {
        self.starts.push(0);
        self.starts.len()
    }

    fn object(&mut self, number: usize, value: &[u8]) {
        self.starts[number - 1] = self.len();
        let head = format!("{number} 0 obj\n");
        for part in [head.as_bytes(), value, b"\nendobj\n"] {
            self.file.extend_from_slice(part);
        }
    }

    /// `said` is what its dictionary says besides its length.
    fn stream(&mut self, number: usize, said: &[u8], content: &[u8]) {
        self.starts[number - 1] = self.len();
        let head = format!("{number} 0 obj\n<< /Length {} ", content.len());
        let end = b"\nendstream\nendobj\n";
        for part in [head.as_bytes(), said, b">>\nstream\n", content, end] {
            self.file.extend_from_slice(part);
        }
    }

    /// Puts every page of a document on one of its own. After an error the sheet is of no use.
    pub fn add(&mut self, kind: Kind, bytes: &[u8]) -> Result<(), Missed> {
        // At once, because it would take twice as much where it grew.
        self.file.reserve_exact(kind.growth(bytes));
        match kind {
            Kind::Pdf => self.document(bytes)?,
            Kind::Png => self.image(images::png(bytes, &self.caller)?)?,
            Kind::Jpeg => self.image(images::jpeg(bytes)?)?,
        }
        self.close();
        Ok(())
    }

    fn document(&mut self, bytes: &[u8]) -> Result<(), Unreadable> {
        let caller = self.caller.clone();
        let document = Document::read(bytes, &caller).ok_or(Unreadable)?;
        let left = MOST_PAGES - self.pages.len();
        let pages = document.pages(left).ok_or(Unreadable)?;
        let mut copies = Copies {
            document: &document,
            most: self.len() + most_of(bytes),
            numbers: HashMap::new(),
            shared: HashMap::new(),
            waiting: Vec::new(),
        };
        let mut content = CONTENT;
        for page in pages {
            let form = copies.form(self, &page, &mut content)?;
            let [left, bottom, right, top] = page.edges;
            self.place(form, [right - left, top - bottom], false)?;
        }
        copies.finish(self)
    }

    fn image(&mut self, image: Image) -> Result<(), Missed> {
        if self.pages.len() >= MOST_PAGES {
            return Err(Missed::Damaged);
        }
        let Image {
            width,
            height,
            bits,
            color,
            filter,
            content,
            alpha,
        } = image;
        let about = |bits: u8, color: &str, filter: &str| {
            format!(
                "/Type /XObject /Subtype /Image /Width {width} /Height {height} /BitsPerComponent {bits} \
                 /ColorSpace {color} /Filter {filter} "
            )
        };
        let mut said = about(bits, &color, &filter);
        if let Some(alpha) = alpha {
            let mask = self.number();
            let about = about(8, "/DeviceGray", images::FLATE);
            self.stream(mask, about.as_bytes(), &alpha);
            said += &format!("/SMask {mask} 0 R ");
        }
        let number = self.number();
        self.stream(number, said.as_bytes(), &content);
        Ok(self.place(number, [width, height].map(f64::from), true)?)
    }

    /// Turned a quarter when it lies the other way than the page, scaled to fit without distortion and
    /// centred. An image is as large as one point each way, whatever its pixels.
    fn place(
        &mut self,
        number: usize,
        [width, height]: [f64; 2],
        is_image: bool,
    ) -> Result<(), Unreadable> {
        let is_sound = |side: f64| side.is_finite() && side > 0.0;
        if !is_sound(width) || !is_sound(height) {
            return Err(Unreadable);
        }
        let [page_width, page_height] = self.size.points();
        let is_turned = width != height && (width > height) != (page_width > page_height);
        let [across, up] = if is_turned {
            [height, width]
        } else {
            [width, height]
        };
        let scale = (page_width / across).min(page_height / up);
        let left = (page_width - across * scale) / 2.0;
        let bottom = (page_height - up * scale) / 2.0;
        let [x, y] = if is_image {
            [width * scale, height * scale]
        } else {
            [scale, scale]
        };
        let drawn = if is_turned {
            // Turned about where it is drawn from, it lies to the left of there.
            let from = left + across * scale;
            format!("q 0 {x} {} 0 {from} {bottom} cm /L Do Q", -y)
        } else {
            format!("q {x} 0 0 {y} {left} {bottom} cm /L Do Q")
        };
        let content = self.number();
        self.stream(content, b"", drawn.as_bytes());
        let page = self.number();
        let said = format!(
            "<< /Type /Page /Parent {PAGES} 0 R /MediaBox [0 0 {page_width} {page_height}] \
             /Resources << /XObject << /L {number} 0 R >> >> /Contents {content} 0 R >>"
        );
        self.object(page, said.as_bytes());
        self.pages.push(page);
        Ok(())
    }

    /// The parts of the file, in their order.
    pub fn finish(mut self) -> Vec<Vec<u8>> {
        let kids: String = self
            .pages
            .iter()
            .map(|page| format!("{page} 0 R "))
            .collect();
        let pages = format!(
            "<< /Type /Pages /Count {} /Kids [{kids}] >>",
            self.pages.len()
        );
        self.object(PAGES, pages.as_bytes());
        let catalog = format!("<< /Type /Catalog /Pages {PAGES} 0 R >>");
        self.object(CATALOG, catalog.as_bytes());
        let name = self.size.name();
        let info = format!("<< /Title (Labels {name}) /Creator (Chase Sets) >>");
        self.object(INFO, info.as_bytes());
        let at = self.len();
        let size = self.starts.len() + 1;
        let table = format!("xref\n0 {size}\n0000000000 65535 f \n");
        let end = format!(
            "trailer\n<< /Size {size} /Root {CATALOG} 0 R /Info {INFO} 0 R >>\nstartxref\n{at}\n%%EOF\n"
        );
        let lines = 20 * self.starts.len();
        self.file.reserve_exact(table.len() + lines + end.len());
        self.file.extend_from_slice(table.as_bytes());
        for start in &self.starts {
            let line = format!("{start:010} 00000 n \n");
            self.file.extend_from_slice(line.as_bytes());
        }
        self.file.extend_from_slice(end.as_bytes());
        self.close();
        self.parts
    }
}

/// What the pages of one document refer to, each copied once under a number of the sheet's.
struct Copies<'a> {
    document: &'a Document<'a>,
    /// How long the sheet may be when all is copied.
    most: usize,
    numbers: HashMap<Id, usize>,
    /// The same for what pages have that stands inside of an object, by its address.
    shared: HashMap<usize, usize>,
    waiting: Vec<(Id, usize)>,
}

impl<'a> Copies<'a> {
    /// A page as something that can be drawn, as `PDFPageEmbedder` makes it: without what is said of its
    /// turning.
    fn form(
        &mut self,
        sheet: &mut Sheet,
        page: &Page<'a>,
        left: &mut usize,
    ) -> Result<usize, Unreadable> {
        let [from, bottom, right, top] = page.edges;
        let mut said = format!(
            "/Type /XObject /Subtype /Form /FormType 1 /BBox [{from} {bottom} {right} {top}] \
             /Matrix [1 0 0 1 {} {}] /Resources ",
            -from, -bottom
        )
        .into_bytes();
        match page.resources {
            Some((Value::Reference(_), written)) => self.write(sheet, written, &mut said)?,
            // Pages share what they have of the tree above them.
            Some((_, written)) => {
                let place = written.as_ptr().addr();
                let number = match self.shared.get(&place) {
                    Some(number) => *number,
                    None => {
                        let number = sheet.number();
                        self.shared.insert(place, number);
                        let mut out = Vec::new();
                        self.write(sheet, written, &mut out)?;
                        self.fits(sheet, out.len())?;
                        sheet.object(number, &out);
                        number
                    }
                };
                write!(said, "{number} 0 R ")?;
            }
            None => said.extend(b"<< >> "),
        }
        let joined;
        let content = match page.contents {
            Contents::One(object) => {
                let Some(Value::Dictionary(inside)) = self.document.value(object.said) else {
                    return Err(Unreadable);
                };
                for (name, _, written) in entries(inside) {
                    if name == b"/Filter" || name == b"/DecodeParms" {
                        said.extend_from_slice(name);
                        said.push(b' ');
                        self.write(sheet, written, &mut said)?;
                    }
                }
                object.content.ok_or(Unreadable)?
            }
            Contents::Many(streams) => {
                said.extend(b"/Filter /FlateDecode ");
                joined = self.joined(streams, left)?;
                &joined
            }
        };
        self.fits(sheet, said.len() + content.len())?;
        let form = sheet.number();
        sheet.stream(form, &said, content);
        Ok(form)
    }

    /// What a page of several streams says, in one.
    fn joined(&self, streams: &[u8], left: &mut usize) -> Result<Vec<u8>, Unreadable> {
        let mut words = Words::of(streams);
        let mut all = images::packer(CONTENT + PACKING);
        while !words.is_done() {
            if *left == 0 {
                return Err(Unreadable);
            }
            let Some((Value::Reference(id), _)) = words.value() else {
                return Err(Unreadable);
            };
            let object = self.document.object(id).ok_or(Unreadable)?;
            let content = object.content.ok_or(Unreadable)?;
            let Some(Value::Dictionary(inside)) = self.document.value(object.said) else {
                return Err(Unreadable);
            };
            let said = unfiltered(inside, content, *left).ok_or(Unreadable)?;
            // One that comes to nothing costs something too.
            *left = left.saturating_sub(said.len() + content.len() + 64);
            all.write_all(&said)?;
            all.write_all(b"\n")?;
        }
        Ok(all.finish()?.bytes)
    }

    fn fits(&self, sheet: &Sheet, more: usize) -> Result<(), Unreadable> {
        let is_so = sheet.len() + more + HEAD <= self.most;
        is_so.then_some(()).ok_or(Unreadable)
    }

    fn finish(mut self, sheet: &mut Sheet) -> Result<(), Unreadable> {
        while let Some((id, number)) = self.waiting.pop() {
            let object = self.document.object(id).ok_or(Unreadable)?;
            let mut out = Vec::new();
            let Some(content) = object.content else {
                self.write(sheet, object.said, &mut out)?;
                self.fits(sheet, out.len())?;
                sheet.object(number, &out);
                continue;
            };
            let Some(Value::Dictionary(inside)) = self.document.value(object.said) else {
                return Err(Unreadable);
            };
            // The sheet says itself how long a stream is.
            for (name, _, written) in entries(inside).filter(|(name, ..)| *name != b"/Length") {
                say(&mut out, name)?;
                self.write(sheet, written, &mut out)?;
            }
            self.fits(sheet, out.len() + content.len())?;
            sheet.stream(number, &out, content);
        }
        Ok(())
    }

    /// Word by word as it is written, with the numbers the sheet has for what it refers to.
    fn write(
        &mut self,
        sheet: &mut Sheet,
        written: &[u8],
        out: &mut Vec<u8>,
    ) -> Result<(), Unreadable> {
        let mut words = Words::of(written);
        while !words.is_done() {
            match words.next().ok_or(Unreadable)? {
                Word::Number(word) => match words.reference(word) {
                    Some(id) if self.document.object(id).is_some() => {
                        let number = *self.numbers.entry(id).or_insert_with(|| {
                            let number = sheet.number();
                            self.waiting.push((id, number));
                            number
                        });
                        say(out, format!("{number} 0 R").as_bytes())?;
                    }
                    Some(_) => say(out, b"null")?,
                    None => say(out, word)?,
                },
                Word::Name(word) | Word::Text(word) | Word::Plain(word) => say(out, word)?,
                Word::Open(kind) => say(out, kind.brackets()[0])?,
                Word::Close(kind) => say(out, kind.brackets()[1])?,
            }
        }
        Ok(())
    }
}

/// Adds a word to what an object says, unless that is more than any label's does.
fn say(out: &mut Vec<u8>, word: &[u8]) -> Result<(), Unreadable> {
    if out.len() + word.len() >= WRITTEN {
        return Err(Unreadable);
    }
    out.extend_from_slice(word);
    out.push(b' ');
    Ok(())
}

#[cfg(test)]
mod tests;
