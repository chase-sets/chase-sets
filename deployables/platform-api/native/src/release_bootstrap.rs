//! `chase-sets-platform-api bootstrap <file>`: all that the Job which prepares a release does in the databases, without
//! TypeScript (`deployables/platform-api/src/bootstrap.ts`). The databases of a preview, every schema, what a release does
//! first in the platform's own database, and what every bootstrap makes sure of. The README says what it leaves out.
//!
//! The log can be public, so a line names databases, migrations and settings, and never what a setting says.

use crate::{
    config::{ENVIRONMENT, database_setting},
    preview_databases, release_start,
    schema_apply::LOCK_CONTEXT,
    schema_look::{address_of, known_as, schema_in},
    seed,
};
use chase_sets_schema_bootstrap::{Limits, LogTables, Note, bootstrap_then};
use std::{collections::BTreeMap, time::Instant};
use url::Url;

/// The argument that asks for this in place of the host.
pub const COMMAND: &str = "bootstrap";
const MARK: &str = "[bootstrap]";

/// Before the name of a setting: the same database without the transaction pool.
const DIRECT: &str = "BOOTSTRAP_";
/// Where DigitalOcean's managed databases answer directly, and where their transaction pools do.
const DIRECT_PORT: u16 = 25_060;
const POOL_PORT: u16 = 25_061;
/// Whether this release logs the tables that are still unlogged. The TypeScript bootstrap asks the same setting.
const LOG_TABLES: &str = "CHASE_SETS_LOG_PROJECTION_TABLES";

fn limits(setting: impl Fn(&str) -> Option<String>) -> Limits {
    Limits {
        log_tables: (setting(LOG_TABLES).as_deref() == Some("true"))
            .then_some(LogTables::IN_A_RELEASE),
        ..Limits::default()
    }
}

/// `selectSeedCommandDatabaseConfig`: the schema's lock belongs to a session, which a transaction pool does not keep. Puts
/// each database's direct address under its usual name.
fn select_direct<'a>(
    settings: &mut BTreeMap<String, String>,
    databases: impl Iterator<Item = &'a str>,
) -> Result<(), String> {
    let environment = settings.get(ENVIRONMENT).map(|name| name.trim());
    let is_managed = matches!(environment, Some("staging" | "production"));
    for database in databases {
        let name = database_setting(database);
        let direct = format!("{DIRECT}{name}");
        let url = [&direct, &name]
            .into_iter()
            .filter_map(|name| settings.get(name))
            .map(|url| url.trim())
            .find(|url| !url.is_empty());
        let url = url.ok_or_else(|| format!("neither {direct} nor {name} is set"))?;
        let parsed = Url::parse(url).ok();
        let is_direct = parsed.is_some_and(|parsed| {
            matches!(parsed.scheme(), "postgres" | "postgresql")
                && match parsed.port() {
                    Some(DIRECT_PORT) => true,
                    Some(POOL_PORT) => false,
                    _ => !is_managed,
                }
        });
        if !is_direct {
            return Err(format!("{direct} must be a direct database address"));
        }
        let url = url.to_owned();
        settings.insert(name, url);
    }
    Ok(())
}

/// Whether all of it is done. What was done stays when a later step fails, and a further run does the rest.
/// `arguments` are those after [`COMMAND`].
pub async fn run(
    arguments: &[String],
    settings: BTreeMap<String, String>,
    say: impl Fn(String),
) -> bool {
    let started = Instant::now();
    let done = all(arguments, settings, &say).await;
    let took = started.elapsed().as_millis();
    match &done {
        Ok(()) => say(format!("{MARK} done after {took} ms.")),
        Err(why) => say(format!("{MARK} failed after {took} ms: {why}.")),
    }
    done.is_ok()
}

async fn all(
    arguments: &[String],
    mut settings: BTreeMap<String, String>,
    say: &impl Fn(String),
) -> Result<(), String> {
    let [file] = arguments else {
        return Err(format!("usage: {COMMAND} <file>"));
    };
    let schema = schema_in(file).map_err(|why| why.trim_end_matches('.').to_owned())?;
    if !preview_databases::run(settings.clone(), say).await {
        return Err("the databases of a preview are not all there".into());
    }
    let databases = std::iter::once(&schema.control).chain(&schema.contexts);
    select_direct(
        &mut settings,
        databases.map(|database| known_as(&database.name)),
    )?;

    let setting = |name: &str| settings.get(name).cloned();
    let lock = address_of(&setting, LOCK_CONTEXT)
        .ok_or_else(|| format!("{} is not set", database_setting(LOCK_CONTEXT)))?;
    let next = async {
        if !release_start::run(setting, say).await {
            return Err("what a release does first is not done");
        }
        if !seed::run(setting, say).await {
            return Err("what every bootstrap makes sure of is not all there");
        }
        Ok(())
    };
    let url_of = |name: &str| address_of(&setting, name);
    let note = |note: Note| match note {
        Note::Unlogged { .. } => say(note.to_string()),
        _ => say(format!("{MARK} {note}")),
    };
    bootstrap_then(&schema, &lock, url_of, &limits(setting), note, next)
        .await
        .map_err(|failure| failure.to_string().trim_end_matches('.').to_owned())?
        .map_err(str::to_owned)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::PLATFORM_CONTROL;
    use std::cell::RefCell;

    fn selected(settings: &mut BTreeMap<String, String>) -> Result<(), String> {
        select_direct(settings, [PLATFORM_CONTROL, "auth"].into_iter())
    }

    fn of(settings: &[(&str, &str)]) -> BTreeMap<String, String> {
        let pairs = settings.iter();
        pairs
            .map(|(name, value)| ((*name).to_owned(), (*value).to_owned()))
            .collect()
    }
    const CONTROL: &str = "PLATFORM_CONTROL_DATABASE_URL";

    #[test]
    fn staging_and_previews_log_their_tables_and_production_only_counts_them() {
        const STAGING: &str =
            include_str!("../../../../infrastructure/helm/platform/values.staging.yaml");
        const PREVIEW: &str =
            include_str!("../../../../infrastructure/helm/platform/values.preview.yaml");
        const PRODUCTION: &str =
            include_str!("../../../../infrastructure/helm/platform/values.production.yaml");
        /// What the bootstrap Job is given, or the whole file says it of something else.
        fn given(values: &str) -> Option<String> {
            let (_, component) = values.split_once("\n  platform-bootstrap:\n")?;
            let mut lines = component
                .lines()
                .take_while(|line| line.starts_with("    "));
            let value = lines.find_map(|line| line.trim().strip_prefix(LOG_TABLES))?;
            Some(value.trim_matches([':', ' ', '"']).to_owned())
        }
        let logs = |value: Option<String>| limits(|_| value.clone()).log_tables.is_some();
        assert!(logs(given(STAGING)));
        assert!(logs(given(PREVIEW)));
        assert_eq!(given(PRODUCTION).as_deref(), Some("false"));
        assert!(!logs(given(PRODUCTION)));
        assert!(!logs(None));
    }

    #[test]
    fn the_direct_address_goes_before_the_usual_one() {
        let mut settings = of(&[
            (ENVIRONMENT, "staging"),
            (CONTROL, "postgresql://pool:25061/control"),
            (
                "BOOTSTRAP_PLATFORM_CONTROL_DATABASE_URL",
                " postgresql://direct:25060/control ",
            ),
            ("DATABASE_URL_AUTH", "postgresql://direct:25060/auth"),
            ("BOOTSTRAP_DATABASE_URL_AUTH", " "),
        ]);
        selected(&mut settings).unwrap();
        assert_eq!(settings[CONTROL], "postgresql://direct:25060/control");
        assert_eq!(
            settings["DATABASE_URL_AUTH"],
            "postgresql://direct:25060/auth"
        );
    }

    #[test]
    fn no_transaction_pool_is_taken_and_no_address_is_told() {
        for (environment, url, is_taken) in [
            ("staging", "postgresql://me:hidden@host:25060/auth", true),
            ("staging", "postgresql://me:hidden@host:5432/auth", false),
            ("production", "postgresql://me:hidden@host/auth", false),
            ("preview", "postgresql://me:hidden@host:5432/auth", true),
            ("preview", "postgresql://me:hidden@host/auth", true),
            ("preview", "postgresql://me:hidden@host:25061/auth", false),
            ("preview", "https://me:hidden@host/auth", false),
            ("preview", "hidden", false),
        ] {
            let mut settings = of(&[
                (ENVIRONMENT, environment),
                (CONTROL, "postgresql://host:25060/control"),
                ("DATABASE_URL_AUTH", url),
            ]);
            let taken = selected(&mut settings);
            assert_eq!(taken.is_ok(), is_taken, "{environment} {url}");
            if let Err(why) = taken {
                assert_eq!(
                    why,
                    "BOOTSTRAP_DATABASE_URL_AUTH must be a direct database address"
                );
            }
        }
        let mut settings = of(&[(CONTROL, "postgresql://host/control")]);
        assert_eq!(
            selected(&mut settings).unwrap_err(),
            "neither BOOTSTRAP_DATABASE_URL_AUTH nor DATABASE_URL_AUTH is set"
        );
    }

    #[tokio::test]
    async fn it_begins_nothing_without_its_file() {
        for (arguments, why) in [
            (vec![], "usage: bootstrap <file>"),
            (vec!["no such file"], "the schema file cannot be read: "),
        ] {
            let arguments: Vec<_> = arguments.into_iter().map(str::to_owned).collect();
            let lines = RefCell::new(Vec::new());
            assert!(
                !run(&arguments, BTreeMap::new(), |line| lines
                    .borrow_mut()
                    .push(line))
                .await
            );
            let lines = lines.take();
            assert_eq!(lines.len(), 1, "{lines:?}");
            assert!(lines[0].contains(why), "{}", lines[0]);
        }
    }
}
