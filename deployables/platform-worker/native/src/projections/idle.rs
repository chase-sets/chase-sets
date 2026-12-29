//! The idle check: once a second the worker asks what is stored of every hosted group
//! and where its sources' events end, in one read per context. The worker compares the
//! answer with each group's last confirmed pass and lets the unchanged ones rest. The
//! check runs beside the passes, holds no lease, and its failure is only an answer.
use chase_sets_projection_runner::postgres::idle::Reader;
use std::{future::Future, pin::Pin};

/// The lines read of each context.
pub struct Answer(pub Vec<Vec<String>>);

type Asked<'a> = Pin<Box<dyn Future<Output = Vec<String>> + 'a>>;

/// Every context's read, to run together. One that cannot be read answers
/// `unread <context>` alone.
pub fn asked<'a>(readers: &'a [Reader<'_>]) -> Vec<Asked<'a>> {
    readers
        .iter()
        .map(|reader| -> Asked<'a> {
            Box::pin(async move {
                reader
                    .read()
                    .await
                    .unwrap_or_else(|| vec![format!("unread {}", reader.context())])
            })
        })
        .collect()
}
