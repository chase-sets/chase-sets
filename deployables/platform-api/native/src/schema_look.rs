//! `chase-sets-platform-api schema-look before|after <file>`: what the native schema bootstrap would find in every
//! database, beside the TypeScript bootstrap that still does the work. It changes nothing, and nothing depends on it:
//! `deployables/platform-api/src/native-schema-look.ts` runs it and goes on whatever it says. The log can be public,
//! so a line names databases, migrations and SQLSTATEs, and never an address.

use crate::config::{PLATFORM_CONTROL, database_address};
use chase_sets_schema_bootstrap::{Failure, Found, Schema, look};
use std::{
    fs,
    time::{Duration, Instant},
};
use tokio::time::timeout;

/// The argument that asks for this in place of the host.
pub const COMMAND: &str = "schema-look";
/// The deployment script finds the lines by this, and the problems by [`PROBLEM`].
const MARK: &str = "[native-schema-look]";
const PROBLEM: &str = "problem:";
/// What the file calls the platform's own database.
const CONTROL_IN_FILE: &str = "platform-control";

const PATIENCE: Duration = Duration::from_secs(5);
/// For all databases. The caller waits a little longer than this.
const LONGEST: Duration = Duration::from_secs(20);
const NAMES: usize = 20;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum Moment {
    /// The bootstrap has not begun, so a database may lack migrations.
    Before,
    /// It is done, so none may.
    After,
}

impl Moment {
    fn of(name: &str) -> Option<Self> {
        match name {
            "before" => Some(Self::Before),
            "after" => Some(Self::After),
            _ => None,
        }
    }

    fn name(self) -> &'static str {
        match self {
            Self::Before => "before",
            Self::After => "after",
        }
    }
}

pub(crate) fn names(all: &[String]) -> String {
    let first = all[..all.len().min(NAMES)].join(", ");
    match all.len().saturating_sub(NAMES) {
        0 => first,
        more => format!("{first} and {more} more"),
    }
}

/// The lines about one database, and whether each is a problem.
fn told(moment: Moment, answer: Result<Found, Failure>) -> Vec<(bool, String)> {
    let found = match answer {
        Ok(found) => found,
        Err(failure) => return vec![(true, format!("{failure}."))],
    };
    let Found {
        database,
        missing,
        needs_typescript,
        unknown,
    } = found;
    let mut lines = Vec::new();
    if !missing.is_empty() {
        let line = format!("{database} lacks {}: {}.", missing.len(), names(&missing));
        lines.push((moment == Moment::After, line));
    }
    if !needs_typescript.is_empty() {
        let line = format!(
            "{database} is not empty, and the native bootstrap would leave it to TypeScript because of {}.",
            names(&needs_typescript)
        );
        lines.push((true, line));
    }
    if !unknown.is_empty() {
        let line = format!(
            "{database} has {} that the file does not: {}.",
            unknown.len(),
            names(&unknown)
        );
        lines.push((false, line));
    }
    lines
}

/// The schema that was exported with this release, or a sentence that says why there is none.
pub(crate) fn schema_in(file: &str) -> Result<Schema, String> {
    let text = fs::read_to_string(file)
        .map_err(|error| format!("the schema file cannot be read: {}.", error.kind()))?;
    Schema::read(&text).map_err(|error| format!("{error}."))
}

/// A database of the file, by the name the settings have for it.
pub(crate) fn known_as(database: &str) -> &str {
    match database {
        CONTROL_IN_FILE => PLATFORM_CONTROL,
        context => context,
    }
}

/// The address of a database by the name the file has for it.
pub(crate) fn address_of(
    setting: &impl Fn(&str) -> Option<String>,
    database: &str,
) -> Option<String> {
    database_address(setting, known_as(database))
}

/// Whether every database could be read and had nothing to complain of. `arguments` are those after [`COMMAND`].
pub async fn run(
    arguments: &[String],
    setting: impl Fn(&str) -> Option<String>,
    say: impl Fn(String),
) -> bool {
    let [moment, file] = arguments else {
        say(format!(
            "{MARK} {PROBLEM} usage: {COMMAND} before|after <file>"
        ));
        return false;
    };
    let Some(moment) = Moment::of(moment) else {
        say(format!(
            "{MARK} {PROBLEM} the moment is before or after, not something else"
        ));
        return false;
    };
    let when = moment.name();
    let problem = |line: &str| say(format!("{MARK} {when} {PROBLEM} {line}"));
    let schema = match schema_in(file) {
        Ok(schema) => schema,
        Err(why) => {
            problem(&why);
            return false;
        }
    };

    let started = Instant::now();
    let databases = schema.contexts.len() + 1;
    let mut asked = 0;
    let mut lacking = 0;
    let mut problems = 0;
    let url_of = |name: &str| address_of(&setting, name);
    let looked = look(&schema, url_of, PATIENCE, |answer| {
        asked += 1;
        lacking += usize::from(answer.as_ref().is_ok_and(|found| !found.missing.is_empty()));
        for (is_problem, line) in told(moment, answer) {
            if is_problem {
                problems += 1;
                problem(&line);
            } else {
                say(format!("{MARK} {when} {line}"));
            }
        }
    });
    if timeout(LONGEST, looked).await.is_err() {
        problems += 1;
        problem(&format!(
            "no answer from every database within {} seconds.",
            LONGEST.as_secs()
        ));
    }
    say(format!(
        "{MARK} {when} done: {asked} of {databases} databases asked in {} ms, {lacking} lack migrations, {problems} problems.",
        started.elapsed().as_millis()
    ));
    problems == 0
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;

    fn found(missing: &[&str], needs_typescript: &[&str], unknown: &[&str]) -> Found {
        let names = |ids: &[&str]| ids.iter().map(|id| (*id).to_owned()).collect();
        Found {
            database: "cards".to_owned(),
            missing: names(missing),
            needs_typescript: names(needs_typescript),
            unknown: names(unknown),
        }
    }

    #[test]
    fn a_missing_migration_is_a_problem_only_after_the_bootstrap() {
        let lacks = |moment| told(moment, Ok(found(&["a", "b"], &[], &[])));
        assert_eq!(
            lacks(Moment::Before),
            [(false, "cards lacks 2: a, b.".to_owned())]
        );
        assert_eq!(
            lacks(Moment::After),
            [(true, "cards lacks 2: a, b.".to_owned())]
        );
        assert!(told(Moment::After, Ok(found(&[], &[], &[]))).is_empty());
    }

    #[test]
    fn what_only_typescript_can_do_is_a_problem_and_what_the_file_does_not_know_is_not() {
        let lines = told(Moment::Before, Ok(found(&["a"], &["a"], &["z"])));
        let problems: Vec<_> = lines.iter().map(|(is_problem, _)| *is_problem).collect();
        assert_eq!(problems, [false, true, false]);
        assert!(lines[1].1.contains("TypeScript because of a."));
        assert_eq!(lines[2].1, "cards has 1 that the file does not: z.");
    }

    #[test]
    fn a_long_list_is_cut() {
        let ids: Vec<_> = (0..23).map(|at| at.to_string()).collect();
        assert!(names(&ids).ends_with("18, 19 and 3 more"));
        assert_eq!(names(&ids[..2]), "0, 1");
    }

    #[tokio::test]
    async fn a_file_that_is_not_there_or_not_whole_is_a_problem() {
        let lines = RefCell::new(Vec::new());
        let said = async |arguments: &[&str]| {
            let arguments: Vec<_> = arguments
                .iter()
                .map(|argument| (*argument).to_owned())
                .collect();
            let is_fine = run(&arguments, |_| None, |line| lines.borrow_mut().push(line)).await;
            (is_fine, lines.take())
        };
        for arguments in [&[][..], &["later", "x"], &["before", "no such file"]] {
            let (is_fine, lines) = said(arguments).await;
            assert!(!is_fine);
            assert_eq!(lines.len(), 1);
            assert!(lines[0].starts_with(MARK) && lines[0].contains(PROBLEM));
        }
        let manifest = concat!(env!("CARGO_MANIFEST_DIR"), "/Cargo.toml");
        let (is_fine, lines) = said(&["after", manifest]).await;
        assert!(!is_fine);
        assert!(
            lines[0].starts_with("[native-schema-look] after problem: the schema file is not one")
        );
    }
}
