//! What a runner counts and times for its host's metrics, by the names and the labels that the
//! incumbent gives them. Nobody hears of it in a process that watches nothing, as in a test or in
//! another host that runs the same code. A label says what kind of thing happened. It never names a
//! person, an account or a job. A promotion's scope names the provider's set.
use std::{
    sync::OnceLock,
    time::{Duration, Instant},
};

pub type Labels<'a> = &'a [(&'static str, &'a str)];
pub type Count = fn(&'static str, Labels<'_>);
pub type Took = fn(&'static str, Duration, Labels<'_>);

static WATCHER: OnceLock<(Count, Took)> = OnceLock::new();

/// Calls these with each of them. A process has one watcher, the first.
pub fn watch(count: Count, took: Took) {
    let _ = WATCHER.set((count, took));
}

/// One more of what the counter `name` counts.
pub fn count(name: &'static str, labels: Labels<'_>) {
    if let Some((count, _)) = WATCHER.get() {
        count(name, labels);
    }
}

/// How long something took, for the histogram `name`.
pub fn took(name: &'static str, took: Duration, labels: Labels<'_>) {
    if let Some((_, watcher)) = WATCHER.get() {
        watcher(name, took, labels);
    }
}

/// One read of an event store or one append to it (`observeEventStoreOperation`), counted and timed
/// when it is over: as an error unless it is `done`, also where its pass ends first.
pub(crate) struct Operation {
    name: &'static str,
    began: Instant,
    is_ok: bool,
}

impl Operation {
    pub(crate) fn begin(name: &'static str) -> Self {
        Self {
            name,
            began: Instant::now(),
            is_ok: false,
        }
    }

    pub(crate) fn done(mut self) {
        self.is_ok = true;
    }
}

impl Drop for Operation {
    fn drop(&mut self) {
        let name = ("operation", self.name);
        let status = ("status", if self.is_ok { "ok" } else { "error" });
        count("chase_sets_event_store_operations_total", &[name, status]);
        let took_ms = "chase_sets_event_store_operation_duration_ms";
        took(took_ms, self.began.elapsed(), &[name]);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex;

    #[test]
    fn a_host_is_told_of_each_by_its_name_and_labels() {
        static TOLD: Mutex<Vec<String>> = Mutex::new(Vec::new());
        fn tell(line: String) {
            TOLD.lock().unwrap().push(line);
        }
        watch(
            |name, labels| tell(format!("{name} {labels:?}")),
            |name, took, labels| tell(format!("{name} {} {labels:?}", took.as_millis())),
        );
        Operation::begin("a_test_read").done();
        drop(Operation::begin("a_test_append"));
        count("a_test_total", &[("result", "failed")]);
        took("a_test_ms", Duration::from_millis(7), &[]);
        let told = TOLD.lock().unwrap();
        let mine: Vec<_> = told.iter().filter(|line| line.contains("a_test")).collect();
        let (stored, mine) = mine.split_at(4);
        let counted = |operation, status| {
            format!(
                "chase_sets_event_store_operations_total {:?}",
                [("operation", operation), ("status", status)]
            )
        };
        assert_eq!(*stored[0], counted("a_test_read", "ok"));
        assert!(stored[1].starts_with("chase_sets_event_store_operation_duration_ms "));
        assert!(stored[1].ends_with(r#" [("operation", "a_test_read")]"#));
        assert_eq!(*stored[2], counted("a_test_append", "error"));
        assert_eq!(
            mine,
            [r#"a_test_total [("result", "failed")]"#, "a_test_ms 7 []"]
        );
    }
}
