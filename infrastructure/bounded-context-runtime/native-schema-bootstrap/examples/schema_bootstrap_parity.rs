//! Bootstraps the databases of the comparison with the TypeScript bootstrap, and nothing else: they are on
//! this machine and named for it.
use chase_sets_schema_bootstrap::{Limits, Schema, bootstrap};
use std::{collections::HashMap, io::Read, process::ExitCode, time::Duration};

const PREFIX: &str = "/schema_bootstrap_";

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Asked {
    file: String,
    lock: String,
    urls: HashMap<String, String>,
    table_lock_ms: u64,
    retry_ms: u64,
}

fn is_fixture(url: &str) -> bool {
    let Some((_, rest)) = url.split_once("@localhost:") else {
        return false;
    };
    rest.split_once('/').is_some_and(|(port, database)| {
        port != "5432" && format!("/{database}").starts_with(PREFIX)
    })
}

#[tokio::main(flavor = "current_thread")]
async fn main() -> ExitCode {
    let mut input = String::new();
    if std::io::stdin().read_to_string(&mut input).is_err() {
        return ExitCode::from(2);
    }
    let Ok(asked) = serde_json::from_str::<Asked>(&input) else {
        return ExitCode::from(2);
    };
    if !asked
        .urls
        .values()
        .chain([&asked.lock])
        .all(|url| is_fixture(url))
    {
        return ExitCode::from(2);
    }
    let Ok(text) = std::fs::read_to_string(&asked.file) else {
        return ExitCode::from(2);
    };
    let schema = match Schema::read(&text) {
        Ok(schema) => schema,
        Err(error) => {
            println!("{error}");
            return ExitCode::FAILURE;
        }
    };
    let limits = Limits {
        table_lock: Duration::from_millis(asked.table_lock_ms),
        retry_for: Duration::from_millis(asked.retry_ms),
        ..Limits::default()
    };
    let url_of = |name: &str| asked.urls.get(name).cloned();
    match bootstrap(&schema, &asked.lock, url_of, &limits, |note| {
        println!("{note}")
    })
    .await
    {
        Ok(()) => ExitCode::SUCCESS,
        Err(failure) => {
            println!("{failure}");
            ExitCode::FAILURE
        }
    }
}
