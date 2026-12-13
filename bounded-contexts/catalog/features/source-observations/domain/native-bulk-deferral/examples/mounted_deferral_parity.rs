//! Stdin-only comparison probe. No real writer or database client is linked.
use catalog_observation_bulk_deferral::{
    DeferRequest, DeferWriter, EnqueueError, Job, Scope, WorkUnit, enqueue,
};
use serde::Deserialize;
use serde_json::{Value, json};
use std::io::{self, Read};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Fixture {
    request: DeferRequest,
    context: Value,
    job_id: String,
    matched: Vec<String>,
    fail_at: Option<String>,
}

struct Writer {
    job_id: String,
    matched: Vec<String>,
    fail_at: Option<String>,
    trace: Vec<Value>,
}

impl Writer {
    fn call(&mut self, step: &'static str, value: Value) -> Result<(), &'static str> {
        self.trace.push(json!([step, value]));
        if self.fail_at.as_deref() == Some(step) {
            Err(step)
        } else {
            Ok(())
        }
    }
}

impl DeferWriter for Writer {
    type Error = &'static str;
    type Response = String;

    fn allocate_job_id(&mut self) -> String {
        self.job_id.clone()
    }

    async fn eligible_observations(&mut self, _: &Scope) -> Result<Vec<String>, Self::Error> {
        // The lookup is an owner port. Compare when it is called and the
        // resulting order. The persisted normalized scope is in the parent.
        self.call("lookup", Value::Null)?;
        Ok(self.matched.clone())
    }

    async fn retain_provider_binding(&mut self, job_id: &str) -> Result<(), Self::Error> {
        self.call("binding", json!(job_id))
    }

    async fn enqueue_parent(&mut self, job: Job<'_>) -> Result<Self::Response, Self::Error> {
        let receipt = job.job_id.to_owned();
        self.call("parent", json!(job))?;
        Ok(receipt)
    }

    async fn enqueue_units(
        &mut self,
        job_id: &str,
        units: &[WorkUnit<'_>],
    ) -> Result<(), Self::Error> {
        self.call("units", json!({"jobId": job_id, "units": units}))
    }
}

#[tokio::main(flavor = "current_thread")]
async fn main() -> Result<(), &'static str> {
    const MAX_BYTES: u64 = 64 * 1024;
    let mut bytes = Vec::new();
    io::stdin()
        .take(MAX_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| "cannot read fixture")?;
    if bytes.len() as u64 > MAX_BYTES {
        return Err("fixture too large");
    }
    let f: Fixture = serde_json::from_slice(&bytes).map_err(|_| "invalid fixture")?;
    let mut writer = Writer {
        job_id: f.job_id,
        matched: f.matched,
        fail_at: f.fail_at,
        trace: Vec::new(),
    };
    let result = enqueue(&mut writer, f.request, &f.context).await;
    let outcome = match result {
        Ok(receipt) => json!({"receipt": receipt}),
        Err(EnqueueError::SelectionRequired) => json!({"error": "selection_required"}),
        Err(EnqueueError::Store(step)) => json!({"error": step}),
    };
    println!("{}", json!({"outcome": outcome, "trace": writer.trace}));
    Ok(())
}
