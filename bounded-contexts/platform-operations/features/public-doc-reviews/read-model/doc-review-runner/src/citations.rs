//! The help articles that cite platform policies, read from the generated
//! contract the incumbent imports (`publicHelpArticlePolicyCitations` in
//! `contracts/public-docs/generated/help-article-policy-citations.ts`). The
//! file is compiled into this crate, so a regenerated list ships with the next
//! build exactly as it does for the incumbent. Its literal is read with a
//! small JavaScript literal reader (arrays, objects with identifier or quoted
//! keys, single- or double-quoted strings, trailing commas); anything else is
//! refused and the member stalls rather than guess.
use std::sync::LazyLock;

const SOURCE: &str = include_str!(
    "../../../../../../../contracts/public-docs/generated/help-article-policy-citations.ts"
);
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
    Text(String),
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
        Some((_, Literal::Text(s))) => Ok(s.clone()),
        _ => Err("article field"),
    };
    let cited_policies = match fields.iter().find(|(k, _)| k == "citedPolicies") {
        Some((_, Literal::List(items))) => items
            .iter()
            .map(|p| match p {
                Literal::Text(s) => Ok(s.clone()),
                _ => Err("cited policy"),
            })
            .collect::<Result<_, _>>()?,
        _ => return Err("cited policies"),
    };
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
            Some(q @ ('"' | '\'')) => self.string(q).map(Literal::Text),
            _ => Err("value"),
        }
    }

    fn key(&mut self) -> Result<String, &'static str> {
        self.skip_space();
        match self.peek() {
            Some(q @ ('"' | '\'')) => self.string(q),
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

    fn string(&mut self, quote: char) -> Result<String, &'static str> {
        self.at += 1;
        let mut out = String::new();
        let mut chars = self.text[self.at..].char_indices();
        while let Some((i, c)) = chars.next() {
            match c {
                c if c == quote => {
                    self.at += i + 1;
                    return Ok(out);
                }
                '\n' | '\r' => return Err("string line"),
                '\\' => {
                    let (_, e) = chars.next().ok_or("escape")?;
                    match e {
                        '\\' | '\'' | '"' | '/' => out.push(e),
                        'n' => out.push('\n'),
                        't' => out.push('\t'),
                        'r' => out.push('\r'),
                        'b' => out.push('\u{8}'),
                        'f' => out.push('\u{c}'),
                        // Prettier keeps JSON.stringify's escapes; a lone
                        // surrogate is not text this port can hold.
                        'u' => {
                            let hex: String = (0..4)
                                .map(|_| chars.next().map(|(_, h)| h))
                                .collect::<Option<_>>()
                                .ok_or("unicode escape")?;
                            let unit =
                                u32::from_str_radix(&hex, 16).map_err(|_| "unicode escape")?;
                            out.push(char::from_u32(unit).ok_or("surrogate")?);
                        }
                        _ => return Err("escape"),
                    }
                }
                c => out.push(c),
            }
        }
        Err("string end")
    }
}
