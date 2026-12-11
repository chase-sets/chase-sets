//! Disposable DB-profile fixture. Never accept a real host or a provisioner login.
use chase_sets_discovery_item_page::postgres::NativeItemPageReader;
use icu_collator::{Collator, options::CollatorOptions};
use icu_locale_core::locale;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::io::{self, BufRead, Write};
use url::Url;

const READ_VIEWS: [&str; 5] = [
    "discovery_item_page_reader_pages",
    "discovery_item_page_reader_aliases",
    "discovery_item_page_reader_listings",
    "discovery_item_page_reader_offers",
    "discovery_item_page_reader_content_lines",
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
    let views = READ_VIEWS.to_vec();
    let ok: bool = reader
        .query_one(
            "SELECT NOT has_schema_privilege('public', 'CREATE')
             AND (SELECT count(*) = cardinality($1::text[]) FROM pg_class c
                  JOIN pg_namespace n ON n.oid = c.relnamespace
                  WHERE n.nspname = 'public' AND c.relkind = 'v' AND c.relname = ANY($1)
                    AND c.reloptions @> ARRAY['security_invoker=false','security_barrier=true']
                    AND pg_get_userbyid(c.relowner) <> current_user
                    AND has_table_privilege(c.oid, 'SELECT'))
             AND NOT EXISTS (
               SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
               WHERE n.nspname !~ '^pg_' AND n.nspname <> 'information_schema'
                 AND CASE WHEN c.relkind = 'S' THEN has_sequence_privilege(c.oid, 'USAGE,SELECT,UPDATE')
                   WHEN c.relkind IN ('r','p','v','m','f') THEN
                     has_table_privilege(c.oid, 'INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER,MAINTAIN')
                     OR has_any_column_privilege(c.oid, 'INSERT,UPDATE,REFERENCES')
                     OR (NOT (n.nspname = 'public' AND c.relname = ANY($1))
                         AND has_any_column_privilege(c.oid, 'SELECT'))
                   ELSE false END)",
            &[&views],
        )
        .await
        .and_then(|row| row.try_get(0))
        .map_err(|_| "cannot inspect reader privileges")?;
    if !ok {
        return Err("reader privileges are not limited to the views");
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
