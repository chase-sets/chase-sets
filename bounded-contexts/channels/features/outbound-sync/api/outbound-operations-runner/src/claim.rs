//! `claimNextInlineBatch`: which of the due operations one pass claims, in
//! the candidates' order, with the reads and writes it makes on the way. The
//! statements behind `Reads` run in the claim's one transaction.
use crate::CLAIM_LIMIT;
use crate::admission::{Admission, admission};
use crate::budget::{self, Budget, Policy, Resolved};
use std::collections::HashMap;
use std::future::Future;

/// One row of `sql::CANDIDATES`, as far as the claim reads it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Candidate {
    pub operation: String,
    pub connection: String,
    pub provider: String,
    pub environment: String,
    pub revision: i64,
    pub attempts: i64,
}

/// A provider's locked `channel_provider_rate_state` row, as `lockRateState`
/// leaves it. Times are milliseconds since the epoch.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Rate {
    pub request_count: i64,
    pub adaptive_divisor: i64,
    pub throttled_until: Option<i64>,
    pub revision: i64,
}

/// Why the claim stops. Each ends the incumbent's transaction with a throw,
/// so nothing it wrote stays.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Refusal {
    /// `registry.get` refused the connection's identity.
    Identity,
    /// A read or write failed, or a fenced write found the row moved.
    Store,
}

/// What the claim asks of the database, in its transaction.
pub trait Reads {
    /// A store's own failure, which also carries the claim's refusals.
    type Error: From<Refusal>;
    /// `readAdditionalOutboundHold`: whether anything holds the connection.
    fn held(
        &mut self,
        connection: &str,
        provider: &str,
    ) -> impl Future<Output = Result<bool, Self::Error>>;
    /// `lockRateState`: the provider's row, enrolled, locked and its window
    /// renewed once `window_ms` has passed.
    fn rate(
        &mut self,
        provider: &str,
        environment: &str,
        window_ms: i64,
    ) -> impl Future<Output = Result<Rate, Self::Error>>;
    /// The connection's inline claims in flight.
    fn active(&mut self, connection: &str) -> impl Future<Output = Result<i64, Self::Error>>;
    /// `terminalConfigurationBlock`.
    fn block(
        &mut self,
        candidate: &Candidate,
        reason: &'static str,
    ) -> impl Future<Output = Result<(), Self::Error>>;
    /// The claim's update. Refused where the row moved.
    fn claim(
        &mut self,
        candidate: &Candidate,
        budget: &Budget,
    ) -> impl Future<Output = Result<(), Self::Error>>;
    /// The requests the claim spent of a provider's window, fenced on the
    /// revision it locked.
    fn spend(
        &mut self,
        provider: &str,
        environment: &str,
        revision: i64,
        requests: i64,
    ) -> impl Future<Output = Result<(), Self::Error>>;
}

/// One operation claimed: which, and under which budget.
#[derive(Debug, Clone, PartialEq)]
pub struct Claimed {
    pub operation: String,
    pub provider: String,
    pub environment: String,
    pub budget: Budget,
}

/// What one claim did.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Batch {
    pub claimed: Vec<Claimed>,
    /// Operations failed because no claim can serve them.
    pub blocked: usize,
}

struct Spent {
    rate: Rate,
    requests: i64,
}

/// The incumbent's loop. `now_ms` is the claim's instant; `ebay` the
/// environment of the worker's eBay application.
pub async fn claim<R: Reads>(
    reads: &mut R,
    candidates: &[Candidate],
    policy: &Policy,
    ebay: Option<&str>,
    now_ms: i64,
) -> Result<Batch, R::Error> {
    let mut batch = Batch::default();
    let mut providers: Vec<((String, String), Spent)> = Vec::new();
    let mut active: HashMap<&str, i64> = HashMap::new();
    for candidate in candidates {
        if batch.claimed.len() + batch.blocked >= CLAIM_LIMIT {
            break;
        }
        let provider = candidate.provider.as_str();
        let environment = candidate.environment.as_str();
        match admission(provider, environment, ebay).ok_or(Refusal::Identity)? {
            Admission::Blocked(reason) => {
                reads.block(candidate, reason).await?;
                batch.blocked += 1;
                continue;
            }
            Admission::Claimed => continue,
            Admission::Inline => {}
        }
        if reads.held(&candidate.connection, provider).await? {
            continue;
        }
        let resolved: Resolved = budget::resolve(policy, provider, environment);
        if resolved.disabled {
            continue;
        }
        let key = (provider.to_owned(), environment.to_owned());
        let index = match providers.iter().position(|(known, _)| *known == key) {
            Some(index) => index,
            None => {
                let rate = reads
                    .rate(provider, environment, resolved.budget.window_ms)
                    .await?;
                providers.push((key, Spent { rate, requests: 0 }));
                providers.len() - 1
            }
        };
        let spent = &providers[index].1;
        let effective = resolved.effective_max(spent.rate.adaptive_divisor);
        if spent
            .rate
            .throttled_until
            .is_some_and(|until| until > now_ms)
        {
            continue;
        }
        if spent.rate.request_count + spent.requests >= effective {
            continue;
        }
        let in_flight = match active.get(candidate.connection.as_str()) {
            Some(count) => *count,
            None => {
                let count = reads.active(&candidate.connection).await?;
                active.insert(&candidate.connection, count);
                count
            }
        };
        if in_flight >= resolved.budget.max_in_flight_per_connection {
            continue;
        }
        if candidate.attempts >= resolved.budget.max_attempts {
            reads.block(candidate, "attempts-exhausted").await?;
            batch.blocked += 1;
            continue;
        }
        reads.claim(candidate, &resolved.budget).await?;
        providers[index].1.requests += 1;
        active.insert(&candidate.connection, in_flight + 1);
        batch.claimed.push(Claimed {
            operation: candidate.operation.clone(),
            provider: provider.to_owned(),
            environment: environment.to_owned(),
            budget: resolved.budget,
        });
    }
    for ((provider, environment), spent) in &providers {
        if spent.requests > 0 {
            reads
                .spend(provider, environment, spent.rate.revision, spent.requests)
                .await?;
        }
    }
    Ok(batch)
}
