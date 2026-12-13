//! Test-only stdin/stdout comparison against the mounted owner's incumbent.
//! Does not open sockets, persist a receipt or accept a supplied classification.
use std::io::{self, Read, Write};

use catalog_scope_sync_count_quote::*;
use serde::Deserialize;
use serde_json::{json, value::RawValue};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Case {
    environment: String,
    owner_hash: String,
    snapshot: Box<RawValue>,
    body: Box<RawValue>,
    now_ms: i64,
    final_effects: Option<Box<RawValue>>,
    ledger: Option<Ledger>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Ledger {
    complete: bool,
    acquisitions: Vec<Box<RawValue>>,
    usage: Option<Box<RawValue>>,
}

fn main() -> io::Result<()> {
    const LIMIT: u64 = 1024 * 1024;
    let mut bytes = Vec::new();
    io::stdin().take(LIMIT + 1).read_to_end(&mut bytes)?;
    let invalid = || io::Error::other("invalid Catalog close parity fixture");
    if bytes.len() as u64 > LIMIT {
        return Err(invalid());
    }
    let mode = std::env::args().nth(1);
    if mode.as_deref() == Some("--classify-draft") {
        let draft: Box<RawValue> = serde_json::from_slice(&bytes).map_err(|_| invalid())?;
        return write_result(classified(classify_count_capture_draft(&draft)));
    }
    if mode.as_deref().is_some_and(|mode| mode != "--classified") {
        return Err(invalid());
    }
    let input: Case = serde_json::from_slice(&bytes).map_err(|_| invalid())?;
    let slot = CountAccountSlot::from_configuration(&input.environment, "runtime");
    let ledger = input.ledger.map(|value| CountCaptureEvidence {
        complete: value.complete,
        acquisitions: value.acquisitions,
        usage: value.usage,
    });
    let draft = prepare_count_capture_completion(
        &slot,
        &input.owner_hash,
        &input.snapshot,
        &input.body,
        input.now_ms,
    )
    .and_then(|c| c.assemble_receipt(input.final_effects.as_deref(), ledger.as_ref()));
    let result = match draft {
        Ok(d) if mode.is_some() => classified(d.classify()),
        Ok(d) => json!({"kind":"draft","value":d.evidence()}),
        Err(_) => json!({"kind":"refused"}),
    };
    write_result(result)
}

fn classified(
    value: Result<CountCaptureClassifiedReceipt, CaptureClassificationRefused>,
) -> serde_json::Value {
    match value {
        Ok(value) => json!({"kind":"receipt","value":value.receipt()}),
        Err(error) => json!({"kind":"refused","reason":error.code()}),
    }
}

fn write_result(result: serde_json::Value) -> io::Result<()> {
    let mut output = io::stdout().lock();
    serde_json::to_writer(&mut output, &result)?;
    writeln!(output)
}
