//! Money an account added by card, which its wallet keeps apart from what it
//! earned (`domain/prepaid.ts`): a lot for each funding, what holds and refunds
//! set aside in it, and what a lost card dispute takes back.
use super::{Event, Hold, Posting, Wallet, amount, format_cents, member, optional, signed_cents};
use crate::Stop;
use chase_sets_projection_runner::time::{self, Parsed};
use serde_json::{Map, Value, json};
use std::{collections::BTreeMap, iter::once};

#[cfg(test)]
pub(super) mod tests;

pub const FUNDED: &str = "settlement.wallet.prepaid-funded.v1";
pub const REFUND_RESERVED: &str = "settlement.wallet.prepaid-refund-reserved.v1";
pub const REFUND_COMMITTED: &str = "settlement.wallet.prepaid-refund-committed.v1";
pub const REFUND_FAILURE_CREDITED: &str = "settlement.wallet.prepaid-refund-failure-credited.v1";
pub const REFUND_RELEASED: &str = "settlement.wallet.prepaid-refund-released.v1";
pub const REFUND_EXCEPTION: &str = "settlement.wallet.prepaid-refund-exception-recorded.v1";
pub const DISPUTE_LOST: &str = "settlement.wallet.prepaid-dispute-lost-recorded.v1";
pub const CLAWED_BACK: &str = "settlement.wallet.prepaid-clawed-back.v1";

/// What an available entry does with money added by card.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Prepaid {
    /// It moves none of it.
    Untouched,
    /// A debit that spends it before available balance (`spendFromPrepaid`).
    Spends,
    /// A debit that spends what this hold reserved of it, and what it needs past
    /// the hold as any spend does (`spendHoldId`).
    Hold(String),
    /// A credit that gives back what this entry spent of it
    /// (`refundOfLedgerEntryId`).
    Returns(String),
}

/// When the money of each lot can first be spent, as Payments answered it for one decision
/// (`PrepaidSpendRule`). A lot it does not name waits, and so does everything under the default
/// one, which is for when nobody can say. The wait is of new spending only.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Rule {
    /// The time it decides for.
    at: Option<i64>,
    spendable: BTreeMap<String, String>,
}

impl Rule {
    /// `at`, and by funding when its money can be spent.
    pub fn new(at: &str, spendable: impl IntoIterator<Item = (String, String)>) -> Self {
        Self {
            at: moment(at),
            spendable: spendable.into_iter().collect(),
        }
    }

    /// `isWaiting`. A time that cannot be read waits.
    fn waits(&self, funding: &str) -> bool {
        let from = self.spendable.get(funding).and_then(|from| moment(from));
        !from.zip(self.at).is_some_and(|(from, at)| from <= at)
    }
}

fn moment(text: &str) -> Option<i64> {
    match time::parse(text) {
        Parsed::Ms(at) => Some(at),
        _ => None,
    }
}

/// What one lot adds to what can be spent once its wait is over (`WalletWaitingPrepaid`).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Waiting {
    pub funding: String,
    /// Its amount, as money is written.
    pub amount: String,
    /// None when nobody could say.
    pub spendable: Option<String>,
}

/// A funding that Payments is asked about, and when it was credited.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Funding {
    pub id: String,
    pub captured: String,
}

/// Where a spend takes money added by card from, for `drawPrepaidPortions`.
pub(super) struct Source<'a> {
    /// What its hold set aside, which pays first.
    pub(super) reserved: &'a [Portion],
    /// Whether that hold is still active in the wallet that is drawn from.
    pub(super) is_held: bool,
    /// The most it takes of what nothing set aside.
    pub(super) fresh: i64,
    pub(super) rule: &'a Rule,
    /// What the spend can use of available balance. What it needs past that it takes from
    /// the lots that wait, so that no account owes while it has the money. None never takes
    /// from those.
    pub(super) available: Option<i64>,
}

/// The lots a spend draws from: each with what nothing sets aside in it, and what the spend
/// takes.
struct Drawing<'a> {
    need: i64,
    lots: Vec<(&'a Lot, i64, i64)>,
}

impl Drawing<'_> {
    /// Takes up to `limit` of a lot, and says how much that was.
    fn take(&mut self, at: usize, limit: i64, is_held: bool) -> i64 {
        let (_, free, cents) = &mut self.lots[at];
        let limit = if is_held { limit } else { limit.min(*free) };
        let part = limit.min(self.need).max(0);
        if !is_held {
            *free -= part;
        }
        *cents += part;
        self.need -= part;
        part
    }
}

/// The part of an amount that one lot pays for.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct Portion {
    funding: String,
    cents: i64,
}

/// The member that names the hold or the spend an entry's portions are of.
pub(super) type Origin<'a> = Option<(&'static str, &'a str)>;

/// One funding: what is left of it, and what of it was spent.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct Lot {
    pub(super) funding: String,
    /// What it was credited with.
    pub(super) requested: i64,
    pub(super) left: i64,
    pub(super) spent: i64,
    /// What of it went back to the card.
    pub(super) refunded: i64,
    /// What the card was charged on top, the two together, and when.
    pub(super) charged: [Value; 3],
}

/// A refund to the card, and how it ended.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct Reservation {
    pub(super) id: String,
    pub(super) funding: String,
    pub(super) refund: String,
    pub(super) cents: i64,
    pub(super) status: Status,
    /// The processor's refund that its commit named.
    pub(super) reference: Option<String>,
    /// When it was set aside, and when it ended.
    pub(super) reserved: Value,
    pub(super) ended: Value,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Status {
    Active,
    Committed,
    Released,
    Credited,
}

/// A refund the processor reported that matched nothing reserved.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct Exception {
    pub(super) reservation: String,
    pub(super) fact: String,
    pub(super) reason: String,
    /// The whole record, as an operator is told it.
    pub(super) told: Value,
}

/// A lost card dispute.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct Dispute {
    pub(super) id: String,
    pub(super) funding: String,
    pub(super) cents: i64,
    pub(super) fee: i64,
    /// It is not taken back yet.
    pub(super) pending: bool,
    /// When it was recorded, and when it was taken back.
    pub(super) recorded: Value,
    pub(super) applied: Value,
}

/// The lots, oldest first, and what was asked of them.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(super) struct Added {
    pub(super) lots: Vec<Lot>,
    pub(super) reservations: Vec<Reservation>,
    pub(super) exceptions: Vec<Exception>,
    pub(super) disputes: Vec<Dispute>,
}

impl Added {
    /// Its part of `evolveWallet`, which throws on a type it does not know.
    pub(super) fn evolve(&mut self, kind: &str, data: &Map<String, Value>) -> Result<(), Stop> {
        let text = |name: &str| member(data, name).map(str::to_owned);
        // What only a reader is told is kept as it is.
        let kept = |name: &str| data.get(name).cloned().unwrap_or_default();
        match kind {
            FUNDED => {
                let funding = text("fundingId")?;
                // A funding is credited once.
                if self.lot(&funding).is_some() {
                    return Err(Stop::Data);
                }
                let requested = exact(data, "requestedAmount")?;
                self.lots.push(Lot {
                    funding,
                    requested,
                    left: requested,
                    spent: 0,
                    refunded: 0,
                    charged: ["feeAmount", "grossAmount", "capturedAt"].map(kept),
                });
            }
            REFUND_RESERVED => self.reservations.push(Reservation {
                id: text("reservationId")?,
                funding: text("fundingId")?,
                refund: text("refundId")?,
                cents: exact(data, "amount")?,
                status: Status::Active,
                reference: None,
                reserved: kept("reservedAt"),
                ended: Value::Null,
            }),
            // A paid refund takes its money from the lot, and one that fails
            // after that puts it back.
            REFUND_COMMITTED | REFUND_FAILURE_CREDITED => {
                let id = member(data, "reservationId")?;
                let cents = exact(data, "amount")?;
                let funding = member(data, "fundingId")?;
                let cents = if kind == REFUND_COMMITTED {
                    let reference = optional(data, "processorRefundReference")?;
                    self.end(id, Status::Committed, kept("committedAt"));
                    if let Some(reference) = reference.filter(|text| !text.is_empty()) {
                        for own in self.reservations.iter_mut().filter(|own| own.id == id) {
                            own.reference = Some(reference.clone());
                        }
                    }
                    cents
                } else {
                    self.end(id, Status::Credited, kept("creditedAt"));
                    -cents
                };
                for lot in self.lots.iter_mut().filter(|lot| lot.funding == funding) {
                    lot.left -= cents;
                    lot.refunded += cents;
                }
            }
            REFUND_RELEASED => {
                let id = member(data, "reservationId")?;
                self.end(id, Status::Released, kept("releasedAt"));
            }
            // A refund that matches nothing reserved moves nothing.
            REFUND_EXCEPTION => self.exceptions.push(Exception {
                reservation: text("reservationId")?,
                fact: text("factId")?,
                reason: text("reason")?,
                told: json!({
                    "reservationId": kept("reservationId"),
                    "fundingId": kept("fundingId"),
                    "refundId": kept("refundId"),
                    "amount": kept("amount"),
                    "factId": kept("factId"),
                    "reason": kept("reason"),
                    "recordedAt": kept("recordedAt"),
                }),
            }),
            DISPUTE_LOST => self.disputes.push(Dispute {
                id: text("disputeId")?,
                funding: text("fundingId")?,
                cents: exact(data, "disputeAmount")?,
                fee: exact(data, "disputeFeeAmount")?,
                pending: true,
                recorded: kept("recordedAt"),
                applied: Value::Null,
            }),
            CLAWED_BACK => {
                let id = member(data, "disputeId")?;
                let taken = portions(data)?;
                for dispute in self.disputes.iter_mut().filter(|dispute| dispute.id == id) {
                    dispute.pending = false;
                    dispute.applied = kept("appliedAt");
                }
                for lot in &mut self.lots {
                    lot.left -= of(&taken, &lot.funding);
                }
            }
            _ => return Err(Stop::Poison),
        }
        Ok(())
    }

    fn end(&mut self, id: &str, status: Status, at: Value) {
        for own in self.reservations.iter_mut().filter(|own| own.id == id) {
            own.status = status;
            own.ended = at.clone();
        }
    }

    /// An entry's portions: a debit spends them, and a credit gives them back.
    pub(super) fn moved(&mut self, portions: &[Portion], credit: bool) {
        for lot in &mut self.lots {
            let cents = of(portions, &lot.funding);
            let spent = if credit { -cents } else { cents };
            lot.left -= spent;
            lot.spent += spent;
        }
    }

    pub(super) fn lot(&self, funding: &str) -> Option<&Lot> {
        self.lots.iter().find(|lot| lot.funding == funding)
    }

    /// `hasPendingPrepaidDispute`: its lot takes no new spending.
    pub(super) fn closed(&self, funding: &str) -> bool {
        let mut disputes = self.disputes.iter();
        disputes.any(|dispute| dispute.pending && dispute.funding == funding)
    }

    /// Whether the account ever lost a dispute of it, which nothing refunds any more.
    pub(super) fn disputed(&self, funding: &str) -> bool {
        self.disputes
            .iter()
            .any(|dispute| dispute.funding == funding)
    }
}

impl Wallet {
    /// `prepaidLotHeldAmount`: what active holds set aside in a lot.
    pub(super) fn held_of(&self, funding: &str) -> i64 {
        let holds = self.holds.iter().filter(|hold| hold.active);
        holds.map(|hold| of(&hold.portions, funding)).sum()
    }

    /// `prepaidLotReservedAmount`: what open refunds set aside in a lot.
    pub(super) fn reserved_of(&self, funding: &str) -> i64 {
        let refunds = self.added.reservations.iter();
        let refunds = refunds.filter(|own| own.status == Status::Active && own.funding == funding);
        refunds.map(|refund| refund.cents).sum()
    }

    fn set_aside(&self, funding: &str) -> i64 {
        self.held_of(funding) + self.reserved_of(funding)
    }

    /// `prepaidLotUnreservedAmount`.
    pub(super) fn unreserved(&self, lot: &Lot) -> i64 {
        (lot.left - self.set_aside(&lot.funding)).max(0)
    }

    /// What nothing set aside in the lots no dispute has closed.
    fn open_lots(&self, can_spend: impl Fn(&Lot) -> bool) -> i64 {
        let lots = self.added.lots.iter();
        let open = lots.filter(|lot| !self.added.closed(&lot.funding) && can_spend(lot));
        open.map(|lot| self.unreserved(lot)).sum()
    }

    /// `prepaidRefundableAmount`: what can go back to a card, less what the account owes. Money
    /// that waits can.
    pub(super) fn refundable(&self) -> i64 {
        let owed = (self.held - self.available).max(0);
        (self.open_lots(|_| true) - owed).max(0)
    }

    /// `walletSpendableBalanceAmount` in cents: what a purchase can take. It is what nothing
    /// set aside in the open lots that do not wait, and available balance less what holds
    /// reserve of it, which money owed lowers.
    pub(super) fn spendable_cents(&self, rule: &Rule) -> i64 {
        let added = self.open_lots(|lot| !rule.waits(&lot.funding));
        (added + self.available - self.held).max(0)
    }

    pub fn spendable(&self, rule: &Rule) -> String {
        format_cents(self.spendable_cents(rule))
    }

    /// `waitingPrepaidLots`: what each open lot that waits would add, the oldest first.
    pub fn waiting(&self, rule: &Rule) -> Vec<Waiting> {
        let lots = self.added.lots.iter();
        let waiting =
            lots.filter(|lot| !self.added.closed(&lot.funding) && rule.waits(&lot.funding));
        let told = waiting.map(|lot| (lot, self.unreserved(lot)));
        told.filter(|(_, cents)| *cents > 0)
            .map(|(lot, cents)| Waiting {
                funding: lot.funding.clone(),
                amount: format_cents(cents),
                spendable: rule.spendable.get(&lot.funding).cloned(),
            })
            .collect()
    }

    /// The fundings a rule has to answer for (`prepaidSpendRuleFor`): those with money left.
    pub fn fundings(&self) -> Vec<Funding> {
        let left = self.added.lots.iter().filter(|lot| lot.left > 0);
        left.map(|lot| Funding {
            id: lot.funding.clone(),
            captured: lot.charged[2].as_str().unwrap_or_default().to_owned(),
        })
        .collect()
    }

    /// The same for a purchase that has happened (`settledSpendRule`): none when its active
    /// hold covers the amount, because that decided what pays.
    pub fn fundings_past(&self, hold: Option<&str>, cents: i64) -> Result<Vec<Funding>, Stop> {
        let mut holds = self.holds.iter().filter(|own| own.active);
        if let Some(own) = hold.and_then(|id| holds.find(|own| own.id == id))
            && cents <= signed_cents(&own.amount).ok_or(Stop::Poison)?
        {
            return Ok(Vec::new());
        }
        Ok(self.fundings())
    }

    /// The same for an entry, which asks about none when it is no spend or is posted already.
    pub fn fundings_of(&self, posting: &Posting<'_>) -> Result<Vec<Funding>, Stop> {
        if self.has(&posting.entry) {
            return Ok(Vec::new());
        }
        match &posting.prepaid {
            Prepaid::Spends => self.fundings_past(None, posting.cents),
            Prepaid::Hold(id) => self.fundings_past(Some(id), posting.cents),
            Prepaid::Untouched | Prepaid::Returns(_) => Ok(Vec::new()),
        }
    }

    /// The portions an entry moves, and what they are of. The rest of its amount is
    /// the other balances'.
    pub(super) fn portions<'a>(
        &self,
        posting: &'a Posting<'_>,
        rule: &Rule,
    ) -> Result<(Vec<Portion>, Origin<'a>), Stop> {
        let cents = posting.cents;
        Ok(match (&posting.prepaid, posting.credit) {
            _ if posting.pending => (Vec::new(), None),
            (Prepaid::Spends, false) => (self.draw_for(cents, None, true, rule)?, None),
            (Prepaid::Hold(id), false) => {
                let mut holds = self.holds.iter();
                let hold = holds.find(|hold| hold.active && hold.id == id.as_str());
                let origin = hold.map(|_| ("spendHoldId", id.as_str()));
                (self.draw_for(cents, hold, true, rule)?, origin)
            }
            (Prepaid::Returns(id), true) => (
                self.returned(id, cents),
                Some(("refundOfLedgerEntryId", id)),
            ),
            _ => (Vec::new(), None),
        })
    }

    /// What a spend that has happened takes of the lots, with the hold placed for it
    /// (`heldSpend`). One that is not held any more ended in the same command: what it set
    /// aside still pays, and is among what nothing sets aside now.
    pub(super) fn draw_for(
        &self,
        cents: i64,
        hold: Option<&Hold>,
        is_held: bool,
        rule: &Rule,
    ) -> Result<Vec<Portion>, Stop> {
        let of_hold = |hold: &Hold| signed_cents(&hold.amount).ok_or(Stop::Poison);
        let held = hold.map(of_hold).transpose()?;
        let own = hold.and_then(|hold| hold.available).or(held);
        let own = own.filter(|_| is_held).unwrap_or(0);
        Ok(self.draw(
            cents,
            &Source {
                reserved: hold.map_or(&[], |hold| &hold.portions),
                is_held,
                fresh: held.map_or(cents, |held| cents - held),
                rule,
                // `availableForSpend`: what no other hold reserves.
                available: Some(self.available - self.held + own),
            },
        ))
    }

    /// `drawPrepaidPortions` for a spend of `amount`: what its hold reserved, even in a lot a
    /// dispute has closed since, and then up to `fresh` that nothing set aside in an open lot.
    /// The oldest lot is first in both.
    pub(super) fn draw(&self, amount: i64, source: &Source<'_>) -> Vec<Portion> {
        let lots = self.added.lots.iter();
        let mut drawing = Drawing {
            need: amount,
            lots: lots.map(|lot| (lot, self.unreserved(lot), 0)).collect(),
        };
        for portion in source.reserved {
            let mut lots = self.added.lots.iter();
            if let Some(at) = lots.position(|lot| lot.funding == portion.funding) {
                drawing.take(at, portion.cents, source.is_held);
            }
        }
        let mut fresh = source.fresh.max(0);
        // What the spend's own hold set aside in available balance is paid from there.
        let from_available = drawing.need - fresh;
        let mut take_fresh = |fresh: &mut i64, waits: bool| {
            for (at, lot) in self.added.lots.iter().enumerate() {
                if !self.added.closed(&lot.funding) && source.rule.waits(&lot.funding) == waits {
                    *fresh -= drawing.take(at, *fresh, false);
                }
            }
        };
        take_fresh(&mut fresh, false);
        if let Some(available) = source.available {
            fresh -= (available - from_available).max(0);
            take_fresh(&mut fresh, true);
        }
        let drawn = drawing.lots.into_iter().filter(|(.., cents)| *cents > 0);
        let portion = |(lot, _, cents): (&Lot, i64, i64)| Portion {
            funding: lot.funding.clone(),
            cents,
        };
        drawn.map(portion).collect()
    }

    /// `returnedPrepaidPortions`: what a credit of `amount` gives back to the lots
    /// a spend used, less what earlier credits gave back.
    fn returned(&self, spend: &str, amount: i64) -> Vec<Portion> {
        let spent = self.entries.iter().find(|entry| entry.id == spend);
        let Some(spent) = spent.filter(|entry| entry.direction == "debit") else {
            return Vec::new();
        };
        let back = self.entries.iter();
        let back = back.filter(|entry| entry.returns.as_deref() == Some(spend));
        let back: Vec<_> = back.flat_map(|entry| entry.portions.clone()).collect();
        let mut need = amount;
        let parts = less(&spent.portions, &back).into_iter().map(|portion| {
            let part = portion.cents.min(need);
            need -= part;
            let lot = self.added.lot(&portion.funding);
            let cents = lot.map_or(0, |lot| lot.spent.min(part));
            Portion { cents, ..portion }
        });
        parts.filter(|portion| portion.cents > 0).collect()
    }

    /// `settlePrepaidDisputes`: what a command decided, and then each lost dispute
    /// whose lot nothing sets money aside in any more. The disputed amount comes
    /// from that lot, then from what is left in the open ones, then from available
    /// balance, which its fee comes from too.
    pub(super) fn settled(&self, mut events: Vec<Event>) -> Result<Vec<Event>, Stop> {
        let pending = |wallet: &Self| -> Vec<Dispute> {
            let disputes = wallet.added.disputes.iter();
            disputes
                .filter(|dispute| dispute.pending)
                .cloned()
                .collect()
        };
        let recorded = events.iter().any(|(kind, _)| *kind == DISPUTE_LOST);
        if !recorded && pending(self).is_empty() {
            return Ok(events);
        }
        let mut next = self.clone();
        next.record(&events)?;
        let account = next.account.clone().ok_or(Stop::Data)?;
        let currency = next.currency.clone().ok_or(Stop::Data)?;
        for dispute in pending(&next) {
            let Some(own) = next.added.lot(&dispute.funding) else {
                continue;
            };
            if next.set_aside(&dispute.funding) > 0 {
                continue;
            }
            let at = next.updated.clone().filter(Value::is_string);
            let at = at.ok_or(Stop::Data)?;
            let open = next.added.lots.iter();
            let open = open.filter(|lot| !next.added.closed(&lot.funding));
            let limits = once((own, own.left)).chain(open.map(|lot| (lot, next.unreserved(lot))));
            let (mut portions, mut uncovered) = (Vec::new(), dispute.cents);
            for (lot, limit) in limits {
                let cents = uncovered.min(limit);
                if cents > 0 {
                    let funding = lot.funding.clone();
                    portions.push(Portion { funding, cents });
                    uncovered -= cents;
                }
            }
            let entry = format!("led_wallet_funding_clawback_{}", dispute.id);
            let taken = json!({
                "accountId": account,
                "disputeId": dispute.id,
                "fundingId": dispute.funding,
                "ledgerEntryId": entry,
                "disputeAmount": amount(dispute.cents)?,
                "disputeFeeAmount": amount(dispute.fee)?,
                "prepaidPortions": written(&portions)?,
                "availableAmount": amount(uncovered)?,
                "currencyCode": currency,
                "appliedAt": at,
            });
            let mut applied = vec![(CLAWED_BACK, taken)];
            next.record(&applied)?;
            for (entry, kind, what, cents) in [
                (
                    format!("{entry}_available"),
                    "wallet-funding-clawback",
                    "Lost card dispute on",
                    uncovered,
                ),
                (
                    format!("led_wallet_funding_dispute_fee_{}", dispute.id),
                    "fee",
                    "Card dispute fee for",
                    dispute.fee,
                ),
            ] {
                if cents == 0 {
                    continue;
                }
                let debit = next.decide(
                    &Posting {
                        account: account.clone(),
                        entry,
                        kind,
                        credit: false,
                        cents,
                        pending: false,
                        order: None,
                        payment: None,
                        description: format!("{what} added funds {}", dispute.funding),
                        overdraw: true,
                        prepaid: Prepaid::Untouched,
                        at: Some(&at),
                    },
                    &Rule::default(),
                )?;
                next.record(&debit)?;
                applied.extend(debit);
            }
            events.extend(applied);
        }
        Ok(events)
    }
}

/// A fact's `prepaidPortions`: none when it moved no money added by card.
pub(super) fn portions(data: &Map<String, Value>) -> Result<Vec<Portion>, Stop> {
    let portions = match data.get("prepaidPortions") {
        None | Some(Value::Null) => return Ok(Vec::new()),
        Some(portions) => portions.as_array().ok_or(Stop::Data)?,
    };
    let read = |portion: &Value| {
        let portion = portion.as_object().ok_or(Stop::Data)?;
        Ok(Portion {
            funding: member(portion, "fundingId")?.into(),
            cents: exact(portion, "amount")?,
        })
    };
    portions.iter().map(read).collect()
}

/// The portions as a fact records them.
pub(super) fn written(portions: &[Portion]) -> Result<Value, Stop> {
    let write = |portion: &Portion| {
        let amount = amount(portion.cents)?;
        Ok(json!({ "fundingId": portion.funding, "amount": amount }))
    };
    portions.iter().map(write).collect()
}

/// `sumPrepaidPortions`.
pub(super) fn sum(portions: &[Portion]) -> i64 {
    portions.iter().map(|portion| portion.cents).sum()
}

/// What of the portions is one lot's.
fn of(portions: &[Portion], funding: &str) -> i64 {
    let own = portions.iter().filter(|portion| portion.funding == funding);
    own.map(|portion| portion.cents).sum()
}

/// `subtractPrepaidPortions`: the portions without what was taken of each.
pub(super) fn less(portions: &[Portion], taken: &[Portion]) -> Vec<Portion> {
    let left = portions.iter().map(|portion| Portion {
        cents: portion.cents - of(taken, &portion.funding),
        ..portion.clone()
    });
    left.filter(|portion| portion.cents > 0).collect()
}

/// An amount of added funds, which Settlement writes in one form. The group stalls
/// on another one, because a fact that repeats the amount has to repeat its text.
fn exact(data: &Map<String, Value>, name: &str) -> Result<i64, Stop> {
    let text = member(data, name)?;
    let cents = signed_cents(text).filter(|cents| *cents >= 0);
    cents
        .filter(|cents| format_cents(*cents) == text)
        .ok_or(Stop::Data)
}
