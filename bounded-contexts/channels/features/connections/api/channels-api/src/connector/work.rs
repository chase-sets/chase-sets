//! A claim that may take work: the rest of `claim` in `api/transport.ts` of the connector feed. An extension is given one
//! thing at a time: changes to send, or something to read for the seller. Orders come first, because what was sold at
//! TCGplayer must not be put on sale again, and nothing else is kept waiting for long by any of them.

use super::{
    Connector, Identity, Refusal,
    claims::{SPARE_MS, Served, seen, with},
    evidence, finish,
    grants::{Grant, now_ms},
    history::{self, due::Can},
    pairings::RETRY,
    skus::{Scope, is_ours},
    taken::{CHANGES, TRACKED, Taken, UNTRACKED, Wanted},
    unavailable,
};
use crate::{
    Row, configuration::Which, count, holds, iso, manual::bind::Said, manual::compose,
    matched::Stock, read_on, safe,
};
use chase_sets_api_mounts::{Answer, Failed, rows};
use chase_sets_channels_outbound_operations_runner::live_export::KIND as EXPORT;
use chase_sets_event_store::{now, room};
use serde_json::{Map, Value, json};

/// `connectorJournalMemberLimit`
pub const MOST: i64 = 4096;
/// `connectorMaxOperations`
pub const MOST_ASKED: i64 = 1_000_000;
/// What one change comes to while it is given out, at most.
const MEMBER: usize = 24 * 1024;
/// `signInClockAllowanceMs`, and the bounds of when a seller can have been seen signed in.
pub const SKEW_MS: i64 = 5_000;
pub const AHEAD_MS: i64 = 60_000;
const EARLIEST: &str = "2020-01-01T00:00:00.000Z";

/// Of a pairing once in a while, and of none that the seller signed in before.
pub const SIGNED_IN: &str = "UPDATE channel_connector_pairings SET inventory_recovery_after=$3::timestamptz + interval '5 minutes'
               WHERE connection_id=$1 AND pairing_id=$2 AND state='paired' AND created_at < $4::timestamptz
                 AND (inventory_recovery_after IS NULL OR inventory_recovery_after <= $3)
               RETURNING pairing_id";
/// `earlierPairingHoldsWindow`: whether an earlier pairing may still be sending something.
pub const EARLIER: &str = "SELECT 1 FROM channel_connector_dispatch_windows
     WHERE connection_id=$1 AND pairing_id<>$2 AND NOT completed AND not_before>$3";
/// `historyReadLast`
pub const READ_ORDERS: &str = "SELECT 1 FROM channel_connector_dispatch_windows WHERE connection_id=$1 AND starts_with(reservation_id,'history:')";
/// Whether buyers are told that an order has shipped. They are, unless the seller said no.
pub const MESSAGES: &str =
    "SELECT enabled FROM channels_connection_shipped_message_settings WHERE connection_id=$1";

/// What is told of something the extension may read.
#[derive(Debug, PartialEq)]
pub enum Ask {
    /// The seller has to let it first.
    Permission,
    Work(Value),
}

impl Ask {
    const fn is_work(&self) -> bool {
        matches!(self, Self::Work(_))
    }
}

/// Whether an extension has been let read something, as it says itself.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum May {
    /// It can read it, and the seller has not been asked.
    Ask,
    Read,
}

/// `ConnectorClaim`, of one that has no turn in it.
#[derive(Debug, Default, Eq, PartialEq)]
pub struct Claim {
    orders: Option<May>,
    has_new_orders: bool,
    has_shipping: bool,
    skus: Option<May>,
    prices: Option<May>,
    messages: Option<May>,
    has_letters: bool,
    kinds: Option<Vec<&'static str>>,
    most: Option<i64>,
}

impl Claim {
    const KNOWN: [&str; 10] = [
        "capabilities",
        "readyToShipCanary",
        "maxOperations",
        "history",
        "newOrders",
        "shipping",
        "skuReads",
        "marketEvidence",
        "buyerMessages",
        "letterMessages",
    ];

    /// `assertConnectorClaim`. None of one that is refused, and of one that would pull orders, which nothing here does.
    pub fn of(sent: &Map<String, Value>) -> Option<Self> {
        if sent.keys().any(|name| !Self::KNOWN.contains(&&**name)) {
            return None;
        }
        let may = |name: &str| match sent.get(name) {
            None => Some(None),
            Some(Value::String(said)) => match said.as_str() {
                "required" => Some(Some(May::Ask)),
                "granted" => Some(Some(May::Read)),
                _ => None,
            },
            Some(_) => None,
        };
        let can = |name: &str| match sent.get(name) {
            None => Some(false),
            Some(Value::Bool(true)) => Some(true),
            Some(_) => None,
        };
        can("readyToShipCanary")?;
        let claim = Self {
            orders: may("history")?,
            has_new_orders: can("newOrders")?,
            has_shipping: can("shipping")?,
            skus: may("skuReads")?,
            prices: may("marketEvidence")?,
            messages: may("buyerMessages")?,
            has_letters: can("letterMessages")?,
            kinds: sent
                .get("capabilities")
                .map(kinds)
                .map_or(Some(None), |it| it.map(Some))?,
            most: match sent.get("maxOperations") {
                None => None,
                Some(most) => {
                    let most = most.as_f64().and_then(safe);
                    Some(most.filter(|most| (0..=MOST_ASKED).contains(most))?)
                }
            },
        };
        let reads = claim.orders == Some(May::Read);
        (reads || !claim.has_new_orders && !claim.has_shipping).then_some(claim)
    }

    fn kinds(&self) -> &[&'static str] {
        self.kinds.as_deref().unwrap_or_default()
    }

    fn changes_listings(&self) -> bool {
        self.kinds().iter().any(|kind| CHANGES.contains(kind))
    }

    /// An extension that takes nothing is given nothing to read.
    fn takes(&self) -> bool {
        self.most != Some(0)
    }
}

/// `connectorClaimCapabilities`, each once.
fn kinds(sent: &Value) -> Option<Vec<&'static str>> {
    let [publish, update, delist] = CHANGES;
    let known = [EXPORT, TRACKED, UNTRACKED, publish, update, delist];
    let mut kinds = Vec::with_capacity(known.len());
    for kind in sent.as_array()? {
        let kind = *known.iter().find(|known| kind.as_str() == Some(known))?;
        if kinds.contains(&kind) {
            return None;
        }
        kinds.push(kind);
    }
    Some(kinds)
}

/// `parseSellerSignIn`: when the seller was seen signed in, or none of one who was signed out. Nothing of what is no
/// such sign.
pub fn signed_in(said: &str, now: i64) -> Option<Option<i64>> {
    let (state, at) = said.split_once(' ')?;
    let is_in = match state {
        "signed-in" => true,
        "signed-out" => false,
        _ => return None,
    };
    let seen = crate::millis(at).ok()?;
    let is_then = (crate::millis(EARLIEST).ok()?..=now + AHEAD_MS).contains(&seen);
    (is_then && iso(seen).ok()? == at).then(|| is_in.then_some(seen))
}

/// Who claims, for which connection.
#[derive(Clone, Copy)]
pub struct By<'a> {
    pub token: &'a str,
    pub grant: &'a Grant,
    pub of: Scope<'a>,
}

impl<'a> By<'a> {
    pub const fn which(&self) -> Which<'a> {
        Which {
            account: self.of.account,
            id: self.of.connection,
        }
    }

    pub const fn access(&self) -> (&'a str, &'a Grant) {
        (self.token, self.grant)
    }
}

/// What came with a claim besides its body.
#[derive(Clone, Copy, Debug)]
pub struct Beside {
    /// It waits for its turn before it sends anything.
    pub takes_turns: bool,
    /// When it saw the seller signed in.
    pub signed_in: Option<i64>,
}

/// Something that is read with the connection held.
#[derive(Clone, Copy)]
enum Look<'a> {
    Orders(May, Can),
    /// For the cards of what the seller has in stock.
    Prices(May, &'a Stock),
    Messages,
}

/// What a claim has come to so far.
struct Turn<'a> {
    connector: &'a Connector,
    by: By<'a>,
    claim: &'a Claim,
    policy: &'a Served,
    takes_turns: bool,
    is_active: bool,
    /// What is taken has to be over before then.
    until: i64,
    /// Orders are to be read before a quantity may go up.
    orders_due: bool,
    /// And this extension can read them.
    orders_first: bool,
    /// No quantity goes up now.
    raises_wait: bool,
    reads: bool,
}

/// What a claim is answered with.
#[derive(Default)]
struct Given {
    reservation: Option<Value>,
    orders: Option<Ask>,
    skus: Option<Ask>,
    prices: Option<Ask>,
    messages: Option<Ask>,
}

/// What came of looking for work.
enum Found {
    Given(Box<Given>),
    /// The access does not last long enough for any.
    TooShort,
    /// `Taken::TooSoon`
    TooSoon,
}

impl Connector {
    /// None of what there is no room for here. Nothing has been done then.
    pub async fn works(
        &self,
        by: By<'_>,
        claim: &Claim,
        policy: &Served,
        beside: Beside,
        identity: &mut Identity,
    ) -> Result<Option<Answer>, Refusal> {
        let most = claim.most.unwrap_or(MOST).min(MOST).min(policy.operations);
        if beside.takes_turns
            && most > 0
            && claim.changes_listings()
            && !self.has_room(by, most).await?
        {
            return Ok(None);
        }
        let (until, is_active) = self.stands(by, policy, beside, identity).await?;
        let mut turn = Turn {
            connector: self,
            by,
            claim,
            policy,
            takes_turns: beside.takes_turns,
            is_active,
            until: until - SPARE_MS,
            orders_due: false,
            orders_first: false,
            raises_wait: false,
            reads: false,
        };
        let told = match turn.takes(most, identity).await? {
            Found::Given(given) => return turn.answer(*given).await.map(Some),
            Found::TooShort => {
                let lease = policy.lease_ms.to_string();
                vec![("x-channel-required-lease-ms", lease), turn.state()]
            }
            Found::TooSoon => vec![turn.state()],
        };
        Ok(Some(with(Answer::ok(policy.nothing()), told)?))
    }

    /// Whether what waits to be sent fits here, as far as one claim takes it.
    async fn has_room(&self, by: By<'_>, most: i64) -> Result<bool, Refusal> {
        let most = most.to_string();
        let of = [by.of.connection, &most].map(Said::from);
        let waiting = self.looks(compose::WAITING, &of).await?;
        let waiting = count(waiting.first().ok_or_else(rows::unread)?, "waiting")?;
        let waiting = usize::try_from(waiting).unwrap_or(usize::MAX);
        // The room stays, for what is read of them later.
        let room = room::step(room::makes(waiting.saturating_mul(MEMBER)));
        Ok(room.await.is_ok())
    }

    /// A statement by itself.
    async fn looks(&self, sql: &str, said: &[Said<'_>]) -> Result<Vec<Row>, Failed> {
        let mut db = self.db.session().await?;
        read_on(&mut db, sql, &Said::all(said)).await
    }

    async fn is_there(&self, sql: &str, said: &[&str]) -> Result<bool, Failed> {
        let said: Vec<_> = said.iter().map(|said| Said::from(*said)).collect();
        Ok(!self.looks(sql, &said).await?.is_empty())
    }

    /// What one statement says of one thing, or none where there is nothing.
    async fn says(&self, sql: &str, said: &[&str], name: &str) -> Result<bool, Failed> {
        let said: Vec<_> = said.iter().map(|said| Said::from(*said)).collect();
        let found = self.looks(sql, &said).await?;
        let is = found.first().and_then(|row| row[name].as_bool());
        Ok(is == Some(true))
    }

    /// A sign that the extension is there, and until when it is let in. That the seller was seen signed in lets what
    /// waited for that be tried again, if it has waited since before then. The clocks of two hosts may differ a little.
    async fn stands(
        &self,
        by: By<'_>,
        policy: &Served,
        beside: Beside,
        identity: &mut Identity,
    ) -> Result<(i64, bool), Refusal> {
        let (connection, pairing) = (by.of.connection, by.of.pairing);
        let mut held = self.hold(by.which()).await?;
        let done = async {
            let until = self.let_in(&mut held, by.which(), by.access(), identity);
            let until = until.await?;
            let is_active = held.standing.is_active();
            let at = now();
            if let Some(seen) = beside.signed_in
                && beside.takes_turns
                && is_active
            {
                let before = iso(seen.min(crate::millis(&at)?) - SKEW_MS)?;
                let params = [connection, pairing, &at, &before].map(Said::from);
                let admitted = held.db.query(SIGNED_IN, &Said::all(&params)).await?;
                if !admitted.is_empty() {
                    let waited = Said::list(vec!["staged-signIn"]);
                    let params = [connection, &at, &waited, &before].map(Said::from);
                    held.db.execute(RETRY, &Said::all(&params)).await?;
                }
            }
            seen(&mut held.db, connection, pairing, policy, &at).await?;
            Ok((until, is_active))
        };
        let done = done.await;
        finish(held.db, done).await
    }

    /// `matchedSkus`: what the seller has in stock, for the next prices. It is looked for before the connection is held,
    /// and only where prices may be asked for. Where Inventory cannot be asked, the claim goes on with the SKUs that
    /// Channels knows itself.
    async fn stock(&self, by: By<'_>, may: May) -> Result<Stock, Refusal> {
        if may == May::Read {
            let mut db = self.db.session().await?;
            let pace = evidence::due::pace(&mut db, by.of.connection, &now()).await?;
            if pace.is_none() {
                return Ok(Stock::default());
            }
        }
        let stock = Stock::of(&self.db, &self.inventory, by.which()).await;
        Ok(stock.unwrap_or_else(|why| {
            tracing::warn!(
                r#type = "channel-connector.without-stock",
                %why,
                connection = by.of.connection,
                "A claim went without the SKUs that Inventory matched."
            );
            Stock::default()
        }))
    }

    /// Something to read, looked for with the connection held. None for what is no connection of TCGplayer's.
    async fn finds(
        &self,
        by: By<'_>,
        look: Look<'_>,
        identity: &mut Identity,
    ) -> Result<Option<Ask>, Refusal> {
        let mut held = self.hold(by.which()).await?;
        let found = async {
            self.let_in(&mut held, by.which(), by.access(), identity)
                .await?;
            if !held.standing.is_active() {
                return Err(Refusal::NotAllowed);
            }
            let (db, of, at) = (&mut held.db, by.of, now());
            if !is_ours(db, of).await? {
                return Ok(None);
            }
            Ok(match look {
                Look::Orders(May::Ask, _) => {
                    history::due::asks(db, of, &at).await?;
                    Some(Ask::Permission)
                }
                Look::Orders(May::Read, can) => {
                    history::due::next(db, of, can, &at).await?.map(Ask::Work)
                }
                Look::Prices(May::Ask, stock) => {
                    let waits = evidence::due::waits(db, of, &at, stock).await?;
                    waits.then_some(Ask::Permission)
                }
                Look::Prices(May::Read, stock) => {
                    let next = evidence::due::next(db, of, &at, stock).await?;
                    next.map(Ask::Work)
                }
                Look::Messages => {
                    let of = [of.connection.into()];
                    let set = read_on(db, MESSAGES, &Said::all(&of)).await?;
                    let is_off = set.first().is_some_and(|row| row["enabled"] == false);
                    (!is_off).then_some(Ask::Permission)
                }
            })
        };
        let found = found.await;
        finish(held.db, found).await
    }
}

impl Turn<'_> {
    /// Whether the access is over before work that is taken now.
    fn is_short(&self) -> Result<bool, Failed> {
        Ok(self.until <= now_ms()? + self.policy.lease_ms)
    }

    /// An open connection that does not work is paused. Only who takes turns is given something to read, and only who
    /// can send something.
    fn may_read(&self, given: &Given) -> bool {
        given.reservation.is_none()
            && self.takes_turns
            && self.is_active
            && self.claim.takes()
            && !self.claim.kinds().is_empty()
    }

    fn state(&self) -> (&'static str, String) {
        let state = if self.is_active { "active" } else { "inactive" };
        ("x-channel-connection-state", state.to_owned())
    }

    /// Whether the last thing that was read were orders, so that something else has its turn.
    async fn read_orders_last(&self) -> Result<bool, Failed> {
        let connection = self.by.of.connection;
        self.connector.is_there(READ_ORDERS, &[connection]).await
    }

    /// `reserveConnectorClaimedOperations`, while there is time for it.
    async fn reserves(&self, most: i64, kinds: Vec<&'static str>) -> Result<Taken, Refusal> {
        if !self.reads || self.is_short()? {
            return Ok(Taken::Given(None));
        }
        let of = self.by.of;
        let wanted = Wanted {
            connection: of.connection,
            pairing: of.pairing,
            account: of.account,
            kinds,
            most,
            lease_ms: self.policy.lease_ms,
            until: self.until,
            has_letter_messages: self.claim.has_letters,
            raises_wait: self.raises_wait,
            unseen_waits: self.orders_first,
        };
        self.connector.take(&wanted).await
    }

    async fn prices(&self, given: &Given, identity: &mut Identity) -> Result<Option<Ask>, Refusal> {
        match self.claim.prices {
            Some(may) if self.may_read(given) => {
                let stock = self.connector.stock(self.by, may).await?;
                let look = Look::Prices(may, &stock);
                self.connector.finds(self.by, look, identity).await
            }
            _ => Ok(None),
        }
    }

    async fn skus(&self, given: &Given, identity: &mut Identity) -> Result<Option<Ask>, Refusal> {
        match self.claim.skus {
            Some(may) if self.may_read(given) && (given.prices.is_none() || may == May::Ask) => {
                let is_granted = may == May::Read;
                self.connector.sku_work(self.by, is_granted, identity).await
            }
            _ => Ok(None),
        }
    }

    async fn orders(&self, given: &Given, identity: &mut Identity) -> Result<Option<Ask>, Refusal> {
        let can = Can {
            new_orders: self.claim.has_new_orders,
            shipping: self.claim.has_shipping,
        };
        match self.claim.orders {
            Some(may) if self.may_read(given) && (given.prices.is_none() || may == May::Ask) => {
                let look = Look::Orders(may, can);
                self.connector.finds(self.by, look, identity).await
            }
            _ => Ok(None),
        }
    }

    /// Prices have a turn now and then during a long import, but not before new orders or what waits for those.
    async fn prices_first(&self, given: &Given) -> Result<bool, Failed> {
        let claim = self.claim;
        if !self.reads
            || given.reservation.is_some()
            || claim.prices != Some(May::Read)
            || self.orders_due
        {
            return Ok(false);
        }
        let (of, at) = (self.by.of, now_ms()?);
        if claim.orders == Some(May::Read) {
            let now = iso(at)?;
            let asked = [of.connection, of.account, &now];
            let (sql, name) = (history::due::NEW_DUE, "new_order");
            if !claim.has_new_orders || self.connector.says(sql, &asked, name).await? {
                return Ok(false);
            }
        }
        let since = iso(at - evidence::due::TURN_MS)?;
        let (sql, name) = (evidence::due::HAD_TURN, "price_turn");
        self.connector
            .says(sql, &[of.connection, &since], name)
            .await
    }

    /// The work of this claim, in the order of `claim`.
    async fn takes(&mut self, most: i64, identity: &mut Identity) -> Result<Found, Refusal> {
        let (claim, of) = (self.claim, self.by.of);
        self.reads = self.takes_turns && self.is_active && claim.takes() && !self.is_short()?;
        let reads_orders = claim.orders == Some(May::Read) && claim.has_new_orders;
        if self.reads {
            let at = now_ms()?;
            let (now, since) = (iso(at)?, iso(at - history::due::RECORDING_MS)?);
            let asked = [of.connection, &now, &since];
            let sql = history::due::SALES_FIRST;
            self.orders_due = self.connector.says(sql, &asked, "waits").await?;
        }
        self.orders_first = self.reads && reads_orders && self.orders_due;
        // One that reads orders but cannot list those that wait to ship never knows that it has read them.
        self.raises_wait =
            self.orders_due || self.reads && claim.orders.is_some() && !claim.has_new_orders;
        // Reading orders takes turns with other changes, so that neither holds up the other for long. What is no longer
        // for sale never waits.
        let is_orders_turn = self.orders_first && !self.read_orders_last().await?;
        let is_shipping = |kind: &&'static str| [TRACKED, UNTRACKED].contains(kind);
        let mut kinds = claim.kinds().to_vec();
        // An order that is given out while an earlier pairing may still send could end as perhaps sent, without having
        // been begun.
        if self.reads && kinds.iter().any(&is_shipping) {
            let now = now();
            let asked = [of.connection, of.pairing, &now];
            if self.connector.is_there(EARLIER, &asked).await? {
                kinds.retain(|kind| !is_shipping(kind));
            }
        }
        let waits =
            |kind: &&'static str| is_orders_turn && ["publish", "update", EXPORT].contains(kind);
        let now = kinds.iter().copied().filter(|kind| !waits(kind)).collect();
        let Taken::Given(reservation) = self.reserves(most, now).await? else {
            return Ok(Found::TooSoon);
        };
        let mut given = Given {
            reservation,
            ..Given::default()
        };
        if given.reservation.is_none() && self.is_active && self.is_short()? {
            return Ok(Found::TooShort);
        }
        // Who would rather not have buyers told is asked only when nothing else waits.
        if claim.messages == Some(May::Ask) && self.may_read(&given) {
            let look = self.connector.finds(self.by, Look::Messages, identity);
            given.messages = look.await?;
        }
        let prices_first = self.prices_first(&given).await?;
        if prices_first {
            given.prices = self.prices(&given, identity).await?;
        }
        let reads_both = claim.orders == Some(May::Read) && claim.skus == Some(May::Read);
        let skus_first = given.reservation.is_none()
            && given.prices.is_none()
            && !self.orders_first
            && reads_both
            && self.read_orders_last().await?;
        if skus_first {
            given.skus = self.skus(&given, identity).await?;
        }
        given.orders = self.orders(&given, identity).await?;
        // None can be read now after all, for example because their sales are being recorded.
        if is_orders_turn && given.reservation.is_none() && given.orders.is_none() {
            // A row that was there a moment ago is never taken away.
            let Taken::Given(reservation) = self.reserves(most, kinds).await? else {
                return Err(unavailable("the row of a connection is gone"));
            };
            given.reservation = reservation;
        }
        if !skus_first {
            given.skus = self.skus(&given, identity).await?;
        }
        let is_work = |ask: &Option<Ask>| ask.as_ref().is_some_and(Ask::is_work);
        if !prices_first && !is_work(&given.orders) && !is_work(&given.skus) {
            given.prices = self.prices(&given, identity).await?;
        }
        Ok(Found::Given(Box::new(given)))
    }

    /// `claimResponse`. With work that is all there is.
    async fn answer(&self, given: Given) -> Result<Answer, Refusal> {
        if let Some(reservation) = given.reservation {
            let poll = self.policy.poll_seconds;
            let body = json!({ "pollWindowSeconds": poll, "reservation": reservation });
            return Ok(Answer::ok(body));
        }
        let mut told = vec![self.state()];
        let asks = [
            (
                given.orders,
                "x-channel-history",
                "x-channel-history-access",
            ),
            (
                given.skus,
                "x-channel-sku-reads",
                "x-channel-sku-reads-access",
            ),
            (
                given.prices,
                "x-channel-market-evidence",
                "x-channel-market-evidence-access",
            ),
            (
                given.messages,
                "x-channel-buyer-messages",
                "x-channel-buyer-messages-access",
            ),
        ];
        for (ask, work, access) in asks {
            match ask {
                Some(Ask::Permission) => told.push((access, "required".to_owned())),
                Some(Ask::Work(given)) => told.extend(parts(work, given)),
                None => {}
            }
        }
        if self.claim.changes_listings() {
            let of = self.by.of;
            let hold = holds::first(&self.connector.db, of.account, of.connection).await?;
            let hold = hold.unwrap_or_else(|| "none".to_owned());
            told.push(("x-channel-inventory-hold", hold));
        }
        Ok(with(Answer::ok(self.policy.nothing()), told)?)
    }
}

/// What an extension is to read, as its headers tell it. An installed one refuses a member that it does not know, so the
/// printing and the language of listings have a header of their own.
fn parts(work: &'static str, mut given: Value) -> Vec<(&'static str, String)> {
    let only = given
        .as_object_mut()
        .and_then(|given| given.shift_remove(evidence::due::ONLY));
    let mut told = vec![(work, given.to_string())];
    if let Some(Value::Object(only)) = only.filter(|only| *only != json!({})) {
        let only = Value::Object(only).to_string();
        told.push(("x-channel-market-evidence-listings", only));
    }
    told
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_printing_of_listings_is_told_beside_the_request() {
        let given = |only: Value| json!({ "request": 1, "seller": null, "listingsOnly": only });
        let work = "x-channel-market-evidence";
        let plain = (work, r#"{"request":1,"seller":null}"#.to_owned());
        assert_eq!(parts(work, given(json!({}))), std::slice::from_ref(&plain));
        let only = (
            "x-channel-market-evidence-listings",
            r#"{"7":{"printing":"Foil"}}"#.to_owned(),
        );
        let given = given(json!({ "7": { "printing": "Foil" } }));
        assert_eq!(parts(work, given), [plain, only]);
    }

    fn claim(body: Value) -> Option<Claim> {
        Claim::of(body.as_object().unwrap())
    }

    #[test]
    fn a_claim_says_what_the_extension_can_do() {
        assert_eq!(claim(json!({})), Some(Claim::default()));
        let all = json!({
            "capabilities": ["update", "delist", "publish", "tcgplayer-live-export"],
            "readyToShipCanary": true, "maxOperations": 5.0, "history": "granted", "newOrders": true,
            "shipping": true, "skuReads": "required", "marketEvidence": "granted", "buyerMessages": "granted",
            "letterMessages": true,
        });
        let all = claim(all).unwrap();
        assert_eq!(all.kinds(), ["update", "delist", "publish", EXPORT]);
        assert_eq!((all.most, all.orders), (Some(5), Some(May::Read)));
        assert_eq!((all.skus, all.prices), (Some(May::Ask), Some(May::Read)));
        assert!(all.has_new_orders && all.has_shipping && all.has_letters);
        assert!(all.takes() && all.changes_listings());
        assert!(!claim(json!({ "maxOperations": 0 })).unwrap().takes());
    }

    #[test]
    fn what_is_no_claim_is_left() {
        for body in [
            json!({ "more": 1 }),
            json!({ "history": "asked" }),
            json!({ "history": null }),
            json!({ "newOrders": true }),
            json!({ "newOrders": true, "history": "required" }),
            json!({ "shipping": true }),
            json!({ "newOrders": false, "history": "granted" }),
            json!({ "skuReads": true }),
            json!({ "marketEvidence": "" }),
            json!({ "buyerMessages": 1 }),
            json!({ "letterMessages": false }),
            json!({ "readyToShipCanary": false }),
            json!({ "maxOperations": -1 }),
            json!({ "maxOperations": 1.5 }),
            json!({ "maxOperations": "1" }),
            json!({ "maxOperations": MOST_ASKED + 1 }),
            json!({ "capabilities": null }),
            json!({ "capabilities": ["update", "update"] }),
            json!({ "capabilities": ["sell"] }),
            json!({ "capabilities": [1] }),
            // Nothing here pulls orders.
            json!({ "capabilities": ["tcgplayer-order-pull"] }),
        ] {
            assert_eq!(claim(body.clone()), None, "{body}");
        }
    }

    #[test]
    fn a_seller_is_seen_signed_in_at_a_time_that_can_be() {
        const AT: &str = "2026-07-01T10:00:00.000Z";
        let at = crate::millis(AT).unwrap();
        let of = |said: &str, now| signed_in(said, now);
        assert_eq!(of(&format!("signed-in {AT}"), at), Some(Some(at)));
        assert_eq!(of(&format!("signed-out {AT}"), at), Some(None));
        assert_eq!(
            of(&format!("signed-in {AT}"), at - AHEAD_MS),
            Some(Some(at))
        );
        assert_eq!(of(&format!("signed-in {AT}"), at - AHEAD_MS - 1), None);
        for said in [
            "",
            "signed-in",
            "signed-in ",
            "signed-up 2026-07-01T10:00:00.000Z",
            "signed-in  2026-07-01T10:00:00.000Z",
            "signed-in 2026-07-01T10:00:00Z",
            "signed-in 2026-07-01T12:00:00.000+02:00",
            "signed-in 2026-02-30T10:00:00.000Z",
            "signed-in 2019-12-31T23:59:59.999Z",
        ] {
            assert_eq!(of(said, at), None, "{said}");
        }
    }
}
