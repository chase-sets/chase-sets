//! Marked loopback fixture only. Never return connection fields, payloads or diagnostics.
use chase_sets_platform_operations_cohort_sweep_runner::{
    history::Segment,
    policy::{Policy, decode},
    postgres::*,
    window::{Input, Previous, Sale, Standing, evaluate},
};
use chase_sets_projection_runner::time::{Parsed, iso, parse};
use serde_json::{Value, json};
use std::io::{self, Read, Write};
use std::sync::Arc;
use url::Url;

const DB: &str = "platform_operations_cohort_sweep_runner_parity";
const OWNER: &str = "cohort-sweep-native";
const LARGEST: usize = 64 << 20;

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
        || parsed.path() != "/platform_operations_cohort_sweep_runner_parity"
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

async fn probe(data: &Value) -> Option<String> {
    let marker = data.get("marker")?.as_str()?;
    if marker.len() != 64 || !marker.bytes().all(|v| v.is_ascii_hexdigit()) {
        return None;
    }
    let comment = format!("cohort-sweep-runner-parity:{marker}");
    let target = endpoint(
        data,
        "target",
        "cohort_sweep_native",
        "cohort_sweep_target_writer",
        &comment,
    )?;
    let control = endpoint(
        data,
        "control",
        "cohort_sweep_control",
        "cohort_sweep_lease_writer",
        &comment,
    )?;
    let interval = i32::try_from(data.get("interval")?.as_i64()?).ok()?;
    let pass = run_cohort_sweep(interval, target, control, OWNER).await;
    Some(match pass {
        Ok(JobPass::Contended) => "contended".into(),
        Ok(JobPass::NotDue) => "not due".into(),
        Ok(JobPass::Ran { due, ran, acted }) => format!("ran {due} {ran} {acted}"),
        Err(Error::Identity) => "identity refused".into(),
        Err(Error::Lease) => "lease lost".into(),
        Err(Error::Handler) => "item refused".into(),
        Err(Error::State) => "state refused".into(),
        Err(Error::Database) => "database refused".into(),
        Err(Error::Drain) => "drain unconfirmed".into(),
        Err(_) => "pass refused".into(),
    })
}

/// The incumbent's facts and policies as its own evaluation takes them, for the
/// comparison that needs no database.
struct Case<'a>(&'a Value);

impl Case<'_> {
    fn at(&self, key: &str) -> Option<i64> {
        match parse(self.0.get(key)?.as_str()?) {
            Parsed::Ms(at) => Some(at),
            _ => None,
        }
    }

    fn cents(&self, key: &str) -> Option<i64> {
        self.0.get(key)?.as_str()?.parse().ok()
    }

    fn text(&self, key: &str) -> Option<String> {
        Some(self.0.get(key)?.as_str()?.to_owned())
    }

    fn standing(&self) -> Option<Standing> {
        Some(Standing {
            member: self.text("state")? == "member",
            disclosed: self.text("band")? == "disclosure",
        })
    }

    fn policy(&self, key: &str) -> Option<Option<Arc<Policy>>> {
        match self.0.get(key)? {
            Value::Null => Some(None),
            raw => Some(decode(raw).ok()?.policy),
        }
    }

    fn sale(&self) -> Option<Sale> {
        let empty = |key: &str| Some(self.0.get(key)?.as_array()?.is_empty());
        Some(Sale {
            payment: self.text("paymentId")?,
            order: self.text("orderId")?,
            at: self.at("occurredAt")?,
            currency: self.text("currencyCode"),
            sound: self.text("saleState")? == "captured"
                && empty("captureAnomalies")?
                && empty("refundAnomalies")?
                && empty("reconciliationMismatches")?,
            refunded: self.cents("refundedOrderTotalCents"),
            refund_cap: self.cents("orderRefundCapCents"),
            cancelled: self.at("cancelledAt").is_some(),
            net: self.cents("sellerItemNetCents"),
            fee: self.cents("marketplaceSalesFeeCents"),
            shipping: self.cents("shippingChargeCents"),
            inputs: self.0.get("classificationInputs")?.clone(),
        })
    }

    fn input(&self) -> Option<Input> {
        let list = |key: &str| self.0.get(key)?.as_array();
        let previous = match self.0.get("previous")? {
            Value::Null => None,
            previous => {
                let previous = Case(previous);
                Some(Previous {
                    standing: previous.standing()?,
                    entry: previous.at("entryEffectiveAt"),
                    exit: previous.at("exitEffectiveAt"),
                    transition: previous.at("transitionEffectiveAt"),
                })
            }
        };
        Some(Input {
            sales: list("sales")?
                .iter()
                .map(|s| Case(s).sale())
                .collect::<Option<_>>()?,
            policy: self.policy("policy")??,
            revision: self.at("revisionEffectiveAt")?,
            prior: list("priorPolicies")?
                .iter()
                .map(|segment| {
                    let segment = Case(segment);
                    Some(Segment {
                        from: segment.at("effectiveFrom")?,
                        policy: segment.policy("policy")?,
                    })
                })
                .collect::<Option<_>>()?,
            at: self.at("evaluationAt")?,
            previous,
        })
    }

    fn evaluated(&self) -> Value {
        let Some(input) = self.input() else {
            return "refused".into();
        };
        let Ok(found) = evaluate(input, &|| false) else {
            return "failed".into();
        };
        let instant = |at: Option<i64>| at.and_then(iso);
        json!({
            "state": if found.standing.member { "member" } else { "outside" },
            "band": if found.standing.disclosed { "disclosure" } else { "none" },
            "entryEffectiveAt": instant(found.entry),
            "bandEffectiveAt": instant(found.band),
            "exitEffectiveAt": instant(found.exit),
            "windowStart": instant(found.window.map(|w| w.0)),
            "windowEnd": instant(found.window.map(|w| w.1)),
            "nextReevaluationAt": instant(found.next),
            "unclassifiableCount": found.unclassifiable,
            "qualifyingCount": found.qualifying,
            "qualifyingGrossCents": found.gross.to_string(),
        })
    }
}

#[tokio::main(flavor = "current_thread")]
async fn main() -> io::Result<()> {
    let mut input = Vec::new();
    io::stdin()
        .take(LARGEST as u64 + 1)
        .read_to_end(&mut input)?;
    let data: Option<Value> = (input.len() <= LARGEST)
        .then(|| serde_json::from_slice(&input).ok())
        .flatten();
    let receipt = match data {
        Some(Value::Array(cases)) => cases.iter().map(|case| Case(case).evaluated()).collect(),
        Some(data) => probe(&data)
            .await
            .unwrap_or_else(|| "fixture refused".into())
            .into(),
        None => Value::from("fixture refused"),
    };
    serde_json::to_writer(io::stdout().lock(), &receipt)?;
    io::stdout().lock().write_all(b"\n")
}
