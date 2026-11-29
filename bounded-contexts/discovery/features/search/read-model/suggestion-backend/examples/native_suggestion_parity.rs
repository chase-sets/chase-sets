//! Disposable DB-profile fixture. Never accept a real host or a provisioner login.
use chase_sets_discovery_suggestions::{Suggestions, Vocabulary, native_suggestions};
use chase_sets_managed_postgres::{ManagedClient, connect};
use serde::Deserialize;
use std::{
    io::{self, BufRead, Write},
    time::Duration,
};
use url::Url;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Fixture {
    database_url: String,
    reader_role: String,
    database: String,
    uris: Vec<String>,
    vocabulary: Vocabulary,
}

fn generated(name: &str, prefix: &str, hex_len: usize) -> bool {
    name.strip_prefix(prefix).is_some_and(|suffix| {
        suffix.len() == hex_len && suffix.bytes().all(|b| b.is_ascii_hexdigit())
    })
}

fn disposable(input: &Fixture) -> bool {
    let Ok(url) = Url::parse(&input.database_url) else {
        return false;
    };
    generated(&input.reader_role, "suggest_reader_", 32)
        && generated(&input.database, "cursor_pagination_discovery_", 8)
        && url.host_str() == Some("localhost")
        && url.port().is_some_and(|port| port != 0)
        && url.username() == input.reader_role
        && url.path().strip_prefix('/') == Some(input.database.as_str())
        && !input.uris.is_empty()
}

async fn compare(
    client: &ManagedClient,
    fixture: &Fixture,
) -> Result<Vec<Suggestions>, &'static str> {
    let pg = client.client();
    let identity = pg
        .query_one("SELECT current_user::text, current_database()::text", &[])
        .await
        .map_err(|_| "cannot read login identity")?;
    if identity.try_get::<_, &str>(0).ok() != Some(fixture.reader_role.as_str())
        || identity.try_get::<_, &str>(1).ok() != Some(fixture.database.as_str())
    {
        return Err("not the disposable reader session");
    }
    // Check ACLs in autocommit: a failed statement must not mask the next refusal.
    for sql in [
        "SELECT lowest_price_amount FROM public.discovery_search_items LIMIT 0",
        "UPDATE public.discovery_search_items SET title = title WHERE false",
    ] {
        let refused = pg.execute(sql, &[]).await.err();
        if refused.as_ref().and_then(|e| e.code()).map(|c| c.code()) != Some("42501") {
            return Err("reader privilege refusal missing");
        }
    }
    let mut responses = Vec::new();
    for uri in &fixture.uris {
        let uri = uri.parse().map_err(|_| "invalid fixture URI")?;
        responses.push(
            native_suggestions(client, &uri, &fixture.vocabulary)
                .await
                .map_err(|_| "suggestions read failed")?,
        );
    }
    Ok(responses)
}

async fn run(fixture: Fixture) -> Result<Vec<Suggestions>, &'static str> {
    if !disposable(&fixture) {
        return Err("not a disposable fixture URL");
    }
    let (client, driver) = connect(&fixture.database_url)
        .await
        .map_err(|_| "verified login refused")?;
    let driver = tokio::spawn(driver);
    let responses = compare(&client, &fixture).await;
    drop(client);
    driver
        .await
        .map_err(|_| "connection task failed")?
        .map_err(|_| "connection failed")?;
    responses
}

#[tokio::main(flavor = "current_thread")]
async fn main() -> Result<(), &'static str> {
    // Keep the process alive across CA replacement, but finish each connection
    // before reporting its result. A new process per attempt cannot catch a
    // process-wide trust cache that ignores rotation.
    let mut out = io::stdout().lock();
    for line in io::stdin().lock().lines() {
        let line = line.map_err(|_| "cannot read fixture input")?;
        let fixture = serde_json::from_str(&line).map_err(|_| "invalid fixture input")?;
        let result = tokio::time::timeout(Duration::from_secs(15), run(fixture))
            .await
            .map_err(|_| "fixture timed out")?;
        serde_json::to_writer(&mut out, &result).map_err(|_| "cannot write responses")?;
        writeln!(out)
            .and_then(|_| out.flush())
            .map_err(|_| "cannot finish response")?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accepts_only_the_named_loopback_database_and_reader() {
        let role = format!("suggest_reader_{}", "a".repeat(32));
        let db = "cursor_pagination_discovery_0123abcd";
        let url = format!("postgresql://{role}:fixture@localhost:5678/{db}");
        let fixture = |database_url| Fixture {
            database_url,
            reader_role: role.clone(),
            database: db.into(),
            uris: vec!["/suggest?q=cards".into()],
            vocabulary: Vocabulary::default(),
        };
        assert!(disposable(&fixture(url.clone())));
        for refused in [
            url.replace("localhost", "elsewhere.invalid"),
            url.replace(&role, "provisioner"),
            url.replace(db, "postgres"),
            url.replace(":5678", ""),
        ] {
            assert!(!disposable(&fixture(refused)));
        }
    }
}
