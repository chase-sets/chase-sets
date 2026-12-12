use chase_sets_discovery_search_paging::lexical::SearchRow;
use postgres_types::Type;

use crate::items::{ItemCell, ItemRowError};

pub(super) type Column = (&'static str, Type, bool);

/// A fixed read's result schema, checked against the prepared statement
/// before reading any rows. A valid empty result therefore cannot be confused
/// with a result that was empty and had the wrong columns.
pub struct PreparedRows<R> {
    columns: Box<[Column]>,
    project: fn(SearchRow) -> Result<R, ItemRowError>,
}

impl<R> PreparedRows<R> {
    /// Bind one caller-owned result layout to the actual prepared metadata.
    /// This only validates and decodes data; it cannot prepare or execute SQL.
    pub fn new<'a>(
        layout: impl IntoIterator<Item = Column>,
        columns: impl IntoIterator<Item = (&'a str, &'a Type)>,
        project: fn(SearchRow) -> Result<R, ItemRowError>,
    ) -> Result<Self, ItemRowError> {
        let mut described = columns.into_iter();
        let columns = layout.into_iter().collect::<Box<[_]>>();
        for (index, (name, ty, _)) in columns.iter().enumerate() {
            let (actual_name, actual_type) = described.next().ok_or(ItemRowError::Width)?;
            if actual_name != *name || actual_type != ty {
                return Err(ItemRowError::Column { index });
            }
        }
        if described.next().is_some() {
            return Err(ItemRowError::Width);
        }
        Ok(Self { columns, project })
    }

    /// The cells must be from this same prepared statement, in driver column
    /// order. Use the driver's nullable binary value getter.
    pub fn decode<E>(
        &self,
        mut get: impl FnMut(usize) -> Result<Option<ItemCell>, E>,
    ) -> Result<R, ItemRowError> {
        let row = self
            .columns
            .iter()
            .enumerate()
            .map(|(index, (name, _, nullable))| {
                let cell = get(index).map_err(|_| ItemRowError::Value { index })?;
                let value = match cell {
                    Some(cell) => cell.into_value(),
                    None if *nullable => serde_json::Value::Null,
                    None => return Err(ItemRowError::Value { index }),
                };
                Ok(((*name).into(), value))
            })
            .collect::<Result<_, _>>()?;
        (self.project)(row)
    }

    /// Return the complete typed result or one error, never a partial page.
    pub fn decode_all<T, E>(
        &self,
        rows: impl IntoIterator<Item = T>,
        mut get: impl FnMut(&T, usize) -> Result<Option<ItemCell>, E>,
    ) -> Result<Vec<R>, ItemRowError> {
        rows.into_iter()
            .map(|row| self.decode(|index| get(&row, index)))
            .collect()
    }
}
