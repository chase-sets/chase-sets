//! The file that says which sets somebody holds: `held-set-upload.ts` and `domain/held-set-export.ts`.
//! What is wrong with it is told in the order the TypeScript looks. Only the names of the sets in it are
//! kept.

use chase_sets_event_store::room::Most;
use chase_sets_projection_runner::js;
use http::StatusCode;
use std::{borrow::Cow, collections::HashMap};

/// A larger body is left to the TypeScript API, which takes files of up to 16 MiB in a form with
/// 64 KiB more.
pub const LARGEST: Most = Most {
    usual: 8 << 20,
    ever: MOST_FILE + (64 << 10),
};

const MOST_ROWS: usize = 100_000;
const MOST_HEADER: usize = 8_192;
const MOST_FILE: usize = 16 << 20;
/// How many sets and how much of their names are held here. A file with more is left to the TypeScript API.
const MOST_SETS: Most = Most {
    usual: 10_000,
    ever: MOST_ROWS,
};
const MOST_TEXT: Most = Most {
    usual: 2 << 20,
    ever: LARGEST.ever,
};

/// The two for one request.
#[derive(Clone, Copy, Debug)]
pub struct Kept {
    sets: usize,
    text: usize,
}

impl Kept {
    pub fn here() -> Self {
        Self {
            sets: MOST_SETS.here(),
            text: MOST_TEXT.here(),
        }
    }
}

/// Why a file is not read here.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Unread {
    Refused(StatusCode, &'static str, &'static str),
    Left,
}

const fn invalid(told: &'static str) -> Unread {
    Unread::Refused(StatusCode::BAD_REQUEST, "invalid-upload", told)
}

const fn columns(told: &'static str) -> Unread {
    Unread::Refused(StatusCode::BAD_REQUEST, "missing-required-columns", told)
}

const NO_FORM: Unread = invalid("Held-set export must be a multipart CSV upload.");
const BROKEN: Unread = invalid("Held-set upload is not valid multipart form data.");
const TWICE: Unread = invalid("Held-set upload accepts each field exactly once.");
const HEADER_TEXT: Unread = invalid("Held-set upload headers must be UTF-8.");
const HEADER: Unread = invalid("Held-set upload contains malformed part headers.");
const HEADER_NAME: Unread = invalid("Held-set upload contains unsupported part headers.");
const NO_DISPOSITION: Unread = invalid("Held-set upload part disposition is required.");
const DISPOSITION: Unread = invalid("Held-set upload part disposition is invalid.");
const FIELD: Unread = invalid("Held-set upload contains unsupported fields.");
const TEXT: Unread = invalid("Held-set export must be UTF-8 CSV.");
const CSV: Unread = invalid("Held-set export contains malformed CSV.");
const FRAMING: Unread = Unread::Refused(
    StatusCode::PAYLOAD_TOO_LARGE,
    "upload-too-large",
    "Held-set upload exceeds the multipart framing limit.",
);
const LARGE: Unread = Unread::Refused(
    StatusCode::PAYLOAD_TOO_LARGE,
    "upload-too-large",
    "Held-set export exceeds 16777216 bytes.",
);
const ROWS: Unread = Unread::Refused(
    StatusCode::BAD_REQUEST,
    "row-limit-exceeded",
    "Held-set export exceeds 100000 logical rows.",
);
const NO_COLUMNS: Unread =
    columns("Held-set export must include Product Line and Set Name columns.");
const COLUMNS: Unread =
    columns("Held-set export must include Product Line and Set Name exactly once.");

/// A set as the file names it, and in how many rows.
#[derive(Debug, Eq, PartialEq)]
pub struct Held {
    pub line: String,
    pub set: String,
    pub rows: usize,
}

/// Each set once, in the order of the file.
#[derive(Debug, Default, Eq, PartialEq)]
pub struct File {
    pub sets: Vec<Held>,
    pub rows: usize,
    /// How many bytes their names have.
    pub text: usize,
}

/// `displayHeldSetLabel`
fn shown(label: &str) -> String {
    let words = label.split(js::is_whitespace);
    let words: Vec<_> = words.filter(|word| !word.is_empty()).collect();
    words.join(" ")
}

/// `normalizeHeldSetLabel`
pub fn folded(label: &str) -> String {
    shown(label).to_lowercase()
}

/// `readHeldSetExportUpload` and `parseHeldSetExport`
pub fn read(content_type: &str, body: &[u8], most: Kept) -> Result<File, Unread> {
    sets(content(content_type, body)?, most)
}

/// `readHeldSetMultipart`: what is in the only part, which is a file.
fn content<'a>(content_type: &str, body: &'a [u8]) -> Result<&'a [u8], Unread> {
    let mark = format!("\r\n--{}", boundary(content_type).ok_or(NO_FORM)?);
    let mark = mark.as_bytes();
    let begun = body.strip_prefix(&mark[2..]);
    let begun = begun.and_then(|rest| rest.strip_prefix(b"\r\n"));
    let mut rest = begun.ok_or(BROKEN)?;
    let mut is_second = false;
    loop {
        let end = match find(rest, b"\r\n\r\n", |_| true) {
            Some(end) if end <= MOST_HEADER => end,
            None if rest.len() <= MOST_HEADER => return Err(BROKEN),
            _ => return Err(FRAMING),
        };
        is_a_file(&rest[..end])?;
        if is_second {
            return Err(TWICE);
        }
        rest = &rest[end + 4..];
        let ends = |after: &[u8]| after.starts_with(b"--") || after.starts_with(b"\r\n");
        let end = find(rest, mark, ends);
        if end.unwrap_or(rest.len()) > MOST_FILE {
            return Err(LARGE);
        }
        let end = end.ok_or(BROKEN)?;
        let (content, after) = (&rest[..end], &rest[end + mark.len()..]);
        match after.strip_prefix(b"--") {
            Some(b"" | b"\r\n") => return Ok(content),
            Some(_) => return Err(BROKEN),
            None => (rest, is_second) = (&after[2..], true),
        }
    }
}

/// Where a mark that begins with a line's end first stands, before what is wanted after it.
fn find(bytes: &[u8], mark: &[u8], is_wanted: impl Fn(&[u8]) -> bool) -> Option<usize> {
    let mut from = 0;
    loop {
        from += bytes[from..].iter().position(|byte| *byte == b'\r')?;
        if bytes[from..].strip_prefix(mark).is_some_and(&is_wanted) {
            return Some(from);
        }
        from += 1;
    }
}

/// `multipartBoundary`: the first parameter of the name that is whole.
fn boundary(content_type: &str) -> Option<&str> {
    let kind = "multipart/form-data";
    let given = content_type.get(..kind.len())?;
    if !given.eq_ignore_ascii_case(kind) {
        return None;
    }
    let is_last = |rest: &str| {
        let rest = rest.trim_start_matches(js::is_whitespace);
        rest.is_empty() || rest.starts_with(';')
    };
    let is_sized = |text: &str| (1..=70).contains(&text.chars().count());
    let of = |(at, _): (usize, &str)| {
        let rest = content_type[at + 1..].trim_start_matches(js::is_whitespace);
        let name = "boundary=";
        let is_named = rest.get(..name.len())?.eq_ignore_ascii_case(name);
        let given = is_named.then(|| &rest[name.len()..])?;
        let quoted = given
            .strip_prefix('"')
            .and_then(|rest| rest.split_once('"'));
        if let Some((text, after)) = quoted
            && is_sized(text)
            && is_last(after)
        {
            return Some(text);
        }
        let end = given.find(|next| next == ';' || js::is_whitespace(next));
        let (text, after) = given.split_at(end.unwrap_or(given.len()));
        (is_sized(text) && is_last(after)).then_some(text)
    };
    content_type.match_indices(';').find_map(of)
}

/// `parsePartHeaders`, where no other field is taken than the file.
fn is_a_file(header: &[u8]) -> Result<(), Unread> {
    let header = str::from_utf8(header).map_err(|_| HEADER_TEXT)?;
    let mut headers: Vec<(String, &str)> = Vec::new();
    for line in header.split("\r\n") {
        let (name, value) = line.split_once(':').ok_or(HEADER)?;
        let name = js::trim(name).to_lowercase();
        let is_name = |byte| matches!(byte, b'a'..=b'z' | b'0'..=b'9' | b'-');
        let is_known = headers.iter().any(|(known, _)| *known == name);
        if name.is_empty() || !name.bytes().all(is_name) || is_known {
            return Err(HEADER);
        }
        headers.push((name, js::trim(value)));
    }
    let known = ["content-disposition", "content-type"];
    if headers.iter().any(|(name, _)| !known.contains(&&**name)) {
        return Err(HEADER_NAME);
    }
    let given = headers.iter().find(|(name, _)| name == known[0]);
    let given = given.filter(|(_, value)| !value.is_empty());
    let mut pieces = given.ok_or(NO_DISPOSITION)?.1.split(';').map(js::trim);
    if pieces.next().map(str::to_lowercase).as_deref() != Some("form-data") {
        return Err(DISPOSITION);
    }
    let (mut name, mut file) = (None, None);
    for piece in pieces {
        let given = piece.strip_suffix('"').and_then(|it| it.split_once("=\""));
        let (of, value) = given.ok_or(DISPOSITION)?;
        let kept = match of.to_ascii_lowercase().as_str() {
            "name" => &mut name,
            "filename" => &mut file,
            _ => return Err(DISPOSITION),
        };
        if value.contains('"') || kept.replace(value).is_some() {
            return Err(DISPOSITION);
        }
    }
    let is_file = name == Some("file") && file.is_some_and(|file| !file.is_empty());
    is_file.then_some(()).ok_or(FIELD)
}

/// `parseHeldSetExport`
fn sets(bytes: &[u8], most: Kept) -> Result<File, Unread> {
    let text = str::from_utf8(bytes).map_err(|_| TEXT)?;
    let mut rows = Rows(text.strip_prefix('\u{feff}').unwrap_or(text));
    let (mut line, mut set) = (Vec::new(), Vec::new());
    let has_header = rows.next(|at, cell| {
        let marked = cell.strip_prefix('\u{feff}').filter(|_| at == 0);
        match marked.unwrap_or(&cell) {
            "Product Line" => line.push(at),
            "Set Name" => set.push(at),
            _ => {}
        }
    })?;
    if !has_header {
        return Err(NO_COLUMNS);
    }
    let ([line], [set]) = (&line[..], &set[..]) else {
        return Err(COLUMNS);
    };

    let mut file = File::default();
    let mut known: HashMap<String, usize> = HashMap::new();
    loop {
        let mut names = [Cow::Borrowed(""), Cow::Borrowed("")];
        let is_row = rows.next(|at, cell| {
            if at == *line {
                names[0] = cell;
            } else if at == *set {
                names[1] = cell;
            }
        })?;
        if !is_row {
            return Ok(file);
        }
        file.rows += 1;
        if file.rows > MOST_ROWS {
            return Err(ROWS);
        }
        if names.iter().map(|name| name.len()).sum::<usize>() > most.text {
            return Err(Unread::Left);
        }
        let [line, set] = names.map(|name| shown(&name));
        let key = format!("{}\0{}", line.to_lowercase(), set.to_lowercase());
        if let Some(at) = known.get(&key) {
            file.sets[*at].rows += 1;
            continue;
        }
        file.text += line.len() + set.len();
        if file.sets.len() == most.sets || file.text > most.text {
            return Err(Unread::Left);
        }
        known.insert(key, file.sets.len());
        file.sets.push(Held { line, set, rows: 1 });
    }
}

/// `parseCsvRows`: what is left of a file.
struct Rows<'a>(&'a str);

impl<'a> Rows<'a> {
    /// Tells each cell of the next row. False where there is none.
    fn next(&mut self, mut tell: impl FnMut(usize, Cow<'a, str>)) -> Result<bool, Unread> {
        if self.0.is_empty() {
            return Ok(false);
        }
        for at in 0.. {
            let (cell, rest) = match self.0.strip_prefix('"') {
                Some(quoted) => unquoted(quoted)?,
                None => {
                    let end = self.0.find([',', '\r', '\n', '"']);
                    let (cell, rest) = self.0.split_at(end.unwrap_or(self.0.len()));
                    (cell.into(), rest)
                }
            };
            tell(at, cell);
            if let Some(rest) = rest.strip_prefix(',') {
                self.0 = rest;
                continue;
            }
            let ended = rest.strip_prefix("\r\n");
            self.0 = match ended.or_else(|| rest.strip_prefix(['\r', '\n'])) {
                Some(rest) => rest,
                None if rest.is_empty() => rest,
                None => return Err(CSV),
            };
            break;
        }
        Ok(true)
    }
}

/// What a cell says up to its last quote, and what follows that.
fn unquoted(text: &str) -> Result<(Cow<'_, str>, &str), Unread> {
    let mut before = String::new();
    let mut rest = text;
    loop {
        let (part, after) = rest.split_once('"').ok_or(CSV)?;
        let Some(more) = after.strip_prefix('"') else {
            let cell = if before.is_empty() {
                part.into()
            } else {
                (before + part).into()
            };
            return Ok((cell, after));
        };
        before.push_str(part);
        before.push('"');
        rest = more;
    }
}

#[cfg(test)]
mod tests;
