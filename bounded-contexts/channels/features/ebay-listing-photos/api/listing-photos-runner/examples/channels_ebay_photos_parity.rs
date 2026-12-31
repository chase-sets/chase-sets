//! Marked loopback fixture only. Never return connection fields, payloads or diagnostics.
use chase_sets_channels_ebay::{Custody, Ebay, Environment, Keyring};
use chase_sets_channels_ebay_listing_photos_runner::postgres::*;
use chase_sets_projection_runner::postgres::{append::commit_wakes, contexts};
use serde_json::Value;
use std::{
    io::{self, Read, Write},
    time::Duration,
};
use url::Url;

const DB: &str = "channels_ebay_photos_parity";

fn endpoint<'a>(
    v: &'a Value,
    key: &str,
    schema: &'a str,
    role: &'a str,
    comment: &'a str,
) -> Option<Endpoint<'a>> {
    let login = v.get(key)?.as_str()?;
    let parsed = Url::parse(login).ok()?;
    if parsed.host_str() != Some("localhost")
        || !matches!(parsed.port(), Some(p) if p > 0 && p != 5432)
        || parsed.path() != "/channels_ebay_photos_parity"
        || parsed.username() != role
    {
        return None;
    }
    Some(Endpoint {
        url: login,
        database: DB,
        role,
        schema,
        database_comment: Some(comment),
    })
}

/// What the host names once, before its first pass. eBay's stand-in is on this machine.
fn custody(data: &Value) -> Option<Custody> {
    let text = |key: &str| data.get(key).and_then(Value::as_str);
    let ebay = match text("secret") {
        None => None,
        Some(secret) => {
            let id = text("client");
            let ebay = Ebay::read(
                Environment::Sandbox,
                id,
                Some(secret),
                text("ruName"),
                false,
            );
            Some(ebay.ok()??.at(text("base")?)?)
        }
    };
    let keyring = Keyring::read(text("keyring")).ok()?;
    Some(Custody { ebay, keyring })
}

/// How photos are made and kept. The bucket and eBay's picture servers are on this machine too.
fn studio(place: &Value) -> Option<Studio> {
    let text = |key: &str| place.get(key).and_then(Value::as_str);
    let here = text("here")?;
    if !here.starts_with("http://127.0.0.1:") {
        return None;
    }
    Studio::new(StudioSettings {
        maker: text("maker")?.into(),
        library: text("library")?.into(),
        bucket: BucketSettings {
            bucket: text("bucket")?,
            region: "fixture",
            endpoint: Some(here),
            access_key_id: "fixture",
            secret_access_key: "fixture",
            path_style: true,
        },
        public_url: text("publicUrl")?,
    })
}

fn receipt(ended: Result<Done, Error>) -> String {
    match ended {
        Ok(done) => match done.pass {
            JobPass::Contended => "contended".into(),
            JobPass::NotDue => "not due".into(),
            JobPass::Ran { due, ran, acted } => format!("ran {due} {ran} {acted}"),
        },
        Err(Error::Identity) => "identity refused".into(),
        Err(Error::Lease) => "lease lost".into(),
        Err(Error::Handler) => "item refused".into(),
        Err(Error::State) => "item stalled".into(),
        Err(Error::Database) => "database refused".into(),
        Err(Error::Drain) => "drain unconfirmed".into(),
        Err(_) => "pass refused".into(),
    }
}

async fn probe(data: Value) -> Option<String> {
    let marker = data.get("marker")?.as_str()?;
    if marker.len() != 64 || !marker.bytes().all(|v| v.is_ascii_hexdigit()) {
        return None;
    }
    let comment = format!("channels-ebay-photos-parity:{marker}");
    if data.get("wakes").and_then(Value::as_bool) == Some(true)
        && !commit_wakes(vec!["marketplace".into()])
    {
        return None;
    }
    let named = |key: &str, schema, role| endpoint(&data, key, schema, role, &comment);
    // The host names this once, before its first pass.
    let market = named(
        "marketplace",
        "ebay_photos_native_marketplace",
        "ebay_photos_market_writer",
    )?;
    let further = FURTHER.iter().copied().zip([market]);
    let place = data.get("studio").filter(|place| !place.is_null());
    let studio = match place {
        Some(place) => Some(studio(place)?),
        None => None,
    };
    let stand_in = data.get("pictures")?.as_str()?;
    if !contexts::keep(further)
        || !chase_sets_channels_ebay::keep(custody(&data)?)
        || !enable(studio, Some(stand_in))
    {
        return None;
    }
    let interval = i32::try_from(data.get("interval")?.as_i64()?).ok()?;
    let owner = data.get("owner")?.as_str()?;
    // What a pass has no time for stays in the process, so some cases need more than one.
    let mut left = data.get("passes")?.as_u64()?;
    loop {
        let target = named("target", "ebay_photos_native", "ebay_photos_target_writer")?;
        let control = named("control", "ebay_photos_control", "ebay_photos_lease_writer")?;
        let ended = receipt(run_listing_photos(interval, target, control, owner).await);
        left = left.checked_sub(1)?;
        if left == 0 {
            return Some(ended);
        }
        eprintln!("[channels] pass {ended}");
        let wait = u64::try_from(interval).ok()? + 200;
        tokio::time::sleep(Duration::from_millis(wait)).await;
    }
}

#[tokio::main(flavor = "current_thread")]
async fn main() -> io::Result<()> {
    let mut input = Vec::new();
    io::stdin().take(16385).read_to_end(&mut input)?;
    let receipt = if input.len() <= 16384
        && let Ok(v) = serde_json::from_slice(&input)
    {
        probe(v).await.unwrap_or_else(|| "fixture refused".into())
    } else {
        "fixture refused".into()
    };
    serde_json::to_writer(io::stdout().lock(), &receipt)?;
    io::stdout().lock().write_all(b"\n")
}
