//! Writing one value to every row of a part, such as a blueprint's schema to each of its
//! cards, in pages. What is written is kept with the event's cascade cursor, so an event
//! with more rows than a pass has time for goes on in the next one, and its checkpoint
//! stays before it until every row is done.
use super::{Cursor, Error, Handler};
use std::time::{Duration, Instant};
use tokio_postgres::types::Type;

/// How many rows one statement is given, how many of them count as one of the cascade
/// budget, and how long a transaction begins further statements.
const ROWS: usize = 500;
const COUNTED: usize = 100;
const TIME: Duration = Duration::from_secs(10);

/// The two statements of a table that is written in pages.
pub struct Pages {
    /// The ids of part `$1` after the id `$2`, in their order.
    pub ids: &'static str,
    /// Writes the value `$3`, a text or NULL, to those of the rows `$1` that are in part
    /// `$2` and hold another.
    pub write: &'static str,
}

/// A part's id, and the value each of its rows is to hold.
pub type Part = (String, Option<String>);

/// Writes `parts`, or as many of their rows as this transaction may. It is the handler's
/// one cascade site. A projection needs `Cascades::Bounded`, of whose budget every 100
/// rows, changed or not, take one: a pass that is cut reports no more than the budget,
/// which the worker knows the group by.
///
/// Outside a shared page a transaction writes at least one statement's rows before it
/// looks at the time, so a slow read of the ids cannot keep the cursor where it is.
///
/// A kept cursor holds only for the same parts with the same values. Where another event
/// has changed them since, as before an operator's retry, the pages start again.
pub async fn rewrite(
    handler: &mut Handler<'_>,
    pages: &Pages,
    parts: &[Part],
) -> Result<(), Error> {
    let cursor = handler.next_cursor().await?;
    if cursor.completed {
        return Ok(());
    }
    let print = fingerprint(parts);
    let (start, mut after) = cursor
        .id
        .and_then(|id| resumed(&id, print))
        .unwrap_or_default();
    let ids = handler.prepare(pages.ids).await?;
    let write = handler.prepare(pages.write).await?;
    if *ids.params() != [Type::TEXT, Type::TEXT]
        || *write.params() != [Type::TEXT_ARRAY, Type::TEXT, Type::TEXT]
    {
        return Err(Error::State);
    }
    let began = Instant::now();
    let mut written = 0;
    for (at, (part, value)) in parts.iter().enumerate().skip(start) {
        let rows = handler.query(&ids, &[part, &after]).await?;
        let rows = rows.iter().map(|row| row.try_get(0));
        let rows: Vec<String> = rows.collect::<Result<_, _>>().map_err(|_| Error::State)?;
        for chunk in rows.chunks(ROWS) {
            let count = u32::try_from(chunk.len().div_ceil(COUNTED)).map_err(|_| Error::State)?;
            let room = handler.allowance().unwrap_or(0);
            if room < written + count || (written > 0 && began.elapsed() >= TIME) {
                let left = Cursor {
                    id: Some(format!("{print:016x}.{at}.{after}")),
                    completed: false,
                };
                return handler.save_cursor(left, written).await;
            }
            handler.execute(&write, &[&chunk, part, value]).await?;
            written += count;
            after = chunk.last().cloned().unwrap_or_default();
        }
        after = String::new();
    }
    let done = Cursor {
        id: None,
        completed: true,
    };
    handler.save_cursor(done, written).await
}

/// The part and the last id a cursor names, if it was kept for the same parts.
fn resumed(cursor: &str, print: u64) -> Option<(usize, String)> {
    let mut fields = cursor.splitn(3, '.');
    let kept = u64::from_str_radix(fields.next()?, 16).ok()?;
    let part = fields.next()?.parse().ok()?;
    let after = fields.next()?.to_owned();
    (kept == print).then_some((part, after))
}

/// FNV-1a over every part's id and value, each with its length.
fn fingerprint(parts: &[Part]) -> u64 {
    let mut hash = 0xcbf2_9ce4_8422_2325_u64;
    let mut add = |bytes: &[u8]| {
        for byte in bytes {
            hash = (hash ^ u64::from(*byte)).wrapping_mul(0x0100_0000_01b3);
        }
    };
    for (part, value) in parts {
        for text in [Some(part), value.as_ref()] {
            add(&text
                .map_or(u64::MAX, |text| text.len() as u64)
                .to_le_bytes());
            add(text.map_or(&[][..], |text| text.as_bytes()));
        }
    }
    hash
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_cursor_holds_only_for_the_same_parts_and_values() {
        let part = |id: &str, value: Option<&str>| (id.to_owned(), value.map(str::to_owned));
        let parts = [part("bp_a", Some("{}")), part("bp_b", None)];
        let print = fingerprint(&parts);
        let kept = format!("{print:016x}.1.itm_1.2");
        assert_eq!(resumed(&kept, print), Some((1, "itm_1.2".to_owned())));
        for other in [
            vec![part("bp_a", Some("{}"))],
            vec![part("bp_a", Some("{} ")), part("bp_b", None)],
            vec![part("bp_a", Some("{}")), part("bp_b", Some(""))],
            vec![part("bp_b", None), part("bp_a", Some("{}"))],
            vec![part("bp_", Some("a{}")), part("bp_b", None)],
        ] {
            assert_eq!(resumed(&kept, fingerprint(&other)), None);
        }
        for malformed in ["", "itm_1", "0.x.itm_1"] {
            assert_eq!(resumed(malformed, print), None);
        }
    }

    /// The runners that use this have passes of 40 s.
    #[test]
    fn a_transaction_leaves_a_statement_its_whole_time() {
        assert!(TIME + Duration::from_secs(30) <= Duration::from_secs(40));
    }
}
