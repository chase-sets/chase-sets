//! A `multipart/form-data` body as Node's `Request.formData` reads it: undici's `formdata-parser.js`,
//! with the content type of `data-url.js`. A part that is itself encoded as base64 is refused.

use crate::coerce;
use std::borrow::Cow;

/// The parts of a form, in their order.
pub struct Form<'a>(Vec<Part<'a>>);

struct Part<'a> {
    name: String,
    /// The name of its file, also when that says nothing. None for a field.
    file: Option<String>,
    /// What its header says it is, where it has one.
    kind: Option<&'a [u8]>,
    bytes: &'a [u8],
}

/// What a form has by a name.
#[derive(Debug, PartialEq)]
pub enum Entry<'a> {
    Field(Cow<'a, str>),
    File(File<'a>),
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct File<'a> {
    pub name: &'a str,
    pub bytes: &'a [u8],
    kind: Option<&'a [u8]>,
}

impl<'a> File<'a> {
    /// `File.type`: what the form says it is, in lower case. `Blob` takes a type for none that has a
    /// letter outside of ASCII.
    pub fn kind(self) -> String {
        let kind = self.kind.unwrap_or(b"text/plain");
        let is_kept = kind.iter().all(|byte| matches!(byte, b' '..=b'~'));
        let kind = if is_kept { kind } else { b"" };
        String::from_utf8_lossy(kind).to_ascii_lowercase()
    }

    /// `File.text`, which has a mark for each byte that is none of a text.
    pub fn text(self) -> Cow<'a, str> {
        String::from_utf8_lossy(marked(self.bytes))
    }

    /// The same, or None where it is not all text.
    pub fn whole_text(self) -> Option<&'a str> {
        std::str::from_utf8(marked(self.bytes)).ok()
    }
}

/// Without a byte order mark.
fn marked(bytes: &[u8]) -> &[u8] {
    bytes.strip_prefix(b"\xef\xbb\xbf").unwrap_or(bytes)
}

impl<'a> Form<'a> {
    /// None where the content type is not a form's, or the body is not one.
    pub fn read(content_type: &str, body: &'a [u8]) -> Option<Self> {
        Self::read_within(content_type, body, usize::MAX)?
    }

    /// The same of a form that says no more than `most` bytes beside its files. The inner None is for one that says
    /// more: all of that is copied, however large the room for the body itself is.
    pub fn read_within(content_type: &str, body: &'a [u8], most: usize) -> Option<Option<Self>> {
        let of = Media::of_header(content_type)?;
        (of.essence == "multipart/form-data").then_some(())?;
        let boundary = format!("--{}", of.parameter("boundary")?);
        let parts = parts(boundary.as_bytes(), body, most)?;
        Some(parts.map(Self))
    }

    /// `FormData.get`: the first of the name.
    pub fn get(&self, name: &str) -> Option<Entry<'_>> {
        self.all(name).next()
    }

    /// `FormData.getAll`
    pub fn all(&self, name: &str) -> impl Iterator<Item = Entry<'_>> {
        let named = self.0.iter().filter(move |part| part.name == name);
        named.map(|part| match &part.file {
            Some(name) => Entry::File(File {
                name,
                bytes: part.bytes,
                kind: part.kind,
            }),
            None => Entry::Field(String::from_utf8_lossy(part.bytes)),
        })
    }

    /// `FormData.keys`: a name for each part, also where two have the same.
    pub fn names(&self) -> impl Iterator<Item = &str> {
        self.0.iter().map(|part| part.name.as_str())
    }

    /// How many parts are files, whatever their names.
    pub fn files(&self) -> usize {
        self.0.iter().filter(|part| part.file.is_some()).count()
    }

    /// `String(form.get(name) ?? "")`
    pub fn text(&self, name: &str) -> Cow<'_, str> {
        match self.get(name) {
            None => "".into(),
            Some(Entry::Field(text)) => text,
            Some(Entry::File(_)) => "[object File]".into(),
        }
    }
}

/// A media type of a header: `parseMIMEType`.
struct Media {
    essence: String,
    parameters: Vec<(String, String)>,
}

impl Media {
    /// `extractMimeType`: the last of a header that can be read.
    fn of_header(header: &str) -> Option<Self> {
        let mut is_quoted = false;
        let mut is_escaped = false;
        let parts = header.split(|next: char| {
            let was_escaped = std::mem::replace(&mut is_escaped, is_quoted && next == '\\');
            if was_escaped {
                is_escaped = false;
            } else if next == '"' {
                is_quoted = !is_quoted;
            }
            next == ',' && !is_quoted
        });
        let read = parts.filter_map(Self::read);
        read.filter(|media| media.essence != "*/*").last()
    }

    fn read(text: &str) -> Option<Self> {
        let text = text.trim_matches(is_space);
        let (kind, mut rest) = text.split_at_checked(text.find(';').unwrap_or(text.len()))?;
        let (kind, of) = kind.split_once('/')?;
        let of = of.trim_end_matches(is_space);
        if !is_token(kind) || !is_token(of) {
            return None;
        }
        let mut media = Self {
            essence: format!("{kind}/{of}").to_ascii_lowercase(),
            parameters: Vec::new(),
        };
        while let Some(next) = rest.strip_prefix(';') {
            let next = next.trim_start_matches(is_space);
            let end = next.find([';', '=']).unwrap_or(next.len());
            let name = next[..end].to_ascii_lowercase();
            rest = &next[end..];
            let Some(given) = rest.strip_prefix('=') else {
                continue;
            };
            let value = if let Some(quoted) = given.strip_prefix('"') {
                let (value, after) = unquoted(quoted);
                rest = &after[after.find(';').unwrap_or(after.len())..];
                value
            } else {
                let end = given.find(';').unwrap_or(given.len());
                rest = &given[end..];
                let value = given[..end].trim_end_matches(is_space);
                if value.is_empty() {
                    continue;
                }
                value.to_owned()
            };
            let is_known = media.parameter(&name).is_some();
            if is_token(&name) && value.chars().all(is_quotable) && !is_known {
                media.parameters.push((name, value));
            }
        }
        Some(media)
    }

    fn parameter(&self, name: &str) -> Option<&str> {
        let mut known = self.parameters.iter();
        let found = known.find(|(known, _)| known == name);
        found.map(|(_, value)| value.as_str())
    }
}

/// What a quoted text says after its first quote, and what follows its last.
fn unquoted(text: &str) -> (String, &str) {
    let mut value = String::new();
    let mut chars = text.chars();
    while let Some(next) = chars.next() {
        match next {
            '"' => break,
            '\\' => value.push(chars.next().unwrap_or('\\')),
            next => value.push(next),
        }
    }
    (value, chars.as_str())
}

fn is_space(next: char) -> bool {
    matches!(next, '\t' | '\n' | '\r' | ' ')
}

fn is_quotable(next: char) -> bool {
    matches!(next, '\t' | ' '..='~' | '\u{80}'..='\u{ff}')
}

/// `HTTP_TOKEN_CODEPOINTS`
fn is_token(text: &str) -> bool {
    let is_one = |byte: u8| byte.is_ascii_alphanumeric() || b"!#$%&'*+-.^_|~".contains(&byte);
    !text.is_empty() && text.bytes().all(is_one)
}

/// `isToken` of a header of a part, which is another set.
fn is_word(byte: u8) -> bool {
    byte.is_ascii_graphic() && !b"()<>@,;:\\\"/[]?=".contains(&byte)
}

fn is_blank(byte: u8) -> bool {
    matches!(byte, b' ' | b'\t')
}

fn is_within_line(byte: u8) -> bool {
    !matches!(byte, b'\r' | b'\n')
}

/// Where a reader is in a body.
struct Cursor<'a> {
    of: &'a [u8],
    at: usize,
}

impl<'a> Cursor<'a> {
    fn rest(&self) -> &'a [u8] {
        self.of.get(self.at..).unwrap_or_default()
    }

    fn skip(&mut self, text: &[u8]) -> Option<()> {
        self.rest().starts_with(text).then(|| self.at += text.len())
    }

    fn end_line(&mut self) -> Option<()> {
        self.skip(b"\r\n")
    }

    fn take(&mut self, is_one: impl Fn(u8) -> bool) -> &'a [u8] {
        let rest = self.rest();
        let length = rest.iter().position(|byte| !is_one(*byte));
        let taken = &rest[..length.unwrap_or(rest.len())];
        self.at += taken.len();
        taken
    }
}

fn find(within: &[u8], sought: &[u8]) -> Option<usize> {
    let first = *sought.first()?;
    let mut from = 0;
    while let Some(at) = within[from..].iter().position(|byte| *byte == first) {
        let at = from + at;
        if within[at..].starts_with(sought) {
            return Some(at);
        }
        from = at + 1;
    }
    None
}

/// `multipartFormDataParser`. What comes before the first boundary and after the last is let go. The inner None is for
/// headers and fields of more than `most` bytes, and none of what is over that was copied.
fn parts<'a>(boundary: &[u8], body: &'a [u8], most: usize) -> Option<Option<Vec<Part<'a>>>> {
    let mut read = Cursor {
        of: body,
        at: find(body, boundary)?,
    };
    let (mut parts, mut left) = (Vec::new(), most);
    loop {
        read.skip(boundary)?;
        if read.rest().starts_with(b"--") {
            return Some(Some(parts));
        }
        read.end_line()?;
        // An empty line ends the headers, whatever they say.
        let said = find(read.rest(), b"\r\n\r\n").unwrap_or(read.rest().len());
        let Some(after) = left.checked_sub(said) else {
            return Some(None);
        };
        left = after;
        let (name, file, kind) = headers(&mut read)?;
        read.end_line()?;
        // The text of the boundary ends a part wherever it is, and a line and two dashes come before it.
        let length = find(read.rest(), &boundary[2..])?.saturating_sub(4);
        let bytes = &read.rest()[..length];
        read.at += length;
        read.end_line()?;
        if file.is_none() {
            let Some(after) = left.checked_sub(length) else {
                return Some(None);
            };
            left = after;
        }
        parts.push(Part {
            name,
            file,
            kind,
            bytes,
        });
    }
}

/// The name of a part, that of its file, and what it says it is.
type Said<'a> = (String, Option<String>, Option<&'a [u8]>);

/// `parseMultipartFormDataHeaders`
fn headers<'a>(read: &mut Cursor<'a>) -> Option<Said<'a>> {
    let (mut named, mut kind) = (None, None);
    while !read.rest().starts_with(b"\r\n") {
        let name = read.take(|byte| is_within_line(byte) && byte != b':');
        let name = String::from_utf8_lossy(name);
        let name = name.trim_matches([' ', '\t']);
        is_token(name).then_some(())?;
        read.skip(b":")?;
        read.take(is_blank);
        if name.eq_ignore_ascii_case("content-disposition") {
            named = Some(disposition(read)?);
        } else {
            let value = read.take(is_within_line).trim_ascii_end();
            if name.eq_ignore_ascii_case("content-transfer-encoding") && value == b"base64" {
                return None;
            }
            if name.eq_ignore_ascii_case("content-type") {
                kind = Some(value);
            }
        }
        read.end_line()?;
    }
    let (name, file) = named?;
    Some((name, file, kind))
}

fn disposition(read: &mut Cursor<'_>) -> Option<(String, Option<String>)> {
    let kind = read.take(is_word);
    kind.eq_ignore_ascii_case(b"form-data").then_some(())?;
    let (mut name, mut file, mut is_extended) = (None, None, false);
    while !read.rest().is_empty() && !read.rest().starts_with(b"\r\n") {
        let Some(said) = attribute(read)? else {
            break;
        };
        match said.name.as_str() {
            "name" => name = Some(said.value),
            // The extended form of a file's name wins, wherever it is.
            "filename" if said.is_extended || !is_extended => {
                file = Some(said.value);
                is_extended |= said.is_extended;
            }
            _ => {}
        }
    }
    Some((name?, file))
}

struct Attribute {
    name: String,
    value: String,
    is_extended: bool,
}

/// `parseContentDispositionAttribute`. The inner none ends the list, the outer refuses the body.
fn attribute(read: &mut Cursor<'_>) -> Option<Option<Attribute>> {
    let _ = read.skip(b";");
    read.take(is_blank);
    let name = read.take(|byte| is_word(byte) && byte != b'*');
    if name.is_empty() {
        return Some(None);
    }
    let name = String::from_utf8_lossy(name).to_ascii_lowercase();
    let is_extended = read.skip(b"*").is_some();
    if read.skip(b"=").is_none() {
        return Some(None);
    }
    read.take(is_blank);
    // Its decoder drops a byte order mark.
    let text = |bytes: &[u8]| {
        let text = String::from_utf8_lossy(bytes);
        text.strip_prefix('\u{feff}').unwrap_or(&text).to_owned()
    };
    let value = if is_extended {
        let value = read.take(|byte| is_within_line(byte) && byte != b' ' && byte != b';');
        let charset = value.get(..5)?;
        charset.eq_ignore_ascii_case(b"utf-8").then_some(())?;
        coerce::decode_uri_component(&text(value.get(7..).unwrap_or_default()))?
    } else if read.skip(b"\"").is_some() {
        let value = read.take(|byte| is_within_line(byte) && byte != b'"');
        read.skip(b"\"")?;
        let value = text(value).replace("%0A", "\n").replace("%0a", "\n");
        let value = value.replace("%0D", "\r").replace("%0d", "\r");
        value.replace("%22", "\"")
    } else {
        text(read.take(is_word))
    };
    Some(Some(Attribute {
        name,
        value,
        is_extended,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    const TYPE: &str = "multipart/form-data; boundary=x-1";

    fn form(body: &str) -> Option<Form<'_>> {
        Form::read(TYPE, body.as_bytes())
    }

    fn part(headers: &str, text: &str) -> String {
        format!("--x-1\r\n{headers}\r\n\r\n{text}\r\n--x-1--\r\n")
    }

    #[test]
    fn a_form_is_read_as_a_browser_sends_it() {
        let body = concat!(
            "--x-1\r\nContent-Disposition: form-data; name=\"file\"; filename=\"a%22b.csv\"\r\n",
            "Content-Type: text/csv\r\n\r\n\u{feff}sellerSku\r\nA,1\r\n",
            "--x-1\r\ncontent-disposition: form-data; name=note\r\n\r\n\u{feff} hi\r\n",
            "--x-1\r\ncontent-disposition: form-data; name=\"note\"\r\n\r\nagain\r\n",
            "--x-1--",
        );
        let form = form(body).unwrap();
        let Some(Entry::File(file)) = form.get("file") else {
            panic!();
        };
        assert_eq!(file.name, "a\"b.csv");
        assert_eq!(file.whole_text(), Some("sellerSku\r\nA,1"));
        assert_eq!(file.text(), "sellerSku\r\nA,1");
        assert_eq!(form.get("note"), Some(Entry::Field("\u{feff} hi".into())));
        assert_eq!(form.names().collect::<Vec<_>>(), ["file", "note", "note"]);
        assert_eq!(form.files(), 1);
        assert_eq!(form.get("other"), None);
        assert_eq!(form.text("file"), "[object File]");
        assert_eq!(form.text("other"), "");
    }

    #[test]
    fn a_file_that_is_no_text_is_told_apart() {
        let mut body = part("Content-Disposition: form-data; name=a; filename=b", "é").into_bytes();
        let at = find(&body, "é".as_bytes()).unwrap();
        body[at] = b'x';
        let form = Form::read(TYPE, &body).unwrap();
        let Some(Entry::File(file)) = form.get("a") else {
            panic!();
        };
        assert_eq!(file.text(), "x\u{fffd}");
        assert_eq!(file.whole_text(), None);
    }

    /// As Node 24.22 answers `File.type` for each.
    #[test]
    fn a_file_is_what_its_part_says_it_is() {
        let named = "Content-Disposition: form-data; name=a; filename=b";
        for (said, kind) in [
            (
                "\r\nContent-Type: IMAGE/JPEG; q=\"A\"",
                "image/jpeg; q=\"a\"",
            ),
            ("\r\ncontent-type:  image/png \t", "image/png"),
            ("\r\nContent-Type: a\r\nContent-Type: b", "b"),
            ("\r\nContent-Type: image/\u{e9}", ""),
            ("\r\nContent-Type: a\tb", ""),
            ("\r\nContent-Type:", ""),
            ("", "text/plain"),
        ] {
            let body = part(&format!("{named}{said}"), "1");
            let form = form(&body).unwrap();
            let mut all = form.all("a");
            let Some(Entry::File(file)) = all.next() else {
                panic!("{said:?}");
            };
            assert_eq!(file.kind(), kind, "{said:?}");
            assert_eq!(all.next(), None);
        }
    }

    #[test]
    fn a_file_has_the_name_its_part_says_best() {
        for (said, name) in [
            ("filename=\"\"", Some("")),
            ("filename=a.csv", Some("a.csv")),
            ("filename=\"a%0Ab%0dc%2\"", Some("a\nb\rc%2")),
            (
                "filename*=UTF-8''%C3%A9.csv; filename=\"e.csv\"",
                Some("é.csv"),
            ),
            (
                "filename=\"e.csv\"; filename*=utf-8''%C3%A9.csv",
                Some("é.csv"),
            ),
            ("filenames=\"e.csv\"", None),
        ] {
            let headers = format!("Content-Disposition: form-data; name=\"file\"; {said}");
            let body = part(&headers, "");
            let form = form(&body).unwrap();
            let told = match form.get("file").unwrap() {
                Entry::File(file) => Some(file.name),
                Entry::Field(_) => None,
            };
            assert_eq!(told, name, "{said}");
        }
    }

    #[test]
    fn a_body_that_is_not_the_form_it_says_is_refused() {
        let named = "Content-Disposition: form-data; name=\"a\"";
        assert!(form(&part(named, "1")).is_some());
        assert!(form(&format!("before {}after", part(named, "1"))).is_some());
        for body in [
            String::new(),
            "--x-1".into(),
            "--x-1\n".into(),
            part("Content-Type: text/plain", "1"),
            part("Content-Disposition: attachment; name=\"a\"", "1"),
            part("Content-Disposition: form-data", "1"),
            part("Content-Disposition: form-data; name=\"a", "1"),
            part("Content-Disposition: form-data; name=\"a\"; =b", "1"),
            part(
                "Content-Disposition: form-data; name=\"a\"; filename*=latin1''a",
                "1",
            ),
            part(&format!("{named}\r\nno header"), "1"),
            part(
                &format!("{named}\r\nContent-Transfer-Encoding: base64"),
                "MQ==",
            ),
            part(named, "the text x-1 of the boundary"),
            format!("--x-1\r\n{named}\r\n\r\n1\r\n"),
            format!("--x-1\r\n{named}\r\n\r\n1\r\n--x-1"),
        ] {
            assert!(form(&body).is_none(), "{body:?}");
        }
    }

    #[test]
    fn a_form_says_no_more_beside_its_files_than_it_may() {
        let field = "Content-Disposition: form-data; name=a";
        let file = format!("{field}; filename=b");
        let is_within = |body: &str, most: usize| {
            Form::read_within(TYPE, body.as_bytes(), most).map(|form| form.is_some())
        };
        for (headers, most) in [(field, field.len() + 3), (&*file, file.len())] {
            let one = part(headers, "123");
            assert_eq!(is_within(&one, most), Some(true), "{headers}");
            assert_eq!(is_within(&one, most - 1), Some(false), "{headers}");
        }
        let many = format!("--x-1\r\n{file}\r\n\r\n\r\n").repeat(3) + "--x-1--";
        assert_eq!(is_within(&many, 3 * file.len()), Some(true));
        assert_eq!(is_within(&many, 3 * file.len() - 1), Some(false));
        assert_eq!(is_within("--x-1\r\nno header", 100), None);
    }

    #[test]
    fn the_boundary_is_read_from_the_content_type() {
        let body = part("Content-Disposition: form-data; name=a", "1");
        let is_read = |kind: &str| Form::read(kind, body.as_bytes()).is_some();
        for kind in [
            TYPE,
            "Multipart/Form-Data;boundary=x-1",
            " multipart/form-data ; charset=utf-8; Boundary=\"x-1\" ; boundary=other",
            "multipart/form-data; boundary=\"x\\-1\"",
            "multipart/form-data; q; boundary=; boundary=x-1",
            "multipart/form-data; q=\"a;b,c\"; boundary=x-1",
            "text/plain, multipart/form-data; boundary=x-1, x",
        ] {
            assert!(is_read(kind), "{kind}");
        }
        for kind in [
            "",
            "multipart/form-data",
            "multipart/form-data; boundary=x-2",
            "multipart/form-data x; boundary=x-1",
            "multipart/form-data; boundary=x-1, text/plain",
            "text/multipart/form-data; boundary=x-1",
        ] {
            assert!(!is_read(kind), "{kind}");
        }
    }
}
