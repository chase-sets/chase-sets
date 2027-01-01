//! `chase-sets-platform-api preview-databases`: makes the logins and the databases that a preview's settings name, in
//! the PostgreSQL that the preview has to itself. It follows `preview-postgres.ts`. Nothing runs it yet. The log can be
//! public, so a line holds counts, names of settings and SQLSTATEs, and never an address, a login or a password.

use crate::config::{database_setting, verified};
use chase_sets_event_store::{DbError, Limits, Pool, Session, Type, column};
use std::{
    collections::{BTreeMap, BTreeSet},
    time::{Duration, Instant},
};
use tokio::time::sleep;
use url::Url;

/// The argument that asks for this in place of the host.
pub const COMMAND: &str = "preview-databases";
const MARK: &str = "[preview-databases]";

/// The address of the cluster's superuser.
const ADMIN: &str = "PLATFORM_PREVIEW_POSTGRES_ADMIN_URL";
const ENVIRONMENT: &str = "DEPLOYMENT_ENVIRONMENT";
/// The settings that hold an address of the preview beside each `DATABASE_URL_`.
const OTHERS: [&str; 2] = [
    "PLATFORM_CONTROL_DATABASE_URL",
    "PLATFORM_WORK_SIGNAL_DATABASE_URL",
];
const EACH: &str = "DATABASE_URL_";

/// What a context's own login may not install: pgvector is not marked as trusted.
const EXTENSIONS: [(&str, &[&str]); 1] = [("discovery", &["pg_trgm", "vector"])];

/// A preview's PostgreSQL starts beside the Job.
const PATIENCE: Duration = Duration::from_secs(120);
const PAUSE: Duration = Duration::from_secs(2);

const LIMITS: Limits = Limits {
    connections: 1,
    idle: Duration::from_secs(30),
    wait: Duration::from_secs(10),
    idle_transaction: Some(Duration::from_secs(15)),
};

/// One login with its database.
#[derive(Debug, Default, Eq, PartialEq)]
struct Wanted {
    password: String,
    extensions: BTreeSet<&'static str>,
}

/// By the name of the database and of the login.
type All = BTreeMap<(String, String), Wanted>;

/// `previewDatabaseSpecs`. A setting that holds no usable address is named, and what it holds is not.
fn wanted(settings: &BTreeMap<String, String>) -> Result<All, String> {
    let mut all = All::new();
    for (name, url) in settings {
        if !name.starts_with(EACH) && !OTHERS.contains(&name.as_str()) || url.trim().is_empty() {
            continue;
        }
        let parts = parts(url)
            .ok_or_else(|| format!("{name} does not name a database, a login and a password"))?;
        let [database, login, password] = parts;
        let one = all.entry((database, login)).or_default();
        one.password = password;
        for (context, extensions) in EXTENSIONS {
            if *name == database_setting(context) {
                one.extensions.extend(extensions);
            }
        }
    }
    if all.is_empty() {
        return Err("no setting names a database".into());
    }
    Ok(all)
}

fn parts(url: &str) -> Option<[String; 3]> {
    let url = Url::parse(url.trim()).ok()?;
    let parts = [
        url.path().strip_prefix('/')?,
        url.username(),
        url.password()?,
    ];
    let mut read = Vec::new();
    for part in parts {
        let part = percent_encoding::percent_decode_str(part)
            .decode_utf8()
            .ok()?;
        if part.is_empty() || part.contains('\0') {
            return None;
        }
        read.push(part.into_owned());
    }
    read.try_into().ok()
}

/// The superuser's address as the connector takes it. None where waiting for the server could not help.
fn admin_address(admin: &str, environment: Option<&str>) -> Option<String> {
    let admin = verified(admin.to_owned(), environment);
    let url = Url::parse(&admin).ok()?;
    let is_verified = url
        .query_pairs()
        .any(|(name, value)| name == "sslmode" && value == "verify-full");
    (url.has_host() && is_verified).then_some(admin)
}

/// The same of another database of the cluster.
fn address(admin: &str, database: &str) -> Option<String> {
    let mut url = Url::parse(admin).ok()?;
    url.path_segments_mut().ok()?.clear().push(database);
    Some(url.into())
}

fn name(text: &str) -> String {
    format!("\"{}\"", text.replace('"', "\"\""))
}

/// The server reads a backslash as itself, since `standard_conforming_strings` is on.
fn literal(text: &str) -> String {
    format!("'{}'", text.replace('\'', "''"))
}

/// Whether all of it is there. A run that was cut off is finished by the next one.
pub async fn run(settings: BTreeMap<String, String>, say: impl Fn(String)) -> bool {
    let say = |line: &str| say(format!("{MARK} {line}"));
    match ensure(&settings, &say).await {
        Ok(()) => true,
        Err(why) => {
            say(&format!("failed: {why}."));
            false
        }
    }
}

async fn ensure(settings: &BTreeMap<String, String>, say: &impl Fn(&str)) -> Result<(), String> {
    let setting = |name: &str| settings.get(name).map(|value| value.trim());
    let Some(admin) = setting(ADMIN).filter(|admin| !admin.is_empty()) else {
        say("the settings name no PostgreSQL of a preview's own");
        return Ok(());
    };
    // Every other environment has databases that somebody else made. `test` is no deployment: a spec runs there.
    if !matches!(setting(ENVIRONMENT), Some("preview" | "test")) {
        return Err(format!("{ADMIN} is for previews alone"));
    }
    let admin = admin_address(admin, setting(ENVIRONMENT))
        .ok_or_else(|| format!("{ADMIN} is no address with a verified certificate"))?;
    let all = wanted(settings)?;

    let pool = Pool::new(&admin, LIMITS);
    let mut db = ready(&pool).await?;
    for ((database, login), one) in &all {
        let made = made(&mut db, database, login, &one.password).await;
        made.map_err(|error| format!("a login or its database: {error}"))?;
    }
    drop(db);
    for ((database, _), one) in &all {
        if one.extensions.is_empty() {
            continue;
        }
        let address = address(&admin, database).ok_or_else(|| format!("{ADMIN} is no address"))?;
        let installed = installed(&Pool::new(address, LIMITS), &one.extensions).await;
        installed.map_err(|error| format!("the extensions: {error}"))?;
    }
    say(&format!("{} logins have their databases", all.len()));
    Ok(())
}

/// `waitForPreviewPostgres`
async fn ready(pool: &Pool) -> Result<Session, String> {
    let deadline = Instant::now() + PATIENCE;
    loop {
        match pool.session().await {
            Ok(db) => return Ok(db),
            Err(error) if Instant::now() >= deadline => {
                return Err(format!("its PostgreSQL did not come up in time: {error}"));
            }
            Err(_) => sleep(PAUSE).await,
        }
    }
}

/// `ensurePreviewDatabase`. None of it can be in one transaction, since making a database cannot.
async fn made(
    db: &mut Session,
    database: &str,
    login: &str,
    password: &str,
) -> Result<(), DbError> {
    let (is_login, is_database) = (
        "SELECT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = $1)",
        "SELECT EXISTS (SELECT 1 FROM pg_database WHERE datname = $1)",
    );
    let is_login = is_there(db, is_login, login).await?;
    let verb = if is_login { "ALTER" } else { "CREATE" };
    let (role, secret) = (name(login), literal(password));
    db.execute(
        &format!("{verb} ROLE {role} WITH LOGIN PASSWORD {secret}"),
        &[],
    )
    .await?;
    let is_database = is_there(db, is_database, database).await?;
    let database = name(database);
    let owned = if is_database {
        format!("ALTER DATABASE {database} OWNER TO {role}")
    } else {
        format!("CREATE DATABASE {database} OWNER {role}")
    };
    db.execute(&owned, &[]).await?;
    let all = format!("GRANT ALL PRIVILEGES ON DATABASE {database} TO {role}");
    db.execute(&all, &[]).await.map(drop)
}

async fn is_there(db: &mut Session, sql: &str, name: &str) -> Result<bool, DbError> {
    let rows = db.query(sql, &[(&name, Type::NAME)]).await?;
    column(rows.first().ok_or(DbError::Column)?, 0)
}

async fn installed(pool: &Pool, extensions: &BTreeSet<&str>) -> Result<(), DbError> {
    let mut db = pool.session().await?;
    for extension in extensions {
        let install = format!("CREATE EXTENSION IF NOT EXISTS {}", name(extension));
        db.execute(&install, &[]).await?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;

    fn settings(all: &[(&str, &str)]) -> BTreeMap<String, String> {
        all.iter()
            .map(|(name, value)| ((*name).to_owned(), (*value).to_owned()))
            .collect()
    }

    #[test]
    fn each_login_and_its_database_is_wanted_once() {
        let all = wanted(&settings(&[
            (ADMIN, "postgresql://postgres:secret@here/postgres"),
            ("BOOTSTRAP_DATABASE_URL_AUTH", "postgresql://b:b@here/b"),
            (
                "DATABASE_URL_DISCOVERY",
                "postgresql://d%22x:p%27w%5C@here/find?sslmode=verify-full",
            ),
            (
                "DATABASE_URL_DISCOVERY_WAITER",
                "postgresql://d%22x:p%27w%5C@here/find",
            ),
            ("DATABASE_URL_AUTH", " postgresql://auth:a@here/auth "),
            ("DATABASE_URL_EMPTY", " "),
            (
                "PLATFORM_CONTROL_DATABASE_URL",
                "postgresql://control:c@here/control",
            ),
            (
                "PLATFORM_WORK_SIGNAL_DATABASE_URL",
                "postgresql://control:c@here/control",
            ),
        ]))
        .unwrap();
        let names: Vec<_> = all
            .iter()
            .map(|((database, login), one)| {
                let extensions: Vec<_> = one.extensions.iter().copied().collect();
                (
                    database.as_str(),
                    login.as_str(),
                    one.password.as_str(),
                    extensions,
                )
            })
            .collect();
        assert_eq!(
            names,
            [
                ("auth", "auth", "a", vec![]),
                ("control", "control", "c", vec![]),
                ("find", "d\"x", "p'w\\", vec!["pg_trgm", "vector"]),
            ]
        );
        assert_eq!(
            (name("d\"x"), literal("p'w\\")),
            ("\"d\"\"x\"".into(), "'p''w\\'".into())
        );
    }

    #[test]
    fn an_address_without_one_of_its_parts_is_refused_and_not_told() {
        for url in [
            "postgresql://user:hidden@here/",
            "postgresql://user@here/hidden",
            "postgresql://:hidden@here/hidden",
            "hidden",
        ] {
            let refused = wanted(&settings(&[("DATABASE_URL_AUTH", url)])).unwrap_err();
            assert!(refused.contains("DATABASE_URL_AUTH") && !refused.contains("hidden"));
        }
        assert!(wanted(&settings(&[(ADMIN, "postgresql://a:b@c/d")])).is_err());
    }

    #[test]
    fn another_database_has_the_same_address_otherwise() {
        assert_eq!(
            address(
                "postgresql://a:b@c:5433/postgres?sslmode=verify-full",
                "x y"
            )
            .unwrap(),
            "postgresql://a:b@c:5433/x%20y?sslmode=verify-full"
        );
    }

    #[test]
    fn a_preview_is_reached_with_a_verified_certificate() {
        let plain = "postgresql://a:b@postgres:5432/postgres?sslmode=disable";
        let admin = admin_address(plain, Some("preview")).unwrap();
        assert_eq!(admin, verified(plain.into(), Some("preview")));
        let find = address(&admin, "find").unwrap();
        assert!(find.contains("/find?sslmode=verify-full&sslrootcert=/var/run/secrets/"));
        for refused in [plain, "postgresql://a:b@postgres/postgres", "hidden"] {
            assert_eq!(admin_address(refused, Some("test")), None);
        }
    }

    #[tokio::test]
    async fn it_works_for_previews_alone() {
        let ran = async |all: &[(&str, &str)]| {
            let lines = RefCell::new(Vec::new());
            let is_fine = run(settings(all), |line| lines.borrow_mut().push(line)).await;
            (is_fine, lines.take().join("\n"))
        };
        assert!(ran(&[("DATABASE_URL_AUTH", "x")]).await.0);
        let url = "postgresql://a:hidden@nowhere.invalid/d";
        for environment in ["production", "staging", "dev", ""] {
            let (is_fine, said) = ran(&[(ADMIN, url), (ENVIRONMENT, environment)]).await;
            assert!(!is_fine && said.contains("previews alone") && !said.contains("hidden"));
        }
        // It does not wait for a server that it could not ask.
        let started = Instant::now();
        let (is_fine, said) = ran(&[(ADMIN, url), (ENVIRONMENT, "preview")]).await;
        assert!(!is_fine && said.contains(ADMIN) && !said.contains("hidden"));
        assert!(started.elapsed() < PAUSE);
    }
}
