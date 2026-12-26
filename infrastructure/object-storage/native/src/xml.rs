//! The small documents S3 answers with. What a reply never holds (a comment,
//! CDATA, a doctype, an entity of its own) is refused rather than skipped, so a
//! document is either understood whole or not at all.

/// Two more than a report of deleted keys needs.
const DEPTH: usize = 5;

#[derive(Debug, PartialEq, Eq)]
pub struct Element {
    /// As written, with any prefix.
    pub name: String,
    /// Its own text, without that of its children.
    pub text: String,
    pub children: Vec<Element>,
}

impl Element {
    /// The text of its one child of this name. None for no such child, and for
    /// two of them.
    pub fn only(&self, name: &str) -> Option<&str> {
        let mut named = self.children.iter().filter(|child| child.name == name);
        match (named.next(), named.next()) {
            (Some(child), None) if child.children.is_empty() => Some(&child.text),
            _ => None,
        }
    }
}

pub fn parse(text: &str) -> Option<Element> {
    let mut reader = Reader(text);
    if reader.take("<?xml ") {
        reader.until("?>")?;
    }
    reader.space();
    let root = reader.element(DEPTH)?;
    reader.space();
    reader.0.is_empty().then_some(root)
}

/// What is left to read.
struct Reader<'a>(&'a str);

impl<'a> Reader<'a> {
    fn take(&mut self, start: &str) -> bool {
        let rest = self.0.strip_prefix(start);
        self.0 = rest.unwrap_or(self.0);
        rest.is_some()
    }

    fn space(&mut self) -> bool {
        let rest = self.0.trim_start_matches([' ', '\t', '\r', '\n']);
        let any = rest.len() < self.0.len();
        self.0 = rest;
        any
    }

    fn until(&mut self, end: &str) -> Option<&'a str> {
        let (before, rest) = self.0.split_once(end)?;
        self.0 = rest;
        Some(before)
    }

    fn name(&mut self) -> Option<&'a str> {
        let end = self
            .0
            .find(|c: char| !(c.is_ascii_alphanumeric() || "_-.:".contains(c)))?;
        let (name, rest) = self.0.split_at(end);
        self.0 = rest;
        name.starts_with(|c: char| c.is_ascii_alphabetic() || c == '_')
            .then_some(name)
    }

    fn element(&mut self, depth: usize) -> Option<Element> {
        if depth == 0 || !self.take("<") {
            return None;
        }
        let name = self.name()?;
        let mut element = Element {
            name: name.to_owned(),
            text: String::new(),
            children: Vec::new(),
        };
        loop {
            let apart = self.space();
            if self.take("/>") {
                return Some(element);
            }
            if self.take(">") {
                break;
            }
            if !apart {
                return None;
            }
            self.attribute()?;
        }
        loop {
            let (text, _) = self.0.split_once('<')?;
            element.text.push_str(&unescaped(text)?);
            self.0 = &self.0[text.len()..];
            if self.take("</") {
                let ends = self.name()? == name;
                self.space();
                return (ends && self.take(">")).then_some(element);
            }
            element.children.push(self.element(depth - 1)?);
        }
    }

    /// Read over: no attribute of a reply says anything a caller needs.
    fn attribute(&mut self) -> Option<()> {
        self.name()?;
        self.space();
        if !self.take("=") {
            return None;
        }
        self.space();
        let quote = ["\"", "'"].into_iter().find(|quote| self.take(quote))?;
        (!self.until(quote)?.contains('<')).then_some(())
    }
}

fn unescaped(text: &str) -> Option<String> {
    let mut out = String::new();
    let mut rest = text;
    while let Some((before, after)) = rest.split_once('&') {
        let (entity, after) = after.split_once(';')?;
        out.push_str(before);
        out.push(match entity {
            "amp" => '&',
            "lt" => '<',
            "gt" => '>',
            "quot" => '"',
            "apos" => '\'',
            _ => character(entity.strip_prefix('#')?)?,
        });
        rest = after;
    }
    out.push_str(rest);
    Some(out)
}

fn character(digits: &str) -> Option<char> {
    let (digits, radix) = match digits.strip_prefix('x') {
        Some(digits) => (digits, 16),
        None => (digits, 10),
    };
    // `from_str_radix` takes a sign.
    let plain = digits.bytes().all(|b| b.is_ascii_alphanumeric());
    let code = u32::from_str_radix(digits, radix).ok()?;
    char::from_u32(code).filter(|c| plain && *c != '\0')
}
