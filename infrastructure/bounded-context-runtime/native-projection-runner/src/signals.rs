//! What a runner counts and times for its host's metrics, by the names and the labels that the
//! incumbent gives them. Nobody hears of it in a process that watches nothing, as in a test or in
//! another host that runs the same code. A label says what kind of thing happened. It never names a
//! person, an account or a job. A promotion's scope names the provider's set.
use std::{sync::OnceLock, time::Duration};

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
        count("a_test_total", &[("result", "failed")]);
        took("a_test_ms", Duration::from_millis(7), &[]);
        let told = TOLD.lock().unwrap();
        let mine: Vec<_> = told.iter().filter(|line| line.contains("a_test")).collect();
        assert_eq!(
            mine,
            [r#"a_test_total [("result", "failed")]"#, "a_test_ms 7 []"]
        );
    }
}
