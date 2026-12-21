//! The help articles that cite platform policies, read from the generated
//! contract the incumbent imports (`publicHelpArticlePolicyCitations` in
//! `contracts/public-docs/generated/help-article-policy-citations.ts`). The
//! help article generator mirrors that file byte for byte into
//! `src/help-article-policy-citations.txt`, which is compiled into this crate,
//! so a regenerated list ships with the next build exactly as it does for the
//! incumbent, and the host image needs nothing outside the crate. Its literal
//! is read with a small JavaScript literal reader (arrays, objects with
//! identifier or quoted keys, single- or double-quoted strings, trailing
//! commas); anything else is refused and the member stalls rather than guess.
//!
//! A string is JavaScript's UTF-16 text. A `\u` escape of a surrogate pair is
//! its character. A lone surrogate, which `JSON.stringify` escapes, cannot be
//! Rust text: in an article's texts it is U+FFFD, the bytes node-postgres
//! sends for it, and a cited policy holding one is dropped, since no stored
//! policy key (jsonb refuses lone surrogates) can equal it by `===`.
use std::sync::LazyLock;

const SOURCE: &str = include_str!("help-article-policy-citations.txt");
const BINDING: &str = "export const publicHelpArticlePolicyCitations = ";
const SUFFIX: &str = " as const satisfies readonly PublicHelpArticlePolicyCitation[];";

/// One cited article, as the incumbent's handler reads it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Article {
    pub slug: String,
    pub locale: String,
    pub title: String,
    pub href: String,
    pub cited_policies: Vec<String>,
}

static ARTICLES: LazyLock<Result<Vec<Article>, &'static str>> = LazyLock::new(|| read(SOURCE));

/// The compiled citation list, in the contract's order.
pub fn articles() -> Result<&'static [Article], &'static str> {
    ARTICLES.as_deref().map_err(|e| *e)
}

#[derive(Debug, Clone, PartialEq)]
pub(crate) enum Literal {
    /// The text with any lone surrogate as U+FFFD, and whether it had one.
    Text(String, bool),
    List(Vec<Literal>),
    Record(Vec<(String, Literal)>),
}

pub(crate) fn read(source: &str) -> Result<Vec<Article>, &'static str> {
    let start = source.find(BINDING).ok_or("binding")? + BINDING.len();
    let mut reader = Reader {
        text: &source[start..],
        at: 0,
    };
    let value = reader.value()?;
    if !reader.text[reader.at..].trim_end().eq(SUFFIX) {
        return Err("suffix");
    }
    let Literal::List(items) = value else {
        return Err("list");
    };
    items.into_iter().map(article).collect()
}

fn article(item: Literal) -> Result<Article, &'static str> {
    let Literal::Record(fields) = item else {
        return Err("article");
    };
    let text = |name: &str| match fields.iter().find(|(k, _)| k == name) {
        Some((_, Literal::Text(s, _))) => Ok(s.clone()),
        _ => Err("article field"),
    };
    let mut cited_policies = Vec::new();
    match fields.iter().find(|(k, _)| k == "citedPolicies") {
        Some((_, Literal::List(items))) => {
            for p in items {
                match p {
                    Literal::Text(s, false) => cited_policies.push(s.clone()),
                    Literal::Text(_, true) => {}
                    _ => return Err("cited policy"),
                }
            }
        }
        _ => return Err("cited policies"),
    }
    // A field the incumbent does not read would still be a contract change
    // worth reviewing, so only the five known fields are accepted.
    if fields.len() != 5 {
        return Err("article fields");
    }
    Ok(Article {
        slug: text("slug")?,
        locale: text("locale")?,
        title: text("title")?,
        href: text("href")?,
        cited_policies,
    })
}

struct Reader<'a> {
    text: &'a str,
    at: usize,
}

impl Reader<'_> {
    fn skip_space(&mut self) {
        let rest = &self.text[self.at..];
        self.at += rest.len() - rest.trim_start().len();
    }

    fn peek(&self) -> Option<char> {
        self.text[self.at..].chars().next()
    }

    fn eat(&mut self, c: char) -> bool {
        self.skip_space();
        if self.peek() == Some(c) {
            self.at += c.len_utf8();
            true
        } else {
            false
        }
    }

    fn value(&mut self) -> Result<Literal, &'static str> {
        self.skip_space();
        match self.peek() {
            Some('[') => {
                self.at += 1;
                let mut items = Vec::new();
                loop {
                    if self.eat(']') {
                        return Ok(Literal::List(items));
                    }
                    items.push(self.value()?);
                    if !self.eat(',') {
                        return if self.eat(']') {
                            Ok(Literal::List(items))
                        } else {
                            Err("list end")
                        };
                    }
                }
            }
            Some('{') => {
                self.at += 1;
                let mut fields: Vec<(String, Literal)> = Vec::new();
                loop {
                    if self.eat('}') {
                        return Ok(Literal::Record(fields));
                    }
                    let key = self.key()?;
                    if !self.eat(':') {
                        return Err("colon");
                    }
                    let value = self.value()?;
                    if fields.iter().any(|(k, _)| *k == key) {
                        return Err("repeated key");
                    }
                    fields.push((key, value));
                    if !self.eat(',') {
                        return if self.eat('}') {
                            Ok(Literal::Record(fields))
                        } else {
                            Err("record end")
                        };
                    }
                }
            }
            Some(q @ ('"' | '\'')) => self.string(q).map(|(s, lone)| Literal::Text(s, lone)),
            _ => Err("value"),
        }
    }

    fn key(&mut self) -> Result<String, &'static str> {
        self.skip_space();
        match self.peek() {
            Some(q @ ('"' | '\'')) => self.string(q).map(|(s, _)| s),
            _ => {
                let rest = &self.text[self.at..];
                let len = rest
                    .find(|c: char| !(c.is_ascii_alphanumeric() || c == '_' || c == '$'))
                    .unwrap_or(rest.len());
                if len == 0 || rest.starts_with(|c: char| c.is_ascii_digit()) {
                    return Err("key");
                }
                self.at += len;
                Ok(rest[..len].to_owned())
            }
        }
    }

    /// A quoted string as its UTF-16 code units, decoded: surrogate pairs to
    /// their character, a lone surrogate to U+FFFD with the flag set.
    fn string(&mut self, quote: char) -> Result<(String, bool), &'static str> {
        self.at += 1;
        let mut units: Vec<u16> = Vec::new();
        fn push(units: &mut Vec<u16>, c: char) {
            units.extend_from_slice(c.encode_utf16(&mut [0; 2]));
        }
        let mut chars = self.text[self.at..].char_indices();
        while let Some((i, c)) = chars.next() {
            match c {
                c if c == quote => {
                    self.at += i + 1;
                    let mut lone = false;
                    let text = char::decode_utf16(units.iter().copied())
                        .map(|unit| {
                            unit.unwrap_or_else(|_| {
                                lone = true;
                                char::REPLACEMENT_CHARACTER
                            })
                        })
                        .collect();
                    return Ok((text, lone));
                }
                '\n' | '\r' => return Err("string line"),
                '\\' => {
                    let (_, e) = chars.next().ok_or("escape")?;
                    match e {
                        '\\' | '\'' | '"' | '/' => push(&mut units, e),
                        'n' => push(&mut units, '\n'),
                        't' => push(&mut units, '\t'),
                        'r' => push(&mut units, '\r'),
                        'b' => push(&mut units, '\u{8}'),
                        'f' => push(&mut units, '\u{c}'),
                        // Prettier keeps JSON.stringify's escapes, one UTF-16
                        // code unit each.
                        'u' => {
                            let hex: String = (0..4)
                                .map(|_| chars.next().map(|(_, h)| h))
                                .collect::<Option<_>>()
                                .ok_or("unicode escape")?;
                            if !hex.bytes().all(|b| b.is_ascii_hexdigit()) {
                                return Err("unicode escape");
                            }
                            units
                                .push(u16::from_str_radix(&hex, 16).map_err(|_| "unicode escape")?);
                        }
                        _ => return Err("escape"),
                    }
                }
                c => push(&mut units, c),
            }
        }
        Err("string end")
    }
}
