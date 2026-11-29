//! Disposable DB-profile fixture. Never accept a real host or a provisioner login.
use chase_sets_discovery_suggestions::{Suggestions, Vocabulary, native_suggestions};
use chase_sets_managed_postgres::{ConnectionError, ManagedClient, connect};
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
    #[serde(default)]
    reuse_connection: bool,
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
    // PostgreSQL rejects this UNION view's UPDATE before checking grants.
    // Check effective UPDATE separately, including column-level privileges.
    let can_update: bool = pg
        .query_one(
            "SELECT has_any_column_privilege('public.discovery_suggestion_items', 'UPDATE')",
            &[],
        )
        .await
        .map_err(|_| "cannot inspect reader update privilege")?
        .try_get(0)
        .map_err(|_| "cannot inspect reader update privilege")?;
    if can_update {
        return Err("reader has update privilege");
    }
    // Check refusals in autocommit: one failure must not mask the next.
    let retired: bool = pg
        .query_one(
            "SELECT to_regclass('public.discovery_search_items_rebuild') IS NOT NULL",
            &[],
        )
        .await
        .map_err(|_| "cannot identify retired generation")?
        .try_get(0)
        .map_err(|_| "cannot identify retired generation")?;
    let denied = [
        (
            "SELECT title FROM public.discovery_search_items LIMIT 0",
            "42501",
        ),
        (
            "UPDATE public.discovery_suggestion_items SET title = title WHERE false",
            "55000",
        ),
        (
            "SELECT lowest_price_amount FROM public.discovery_suggestion_items LIMIT 0",
            "42703",
        ),
    ];
    for (sql, code) in denied.into_iter().chain(retired.then_some((
        "SELECT title FROM public.discovery_search_items_rebuild LIMIT 0",
        "42501",
    ))) {
        let refused = pg.execute(sql, &[]).await.err();
        if refused.as_ref().and_then(|e| e.code()).map(|c| c.code()) != Some(code) {
            return Err("reader privilege refusal missing");
        }
    }
    let non_public_details: bool = pg
        .query_one(
            "SELECT EXISTS (SELECT 1 FROM public.discovery_suggestion_items
              WHERE status IS DISTINCT FROM 'active'
                AND (catalog_item_id IS NOT NULL OR title IS NOT NULL OR subtitle IS NOT NULL
                  OR slug IS NOT NULL OR category_names IS NOT NULL OR search_text IS NOT NULL
                  OR search_text_simple IS NOT NULL OR status IS NOT NULL))",
            &[],
        )
        .await
        .map_err(|_| "cannot inspect reader row visibility")?
        .try_get(0)
        .map_err(|_| "cannot inspect reader row visibility")?;
    if non_public_details {
        return Err("reader saw non-active item details");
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

struct Session {
    url: String,
    client: ManagedClient,
    driver: tokio::task::JoinHandle<Result<(), ConnectionError>>,
}

impl Session {
    async fn open(url: &str) -> Result<Self, &'static str> {
        let (client, driver) = connect(url).await.map_err(|_| "verified login refused")?;
        Ok(Self {
            url: url.to_owned(),
            client,
            driver: tokio::spawn(driver),
        })
    }

    async fn close(self) -> Result<(), &'static str> {
        drop(self.client);
        self.driver
            .await
            .map_err(|_| "connection task failed")?
            .map_err(|_| "connection failed")
    }
}

async fn run(
    fixture: Fixture,
    retained: &mut Option<Session>,
) -> Result<Vec<Suggestions>, &'static str> {
    if !disposable(&fixture) {
        return Err("not a disposable fixture URL");
    }
    if fixture.reuse_connection {
        let session = match retained {
            Some(session) => session,
            None => retained.insert(Session::open(&fixture.database_url).await?),
        };
        if session.url != fixture.database_url {
            return Err("retained connection target changed");
        }
        return compare(&session.client, &fixture).await;
    }
    let session = Session::open(&fixture.database_url).await?;
    let responses = compare(&session.client, &fixture).await;
    session.close().await?;
    responses
}

#[tokio::main(flavor = "current_thread")]
async fn main() -> Result<(), &'static str> {
    // The TLS controls reconnect in one process to exercise CA rotation.
    // The rebuild controls can also keep one verified login across swaps.
    let mut retained = None;
    let mut out = io::stdout().lock();
    for line in io::stdin().lock().lines() {
        let line = line.map_err(|_| "cannot read fixture input")?;
        let fixture = serde_json::from_str(&line).map_err(|_| "invalid fixture input")?;
        let result = tokio::time::timeout(Duration::from_secs(15), run(fixture, &mut retained))
            .await
            .map_err(|_| "fixture timed out")?;
        serde_json::to_writer(&mut out, &result).map_err(|_| "cannot write responses")?;
        writeln!(out)
            .and_then(|_| out.flush())
            .map_err(|_| "cannot finish response")?;
    }
    if let Some(session) = retained {
        tokio::time::timeout(Duration::from_secs(15), session.close())
            .await
            .map_err(|_| "connection close timed out")??;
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
            reuse_connection: false,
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
