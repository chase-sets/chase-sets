//! Apply a single handler pass. The caller owns the transaction, claim and
//! cursor store; a partial pass commits progress but must not mark the event
//! applied. Any error requires rollback, including malformed target rows.
use serde::de::DeserializeOwned;
use serde_json::{Value, json};

use crate::{DecodeError, Plan, Refresh, document::ItemRow};
use cascade::Shown;

mod cascade;
mod lists;
mod mirrors;
pub mod rebuild;
mod refresh;
mod slice;
mod sql;
#[cfg(test)]
mod tests;

#[derive(Debug, PartialEq)]
pub enum Error<E> {
    Port(E),
    InvalidRow,
    InvalidNumber,
    Content(DecodeError),
    Document(DecodeError),
}

named_row! {
    pub struct Reply {
        pub rows: Vec<Value>,
        pub count: usize,
    }
}

named_row! {
    #[derive(Default)]
    pub struct Cursor {
        #[serde(rename = "cursorId")]
        pub cursor_id: Option<String>,
        pub completed: bool,
        /// Whether an earlier transaction of this event has saved the cursor.
        #[serde(default)]
        pub started: bool,
    }
}

pub const BUDGET: usize = 500;

pub trait Transaction {
    type Error;
    /// Text timestamps use the incumbent driver's millisecond precision.
    /// Arrays are text[] binds; JSONB casts receive serialized text.
    fn query(&mut self, sql: &'static str, binds: &[Value]) -> Result<Reply, Self::Error>;
    /// `query` for a write whose answer decides nothing, so the caller may send it with
    /// the next statement that has one. Nothing may overtake it.
    fn write(&mut self, sql: &'static str, binds: &[Value]) -> Result<(), Self::Error> {
        self.query(sql, binds).map(drop)
    }
    /// One bounded site per fan-out event. Persist in the same transaction
    /// under (checkpoint key, event id, site ordinal).
    fn load_cursor(&mut self) -> Result<Cursor, Self::Error>;
    fn save_cursor(&mut self, cursor: Cursor, refreshed: usize) -> Result<(), Self::Error>;
    /// Fan-out items this transaction may refresh. A chunk that does not fit is
    /// left whole for a later transaction, so chunk boundaries never move.
    fn allowance(&mut self) -> Result<usize, Self::Error> {
        Ok(BUDGET)
    }
    /// Whether a fan-out may read and write its items together, and pass over
    /// them all when its event changes nothing they show. The default sends the
    /// incumbent's statements, item by item, for a caller that compares them.
    fn in_slices(&self) -> bool {
        false
    }
    /// Only used for a missing contained item with no source timestamp.
    fn now(&mut self) -> Result<String, Self::Error>;
}

type Applied<T, R = ()> = Result<R, Error<<T as Transaction>::Error>>;

struct Pass<'a, T> {
    tx: &'a mut T,
    aliases: bool,
}

#[derive(Debug, PartialEq)]
pub enum Outcome {
    Complete,
    Partial { refreshed: usize },
}

pub fn apply<T: Transaction>(tx: &mut T, plan: &Plan, aliases: bool) -> Applied<T, Outcome> {
    apply_in_run(tx, plan, aliases, Turn::default())
}

/// What a fact does of its item's refresh, when the same transaction applies other facts
/// of that item right before or after it (see `run`).
#[derive(Clone, Copy, Debug, Default)]
pub struct Turn {
    /// First refresh the item as the facts before this one left it: this fact replaces
    /// something they wrote, which would then never be judged.
    pub settles: bool,
    /// Leave the item's own refresh to the next fact. What the item is contained in is
    /// still refreshed, because its lines keep this fact's time.
    pub leaves: bool,
    /// Leave all its items to a later fact, which is stored and refreshes them too.
    pub passes_on: bool,
}

pub fn apply_in_run<T: Transaction>(
    tx: &mut T,
    plan: &Plan,
    aliases: bool,
    turn: Turn,
) -> Applied<T, Outcome> {
    let mut pass = Pass { tx, aliases };
    if turn.settles {
        pass.refresh(&plan.id, false)?;
    }
    let shown = match turn.passes_on {
        true => Shown::Nowhere,
        false => pass.shown(plan)?,
    };
    let lists = pass.tx.in_slices() && plan.write.is_of_lists();
    pass.mutate(plan)?;
    match plan.refresh() {
        Refresh::None => (),
        Refresh::Item if turn.leaves => (),
        Refresh::ItemAndContainingProducts if turn.leaves => pass.refold(&plan.id)?,
        Refresh::Item => pass.refresh(&plan.id, false)?,
        Refresh::ItemAndContainingProducts => pass.refresh(&plan.id, true)?,
        scope if lists => return pass.relist(scope, &plan.id, shown),
        scope => return pass.cascade(scope, &plan.id, shown),
    }
    Ok(Outcome::Complete)
}

impl<T: Transaction> Pass<'_, T> {
    fn query(&mut self, sql: &'static str, binds: &[Value]) -> Applied<T, Reply> {
        self.tx.query(sql, binds).map_err(Error::Port)
    }

    /// A write whose answer decides nothing.
    fn send(&mut self, sql: &'static str, binds: &[Value]) -> Applied<T> {
        self.tx.write(sql, binds).map_err(Error::Port)
    }

    fn rows<R: DeserializeOwned>(&mut self, sql: &'static str, key: Value) -> Applied<T, Vec<R>> {
        self.query(sql, &[key])?
            .rows
            .into_iter()
            .map(|v| serde_json::from_value(v).map_err(|_| Error::InvalidRow))
            .collect()
    }

    fn item(&mut self, id: &str) -> Applied<T, Option<ItemRow>> {
        Ok(self.rows(sql::ITEM, json!(id))?.pop())
    }
}
