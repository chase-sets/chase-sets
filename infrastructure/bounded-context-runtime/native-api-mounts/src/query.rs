//! A request's query as Hono reads it.

use crate::coerce;

#[derive(Clone, Debug, Eq, PartialEq)]
struct Pair {
    name: String,
    value: String,
}

/// The first value of a name counts. A name with no `=` has the empty text.
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub struct Query {
    raw: String,
    pairs: Vec<Pair>,
}

impl Query {
    pub fn parse(raw: Option<&str>) -> Self {
        let raw = raw.unwrap_or_default();
        let pairs = raw.split('&').filter_map(|pair| {
            let (name, value) = pair.split_once('=').unwrap_or((pair, ""));
            (!name.is_empty()).then(|| Pair {
                name: decoded(name),
                value: decoded(value),
            })
        });
        Self {
            raw: raw.to_owned(),
            pairs: pairs.collect(),
        }
    }

    /// The query as it was sent, for a route that does not read it as Hono does.
    pub fn raw(&self) -> &str {
        &self.raw
    }

    /// `c.req.query(name)`: the first one, by the decoded name alone.
    pub fn get(&self, name: &str) -> Option<&str> {
        self.all(name).next()
    }

    /// `c.req.queries(name)`: every value of a name, by the decoded name alone.
    pub fn all(&self, name: &str) -> impl Iterator<Item = &str> {
        let named = self.pairs.iter().filter(move |pair| pair.name == name);
        named.map(|pair| pair.value.as_str())
    }

    /// Whether `c.req.query()` has no name at all.
    pub fn is_empty(&self) -> bool {
        self.pairs.is_empty()
    }

    /// As a route sees it that takes the whole query at once. Hono reads both alike.
    pub fn decoded(&self, name: &str) -> Option<&str> {
        self.get(name)
    }

    /// The names such a route finds in it, for one that takes no name it does not know.
    pub fn names(&self) -> impl Iterator<Item = &str> {
        self.pairs.iter().map(|pair| pair.name.as_str())
    }

    /// Whether it has a value without a name, which only `new URL(c.req.url).searchParams` tells.
    pub fn has_nameless(&self) -> bool {
        self.raw.split('&').any(|pair| pair.starts_with('='))
    }
}

/// `_decodeURI`: a plus is a space, and an escape that means nothing stays as it is written.
fn decoded(text: &str) -> String {
    let text = text.replace('+', " ");
    if !text.contains('%') {
        return text;
    }
    if let Some(whole) = coerce::decode_uri_component(&text) {
        return whole;
    }
    let escape = |at: usize| {
        text.as_bytes()
            .get(at..at + 3)
            .is_some_and(|three| three[0] == b'%' && three[1..].iter().all(u8::is_ascii_hexdigit))
    };
    let mut out = String::with_capacity(text.len());
    let mut at = 0;
    while at < text.len() {
        let mut end = at;
        while escape(end) {
            end += 3;
        }
        if end > at {
            let run = &text[at..end];
            out.push_str(&coerce::decode_uri_component(run).unwrap_or_else(|| run.to_owned()));
        } else {
            let Some(next) = text[at..].chars().next() else {
                break;
            };
            out.push(next);
            end = at + next.len_utf8();
        }
        at = end;
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Each value is Hono 4.13.28's `c.req.query("a")` for the same query.
    #[test]
    fn reads_a_query_as_hono_does() {
        for (raw, value) in [
            ("a=1", Some("1")),
            ("b=2&a=1&a=3", Some("1")),
            ("a", Some("")),
            ("a&a=1", Some("")),
            ("a=", Some("")),
            ("", None),
            ("ab=1", None),
            ("=1", None),
            ("a=b=c", Some("b=c")),
            ("a=x+y%20z", Some("x y z")),
            ("a=%E2%82%AC", Some("\u{20ac}")),
            ("a=%E2%82", Some("%E2%82")),
            ("a=%41%zz%42", Some("A%zzB")),
            ("a=%ff%41", Some("%ff%41")),
            ("a=%", Some("%")),
            ("%61=1", Some("1")),
            ("%61=1&a=2", Some("1")),
            ("a=2&%61=1", Some("2")),
            ("%61&a=1", Some("")),
            ("a%=1&a=2", Some("2")),
        ] {
            assert_eq!(Query::parse(Some(raw)).get("a"), value, "{raw}");
        }
        assert_eq!(Query::parse(None).get("a"), None);
        assert_eq!(Query::parse(Some("a=%41+&&b")).raw(), "a=%41+&&b");
        // And `c.req.query().a`.
        let both = Query::parse(Some("%61=1&a=2"));
        assert_eq!((both.get("a"), both.decoded("a")), (Some("1"), Some("1")));
        assert_eq!(both.decoded("b"), None);
        // And `c.req.queries("a")`, which is undefined where nothing is found.
        assert_eq!(both.all("a").collect::<Vec<_>>(), ["1", "2"]);
        assert_eq!(both.all("b").count(), 0);
        // And `Object.keys(c.req.query())`, where a name is once.
        let names = Query::parse(Some("%61=1&&b&=2&c+d=%"));
        assert_eq!(names.names().collect::<Vec<_>>(), ["a", "b", "c d"]);
        // And whether `Object.keys(c.req.query())` has any.
        for (raw, empty) in [
            ("", true),
            ("&", true),
            ("=1", true),
            ("a", false),
            ("%=", false),
        ] {
            assert_eq!(Query::parse(Some(raw)).is_empty(), empty, "{raw}");
        }
        assert!(Query::parse(None).is_empty());
    }

    #[test]
    fn a_value_without_a_name_is_told() {
        for (raw, told) in [
            ("", false),
            ("&&", false),
            ("a=", false),
            ("a=1&=2", true),
            ("=", true),
        ] {
            assert_eq!(Query::parse(Some(raw)).has_nameless(), told, "{raw}");
        }
    }
}
