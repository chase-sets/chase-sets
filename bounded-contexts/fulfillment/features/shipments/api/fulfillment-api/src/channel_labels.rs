//! The purchases of the labels of channel orders, as `postage.ts` finds them in
//! `fulfillment_postage_label_operations`: those of a batch, and those that keep an order's label.

use crate::{
    Row,
    batches::{label_key, void_key},
    label_operations::{Claim, Moved, New, Owner},
    packages::{read, texts},
    pick_sources::{maybe, safe},
    text,
};
use chase_sets_api_mounts::{Commits, Failed, rows::unread};
use chase_sets_event_store::{
    Append, Context, Expected, NewEvent, Param, Pool, StoreError, Type, append_all, now,
};
use chase_sets_fulfillment_postage_operation_runner::{
    PROVIDER,
    operation::{APPLIED, FAILED, Move, RESERVED, UNINSURED},
    purchase::{Wallet, release, wallet_stream},
};
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};

/// What is read of a purchase, of a void as well. Whether somebody holds it is asked by this host's clock,
/// as in the TypeScript.
macro_rules! purchases {
    ($which:literal) => {
        concat!(
            "SELECT operation.operation_id, operation.key_digest, operation.subject_id, operation.tenant_id,
  operation.target_key, operation.status, operation.closed_reason, operation.provider_name,
  operation.provider_mode,
  operation.lifecycle_generation AS generation,
  COALESCE(operation.claim_expires_at > $1::text::timestamptz, false) AS is_claimed,
  operation.request_json->'batch' AS batch,
  operation.request_json->'combinedInto' AS combined_into,
  operation.request_json->'replaces' AS replaces,
  operation.request_json->'orders'->1 IS NOT NULL AS is_shared,
  operation.provider_result_json AS label
FROM fulfillment_postage_label_operations AS operation
WHERE operation.seller_account_id = $2
  AND operation.subject_kind = 'channel-fulfillment-record'
  AND ",
            $which,
            "
  AND EXISTS (
    SELECT 1 FROM fulfillment_channel_fulfillment_record_tenant_resolutions AS authority
    WHERE authority.channel_fulfillment_record_id = operation.subject_id
      AND authority.status = 'resolved'
      AND authority.tenant_id = operation.tenant_id
      AND authority.seller_account_id = operation.seller_account_id
  )"
        )
    };
}

/// `findPostageOperationsByDigests`
const BY_KEYS: &str = purchases!("operation.tenant_id = $3 AND operation.key_digest = ANY($4)");

/// `findActivePostagePurchases`
const ACTIVE: &str = purchases!(
    "operation.subject_id = ANY($3)
  AND operation.operation_kind = 'purchase-usps-label'
  AND operation.status IN ('reserved', 'invoking', 'ambiguous', 'provider-succeeded', 'effect-applied')"
);

const WALLET: &str = "\
SELECT stream_version, event_type, payload
FROM event_store_events
WHERE stream_id = $1
ORDER BY stream_version";

/// How long a request holds a purchase that it closes: `claimReservedPostageOperation`.
const HOLDS: i32 = 60;
/// How often the seller's wallet is asked while others write to it.
const WALLET_TRIES: usize = 5;

/// Why a purchase was closed whose label the seller gave up.
pub const VOIDED: &str = "label-voided";
/// Why one closes that its seller dropped before it began.
const DROPPED: &str = "seller-dropped";
const NOT_COMBINED: &str = "combined-package-not-bought";
const PURCHASE: &str = "purchase-usps-label";

/// A purchase as it stood when it was read, or a void.
#[derive(Clone, Debug)]
pub struct Purchase {
    pub id: String,
    key: String,
    /// The order it is made for, the first of its package.
    pub subject: String,
    pub tenant: String,
    target: Option<String>,
    pub status: String,
    pub why: Option<String>,
    /// The carrier's agent that sold it, or was to.
    provider: String,
    pub is_real: bool,
    generation: i32,
    /// A request has it, or had it a moment ago.
    pub is_claimed: bool,
    pub batch: Option<String>,
    combined_into: Option<String>,
    /// Its package holds other orders as well.
    is_shared: bool,
    pub replaces: Option<String>,
    pub label: Value,
}

impl Purchase {
    fn read(row: &Row) -> Result<Self, Failed> {
        let named = |column: &str| maybe(row, column).filter(|text| !text.is_empty());
        let generation = row.get("generation").and_then(safe);
        let generation = generation.and_then(|generation| generation.try_into().ok());
        Ok(Self {
            id: text(row, "operation_id")?.to_owned(),
            key: text(row, "key_digest")?.to_owned(),
            subject: text(row, "subject_id")?.to_owned(),
            tenant: text(row, "tenant_id")?.to_owned(),
            target: maybe(row, "target_key"),
            status: text(row, "status")?.to_owned(),
            why: named("closed_reason"),
            provider: text(row, "provider_name")?.to_owned(),
            is_real: text(row, "provider_mode")? == "production",
            generation: generation.ok_or_else(unread)?,
            is_claimed: row.get("is_claimed") == Some(&Value::Bool(true)),
            batch: maybe(row, "batch"),
            combined_into: named("combined_into"),
            is_shared: row.get("is_shared") == Some(&Value::Bool(true)),
            replaces: maybe(row, "replaces"),
            label: row.get("label").cloned().unwrap_or_default(),
        })
    }

    pub fn is(&self, status: &str) -> bool {
        self.status == status
    }

    /// `refunds`: whether this account, in this mode, sold the label and can ask its carrier to take it back.
    pub fn is_refundable(&self, mode: &str) -> bool {
        self.provider == PROVIDER && self.is_real == (mode == "production")
    }

    /// `neverStarted`: it is recorded, and nobody asked the carrier for it or closes it.
    pub fn is_unstarted(&self) -> bool {
        self.is(RESERVED) && self.why.is_none() && !self.is_claimed
    }

    /// `holdsLabelTarget`: whether it keeps the first label of its order, or another one.
    fn holds(&self, mode: &str) -> bool {
        let first = target(&self.subject, mode);
        let rest = self.target.as_deref();
        let rest = rest.and_then(|target| target.strip_prefix(first.as_str()));
        rest.is_some_and(|rest| rest.is_empty() || rest.starts_with(":another:"))
    }
}

/// `purchaseTarget`
pub fn target(record: &str, mode: &str) -> String {
    match mode {
        "production" => format!("purchase:{record}:initial"),
        _ => format!("purchase:{record}:test"),
    }
}

/// `LabelVoid`: how the void of a label stands.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Void {
    Asking,
    Refused,
    Refunding,
    Refunded,
    NotRefunded,
    Test,
}

impl Void {
    /// `labelVoid`
    fn of(purchase: &Purchase, void: &Purchase) -> Self {
        if purchase.is(APPLIED) {
            return if void.is(FAILED) {
                Self::Refused
            } else {
                Self::Asking
            };
        }
        match void.status.as_str() {
            _ if !void.is_real => Self::Test,
            FAILED => Self::NotRefunded,
            APPLIED => Self::Refunded,
            _ => Self::Refunding,
        }
    }

    pub fn name(self) -> &'static str {
        match self {
            Self::Asking => "asking",
            Self::Refused => "refused",
            Self::Refunding => "refunding",
            Self::Refunded => "refunded",
            Self::NotRefunded => "not-refunded",
            Self::Test => "test",
        }
    }
}

/// The labels an order has.
pub struct Standing {
    /// Their purchases, by name.
    pub ids: Vec<String>,
    pub hinders: Option<Hinders>,
}

/// What of an order's labels keeps another one from being bought for it.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Hinders {
    /// It has none, so the next one is its first.
    None,
    Busy,
    /// One is shared with other orders.
    Shared,
    /// The carrier has not said whether it takes one back.
    Voiding,
}

/// Another label a seller confirmed, before its purchase is recorded.
pub struct Another<'a> {
    pub batch: &'a str,
    pub record: &'a str,
    pub tenant: &'a str,
    /// `another` of the confirmation.
    pub intent: &'a Value,
    /// `inputs` of its package.
    pub inputs: &'a Value,
}

impl Another<'_> {
    /// The same for every request that means this label, whether it buys or drops it.
    fn hash(&self) -> String {
        let of = json!([
            "channel-another-label/v1",
            self.batch,
            self.record,
            self.intent["reason"],
            self.intent["basis"],
            self.intent["replaces"],
            self.inputs,
        ]);
        crate::recovery::hex(of.to_string())
    }
}

/// A seller's purchases, for a request of theirs.
#[derive(Clone, Copy)]
pub struct Labels<'a> {
    pub db: &'a Pool,
    /// Settlement's database, which has the seller's wallet.
    pub settlement: &'a Pool,
    pub context: &'a Context,
    /// What the answer tells of what was stored. As in the TypeScript API, that is the wallet's events alone.
    pub commits: &'a Commits,
    /// The mode of the carrier's account.
    pub mode: &'static str,
}

impl Labels<'_> {
    fn seller(&self) -> &str {
        &self.context.for_account_id
    }

    async fn find(&self, sql: &str, more: &[Param<'_>]) -> Result<Vec<Purchase>, Failed> {
        let (at, seller) = (now(), self.seller());
        let mut binds: Vec<Param<'_>> = vec![(&at, Type::TEXT), (&seller, Type::TEXT)];
        binds.extend_from_slice(more);
        let found = read(self.db, sql, &binds, |rows| {
            rows.iter()
                .map(Purchase::read)
                .collect::<Result<_, Failed>>()
        });
        found.await
    }

    async fn by_keys(&self, tenant: &str, keys: &[&str]) -> Result<Vec<Purchase>, Failed> {
        if keys.is_empty() {
            return Ok(Vec::new());
        }
        let more: [Param<'_>; 2] = [(&tenant, Type::TEXT), texts(&keys)];
        self.find(BY_KEYS, &more).await
    }

    /// The purchases that are open or have a label, for these orders.
    pub async fn active(&self, records: &[&str]) -> Result<Vec<Purchase>, Failed> {
        if records.is_empty() {
            return Ok(Vec::new());
        }
        self.find(ACTIVE, &[texts(&records)]).await
    }

    /// `ledger`: the purchase of each of a batch's packages, which have a tenant and a first order, by
    /// that order.
    pub async fn ledger(
        &self,
        batch: &str,
        packages: &[(&str, &str)],
    ) -> Result<HashMap<String, Purchase>, Failed> {
        let mut found = HashMap::new();
        let tenants: HashSet<&str> = packages.iter().map(|(tenant, _)| *tenant).collect();
        for tenant in tenants {
            let own = packages.iter().filter(|(of, _)| *of == tenant);
            let own: HashMap<String, &str> = own
                .map(|(_, record)| (label_key(batch, record), *record))
                .collect();
            let keys: Vec<&str> = own.keys().map(String::as_str).collect();
            for purchase in self.by_keys(tenant, &keys).await? {
                if own.get(&purchase.key) == Some(&purchase.subject.as_str()) {
                    found.insert(purchase.subject.clone(), purchase);
                }
            }
        }
        Ok(found)
    }

    /// `voids`: how the void of each label stands that the seller asked to void, by its order.
    pub async fn voids(
        &self,
        purchases: &HashMap<String, Purchase>,
    ) -> Result<HashMap<String, Void>, Failed> {
        let found = self.voids_of(purchases.values()).await?.into_iter();
        let found = found.map(|(purchase, stands)| (purchase.subject.clone(), stands));
        Ok(found.collect())
    }

    async fn voids_of<'p>(
        &self,
        purchases: impl Iterator<Item = &'p Purchase>,
    ) -> Result<Vec<(&'p Purchase, Void)>, Failed> {
        let mut by_tenant: HashMap<&str, HashMap<String, &'p Purchase>> = HashMap::new();
        for purchase in purchases {
            if purchase.is(APPLIED) || purchase.why.as_deref() == Some(VOIDED) {
                let own = by_tenant.entry(&purchase.tenant).or_default();
                own.insert(void_key(&purchase.id), purchase);
            }
        }
        let mut found = Vec::new();
        for (tenant, own) in by_tenant {
            let keys: Vec<&str> = own.keys().map(String::as_str).collect();
            for void in self.by_keys(tenant, &keys).await? {
                let Some(&purchase) = own.get(&void.key) else {
                    continue;
                };
                let stands = Void::of(purchase, &void);
                // A test label's refusal says nothing: it never ships.
                if stands != Void::Refused || purchase.is_real {
                    found.push((purchase, stands));
                }
            }
        }
        Ok(found)
    }

    /// `holding`: which of these orders have a label, or one that is being bought. One that has a label, and
    /// none that is being bought, is true.
    pub async fn holding(&self, records: &[&str]) -> Result<HashMap<String, bool>, Failed> {
        let mut held: HashMap<String, bool> = HashMap::new();
        for (purchase, is_bought) in self.holds(records).await? {
            let known = held.entry(purchase.subject).or_insert(true);
            *known = *known && is_bought;
        }
        Ok(held)
    }

    /// `labelsOf`: the labels an order has, and what keeps another one from being bought for it.
    pub async fn standing(&self, record: &str) -> Result<Standing, Failed> {
        let held = self.holds(&[record]).await?;
        let count = held.len();
        let bought = held.into_iter().filter(|(_, is_bought)| *is_bought);
        let bought: Vec<Purchase> = bought.map(|(purchase, _)| purchase).collect();
        let is_shared =
            |purchase: &Purchase| purchase.combined_into.is_some() || purchase.is_shared;
        let hinders = if count == 0 {
            Some(Hinders::None)
        } else if count > bought.len() {
            Some(Hinders::Busy)
        } else if bought.iter().any(is_shared) {
            Some(Hinders::Shared)
        } else {
            let voids = self.voids_of(bought.iter()).await?;
            let is_asking = voids.iter().any(|(_, stands)| *stands == Void::Asking);
            is_asking.then_some(Hinders::Voiding)
        };
        let mut ids: Vec<String> = bought.into_iter().map(|purchase| purchase.id).collect();
        ids.sort();
        Ok(Standing { ids, hinders })
    }

    /// The purchases that keep a label of these orders, each with whether it has bought it. It ends the
    /// fence of a combined order whose package was bought, or was not.
    async fn holds(&self, records: &[&str]) -> Result<Vec<(Purchase, bool)>, Failed> {
        let mut purchases = self.active(records).await?;
        purchases.retain(|purchase| purchase.holds(self.mode));
        let mut held = Vec::with_capacity(purchases.len());
        let mut fences: HashMap<String, Vec<(String, Purchase)>> = HashMap::new();
        for purchase in purchases {
            let into = purchase
                .combined_into
                .as_ref()
                .filter(|_| purchase.is(RESERVED));
            let lead = into.zip(purchase.batch.as_ref());
            match lead.map(|(lead, batch)| label_key(batch, lead)) {
                Some(key) => {
                    let own = fences.entry(purchase.tenant.clone()).or_default();
                    own.push((key, purchase));
                }
                None => {
                    let is_bought = purchase.is(APPLIED);
                    held.push((purchase, is_bought));
                }
            }
        }
        for (tenant, fences) in fences {
            let keys: HashSet<&str> = fences.iter().map(|(key, _)| key.as_str()).collect();
            let keys: Vec<&str> = keys.into_iter().collect();
            let leads = self.by_keys(&tenant, &keys).await?;
            for (key, fence) in fences {
                let lead = leads.iter().find(|lead| {
                    lead.key == key && fence.combined_into.as_ref() == Some(&lead.subject)
                });
                let stands = self.follow(&fence, lead).await?;
                if stands != FAILED {
                    held.push((fence, stands == APPLIED));
                }
            }
        }
        Ok(held)
    }

    /// `follow`: closes a combined order's fence as its package's purchase was closed, and says how the
    /// fence stands then.
    async fn follow(
        &self,
        fence: &Purchase,
        lead: Option<&Purchase>,
    ) -> Result<&'static str, Failed> {
        let ended =
            lead.and_then(|lead| [FAILED, APPLIED].into_iter().find(|status| lead.is(status)));
        let Some(to) = ended else {
            return Ok(RESERVED);
        };
        let mut session = self.db.session().await?;
        let (tenant, id) = (fence.tenant.as_str(), fence.id.clone());
        let claim = Claim::reserved(&mut session, tenant, id, fence.generation, HOLDS).await?;
        let Some(claim) = claim else {
            return Ok(RESERVED);
        };
        let at = now();
        let end = Move {
            why: (to == FAILED).then_some(NOT_COMBINED),
            completed: Some(&at),
            ..Move::to(to)
        };
        let moved = claim.shift(&mut session, tenant, RESERVED, &end).await?;
        Ok(if moved == Moved::Lost { RESERVED } else { to })
    }

    /// `reserveAnother`: records the purchase of another label, or finds the one there is. It keeps one
    /// target for as long as the order has the labels its review showed, so of all that were confirmed
    /// from that review one is bought.
    pub async fn reserve(&self, another: &Another<'_>) -> Result<(), Failed> {
        let key = label_key(another.batch, another.record);
        let first = target(another.record, self.mode);
        let basis = another.intent["basis"].as_str().ok_or_else(unread)?;
        let (target, at) = (format!("{first}:another:{basis}"), now());
        let request = json!({
            "batch": another.batch,
            "subjectId": another.record,
            "another": another.intent["reason"],
        });
        let new = New {
            digest: &key,
            kind: PURCHASE,
            hash: &another.hash(),
            target: &target,
            mode: self.mode,
            request: &request,
            at: &at,
        };
        let owner = Owner {
            tenant: another.tenant,
            seller: self.seller(),
            subject: another.record,
        };
        for is_late in [false, true] {
            let mut session = self.db.session().await?;
            let made = owner.reserve_for_record(&mut session, &new, is_late);
            if made.await?.is_some() {
                return Ok(());
            }
            drop(session);
            let earlier = self.by_keys(another.tenant, &[&key]).await?;
            if let Some(earlier) = earlier.first() {
                // Its key is made of the confirmation alone, so only another account's mode differs.
                let is_same = earlier.target.as_ref() == Some(&target);
                return is_same.then_some(()).ok_or_else(|| {
                    Failed("a purchase whose key was used for another target".into())
                });
            }
        }
        Err(Failed(
            "an order whose seller and tenant are not known".into(),
        ))
    }

    /// `closeUnstarted` and `closeUnbought`: closes a purchase that is recorded and did not begin, unless
    /// somebody has it. Whoever buys it takes the same claim, so it is either closed or bought. Why it
    /// closes is recorded before its money goes back: from then on any request only finishes closing it.
    pub async fn drop_unstarted(&self, purchase: &Purchase) -> Result<(), Failed> {
        let mut session = self.db.session().await?;
        let (tenant, id) = (purchase.tenant.as_str(), purchase.id.clone());
        let claim = Claim::reserved(&mut session, tenant, id, purchase.generation, HOLDS).await?;
        let Some(claim) = claim else {
            return Ok(());
        };
        let why = purchase.why.as_deref().unwrap_or(DROPPED);
        let closing = Move {
            // A label the carrier sold was asked for, whatever becomes of it.
            invoked: (why != UNINSURED).then_some(false),
            why: Some(why),
            ..Move::to(RESERVED)
        };
        // It stays where it is, so that it stands there says nothing of whether this was stored.
        if claim
            .shift(&mut session, tenant, RESERVED, &closing)
            .await?
            != Moved::Now
        {
            return Ok(());
        }
        drop(session);
        let released = self.release(&claim.id).await;
        let mut session = self.db.session().await?;
        if let Err(error) = released {
            tracing::warn!(operation = %claim.id, %error, "A label's hold could not be returned.");
            // The reconciliation finishes it.
            let _ = claim.release(&mut session, tenant).await;
            return Ok(());
        }
        let at = now();
        let closed = Move {
            why: Some(why),
            completed: Some(&at),
            ..Move::to(FAILED)
        };
        claim.shift(&mut session, tenant, RESERVED, &closed).await?;
        Ok(())
    }

    /// The seller's wallet as it stands, and its version.
    async fn wallet(&self) -> Result<(Wallet, usize), Failed> {
        let stream = wallet_stream(self.seller());
        let of: [Param<'_>; 1] = [(&stream, Type::TEXT)];
        let folded = read(self.settlement, WALLET, &of, |events| {
            if crate::recovery::has_gap(&events) {
                return Err(unread());
            }
            let mut wallet = Wallet::default();
            for event in &events {
                let kind = text(event, "event_type")?;
                let folded = wallet.apply(kind, crate::recovery::payload(event));
                folded.map_err(|_| Failed("a wallet that does not fold".into()))?;
            }
            Ok((wallet, events.len()))
        });
        folded.await
    }

    /// `source` of what pays for labels: the cents the seller's wallet can spend. None with a test account,
    /// whose labels cost nothing.
    pub async fn spendable(&self) -> Result<Option<i64>, Failed> {
        if self.mode != "production" {
            return Ok(None);
        }
        let (wallet, _) = self.wallet().await?;
        // It is never negative, and always has its two decimals.
        let cents = wallet.spendable().replace('.', "").parse();
        cents.map(Some).map_err(|_| unread())
    }

    /// `release` of the seller's wallet: returns what was held for a purchase. With a test account nothing
    /// ever was.
    async fn release(&self, purchase: &str) -> Result<(), Failed> {
        if self.mode != "production" {
            return Ok(());
        }
        let stream = wallet_stream(self.seller());
        for tried in 1.. {
            let (wallet, version) = self.wallet().await?;
            let events = release(purchase, &wallet, &now());
            let events = events.map_err(|_| Failed("a hold that cannot be returned".into()))?;
            if events.is_empty() {
                return Ok(());
            }
            let events: Vec<NewEvent> = events
                .into_iter()
                .map(|(kind, payload)| NewEvent {
                    kind,
                    payload,
                    metadata: Value::Null,
                })
                .collect();
            let append = Append {
                stream: &stream,
                expected: Expected::Version(version as i64),
                context: self.context,
                events: &events,
            };
            let mut session = self.settlement.session().await?;
            match append_all(&mut session, &[append]).await {
                Err(StoreError::Conflict) if tried < WALLET_TRIES => {}
                Err(why) => return Err(why.into()),
                Ok(stored) => {
                    self.commits.record("settlement", &stored);
                    return Ok(());
                }
            }
        }
        Ok(())
    }
}
