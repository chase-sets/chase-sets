//! Disposable DB-profile fixture. Never accept a real host or a provisioner login.
use chase_sets_discovery_item_page::postgres::NativeItemPageReader;
use icu_collator::{Collator, options::CollatorOptions};
use icu_locale_core::locale;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::io::{self, BufRead, Write};
use url::Url;

/// Every table the fixed statements read. The reader must not write to any of them.
const READ_TABLES: [&str; 7] = [
    "discovery_item_detail_pages",
    "discovery_slug_redirects",
    "discovery_item_detail_product_contents",
    "discovery_market_listings",
    "discovery_market_accounts",
    "discovery_offer_demand_matches",
    "discovery_buyer_offer_standing",
];

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Fixture {
    database_url: String,
    reader_role: String,
    database: String,
    references: Vec<String>,
}

#[derive(Serialize)]
struct Page {
    status: u16,
    body: Value,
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
    generated(&input.reader_role, "item_page_reader_", 32)
        && generated(&input.database, "item_detail_market_discovery_", 8)
        && url.host_str() == Some("localhost")
        && url.port().is_some_and(|port| port != 0)
        && url.username() == input.reader_role
        && url.path().strip_prefix('/') == Some(input.database.as_str())
        && !input.references.is_empty()
}

async fn restricted(reader: &tokio_postgres::Client, fixture: &Fixture) -> Result<(), &'static str> {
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
                "SELECT has_table_privilege($1::text, 'SELECT') AS can_read,
                        has_table_privilege($1::text, 'INSERT, UPDATE, DELETE, TRUNCATE') AS can_write,
                        has_any_column_privilege($1::text, 'INSERT, UPDATE') AS can_write_column",
                &[&format!("public.{table}")],
            )
            .await
            .map_err(|_| "cannot inspect reader privileges")?;
        let can = |name: &str| row.try_get::<_, bool>(name).map_err(|_| "cannot inspect reader privileges");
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
        .execute("DELETE FROM public.discovery_slug_redirects WHERE false", &[])
        .await
    {
        Err(error) if error.code() == Some(&tokio_postgres::error::SqlState::INSUFFICIENT_PRIVILEGE) => Ok(()),
        _ => Err("reader write was not refused"),
    }
}

async fn compare(fixture: &Fixture) -> Result<Vec<Page>, &'static str> {
    let (reader, driver) = NativeItemPageReader::open(&fixture.database_url)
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
        let mut pages = Vec::with_capacity(fixture.references.len());
        for reference in &fixture.references {
            let response = reader
                .read(reference, |left, right| collation.compare(left, right))
                .await
                .map_err(|_| "item page read failed")?;
            pages.push(Page {
                status: response.status(),
                body: response
                    .into_json(str::to_owned)
                    .map_err(|_| "item page reply failed")?,
            });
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
            _ => Err("not a disposable item-page fixture"),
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