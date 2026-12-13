//! Host-supervised Scrydex usage reads. Only the installed Catalog owner may
//! supply a provider-work grant and execute its refresh. The cache handles
//! coalescing and evidence retention, not credentials, sends, or ledger writes.

use std::{
    future::Future,
    sync::{Arc, Mutex},
};

use catalog_control_plane_readiness::{
    readiness::ProviderUsageObservation,
    scrydex_usage_cache::{
        CheckedUsage, CompletedUsage, ReadMode, ReadPlan, Refresh, RefreshKey, RefreshPurpose,
        ScrydexUsageCache,
    },
};
use tokio::sync::watch;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum UsageUnavailable {
    DiagnosticWouldRefresh,
    OwnerUnavailable,
    RetentionUnavailable,
}

/// A provider response which the owner has classified (including an unavailable
/// response) is completed evidence. Refused admission, shutdown, or an aborted
/// refresh are not completed evidence and must not start a new cache window.
#[derive(Debug)]
pub struct RefreshRefused;

#[derive(Debug)]
pub struct RetentionRefused;

/// The installed owner's admitted transport returns either successful JSON
/// or its existing sanitized failure. Parse/transport failures do not
/// masquerade as a successful response with no reported balance.
pub enum UsageResponse {
    Success {
        body: serde_json::Value,
        checked_at_ms: i64,
    },
    Unavailable {
        code: Option<String>,
        degraded_diagnostic: Option<String>,
        credit_diagnostic: Option<String>,
    },
}

pub trait ScrydexUsageOwner: Send + Sync + 'static {
    type Admission: Send + 'static;

    fn now_iso(&self) -> String;

    /// Retain accepted tasks independently of the initiating request. On
    /// refusal, drop the unpolled task. On shutdown, drop any cancelled task
    /// after reconciling its admitted provider operation.
    fn supervise(
        &self,
        task: impl Future<Output = ()> + Send + 'static,
    ) -> Result<(), RefreshRefused>;

    fn refresh(
        &self,
        admission: Self::Admission,
        purpose: RefreshPurpose,
    ) -> impl Future<Output = Result<UsageResponse, RefreshRefused>> + Send;

    /// The owner's existing usage writer handles slot binding and dedup.
    /// Called for ordinary snapshot reads, not for diagnostic observers.
    fn retain(
        &self,
        snapshot: &ProviderUsageObservation,
    ) -> impl Future<Output = Result<(), RetentionRefused>> + Send;
}

type Readout = Result<Arc<ProviderUsageObservation>, UsageUnavailable>;

struct Pending {
    key: RefreshKey,
    receipt: watch::Receiver<Option<Readout>>,
}

#[derive(Default)]
struct State {
    cache: ScrydexUsageCache,
    pending: Option<Pending>,
}

pub struct ScrydexUsageRuntime<H> {
    owner: Arc<H>,
    state: Arc<Mutex<State>>,
}

impl<H: ScrydexUsageOwner> ScrydexUsageRuntime<H> {
    /// One instance for the adapter's immutable credential and endpoint binding.
    pub fn new(owner: H) -> Self {
        Self {
            owner: Arc::new(owner),
            state: Arc::default(),
        }
    }

    pub fn diagnostics(&self) -> Readout {
        let now = self.owner.now_iso();
        let mut state = self
            .state
            .lock()
            .map_err(|_| UsageUnavailable::OwnerUnavailable)?;
        match state.cache.read(&now, ReadMode::Diagnostic) {
            ReadPlan::Cached(snapshot) => Ok(Arc::from(snapshot)),
            ReadPlan::DiagnosticUnavailable => Err(UsageUnavailable::DiagnosticWouldRefresh),
            _ => Err(UsageUnavailable::OwnerUnavailable),
        }
    }

    /// A cache hit or join does not use the caller's admission. A miss moves
    /// only the initiating admission into the supervised task.
    pub async fn read(&self, admission: H::Admission, purpose: RefreshPurpose) -> Readout {
        let snapshot = self.read_snapshot(admission, purpose).await?;
        self.retain(snapshot).await
    }

    /// For an owner-installed adapter with missing credentials. Never starts
    /// a task, but preserves the incumbent's ordinary retention callback.
    pub async fn read_unconfigured(&self) -> Readout {
        self.retain(Arc::new(ScrydexUsageCache::not_configured()))
            .await
    }

    async fn retain(&self, snapshot: Arc<ProviderUsageObservation>) -> Readout {
        self.owner
            .retain(&snapshot)
            .await
            .map_err(|_| UsageUnavailable::RetentionUnavailable)?;
        Ok(snapshot)
    }

    async fn read_snapshot(&self, admission: H::Admission, purpose: RefreshPurpose) -> Readout {
        let now = self.owner.now_iso();
        let (mut receipt, launch) = {
            let mut state = self
                .state
                .lock()
                .map_err(|_| UsageUnavailable::OwnerUnavailable)?;
            match state.cache.read(&now, ReadMode::Ordinary(purpose)) {
                ReadPlan::Cached(snapshot) => return Ok(Arc::from(snapshot)),
                ReadPlan::Join(key) => {
                    let pending = state
                        .pending
                        .as_ref()
                        .filter(|pending| pending.key.matches(&key))
                        .ok_or(UsageUnavailable::OwnerUnavailable)?;
                    (pending.receipt.clone(), None)
                }
                ReadPlan::Start(refresh) => {
                    let (send, receipt) = watch::channel(None);
                    state.pending = Some(Pending {
                        key: refresh.key().clone(),
                        receipt: receipt.clone(),
                    });
                    let completion = Completion {
                        state: Arc::clone(&self.state),
                        refresh,
                        send: Some(send),
                    };
                    (receipt, Some(completion))
                }
                _ => return Err(UsageUnavailable::OwnerUnavailable),
            }
        };
        if let Some(completion) = launch {
            let owner = Arc::clone(&self.owner);
            self.owner
                .supervise(async move {
                    let result = owner
                        .refresh(admission, completion.refresh.purpose())
                        .await
                        .map(|response| match response {
                            UsageResponse::Success {
                                body,
                                checked_at_ms,
                            } => CompletedUsage::Checked(CheckedUsage::from_scrydex_response(
                                &body,
                                checked_at_ms,
                                owner.now_iso(),
                            )),
                            UsageResponse::Unavailable {
                                code,
                                degraded_diagnostic,
                                credit_diagnostic,
                            } => CompletedUsage::Unavailable {
                                code,
                                degraded_diagnostic,
                                credit_diagnostic,
                            },
                        });
                    completion.publish(result);
                })
                .map_err(|_| UsageUnavailable::OwnerUnavailable)?;
        } else {
            drop(admission);
        }
        let observed = receipt
            .wait_for(Option::is_some)
            .await
            .map_err(|_| UsageUnavailable::OwnerUnavailable)?;
        observed
            .clone()
            .unwrap_or(Err(UsageUnavailable::OwnerUnavailable))
    }
}

/// Created before supervision so dropping an accepted but never-polled task
/// also clears exactly its pending slot and wakes all waiting readers.
struct Completion {
    state: Arc<Mutex<State>>,
    refresh: Refresh,
    send: Option<watch::Sender<Option<Readout>>>,
}

impl Completion {
    fn publish(mut self, result: Result<CompletedUsage, RefreshRefused>) {
        self.finish(result);
    }

    fn finish(&mut self, result: Result<CompletedUsage, RefreshRefused>) {
        let Some(send) = self.send.take() else { return };
        let mut receipt = Err(UsageUnavailable::OwnerUnavailable);
        if let Ok(mut state) = self.state.lock()
            && state
                .pending
                .as_ref()
                .is_some_and(|pending| pending.key.matches(self.refresh.key()))
        {
            match result {
                Ok(observation) => {
                    if let Some(snapshot) = state.cache.finish(&self.refresh, observation) {
                        receipt = Ok(Arc::new(snapshot));
                    }
                }
                Err(_) => {
                    state.cache.abort(&self.refresh);
                }
            }
            state.pending = None;
        }
        send.send_replace(Some(receipt));
    }
}

impl Drop for Completion {
    fn drop(&mut self) {
        self.finish(Err(RefreshRefused));
    }
}
