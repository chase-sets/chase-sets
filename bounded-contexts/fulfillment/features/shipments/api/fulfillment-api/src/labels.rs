//! Buys and voids the label of a shipment that a seller packed: `purchaseUspsLabel` and `voidLabel` in
//! `runtime.ts`, for a request that has a key.
//!
//! The operation is stored as `invoking` before the carrier is asked, and the carrier is asked once.
//! Whatever becomes of the answer, no other request asks for the same label again: what is not known for
//! certain is left to the reconciliation, which can look it up.

use crate::{
    NAME, Row,
    changes::{Stop, history, is_free, is_json},
    label_operations::{Claim, Moved, New, Operation, Owner, provider_key},
    label_request::{Asked, Planned, Wanted, hash},
    recovery::{POISONED, are_of, attempt_stream, digest, has_gap, payload, receipt, said, stored},
    setup::acting_for,
    shipments::NOT_FOUND,
    text,
};
use chase_sets_api_mounts::{
    Answer, Call, Commits, Failed, coerce,
    rows::{self, Bind, all},
};
use chase_sets_easypost::{Bought, EasyPost};
use chase_sets_event_store::{
    Append, Context, DbError, Expected, NewEvent, Pool, Session, StoreError, Stored, append, now,
    read_recorded,
};
use chase_sets_fulfillment_order_source_runner::shipment::stream;
use chase_sets_fulfillment_postage_operation_runner::{
    PROVIDER,
    carrier::{self, Closed, Lost},
    operation::{
        ACCOUNT_CHANGED, AMBIGUOUS, APPLIED, BEFORE_BUYING, FAILED, FAILED_BEFORE_CARRIER,
        INVOKING, Move, NOT_NEEDED, NOT_PURCHASED, PAYMENT_DISPUTED, SUCCEEDED, UNINSURED,
        UNINSURED_CODE, UNINSURED_WORDS, UNKNOWN,
    },
    shipment::{Event, Halt, Kind, Shipment, Sold},
};
use serde_json::{Value, json};
use std::time::{Duration, Instant};

const PURCHASE: &str = "purchase-usps-label";
const VOID: &str = "void-label";

/// How long a step is tried again after the carrier answered, and how often. Nobody else knows the answer
/// until it is stored.
const INSISTS: Duration = Duration::from_secs(20);
const PAUSE: Duration = Duration::from_millis(250);
/// More events than any shipment has.
const MOST: usize = 10_000;

/// `getSellerShipment`, of what a label needs. The end of a purchase's target is the last void's time as
/// JavaScript writes a `Date` into a text.
const PAGE: &str = r#"SELECT
  page.shipping_origin_snapshot AS origin,
  page.shipping_destination_snapshot AS destination,
  page.shipping_plan_snapshot AS plan,
  page.postage_provider_name AS provider,
  page.postage_provider_mode AS mode,
  page.postage_provider_shipment_id AS sold_shipment,
  page.postage_provider_label_id AS sold_label,
  page.tracking_identifier AS tracking,
  'purchase:' || page.shipment_id || ':' || COALESCE(
    to_char(page.label_voided_at AT TIME ZONE 'UTC',
      'Dy Mon DD YYYY HH24:MI:SS "GMT+0000 (Coordinated Universal Time)"'),
    'initial'
  ) AS purchase
FROM fulfillment_shipment_pages AS page
WHERE page.shipment_id = $1
  AND page.seller_account_id = $2"#;

const POLICY_CODE: &str = "postage_policy_validation_failed";
pub(crate) const KEY_USED: &str =
    "This idempotency key was already used for another request. Use a new key.";
const OTHER_COMMAND: &str =
    "Idempotency key was already used for a different Fulfillment subject command.";
const TAKEN: &str = "Another immutable postage operation already owns this label target.";
const NO_LABEL: &str = "Shipment does not have a purchased label.";
const SOLD_ELSEWHERE: &str = "We changed postage accounts after this label was bought, so it can't be voided here. Contact support to void it.";
const VOIDED_ELSEWHERE: &str = "We changed postage accounts after this label was bought, so we can't check its refund here. Contact support before you use the label.";
const UNNEEDED: &str =
    "This shipment no longer needs the label from this purchase. You were not charged for it.";
const UNSOLD: &str = "The carrier sold no label for this purchase. Start a new one.";
const HELD: &str = "No label was bought, because the order's payment was disputed first. You can buy one if the dispute is won.";

/// What is asked for.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Act {
    Buy,
    Void,
}

/// A label that was bought, by the version its shipment has with it.
pub(crate) type Bill = (i64, String);

/// Buys or voids a label for a caller who may. `easypost` is None where this host has no account at the
/// carrier; the TypeScript API answers then.
pub async fn make(
    db: &Pool,
    easypost: Option<&EasyPost>,
    call: Call,
    key: &str,
    act: Act,
) -> Result<Answer, Failed> {
    let caller = call.signed_in()?.clone();
    // Only a request whose body was read can be handed on.
    let body = match call.body.read().await {
        Ok(body) => body,
        Err(refused) => return Ok(refused),
    };
    let Some(easypost) = easypost else {
        return Ok(Answer::relayed());
    };
    let asked = match act {
        Act::Void => None,
        Act::Buy => match coerce::parse(&body) {
            Some(body) => Some(Asked::read(&body)),
            // JavaScript reads it, and this host does not.
            None if is_json(&body) => return Ok(Answer::relayed()),
            None => return Err(Failed("a body that is not JSON".into())),
        },
    };
    let shipment = call.params.get("id");
    let context = acting_for(&caller, call.trace);
    let maker = Maker::new(db, easypost, &context, shipment, key, call.commits);
    let (made, code) = match asked {
        None => (maker.void().await.map(voided), "label_void_failed"),
        Some(asked) => {
            let made = match asked {
                Some(asked) => maker.buy(&asked).await.map(bought),
                None => Err(Failed("a body that could not be read".into()).into()),
            };
            (made, "label_purchase_failed")
        }
    };
    Ok(match made {
        Ok(mut told) => {
            told["id"] = shipment.into();
            Answer::ok(told)
        }
        Err(stop) => stop.answer(code),
    })
}

fn bought((version, tracking): Bill) -> Value {
    json!({
        "id": null, "version": version, "status": "label-attached", "trackingIdentifier": tracking,
    })
}

fn voided(version: i64) -> Value {
    json!({ "id": null, "version": version, "status": "label-voided" })
}

/// What the read model has of a shipment for its label.
struct Page(Row);

impl Page {
    fn json(&self, column: &str) -> &Value {
        self.0.get(column).unwrap_or(&Value::Null)
    }

    /// A text that is there and not empty.
    fn named(&self, column: &str) -> Option<&str> {
        self.json(column).as_str().filter(|text| !text.is_empty())
    }
}

/// A shipment as it is stored now.
struct Loaded {
    version: i64,
    shipment: Shipment,
    last: Option<Stored>,
}

/// Whose the operation of a request is.
enum Reserved {
    /// This request's, which may ask the carrier.
    New(Claim),
    /// An earlier one's with the same key, for the same.
    Earlier(Box<Operation>),
}

/// Why a step was not done.
enum Trouble {
    /// It may work the next time: the database was away, or another writer was first.
    Passing(Failed),
    Final(Stop),
}

impl From<DbError> for Trouble {
    fn from(error: DbError) -> Self {
        match error {
            DbError::Column => Self::Final(error.into()),
            _ => Self::Passing(error.into()),
        }
    }
}

impl From<StoreError> for Trouble {
    fn from(error: StoreError) -> Self {
        match error {
            StoreError::Db(error) => error.into(),
            StoreError::Conflict => Self::Passing(error.into()),
            _ => Self::Final(error.into()),
        }
    }
}

impl From<Stop> for Trouble {
    fn from(stop: Stop) -> Self {
        Self::Final(stop)
    }
}

impl From<Halt> for Trouble {
    fn from(halt: Halt) -> Self {
        Self::Final(stop(halt))
    }
}

fn stop(halt: Halt) -> Stop {
    match halt {
        Halt::Poisoned => Stop::told(POISONED),
        Halt::Refused("") => Failed("a shipment whose history does not fold".into()).into(),
        Halt::Refused(words) => Stop::told(words),
    }
}

/// How long a step has been tried.
struct Patience(Instant);

impl Patience {
    fn new() -> Self {
        Self(Instant::now())
    }

    /// Waits for the next try, or gives up.
    async fn wait(&self, trouble: Trouble) -> Result<(), Stop> {
        match trouble {
            Trouble::Final(stop) => Err(stop),
            Trouble::Passing(why) if self.0.elapsed() >= INSISTS => Err(why.into()),
            Trouble::Passing(_) => {
                tokio::time::sleep(PAUSE).await;
                Ok(())
            }
        }
    }
}

/// One attempt at a label: whose it is, and by which key.
pub(crate) struct Maker<'a> {
    db: &'a Pool,
    easypost: &'a EasyPost,
    owner: Owner<'a>,
    key: &'a str,
    digest: String,
    context: &'a Context,
    commits: Commits,
}

impl<'a> Maker<'a> {
    /// For the account of the context.
    pub fn new(
        db: &'a Pool,
        easypost: &'a EasyPost,
        context: &'a Context,
        shipment: &'a str,
        key: &'a str,
        commits: Commits,
    ) -> Self {
        let owner = Owner {
            tenant: &context.tenant_id,
            seller: &context.for_account_id,
            subject: shipment,
        };
        Self {
            db,
            easypost,
            owner,
            key,
            digest: digest(owner.tenant, owner.seller, key),
            context,
            commits,
        }
    }
}

impl Maker<'_> {
    pub async fn buy(&self, asked: &Asked) -> Result<Bill, Stop> {
        let (shipment, page) = self.own().await?;
        let at = now();
        let planned = Planned {
            origin: page.json("origin"),
            destination: page.json("destination"),
            plan: page.json("plan"),
        };
        let user = &self.context.performed_by_user_id;
        let wanted = Wanted::new(self.owner.subject, asked, &planned, user, &at)?;
        if let Some(words) = wanted.refusal {
            self.refuse(words).await?;
            return Err(Stop::told(words));
        }
        let prior = self.find().await?;
        if prior.is_none() {
            shipment.may_buy().map_err(stop)?;
            is_free(self.db, shipment.order()).await?;
            // Read after the shipment: when this key made the step that let it take a label, that is
            // found here.
            self.is_new_key().await?;
        }
        // A repeat is about the label it asked for first, also after that one was voided.
        let target = prior.and_then(|prior| prior.target);
        let target = match target {
            Some(target) => target,
            None => text(&page.0, "purchase")?.to_owned(),
        };
        let (request, asks) = (&wanted.request, wanted.asks());
        let reserved = self.reserve(PURCHASE, &target, request, &asks, &at).await?;
        let claim = match reserved {
            Reserved::New(claim) => claim,
            Reserved::Earlier(earlier) => return self.bought_before(*earlier).await,
        };
        if let Err(held) = is_free(self.db, shipment.order()).await {
            return Err(self.unasked(&claim, "purchase", held).await);
        }
        let key = provider_key(&self.digest);
        let label = match carrier::purchase(self.easypost, &key, &wanted.request).await {
            Ok(label) => label.at(Kind::Purchase, &now()),
            Err(lost) => return Err(self.unsold(&claim, lost).await),
        };
        self.keep(
            &claim,
            &label,
            "Postage label purchase claim was lost after invocation; reconciliation is required.",
        )
        .await?;
        let decide = |shipment: &Shipment| {
            let sold = Sold::read(&label.result).ok_or(Halt::Poisoned)?;
            if shipment.knows(&sold) {
                return Ok(Vec::new());
            }
            let event = shipment.attached(&label.result, wanted.override_audit.clone())?;
            Ok(vec![event])
        };
        let completed = label.result["purchasedAt"].as_str().unwrap_or_default();
        let or = "Postage label finalization requires reconciliation.";
        let version = self.apply(&claim, completed, decide, or).await?;
        let [_, _, tracking] = label.ids;
        Ok((version, tracking))
    }

    /// The version the shipment has without its label.
    pub async fn void(&self) -> Result<i64, Stop> {
        let (shipment, page) = self.own().await?;
        let prior = self.find().await?;
        // The shipment has no label any more, so a repeat of a finished void is answered before one is
        // looked for.
        if let Some(prior) = &prior
            && prior.kind == VOID
            && prior.status == APPLIED
        {
            return self.version().await;
        }
        let named = |column| page.named(column).ok_or(Stop::told(NO_LABEL));
        let (parcel, label) = (named("sold_shipment")?, named("sold_label")?);
        let tracking = named("tracking")?;
        let request = json!({
            "providerShipmentId": parcel, "providerLabelId": label, "trackingIdentifier": tracking,
        });
        shipment.takes(Kind::Void, &request, None).map_err(stop)?;
        // The account in use knows nothing of another's label. A repeat still gets its own void's answer.
        let is_elsewhere = page
            .named("provider")
            .zip(page.named("mode"))
            .is_some_and(|(name, mode)| name != PROVIDER || mode != self.mode());
        if is_elsewhere && prior.is_none() {
            return Err(Stop::told(SOLD_ELSEWHERE));
        }
        let target = format!("void:{}:{label}", self.owner.subject);
        let reserved = self
            .reserve(VOID, &target, &request, &request, &now())
            .await?;
        let claim = match reserved {
            Reserved::New(claim) => claim,
            Reserved::Earlier(earlier) => return self.voided_before(*earlier).await,
        };
        let answer = match carrier::void(self.easypost, &request).await {
            Ok(answer) => answer.at(Kind::Void, &now()),
            Err(lost) => {
                let code = match lost {
                    Lost::Unknown(code) => code,
                    Lost::Unbought(_) | Lost::Uninsured(_) => "carrier-unreadable".into(),
                };
                return Err(self.unknown(&claim, &code, "void").await);
            }
        };
        let or = "Postage label void result requires reconciliation.";
        self.keep(&claim, &answer, or).await?;
        let decide = |shipment: &Shipment| shipment.void_as_told(&request, None, &answer.result);
        let completed = answer.result["voidedAt"].as_str().unwrap_or_default();
        let or = "Postage label void finalization requires reconciliation.";
        self.apply(&claim, completed, decide, or).await
    }

    fn mode(&self) -> &'static str {
        self.easypost.mode().as_str()
    }

    /// `requireSellerShipment`: the shipment, if it is the seller's, and its page.
    async fn own(&self) -> Result<(Shipment, Page), Stop> {
        let Owner {
            tenant,
            seller,
            subject: shipment,
        } = self.owner;
        let events = history(self.db, shipment, [tenant, seller]).await?;
        let of = events.iter().map(|event| {
            let kind = said(event, "event_type").map_err(|_| rows::unread())?;
            Ok((kind, payload(event)))
        });
        let folded = Shipment::of(of.collect::<Result<Vec<_>, Failed>>()?).map_err(stop)?;
        if !are_of(&events, tenant) {
            return Err(Stop::told(POISONED));
        }
        let page = all(self.db, PAGE, &[shipment, seller].map(Bind::Text)).await?;
        let page = page.into_iter().next().ok_or(Stop::told(NOT_FOUND))?;
        Ok((folded, Page(page)))
    }

    /// The shipment as a transaction finds it.
    async fn load(&self, session: &mut Session) -> Result<Loaded, Trouble> {
        let mut events = read_recorded(session, &stream(self.owner.subject), MOST).await?;
        let of = events
            .iter()
            .map(|one| (one.event.kind.as_str(), &one.event.payload));
        let shipment = Shipment::of(of)?;
        if events.is_empty() || events.iter().any(|one| one.tenant_id != self.owner.tenant) {
            return Err(Stop::told(POISONED).into());
        }
        Ok(Loaded {
            version: events.len() as i64,
            shipment,
            last: events.pop().map(|last| last.event),
        })
    }

    /// `getShipmentVersion`
    async fn version(&self) -> Result<i64, Stop> {
        let events = stored(self.db, &stream(self.owner.subject)).await?;
        Ok(events.len() as i64)
    }

    async fn find(&self) -> Result<Option<Operation>, Stop> {
        let mut session = self.db.session().await?;
        Ok(self.owner.find(&mut session, &self.digest).await?)
    }

    /// Refuses a key that another step of the shipment was made with.
    async fn is_new_key(&self) -> Result<(), Stop> {
        let Owner {
            tenant,
            seller,
            subject: shipment,
        } = self.owner;
        let attempt = stored(self.db, &attempt_stream(tenant, seller, self.key)).await?;
        if has_gap(&attempt) {
            return Err(StoreError::History.into());
        }
        match receipt(&attempt, tenant, shipment) {
            Ok(None) => Ok(()),
            Ok(Some(_)) => Err(Stop::told(KEY_USED)),
            Err(words) => Err(Stop::told(words)),
        }
    }

    /// Stores the operation and takes it to `invoking`, or finds the one this key has already. Unless the
    /// commit is certain the carrier is not asked, and what may have been stored is closed.
    async fn reserve(
        &self,
        kind: &str,
        target: &str,
        request: &Value,
        asks: &Value,
        at: &str,
    ) -> Result<Reserved, Stop> {
        let Owner {
            tenant,
            seller,
            subject: shipment,
        } = self.owner;
        let hash = hash([tenant, seller, shipment], kind, target, asks);
        let new = New {
            digest: &self.digest,
            kind,
            hash: &hash,
            target,
            mode: self.mode(),
            request,
            at,
        };
        let mut session = self.db.session().await?;
        session.begin().await?;
        if let Some(id) = self.owner.reserve(&mut session, &new, false).await? {
            let claim = self.owner.take(&mut session, id).await?;
            let claim = claim.ok_or(Failed("a new operation that could not be taken".into()))?;
            let Err(error) = session.commit().await else {
                return Ok(Reserved::New(claim));
            };
            let stop = error.into();
            if matches!(self.find().await, Ok(None)) {
                return Err(stop);
            }
            let act = if kind == VOID { "void" } else { "purchase" };
            return Err(self.unasked(&claim, act, stop).await);
        }
        if let Some(earlier) = self.owner.find(&mut session, &self.digest).await? {
            session.rollback().await?;
            let is_same = earlier.kind == kind
                && earlier.target.as_deref() == Some(target)
                && earlier.hash.as_deref() == Some(&*hash);
            if !is_same {
                return Err(Stop::told(OTHER_COMMAND));
            }
            if earlier.why.as_deref() == Some("active-target-conflict") {
                return Err(Stop::told(TAKEN));
            }
            return Ok(Reserved::Earlier(earlier.into()));
        }
        let late = self.owner.reserve(&mut session, &new, true).await?;
        if late.is_none() && self.owner.find(&mut session, &self.digest).await?.is_none() {
            return Err(Failed("a shipment without a tenant of its own".into()).into());
        }
        session.commit().await?;
        Err(Stop::told(TAKEN))
    }

    /// Moves the operation on from `invoking`. No other request can.
    async fn answered(&self, claim: &Claim, to: &Move<'_>) -> Result<Moved, Stop> {
        let patience = Patience::new();
        loop {
            match self.answered_once(claim, to).await {
                Ok(moved) => return Ok(moved),
                Err(error) => patience.wait(error.into()).await?,
            }
        }
    }

    async fn answered_once(&self, claim: &Claim, to: &Move<'_>) -> Result<Moved, DbError> {
        let mut session = self.db.session().await?;
        claim
            .shift(&mut session, self.owner.tenant, INVOKING, to)
            .await
    }

    /// Stores what the carrier answered.
    async fn keep(
        &self,
        claim: &Claim,
        answer: &carrier::Answer,
        or: &'static str,
    ) -> Result<(), Stop> {
        let result = answer.result.to_string();
        let to = Move {
            invoked: Some(true),
            ids: answer.ids.each_ref().map(|id| Some(id.as_str())),
            result: Some(&result),
            ..Move::to(SUCCEEDED)
        };
        match self.answered(claim, &to).await? {
            Moved::Lost => Err(Stop::told(or)),
            Moved::Now | Moved::Before => Ok(()),
        }
    }

    /// Records what a stored answer means for the shipment and ends the operation, both or neither. The
    /// version the shipment has then.
    async fn apply(
        &self,
        claim: &Claim,
        completed: &str,
        decide: impl Fn(&Shipment) -> Result<Vec<Event>, Halt> + Sync,
        or: &'static str,
    ) -> Result<i64, Stop> {
        let patience = Patience::new();
        loop {
            match self.apply_once(claim, completed, &decide, or).await {
                Ok(version) => return Ok(version),
                Err(trouble) => patience.wait(trouble).await?,
            }
        }
    }

    async fn apply_once(
        &self,
        claim: &Claim,
        completed: &str,
        decide: &(impl Fn(&Shipment) -> Result<Vec<Event>, Halt> + Sync),
        or: &'static str,
    ) -> Result<i64, Trouble> {
        let mut session = self.db.session().await?;
        session.begin().await?;
        let to = Move {
            completed: Some(completed),
            ..Move::to(APPLIED)
        };
        let moved = claim
            .shift(&mut session, self.owner.tenant, SUCCEEDED, &to)
            .await?;
        let loaded = self.load(&mut session).await?;
        match moved {
            Moved::Now => {
                let events = decide(&loaded.shipment)?;
                self.append(session, loaded.version, events).await
            }
            // It was stored, and only the answer to its commit was lost.
            Moved::Before => {
                self.commits.record(NAME, loaded.last.as_slice());
                Ok(loaded.version)
            }
            Moved::Lost => Err(Stop::told(or).into()),
        }
    }

    /// Appends to the shipment and commits what the session has open.
    async fn append(
        &self,
        mut session: Session,
        version: i64,
        events: Vec<Event>,
    ) -> Result<i64, Trouble> {
        let events: Vec<NewEvent> = events
            .into_iter()
            .map(|(kind, payload)| NewEvent {
                kind,
                payload,
                metadata: Value::Null,
            })
            .collect();
        let to = Append {
            stream: &stream(self.owner.subject),
            expected: Expected::Version(version),
            context: self.context,
            events: &events,
        };
        let stored = append(&mut session, to).await?;
        session.commit().await?;
        self.commits.record(NAME, &stored);
        Ok(version + events.len() as i64)
    }

    /// What a purchase that bought nothing records on a shipment that still waits for a label.
    fn failed(&self, of: &Shipment, code: &str, words: &str) -> Result<Event, Halt> {
        of.purchase_failed([PROVIDER, self.mode()], code, words, &now())
    }

    /// Records that the shipment's postage policy does not allow the label asked for.
    async fn refuse(&self, words: &str) -> Result<(), Stop> {
        let patience = Patience::new();
        loop {
            match self.refuse_once(words).await {
                Ok(_) => return Ok(()),
                Err(trouble) => patience.wait(trouble).await?,
            }
        }
    }

    async fn refuse_once(&self, words: &str) -> Result<i64, Trouble> {
        let mut session = self.db.session().await?;
        session.begin().await?;
        let loaded = self.load(&mut session).await?;
        let event = self.failed(&loaded.shipment, POLICY_CODE, words)?;
        self.append(session, loaded.version, vec![event]).await
    }

    /// Ends a purchase that gave no label to use, and says what its seller is told.
    async fn unsold(&self, claim: &Claim, lost: Lost) -> Stop {
        let (is_ended, words) = match &lost {
            Lost::Unbought(closed) => (self.close(claim, closed).await, &*closed.message),
            Lost::Uninsured(label) => (self.give_back(claim, label).await, UNINSURED_WORDS),
            Lost::Unknown(code) => return self.unknown(claim, code, "purchase").await,
        };
        match is_ended {
            Ok(true) => Stop::Told(words.to_owned().into()),
            Ok(false) => self.unknown(claim, "claim-lost", "purchase").await,
            Err(stop) => stop,
        }
    }

    /// Ends an operation that did not get as far as the carrier: its order was held, or something failed. So the
    /// reconciliation does not finish later what its seller was told had failed.
    async fn unasked(&self, claim: &Claim, act: &str, stop: Stop) -> Stop {
        let is_held = matches!(stop, Stop::Disputed(_));
        if let Stop::Failed(error) = &stop {
            tracing::warn!(operation = claim.id, act, %error, "A label failed before the carrier was asked.");
        }
        let at = now();
        let to = Move {
            invoked: Some(false),
            why: Some(if is_held {
                PAYMENT_DISPUTED
            } else {
                FAILED_BEFORE_CARRIER
            }),
            completed: Some(&at),
            ..Move::to(FAILED)
        };
        let moved = self.answered(claim, &to).await;
        if let Err(Stop::Failed(error)) = &moved {
            tracing::warn!(operation = claim.id, act, %error, "Its operation could not be closed.");
        }
        match moved {
            _ if is_held => stop,
            Ok(Moved::Now | Moved::Before) => is_unsent(act),
            Ok(Moved::Lost) | Err(_) => is_pending(act),
        }
    }

    /// Leaves to the reconciliation what the carrier may have done.
    async fn unknown(&self, claim: &Claim, code: &str, act: &str) -> Stop {
        tracing::warn!(
            operation = claim.id,
            code,
            act,
            "A carrier's answer about a label is not known."
        );
        let to = Move {
            invoked: Some(true),
            why: Some(UNKNOWN),
            ..Move::to(AMBIGUOUS)
        };
        match self.answered(claim, &to).await {
            Ok(_) => is_open(act),
            Err(stop) => stop,
        }
    }

    /// `closeUnboughtPurchase`. False where the claim was over.
    async fn close(&self, claim: &Claim, closed: &Closed) -> Result<bool, Stop> {
        let patience = Patience::new();
        loop {
            match self.close_once(claim, closed).await {
                Ok(is_closed) => return Ok(is_closed),
                Err(trouble) => patience.wait(trouble).await?,
            }
        }
    }

    async fn close_once(&self, claim: &Claim, closed: &Closed) -> Result<bool, Trouble> {
        let mut session = self.db.session().await?;
        session.begin().await?;
        let at = now();
        let to = Move {
            invoked: Some(false),
            why: Some(closed.reason),
            completed: Some(&at),
            ..Move::to(FAILED)
        };
        let moved = claim
            .shift(&mut session, self.owner.tenant, INVOKING, &to)
            .await?;
        self.end(session, moved, closed.code, &closed.message).await
    }

    /// `giveBackUninsuredLabel`. The reconciliation asks for the refund. False where the claim was over.
    async fn give_back(&self, claim: &Claim, label: &Bought) -> Result<bool, Stop> {
        // The platform bears a refund the carrier refuses, so an operator must see when this keeps
        // happening.
        tracing::warn!(
            shipment = self.owner.subject,
            operation = claim.id,
            provider_shipment = label.shipment_id,
            "A label was sold without the insurance asked for."
        );
        let patience = Patience::new();
        loop {
            match self.give_back_once(claim, label).await {
                Ok(is_closed) => return Ok(is_closed),
                Err(trouble) => patience.wait(trouble).await?,
            }
        }
    }

    async fn give_back_once(&self, claim: &Claim, label: &Bought) -> Result<bool, Trouble> {
        let mut session = self.db.session().await?;
        session.begin().await?;
        let request = json!({
            "purchaseOperationId": claim.id,
            "providerShipmentId": label.shipment_id,
            "providerLabelId": label.label_id,
            "trackingIdentifier": label.tracking,
        });
        let (tenant, ids) = (self.owner.tenant, [&*label.shipment_id, &*label.label_id]);
        let tracking = label.tracking.as_deref();
        let moved = claim
            .give_back(&mut session, tenant, ids, tracking, UNINSURED, &request)
            .await?;
        self.end(session, moved, UNINSURED_CODE, UNINSURED_WORDS)
            .await
    }

    /// Commits the end of a purchase with what its shipment records of it. A shipment that no longer
    /// waits for a label has no use for the reason.
    async fn end(
        &self,
        mut session: Session,
        moved: Moved,
        code: &str,
        words: &str,
    ) -> Result<bool, Trouble> {
        if moved != Moved::Now {
            return Ok(moved == Moved::Before);
        }
        let loaded = self.load(&mut session).await?;
        let event = self.failed(&loaded.shipment, code, words).ok();
        self.append(session, loaded.version, event.into_iter().collect())
            .await?;
        Ok(true)
    }

    /// What a repeated purchase is told, which finishes one that was bought and not recorded.
    async fn bought_before(&self, mut earlier: Operation) -> Result<Bill, Stop> {
        let patience = Patience::new();
        loop {
            let tracking = earlier.tracking.as_ref().filter(|of| !of.is_empty());
            if let (APPLIED, Some(tracking)) = (&*earlier.status, tracking) {
                return Ok((self.version().await?, tracking.clone()));
            }
            let Some(label) = earlier
                .result
                .as_ref()
                .filter(|_| earlier.status == SUCCEEDED)
            else {
                return Err(unfinished(&earlier, "purchase"));
            };
            match self.attach(&earlier, label).await {
                Ok(bill) => return Ok(bill),
                Err(trouble) => patience.wait(trouble).await?,
            }
            earlier = self.again().await?;
        }
    }

    /// The operation after a try at finishing it.
    async fn again(&self) -> Result<Operation, Stop> {
        let earlier = self.find().await?;
        earlier.ok_or(Failed("an operation that is gone".into()).into())
    }

    async fn attach(&self, earlier: &Operation, label: &Value) -> Result<Bill, Trouble> {
        let mut session = self.db.session().await?;
        session.begin().await?;
        let loaded = self.load(&mut session).await?;
        // One the shipment no longer takes is given back by the reconciliation.
        let attached = loaded.shipment.attach(&earlier.request, label)?;
        let (events, at) = attached.ok_or(Stop::told(UNNEEDED))?;
        let tracking = label["trackingIdentifier"].as_str().unwrap_or_default();
        let bill = |version| (version, tracking.to_owned());
        let Some(claim) = self.owner.take_over(&mut session, earlier).await? else {
            // Another request or the reconciliation is finishing it.
            return if events.is_empty() {
                Ok(bill(loaded.version))
            } else {
                Err(is_pending("purchase").into())
            };
        };
        let to = Move {
            completed: Some(&at),
            ..Move::to(APPLIED)
        };
        let moved = claim
            .shift(&mut session, self.owner.tenant, SUCCEEDED, &to)
            .await?;
        if moved != Moved::Now {
            return Err(is_pending("purchase").into());
        }
        self.append(session, loaded.version, events).await.map(bill)
    }

    /// What a repeated void is told. It records one that was not, and leaves its operation to the
    /// reconciliation.
    async fn voided_before(&self, mut earlier: Operation) -> Result<i64, Stop> {
        let patience = Patience::new();
        loop {
            if earlier.status == APPLIED {
                return self.version().await;
            }
            let Some(answer) = earlier
                .result
                .as_ref()
                .filter(|_| earlier.status == SUCCEEDED)
            else {
                return Err(unfinished(&earlier, "void"));
            };
            match self.record_void(&earlier, answer).await {
                Ok(version) => return Ok(version),
                Err(trouble) => patience.wait(trouble).await?,
            }
            earlier = self.again().await?;
        }
    }

    async fn record_void(&self, earlier: &Operation, answer: &Value) -> Result<i64, Trouble> {
        let mut session = self.db.session().await?;
        session.begin().await?;
        let loaded = self.load(&mut session).await?;
        let label = earlier.label.as_deref();
        let events = loaded
            .shipment
            .void_as_told(&earlier.request, label, answer)?;
        self.append(session, loaded.version, events).await
    }
}

fn is_open(act: &str) -> Stop {
    let words = format!("Postage label {act} outcome is ambiguous; reconciliation is required.");
    Stop::Told(words.into())
}

fn is_pending(act: &str) -> Stop {
    Stop::Told(format!("Postage label {act} is pending durable reconciliation.").into())
}

fn is_unsent(act: &str) -> Stop {
    let words =
        format!("Postage label {act} was closed before it reached the carrier. Start a new one.");
    Stop::Told(words.into())
}

/// `unfinishedPostageOperation`
fn unfinished(operation: &Operation, act: &str) -> Stop {
    if operation.status == AMBIGUOUS {
        return is_open(act);
    }
    match operation.why.as_deref() {
        Some(NOT_NEEDED) => return Stop::told(UNNEEDED),
        Some(UNINSURED) => return Stop::told(UNINSURED_WORDS),
        Some(PAYMENT_DISPUTED) => return Stop::told(HELD),
        Some(ACCOUNT_CHANGED) if act == "void" => return Stop::told(VOIDED_ELSEWHERE),
        _ => {}
    }
    if operation.status != FAILED {
        return is_pending(act);
    }
    match operation.why.as_deref() {
        Some(BEFORE_BUYING | NOT_PURCHASED) => Stop::told(UNSOLD),
        _ if operation.was_invoked => is_pending(act),
        _ => is_unsent(act),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// `unfinishedPostageOperation`, case by case.
    #[test]
    fn a_repeat_is_told_how_its_operation_stands() {
        let told = |status, why, was_invoked, act| {
            unfinished(&Operation::standing(status, why, was_invoked), act).words()
        };
        let open = "Postage label purchase outcome is ambiguous; reconciliation is required.";
        let pending = "Postage label purchase is pending durable reconciliation.";
        let unsent =
            "Postage label purchase was closed before it reached the carrier. Start a new one.";
        for (status, why, was_invoked, words) in [
            (AMBIGUOUS, Some(UNKNOWN), true, open),
            // An answer that is not known says so, whatever else the operation has.
            (AMBIGUOUS, Some(NOT_NEEDED), true, open),
            (INVOKING, None, true, pending),
            ("reserved", None, false, pending),
            (SUCCEEDED, None, true, pending),
            (FAILED, Some(NOT_NEEDED), true, UNNEEDED),
            (FAILED, Some(UNINSURED), true, UNINSURED_WORDS),
            (FAILED, Some(PAYMENT_DISPUTED), false, HELD),
            (FAILED, Some(BEFORE_BUYING), false, UNSOLD),
            (FAILED, Some(NOT_PURCHASED), true, UNSOLD),
            (FAILED, Some(ACCOUNT_CHANGED), false, unsent),
            (FAILED, Some(FAILED_BEFORE_CARRIER), false, unsent),
            (
                FAILED,
                Some("shipment-refuses-postage-operation"),
                false,
                unsent,
            ),
            // The carrier was asked, so nothing says that it did nothing.
            (FAILED, Some("other"), true, pending),
        ] {
            assert_eq!(
                told(status, why, was_invoked, "purchase"),
                words,
                "{status} {why:?}"
            );
        }
        let elsewhere = told(FAILED, Some(ACCOUNT_CHANGED), true, "void");
        assert_eq!(elsewhere, VOIDED_ELSEWHERE);
        assert_eq!(
            told(FAILED, None, false, "void"),
            "Postage label void was closed before it reached the carrier. Start a new one."
        );
    }

    #[test]
    fn only_what_may_work_the_next_time_is_tried_again() {
        let passes = |trouble| matches!(trouble, Trouble::Passing(_));
        assert!(passes(StoreError::Conflict.into()));
        assert!(!passes(StoreError::History.into()));
        assert!(!passes(DbError::Column.into()));
        assert!(!passes(Halt::Poisoned.into()));
        assert!(!passes(Stop::told(UNSOLD).into()));
    }
}
