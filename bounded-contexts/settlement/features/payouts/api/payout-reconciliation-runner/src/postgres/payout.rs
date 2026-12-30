//! What is done for one payout: ask Stripe how it stands, send what was never sent, or
//! give a failed one's money back. No transaction is open while Stripe answers.
use super::{ASKING, Claimed, Fault, Reason, SENDING, SETTLEMENT, Settled, sql};
use crate::{
    ANOTHER_COMPLETION, CONTRADICTED, Cause, Event, Failure, Ledger, MISSING, Month, NO_ACCOUNT,
    Owed, Payout, Refund, Refused, Status, Trail, UNSENT, USD, month_stream, month_window,
    payout_stream, refusal,
};
use chase_sets_projection_runner::{
    js,
    postgres::{
        Error, Handler,
        append::{Context, now},
        job::Write,
        steps::Steps,
    },
};
use chase_sets_settlement_fulfillment_source_runner::wallet;
use chase_sets_settlement_payout_runner::display_reference;
use chase_sets_stripe::{
    Error::Refused as Refusal,
    Stripe,
    payouts::{Earlier, Made, Payout as Found, Sending, Unmade},
};
use serde_json::{Value, json};

/// The incumbent's name for Stripe on its records.
pub(crate) const PROVIDER: &str = "stripe";
/// How often a change is tried while others write the same streams.
const TRIES: usize = 3;

// What a person is asked to look at, once for each reason (`recordOperation`).
pub(crate) const PAID_AFTER_FAILURE: Refused = Refused {
    code: "paid-after-failure",
    why: "Provider reports paid for a locally failed payout; operator review is required.",
};
pub(crate) const ANOTHER_PAID: Refused = Refused {
    code: "another-payout",
    why: "Provider reports another payout paid for this payout; operator review is required.",
};
pub(crate) const REFUSED_AFTER_SENDING: Refused = Refused {
    code: "refusal-contradicted",
    why: "The provider refused a payout that was already sent or has a provider payout on record.",
};
pub(crate) const ON_RECORD: Refused = Refused {
    code: "transfer-on-record",
    why: "A payout that must not be sent has a transfer on record.",
};
pub(crate) const STILL_OUT: Refused = Refused {
    code: "transfer-still-out",
    why: "A closed payout still has a transfer that was not returned.",
};
pub(crate) const NOT_RETURNED: Refused = Refused {
    code: "transfer-not-returned",
    why: "The provider did not return a failed payout's transfer.",
};
pub(crate) const UNMATCHED: Refused = Refused {
    code: "debit-unmatched",
    why: "A failed payout still holds wallet money that could not be matched to its debit.",
};
pub(crate) const NOT_SENT: Refused = Refused {
    code: "not-sent",
    why: "A payout has not been sent after repeated attempts.",
};
/// This and the next are followed by what Stripe's records leave open.
pub(crate) const TRANSFER_UNCLEAR: Refused = Refused {
    code: "transfer-unclear",
    why: "An earlier transfer attempt could not be confirmed.",
};
pub(crate) const PAYOUT_UNCLEAR: Refused = Refused {
    code: "payout-unclear",
    why: "An earlier payout attempt could not be confirmed.",
};
// What does not fit what is on record here.
pub(crate) const MISMATCH: Refused = Refused {
    code: "payout-mismatch",
    why: "Stripe's payout does not match this one.",
};
pub(crate) const OTHER_REQUEST: Refused = Refused {
    code: "request-differs",
    why: "This payout is not what was asked of Stripe before.",
};
pub(crate) const UNCREDITED: Refused = Refused {
    code: "credit-refused",
    why: "A failed payout's money could not be credited to the seller's wallet.",
};

pub(crate) const TWO_ACCOUNTS: Refused = Refused {
    code: "accounts-differ",
    why: "A payout's transfer and provider payout name different provider accounts.",
};
pub(crate) const NOWHERE_TO_SEND: Refused = Refused {
    code: "account-missing",
    why: "A payout has no provider account to be sent to.",
};
pub(crate) const NOWHERE_TO_CHECK: Refused = Refused {
    code: "account-missing",
    why: "A payout has no provider account to be checked on.",
};
pub(crate) const NOWHERE_TO_LOOK: Refused = Refused {
    code: "account-missing",
    why: "A failed payout has a transfer attempt on record and no provider account to check it against. Look for a transfer in the payout's transfer group at the provider.",
};
pub(crate) const TRANSFER_UNKNOWN: Refused = Refused {
    code: "transfer-unknown",
    why: "The provider could not be asked whether a failed payout's transfer was made. Look for a transfer in the payout's transfer group at the provider.",
};
/// What Stripe answers instead of telling how a payout stands (`providerSilentAboutPayout`):
/// that it has none, or nothing. Each on the account the payout was sent from, and where
/// that is not on record.
pub(crate) const SILENT: [[Refused; 2]; 2] = [
    [
        Refused {
            code: "payout-not-found",
            why: "The provider has no payout by this reference on the account it was sent from.",
        },
        Refused {
            code: "payout-not-found",
            why: "The provider has no payout by this reference on the seller's provider account, and the account it was sent from is not on record.",
        },
    ],
    [
        Refused {
            code: "payout-not-told",
            why: "The provider refused to report on this payout on the account it was sent from.",
        },
        Refused {
            code: "payout-not-told",
            why: "The provider refused to report on this payout on the seller's provider account, and the account it was sent from is not on record.",
        },
    ],
];

/// What a payout's completion answers (`REVIEWS_ANSWERED_BY_COMPLETION`).
pub(crate) const BY_COMPLETION: [Refused; 8] = [
    NOT_SENT,
    REFUSED_AFTER_SENDING,
    SILENT[0][0],
    SILENT[0][1],
    SILENT[1][0],
    SILENT[1][1],
    NOWHERE_TO_SEND,
    NOWHERE_TO_CHECK,
];
/// What a failure answers as well, once the platform has the money
/// (`REVIEWS_ANSWERED_BY_FAILURE`). It answers every `TRANSFER_UNCLEAR` too.
pub(crate) const BY_FAILURE: [Refused; 4] =
    [ON_RECORD, NOT_RETURNED, NOWHERE_TO_LOOK, TRANSFER_UNKNOWN];

/// What is on record of a transfer once Stripe says that it has none.
const NOT_MADE: &str = "The provider has no transfer for this payout.";

/// Why a transfer is not brought back, in the incumbent's words.
pub(crate) const OTHER_TRANSFER: Refused = Refused {
    code: "transfer-mismatch",
    why: "Stripe's transfer is for a different amount than the payout.",
};

impl Settled {
    const NOTHING: Self = Self {
        reconciled: false,
        asked: None,
        answered: None,
    };
}

impl From<bool> for Settled {
    fn from(reconciled: bool) -> Self {
        Self {
            reconciled,
            ..Self::NOTHING
        }
    }
}

/// The seller's accounts at Stripe that what was asked for a payout named
/// (`recordedProviderAccount`). A payout stays with them, whatever the seller sets up later.
pub(crate) struct Named {
    transfer: Option<String>,
    payout: Option<String>,
}

impl Named {
    pub(crate) fn by(made: &[Operation]) -> Self {
        let named = |kind: &str| {
            let operation = made.iter().find(|operation| operation.kind == kind)?;
            let account = operation.request["providerReference"].as_str()?;
            (!account.trim().is_empty()).then(|| account.to_owned())
        };
        Self {
            transfer: named(TRANSFER),
            payout: named(PAYOUT),
        }
    }

    pub(crate) fn differ(&self) -> bool {
        self.transfer.is_some() && self.payout.is_some() && self.transfer != self.payout
    }

    /// Where a payout that has one at Stripe was sent from.
    pub(crate) fn sent_from(&self) -> Option<&str> {
        self.payout.as_deref().or(self.transfer.as_deref())
    }

    /// Whether it was sent from another account than `connected`.
    fn elsewhere(&self, connected: &str) -> bool {
        self.payout.as_deref().is_some_and(|sent| sent != connected)
    }

    /// Where the next of these for it is made.
    fn next(&self, transfer: bool) -> Option<&str> {
        let own = self.transfer.as_deref();
        if transfer {
            return own;
        }
        own.or(self.payout.as_deref())
    }
}

/// What a payout's own records contradict each other in, if they do.
pub(crate) fn contradiction(payout: &Payout, made: &[Operation]) -> Option<Refused> {
    if Named::by(made).differ() {
        return Some(TWO_ACCOUNTS);
    }
    other_request(payout, made, false).then_some(OTHER_REQUEST)
}

/// Whether Stripe was asked for something else before than for this payout
/// (`recordedRequestDiffers`): in its transfer or payout, or in what `returns` the transfer.
fn other_request(payout: &Payout, made: &[Operation], returns: bool) -> bool {
    let own = [
        ("payoutId", &*payout.id),
        ("accountId", &*payout.account),
        ("amount", &*payout.net),
        ("currencyCode", USD),
    ];
    let mut kin = made.iter().filter(|before| match &*before.kind {
        TRANSFER | PAYOUT => !returns,
        RETURN => returns,
        _ => false,
    });
    kin.any(|before| {
        own.iter().any(|(field, own)| {
            before.request[*field]
                .as_str()
                .is_some_and(|was| was != *own)
        })
    })
}

/// Settles one payout as far as Stripe lets it, on behalf of `owner`.
pub(super) async fn settle(
    steps: &mut Steps<'_>,
    stripe: &Stripe,
    claimed: &Claimed,
    owner: &str,
) -> Result<Settled, Fault> {
    if let Some(reference) = &claimed.reference {
        return check(steps, stripe, claimed, reference, None).await;
    }
    let held = |statement: &'static str| {
        async move |handler: &mut Handler<'_>| {
            let hold = handler.prepare(statement).await?;
            Ok(handler.execute(&hold, &[&claimed.id, &owner]).await? > 0)
        }
    };
    if !transact(steps, false, held(sql::HOLD)).await? {
        // Someone else is sending it.
        return Ok(Settled::NOTHING);
    }
    let settled = advance(steps, stripe, claimed, owner).await;
    // One that is not released runs out by itself.
    let _ = transact(steps, false, held(sql::RELEASE)).await;
    settled
}

/// Asks Stripe how its payout `reference` stands, and settles ours by that
/// (`reconcileProviderPayout`). `attempt` is the hold this pass has on the payout, if any.
///
/// When our own records contradict each other a person is asked, and Stripe still is: that it
/// paid what was asked for is what happened. That it failed gives no money back then
/// (`Failing::record`).
pub(super) async fn check(
    steps: &mut Steps<'_>,
    stripe: &Stripe,
    claimed: &Claimed,
    reference: &str,
    attempt: Option<&str>,
) -> Result<Settled, Fault> {
    let at = now()?;
    let (named, asked) = transact(steps, false, async |handler| {
        let own = own(handler, &claimed.id).await?;
        let made = operations(handler, &claimed.id).await?;
        let asked = match contradiction(&own.payout, &made) {
            Some(why) => review(handler, &own.payout, why, &at).await?.asked,
            None => None,
        };
        Ok((Named::by(&made), asked))
    })
    .await?;
    let sent_from = named.sent_from();
    let Some(connected) = sent_from.or(claimed.connected.as_deref()) else {
        return overdue(steps, claimed, NOWHERE_TO_CHECK, NO_ACCOUNT.into()).await;
    };
    let settled = match stripe.payout(connected, reference).await {
        Ok(found) => match &*found.status {
            "failed" | "canceled" | "cancelled" => {
                fail(steps, stripe, claimed, Ending::Reported(&found), attempt).await?
            }
            status if paid(status) => complete(steps, claimed, &found).await?,
            _ => Settled::NOTHING,
        },
        Err(fault) => {
            let silent = match fault.error {
                Refusal(404) => SILENT[0],
                Refusal(status) if refuses(status) => SILENT[1],
                _ => return Err(fault.into()),
            };
            let why = silent[usize::from(sent_from.is_none())];
            overdue(steps, claimed, why, fault.into()).await?
        }
    };
    Ok(Settled {
        asked: asked.or(settled.asked),
        ..settled
    })
}

/// Whether Stripe answers with this status when it will not tell (`isProviderRefusal`).
pub(crate) fn refuses(status: u16) -> bool {
    matches!(status, 400..=499) && status != 409 && status != 429
}

/// What becomes of a payout that this pass can do nothing for: an error of the pass, until
/// it is so old that a person is asked instead. One that was paid is left alone then.
async fn overdue(
    steps: &mut Steps<'_>,
    claimed: &Claimed,
    asked: Refused,
    why: Fault,
) -> Result<Settled, Fault> {
    let Fault::Failed(why) = why else {
        return Err(why);
    };
    let at = now()?;
    let settled = transact(steps, false, async |handler| {
        let own = own(handler, &claimed.id).await?;
        let payout = &own.payout;
        if !payout.overdue(&at) {
            return Ok(None);
        }
        if payout.status == Status::Completed {
            return Ok(Some(Settled::NOTHING));
        }
        let review = review(handler, payout, asked, &at).await?;
        Ok(Some(Settled {
            answered: Some(why.code.clone()),
            ..review
        }))
    })
    .await?;
    settled.ok_or(Fault::Failed(why))
}

fn paid(status: &str) -> bool {
    matches!(status, "paid" | "succeeded" | "completed")
}

/// Records that a payout reached its bank (`completePayoutFromProvider`).
async fn complete(
    steps: &mut Steps<'_>,
    claimed: &Claimed,
    found: &Found,
) -> Result<Settled, Fault> {
    let at = now()?;
    transact(steps, false, async |handler| {
        let own = own(handler, &claimed.id).await?;
        let payout = &own.payout;
        if payout.status == Status::Failed {
            // The wallet may have the money too.
            return Ok(review(handler, payout, PAID_AFTER_FAILURE, &at).await?);
        }
        let events = match payout.completed(&found.reference, &found.status, &at) {
            Err(ANOTHER_COMPLETION) => {
                return Ok(review(handler, payout, ANOTHER_PAID, &at).await?);
            }
            events => events?,
        };
        if !same(payout, found) {
            return Ok(review(handler, payout, MISMATCH, &at).await?);
        }
        let completed = own.write(events);
        let settled = append(handler, claimed.asker.as_ref(), vec![completed]);
        let settled = settled.await?.into();
        let answers = BY_COMPLETION.map(|asked| asked.why);
        answered(handler, payout, &answers, None, Some(&found.reference), &at).await?;
        Ok(settled)
    })
    .await
}

/// Whether what Stripe has under a payout's reference is that payout, and all of it.
fn same(payout: &Payout, found: &Found) -> bool {
    let is = |told: &Option<String>, own: &str| told.as_deref().is_none_or(|told| told == own);
    is(&payout.payout, &found.reference)
        && is(&found.payout_id, &payout.id)
        && found.amount == Some(payout.cents)
        && found
            .currency
            .as_deref()
            .is_some_and(|told| told.eq_ignore_ascii_case(USD))
}

/// What this pass learned of a payout that its record does not say.
#[derive(Clone, Copy, Default)]
struct Seen {
    /// How it stood when the pass came to it.
    began: Option<Status>,
    /// The kind of what Stripe said it never made for it.
    absent: Option<&'static str>,
}

/// Sends a payout that names none of Stripe's (`sendOrClosePayout`), which only the caller
/// that holds it may. What an earlier try may have made is looked for before Stripe is
/// asked to make it again.
async fn advance(
    steps: &mut Steps<'_>,
    stripe: &Stripe,
    claimed: &Claimed,
    attempt: &str,
) -> Result<Settled, Fault> {
    let mut seen = Seen::default();
    let mut moved = false;
    while steps.elapsed() < SENDING {
        let (order, made) = match decide(steps, claimed, attempt, &mut seen).await? {
            Next::Settled(settled) => return Ok(settled),
            Next::Close => return close(steps, stripe, claimed, attempt).await,
            // Deciding can wait for other writers. What was to be sent is on record, so the
            // next pass looks for it at Stripe first.
            Next::Look(_) | Next::Send(_) if steps.elapsed() >= SENDING => break,
            Next::Look(order) => match look(stripe, &order).await {
                Ok(Earlier::Nothing) => {
                    seen.absent = Some(order.kind.names().0);
                    continue;
                }
                Ok(Earlier::Found(made)) => (order, made),
                Ok(Earlier::Unclear(left)) => return unclear(steps, &order, left).await,
                Err(why) => return overdue(steps, claimed, NOT_SENT, why).await,
            },
            Next::Send(order) => match send(stripe, &order).await {
                Ok(made) => (order, made),
                Err(Unmade::Refused(words)) => {
                    let ending = Ending::Refused(&order, &words);
                    return fail(steps, stripe, claimed, ending, Some(attempt)).await;
                }
                Err(Unmade::Failed(fault)) => {
                    // A later pass tries again.
                    let overdue = order.payout.overdue(&now()?);
                    let asked = overdue.then_some(NOT_SENT);
                    return refuse(steps, &order, fault.into(), asked).await;
                }
            },
        };
        match record(steps, claimed, &order, &made).await? {
            // The transfer is there, and its payout comes next.
            Recorded::Moved => {
                seen.absent = None;
                moved = true;
            }
            Recorded::Settled(settled) => return Ok(settled),
            // Someone else settled it meanwhile (`settledMeanwhile`).
            Recorded::Over(Status::Failed) if steps.elapsed() < ASKING => {
                if !matches!(order.kind, Kind::Payout(_)) {
                    return close(steps, stripe, claimed, attempt).await;
                }
                return check(steps, stripe, claimed, &made.reference, Some(attempt)).await;
            }
            // What was made is on record, for the next pass if it failed.
            Recorded::Over(_) => return Ok(Settled::NOTHING),
        }
    }
    // A later pass goes on from here.
    Ok(moved.into())
}

/// What a payout that names none of Stripe's needs next.
enum Next {
    /// Nothing more in this pass.
    Settled(Settled),
    /// It must not be sent, so it is failed and its money given back.
    Close,
    /// This was asked for before, and nobody knows what came of it.
    Look(Box<Order>),
    Send(Box<Order>),
}

/// Decides from the payout's history, its wallet and what was asked of Stripe before,
/// and records what is about to be sent. The payout cannot fail meanwhile: whoever fails
/// it later finds that this caller holds it, and gives nothing back until that is over.
async fn decide(
    steps: &mut Steps<'_>,
    claimed: &Claimed,
    attempt: &str,
    seen: &mut Seen,
) -> Result<Next, Fault> {
    let at = now()?;
    let Seen { began, absent } = *seen;
    let (status, next) = transact(steps, false, async |handler| {
        lock(handler, &payout_stream(&claimed.id)).await?;
        let own = own(handler, &claimed.id).await?;
        let payout = &own.payout;
        let status = payout.status;
        let nothing = || Ok((status, Next::Settled(Settled::NOTHING)));
        if status == Status::Completed {
            return nothing();
        }
        if status == Status::Failed || !purse(handler, payout).await?.held()? {
            return Ok((status, Next::Close));
        }
        let made = operations(handler, &payout.id).await?;
        let trail = trail(payout, &made);
        let named = Named::by(&made);
        let there = match absent {
            Some(TRANSFER) => trail.transfer.is_some(),
            Some(_) => trail.payout.is_some(),
            None => false,
        };
        if there {
            // Someone else had it made while Stripe was asked.
            return nothing();
        }
        let kind = match trail.transfer {
            None => Kind::Transfer,
            Some(transfer) => {
                let sent = trail.payout.as_deref();
                let new = sent.filter(|_| payout.payout.is_none());
                let told = [
                    payout.referenced(&transfer, None, None, &at),
                    new.and_then(|sent| payout.referenced(&transfer, Some(sent), None, &at)),
                ];
                let told = own.write(told.into_iter().flatten());
                append(handler, claimed.asker.as_ref(), vec![told]).await?;
                if sent.is_some() {
                    // How it stands is asked once its page names it.
                    return nothing();
                }
                Kind::Payout(transfer)
            }
        };
        let (name, _) = kind.names();
        let current = claimed.connected.as_deref();
        let order = match named.next(name == TRANSFER).or(current) {
            None if !payout.overdue(&at) => return Err(NO_ACCOUNT.into()),
            None => Err(NOWHERE_TO_SEND),
            Some(connected) if named.elsewhere(connected) => Err(TWO_ACCOUNTS),
            Some(connected) => Order::new(kind, payout, connected, &made),
        };
        let order = match order {
            Ok(order) => Box::new(order),
            Err(why) => {
                let review = review(handler, payout, why, &at).await?;
                return Ok((status, Next::Settled(review)));
            }
        };
        if absent != Some(name) && made.iter().any(|operation| operation.kind == name) {
            return Ok((status, Next::Look(order)));
        }
        if began.is_some_and(|began| began != status) {
            // Someone else is sending it.
            return nothing();
        }
        pending(handler, &order, &at).await?;
        if !renewed(handler, &payout.id, attempt).await? {
            // Someone else may be sending it by now, or giving its money back.
            return nothing();
        }
        Ok((status, Next::Send(order)))
    })
    .await?;
    seen.began.get_or_insert(status);
    Ok(next)
}

pub(crate) const TRANSFER: &str = "platform-transfer-create";
pub(crate) const PAYOUT: &str = "connected-account-payout-create";
const RETURN: &str = "platform-transfer-reversal";

/// What Stripe is asked to do. A payout and a return name the transfer they follow.
pub(crate) enum Kind {
    Transfer,
    Payout(String),
    Return(String),
}

impl Kind {
    /// The `operation_kind` it is recorded under, and how its keys end.
    pub(crate) fn names(&self) -> (&'static str, &'static str) {
        match self {
            Self::Transfer => (TRANSFER, "transfer"),
            Self::Payout(_) => (PAYOUT, "payout"),
            Self::Return(_) => (RETURN, "transfer-reversal"),
        }
    }
}

/// One thing asked of Stripe for a payout, under the names it is recorded by.
pub(crate) struct Order {
    pub(crate) kind: Kind,
    pub(crate) operation: String,
    pub(crate) key: String,
    payout: Payout,
    /// The seller's connected account it is made on. A return needs none.
    connected: String,
}

impl Order {
    /// Under the names used before, if it was asked before. It has to be the same as then.
    pub(crate) fn new(
        kind: Kind,
        payout: &Payout,
        connected: &str,
        made: &[Operation],
    ) -> Result<Self, Refused> {
        let (name, part) = kind.names();
        if other_request(payout, made, name == RETURN) {
            return Err(OTHER_REQUEST);
        }
        let before = made.iter().find(|operation| operation.kind == name);
        let own = format!("payout:{}:{part}", payout.id);
        Ok(Self {
            key: before.map_or_else(|| format!("settlement:{own}"), |before| before.key.clone()),
            operation: before.map_or(own, |before| before.name.clone()),
            kind,
            payout: payout.clone(),
            connected: connected.to_owned(),
        })
    }

    fn sending(&self) -> Sending<'_> {
        Sending {
            payout_id: &self.payout.id,
            account_id: &self.payout.account,
            connected: &self.connected,
            amount: self.payout.cents,
            currency: USD,
        }
    }

    /// The request as the incumbent records it.
    fn request(&self) -> Value {
        let mut request = json!({
            "payoutId": self.payout.id,
            "accountId": self.payout.account,
            "amount": self.payout.net,
        });
        if let Kind::Return(transfer) = &self.kind {
            request["providerTransferReference"] = transfer.clone().into();
            request["idempotencyKey"] = self.key.clone().into();
        } else {
            request["providerReference"] = self.connected.clone().into();
            request["currencyCode"] = USD.into();
        }
        request
    }
}

/// What an earlier try made for an order. Its answer may never have come, and Stripe only
/// keeps a key for a day.
async fn look(stripe: &Stripe, order: &Order) -> Result<Earlier, Fault> {
    let sending = order.sending();
    Ok(match order.kind {
        Kind::Transfer => stripe.earlier_transfer(&sending).await?,
        _ => {
            let since = order.payout.earliest()?;
            stripe.earlier_payout(&sending, since).await?
        }
    })
}

/// Has Stripe make a transfer or a payout.
async fn send(stripe: &Stripe, order: &Order) -> Result<Made, Unmade> {
    let sending = order.sending();
    match order.kind {
        Kind::Transfer => stripe.transfer_out(&sending, &order.key).await,
        _ => stripe.pay_out(&sending, &order.key).await,
    }
}

/// Asks a person what came of an earlier try. Nothing more is made for the payout.
async fn unclear(steps: &mut Steps<'_>, order: &Order, left: &str) -> Result<Settled, Fault> {
    let at = now()?;
    let base = match order.kind {
        Kind::Transfer => TRANSFER_UNCLEAR,
        _ => PAYOUT_UNCLEAR,
    };
    let why = base.why;
    transact(steps, false, async |handler| {
        let why = Reason {
            why: format!("{why} {left}"),
            ..base.into()
        };
        Ok(review(handler, &order.payout, why, &at).await?)
    })
    .await
}

/// What came of a payout that Stripe made something for.
enum Recorded {
    /// It has its transfer.
    Moved,
    Settled(Settled),
    /// It was over already, in this way.
    Over(Status),
}

/// Records what Stripe made.
async fn record(
    steps: &mut Steps<'_>,
    claimed: &Claimed,
    order: &Order,
    made: &Made,
) -> Result<Recorded, Fault> {
    let at = now()?;
    transact(steps, true, async |handler| {
        succeed(handler, order, &made.reference, &at).await?;
        let own = own(handler, &order.payout.id).await?;
        let payout = &own.payout;
        if !payout.active() {
            // What was made stays on record.
            return Ok(Recorded::Over(payout.status));
        }
        let (transfer, sent) = match &order.kind {
            Kind::Payout(transfer) => (transfer, Some(&*made.reference)),
            _ => (&made.reference, None),
        };
        let status = sent.map(|_| &*made.status);
        let mut events = Vec::from_iter(payout.referenced(transfer, sent, status, &at));
        let mut recorded = Recorded::Moved;
        if let Some(sent) = sent {
            let payout = payout.clone().after(&events)?;
            let moved = if paid(&made.status) {
                payout.completed(sent, &made.status, &at)?
            } else {
                Vec::from_iter(payout.sent(transfer, sent, &made.status, &at))
            };
            recorded = Recorded::Settled((!moved.is_empty()).into());
            events.extend(moved);
        }
        append(handler, claimed.asker.as_ref(), vec![own.write(events)]).await?;
        Ok(recorded)
    })
    .await
}

/// Settles a payout that must not be sent (`closePayoutWithoutSending`). When nobody heard
/// whether a failed one's transfer was made, Stripe is asked first.
async fn close(
    steps: &mut Steps<'_>,
    stripe: &Stripe,
    claimed: &Claimed,
    attempt: &str,
) -> Result<Settled, Fault> {
    enum Asked {
        Nothing,
        Settled(Settled),
        /// For the transfer of this order, which Stripe may only get now if it is recent.
        Transfer(Box<Order>, bool),
    }
    let at = now()?;
    let asked = transact(steps, false, async |handler| {
        let own = own(handler, &claimed.id).await?;
        let payout = &own.payout;
        let made = operations(handler, &payout.id).await?;
        let trail = trail(payout, &made);
        let unheard = trail.transfer_tried && trail.transfer.is_none() && !trail.transfer_returned;
        if payout.status != Status::Failed
            || payout.refusal == Some(Cause::TransferRefused)
            || !unheard
            || !purse(handler, payout).await?.held().unwrap_or(true)
        {
            return Ok(Asked::Nothing);
        }
        let named = Named::by(&made);
        let order = match named.next(true).or(claimed.connected.as_deref()) {
            Some(connected) => Order::new(Kind::Transfer, payout, connected, &made),
            None => Err(NOWHERE_TO_LOOK),
        };
        let mut tried = made.iter().filter(|before| before.kind == TRANSFER);
        Ok(match order {
            Ok(order) => {
                let recent = tried.next().is_some_and(|before| before.recent);
                Asked::Transfer(Box::new(order), recent)
            }
            Err(why) => Asked::Settled(review(handler, payout, why, &at).await?),
        })
    })
    .await?;
    let mut not_made = false;
    match asked {
        Asked::Nothing => {}
        Asked::Settled(settled) => return Ok(settled),
        Asked::Transfer(..) if steps.elapsed() >= ASKING => return Ok(Settled::NOTHING),
        Asked::Transfer(order, recent) => match look(stripe, &order).await {
            // A later pass asks again.
            Ok(Earlier::Nothing) if recent => return Ok(Settled::NOTHING),
            Ok(Earlier::Nothing) => {
                let at = now()?;
                transact(steps, false, async |handler| {
                    Ok(undone(handler, &order, NOT_MADE, &at).await?)
                })
                .await?;
                not_made = true;
            }
            Ok(Earlier::Found(made)) => {
                let at = now()?;
                transact(steps, false, async |handler| {
                    Ok(succeed(handler, &order, &made.reference, &at).await?)
                })
                .await?;
            }
            Ok(Earlier::Unclear(left)) => return unclear(steps, &order, left).await,
            Err(why) => return overdue(steps, claimed, TRANSFER_UNKNOWN, why).await,
        },
    }
    let ending = Ending::Unsent { not_made };
    fail(steps, stripe, claimed, ending, Some(attempt)).await
}

/// How a payout ends without reaching its bank.
#[derive(Clone, Copy)]
enum Ending<'a> {
    /// It must not be sent, and whether Stripe says that it has no transfer for it.
    Unsent { not_made: bool },
    /// This payout of Stripe's failed.
    Reported(&'a Found),
    /// Stripe will not make what was ordered, for this reason.
    Refused(&'a Order, &'a str),
}

impl<'a> Ending<'a> {
    fn failure(self) -> Failure<'a> {
        match self {
            Self::Unsent { .. } => UNSENT,
            Self::Reported(found) => Failure {
                reported: Some(&found.reference),
                reason: found.failure_message.as_deref(),
                status: &found.status,
                code: found.failure_code.as_deref(),
                message: found.failure_message.as_deref(),
                cause: Some(Cause::PayoutFailed),
            },
            Self::Refused(order, words) => match order.kind {
                Kind::Transfer => refusal(Cause::TransferRefused, words),
                _ => refusal(Cause::PayoutRefused, words),
            },
        }
    }
}

/// Fails a payout and gives the wallet its money back once the platform has it
/// (`failPayoutAndReverseWallet`). The failure is on record before anyone looks whether
/// another caller holds the payout. One who takes it later reads the failure and sends
/// nothing, and one who had it already may be sending, so its money waits for a later pass.
async fn fail(
    steps: &mut Steps<'_>,
    stripe: &Stripe,
    claimed: &Claimed,
    ending: Ending<'_>,
    attempt: Option<&str>,
) -> Result<Settled, Fault> {
    let failure = ending.failure();
    let words = failure.reason.or(failure.message).map(str::to_owned);
    let failing = Failing {
        id: &claimed.id,
        asker: claimed.asker.as_ref(),
        ending,
        attempt,
        words: words.unwrap_or_else(|| {
            format!("Reversed failed payout {}", display_reference(&claimed.id))
        }),
        at: now()?,
    };
    let recorded = transact(steps, false, async |handler| failing.record(handler).await).await?;
    let changed = match recorded {
        Failed::Settled(settled) => return Ok(settled),
        Failed::Recorded(changed) => changed,
    };
    let repaid = transact(steps, false, async |handler| {
        failing.repay(handler, changed).await
    })
    .await?;
    let (order, trail) = match repaid {
        Repaid::Settled(settled) => return Ok(settled),
        Repaid::Returns(order, trail) => (order, trail),
    };
    if steps.elapsed() >= SENDING {
        // The next pass brings the transfer back.
        return Ok(changed.into());
    }
    let returned = match bring_back(stripe, &order).await {
        Ok(returned) => returned,
        Err(why) => {
            let refused = refuse(steps, &order, why, Some(NOT_RETURNED)).await?;
            return Ok(Settled {
                reconciled: changed,
                ..refused
            });
        }
    };
    let recorded_at = now()?;
    transact(steps, true, async |handler| {
        succeed(handler, &order, &returned, &recorded_at).await?;
        let purse = purse(handler, &order.payout).await?;
        failing
            .credit(handler, &order.payout, purse, &trail, None, changed)
            .await
    })
    .await
}

/// What recording a payout's failure came to.
enum Failed {
    Settled(Settled),
    /// It is on record. Whether this pass put it there.
    Recorded(bool),
}

/// What giving a failed payout's money back came to.
enum Repaid {
    Settled(Settled),
    /// The transfer must come back first.
    Returns(Box<Order>, Trail),
}

/// A payout that fails.
struct Failing<'a> {
    id: &'a str,
    asker: Option<&'a Context>,
    ending: Ending<'a>,
    attempt: Option<&'a str>,
    /// What the wallet's credits are described with.
    words: String,
    at: String,
}

impl Failing<'_> {
    /// Records the failure, and that the payout no longer counts in its month.
    async fn record(&self, handler: &mut Handler<'_>) -> Result<Failed, Halt> {
        let at = &*self.at;
        // Others who fail a payout write to its month first, so that is locked first here
        // too. Which month it is never changes.
        let Own { stream, payout, .. } = own(handler, self.id).await?;
        let month = month_stream(&payout.account, &payout.requested_at)?;
        lock(handler, &month).await?;
        lock(handler, &stream).await?;
        let own = own(handler, self.id).await?;
        let payout = &own.payout;
        match self.ending {
            Ending::Refused(order, words) => {
                undone(handler, order, words, at).await?;
                let attempt = self.attempt.unwrap_or_default();
                if !renewed(handler, self.id, attempt).await? {
                    // Someone else may have asked Stripe again since. They settle it.
                    return Ok(Failed::Settled(Settled::NOTHING));
                }
            }
            Ending::Unsent { .. } => {
                if payout.status == Status::Completed
                    || (payout.active() && purse(handler, payout).await?.held()?)
                {
                    // Someone else settled it, or it may be sent after all.
                    return Ok(Failed::Settled(Settled::NOTHING));
                }
                let made = operations(handler, self.id).await?;
                if payout.active() && trail(payout, &made).sent() {
                    let review = review(handler, payout, ON_RECORD, at).await?;
                    return Ok(Failed::Settled(review));
                }
            }
            Ending::Reported(_) => {}
        }
        let failed = match payout.failed(&self.ending.failure(), at) {
            Err(CONTRADICTED) => {
                let review = review(handler, payout, REFUSED_AFTER_SENDING, at).await?;
                return Ok(Failed::Settled(review));
            }
            failed => failed?,
        };
        if let Ending::Reported(found) = self.ending {
            if !same(payout, found) {
                let review = review(handler, payout, MISMATCH, at).await?;
                return Ok(Failed::Settled(review));
            }
            let made = operations(handler, self.id).await?;
            if contradiction(payout, &made).is_some() {
                // The money may be somewhere these records do not say. `check` asked a person.
                return Ok(Failed::Settled(Settled::NOTHING));
            }
        }
        let changed = failed.is_some();
        let writes = vec![released(handler, payout, at).await?, own.write(failed)];
        append(handler, self.asker, writes).await?;
        Ok(Failed::Recorded(changed))
    }

    /// Credits the wallet, or records that the transfer is to come back before that.
    async fn repay(&self, handler: &mut Handler<'_>, changed: bool) -> Result<Repaid, Halt> {
        let at = &*self.at;
        if held_by_another(handler, self.id, self.attempt).await? {
            return Ok(Repaid::Settled(changed.into()));
        }
        let Own { payout, .. } = own(handler, self.id).await?;
        let made = operations(handler, self.id).await?;
        let trail = trail(&payout, &made);
        let purse = purse(handler, &payout).await?;
        // What has to happen before the wallet has its money back, or why nobody can say.
        let mut asked = None;
        if purse.awaits_credit() {
            let cause = self.ending.failure().cause.or(payout.refusal);
            let not_made = matches!(self.ending, Ending::Unsent { not_made: true });
            match trail.owes(cause, not_made) {
                // Checked before a transfer comes back for a credit the wallet would refuse.
                Owed::Return(transfer) if purse.refund(&payout, &self.words, at).is_ok() => {
                    let kind = Kind::Return(transfer.to_owned());
                    match Order::new(kind, &payout, "", &made) {
                        Ok(order) => {
                            pending(handler, &order, at).await?;
                            return Ok(Repaid::Returns(Box::new(order), trail));
                        }
                        Err(why) => asked = Some(why),
                    }
                }
                Owed::Unclear => asked = Some(ON_RECORD),
                Owed::Return(_) | Owed::Nothing => {}
            }
            if let Some(why) = asked {
                let review = review(handler, &payout, why, at).await?;
                return Ok(Repaid::Settled(Settled {
                    reconciled: changed,
                    ..review
                }));
            }
        } else if trail.out() {
            asked = Some(STILL_OUT);
        }
        let settled = self.credit(handler, &payout, purse, &trail, asked, changed);
        settled.await.map(Repaid::Settled)
    }

    /// Gives the wallet what it paid for the payout, which the platform has, and closes what
    /// that answers. `asked` is what it leaves open.
    async fn credit(
        &self,
        handler: &mut Handler<'_>,
        payout: &Payout,
        purse: Purse,
        trail: &Trail,
        asked: Option<Refused>,
        changed: bool,
    ) -> Result<Settled, Halt> {
        let at = &*self.at;
        let refund = purse.refund(payout, &self.words, at);
        let asked = asked.or(refund.is_err().then_some(UNCREDITED));
        let mut settled = Settled::NOTHING;
        if let Some(why) = asked {
            settled = review(handler, payout, why, at).await?;
        } else if purse.awaits_credit()
            || purse.credited()
            || trail.transfer_returned
            || matches!(self.ending, Ending::Unsent { not_made: true })
        {
            // The incumbent never asks the last of these.
            let answers = [BY_COMPLETION.as_slice(), &BY_FAILURE, &[UNCREDITED]].concat();
            let answers: Vec<_> = answers.iter().map(|asked| asked.why).collect();
            let unclear = Some(TRANSFER_UNCLEAR.why);
            let transfer = trail.transfer.as_deref();
            answered(handler, payout, &answers, unclear, transfer, at).await?;
        }
        settled.reconciled = changed;
        let Ok(refund) = refund else {
            return Ok(settled);
        };
        let credits = purse.write(refund.events);
        settled.reconciled |= append(handler, self.asker, vec![credits]).await?;
        if refund.short && !matches!(self.ending, Ending::Refused(..)) {
            // A pass has nothing more to give back.
            let review = review(handler, payout, UNMATCHED, at).await?;
            settled.asked = settled.asked.or(review.asked);
            settled.reconciled &= !matches!(self.ending, Ending::Unsent { .. });
        }
        Ok(settled)
    }
}

/// Has Stripe return a failed payout's transfer, unless it is back already
/// (`reversePlatformTransfer`). The next pass asks the same, so an answer that never
/// comes does not return it twice.
async fn bring_back(stripe: &Stripe, order: &Order) -> Result<String, Reason> {
    let Kind::Return(transfer) = &order.kind else {
        return Err(OTHER_TRANSFER.into());
    };
    let sending = order.sending();
    let found = stripe.transfer(transfer).await?;
    if found.amount != Some(sending.amount) {
        return Err(OTHER_TRANSFER.into());
    }
    if found.returned >= sending.amount {
        return Ok(found.return_reference);
    }
    Ok(stripe
        .return_transfer(transfer, &sending, &order.key)
        .await?)
}

/// Why a transaction writes nothing.
enum Halt {
    Refused(Refused),
    Error(Error),
}

impl From<Refused> for Halt {
    fn from(refused: Refused) -> Self {
        Self::Refused(refused)
    }
}

impl From<Error> for Halt {
    fn from(error: Error) -> Self {
        Self::Error(error)
    }
}

/// One transaction, tried again when another writer came first. `acted` says that Stripe
/// did something, which is recorded even once the lease is lost.
async fn transact<T>(
    steps: &mut Steps<'_>,
    acted: bool,
    work: impl AsyncFn(&mut Handler<'_>) -> Result<T, Halt>,
) -> Result<T, Fault> {
    let mut tries = 1;
    loop {
        let mut refused = None;
        let run = async |handler: &mut Handler<'_>| {
            work(handler).await.map_err(|halt| match halt {
                Halt::Error(error) => error,
                Halt::Refused(why) => {
                    refused = Some(why);
                    Error::Handler
                }
            })
        };
        let done = if acted {
            steps.settle(SETTLEMENT, run).await
        } else {
            steps.on(SETTLEMENT, run).await
        };
        match (done, refused) {
            (Ok(done), _) => return Ok(done),
            (Err(Error::Handler), Some(why)) => return Err(why.into()),
            (Err(Error::Database), _) if tries < TRIES => tries += 1,
            (Err(error), _) => return Err(error.into()),
        }
    }
}

/// A payout and the history it was read from.
struct Own {
    stream: String,
    length: usize,
    payout: Payout,
}

impl Own {
    fn write(&self, events: impl IntoIterator<Item = Event>) -> Write {
        Write {
            stream: self.stream.clone(),
            length: self.length,
            events: events.into_iter().collect(),
        }
    }
}

/// Appends what was decided, as the worker unless someone asked for it.
async fn append(
    handler: &mut Handler<'_>,
    asker: Option<&Context>,
    writes: Vec<Write>,
) -> Result<bool, Error> {
    match asker {
        Some(context) => handler.append_for(context, writes).await,
        None => handler.append_as_system(writes).await,
    }
}

/// Keeps others from writing to a stream until the transaction ends.
async fn lock(handler: &Handler<'_>, stream: &str) -> Result<(), Error> {
    let lock = handler.prepare(sql::LOCK).await?;
    handler.query(&lock, &[&stream]).await.map(drop)
}

/// Whether this caller still holds a payout, for as long again as when it took it.
async fn renewed(handler: &Handler<'_>, payout: &str, attempt: &str) -> Result<bool, Error> {
    let renew = handler.prepare(sql::RENEW).await?;
    Ok(handler.execute(&renew, &[&payout, &attempt]).await? > 0)
}

/// Whether someone else may be sending a payout right now.
async fn held_by_another(
    handler: &Handler<'_>,
    payout: &str,
    attempt: Option<&str>,
) -> Result<bool, Error> {
    let held = handler.prepare(sql::HELD).await?;
    let rows = handler.query(&held, &[&payout, &attempt]).await?;
    Ok(!rows.is_empty())
}

async fn own(handler: &Handler<'_>, id: &str) -> Result<Own, Halt> {
    let stream = payout_stream(id);
    let history = handler.target_stream(&stream).await?;
    Ok(Own {
        stream,
        length: history.len(),
        payout: Payout::read(&history)?.ok_or(MISSING)?,
    })
}

/// A seller's wallet, as one payout sees it, and the history it was read from.
struct Purse {
    stream: String,
    length: usize,
    /// Or why it cannot be read.
    ledger: Result<Ledger, Refused>,
}

impl Purse {
    fn read(&self) -> Result<&Ledger, Refused> {
        self.ledger.as_ref().map_err(|why| *why)
    }

    /// Whether the wallet still pays for the payout, so that it may be sent.
    fn held(&self) -> Result<bool, Refused> {
        self.read().map(Ledger::held)
    }

    /// Whether the payout's debit has no credit yet, for all that is known.
    fn awaits_credit(&self) -> bool {
        self.read().map_or(true, Ledger::awaits_credit)
    }

    fn credited(&self) -> bool {
        self.read().is_ok_and(Ledger::credited)
    }

    fn refund(&self, payout: &Payout, why: &str, at: &str) -> Result<Refund, Refused> {
        self.read()?.refund(payout, why, at)
    }

    fn write(self, events: Vec<Event>) -> Write {
        Write {
            stream: self.stream,
            length: self.length,
            events,
        }
    }
}

async fn purse(handler: &Handler<'_>, payout: &Payout) -> Result<Purse, Error> {
    let stream = wallet::stream(&payout.account);
    let history = handler.target_stream(&stream).await?;
    Ok(Purse {
        stream,
        length: history.len(),
        ledger: Ledger::read(&history, &payout.id),
    })
}

/// What takes a failed payout out of the count of its month.
async fn released(handler: &Handler<'_>, payout: &Payout, at: &str) -> Result<Write, Halt> {
    let stream = month_stream(&payout.account, &payout.requested_at)?;
    let history = handler.target_stream(&stream).await?;
    let month = Month::read(&history)?;
    let mut counted = Vec::new();
    if !month.initialized {
        let [first, next] = month_window(&payout.requested_at)?;
        let baseline = handler.prepare(sql::BASELINE).await?;
        let rows = handler
            .query(&baseline, &[&payout.account, &first, &next])
            .await?;
        for row in &rows {
            counted.push(row.try_get(0).map_err(|_| Error::State)?);
        }
    }
    Ok(Write {
        stream,
        length: history.len(),
        events: month.release(payout, counted, at),
    })
}

/// Something asked of Stripe for a payout, as it is on record.
pub(crate) struct Operation {
    pub(crate) name: String,
    pub(crate) kind: String,
    pub(crate) key: String,
    pub(crate) request: Value,
    pub(crate) status: String,
    pub(crate) object: Option<String>,
    /// Whether Stripe may still get it.
    pub(crate) recent: bool,
}

async fn operations(handler: &Handler<'_>, payout: &str) -> Result<Vec<Operation>, Error> {
    let operations = handler.prepare(sql::OPERATIONS).await?;
    let rows = handler.query(&operations, &[&payout]).await?;
    let made = rows.iter().map(|row| {
        Some(Operation {
            name: row.try_get(0).ok()?,
            kind: row.try_get(1).ok()?,
            key: row.try_get(2).ok()?,
            request: row.try_get(3).ok()?,
            status: row.try_get(4).ok()?,
            object: row.try_get(5).ok()?,
            recent: row.try_get(6).ok()?,
        })
    });
    made.collect::<Option<_>>().ok_or(Error::State)
}

/// `loadPayoutTransfer`: what the payout, or the first operation of each kind, says.
pub(crate) fn trail(payout: &Payout, made: &[Operation]) -> Trail {
    let of = |kind: &str| made.iter().find(|operation| operation.kind == kind);
    let known = |own: &Option<String>, kind| own.clone().or_else(|| of(kind)?.object.clone());
    let sent = known(&payout.payout, PAYOUT);
    Trail {
        transfer: known(&payout.transfer, TRANSFER),
        transfer_tried: of(TRANSFER).is_some(),
        transfer_returned: of(RETURN).is_some_and(|operation| operation.status == "succeeded"),
        payout_tried: sent.is_some() || of(PAYOUT).is_some(),
        payout: sent,
    }
}

/// `recordSettlementProviderOperationPending`: what is about to be asked of Stripe.
async fn pending(handler: &Handler<'_>, order: &Order, at: &str) -> Result<(), Error> {
    let (kind, _) = order.kind.names();
    let Payout { id, account, .. } = &order.payout;
    let request = js::stringify(&order.request());
    let pending = handler.prepare(sql::PENDING).await?;
    let operation = &order.operation;
    handler
        .execute(
            &pending,
            &[
                operation, &PROVIDER, &kind, account, id, &order.key, &request, &at,
            ],
        )
        .await
        .map(drop)
}

/// `recordSettlementProviderOperationSucceeded`, and the key it was made under.
async fn succeed(
    handler: &Handler<'_>,
    order: &Order,
    reference: &str,
    at: &str,
) -> Result<(), Error> {
    let succeeded = handler.prepare(sql::SUCCEEDED).await?;
    let operation = &order.operation;
    handler
        .execute(&succeeded, &[operation, &reference, &at])
        .await?;
    let (kind, _) = order.kind.names();
    let Payout { id, account, .. } = &order.payout;
    let key = handler.prepare(sql::KEY).await?;
    handler
        .execute(
            &key,
            &[
                operation, &PROVIDER, &kind, account, id, &reference, &order.key, &at,
            ],
        )
        .await
        .map(drop)
}

/// `recordSettlementProviderOperationFailed`: Stripe did not do it, or did not say.
async fn undone(handler: &Handler<'_>, order: &Order, why: &str, at: &str) -> Result<(), Error> {
    let failed = handler.prepare(sql::FAILED).await?;
    let operation = &order.operation;
    let failed = handler.execute(&failed, &[operation, &why, &at]).await;
    failed.map(drop)
}

/// Records that Stripe did not do it, or did not say, and what a person is asked about it.
async fn refuse(
    steps: &mut Steps<'_>,
    order: &Order,
    why: Reason,
    asked: Option<Refused>,
) -> Result<Settled, Fault> {
    let at = now()?;
    transact(steps, true, async |handler| {
        undone(handler, order, &why.why, &at).await?;
        let asked = match asked {
            Some(asked) => review(handler, &order.payout, asked, &at).await?.asked,
            None => None,
        };
        Ok(Settled {
            asked,
            answered: Some(why.code.clone()),
            ..Settled::NOTHING
        })
    })
    .await
}

/// Sends a payout to a person (`recordOperation`). It is named only the first time it is
/// sent for this reason.
async fn review(
    handler: &Handler<'_>,
    payout: &Payout,
    why: impl Into<Reason>,
    at: &str,
) -> Result<Settled, Error> {
    let Reason { code, why, .. } = why.into();
    let review = handler.prepare(sql::REVIEW).await?;
    let Payout { id, account, .. } = payout;
    let new = handler
        .execute(&review, &[&PROVIDER, account, id, &why, &at])
        .await?;
    Ok(Settled {
        asked: (new > 0).then_some(code),
        ..Settled::NOTHING
    })
}

/// Closes what a person was asked about a payout for one of these reasons, or for one that
/// starts like `unclear` (`closeAnsweredReviews`).
async fn answered(
    handler: &Handler<'_>,
    payout: &Payout,
    reasons: &[&str],
    unclear: Option<&str>,
    reference: Option<&str>,
    at: &str,
) -> Result<(), Error> {
    let close = handler.prepare(sql::ANSWERED).await?;
    handler
        .execute(&close, &[&payout.id, &reference, &at, &reasons, &unclear])
        .await
        .map(drop)
}
