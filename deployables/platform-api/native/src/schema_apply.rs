//! `chase-sets-platform-api schema-apply <file>`: brings every database to the schema of this release. The TypeScript
//! bootstrap runs it where a setting asks for it (`deployables/platform-api/src/native-schema-look.ts`), and then goes
//! over all of them itself, so whatever this leaves undone is still done. The log can be public, so a marked line names
//! databases, migrations and SQLSTATEs, and never an address.

use crate::schema_look::{address_of, names, schema_in};
use chase_sets_schema_bootstrap::{Limits, Note, bootstrap};
use std::{
    cell::RefCell,
    time::{Duration, Instant},
};
use tokio::time::timeout;

/// The argument that asks for this in place of the host.
pub const COMMAND: &str = "schema-apply";
/// The deployment script finds the lines by this, and the problems by [`PROBLEM`].
const MARK: &str = "[native-schema-apply]";
const PROBLEM: &str = "problem:";
/// The context whose database has the lock of every schema bootstrap.
pub(crate) const LOCK_CONTEXT: &str = "auth";

/// For all databases. The TypeScript bootstrap needs the rest of the Job's time when this one gives up, and the caller
/// waits a little longer than this.
const LONGEST: Duration = Duration::from_secs(300);
/// Shorter than TypeScript's, which comes after it and waits for the same.
const LIMITS: Limits = Limits {
    lock_wait: Duration::from_secs(120),
    lock_answer: Duration::from_secs(15),
    table_lock: Duration::from_secs(5),
    retry_for: Duration::from_secs(120),
    // TypeScript logs them or tells which are left, right after this.
    log_tables: None,
};

/// Whether every database has the whole schema now. `arguments` are those after [`COMMAND`].
pub async fn run(
    arguments: &[String],
    setting: impl Fn(&str) -> Option<String>,
    say: impl Fn(String),
) -> bool {
    let problem = |line: &str| {
        say(format!("{MARK} {PROBLEM} {line}"));
        false
    };
    let [file] = arguments else {
        return problem(&format!("usage: {COMMAND} <file>"));
    };
    let schema = match schema_in(file) {
        Ok(schema) => schema,
        Err(why) => return problem(&why),
    };
    let Some(lock) = address_of(&setting, LOCK_CONTEXT) else {
        return problem(&format!("{LOCK_CONTEXT} has no database address."));
    };

    let started = Instant::now();
    let applied = RefCell::new(Vec::new());
    let note = |note: Note| {
        if let Note::Done {
            database,
            migrations,
            ..
        } = &note
            && !migrations.is_empty()
        {
            applied
                .borrow_mut()
                .push(format!("{database} ({})", names(migrations)));
        }
        if !matches!(note, Note::Unlogged { .. }) {
            say(note.to_string());
        }
    };
    let url_of = |name: &str| address_of(&setting, name);
    let work = bootstrap(&schema, &lock, url_of, &LIMITS, note);
    let why = match timeout(LONGEST, work).await {
        Ok(Ok(())) => None,
        Ok(Err(failure)) => Some(format!("{failure}.")),
        Err(_) => Some(format!("not done within {} seconds.", LONGEST.as_secs())),
    };
    let applied = applied.into_inner();
    let migrations = if applied.is_empty() {
        "none".to_owned()
    } else {
        applied.join(", ")
    };
    say(format!(
        "{MARK} {} after {} ms. New migrations: {migrations}.",
        if why.is_none() { "done" } else { "stopped" },
        started.elapsed().as_millis()
    ));
    why.is_none_or(|why| problem(&why))
}

#[cfg(test)]
mod tests {
    use super::*;

    async fn said(arguments: &[&str]) -> (bool, Vec<String>) {
        let lines = RefCell::new(Vec::new());
        let arguments: Vec<_> = arguments
            .iter()
            .map(|argument| (*argument).to_owned())
            .collect();
        let is_done = run(&arguments, |_| None, |line| lines.borrow_mut().push(line)).await;
        (is_done, lines.into_inner())
    }

    #[tokio::test]
    async fn a_file_that_is_not_there_or_not_whole_is_a_problem() {
        let manifest = concat!(env!("CARGO_MANIFEST_DIR"), "/Cargo.toml");
        for (arguments, why) in [
            (&[][..], "usage: schema-apply <file>"),
            (&["a", "b"], "usage: schema-apply <file>"),
            (&["no such file"], "the schema file cannot be read: "),
            (&[manifest], "the schema file is not one"),
        ] {
            let (is_done, lines) = said(arguments).await;
            assert!(!is_done);
            assert_eq!(lines.len(), 1);
            let expected = format!("[native-schema-apply] problem: {why}");
            assert!(lines[0].starts_with(&expected), "{}", lines[0]);
        }
    }

    #[test]
    fn the_lock_is_where_typescript_takes_it() {
        const POOLS: &str = include_str!("../../src/database-pools.ts");
        let named = format!("PLATFORM_SCHEMA_BOOTSTRAP_LOCK_CONTEXT = \"{LOCK_CONTEXT}\";");
        assert!(POOLS.contains(&named));
    }

    #[test]
    fn typescript_has_time_left_when_this_one_gives_up() {
        assert!(LIMITS.lock_wait + LIMITS.retry_for <= LONGEST);
    }
}
