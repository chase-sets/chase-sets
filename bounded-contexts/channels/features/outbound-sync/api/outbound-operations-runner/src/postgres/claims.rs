//! `claimNextInlineBatch`'s transaction: the candidates, the holds and rate
//! state the claim reads, and the writes it makes.
use super::held::{self, Cutover};
use super::time;
use super::{Bind, HealthHold, Operation, number, one, required, rows, text};
use crate::budget::{Budget, Policy};
use crate::claim::{self, Batch, Candidate, Rate, Reads, Refusal};
use crate::holds::KillSwitch;
use crate::sql;
use chase_sets_projection_runner::postgres::{Error, Handler};
use std::collections::HashMap;

impl From<Refusal> for Error {
    fn from(refusal: Refusal) -> Self {
        match refusal {
            // `registry.get` throws for a stored identity it cannot read.
            Refusal::Identity => Error::State,
            Refusal::Store => Error::State,
        }
    }
}

/// A new attempt's id: `coa_${randomUUID()}`.
const ATTEMPT_ID: &str = "SELECT 'coa_' || gen_random_uuid()::text";

/// The claim's store, over the claim's transaction.
pub struct Store<'h, 'a, H> {
    handler: &'h mut Handler<'a>,
    health: &'h mut H,
    cutover: Cutover,
    owner: String,
    claimed_at: String,
    /// The kill switch, resolved once for the claim. `Some(None)`: it could not be.
    kill_switch: Option<Option<KillSwitch>>,
    candidates: HashMap<String, Operation>,
    pub claimed: Vec<Operation>,
}

impl<'h, 'a, H: HealthHold> Store<'h, 'a, H> {
    async fn kill_switch(&mut self) -> Result<Option<KillSwitch>, Error> {
        if let Some(known) = &self.kill_switch {
            return Ok(known.clone());
        }
        let resolved = held::kill_switch(self.handler, &self.claimed_at).await?;
        self.kill_switch = Some(resolved.clone());
        Ok(resolved)
    }
}

impl<'h, 'a, H: HealthHold> Reads for Store<'h, 'a, H> {
    type Error = Error;

    /// `readAdditionalOutboundHold`.
    async fn held(&mut self, connection: &str, provider: &str) -> Result<bool, Error> {
        let kill_switch = self.kill_switch().await?;
        let sources = held::sources(
            self.handler,
            self.health,
            self.cutover,
            kill_switch.as_ref(),
            (connection, provider),
            &self.claimed_at,
        )
        .await?;
        Ok(!sources.is_empty())
    }

    /// `lockRateState` and `assertLockedProviderRateState`.
    async fn rate(
        &mut self,
        provider: &str,
        environment: &str,
        window_ms: i64,
    ) -> Result<Rate, Error> {
        let at = Bind::text(&self.claimed_at);
        let identity = [Bind::text(provider), Bind::text(environment)];
        let enrol = [identity[0].clone(), identity[1].clone(), at.clone()];
        super::count(self.handler, sql::RATE_ENROL, &enrol).await?;
        let locked = rows(self.handler, sql::RATE_LOCK, &identity).await?;
        let mut row = locked.into_iter().next().ok_or(Error::State)?;
        let rate = locked_rate(&row)?;
        let started = time::millis(&required(&row, "window_started_at")?)?;
        if time::millis(&self.claimed_at)? - started >= window_ms {
            let renew = [
                identity[0].clone(),
                identity[1].clone(),
                at,
                Bind::int(rate.revision),
            ];
            row = rows(self.handler, sql::RATE_WINDOW, &renew)
                .await?
                .into_iter()
                .next()
                .ok_or(Error::State)?;
        }
        locked_rate(&row)
    }

    async fn active(&mut self, connection: &str) -> Result<i64, Error> {
        let found = rows(self.handler, sql::ACTIVE_INLINE, &[Bind::text(connection)]).await?;
        found.first().map_or(Ok(0), |row| number(row, "active"))
    }

    /// `terminalConfigurationBlock`.
    async fn block(&mut self, candidate: &Candidate, reason: &'static str) -> Result<(), Error> {
        let row = self
            .candidates
            .get(&candidate.operation)
            .ok_or(Error::State)?;
        let at = Bind::text(&self.claimed_at);
        one(
            self.handler,
            sql::CONFIGURATION_BLOCK,
            &[
                Bind::text(&row.operation_id),
                Bind::int(row.revision),
                Bind::text(reason),
                at.clone(),
            ],
        )
        .await?;
        block_lane(self.handler, row, reason, &self.claimed_at).await
    }

    async fn claim(&mut self, candidate: &Candidate, budget: &Budget) -> Result<(), Error> {
        let found = rows(self.handler, ATTEMPT_ID, &[]).await?;
        let attempt = found
            .first()
            .and_then(|row| row.values().next())
            .and_then(|value| value.as_str())
            .ok_or(Error::State)?
            .to_owned();
        let until = time::iso(time::millis(&self.claimed_at)? + budget.max_backoff_ms)?;
        let binds = [
            Bind::text(&candidate.operation),
            Bind::text(attempt),
            Bind::text(&self.owner),
            Bind::text(until),
            Bind::text(&self.claimed_at),
            Bind::int(candidate.revision),
        ];
        let updated = rows(self.handler, sql::CLAIM, &binds).await?;
        let row = updated.first().ok_or(Error::State)?;
        self.claimed.push(Operation::read(row)?);
        Ok(())
    }

    async fn spend(
        &mut self,
        provider: &str,
        environment: &str,
        revision: i64,
        requests: i64,
    ) -> Result<(), Error> {
        let binds = [
            Bind::text(provider),
            Bind::text(environment),
            Bind::int(revision),
            Bind::int(requests),
        ];
        one(self.handler, sql::RATE_REQUESTS, &binds).await
    }
}

/// `blockLane`.
pub async fn block_lane(
    handler: &Handler<'_>,
    operation: &Operation,
    reason: &str,
    at: &str,
) -> Result<(), Error> {
    let binds = [
        Bind::text(&operation.connection_id),
        Bind::text(&operation.channel_listing_id),
        Bind::text(&operation.operation_id),
        Bind::text(reason),
        Bind::text(at),
    ];
    one(handler, sql::BLOCK_LANE, &binds).await
}

fn locked_rate(row: &serde_json::Map<String, serde_json::Value>) -> Result<Rate, Error> {
    let environment = required(row, "environment")?;
    let request_count = number(row, "request_count")?;
    let adaptive_divisor = number(row, "adaptive_divisor")?;
    let consecutive = number(row, "consecutive_successes")?;
    let int4 = |n: i64, low: i64| (low..=2_147_483_647).contains(&n);
    let revision = number(row, "revision")?;
    let throttled_until = text(row, "throttled_until")?
        .map(|at| time::millis(&at))
        .transpose()?;
    let valid = required(row, "provider_key").is_ok()
        && matches!(environment.as_str(), "sandbox" | "production")
        && int4(request_count, 0)
        && int4(adaptive_divisor, 1)
        && adaptive_divisor <= 64
        && int4(consecutive, 0)
        && revision >= 1;
    if !valid {
        return Err(Error::State);
    }
    Ok(Rate {
        request_count,
        adaptive_divisor,
        throttled_until,
        revision,
    })
}

/// One claim at `claimed_at`, the claim's instant as text, for `owner`
/// (`claim_owner`). `ebay` is the environment of the worker's eBay
/// application. The candidates are locked and skipped where another claim
/// holds them; the operations claimed come back as the claim left them.
pub async fn claim_batch<H: HealthHold>(
    handler: &mut Handler<'_>,
    health: &mut H,
    cutover: Cutover,
    policy: &Policy,
    ebay: Option<&str>,
    owner: &str,
    claimed_at: &str,
) -> Result<(Batch, Vec<Operation>), Error> {
    let found = rows(handler, sql::CANDIDATES, &[Bind::text(claimed_at)]).await?;
    let mut candidates = Vec::with_capacity(found.len());
    let mut operations = HashMap::with_capacity(found.len());
    for row in &found {
        let operation = Operation::read(row)?;
        candidates.push(Candidate {
            operation: operation.operation_id.clone(),
            connection: operation.connection_id.clone(),
            provider: required(row, "provider_key")?,
            environment: required(row, "environment")?,
            revision: operation.revision,
            attempts: operation.attempt_count,
        });
        operations.insert(operation.operation_id.clone(), operation);
    }
    let now_ms = time::millis(claimed_at)?;
    let mut store = Store {
        handler,
        health,
        cutover,
        owner: owner.to_owned(),
        claimed_at: claimed_at.to_owned(),
        kill_switch: None,
        candidates: operations,
        claimed: Vec::new(),
    };
    let batch = claim::claim(&mut store, &candidates, policy, ebay, now_ms).await?;
    Ok((batch, store.claimed))
}
