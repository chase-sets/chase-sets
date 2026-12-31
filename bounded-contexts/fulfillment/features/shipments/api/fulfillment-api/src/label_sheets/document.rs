//! What a PDF says, read without trusting it.
//!
//! Its objects are found where they stand, as the TypeScript's parser finds them, and no table of where
//! they should be is believed. None is made into values: each stays the bytes it is. So what reading takes
//! is bounded by the numbers below and not by what a document says of itself.

use super::pdf::Caller;
use flate2::read::ZlibDecoder;
use std::{
    cell::Cell,
    collections::{HashMap, HashSet},
    io::Read,
    str,
};

/// How many objects a document has at most, those that another one replaces included. A label has a few dozen.
const MOST_OBJECTS: usize = 20_000;
/// How much all its streams of objects say at most.
const PACKED: usize = 2 * 1024 * 1024;
/// How much of what objects say is read again at most, by whoever refers to them.
const AGAIN: usize = 64 * 1024 * 1024;
/// How far behind a stream its end is looked for. A line's end is there, or nothing.
const BEHIND: usize = 16;
/// How deep a value goes at most: as many as the bits of `Nesting`.
const DEEPEST: u32 = 128;

/// What finding the objects of any document and copying them takes at most, besides their bytes.
pub const READING: usize = PACKED + MOST_OBJECTS * 192;

/// An object's number and generation.
pub type Id = (u32, u16);

fn is_space(byte: u8) -> bool {
    matches!(byte, 0 | b'\t' | b'\n' | 12 | b'\r' | b' ')
}

fn is_plain(byte: u8) -> bool {
    !is_space(byte) && !b"()<>[]{}/%".contains(&byte)
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Word<'a> {
    Number(&'a [u8]),
    /// With its slash, as it is written.
    Name(&'a [u8]),
    /// With what stands around it.
    Text(&'a [u8]),
    /// `true`, `null`, `R` and whatever else is no number.
    Plain(&'a [u8]),
    Open(Kind),
    Close(Kind),
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Kind {
    Array,
    Dictionary,
}

impl Kind {
    pub fn brackets(self) -> [&'static [u8]; 2] {
        match self {
            Self::Array => [b"[", b"]"],
            Self::Dictionary => [b"<<", b">>"],
        }
    }
}

/// Goes through what is written, word by word.
#[derive(Clone)]
pub struct Words<'a> {
    bytes: &'a [u8],
    at: usize,
}

impl<'a> Words<'a> {
    pub fn of(bytes: &'a [u8]) -> Self {
        Self { bytes, at: 0 }
    }

    fn skip(&mut self, is_skipped: impl Fn(u8) -> bool) {
        let rest = &self.bytes[self.at..];
        let end = rest.iter().position(|byte| !is_skipped(*byte));
        self.at += end.unwrap_or(rest.len());
    }

    fn space(&mut self) {
        self.skip(is_space);
        while self.bytes.get(self.at) == Some(&b'%') {
            self.skip(|byte| !matches!(byte, b'\r' | b'\n'));
            self.skip(is_space);
        }
    }

    pub fn is_done(&mut self) -> bool {
        self.space();
        self.at >= self.bytes.len()
    }

    /// To behind the bracket that ends a text whose first one was read.
    fn text(&mut self) -> Option<()> {
        let mut depth = 1;
        while depth > 0 {
            let byte = *self.bytes.get(self.at)?;
            self.at += 1;
            match byte {
                b'(' => depth += 1,
                b')' => depth -= 1,
                b'\\' => self.at = (self.at + 1).min(self.bytes.len()),
                _ => {}
            }
        }
        Some(())
    }

    /// What the number that was just read begins, when it is a reference.
    pub fn reference(&mut self, first: &[u8]) -> Option<Id> {
        let mut ahead = self.clone();
        let Some(Word::Number(second)) = ahead.next() else {
            return None;
        };
        let id = (whole(first)?, whole(second)?);
        (ahead.next() == Some(Word::Plain(b"R"))).then(|| {
            self.at = ahead.at;
            id
        })
    }

    /// The next value and how it is written. None behind the first word that cannot be there.
    pub fn value(&mut self) -> Option<(Value<'a>, &'a [u8])> {
        self.space();
        let from = self.at;
        let value = match self.next()? {
            Word::Open(kind) => self.all_of(kind)?,
            Word::Close(_) => return None,
            Word::Number(word) => match self.reference(word) {
                Some(id) => Value::Reference(id),
                None => Value::Number(number(word)?),
            },
            Word::Name(name) => Value::Name(name),
            Word::Plain(word) if !is_value(word) => return None,
            Word::Text(_) | Word::Plain(_) => Value::Other,
        };
        Some((value, &self.bytes[from..self.at]))
    }

    fn all_of(&mut self, kind: Kind) -> Option<Value<'a>> {
        let inside = self.at;
        let mut nesting = Nesting::default();
        nesting.open(kind)?;
        loop {
            let before = self.at;
            match self.next()? {
                Word::Open(kind) => nesting.open(kind)?,
                Word::Close(kind) => {
                    nesting.close(kind)?;
                    if nesting.depth == 0 {
                        let end = self.at - if kind == Kind::Array { 1 } else { 2 };
                        let inside = &self.bytes[inside..end];
                        return Some(match kind {
                            Kind::Array => Value::Array(inside),
                            Kind::Dictionary => Value::Dictionary(inside),
                        });
                    }
                }
                // Whatever this is, the value before it never ended.
                Word::Plain(word) if !is_value(word) && word != b"R" => {
                    self.at = before;
                    return None;
                }
                _ => {}
            }
        }
    }
}

impl<'a> Iterator for Words<'a> {
    type Item = Word<'a>;

    /// None at the end, and behind what is no word.
    fn next(&mut self) -> Option<Word<'a>> {
        self.space();
        let from = self.at;
        let first = *self.bytes.get(from)?;
        self.at += 1;
        let is_twice = self.bytes.get(self.at) == Some(&first);
        Some(match first {
            b'[' => Word::Open(Kind::Array),
            b']' => Word::Close(Kind::Array),
            b'<' if is_twice => {
                self.at += 1;
                Word::Open(Kind::Dictionary)
            }
            b'>' if is_twice => {
                self.at += 1;
                Word::Close(Kind::Dictionary)
            }
            b'<' => {
                self.skip(|byte| byte.is_ascii_hexdigit() || is_space(byte));
                (self.bytes.get(self.at) == Some(&b'>')).then_some(())?;
                self.at += 1;
                Word::Text(&self.bytes[from..self.at])
            }
            b'(' => {
                self.text()?;
                Word::Text(&self.bytes[from..self.at])
            }
            b'/' => {
                self.skip(is_plain);
                Word::Name(&self.bytes[from..self.at])
            }
            _ if !is_plain(first) => return None,
            _ => {
                self.skip(is_plain);
                let word = &self.bytes[from..self.at];
                match number(word) {
                    Some(_) => Word::Number(word),
                    None => Word::Plain(word),
                }
            }
        })
    }
}

/// Which brackets are open.
#[derive(Default)]
struct Nesting {
    depth: u32,
    are_arrays: u128,
}

impl Nesting {
    fn open(&mut self, kind: Kind) -> Option<()> {
        self.are_arrays = self.are_arrays << 1 | u128::from(kind == Kind::Array);
        self.depth += 1;
        (self.depth <= DEEPEST).then_some(())
    }

    fn close(&mut self, kind: Kind) -> Option<()> {
        let is_its_own = (self.are_arrays & 1 == 1) == (kind == Kind::Array);
        self.are_arrays >>= 1;
        self.depth -= 1;
        is_its_own.then_some(())
    }
}

fn is_value(word: &[u8]) -> bool {
    [&b"null"[..], b"true", b"false"].contains(&word)
}

fn number(word: &[u8]) -> Option<f64> {
    let is_number = |byte: &u8| byte.is_ascii_digit() || b"+-.".contains(byte);
    if !word.iter().all(is_number) {
        return None;
    }
    str::from_utf8(word).ok()?.parse().ok()
}

fn whole<T: str::FromStr>(word: &[u8]) -> Option<T> {
    let is_whole = word.iter().all(u8::is_ascii_digit);
    is_whole.then(|| str::from_utf8(word).ok()?.parse().ok())?
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Value<'a> {
    Reference(Id),
    Number(f64),
    Name(&'a [u8]),
    /// What stands between its brackets.
    Array(&'a [u8]),
    Dictionary(&'a [u8]),
    Other,
}

impl Value<'_> {
    pub fn is_name(self, name: &str) -> bool {
        matches!(self, Self::Name(said) if is_named(said, name))
    }
}

/// Whether a name as it is written is this one. Any of its letters may be written as a number.
fn is_named(said: &[u8], name: &str) -> bool {
    let mut said = said[1..].iter();
    let digit = |byte: Option<&u8>| char::from(*byte?).to_digit(16);
    name.bytes().all(|letter| match said.next() {
        Some(b'#') => {
            let high = digit(said.next());
            let low = digit(said.next());
            high.zip(low).map(|(high, low)| high * 16 + low) == Some(letter.into())
        }
        other => other == Some(&letter),
    }) && said.next().is_none()
}

/// The names of a dictionary as they are written, with how their values are.
pub fn entries(inside: &[u8]) -> impl Iterator<Item = (&[u8], Value<'_>, &[u8])> {
    let mut words = Words::of(inside);
    std::iter::from_fn(move || {
        let Word::Name(name) = words.next()? else {
            return None;
        };
        let (value, written) = words.value()?;
        Some((name, value, written))
    })
}

/// The last of a name counts.
pub fn entry<'a>(inside: &'a [u8], name: &str) -> Option<(Value<'a>, &'a [u8])> {
    let named = entries(inside).filter(|(said, ..)| is_named(said, name));
    named.last().map(|(_, value, written)| (value, written))
}

/// Where something stands: in the file, or in one of the streams of objects taken out of it.
#[derive(Clone, Copy)]
struct Place {
    source: u32,
    from: u32,
    to: u32,
}

#[derive(Clone, Copy)]
struct Stored {
    said: Place,
    content: Option<Place>,
}

pub struct Document<'a> {
    file: &'a [u8],
    caller: &'a Caller,
    packed: Vec<Vec<u8>>,
    /// How much more those may say.
    left: usize,
    objects: HashMap<Id, Stored>,
    /// How many were found.
    found: usize,
    /// How much of what they say may still be read.
    again: Cell<usize>,
    catalog: Option<Id>,
    has_password: bool,
}

/// What an object says, and what is in it when it is a stream.
#[derive(Clone, Copy)]
pub struct Object<'a> {
    pub said: &'a [u8],
    pub content: Option<&'a [u8]>,
}

/// One page, with what it has of those it belongs to.
#[derive(Clone, Copy)]
pub struct Page<'a> {
    /// Left, bottom, right and top.
    pub edges: [f64; 4],
    /// As they are written: a reference or a dictionary.
    pub resources: Option<(Value<'a>, &'a [u8])>,
    pub contents: Contents<'a>,
}

#[derive(Clone, Copy)]
pub enum Contents<'a> {
    One(Object<'a>),
    /// What stands between the brackets of a list of streams.
    Many(&'a [u8]),
}

impl<'a> Document<'a> {
    /// None for what is no PDF, for one with a password, and for one that says more than is read. So is any once
    /// its caller has left, here and in what is asked of it later.
    pub fn read(file: &'a [u8], caller: &'a Caller) -> Option<Self> {
        u32::try_from(file.len()).ok()?;
        let mut document = Self {
            file,
            caller,
            packed: Vec::new(),
            left: PACKED,
            objects: HashMap::new(),
            found: 0,
            again: Cell::new(AGAIN),
            catalog: None,
            has_password: false,
        };
        let mut at = find(file, b"%PDF-")?;
        while let Some((head, behind)) = next_head(file, at) {
            let mut words = Words {
                bytes: file,
                at: behind,
            };
            let value = words.value();
            at = words.at.max(behind);
            match (head, value) {
                (Head::Trailer, Some((Value::Dictionary(inside), _))) => document.ends(inside),
                (Head::Object(id), Some((value, written))) => {
                    let end = words.at;
                    let mut stored = Stored {
                        said: place(0, end - written.len(), end),
                        content: None,
                    };
                    if let Value::Dictionary(inside) = value
                        && let Some((from, to)) = content(file, inside, end)
                    {
                        at = to;
                        let kind = entry(inside, "Type").map(|(kind, _)| kind);
                        if kind.is_some_and(|kind| kind.is_name("ObjStm")) {
                            document.finds()?;
                            document.unpack(inside, &file[from..to])?;
                            continue;
                        }
                        if kind.is_some_and(|kind| kind.is_name("XRef")) {
                            document.ends(inside);
                        }
                        stored.content = Some(place(0, from, to));
                    }
                    document.keep(id, stored)?;
                }
                _ => {}
            }
        }
        (!document.has_password).then_some(document)
    }

    /// What the end of a file, or of a part of it, says.
    fn ends(&mut self, inside: &[u8]) {
        if let Some((Value::Reference(id), _)) = entry(inside, "Root") {
            self.catalog = Some(id);
        }
        self.has_password |= entry(inside, "Encrypt").is_some();
    }

    fn finds(&mut self) -> Option<()> {
        self.found += 1;
        (self.found <= MOST_OBJECTS && !self.caller.has_left()).then_some(())
    }

    /// The last of a number counts.
    fn keep(&mut self, id: Id, stored: Stored) -> Option<()> {
        self.finds()?;
        self.objects.insert(id, stored);
        Some(())
    }

    fn unpack(&mut self, inside: &[u8], content: &[u8]) -> Option<()> {
        let said = unfiltered(inside, content, self.left)?;
        self.left -= said.len();
        let count = |name| match entry(inside, name) {
            Some((Value::Number(number), _)) if number >= 0.0 => Some(number as usize),
            _ => None,
        };
        let first = count("First")?;
        let mut words = Words::of(said.get(..first)?);
        let mut members = Vec::new();
        for _ in 0..count("N")? {
            let (Some(Word::Number(id)), Some(Word::Number(at))) = (words.next(), words.next())
            else {
                break;
            };
            let at = first.checked_add(whole(at)?)?;
            members.push((at, whole(id)?));
            if members.len() > MOST_OBJECTS {
                return None;
            }
        }
        // Each ends where the next one begins, whatever it says, so none is read as a part of another. Two that
        // begin at one place would be.
        members.sort_unstable();
        if members.windows(2).any(|two| two[0].0 == two[1].0) {
            return None;
        }
        let source = u32::try_from(self.packed.len() + 1).ok()?;
        for (place_of, (from, id)) in members.iter().enumerate() {
            let to = members.get(place_of + 1).map_or(said.len(), |(at, _)| *at);
            let to = to.min(said.len());
            if *from < to {
                let said = place(source, *from, to);
                let stored = Stored {
                    said,
                    content: None,
                };
                self.keep((*id, 0), stored)?;
            }
        }
        self.packed.push(said);
        Some(())
    }

    fn written(&self, place: Place) -> &[u8] {
        let source = match place.source {
            0 => self.file,
            packed => &self.packed[packed as usize - 1],
        };
        &source[place.from as usize..place.to as usize]
    }

    pub fn object(&self, id: Id) -> Option<Object<'_>> {
        let stored = self.objects.get(&id)?;
        Some(Object {
            said: self.written(stored.said),
            content: stored.content.map(|content| self.written(content)),
        })
    }

    /// What an object says as a value. Many may refer to one, so it counts each time.
    pub fn value<'d>(&self, said: &'d [u8]) -> Option<Value<'d>> {
        self.spends(said.len())?;
        Some(Words::of(said).value()?.0)
    }

    /// None once too much was read again, and from then on.
    fn spends(&self, bytes: usize) -> Option<()> {
        let left = self.again.get().saturating_sub(bytes);
        self.again.set(left);
        (left > 0 && !self.caller.has_left()).then_some(())
    }

    /// What a value is, where it stands by itself too. What stands there is no reference again.
    fn follow<'d>(&'d self, value: Value<'d>) -> Option<Value<'d>> {
        let Value::Reference(id) = value else {
            return Some(value);
        };
        let value = self.value(self.object(id)?.said)?;
        (!matches!(value, Value::Reference(_))).then_some(value)
    }

    fn dictionary(&self, id: Id) -> Option<&[u8]> {
        match self.follow(Value::Reference(id))? {
            Value::Dictionary(inside) => Some(inside),
            _ => None,
        }
    }

    /// The first page tree, or that of whatever calls itself the catalog.
    fn tree(&self) -> Option<Id> {
        let of = |id: Id| match entry(self.dictionary(id)?, "Pages")?.0 {
            Value::Reference(pages) => self.dictionary(pages).map(|_| pages),
            _ => None,
        };
        let is_catalog = |id: &Id| {
            let kind = self
                .dictionary(*id)
                .and_then(|inside| entry(inside, "Type"));
            kind.is_some_and(|(kind, _)| kind.is_name("Catalog"))
        };
        let said = self.catalog.and_then(of);
        said.or_else(|| {
            let catalogs = self.objects.keys().copied().filter(is_catalog);
            catalogs.max().and_then(of)
        })
    }

    /// Its pages in order. None when there is none, or more than `most`.
    pub fn pages(&self, most: usize) -> Option<Vec<Page<'_>>> {
        let mut pages = Vec::new();
        let mut seen = HashSet::new();
        let mut waiting = vec![(self.tree()?, None, None)];
        while let Some((id, edges, resources)) = waiting.pop() {
            let Some(inside) = self.dictionary(id) else {
                continue;
            };
            let edges = entry(inside, "MediaBox").or(edges);
            let resources = entry(inside, "Resources").or(resources);
            if let Some((kids, _)) = entry(inside, "Kids") {
                // A list that is read again and again could cost more than the document is long.
                if let Value::Reference(list) = kids
                    && !seen.insert(list)
                {
                    return None;
                }
                let Some(Value::Array(kids)) = self.follow(kids) else {
                    return None;
                };
                let from = waiting.len();
                let mut words = Words::of(kids);
                while let Some((kid, _)) = words.value() {
                    if let Value::Reference(kid) = kid
                        && self.objects.contains_key(&kid)
                    {
                        // A page that is there twice is a page more, or never ends.
                        if !seen.insert(kid) {
                            return None;
                        }
                        waiting.push((kid, edges, resources));
                    }
                }
                waiting[from..].reverse();
                continue;
            }
            if pages.len() == most {
                return None;
            }
            pages.push(Page {
                edges: self.edges(edges?.0)?,
                resources,
                contents: self.contents(entry(inside, "Contents")?.0)?,
            });
        }
        // One that was not read for want of what is left would be missing.
        (!pages.is_empty() && self.again.get() > 0).then_some(pages)
    }

    fn edges(&self, value: Value<'_>) -> Option<[f64; 4]> {
        let Value::Array(inside) = self.follow(value)? else {
            return None;
        };
        self.spends(inside.len())?;
        let mut words = Words::of(inside);
        let mut edges = [0.0; 4];
        for edge in &mut edges {
            let Value::Number(number) = self.follow(words.value()?.0)? else {
                return None;
            };
            *edge = number;
        }
        words.is_done().then_some(edges)
    }

    fn contents<'d>(&'d self, value: Value<'d>) -> Option<Contents<'d>> {
        if let Value::Reference(id) = value
            && let Some(object) = self.object(id)
            && object.content.is_some()
        {
            return Some(Contents::One(object));
        }
        match self.follow(value)? {
            Value::Array(inside) => Some(Contents::Many(inside)),
            _ => None,
        }
    }
}

/// Every offset is one of the file, whose length fits, or of what is packed, which is far smaller.
fn place(source: u32, from: usize, to: usize) -> Place {
    Place {
        source,
        from: from as u32,
        to: to as u32,
    }
}

fn find(bytes: &[u8], what: &[u8]) -> Option<usize> {
    bytes.windows(what.len()).position(|some| some == what)
}

enum Head {
    Object(Id),
    Trailer,
}

/// The next object or trailer from `at` on, and where its value begins.
fn next_head(bytes: &[u8], at: usize) -> Option<(Head, usize)> {
    (at..bytes.len()).find_map(|at| {
        let is_new = at == 0 || !is_plain(bytes[at - 1]);
        if !is_new {
            return None;
        }
        let rest = &bytes[at..];
        match rest[0] {
            b'0'..=b'9' => head_of(rest).map(|(id, len)| (Head::Object(id), at + len)),
            b't' if rest.starts_with(b"trailer") => Some((Head::Trailer, at + 7)),
            _ => None,
        }
    })
}

/// `12 0 obj`, and how long it is.
fn head_of(bytes: &[u8]) -> Option<(Id, usize)> {
    let mut at = 0;
    let mut run = |is_in: fn(u8) -> bool| {
        let from = at;
        at += bytes[at..].iter().take_while(|byte| is_in(**byte)).count();
        (at > from).then(|| &bytes[from..at])
    };
    let is_digit = |byte: u8| byte.is_ascii_digit();
    let number = run(is_digit)?;
    run(is_space)?;
    let generation = run(is_digit)?;
    run(is_space)?;
    let id = (whole(number)?, whole(generation)?);
    bytes[at..].starts_with(b"obj").then_some((id, at + 3))
}

/// Where the content of a stream begins and ends whose dictionary ends at `at`.
fn content(file: &[u8], inside: &[u8], at: usize) -> Option<(usize, usize)> {
    const END: &[u8] = b"endstream";
    let mut words = Words { bytes: file, at };
    words.space();
    let rest = file[words.at..].strip_prefix(b"stream")?;
    let from = match rest {
        [b'\r', b'\n', ..] => 2,
        [b'\r' | b'\n', ..] => 1,
        _ => 0,
    };
    let from = file.len() - rest.len() + from;
    // A length that is written elsewhere, or is wrong, is not needed.
    if let Some((Value::Number(length), _)) = entry(inside, "Length")
        && length >= 0.0
        && let Some(to) = from.checked_add(length as usize)
        && let Some(rest) = file.get(to..)
        && let behind = rest.iter().take(BEHIND).take_while(|byte| is_space(**byte))
        && rest[behind.count()..].starts_with(END)
    {
        return Some((from, to));
    }
    let length = find(&file[from..], END).unwrap_or(file.len() - from);
    let said = &file[from..from + length];
    let said = said.strip_suffix(b"\n").unwrap_or(said);
    let said = said.strip_suffix(b"\r").unwrap_or(said);
    Some((from, from + said.len()))
}

/// What a stream says. None for one that says more than `most`, or is packed in another way than all are.
pub fn unfiltered(inside: &[u8], content: &[u8], most: usize) -> Option<Vec<u8>> {
    let is_flat = |value: Value<'_>| value.is_name("FlateDecode") || value.is_name("Fl");
    let is_flat = match entry(inside, "Filter").map(|(filter, _)| filter) {
        None => false,
        Some(Value::Array(filters)) => {
            let mut words = Words::of(filters);
            if words.is_done() {
                false
            } else {
                (is_flat(words.value()?.0) && words.is_done()).then_some(true)?
            }
        }
        Some(filter) => is_flat(filter).then_some(true)?,
    };
    let is_guessed = match entry(inside, "DecodeParms") {
        Some((Value::Dictionary(said), _)) => match entry(said, "Predictor") {
            Some((predictor, _)) => predictor != Value::Number(1.0),
            None => false,
        },
        Some((Value::Other, _)) | None => false,
        Some(_) => true,
    };
    if is_guessed {
        return None;
    }
    // At once, because it would take twice as much where it grew.
    let mut said = Vec::with_capacity(most + 1);
    let most = most as u64 + 1;
    if is_flat {
        ZlibDecoder::new(content).take(most).read_to_end(&mut said)
    } else {
        content.take(most).read_to_end(&mut said)
    }
    .ok()?;
    said.shrink_to_fit();
    ((said.len() as u64) < most).then_some(said)
}
