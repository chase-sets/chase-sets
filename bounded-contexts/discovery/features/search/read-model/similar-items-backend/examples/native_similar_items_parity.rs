//! Disposable DB-profile fixture. Never accept a real host or a provisioner login.
use chase_sets_discovery_similar_items::{Request, postgres::NativeSimilarReader, read};
use icu_collator::{Collator, options::CollatorOptions};
use icu_locale_core::locale;
use serde::Deserialize;
use serde_json::Value;
use std::io::{self, BufRead, Write};
use url::Url;

/// Every table the fixed statements read. The reader must not write to any of them.
const READ_TABLES: [&str; 1] = ["discovery_search_items"];

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Fixture {
    database_url: String,
    reader_role: String,
    database: String,
    requests: Vec<Request>,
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
    generated(&input.reader_role, "similar_reader_", 32)
        && generated(&input.database, "search_relevance_discovery_", 8)
        && url.host_str() == Some("localhost")
        && url.port().is_some_and(|port| port != 0 && port != 5432)
        && url.username() == input.reader_role
        && url.path().strip_prefix('/') == Some(input.database.as_str())
        && !input.requests.is_empty()
}

async fn restricted(
    reader: &tokio_postgres::Client,
    fixture: &Fixture,
) -> Result<(), &'static str> {
    let identity = reader
        .query_one("SELECT current_user::text, current_database()::text", &[])
        .await
        .map_err(|_| "cannot read login identity")?;
    if identity.try_get::<_, &str>(0).ok() != Some(fixture.reader_role.as_str())
        || identity.try_get::<_, &str>(1).ok() != Some(fixture.database.as_str())
    {
        return Err("not the disposable reader session");
    }
    for table in READ_TABLES {
        let row = reader
            .query_one(
                "SELECT NOT has_table_privilege($1::text, 'SELECT') AND NOT EXISTS (
                        SELECT 1 FROM pg_attribute WHERE attrelid = $1::text::regclass
                        AND attnum > 0 AND NOT attisdropped
                        AND has_column_privilege($1::text, attname, 'SELECT') <> (attname IN
                          ('catalog_item_id','slug','title','subtitle','status','search_embedding','category_slugs',
                           'category_names','image_urls','product_asset_sets','image_fallback'))) AS can_read,
                        has_table_privilege($1::text, 'INSERT, UPDATE, DELETE, TRUNCATE') AS can_write,
                        has_any_column_privilege($1::text, 'INSERT, UPDATE') AS can_write_column",
                &[&format!("public.{table}")],
            )
            .await
            .map_err(|_| "cannot inspect reader privileges")?;
        let can = |name: &str| {
            row.try_get::<_, bool>(name)
                .map_err(|_| "cannot inspect reader privileges")
        };
        if !can("can_read")? || can("can_write")? || can("can_write_column")? {
            return Err("reader privileges are not read-only");
        }
    }
    let creates: bool = reader
        .query_one("SELECT has_schema_privilege('public', 'CREATE')", &[])
        .await
        .and_then(|row| row.try_get(0))
        .map_err(|_| "cannot inspect reader schema privilege")?;
    if creates {
        return Err("reader can create objects");
    }
    // The privilege catalog is not the whole proof: a real write must fail.
    match reader
        .execute("DELETE FROM public.discovery_search_items WHERE false", &[])
        .await
    {
        Err(error)
            if error.code() == Some(&tokio_postgres::error::SqlState::INSUFFICIENT_PRIVILEGE) =>
        {
            Ok(())
        }
        _ => Err("reader write was not refused"),
    }
}

async fn compare(fixture: &Fixture) -> Result<Vec<Value>, &'static str> {
    let (reader, driver) = NativeSimilarReader::open(&fixture.database_url)
        .await
        .map_err(|_| "verified login refused")?;
    let driver = tokio::spawn(driver);
    let checked = async {
        // Inspect privileges on a second session of the same login, so the
        // reader exposes no SQL client of its own.
        let (client, check_driver) = chase_sets_managed_postgres::connect(&fixture.database_url)
            .await
            .map_err(|_| "verified login refused")?;
        let check_driver = tokio::spawn(check_driver);
        let result = restricted(client.client(), fixture).await;
        drop(client);
        check_driver.abort();
        result
    };
    let result = async {
        checked.await?;
        let collation = Collator::try_new(locale!("en-US").into(), CollatorOptions::default())
            .map_err(|_| "collation unavailable")?;
        let mut pages = Vec::with_capacity(fixture.requests.len());
        for request in &fixture.requests {
            pages.push(
                read(&reader, request, |a, b| collation.compare(a, b))
                    .await
                    .map_err(|_| "invalid similar-items row")?,
            );
        }
        Ok(pages)
    }
    .await;
    drop(reader);
    driver.abort();
    result
}

#[tokio::main(flavor = "current_thread")]
async fn main() -> io::Result<()> {
    let stdin = io::stdin();
    let mut stdout = io::stdout().lock();
    for line in stdin.lock().lines() {
        let reply = match serde_json::from_str::<Fixture>(&line?) {
            Ok(fixture) if disposable(&fixture) => compare(&fixture).await,
            _ => Err("not a disposable similar-items fixture"),
        };
        let frame = match reply {
            Ok(pages) => serde_json::json!({ "Ok": pages }),
            Err(reason) => serde_json::json!({ "Err": reason }),
        };
        serde_json::to_writer(&mut stdout, &frame)?;
        stdout.write_all(b"\n")?;
        stdout.flush()?;
    }
    Ok(())
}
