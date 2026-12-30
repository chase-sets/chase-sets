//! A sweep's place in a list that is longer than one pass, in `support_sweep_positions`
//! (`serveSupportSweepPage`). The incumbent keeps it there too, so a job that changes runtime
//! goes on where the other one stopped.
use super::TextBind;
use chase_sets_projection_runner::postgres::{Error, Handler};
use tokio_postgres::Row;

/// `readSupportSweepPosition`
pub(crate) const READ: &str = "SELECT after_at::text AS after_at, after_id
     FROM support_sweep_positions
     WHERE sweep_name = $1";
/// `saveSupportSweepPosition`
pub(crate) const SAVE: &str =
    "INSERT INTO support_sweep_positions (sweep_name, after_at, after_id, updated_at)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (sweep_name) DO UPDATE SET
       after_at = EXCLUDED.after_at,
       after_id = EXCLUDED.after_id,
       updated_at = EXCLUDED.updated_at";
pub(crate) const FORGET: &str = "DELETE FROM support_sweep_positions WHERE sweep_name = $1";

/// What a list is ordered by: a time as PostgreSQL writes it, to the microsecond, and then an id.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Place {
    pub at: String,
    pub id: String,
}

impl Place {
    /// That of a listed row, which names it `sweep_at` and `sweep_id`.
    pub fn of(row: &Row) -> Result<Self, Error> {
        let text = |name: &str| row.try_get(name).map_err(|_| Error::State);
        Ok(Self {
            at: text("sweep_at")?,
            id: text("sweep_id")?,
        })
    }
}

/// One page of a sweep's list.
pub struct Page<T> {
    /// Whether the last pass left a place.
    placed: bool,
    pub rows: Vec<T>,
}

/// The page behind the place the last pass left, or the first one when nothing is behind it.
pub async fn page<T>(
    handler: &Handler<'_>,
    sweep: &str,
    list: impl AsyncFn(Option<&Place>) -> Result<Vec<T>, Error>,
) -> Result<Page<T>, Error> {
    let read = handler.prepare(READ).await?;
    let place = match handler.query(&read, &[&sweep]).await?.first() {
        None => None,
        Some(row) => {
            let text = |at: usize| row.try_get(at).map_err(|_| Error::State);
            Some(Place {
                at: text(0)?,
                id: text(1)?,
            })
        }
    };
    let mut rows = list(place.as_ref()).await?;
    if place.is_some() && rows.is_empty() {
        rows = list(None).await?;
    }
    Ok(Page {
        placed: place.is_some(),
        rows,
    })
}

/// Where the next pass goes on.
#[derive(Debug, PartialEq, Eq)]
pub enum Next<'a> {
    /// Where this one did.
    Same,
    /// From the front of the list.
    Front,
    After(&'a Place),
}

impl<T> Page<T> {
    /// Where the next pass goes on once this one has served the first `served` rows. The incumbent
    /// always serves its whole page; one that is cut short goes on behind the last row it served.
    pub fn next<'a>(&'a self, served: usize, limit: i64, place: fn(&T) -> &Place) -> Next<'a> {
        let last = self.rows[..served].last();
        let full = i64::try_from(self.rows.len()).is_ok_and(|rows| rows >= limit);
        match last {
            Some(last) if full || served < self.rows.len() => Next::After(place(last)),
            None if !self.rows.is_empty() => Next::Same,
            _ if self.placed => Next::Front,
            _ => Next::Same,
        }
    }
}

/// Stores where the next pass goes on.
pub async fn go_on(
    handler: &Handler<'_>,
    sweep: &str,
    next: &Next<'_>,
    now: &str,
) -> Result<(), Error> {
    match next {
        Next::Same => {}
        Next::Front => {
            let forget = handler.prepare(FORGET).await?;
            handler.execute(&forget, &[&sweep]).await?;
        }
        Next::After(Place { at, id }) => {
            let save = handler.prepare(SAVE).await?;
            let (at, now) = (TextBind(Some(at)), TextBind(Some(now)));
            handler.execute(&save, &[&sweep, &at, id, &now]).await?;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_place_is_kept_as_the_incumbent_keeps_it() {
        let source = include_str!("../../../sweep-position.ts").replace("\r\n", "\n");
        for sql in [READ, SAVE, FORGET] {
            assert_eq!(source.matches(&format!("`{sql}`")).count(), 1, "{sql}");
        }
        let (_, serve) = source
            .split_once("  const after = await readSupportSweepPosition(db, params.sweep);\n")
            .unwrap();
        assert_eq!(
            serve,
            "  let rows = await params.list(after);
  if (after && rows.length === 0) rows = await params.list(null);
  for (const row of rows) await params.serve(row);
  const last = rows.length >= params.limit ? rows.at(-1) : undefined;
  if (last || after)
    await saveSupportSweepPosition(
      db,
      params.sweep,
      last ? { at: last.sweep_at, id: last.sweep_id } : null,
      params.now,
    );
}
"
        );
    }

    #[test]
    fn the_next_pass_goes_on_behind_the_last_row_served() {
        let place = |id: &str| Place {
            at: "2026-12-01 00:00:00.000001+00".into(),
            id: id.into(),
        };
        let page = |placed: bool, rows: &[&str]| Page {
            placed,
            rows: rows.iter().map(|id| place(id)).collect(),
        };
        let own: fn(&Place) -> &Place = |place| place;
        for placed in [false, true] {
            // Full, and one that was cut short, full or not.
            let full = page(placed, &["a", "b"]);
            assert_eq!(full.next(2, 2, own), Next::After(&place("b")));
            assert_eq!(full.next(1, 2, own), Next::After(&place("a")));
            assert_eq!(full.next(1, 3, own), Next::After(&place("a")));
            assert_eq!(full.next(0, 2, own), Next::Same);
            // The end of the list.
            let end = if placed { Next::Front } else { Next::Same };
            assert_eq!(full.next(2, 3, own), end);
            assert_eq!(page(placed, &[]).next(0, 2, own), end);
        }
    }
}
