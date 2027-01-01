//! The purchases of the labels of channel orders, as `postage.ts` finds them in
//! `fulfillment_postage_label_operations`: those of a batch, and those that keep an order's label.

use crate::{
    Row,
    batches::{label_key, void_key},
    label_operations::{Claim, Moved, New, Owner},
    packages::{package_stream, read, texts},
    pick_sources::{maybe, safe},
    text,
};
use chase_sets_api_mounts::{Commits, Failed, rows::unread};
use chase_sets_event_store::{
    Append, Context, DbError, Expected, NewEvent, Param, Pool, Session, StoreError, Type, append,
    column, now,
};
use chase_sets_fulfillment_postage_operation_runner::{
    PROVIDER,
    operation::{
        AMBIGUOUS, APPLIED, EXPIRE, FAILED, INVOKING, Move, RESERVED, SUCCEEDED, UNINSURED,
    },
    purchase::{
        Funding, Funds, Label, Reserved, Rule, Stop, Wallet, WalletEvent, release, wallet_stream,
    },
};
use chase_sets_payments_account_limits::Pools;
use chase_sets_projection_runner::js;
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
  operation.request_json->'package' IS NOT NULL AS is_planned,
  operation.request_json->'serviceLevel' AS service,
  operation.request_json->'insuranceAmount' AS insurance,
  operation.request_hash, operation.provider_shipment_id,
  operation.provider_result_json AS label,
  operation.operation_kind AS kind, operation.created_at AS made,
  CASE WHEN operation.operation_kind = 'purchase-return-label' THEN operation.request_json END AS intent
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

/// `listReturnLabelPurchases`: those of one order that are open or bought, in the order they were confirmed.
const RETURNS: &str = concat!(
    purchases!(
        "operation.tenant_id = $3
  AND operation.subject_id = $4
  AND operation.operation_kind = 'purchase-return-label'
  AND operation.provider_mode = $5
  AND operation.status IN ('reserved', 'invoking', 'ambiguous', 'provider-succeeded', 'effect-applied')"
    ),
    "
ORDER BY operation.created_at, operation.operation_id"
);

/// `lockUnshippedChannelLabel`: a label that was bought, held until the transaction ends. Marking its
/// package shipped takes the same lock.
const BOUGHT: &str = "\
SELECT CASE WHEN jsonb_typeof(request_json->'packageId') = 'string' THEN request_json->>'packageId'
  ELSE subject_id END
FROM fulfillment_postage_label_operations
WHERE operation_id = $1
  AND tenant_id = $2
  AND seller_account_id = $3
  AND subject_kind = 'channel-fulfillment-record'
  AND operation_kind = 'purchase-usps-label'
  AND status = 'effect-applied'
FOR UPDATE";
/// `channelLabelShipped`. It is read once the label is held, so that a package that was sent off before is
/// seen.
const SHIPPED: &str = "\
SELECT 1
FROM event_store_events
WHERE stream_id = $1
  AND event_type = 'fulfillment.channel-package.dispatched'
LIMIT 1";

const WALLET: &str = "\
SELECT stream_version, event_type, payload
FROM event_store_events
WHERE stream_id = $1
ORDER BY stream_version";

/// How long a request holds a purchase that it closes: `claimReservedPostageOperation`.
const HOLDS: i32 = 60;
/// How long a request holds one that it buys. The carrier's longest answers, to make the shipment and to
/// buy it, and storing what they were fit into it.
pub const BUYS: i32 = 120;
/// How often the seller's wallet is asked while others write to it.
const WALLET_TRIES: usize = 5;

/// Why a purchase was closed whose label the seller gave up.
pub const VOIDED: &str = "label-voided";
/// Why one closes that its seller dropped before it began.
pub const DROPPED: &str = "seller-dropped";
const NOT_COMBINED: &str = "combined-package-not-bought";
const PURCHASE: &str = "purchase-usps-label";
/// Why a purchase was closed that came after another one for the same label.
pub const TAKEN: &str = "active-target-conflict";

/// A purchase as it stood when it was read, or a void.
#[derive(Clone, Debug)]
pub struct Purchase {
    pub id: String,
    pub key: String,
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
    /// It says what it buys. One that was recorded only to be dropped does not.
    pub is_planned: bool,
    /// The carrier's service it buys, and the insurance it asks for.
    pub service: Option<String>,
    pub insurance: Option<String>,
    hash: Option<String>,
    /// The carrier's shipment that its label is bought for, once there is one.
    pub shipment: Option<String>,
    pub replaces: Option<String>,
    pub label: Value,
    pub kind: String,
    /// When it was recorded.
    pub made: String,
    /// All that was recorded of what a return label is bought for.
    pub intent: Value,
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
            is_planned: row.get("is_planned") == Some(&Value::Bool(true)),
            service: maybe(row, "service"),
            insurance: maybe(row, "insurance"),
            hash: maybe(row, "request_hash"),
            shipment: named("provider_shipment_id"),
            replaces: maybe(row, "replaces"),
            label: row.get("label").cloned().unwrap_or_default(),
            kind: text(row, "kind")?.to_owned(),
            made: text(row, "made")?.to_owned(),
            intent: row.get("intent").cloned().unwrap_or_default(),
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

#[cfg(test)]
impl Purchase {
    /// One of a return label, with nothing but how it stands.
    pub fn told(status: &str, is_real: bool) -> Self {
        let mode = if is_real { "production" } else { "test" };
        let row = serde_json::json!({
            "operation_id": "pop_1", "key_digest": "key", "subject_id": "cfr_1", "tenant_id": "tnt_1",
            "status": status, "provider_name": PROVIDER, "provider_mode": mode, "generation": 0,
            "kind": "purchase-return-label", "made": "2026-12-28T11:58:00.000Z",
        });
        let Value::Object(row) = row else {
            unreachable!("a row is an object")
        };
        Self::read(&row).unwrap_or_else(|_| unreachable!("a whole row"))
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
    /// What its label is bought with. None records it only so that it can be dropped.
    pub plan: Option<&'a Value>,
}

/// The first label of an order, or its place in another order's package, before it is recorded.
pub struct First<'a> {
    pub batch: &'a str,
    pub record: &'a str,
    pub tenant: &'a str,
    pub request: &'a Value,
}

/// A purchase to record.
pub struct Recorded<'a> {
    /// Names the confirmation, so that the same one again finds the same purchase.
    pub key: &'a str,
    pub kind: &'a str,
    pub hash: &'a str,
    /// Of all purchases that want the same one, one gets it.
    pub target: &'a str,
    pub record: &'a str,
    pub tenant: &'a str,
    pub request: &'a Value,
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
    /// Who says when money added by card stops waiting. None where nothing is paid: all of it waits.
    pub waits: Option<Pools<'a>>,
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

    /// The purchase, or the void, that a key names.
    pub async fn by_key(&self, tenant: &str, key: &str) -> Result<Option<Purchase>, Failed> {
        let found = self.by_keys(tenant, &[key]).await?;
        Ok(found.into_iter().next())
    }

    /// The return labels of an order that are open or bought, the oldest first, each with its void where its
    /// seller asked for one.
    pub async fn returns(
        &self,
        tenant: &str,
        record: &str,
    ) -> Result<Vec<(Purchase, Option<Purchase>)>, Failed> {
        let more: [Param<'_>; 3] = [
            (&tenant, Type::TEXT),
            (&record, Type::TEXT),
            (&self.mode, Type::TEXT),
        ];
        let purchases = self.find(RETURNS, &more).await?;
        let bought = purchases.iter().filter(|purchase| purchase.is(APPLIED));
        let keys: Vec<String> = bought.map(|purchase| void_key(&purchase.id)).collect();
        let keys: Vec<&str> = keys.iter().map(String::as_str).collect();
        let voids = self.by_keys(tenant, &keys).await?.into_iter();
        let mut voids: HashMap<String, Purchase> =
            voids.map(|void| (void.key.clone(), void)).collect();
        let purchases = purchases.into_iter().map(|purchase| {
            let void = voids.remove(&void_key(&purchase.id));
            (purchase, void)
        });
        Ok(purchases.collect())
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
        for (purchase, is_bought) in self.holds(records, |_| false).await? {
            let known = held.entry(purchase.subject).or_insert(true);
            *known = *known && is_bought;
        }
        Ok(held)
    }

    /// `heldBeside`: whether a label of these orders is kept by any purchase but this one and the places it
    /// has for its other orders.
    pub async fn is_held_beside(
        &self,
        records: &[&str],
        own: &str,
        batch: &str,
        lead: &str,
    ) -> Result<bool, Failed> {
        let is_own = |purchase: &Purchase| {
            let is_place = purchase.batch.as_deref() == Some(batch)
                && purchase.combined_into.as_deref() == Some(lead);
            purchase.id == own || is_place
        };
        Ok(!self.holds(records, is_own).await?.is_empty())
    }

    /// `labelsOf`: the labels an order has, and what keeps another one from being bought for it. The
    /// purchase that asks is left out.
    pub async fn standing(&self, record: &str, own: Option<&str>) -> Result<Standing, Failed> {
        let is_own = |purchase: &Purchase| own == Some(purchase.id.as_str());
        let held = self.holds(&[record], is_own).await?;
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
    /// fence of a combined order whose package was bought, or was not. The purchases of who asks are left
    /// out.
    async fn holds(
        &self,
        records: &[&str],
        is_own: impl Fn(&Purchase) -> bool,
    ) -> Result<Vec<(Purchase, bool)>, Failed> {
        let mut purchases = self.active(records).await?;
        purchases.retain(|purchase| purchase.holds(self.mode) && !is_own(purchase));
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

    /// `followPackages`: ends the places of these orders in a package whose purchase was closed.
    pub async fn follow_lead(
        &self,
        batch: &str,
        others: &[&str],
        lead: &Purchase,
    ) -> Result<(), Failed> {
        let keys: Vec<String> = others.iter().map(|other| label_key(batch, other)).collect();
        let keys: Vec<&str> = keys.iter().map(String::as_str).collect();
        for place in self.by_keys(&lead.tenant, &keys).await? {
            let is_own = others.contains(&place.subject.as_str());
            if is_own && place.is(RESERVED) {
                self.follow(&place, Some(lead)).await?;
            }
        }
        Ok(())
    }

    /// `reserveAnother`: records the purchase of another label, or finds the one there is. It keeps one
    /// target for as long as the order has the labels its review showed, so of all that were confirmed
    /// from that review one is bought.
    pub async fn reserve(&self, another: &Another<'_>) -> Result<Purchase, Failed> {
        let basis = another.intent["basis"].as_str().ok_or_else(unread)?;
        let target = format!("{}:another:{basis}", target(another.record, self.mode));
        let unplanned = json!({
            "batch": another.batch,
            "subjectId": another.record,
            "another": another.intent["reason"],
        });
        let first = First {
            batch: another.batch,
            record: another.record,
            tenant: another.tenant,
            request: another.plan.unwrap_or(&unplanned),
        };
        self.record_label(&first, &target, &another.hash()).await
    }

    /// Records the purchase of an order's first label, or finds the one there is. It is closed where another
    /// purchase has that label.
    pub async fn reserve_first(&self, first: &First<'_>) -> Result<Purchase, Failed> {
        let hash = crate::recovery::hex(js::stringify(first.request));
        let target = target(first.record, self.mode);
        self.record_label(first, &target, &hash).await
    }

    async fn record_label(
        &self,
        first: &First<'_>,
        target: &str,
        hash: &str,
    ) -> Result<Purchase, Failed> {
        let recorded = Recorded {
            key: &label_key(first.batch, first.record),
            kind: PURCHASE,
            hash,
            target,
            record: first.record,
            tenant: first.tenant,
            request: first.request,
        };
        self.record(&recorded).await
    }

    /// `reservePostageOperation`: records a purchase, or finds the one there is.
    pub async fn record(&self, recorded: &Recorded<'_>) -> Result<Purchase, Failed> {
        let at = now();
        let new = New {
            digest: recorded.key,
            kind: recorded.kind,
            hash: recorded.hash,
            target: recorded.target,
            mode: self.mode,
            request: recorded.request,
            at: &at,
        };
        let owner = Owner {
            tenant: recorded.tenant,
            seller: self.seller(),
            subject: recorded.record,
        };
        for is_late in [false, true] {
            let mut session = self.db.session().await?;
            owner
                .reserve_for_record(&mut session, &new, is_late)
                .await?;
            drop(session);
            if let Some(found) = self.by_key(recorded.tenant, recorded.key).await? {
                let is_same = found.subject == recorded.record
                    && found.target.as_deref() == Some(recorded.target)
                    && found.hash.as_deref() == Some(recorded.hash);
                return is_same.then_some(found).ok_or_else(|| {
                    Failed("a purchase whose key was used for another label".into())
                });
            }
        }
        Err(Failed(
            "an order whose seller and tenant are not known".into(),
        ))
    }

    /// A purchase as it stands now.
    pub async fn again(&self, purchase: &Purchase) -> Result<Option<Purchase>, Failed> {
        self.by_key(&purchase.tenant, &purchase.key).await
    }

    /// `expireInvoking`: a purchase whose request stopped answering, as one of which nobody knows what came.
    /// It stays as it is while a request may still have it.
    pub async fn expire(&self, purchase: Purchase) -> Result<Purchase, Failed> {
        let mut session = self.db.session().await?;
        let at = now();
        let of: [Param<'_>; 3] = [
            (&purchase.id, Type::TEXT),
            (&purchase.tenant, Type::TEXT),
            (&at, Type::TEXT),
        ];
        session.execute(EXPIRE, &of).await?;
        drop(session);
        Ok(self.again(&purchase).await?.unwrap_or(purchase))
    }

    /// Takes a purchase as it was read, unless somebody has it.
    pub async fn claim(&self, purchase: &Purchase, seconds: i32) -> Result<Option<Claim>, Failed> {
        let mut session = self.db.session().await?;
        let (tenant, id) = (purchase.tenant.as_str(), purchase.id.clone());
        let (generation, status) = (purchase.generation, purchase.status.as_str());
        Ok(Claim::of(&mut session, tenant, id, generation, status, seconds).await?)
    }

    /// `standsUnshipped`: whether a label was bought and its package was not sent off.
    pub async fn stands_unshipped(&self, tenant: &str, purchase: &str) -> Result<bool, Failed> {
        let mut session = self.db.session().await?;
        session.begin().await?;
        let stands = self.is_unshipped(&mut session, tenant, purchase).await?;
        session.commit().await?;
        Ok(stands)
    }

    /// The same in a transaction, which keeps the label as it is until it ends.
    pub async fn is_unshipped(
        &self,
        session: &mut Session,
        tenant: &str,
        purchase: &str,
    ) -> Result<bool, DbError> {
        let seller = self.seller();
        let of: [Param<'_>; 3] = [
            (&purchase, Type::TEXT),
            (&tenant, Type::TEXT),
            (&seller, Type::TEXT),
        ];
        let rows = session.query(BOUGHT, &of).await?;
        let package: Option<&str> = rows.first().map(|row| column(row, 0)).transpose()?;
        let Some(package) = package else {
            return Ok(false);
        };
        let stream = package_stream(package);
        let sent = session.query(SHIPPED, &[(&stream, Type::TEXT)]).await?;
        Ok(sent.is_empty())
    }

    /// `closeUnstarted`: closes a purchase that is recorded and did not begin, unless somebody has it.
    /// Whoever buys it takes the same claim, so it is either closed or bought.
    pub async fn close_unstarted(&self, purchase: &Purchase, why: &str) -> Result<(), Failed> {
        if let Some(claim) = self.claim(purchase, HOLDS).await? {
            let why = purchase.why.as_deref().unwrap_or(why);
            self.close_unbought(&claim, &purchase.tenant, RESERVED, why)
                .await?;
        }
        Ok(())
    }

    /// `closeUnbought`: closes a purchase that bought nothing, and only while the claim holds. Why it closes
    /// is recorded before its money goes back: from then on any request only finishes closing it. Whether
    /// this request closed it.
    pub async fn close_unbought(
        &self,
        claim: &Claim,
        tenant: &str,
        from: &str,
        why: &str,
    ) -> Result<bool, Failed> {
        let closing = Move {
            // A label the carrier sold was asked for, whatever becomes of it.
            invoked: (why != UNINSURED).then_some(false),
            why: Some(why),
            ..Move::to(RESERVED)
        };
        let mut session = self.db.session().await?;
        // One that was reserved stays so, and that it stands there says nothing of whether this was stored.
        let moved = claim.shift(&mut session, tenant, from, &closing).await?;
        drop(session);
        if moved != Moved::Now {
            return Ok(false);
        }
        let released = self.release(&claim.id).await;
        let mut session = self.db.session().await?;
        if let Err(error) = released {
            tracing::warn!(operation = %claim.id, %error, "A label's hold could not be returned.");
            // The reconciliation finishes it.
            let _ = claim.release(&mut session, tenant).await;
            return Ok(false);
        }
        let at = now();
        let closed = Move {
            why: Some(why),
            completed: Some(&at),
            ..Move::to(FAILED)
        };
        let moved = claim.shift(&mut session, tenant, RESERVED, &closed).await?;
        Ok(moved == Moved::Now)
    }

    /// Closes a purchase the carrier refused before it sold anything. The claim may have lapsed while the carrier
    /// answered: the refusal still closes the purchase then, unless another request took it since.
    pub async fn close_refused(
        &self,
        claim: &Claim,
        tenant: &str,
        why: &str,
    ) -> Result<bool, Failed> {
        let mut session = self.db.session().await?;
        let at = now();
        let of: [Param<'_>; 3] = [
            (&claim.id, Type::TEXT),
            (&tenant, Type::TEXT),
            (&at, Type::TEXT),
        ];
        session.execute(EXPIRE, &of).await?;
        let again = claim.again(&mut session, tenant, HOLDS).await?;
        drop(session);
        let (claim, from) = match &again {
            Some(again) => (again, AMBIGUOUS),
            None => (claim, INVOKING),
        };
        self.close_unbought(claim, tenant, from, why).await
    }

    /// `finalize`: charges a bought label's hold, and closes its purchase.
    pub async fn charge(
        &self,
        claim: &Claim,
        tenant: &str,
        funds: &Funds<'_>,
        label: &Value,
    ) -> Result<(), Failed> {
        let label = Label::read(label).ok_or_else(unread)?;
        let asks = |wallet: &Wallet| funds.fundings(wallet, &label);
        let settled = self.pays(asks, |wallet, at, rule| {
            funds.settle(wallet, &label, at, rule)
        });
        if settled.await?.unwrap_or(false) {
            tracing::warn!(operation = %claim.id, "A label was charged whose hold had ended.");
        }
        let applied = Move {
            completed: Some(&label.at),
            ..Move::to(APPLIED)
        };
        let mut session = self.db.session().await?;
        claim
            .shift(&mut session, tenant, SUCCEEDED, &applied)
            .await?;
        Ok(())
    }

    /// `reserve` of the seller's wallet: whether the whole price of a label is held for its purchase. A test
    /// label costs nothing.
    pub async fn hold(&self, funds: &Funds<'_>) -> Result<Reserved, Failed> {
        let asks = |wallet: &Wallet| Ok(wallet.fundings());
        let held = self.pays(asks, |wallet, at, rule| funds.reserve(wallet, at, rule));
        Ok(held.await?.unwrap_or(Reserved::Held))
    }

    /// The rule for the seller's money added by card, at a moment.
    async fn rule(&self, at: &str, fundings: &[Funding]) -> Rule {
        let Some(mut waits) = self.waits else {
            return Rule::default();
        };
        let warn = |line: &str| tracing::warn!("{line}");
        Rule::asked(&mut waits, self.seller(), at, fundings, warn).await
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

    /// `source` of what pays for labels: the cents the seller's wallet can spend now. None with a test account,
    /// whose labels cost nothing.
    pub async fn spendable(&self) -> Result<Option<i64>, Failed> {
        if self.mode != "production" {
            return Ok(None);
        }
        let (wallet, _) = self.wallet().await?;
        // It is never negative, and always has its two decimals.
        let rule = self.rule(&now(), &wallet.fundings()).await;
        let cents = wallet.spendable(&rule).replace('.', "").parse();
        cents.map(Some).map_err(|_| unread())
    }

    /// `release` of the seller's wallet: returns what was held for a purchase.
    pub async fn release(&self, purchase: &str) -> Result<(), Failed> {
        let credited = self.gives_back(|wallet, at| release(purchase, wallet, at));
        credited.await
    }

    /// Stores what gives the seller's wallet something back, which takes none of its money.
    pub async fn gives_back(
        &self,
        make: impl Fn(&Wallet, &str) -> Result<Vec<WalletEvent>, Stop>,
    ) -> Result<(), Failed> {
        let made = |wallet: &Wallet, at: &str, _: &Rule| Ok((make(wallet, at)?, ()));
        self.pays(|_| Ok(Vec::new()), made).await.map(|_| ())
    }

    /// Stores what is made of the seller's wallet as it stands, and says what came of it. None with a test
    /// account, for whose labels nothing is ever held or charged. `asks` names the money added by card whose
    /// wait decides it.
    async fn pays<T>(
        &self,
        asks: impl Fn(&Wallet) -> Result<Vec<Funding>, Stop>,
        make: impl Fn(&Wallet, &str, &Rule) -> Result<(Vec<WalletEvent>, T), Stop>,
    ) -> Result<Option<T>, Failed> {
        if self.mode != "production" {
            return Ok(None);
        }
        let stream = wallet_stream(self.seller());
        let mut tried = 1;
        loop {
            let (wallet, version) = self.wallet().await?;
            let refuses = |_| Failed("a wallet that refuses this".into());
            let at = now();
            let rule = self.rule(&at, &asks(&wallet).map_err(refuses)?).await;
            let (events, came) = make(&wallet, &at, &rule).map_err(refuses)?;
            if events.is_empty() {
                return Ok(Some(came));
            }
            let events = events.into_iter().map(|(kind, payload)| NewEvent {
                kind,
                payload,
                metadata: Value::Null,
            });
            let events: Vec<NewEvent> = events.collect();
            let paid = Append {
                stream: &stream,
                expected: Expected::Version(version as i64),
                context: self.context,
                events: &events,
            };
            let mut session = self.settlement.session().await?;
            match append(&mut session, paid).await {
                Err(StoreError::Conflict) if tried < WALLET_TRIES => tried += 1,
                Err(why) => return Err(why.into()),
                Ok(stored) => {
                    self.commits.record("settlement", &stored);
                    return Ok(Some(came));
                }
            }
        }
    }
}
