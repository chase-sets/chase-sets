//! The little XML that eBay's result files need (`parseXml`): elements and their text. A
//! document type, which could declare entities, is not read.
use chase_sets_projection_runner::js;

/// The most elements within each other, with the document itself.
const DEEPEST: usize = 64;

#[derive(Debug, Default, PartialEq, Eq)]
pub(crate) struct Element {
    /// Without its namespace prefix.
    pub name: String,
    pub text: String,
    pub children: Vec<Element>,
}

impl Element {
    /// The text of the first child of this name. None for one that says nothing.
    pub fn child(&self, name: &str) -> Option<&str> {
        let child = self.children.iter().find(|child| child.name == name)?;
        Some(js::trim(&child.text)).filter(|text| !text.is_empty())
    }
}

/// The document's one element. None for what is no such document.
pub(crate) fn parse(source: &str) -> Option<Element> {
    // The document itself, and every element that is not closed yet.
    let mut open = vec![Element::default()];
    let mut rest = source;
    while !rest.is_empty() {
        let current = open.last_mut()?;
        if !rest.starts_with('<') {
            let (text, after) = rest.split_at(rest.find('<').unwrap_or(rest.len()));
            current.text.push_str(&decode(text));
            rest = after;
        } else if let Some((data, after)) = between(rest, "<![CDATA[", "]]>") {
            current.text.push_str(data);
            rest = after;
        } else if let Some((_, after)) =
            between(rest, "<!--", "-->").or_else(|| between(rest, "<?", "?>"))
        {
            rest = after;
        } else {
            let (tag, after) = tag(rest)?;
            if tag.closing {
                if open.len() == 1 || open.last()?.name != tag.name {
                    return None;
                }
                close(&mut open)?;
            } else {
                open.push(Element {
                    name: tag.name.to_owned(),
                    ..Element::default()
                });
                if tag.empty {
                    close(&mut open)?;
                } else if open.len() > DEEPEST {
                    return None;
                }
            }
            rest = after;
        }
    }
    let document = open.pop().filter(|_| open.is_empty())?;
    let [root] = <[Element; 1]>::try_from(document.children).ok()?;
    Some(root)
}

fn close(open: &mut Vec<Element>) -> Option<()> {
    let done = open.pop()?;
    open.last_mut()?.children.push(done);
    Some(())
}

/// What stands between two marks at the start of a text, and what follows them.
fn between<'a>(text: &'a str, from: &str, to: &str) -> Option<(&'a str, &'a str)> {
    text.strip_prefix(from)?.split_once(to)
}

struct Tag<'a> {
    name: &'a str,
    closing: bool,
    empty: bool,
}

fn tag(text: &str) -> Option<(Tag<'_>, &str)> {
    let text = text.strip_prefix('<')?;
    let (closing, text) = match text.strip_prefix('/') {
        Some(text) => (true, text),
        None => (false, text),
    };
    let named = |c: char| c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | ':' | '-');
    let (name, rest) = text.split_at(text.find(|c| !named(c))?);
    if !name.starts_with(|c: char| c.is_ascii_alphabetic() || c == '_') {
        return None;
    }
    let end = rest.find(['<', '>'])?;
    let after = rest[end..].strip_prefix('>')?;
    let (attributes, empty) = match rest[..end].strip_suffix('/') {
        Some(attributes) => (attributes, true),
        None => (&rest[..end], false),
    };
    if !attributes.is_empty() && !attributes.starts_with(js::is_whitespace) {
        return None;
    }
    let name = name.split_once(':').map_or(name, |(_, local)| local);
    let tag = Tag {
        name,
        closing,
        empty,
    };
    Some((tag, after))
}

/// A text with what its references name. One that is not known stays as it is, and one of no
/// character is left out.
pub(crate) fn decode(text: &str) -> String {
    let mut decoded = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(at) = rest.find('&') {
        let (before, reference) = rest.split_at(at);
        decoded.push_str(before);
        rest = match named(reference) {
            Some((character, after)) => {
                decoded.extend(character);
                after
            }
            None => {
                decoded.push('&');
                &reference[1..]
            }
        };
    }
    decoded.push_str(rest);
    decoded
}

/// What a reference at the start of a text names, and what follows it.
fn named(text: &str) -> Option<(Option<char>, &str)> {
    // The longest one that is known, with its ends: `&#1234567;`.
    let end = text.bytes().take(10).position(|byte| byte == b';')?;
    let coded = |digits: &str, radix: u32, most: usize| {
        let whole = (1..=most).contains(&digits.len())
            && digits.chars().all(|digit| digit.is_digit(radix));
        let code = whole.then(|| u32::from_str_radix(digits, radix).ok())??;
        Some(char::from_u32(code).filter(|character| *character != '\0'))
    };
    let character = match &text[1..end] {
        "amp" => Some('&'),
        "lt" => Some('<'),
        "gt" => Some('>'),
        "quot" => Some('"'),
        "apos" => Some('\''),
        name => match name.strip_prefix("#x") {
            Some(digits) => coded(digits, 16, 6)?,
            None => coded(name.strip_prefix('#')?, 10, 7)?,
        },
    };
    Some((character, &text[end + 1..]))
}
