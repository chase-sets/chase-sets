//! Disposable synthetic fixture. Return fixed outcomes, never database values.
use chase_sets_discovery_search_native_reader::postgres::NativeSearchReader;
use chase_sets_discovery_search_paging::lexical::semantic::QueryEmbeddingPort;
use icu_collator::{Collator, options::CollatorOptions};
use icu_locale_core::locale;
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::io::{self, BufRead, Write};
use url::Url;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Frame {
    login: String,
    role: String,
    query: String,
    rescue: bool,
    expected: String,
}

struct Embedding;
impl QueryEmbeddingPort for Embedding {
    type Error = ();
    async fn query_embedding(&self, _: &str) -> Result<Vec<f64>, ()> {
        let mut v = vec![0.0; 1024];
        v[0] = 1.0;
        Ok(v)
    }
}

// Same JSON scalar representation as the mounted route; compare object
// members independently of insertion order, but preserve arrays and cursors.
fn canonical(v: &Value) -> String {
    match v {
        Value::Number(n) => ryu_js::Buffer::new()
            .format_finite(n.as_f64().expect("JSON number"))
            .into(),
        Value::Array(a) => format!(
            "[{}]",
            a.iter().map(canonical).collect::<Vec<_>>().join(",")
        ),
        Value::Object(o) => {
            let mut keys: Vec<_> = o.keys().collect();
            keys.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
            format!(
                "{{{}}}",
                keys.into_iter()
                    .map(|k| format!("{}:{}", json!(k), canonical(&o[k])))
                    .collect::<Vec<_>>()
                    .join(",")
            )
        }
        other => other.to_string(),
    }
}

async fn probe(f: Frame) -> Result<Value, &'static str> {
    let url = Url::parse(&f.login).map_err(|_| "fixture")?;
    let generated = |r: &str| {
        r.strip_prefix("search_reader_")
            .is_some_and(|s| s.len() == 32 && s.bytes().all(|b| b.is_ascii_hexdigit()))
    };
    let database = "discovery_lexical_native_parity";
    if url.host_str() != Some("localhost")
        || !url.port().is_some_and(|p| p != 0 && p != 5432)
        || url.path() != "/discovery_lexical_native_parity"
        || !generated(url.username())
        || !generated(&f.role)
    {
        return Err("fixture");
    }
    let (client, driver) = chase_sets_managed_postgres::connect(&f.login)
        .await
        .map_err(|_| "verified login refused")?;
    let task = tokio::spawn(driver);
    let result = async {
        let reader = NativeSearchReader::admit(client, &f.role, database)
            .await
            .map_err(|_| "identity refused")?;
        let collator = Collator::try_new(locale!("en-US").into(), CollatorOptions::default())
            .map_err(|_| "collation")?;
        let (observed, kinds) = reader
            .read(
                &f.query,
                &Default::default(),
                f.rescue.then_some(&Embedding),
                |a, b| collator.compare(a, b),
            )
            .await;
        let response = observed.response.map_err(|_| "read refused")?;
        let body = serde_json::to_value(response).map_err(|_| "serialization")?;
        let page = json!({"status":200,"type":"application/json","body":body});
        if format!("{:x}", Sha256::digest(canonical(&page).as_bytes())) != f.expected {
            return Err("page mismatch");
        }
        Ok(json!({"Ok":["matched",kinds.iter().map(|k|format!("{k:?}")).collect::<Vec<_>>()]}))
    }
    .await;
    task.abort();
    result
}

#[tokio::main(flavor = "current_thread")]
async fn main() -> io::Result<()> {
    let mut out = io::stdout().lock();
    for line in io::stdin().lock().lines() {
        let frame = match serde_json::from_str(&line?) {
            Ok(f) => probe(f).await.unwrap_or_else(|e| {
                if e == "verified login refused" {
                    json!({"Err":e})
                } else {
                    json!({"Ok":[e]})
                }
            }),
            Err(_) => json!({"Ok":["fixture"]}),
        };
        serde_json::to_writer(&mut out, &frame)?;
        out.write_all(b"\n")?;
        out.flush()?;
    }
    Ok(())
}
