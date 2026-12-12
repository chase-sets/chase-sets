use std::future::Future;
use std::io::{self, Read};
use std::pin::pin;
use std::task::{Context, Poll, Waker};

use chase_sets_platform_runtime::{
    WorkerLease, WorkerLeaseAcquireError, WorkerLeaseRequest, WorkerLeaseRow,
};
use serde_json::{Value, json};

fn ready<F: Future>(work: F) -> F::Output {
    match pin!(work).poll(&mut Context::from_waker(Waker::noop())) {
        Poll::Ready(result) => result,
        Poll::Pending => panic!("fixture must be immediately ready"),
    }
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let mut input = String::new();
    io::stdin().read_to_string(&mut input)?;
    let source: Value = serde_json::from_str(&input)?;
    let lease_name = source["leaseName"].as_str().ok_or("missing name")?;
    let owner_id = source["ownerId"].as_str().ok_or("missing owner")?;
    let claim = source["claim"].as_str().ok_or("missing claim result")?;
    let request = WorkerLeaseRequest {
        lease_name,
        owner_id,
        ttl_ms: source["ttlMs"].as_u64().ok_or("missing TTL")?,
        metadata: source["metadata"].as_object().cloned(),
    };
    let mut queries = Vec::new();
    let acquired = ready(WorkerLease::acquire(
        request,
        async |statement, params, metadata| {
            let [name, owner, ttl] = params;
            queries.push(json!({ "statement": statement, "params": [json!(name), json!(owner), json!(ttl), metadata.clone()] }));
            if claim == "transport" {
                return Err("transport");
            }
            if claim == "unclaimed" {
                return Ok(None);
            }
            Ok(Some(WorkerLeaseRow {
                lease_name: if claim == "wrong-name" {
                    "other"
                } else {
                    lease_name
                }
                .into(),
                owner_id: if claim == "wrong-owner" {
                    "other"
                } else {
                    owner_id
                }
                .into(),
                fencing_token: source["token"].as_str().unwrap().parse().unwrap(),
                expires_at_ms: source["expiresAtMs"].as_i64().unwrap(),
            }))
        },
    ));
    let result = match acquired {
        Err(WorkerLeaseAcquireError::InvalidReceipt) => json!({ "error": "invalid-receipt" }),
        Err(WorkerLeaseAcquireError::Transport(error)) => json!({ "error": error }),
        Ok(None) => Value::Null,
        Ok(Some(lease)) => {
            let row = lease.receipt();
            let renewed = ready(lease.renew(
                source["renewTtlMs"].as_u64().ok_or("missing renewal TTL")?,
                async |statement, identity, token: i64, ttl| {
                    let [name, owner] = identity;
                    queries.push(json!({ "statement": statement, "params": [name, owner, &token.to_string(), ttl] }));
                    if source["renewTransport"] == true {
                        return Err("transport");
                    }
                    Ok(source["renewRows"].as_u64().unwrap_or_default())
                },
            ));
            let released = ready(lease.release(async |statement, identity, token: i64| {
                let [name, owner] = identity;
                queries.push(
                    json!({ "statement": statement, "params": [name, owner, &token.to_string()] }),
                );
                if source["releaseTransport"] == true {
                    return Err("transport");
                }
                Ok(())
            }));
            json!({
                "leaseName": row.lease_name,
                "ownerId": row.owner_id,
                "fencingToken": row.fencing_token.to_string(),
                "expiresAtMs": row.expires_at_ms,
                "renewed": renewed.map_or_else(|error| json!(error), |value| json!(value)),
                "released": released.map_or_else(|error| json!(error), |()| json!("ok")),
            })
        }
    };
    println!("{}", json!({ "queries": queries, "result": result }));
    Ok(())
}
