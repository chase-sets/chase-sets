#[derive(Debug, PartialEq, Eq)]
pub struct StoredJobEvent<T> {
    pub sequence: i32,
    pub event_name: String,
    pub snapshot: T,
    pub created_at: String,
}

/// The owning context supplies a read capability for its registered job table
/// and decodes the stored JSON snapshot and timestamp. This opens no connection.
pub trait ReadEventPage: Send {
    type Snapshot: Send;
    type Error: Send;

    /// Execute the fixed statement with exactly these text and integer bindings.
    fn select_event_page(
        &mut self,
        statement: &str,
        job_id: &str,
        after_sequence: i32,
    ) -> impl Future<Output = Result<Vec<StoredJobEvent<Self::Snapshot>>, Self::Error>> + Send;
}

#[derive(Debug, PartialEq, Eq)]
pub struct InvalidEventTable;

#[derive(Debug, PartialEq, Eq)]
pub enum EventHistoryError<E> {
    CursorOutOfRange,
    Read(E),
    InvalidPage,
}

pub struct EventHistory {
    statement: String,
}

const PAGE_LIMIT: usize = 100;

impl EventHistory {
    /// Build once from the context's table declaration, never from a request.
    pub fn new(events_table: &str) -> Result<Self, InvalidEventTable> {
        if events_table.len() > 63
            || !events_table
                .as_bytes()
                .first()
                .is_some_and(u8::is_ascii_lowercase)
            || !events_table
                .bytes()
                .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'_')
        {
            return Err(InvalidEventTable);
        }
        Ok(Self {
            statement: format!(
                "SELECT sequence, event_name, snapshot, created_at
                 FROM {events_table}
                 WHERE job_id = $1
                   AND sequence > $2
                 ORDER BY sequence ASC
                 LIMIT {PAGE_LIMIT}"
            ),
        })
    }

    /// The caller authorizes the job before requesting its stored events.
    /// Preserve an out-of-range resume as a failure, not an empty or reset page.
    pub async fn list<R: ReadEventPage>(
        &self,
        reader: &mut R,
        job_id: &str,
        after_sequence: u64,
    ) -> Result<Vec<StoredJobEvent<R::Snapshot>>, EventHistoryError<R::Error>> {
        let cursor =
            i32::try_from(after_sequence).map_err(|_| EventHistoryError::CursorOutOfRange)?;
        let rows = reader
            .select_event_page(&self.statement, job_id, cursor)
            .await
            .map_err(EventHistoryError::Read)?;
        let mut previous = cursor;
        if rows.len() > PAGE_LIMIT
            || rows.iter().any(|row| {
                let out_of_order = row.sequence <= previous;
                previous = row.sequence;
                out_of_order
            })
        {
            return Err(EventHistoryError::InvalidPage);
        }
        Ok(rows)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::task::{Context, Poll, Waker};

    type Row = StoredJobEvent<String>;
    struct Reader {
        result: Option<Result<Vec<Row>, &'static str>>,
        calls: Vec<(String, String, i32)>,
    }

    impl ReadEventPage for Reader {
        type Snapshot = String;
        type Error = &'static str;

        async fn select_event_page(
            &mut self,
            statement: &str,
            job_id: &str,
            after_sequence: i32,
        ) -> Result<Vec<Row>, Self::Error> {
            self.calls
                .push((statement.into(), job_id.into(), after_sequence));
            self.result.take().expect("one fixed query per page")
        }
    }

    fn ready<T>(future: impl Future<Output = T>) -> T {
        match std::pin::pin!(future).poll(&mut Context::from_waker(Waker::noop())) {
            Poll::Ready(output) => output,
            Poll::Pending => panic!("recording reader must not block"),
        }
    }

    fn row(sequence: i32) -> Row {
        StoredJobEvent {
            sequence,
            event_name: "status".into(),
            snapshot: format!(r#"{{"completed":{sequence}}}"#),
            created_at: "2026-12-02T12:00:00.000Z".into(),
        }
    }

    const TABLE: &str = "discovery_google_shopping_sync_job_events";

    #[test]
    fn reads_one_ordered_page_with_fixed_sql_and_literal_job_binding() {
        let history = EventHistory::new(TABLE).unwrap();
        let mut reader = Reader {
            result: Some(Ok(vec![row(4), row(6)])),
            calls: Vec::new(),
        };
        let job = "job'with-quote";
        assert_eq!(
            ready(history.list(&mut reader, job, 3)),
            Ok(vec![row(4), row(6)])
        );
        let [(statement, query_job, sequence)] = reader.calls.as_slice() else {
            panic!("expected exactly one read");
        };
        assert_eq!((query_job.as_str(), *sequence), (job, 3));
        assert_eq!(
            statement.split_whitespace().collect::<Vec<_>>().join(" "),
            "SELECT sequence, event_name, snapshot, created_at FROM discovery_google_shopping_sync_job_events WHERE job_id = $1 AND sequence > $2 ORDER BY sequence ASC LIMIT 100"
        );
    }

    #[test]
    fn refuses_a_cursor_beyond_postgres_integer_without_resetting_or_querying() {
        let history = EventHistory::new(TABLE).unwrap();
        let mut reader = Reader {
            result: Some(Ok(vec![])),
            calls: Vec::new(),
        };
        let max = i32::MAX as u64;
        assert_eq!(
            ready(history.list(&mut reader, "job", max + 1)),
            Err(EventHistoryError::CursorOutOfRange)
        );
        assert!(reader.calls.is_empty());
        assert_eq!(ready(history.list(&mut reader, "job", max)), Ok(vec![]));
        assert_eq!(reader.calls[0].2, i32::MAX);
    }

    #[test]
    fn rejects_stale_duplicate_unsorted_or_oversized_pages_and_preserves_read_errors() {
        let history = EventHistory::new(TABLE).unwrap();
        for rows in [
            vec![row(3)],
            vec![row(4), row(4)],
            vec![row(5), row(4)],
            (4..105).map(row).collect(),
        ] {
            let mut reader = Reader {
                result: Some(Ok(rows)),
                calls: Vec::new(),
            };
            assert_eq!(
                ready(history.list(&mut reader, "job", 3)),
                Err(EventHistoryError::InvalidPage)
            );
        }
        let mut reader = Reader {
            result: Some(Err("read-refused")),
            calls: Vec::new(),
        };
        assert_eq!(
            ready(history.list(&mut reader, "job", 3)),
            Err(EventHistoryError::Read("read-refused"))
        );
    }

    #[test]
    fn table_at_composition_is_an_unquoted_unqualified_postgres_identifier() {
        for table in ["", "Other", "x.y", "x;stuff", "x y", &"x".repeat(64)] {
            assert!(matches!(EventHistory::new(table), Err(InvalidEventTable)));
        }
        assert!(EventHistory::new(&"x".repeat(63)).is_ok());
    }
}
